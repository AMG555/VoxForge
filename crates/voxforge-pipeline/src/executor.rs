use std::sync::Arc;
use std::time::Instant;
use voxforge_asr::AsrRegistry;
use voxforge_audio::{
    AudioMerger, AudioNormalizer, BrickwallLimiter, DynamicCompressor, ParametricEq,
    SilenceTrimmer, WavEncoder,
};
use voxforge_core::error::{Result, VoxForgeError};
use voxforge_core::models::{NodeType, PipelineDefinition};
use voxforge_engine::{EngineRegistry, SynthesisRequest};

use crate::context::{ExecutionContext, ScriptSegment};
use crate::graph::GraphValidator;

/// Resample a synthesized chunk to the pipeline's mix rate.
///
/// Engines do not share one sample rate (Piper renders 22.05 kHz) and a
/// Synthesizer node can render several speakers, so each segment is brought to
/// the pipeline rate before it is merged; otherwise the last voice's rate would
/// silently re-time every earlier segment. A zero source rate is treated as
/// already-canonical rather than crashing the resampler.
fn resample_to_pipeline_rate(pcm: Vec<i16>, src_rate: u32, pipeline_rate: u32) -> Vec<i16> {
    if src_rate == 0 || src_rate == pipeline_rate {
        pcm
    } else {
        voxforge_audio::Resampler::resample(&pcm, src_rate, pipeline_rate)
    }
}

/// Approximate state of the shared execution context immediately after a node
/// finishes. Lets clients show what each stage actually produced (parsed
/// speakers, rendered audio duration, master duration) without exposing raw PCM.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct StageOutputSummary {
    pub text_chars: usize,
    pub segments: usize,
    pub speakers: Vec<String>,
    pub audio_segments: usize,
    pub audio_ms: u64,
    pub background_ms: u64,
    pub master_ms: u64,
    pub sample_rate: u32,
}

fn summarize_context(ctx: &ExecutionContext) -> StageOutputSummary {
    let sr = ctx.sample_rate.max(8000) as u64;
    let audio_samples: u64 = ctx.audio_segments.iter().map(|s| s.len() as u64).sum();
    let mut speakers: Vec<String> = Vec::new();
    for seg in &ctx.segments {
        if !seg.speaker.trim().is_empty() && !speakers.iter().any(|s| s == &seg.speaker) {
            speakers.push(seg.speaker.clone());
            if speakers.len() >= 8 {
                break;
            }
        }
    }
    StageOutputSummary {
        text_chars: ctx.raw_text_chars,
        segments: ctx.segments.len(),
        speakers,
        audio_segments: ctx.audio_segments.len(),
        audio_ms: (audio_samples * 1000) / sr,
        background_ms: ((ctx.background_audio_pcm.len() as u64) * 1000) / sr,
        master_ms: ((ctx.master_audio_pcm.len() as u64) * 1000) / sr,
        sample_rate: ctx.sample_rate,
    }
}

/// Measured wall-clock execution time for a single pipeline node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageTiming {
    pub node_id: String,
    pub latency_ms: u64,
    pub output: StageOutputSummary,
}

/// Result of a pipeline run, including per-stage timings measured by the executor.
pub struct PipelineExecutionOutput {
    pub wav_bytes: Vec<u8>,
    pub stages: Vec<StageTiming>,
}

pub struct PipelineExecutor {
    engine_registry: Arc<EngineRegistry>,
    asr_registry: Arc<AsrRegistry>,
}

impl PipelineExecutor {
    pub fn new(engine_registry: Arc<EngineRegistry>) -> Self {
        Self {
            engine_registry,
            asr_registry: Arc::new(AsrRegistry::with_defaults()),
        }
    }

    pub fn with_asr_registry(mut self, asr_registry: Arc<AsrRegistry>) -> Self {
        self.asr_registry = asr_registry;
        self
    }

    pub async fn execute(
        &self,
        pipeline: &PipelineDefinition,
        initial_text: Option<String>,
    ) -> Result<Vec<u8>> {
        Ok(self
            .execute_detailed(pipeline, initial_text, None)
            .await?
            .wav_bytes)
    }

    /// Execute a pipeline and return measured per-node timings alongside the WAV.
    /// `input_audio` is optional decoded mono PCM plus its sample rate; it feeds
    /// ASR/voice-conversion workflows that ingest audio instead of text.
    pub async fn execute_detailed(
        &self,
        pipeline: &PipelineDefinition,
        initial_text: Option<String>,
        input_audio: Option<(Vec<i16>, u32)>,
    ) -> Result<PipelineExecutionOutput> {
        self.execute_detailed_with_audio(pipeline, initial_text, input_audio, None)
            .await
    }

    /// Execute a pipeline with optional decoded input audio and background audio
    /// (both mono PCM plus sample rate). Background audio is resampled to the
    /// pipeline mix rate and consumed by `AudioMux` nodes; it lets browser uploads
    /// work without a server-local file path.
    pub async fn execute_detailed_with_audio(
        &self,
        pipeline: &PipelineDefinition,
        initial_text: Option<String>,
        input_audio: Option<(Vec<i16>, u32)>,
        background_audio: Option<(Vec<i16>, u32)>,
    ) -> Result<PipelineExecutionOutput> {
        let mut ctx = ExecutionContext::new();
        if let Some(text) = initial_text {
            ctx.set_raw_text(text);
        }
        if let Some((pcm, sample_rate)) = input_audio {
            if !pcm.is_empty() {
                ctx.input_audio_pcm = pcm;
                ctx.sample_rate = sample_rate.max(8_000);
                ctx.channels = 1;
            }
        }
        // Only resample the background bed when an AudioMux node can consume it;
        // callers that attach audio to a graph without a mixer should not pay
        // for an unused resample (or retain the PCM in context).
        let has_mixer = pipeline
            .nodes
            .iter()
            .any(|node| matches!(node.node_type, NodeType::AudioMux));
        if let Some((pcm, sample_rate)) = background_audio {
            if has_mixer && !pcm.is_empty() {
                ctx.background_audio_pcm =
                    resample_to_pipeline_rate(pcm, sample_rate, ctx.sample_rate);
            }
        }
        self.execute_with_context_detailed(pipeline, ctx).await
    }

    pub async fn execute_with_context(
        &self,
        pipeline: &PipelineDefinition,
        ctx: ExecutionContext,
    ) -> Result<Vec<u8>> {
        Ok(self
            .execute_with_context_detailed(pipeline, ctx)
            .await?
            .wav_bytes)
    }

    pub async fn execute_with_context_detailed(
        &self,
        pipeline: &PipelineDefinition,
        mut ctx: ExecutionContext,
    ) -> Result<PipelineExecutionOutput> {
        // If input video path provided and input audio is empty, extract audio track from video
        if let Some(ref video_in) = ctx.input_video_path {
            if ctx.input_audio_pcm.is_empty() {
                let v_path = std::path::Path::new(video_in);
                if v_path.exists() {
                    // ffmpeg is a blocking subprocess; keep it off the async runtime.
                    let video_buf = v_path.to_path_buf();
                    let extract_sr = ctx.sample_rate.max(16000);
                    match tokio::task::spawn_blocking(move || {
                        voxforge_audio::MediaProcessor::extract_audio_to_pcm(&video_buf, extract_sr)
                    })
                    .await
                    {
                        Ok(Ok((pcm, sr, ch))) => {
                            ctx.input_audio_pcm = pcm;
                            ctx.sample_rate = sr;
                            ctx.channels = ch;
                            tracing::info!(video = %video_in, "Extracted audio from video container for pipeline processing");
                        }
                        Ok(Err(e)) => {
                            tracing::warn!(error = %e, video = %video_in, "Failed extracting audio from video container");
                        }
                        Err(join_err) => {
                            tracing::warn!(error = %join_err, video = %video_in, "Audio-extraction task failed to complete");
                        }
                    }
                }
            }
        }

        let order = GraphValidator::topological_sort(pipeline)?;

        let mut stages = Vec::with_capacity(order.len());
        for node_id in order {
            let node = pipeline
                .nodes
                .iter()
                .find(|n| n.id == node_id)
                .ok_or_else(|| VoxForgeError::PipelineExecution {
                    node_id: node_id.clone(),
                    reason: "Node missing in definition".to_string(),
                })?;

            let node_started = Instant::now();
            self.execute_node(node, &mut ctx).await.map_err(|e| {
                VoxForgeError::PipelineExecution {
                    node_id: node.id.clone(),
                    reason: e.to_string(),
                }
            })?;
            stages.push(StageTiming {
                node_id: node.id.clone(),
                latency_ms: node_started.elapsed().as_millis() as u64,
                output: summarize_context(&ctx),
            });
        }

        // Format master audio buffer (auto-merge segments when AudioMerge/OutputSink omitted).
        // The merge and the WAV encode are CPU-bound, so run both on the blocking pool.
        let sample_rate = ctx.sample_rate.max(8000);
        let channels = ctx.channels.max(1);

        if ctx.master_audio_pcm.is_empty() && !ctx.audio_segments.is_empty() {
            let segments = std::mem::take(&mut ctx.audio_segments);
            ctx.master_audio_pcm = tokio::task::spawn_blocking(move || {
                let refs: Vec<&[i16]> = segments.iter().map(|s| s.as_slice()).collect();
                AudioMerger::concatenate_with_pause(&refs, sample_rate, 120)
            })
            .await
            .map_err(|e| VoxForgeError::Internal(format!("audio-merge task failed: {e}")))?;
        }

        let master_pcm = std::mem::take(&mut ctx.master_audio_pcm);
        let wav_bytes = tokio::task::spawn_blocking(move || {
            WavEncoder::encode_pcm16_to_wav(&master_pcm, sample_rate, channels)
        })
        .await
        .map_err(|e| VoxForgeError::Internal(format!("wav-encode task failed: {e}")))??;

        // If output video path provided, mux master audio into video container
        if let Some(ref video_out) = ctx.output_video_path {
            let in_video = ctx
                .input_video_path
                .as_deref()
                .unwrap_or(video_out.as_str());
            let in_path = std::path::Path::new(in_video);
            let out_path = std::path::Path::new(video_out);
            if in_path.exists() {
                let in_buf = in_path.to_path_buf();
                let out_buf = out_path.to_path_buf();
                let wav_for_mux = wav_bytes.clone();
                match tokio::task::spawn_blocking(move || {
                    voxforge_audio::MediaProcessor::mux_video_bytes(&in_buf, &wav_for_mux, &out_buf)
                })
                .await
                {
                    Ok(Ok(())) => {
                        tracing::info!(output_video = %video_out, "Successfully muxed master audio into output video container");
                    }
                    // The caller asked for a video output; a failed mux must fail
                    // the run rather than report success with no video written.
                    Ok(Err(e)) => {
                        return Err(VoxForgeError::Internal(format!(
                            "failed to mux master audio into '{video_out}': {e}"
                        )));
                    }
                    Err(join_err) => {
                        return Err(VoxForgeError::Internal(format!(
                            "video-mux task failed to complete for '{video_out}': {join_err}"
                        )));
                    }
                }
            } else {
                return Err(VoxForgeError::Internal(format!(
                    "output_video_path '{video_out}' was requested but the source video '{in_video}' does not exist"
                )));
            }
        }

        Ok(PipelineExecutionOutput { wav_bytes, stages })
    }

    async fn execute_node(
        &self,
        node: &voxforge_core::models::PipelineNode,
        ctx: &mut ExecutionContext,
    ) -> Result<()> {
        match node.node_type {
            NodeType::TextInput => {
                if let Some(text_val) = node.params.get("text").and_then(|t| t.as_str()) {
                    if text_val.len() > 50_000 {
                        return Err(VoxForgeError::PipelineExecution {
                            node_id: node.id.clone(),
                            reason:
                                "TextInput exceeds maximum supported length of 50,000 characters"
                                    .to_string(),
                        });
                    }
                    // An explicit caller-supplied script (initial_text) takes precedence
                    // over the node's copy. Without this the template's placeholder
                    // dialogue clobbered the caller's text and the run "succeeded"
                    // while speaking the wrong script.
                    if ctx.raw_text.is_none() {
                        ctx.set_raw_text(text_val.to_string());
                    }
                }
                Ok(())
            }

            NodeType::CharacterVoice => {
                let character = node
                    .params
                    .get("character_name")
                    .or_else(|| node.params.get("character"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(&node.name);
                let text = node
                    .params
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                let voice_id = node
                    .params
                    .get("voice_id")
                    .or_else(|| node.params.get("voice"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let speed = node
                    .params
                    .get("speed")
                    .and_then(|v| v.as_f64())
                    .map(|f| f as f32);
                let pitch = node
                    .params
                    .get("pitch")
                    .and_then(|v| v.as_f64())
                    .map(|f| f as f32);

                if !text.trim().is_empty() {
                    ctx.segments.push(ScriptSegment {
                        speaker: character.to_string(),
                        text: text.trim().to_string(),
                        voice_id,
                        speed,
                        pitch,
                        target_duration_ms: None,
                    });
                }
                Ok(())
            }

            NodeType::SpeakerParser => {
                let text = ctx.raw_text.as_deref().unwrap_or_default();
                let mut segments = Vec::new();

                // Check for dialog rules or fallback to paragraph chunking
                let lines: Vec<&str> = text
                    .lines()
                    .map(|l| l.trim())
                    .filter(|l| !l.is_empty())
                    .collect();
                for line in lines {
                    if let Some((speaker, utterance)) = line.split_once(':') {
                        segments.push(ScriptSegment {
                            speaker: speaker.trim().to_string(),
                            text: utterance.trim().to_string(),
                            voice_id: None,
                            speed: None,
                            pitch: None,
                            target_duration_ms: None,
                        });
                    } else if let Some((speaker, utterance)) =
                        line.strip_prefix('[').and_then(|s| s.split_once(']'))
                    {
                        segments.push(ScriptSegment {
                            speaker: speaker.trim().to_string(),
                            text: utterance.trim().to_string(),
                            voice_id: None,
                            speed: None,
                            pitch: None,
                            target_duration_ms: None,
                        });
                    } else if let Some((speaker, utterance)) =
                        line.strip_prefix('(').and_then(|s| s.split_once(')'))
                    {
                        segments.push(ScriptSegment {
                            speaker: speaker.trim().to_string(),
                            text: utterance.trim().to_string(),
                            voice_id: None,
                            speed: None,
                            pitch: None,
                            target_duration_ms: None,
                        });
                    } else {
                        segments.push(ScriptSegment {
                            speaker: "Narrator".to_string(),
                            text: line.to_string(),
                            voice_id: None,
                            speed: None,
                            pitch: None,
                            target_duration_ms: None,
                        });
                    }
                }

                if segments.is_empty() && !text.is_empty() {
                    segments.push(ScriptSegment {
                        speaker: "Narrator".to_string(),
                        text: text.to_string(),
                        voice_id: None,
                        speed: None,
                        pitch: None,
                        target_duration_ms: None,
                    });
                }

                ctx.segments = segments;
                Ok(())
            }

            NodeType::VoiceAssigner => {
                let default_voice = node
                    .params
                    .get("default_voice")
                    .and_then(|v| v.as_str())
                    .unwrap_or("en-US-AriaNeural");

                let speaker_map = node.params.get("speaker_map");

                for segment in &mut ctx.segments {
                    let mut assigned = default_voice.to_string();
                    if let Some(map) = speaker_map.and_then(|m| m.as_object()) {
                        if let Some(v) = map.get(&segment.speaker).and_then(|val| val.as_str()) {
                            assigned = v.to_string();
                        } else if let Some((_, v)) = map
                            .iter()
                            .find(|(k, _)| k.eq_ignore_ascii_case(&segment.speaker))
                        {
                            if let Some(val) = v.as_str() {
                                assigned = val.to_string();
                            }
                        }
                    }
                    segment.voice_id = Some(assigned);
                }
                Ok(())
            }

            NodeType::Synthesizer => {
                // If ctx.segments is empty, synthesize raw_text directly or create single segment
                if ctx.segments.is_empty() {
                    if let Some(ref text) = ctx.raw_text {
                        let lines: Vec<&str> = text
                            .lines()
                            .map(|l| l.trim())
                            .filter(|l| !l.is_empty())
                            .collect();
                        if !lines.is_empty() {
                            for line in lines {
                                let (speaker, utterance) =
                                    if let Some((s, u)) = line.split_once(':') {
                                        (s.trim().to_string(), u.trim().to_string())
                                    } else {
                                        ("Host".to_string(), line.to_string())
                                    };
                                ctx.segments.push(ScriptSegment {
                                    speaker,
                                    text: utterance,
                                    voice_id: node
                                        .params
                                        .get("voice")
                                        .and_then(|v| v.as_str())
                                        .map(|s| s.to_string()),
                                    speed: node
                                        .params
                                        .get("speed")
                                        .and_then(|s| s.as_f64())
                                        .map(|f| f as f32),
                                    pitch: node
                                        .params
                                        .get("pitch")
                                        .and_then(|p| p.as_f64())
                                        .map(|f| f as f32),
                                    target_duration_ms: None,
                                });
                            }
                        }
                    }
                }

                ctx.audio_segments.clear();
                for segment in &ctx.segments {
                    let explicit_voice_id = segment
                        .voice_id
                        .as_deref()
                        .or_else(|| node.params.get("voice").and_then(|v| v.as_str()));
                    let voice_id = explicit_voice_id.unwrap_or("en-US-AriaNeural");

                    let (engine, voice) = match self.engine_registry.resolve_voice(voice_id).await {
                        Ok(pair) => pair,
                        // No voice was requested for this segment (bare node):
                        // use any available voice so the pipeline still renders.
                        Err(_) if explicit_voice_id.is_none() => {
                            match self.engine_registry.list_all_voices().await {
                                Ok(all) if !all.is_empty() => {
                                    self.engine_registry.resolve_voice(&all[0].id).await?
                                }
                                _ => {
                                    return Err(VoxForgeError::VoiceNotFound(
                                        "No engine voices are registered".to_string(),
                                    ));
                                }
                            }
                        }
                        // A specific voice was named but does not resolve. Failing
                        // the run beats silently rendering with the first
                        // registered voice and returning the wrong speaker.
                        Err(_) => {
                            return Err(VoxForgeError::VoiceNotFound(format!(
                                "Voice '{voice_id}' not found in the engine registry"
                            )));
                        }
                    };
                    let actual_voice_id = voice.id.clone();

                    let speed = segment
                        .speed
                        .or_else(|| {
                            node.params
                                .get("speed")
                                .and_then(|s| s.as_f64())
                                .map(|f| f as f32)
                        })
                        .unwrap_or(1.0);
                    let pitch = segment
                        .pitch
                        .or_else(|| {
                            node.params
                                .get("pitch")
                                .and_then(|p| p.as_f64())
                                .map(|f| f as f32)
                        })
                        .unwrap_or(0.0);

                    let instruct = node
                        .params
                        .get("instruct")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let rate_scale = instruct
                        .map(|ins| {
                            voxforge_audio::InstructModulation::from_str_opt(Some(ins)).rate_scale
                        })
                        .unwrap_or(1.0);
                    let stripped = voxforge_audio::strip_paralinguistic_tags(&segment.text);
                    let tag_only = stripped.is_empty()
                        && voxforge_audio::has_paralinguistic_tags(&segment.text);
                    let spoken_text = if stripped.is_empty() && !tag_only {
                        segment.text.as_str()
                    } else {
                        stripped.as_str()
                    };
                    let mut chunk = if tag_only {
                        voxforge_core::models::AudioChunk {
                            pcm_data: Vec::new(),
                            sample_rate: if ctx.sample_rate == 0 {
                                24_000
                            } else {
                                ctx.sample_rate
                            },
                            channels: 1,
                            is_final: true,
                        }
                    } else {
                        let req = SynthesisRequest {
                            text: spoken_text.to_string(),
                            voice_id: actual_voice_id,
                            speed: (speed.clamp(0.25, 4.0) * rate_scale).clamp(0.25, 4.0),
                            pitch,
                            format: voxforge_core::models::AudioContainerFormat::Pcm,
                        };
                        engine.synthesize(&req).await?
                    };
                    if let Some(ins) = instruct {
                        if !chunk.pcm_data.is_empty() {
                            voxforge_audio::apply_instruct_style(
                                &mut chunk.pcm_data,
                                chunk.sample_rate,
                                ins,
                            );
                        }
                    }
                    voxforge_audio::apply_paralinguistic_effects(
                        &mut chunk.pcm_data,
                        chunk.sample_rate,
                        &segment.text,
                    );
                    // Engines do not share one sample rate (Piper renders 22.05 kHz), and a
                    // Synthesizer node can render several speakers, so each segment is brought
                    // to the pipeline rate before it is merged; otherwise the last voice's
                    // rate would silently re-time every earlier segment.
                    let target_sr = if ctx.sample_rate == 0 {
                        24_000
                    } else {
                        ctx.sample_rate
                    };
                    ctx.audio_segments.push(resample_to_pipeline_rate(
                        chunk.pcm_data,
                        chunk.sample_rate,
                        target_sr,
                    ));
                }
                Ok(())
            }

            NodeType::AudioFilter => {
                // 1. Peak normalization
                if let Some(norm_val) = node.params.get("normalize_peak").and_then(|p| p.as_f64()) {
                    let target = norm_val as f32;
                    for segment_pcm in &mut ctx.audio_segments {
                        AudioNormalizer::peak_normalize(segment_pcm, target);
                    }
                    if !ctx.master_audio_pcm.is_empty() {
                        AudioNormalizer::peak_normalize(&mut ctx.master_audio_pcm, target);
                    }
                } else if node
                    .params
                    .get("normalize")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                    || node.params.get("filter_type").and_then(|t| t.as_str()) == Some("normalize")
                    || node.params.is_null()
                    || node.params.as_object().is_none_or(|o| o.is_empty())
                {
                    for segment_pcm in &mut ctx.audio_segments {
                        AudioNormalizer::peak_normalize(segment_pcm, 0.95);
                    }
                    if !ctx.master_audio_pcm.is_empty() {
                        AudioNormalizer::peak_normalize(&mut ctx.master_audio_pcm, 0.95);
                    }
                }

                // 2. Gain in dB
                if let Some(gain_val) = node.params.get("gain_db").and_then(|g| g.as_f64()) {
                    let gain_db = gain_val as f32;
                    for segment_pcm in &mut ctx.audio_segments {
                        AudioNormalizer::apply_gain_db(segment_pcm, gain_db);
                    }
                    if !ctx.master_audio_pcm.is_empty() {
                        AudioNormalizer::apply_gain_db(&mut ctx.master_audio_pcm, gain_db);
                    }
                }

                // 3. Silence trimmer (supports both nested object and flat parameters)
                let trim_enabled = node
                    .params
                    .get("trim_silence")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                    || node.params.get("silence_trim").is_some();
                if trim_enabled {
                    let threshold = node
                        .params
                        .get("silence_trim")
                        .and_then(|o| o.get("threshold_dbfs").and_then(|t| t.as_f64()))
                        .or_else(|| {
                            node.params
                                .get("silence_threshold_db")
                                .and_then(|t| t.as_f64())
                        })
                        .unwrap_or(-45.0) as f32;
                    let padding = node
                        .params
                        .get("silence_trim")
                        .and_then(|o| o.get("padding_ms").and_then(|p| p.as_u64()))
                        .or_else(|| node.params.get("silence_pad_ms").and_then(|p| p.as_u64()))
                        .unwrap_or(30) as u32;

                    for segment_pcm in &mut ctx.audio_segments {
                        *segment_pcm =
                            SilenceTrimmer::trim(segment_pcm, ctx.sample_rate, threshold, padding);
                    }
                    if !ctx.master_audio_pcm.is_empty() {
                        ctx.master_audio_pcm = SilenceTrimmer::trim(
                            &ctx.master_audio_pcm,
                            ctx.sample_rate,
                            threshold,
                            padding,
                        );
                    }
                }

                // 4. 3-Band Parametric Equalizer (supports both nested object and flat parameters)
                let eq_enabled = node
                    .params
                    .get("enable_eq")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                    || node.params.get("eq").is_some();
                if eq_enabled {
                    let low = node
                        .params
                        .get("eq")
                        .and_then(|o| o.get("low_gain_db").and_then(|v| v.as_f64()))
                        .or_else(|| node.params.get("eq_low_gain_db").and_then(|v| v.as_f64()))
                        .unwrap_or(0.0) as f32;
                    let mid = node
                        .params
                        .get("eq")
                        .and_then(|o| o.get("mid_gain_db").and_then(|v| v.as_f64()))
                        .or_else(|| node.params.get("eq_mid_gain_db").and_then(|v| v.as_f64()))
                        .unwrap_or(0.0) as f32;
                    let high = node
                        .params
                        .get("eq")
                        .and_then(|o| o.get("high_gain_db").and_then(|v| v.as_f64()))
                        .or_else(|| node.params.get("eq_high_gain_db").and_then(|v| v.as_f64()))
                        .unwrap_or(0.0) as f32;

                    for segment_pcm in &mut ctx.audio_segments {
                        ParametricEq::process_3band(segment_pcm, ctx.sample_rate, low, mid, high);
                    }
                    if !ctx.master_audio_pcm.is_empty() {
                        ParametricEq::process_3band(
                            &mut ctx.master_audio_pcm,
                            ctx.sample_rate,
                            low,
                            mid,
                            high,
                        );
                    }
                }

                // 5. Dynamic Range Compressor (supports both nested object and flat parameters)
                let comp_enabled = node
                    .params
                    .get("enable_compressor")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                    || node.params.get("compressor").is_some();
                if comp_enabled {
                    let threshold = node
                        .params
                        .get("compressor")
                        .and_then(|o| o.get("threshold_dbfs").and_then(|v| v.as_f64()))
                        .or_else(|| {
                            node.params
                                .get("compressor_threshold_db")
                                .and_then(|v| v.as_f64())
                        })
                        .unwrap_or(-18.0) as f32;
                    let ratio = node
                        .params
                        .get("compressor")
                        .and_then(|o| o.get("ratio").and_then(|v| v.as_f64()))
                        .or_else(|| node.params.get("compressor_ratio").and_then(|v| v.as_f64()))
                        .unwrap_or(3.0) as f32;
                    let attack = node
                        .params
                        .get("compressor")
                        .and_then(|o| o.get("attack_ms").and_then(|v| v.as_f64()))
                        .unwrap_or(15.0) as f32;
                    let release = node
                        .params
                        .get("compressor")
                        .and_then(|o| o.get("release_ms").and_then(|v| v.as_f64()))
                        .unwrap_or(100.0) as f32;
                    let makeup = node
                        .params
                        .get("compressor")
                        .and_then(|o| o.get("makeup_gain_db").and_then(|v| v.as_f64()))
                        .unwrap_or(0.0) as f32;

                    for segment_pcm in &mut ctx.audio_segments {
                        DynamicCompressor::process(
                            segment_pcm,
                            ctx.sample_rate,
                            threshold,
                            ratio,
                            attack,
                            release,
                            makeup,
                        );
                    }
                    if !ctx.master_audio_pcm.is_empty() {
                        DynamicCompressor::process(
                            &mut ctx.master_audio_pcm,
                            ctx.sample_rate,
                            threshold,
                            ratio,
                            attack,
                            release,
                            makeup,
                        );
                    }
                }

                // 6. Brickwall Limiter (supports both nested object and flat parameters)
                let limiter_enabled = node
                    .params
                    .get("enable_limiter")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                    || node.params.get("limiter").is_some();
                if limiter_enabled {
                    let ceiling = node
                        .params
                        .get("limiter")
                        .and_then(|o| o.get("ceiling_dbfs").and_then(|v| v.as_f64()))
                        .or_else(|| {
                            node.params
                                .get("limiter_ceiling_db")
                                .and_then(|v| v.as_f64())
                        })
                        .unwrap_or(-0.5) as f32;
                    for segment_pcm in &mut ctx.audio_segments {
                        BrickwallLimiter::process(segment_pcm, ceiling);
                    }
                    if !ctx.master_audio_pcm.is_empty() {
                        BrickwallLimiter::process(&mut ctx.master_audio_pcm, ceiling);
                    }
                }

                Ok(())
            }

            NodeType::AudioMerge => {
                let pause_ms = node
                    .params
                    .get("pause_ms")
                    .and_then(|p| p.as_u64())
                    .unwrap_or(150) as u32;

                let refs: Vec<&[i16]> = ctx.audio_segments.iter().map(|s| s.as_slice()).collect();
                let merged = AudioMerger::concatenate_with_pause(&refs, ctx.sample_rate, pause_ms);
                ctx.master_audio_pcm = merged;
                Ok(())
            }

            NodeType::OutputSink => {
                // If master audio not merged yet, merge with default 100ms pause
                if ctx.master_audio_pcm.is_empty() && !ctx.audio_segments.is_empty() {
                    let refs: Vec<&[i16]> =
                        ctx.audio_segments.iter().map(|s| s.as_slice()).collect();
                    ctx.master_audio_pcm =
                        AudioMerger::concatenate_with_pause(&refs, ctx.sample_rate, 100);
                }
                Ok(())
            }

            NodeType::AsrTranscriber => {
                // When user runs a script-based dubbing workflow without an audio file, parse the
                // supplied script text directly instead of feeding a dummy sawtooth signal into ASR.
                if ctx.input_audio_pcm.is_empty() && ctx.master_audio_pcm.is_empty() {
                    if let Some(ref raw_text) = ctx.raw_text {
                        let lines: Vec<&str> = raw_text
                            .lines()
                            .map(|l| l.trim())
                            .filter(|l| !l.is_empty())
                            .collect();
                        if !lines.is_empty() {
                            ctx.segments = lines
                                .into_iter()
                                .map(|line| {
                                    if let Some((spk, utt)) = line.split_once(':') {
                                        ScriptSegment {
                                            speaker: spk.trim().to_string(),
                                            text: utt.trim().to_string(),
                                            voice_id: None,
                                            speed: None,
                                            pitch: None,
                                            target_duration_ms: None,
                                        }
                                    } else {
                                        ScriptSegment {
                                            speaker: "Narrator".to_string(),
                                            text: line.to_string(),
                                            voice_id: None,
                                            speed: None,
                                            pitch: None,
                                            target_duration_ms: None,
                                        }
                                    }
                                })
                                .collect();
                            return Ok(());
                        }
                    }
                }

                let model_id = node.params.get("model").and_then(|m| m.as_str());
                let sample_rate = if ctx.sample_rate == 0 {
                    16000
                } else {
                    ctx.sample_rate
                };
                let pcm = if !ctx.input_audio_pcm.is_empty() {
                    ctx.input_audio_pcm.clone()
                } else if !ctx.master_audio_pcm.is_empty() {
                    ctx.master_audio_pcm.clone()
                } else {
                    // No audio to transcribe. Previously a fabricated sawtooth
                    // tone was transcribed, yielding a meaningless/empty result
                    // that looked like success.
                    return Err(VoxForgeError::PipelineExecution {
                        node_id: node.id.clone(),
                        reason: "AsrTranscriber has no input audio (input_audio_pcm and master_audio_pcm are both empty)".to_string(),
                    });
                };

                let requested_language = node
                    .params
                    .get("language")
                    .and_then(|l| l.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"));
                if let Some(lang) = requested_language {
                    if !voxforge_engine::qwen3::is_valid_language_code(lang) {
                        return Err(VoxForgeError::PipelineExecution {
                            node_id: node.id.clone(),
                            reason: format!(
                                "AsrTranscriber 'language' ('{lang}') must be a valid BCP-47 code or AUTO"
                            ),
                        });
                    }
                }

                // Try the local neural Whisper sidecar first when a compatible
                // model is selected (or none is). Explicit non-Whisper models
                // bypass the sidecar so `model` is honored.
                let sidecar_eligible = match model_id.map(str::trim).filter(|m| !m.is_empty()) {
                    None => true,
                    Some(m) => matches!(
                        m.to_ascii_lowercase().as_str(),
                        "whisper-base" | "whisper-small" | "neural-sidecar"
                    ),
                };
                let mut sidecar_result: Option<voxforge_asr::TranscriptionResult> = None;
                if sidecar_eligible {
                    match voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, sample_rate, 1) {
                        Ok(wav_bytes) => {
                            let encoded = voxforge_engine::base64::encode(&wav_bytes);
                            if let Some(neural) =
                                voxforge_engine::qwen3::transcribe_via_sidecar_detailed(
                                    &encoded,
                                    requested_language,
                                )
                                .await
                            {
                                if let Some(converted) = sidecar_transcription_to_pipeline_result(
                                    &neural,
                                    requested_language,
                                    pcm.len() as f32 / sample_rate.max(1) as f32,
                                ) {
                                    sidecar_result = Some(converted);
                                }
                            }
                        }
                        Err(e) => tracing::warn!(
                            node_id = %node.id,
                            error = %e,
                            "Could not encode pipeline audio for neural sidecar; falling back to registry ASR"
                        ),
                    }
                }

                let res = if let Some(result) = sidecar_result {
                    tracing::info!(node_id = %node.id, "Pipeline ASR used neural sidecar");
                    result
                } else {
                    let engine = if let Some(id) = model_id {
                        self.asr_registry.get(id).await
                    } else {
                        self.asr_registry.default_engine().await
                    }
                    .ok_or_else(|| VoxForgeError::PipelineExecution {
                        node_id: node.id.clone(),
                        reason: "No ASR engine found in registry".to_string(),
                    })?;

                    let opts = voxforge_asr::TranscriptionOptions {
                        language: requested_language.map(|s| s.to_string()),
                        temperature: node
                            .params
                            .get("temperature")
                            .and_then(|t| t.as_f64())
                            .map(|f| f as f32),
                        prompt: ctx.raw_text.clone(),
                        word_timestamps: node
                            .params
                            .get("word_timestamps")
                            .and_then(|w| w.as_bool())
                            .unwrap_or(true),
                        response_format: "verbose_json".to_string(),
                    };

                    engine
                        .transcribe(&pcm, sample_rate, &opts)
                        .await
                        .map_err(|e| VoxForgeError::PipelineExecution {
                            node_id: node.id.clone(),
                            reason: format!("ASR transcription failed: {e}"),
                        })?
                };

                // Persist the language actually returned by the engine so
                // downstream nodes can see what was detected from the audio.
                let detected_language = res.language.trim();
                if !detected_language.is_empty() && !detected_language.eq_ignore_ascii_case("und") {
                    if let Some(obj) = ctx
                        .node_outputs
                        .entry(node.id.clone())
                        .or_insert_with(|| serde_json::json!({}))
                        .as_object_mut()
                    {
                        obj.insert(
                            "language".to_string(),
                            serde_json::json!(
                                voxforge_engine::qwen3::normalize_detected_language_code(
                                    detected_language
                                )
                            ),
                        );
                    }
                }
                if res.text.trim().is_empty() && res.segments.is_empty() {
                    return Err(VoxForgeError::PipelineExecution {
                        node_id: node.id.clone(),
                        reason: "ASR returned an empty transcript".to_string(),
                    });
                }
                if ctx.raw_text.is_none() && !res.text.trim().is_empty() {
                    ctx.set_raw_text(res.text.clone());
                }

                let mut segments = Vec::new();
                for seg in res.segments {
                    let duration_ms = seg.end_ms.saturating_sub(seg.start_ms).max(100);
                    segments.push(ScriptSegment {
                        speaker: seg.speaker.unwrap_or_else(|| "Narrator".to_string()),
                        text: seg.text,
                        voice_id: None,
                        speed: None,
                        pitch: None,
                        target_duration_ms: Some(duration_ms),
                    });
                }
                if segments.is_empty() && !res.text.trim().is_empty() {
                    segments.push(ScriptSegment {
                        speaker: "Narrator".to_string(),
                        text: res.text.trim().to_string(),
                        voice_id: None,
                        speed: None,
                        pitch: None,
                        target_duration_ms: Some(
                            (res.duration_seconds.max(0.0) * 1000.0).round() as u64
                        ),
                    });
                }

                if !segments.is_empty() {
                    ctx.segments = segments;
                }
                Ok(())
            }

            NodeType::Diarization => {
                let num_speakers = node
                    .params
                    .get("max_speakers")
                    .or_else(|| node.params.get("num_speakers"))
                    .and_then(|n| n.as_u64())
                    .unwrap_or(2)
                    .max(1) as usize;
                let speaker_prefix = node
                    .params
                    .get("speaker_prefix")
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("SPEAKER");
                let default_speaker = node
                    .params
                    .get("default_speaker")
                    .and_then(|s| s.as_str())
                    .unwrap_or("Narrator");

                for (i, seg) in ctx.segments.iter_mut().enumerate() {
                    if seg.speaker.is_empty()
                        || seg.speaker == "Narrator"
                        || seg.speaker.starts_with("SPEAKER_")
                    {
                        seg.speaker = format!("{}_{:02}", speaker_prefix.trim(), i % num_speakers);
                    }
                }

                if ctx.segments.is_empty() && ctx.raw_text.is_some() {
                    ctx.segments.push(ScriptSegment {
                        speaker: default_speaker.to_string(),
                        text: ctx.raw_text.clone().unwrap(),
                        voice_id: None,
                        speed: None,
                        pitch: None,
                        target_duration_ms: None,
                    });
                }
                Ok(())
            }

            NodeType::DocumentChunker => {
                let text = ctx.raw_text.as_deref().unwrap_or_default();
                let default_speaker = node
                    .params
                    .get("default_speaker")
                    .and_then(|s| s.as_str())
                    .unwrap_or("Narrator");
                let mut segments = Vec::new();

                for line in text.lines().map(|l| l.trim()).filter(|l| !l.is_empty()) {
                    if line.starts_with('"') || line.starts_with('“') || line.contains(':') {
                        if let Some((spk, utt)) = line.split_once(':') {
                            segments.push(ScriptSegment {
                                speaker: spk.trim().to_string(),
                                text: utt
                                    .trim()
                                    .trim_matches('"')
                                    .trim_matches('“')
                                    .trim_matches('”')
                                    .to_string(),
                                voice_id: None,
                                speed: None,
                                pitch: None,
                                target_duration_ms: None,
                            });
                        } else {
                            segments.push(ScriptSegment {
                                speaker: "Character".to_string(),
                                text: line
                                    .trim_matches('"')
                                    .trim_matches('“')
                                    .trim_matches('”')
                                    .to_string(),
                                voice_id: None,
                                speed: None,
                                pitch: None,
                                target_duration_ms: None,
                            });
                        }
                    } else {
                        segments.push(ScriptSegment {
                            speaker: default_speaker.to_string(),
                            text: line.to_string(),
                            voice_id: None,
                            speed: None,
                            pitch: None,
                            target_duration_ms: None,
                        });
                    }
                }

                if segments.is_empty() && !text.is_empty() {
                    segments.push(ScriptSegment {
                        speaker: default_speaker.to_string(),
                        text: text.to_string(),
                        voice_id: None,
                        speed: None,
                        pitch: None,
                        target_duration_ms: None,
                    });
                }
                ctx.segments = segments;
                Ok(())
            }

            NodeType::AudioTimeStretch => {
                let wsola = voxforge_audio::dsp::WsolaTimeStretch::new(ctx.sample_rate);
                let explicit_ratio = node
                    .params
                    .get("stretch_ratio")
                    .or_else(|| node.params.get("speed_ratio"))
                    .and_then(|v| v.as_f64())
                    .map(|r| r.clamp(0.5, 2.0));

                for (i, pcm) in ctx.audio_segments.iter_mut().enumerate() {
                    if pcm.is_empty() {
                        continue;
                    }
                    let target_samples = ctx
                        .segments
                        .get(i)
                        .and_then(|seg| seg.target_duration_ms)
                        .map(|ms| (ms as f64 / 1000.0 * ctx.sample_rate as f64) as usize)
                        .or_else(|| {
                            explicit_ratio
                                .filter(|&r| (r - 1.0).abs() > 0.02)
                                .map(|r| ((pcm.len() as f64) / r).round() as usize)
                        });
                    if let Some(target) = target_samples {
                        if target > 0 && target != pcm.len() {
                            *pcm = wsola.stretch_to_len(pcm, target);
                        }
                    }
                }
                if !ctx.master_audio_pcm.is_empty() {
                    if let Some(ratio) = explicit_ratio.filter(|&r| (r - 1.0).abs() > 0.02) {
                        let target = ((ctx.master_audio_pcm.len() as f64) / ratio).round() as usize;
                        if target > 0 && target != ctx.master_audio_pcm.len() {
                            ctx.master_audio_pcm =
                                wsola.stretch_to_len(&ctx.master_audio_pcm, target);
                        }
                    }
                }
                Ok(())
            }

            NodeType::AudioMux => {
                let voice_vol = node
                    .params
                    .get("voice_volume")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(1.0) as f32;
                let bg_vol = node
                    .params
                    .get("background_volume")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.15) as f32;
                let ducking = node
                    .params
                    .get("ducking")
                    .and_then(|d| d.as_bool())
                    .unwrap_or(true);

                if ctx.master_audio_pcm.is_empty() && !ctx.audio_segments.is_empty() {
                    let refs: Vec<&[i16]> =
                        ctx.audio_segments.iter().map(|s| s.as_slice()).collect();
                    ctx.master_audio_pcm =
                        AudioMerger::concatenate_with_pause(&refs, ctx.sample_rate, 100);
                }

                // Check if a background audio file is provided
                if ctx.background_audio_pcm.is_empty() {
                    if let Some(bg_path) = node
                        .params
                        .get("background_audio_path")
                        .and_then(|p| p.as_str())
                    {
                        // Block path traversal: reject any path containing ".." components,
                        // null bytes, UNC prefixes, or non-.wav extensions.
                        let is_safe = !bg_path.contains('\0')
                            && !bg_path.starts_with(r"\\")
                            && !bg_path.starts_with("//")
                            && std::path::Path::new(bg_path)
                                .components()
                                .all(|c| c != std::path::Component::ParentDir)
                            && std::path::Path::new(bg_path)
                                .extension()
                                .and_then(|e| e.to_str())
                                .map(|e| matches!(e.to_lowercase().as_str(), "wav" | "wave"))
                                .unwrap_or(false);

                        if is_safe {
                            match std::fs::read(bg_path) {
                                Ok(bytes) if bytes.starts_with(b"RIFF") => {
                                    // Downmix interleaved stereo/multichannel WAVs to mono;
                                    // treating interleaved frames as mono doubled duration and
                                    // garbled the bed.
                                    match voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(
                                        &bytes,
                                    ) {
                                        Ok((pcm, sr)) => {
                                            ctx.background_audio_pcm =
                                                resample_to_pipeline_rate(pcm, sr, ctx.sample_rate);
                                        }
                                        Err(e) => tracing::warn!(
                                            path = %bg_path,
                                            error = %e,
                                            "AudioMux: background_audio_path could not be decoded as WAV; continuing without a background bed"
                                        ),
                                    }
                                }
                                Ok(_) => tracing::warn!(
                                    path = %bg_path,
                                    "AudioMux: background_audio_path is not a RIFF/WAV file; continuing without a background bed"
                                ),
                                Err(e) => tracing::warn!(
                                    path = %bg_path,
                                    error = %e,
                                    "AudioMux: background_audio_path could not be read; continuing without a background bed"
                                ),
                            }
                        } else {
                            tracing::warn!(
                                path = %bg_path,
                                "AudioMux: background_audio_path rejected (path traversal or non-wav)"
                            );
                        }
                    }
                }

                // If no background audio track is present, cleanly scale master audio without injecting synthetic noise
                if ctx.background_audio_pcm.is_empty() {
                    for sample in &mut ctx.master_audio_pcm {
                        *sample = (*sample as f32 * voice_vol)
                            .clamp(i16::MIN as f32, i16::MAX as f32)
                            as i16;
                    }
                    return Ok(());
                }

                let max_len = ctx
                    .master_audio_pcm
                    .len()
                    .max(ctx.background_audio_pcm.len());
                let mut mixed = Vec::with_capacity(max_len);

                for i in 0..max_len {
                    let v = if i < ctx.master_audio_pcm.len() {
                        ctx.master_audio_pcm[i] as f32 * voice_vol
                    } else {
                        0.0
                    };

                    let effective_bg_vol = if ducking && v.abs() > 300.0 {
                        bg_vol * 0.3
                    } else {
                        bg_vol
                    };

                    let bg = if i < ctx.background_audio_pcm.len() {
                        ctx.background_audio_pcm[i] as f32 * effective_bg_vol
                    } else {
                        0.0
                    };

                    let sample = (v + bg).clamp(i16::MIN as f32, i16::MAX as f32) as i16;
                    mixed.push(sample);
                }

                ctx.master_audio_pcm = mixed;
                Ok(())
            }

            NodeType::Watermark => {
                let payload = node
                    .params
                    .get("payload")
                    .and_then(|p| p.as_u64())
                    .map(|v| v as u16)
                    .unwrap_or(voxforge_audio::dsp::DEFAULT_SIGNATURE_PAYLOAD);

                let strength = node
                    .params
                    .get("strength")
                    .and_then(|s| s.as_f64())
                    .map(|v| v as f32)
                    .unwrap_or(0.0035);

                let wm = voxforge_audio::dsp::AudioWatermark::new(ctx.sample_rate)
                    .with_strength(strength);

                // Watermark master audio if present
                if !ctx.master_audio_pcm.is_empty() {
                    let mut float_buf: Vec<f32> = ctx
                        .master_audio_pcm
                        .iter()
                        .map(|&s| s as f32 / 32768.0)
                        .collect();
                    wm.embed(&mut float_buf, payload);
                    for (dst, src) in ctx.master_audio_pcm.iter_mut().zip(float_buf.iter()) {
                        *dst = (src * 32768.0).clamp(-32768.0, 32767.0) as i16;
                    }
                }

                // Also watermark individual segments
                for segment in &mut ctx.audio_segments {
                    if !segment.is_empty() {
                        let mut float_buf: Vec<f32> =
                            segment.iter().map(|&s| s as f32 / 32768.0).collect();
                        wm.embed(&mut float_buf, payload);
                        for (dst, src) in segment.iter_mut().zip(float_buf.iter()) {
                            *dst = (src * 32768.0).clamp(-32768.0, 32767.0) as i16;
                        }
                    }
                }

                Ok(())
            }

            NodeType::VoiceConversion => {
                let pitch_shift = node
                    .params
                    .get("pitch_shift_semitones")
                    .and_then(|p| p.as_f64())
                    .unwrap_or(0.0) as f32;
                let warmth_amount = node
                    .params
                    .get("timbre_warmth")
                    .and_then(|w| w.as_f64())
                    .unwrap_or(0.5) as f32;

                let sample_rate = ctx.sample_rate.max(8000);
                let process_samples = |samples: &mut [i16]| {
                    // 1. Apply harmonic warmth to shift vocal timbre
                    voxforge_audio::dsp::HarmonicWarmth::process(samples, warmth_amount, 0.4);

                    // 2. Duration-preserving pitch shift: WSOLA stretch to `orig_len * ratio`,
                    //    then resample back to `orig_len` so pitch shifts by `pitch_shift` st.
                    if pitch_shift.abs() > 0.05 && !samples.is_empty() {
                        let ratio = 2.0f32.powf(pitch_shift / 12.0);
                        if (0.5..=2.0).contains(&ratio) {
                            let orig_len = samples.len();
                            let target_len = ((orig_len as f32 * ratio).round() as usize).max(1);
                            let stretcher = voxforge_audio::dsp::WsolaTimeStretch::new(sample_rate);
                            let stretched = stretcher.stretch_to_len(samples, target_len);
                            let shifted = time_stretch_linear(&stretched, orig_len);
                            if shifted.len() == orig_len {
                                samples.copy_from_slice(&shifted);
                            }
                        }
                    }
                };

                if !ctx.master_audio_pcm.is_empty() {
                    process_samples(&mut ctx.master_audio_pcm);
                }

                for segment in &mut ctx.audio_segments {
                    if !segment.is_empty() {
                        process_samples(segment);
                    }
                }

                Ok(())
            }
        }
    }
}

fn time_stretch_linear(input: &[i16], target_len: usize) -> Vec<i16> {
    if input.is_empty() || target_len == 0 {
        return Vec::new();
    }
    if input.len() == target_len {
        return input.to_vec();
    }
    let mut output = Vec::with_capacity(target_len);
    let scale = (input.len() - 1) as f64 / (target_len - 1).max(1) as f64;
    for i in 0..target_len {
        let src_pos = i as f64 * scale;
        let idx0 = src_pos.floor() as usize;
        let idx1 = (idx0 + 1).min(input.len() - 1);
        let frac = (src_pos - idx0 as f64) as f32;
        let s0 = input[idx0] as f32;
        let s1 = input[idx1] as f32;
        let sample = s0 + frac * (s1 - s0);
        output.push(sample.clamp(i16::MIN as f32, i16::MAX as f32) as i16);
    }
    output
}

/// Convert a validated sidecar transcript into a pipeline ASR result.
/// Invalid sidecar transcripts are ignored so the pipeline falls back to the
/// registry engine instead of propagating partial/bogus segments.
fn sidecar_transcription_to_pipeline_result(
    neural: &voxforge_engine::qwen3::SidecarTranscription,
    requested_language: Option<&str>,
    fallback_duration_seconds: f32,
) -> Option<voxforge_asr::TranscriptionResult> {
    let text = if neural.valid {
        neural.text.trim().to_string()
    } else {
        String::new()
    };
    if text.is_empty() {
        return None;
    }
    let language = neural
        .detected_language
        .as_deref()
        .map(voxforge_engine::qwen3::normalize_detected_language_code)
        .or_else(|| requested_language.map(voxforge_engine::qwen3::normalize_language_code))
        .unwrap_or_else(|| "und".to_string());
    let duration_seconds = neural.duration_seconds.unwrap_or(fallback_duration_seconds);
    let mut segments = neural
        .segments
        .iter()
        .enumerate()
        .map(|(i, seg)| {
            let start_ms = (seg.start_seconds.max(0.0) * 1000.0).round() as u64;
            let end_ms = (seg.end_seconds.max(seg.start_seconds) * 1000.0).round() as u64;
            voxforge_asr::TranscriptionSegment {
                id: i as u32,
                seek: start_ms as u32,
                start_ms,
                end_ms,
                text: seg.text.clone(),
                tokens: Vec::new(),
                temperature: 0.0,
                avg_logprob: 0.0,
                compression_ratio: 1.0,
                no_speech_prob: 0.0,
                speaker: None,
                words: Vec::new(),
            }
        })
        .collect::<Vec<_>>();
    if segments.is_empty() {
        segments.push(voxforge_asr::TranscriptionSegment {
            id: 0,
            seek: 0,
            start_ms: 0,
            end_ms: (duration_seconds.max(0.0) * 1000.0).round().max(50.0) as u64,
            text: text.clone(),
            tokens: Vec::new(),
            temperature: 0.0,
            avg_logprob: 0.0,
            compression_ratio: 1.0,
            no_speech_prob: 0.0,
            speaker: None,
            words: Vec::new(),
        });
    }
    Some(voxforge_asr::TranscriptionResult {
        text,
        task: "transcribe".to_string(),
        language,
        duration_seconds,
        segments,
        words: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resample_to_pipeline_rate_maps_and_passes_through() {
        // 1 s rendered at 22.05 kHz placed into a 24 kHz pipeline -> ~24000 samples.
        // Left as-is it would play ~8.8% fast and its duration would be misreported.
        let one_second_22050: Vec<i16> = (0..22050).map(|i| (i % 128) as i16).collect();
        let out = resample_to_pipeline_rate(one_second_22050, 22050, 24000);
        assert!(
            (out.len() as i64 - 24000).abs() <= 48,
            "expected ~24000 samples, got {}",
            out.len()
        );

        // Already at the pipeline rate: returned untouched.
        let same = vec![3i16, 1, 4, 1, 5];
        assert_eq!(resample_to_pipeline_rate(same.clone(), 24000, 24000), same);

        // Unknown (zero) source rate: pass through rather than crash the resampler.
        assert_eq!(
            resample_to_pipeline_rate(vec![9i16, 9], 0, 24000),
            vec![9i16, 9]
        );
    }

    #[test]
    fn test_sidecar_transcription_to_pipeline_result_requires_valid_text() {
        let invalid = voxforge_engine::qwen3::SidecarTranscription {
            text: "bogus".to_string(),
            valid: false,
            warning: Some("transcript was empty".to_string()),
            detected_language: Some("en".to_string()),
            language_probability: Some(0.2),
            duration_seconds: Some(1.0),
            segments: vec![voxforge_engine::qwen3::SidecarSegment {
                start_seconds: 0.0,
                end_seconds: 1.0,
                text: "bogus".to_string(),
            }],
        };
        assert!(sidecar_transcription_to_pipeline_result(&invalid, None, 1.0).is_none());

        let valid = voxforge_engine::qwen3::SidecarTranscription {
            text: "  നമസ്കാരം ".to_string(),
            valid: true,
            warning: None,
            detected_language: Some("ml".to_string()),
            language_probability: Some(0.9),
            duration_seconds: Some(2.0),
            segments: vec![voxforge_engine::qwen3::SidecarSegment {
                start_seconds: 0.5,
                end_seconds: 1.25,
                text: "നമസ്കാരം".to_string(),
            }],
        };
        let result = sidecar_transcription_to_pipeline_result(&valid, None, 9.0).unwrap();
        assert_eq!(result.text, "നമസ്കാരം");
        assert_eq!(result.language, "ml-IN");
        assert_eq!(result.segments.len(), 1);
        assert_eq!(result.segments[0].start_ms, 500);
        assert_eq!(result.segments[0].end_ms, 1250);
    }

    #[tokio::test]
    async fn test_voice_conversion_pitch_shift_changes_frequency_without_changing_duration() {
        let sr = 24_000u32;
        let len = 24_000usize;
        // 220 Hz sine wave
        let input: Vec<i16> = (0..len)
            .map(|i| {
                ((2.0 * std::f32::consts::PI * 220.0 * (i as f32) / (sr as f32)).sin() * 12_000.0)
                    as i16
            })
            .collect();
        let zero_crossings = |buf: &[i16]| -> usize {
            buf.windows(2)
                .filter(|w| (w[0] < 0 && w[1] >= 0) || (w[0] >= 0 && w[1] < 0))
                .count()
        };
        let zc_before = zero_crossings(&input);

        let mut ctx = ExecutionContext::new();
        ctx.sample_rate = sr;
        ctx.master_audio_pcm = input;

        let exec = PipelineExecutor::new(Arc::new(EngineRegistry::new()));
        let node = voxforge_core::models::PipelineNode {
            id: "vc".to_string(),
            name: "Voice Morph".to_string(),
            node_type: NodeType::VoiceConversion,
            params: serde_json::json!({ "pitch_shift_semitones": 12.0, "timbre_warmth": 0.0 }),
            position: None,
        };
        exec.execute_node(&node, &mut ctx).await.unwrap();

        assert_eq!(ctx.master_audio_pcm.len(), len);
        let zc_after = zero_crossings(&ctx.master_audio_pcm);
        // +12 semitones doubles frequency (~2x zero crossings); a no-op stays ~1x.
        assert!(
            zc_after > (zc_before * 3) / 2,
            "expected pitch shift up (~2x zero crossings), before={zc_before}, after={zc_after}"
        );
    }

    #[tokio::test]
    async fn test_audio_mux_file_path_downmixes_stereo_wav_to_mono() {
        let sr = 24_000u32;
        // 1 second of interleaved stereo (48k samples -> 24k mono frames).
        let stereo: Vec<i16> = (0..(sr as usize * 2))
            .map(|i| if i % 2 == 0 { 1000 } else { 3000 })
            .collect();
        let wav = WavEncoder::encode_pcm16_to_wav(&stereo, sr, 2).unwrap();
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!("vf-mux-stereo-{unique}.wav"));
        std::fs::write(&path, &wav).unwrap();

        let mut ctx = ExecutionContext::new();
        ctx.sample_rate = sr;
        ctx.master_audio_pcm = vec![0i16; sr as usize];
        let exec = PipelineExecutor::new(Arc::new(EngineRegistry::new()));
        let node = voxforge_core::models::PipelineNode {
            id: "mux".to_string(),
            name: "Mux".to_string(),
            node_type: NodeType::AudioMux,
            params: serde_json::json!({
                "background_audio_path": path.to_string_lossy(),
                "voice_volume": 0.0,
                "background_volume": 1.0,
                "ducking": false
            }),
            position: None,
        };
        let result = exec.execute_node(&node, &mut ctx).await;
        let _ = std::fs::remove_file(&path);
        result.unwrap();

        assert_eq!(
            ctx.background_audio_pcm.len(),
            sr as usize,
            "stereo background should be downmixed to 1 second of mono"
        );
        assert_eq!(ctx.master_audio_pcm.len(), sr as usize);
        assert!(ctx.background_audio_pcm.iter().all(|&s| s == 2000));
    }
}
