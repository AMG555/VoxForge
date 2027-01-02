use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures::stream::poll_fn;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::mpsc;
use tracing::warn;

use voxforge_audio::{
    has_paralinguistic_tags, parse_paralinguistic_text, AudioMerger, AudioWatermark,
    ParalinguisticSegment, ParalinguisticSynthesizer, WavEncoder, DEFAULT_SIGNATURE_PAYLOAD,
};
use voxforge_core::error::{ProblemDetails, Result as CoreResult, VoxForgeError};
use voxforge_core::models::{AudioChunk, AudioContainerFormat, Voice};
use voxforge_engine::{ClonedSynthesisMeta, SynthesisRequest, TtsEngine};
use voxforge_router::SynthesisPolicy;

use crate::state::AppState;

/// RAII guard for a distributed-worker lease.
///
/// The lease is normally released by [`WorkerLease::release`], but if the request
/// future is dropped early — client disconnect, a panic, or an error path that
/// returns before the explicit release — [`Drop`] schedules a release so the worker
/// cannot remain stuck `Busy` forever.
struct WorkerLease {
    pool: Arc<voxforge_worker::WorkerPool>,
    worker_id: uuid::Uuid,
    active: bool,
}

impl WorkerLease {
    fn new(pool: Arc<voxforge_worker::WorkerPool>, worker_id: uuid::Uuid) -> Self {
        Self {
            pool,
            worker_id,
            active: true,
        }
    }

    /// Release the lease now (consumes the guard so it will not release twice).
    async fn release(mut self) {
        self.active = false;
        let _ = self.pool.release_lease(&self.worker_id).await;
    }
}

impl Drop for WorkerLease {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let pool = self.pool.clone();
        let worker_id = self.worker_id;
        // Best-effort release. If dropped outside a runtime there is nothing to do,
        // but every request path here runs inside Tokio.
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = pool.release_lease(&worker_id).await;
            });
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenAiSpeechRequest {
    pub model: String,
    pub input: String,
    pub voice: String,
    #[serde(default)]
    pub response_format: AudioContainerFormat,
    #[serde(default = "default_speed")]
    pub speed: f32,
    #[serde(default)]
    pub pitch: Option<f32>,
    /// Optional natural language instruction / delivery style steering (e.g. "whisper", "urgent", "cheerful").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruct: Option<String>,
    /// Optional diffusion / flow-matching refinement steps (e.g. 16 = preview, 32 = studio quality, 64 = ultra).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_step: Option<u32>,
    /// Optional bit depth precision (16 = standard PCM, 24 = studio master, 32 = 32-bit float).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precision: Option<u16>,
    /// Optional random seed for deterministic generation and take reproducibility.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<u64>,
    /// Optional crossfade duration in ms when synthesizing multi-sentence long text. Default: 30ms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crossfade_ms: Option<u32>,
    /// Optional explicit output language / dialect code (e.g. "ml-IN", "es-MX", "arb", "ja-JP").
    /// Enables cross-lingual speech with any cloned voice profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// Optional reference-prompt preprocessing toggle for neural cloning (default true).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preprocess_prompt: Option<bool>,
    /// Optional sentence chunking toggle for long neural synthesis (default true).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub split_sentences: Option<bool>,
    /// Optional pause in ms inserted between sentence chunks (default 180).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sentence_pause_ms: Option<u32>,
    /// Optional Demucs vocal isolation on the reference clip before cloning.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolate_vocals: Option<bool>,
    /// Optional neural mastering toggle (default true).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mastering: Option<bool>,
    /// Optional neural mastering profile ("broadcast" or "intimate").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mastering_profile: Option<String>,
    /// Explicit opt-in to non-neural Tone Match (Edge-TTS + DSP) for cloned
    /// profiles when no cloning-capable neural sidecar is ready.
    #[serde(default, alias = "tone_match")]
    pub allow_tone_match: bool,
    /// Optional SLA-policy-based routing. When present the engine is chosen
    /// automatically by `VoiceRouter`; `model` and `voice` still select the
    /// voice *within* the chosen engine as before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<SynthesisPolicy>,
}

fn default_speed() -> f32 {
    1.0
}

fn validate_speech_request(
    payload: &OpenAiSpeechRequest,
) -> Result<(), (StatusCode, Json<ProblemDetails>)> {
    if payload.input.trim().is_empty() {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/empty-input".to_string(),
            title: "Empty Input Text".to_string(),
            status: StatusCode::BAD_REQUEST.as_u16(),
            detail: "The 'input' parameter must contain at least 1 non-whitespace character"
                .to_string(),
            instance: "/v1/audio/speech".to_string(),
        };
        return Err((StatusCode::BAD_REQUEST, Json(err)));
    }

    if payload.input.len() > 50_000 {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/input-too-large".to_string(),
            title: "Input Text Exceeds Limit".to_string(),
            status: StatusCode::UNPROCESSABLE_ENTITY.as_u16(),
            detail: "The 'input' parameter cannot exceed 50,000 characters per request".to_string(),
            instance: "/v1/audio/speech".to_string(),
        };
        return Err((StatusCode::UNPROCESSABLE_ENTITY, Json(err)));
    }

    // Reject prompts that contain only non-audible cue markup (e.g. a bare
    // `[whisper]` or `[pause:0ms]`). Without this check the non-stream endpoint
    // returns an empty 200 WAV while streaming fails mid-response with a 500;
    // both should fail fast with the same validation error.
    if has_paralinguistic_tags(&payload.input) {
        let has_audible_content = parse_paralinguistic_text(&payload.input)
            .iter()
            .any(|segment| match segment {
                ParalinguisticSegment::Text(text) | ParalinguisticSegment::Whisper(text) => {
                    !text.trim().is_empty()
                }
                ParalinguisticSegment::Emotion(voxforge_audio::ParalinguisticTag::PauseMs(0)) => {
                    false
                }
                ParalinguisticSegment::Emotion(_) => true,
            });
        if !has_audible_content {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/empty-input".to_string(),
                title: "Empty Input Text".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: "The 'input' parameter contains only cue tags with no speakable text or audible cue"
                    .to_string(),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    if !payload.speed.is_finite() || !(0.25..=4.0).contains(&payload.speed) {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
            title: "Invalid Speed Parameter".to_string(),
            status: StatusCode::BAD_REQUEST.as_u16(),
            detail: "The 'speed' parameter must be a finite number between 0.25 and 4.0"
                .to_string(),
            instance: "/v1/audio/speech".to_string(),
        };
        return Err((StatusCode::BAD_REQUEST, Json(err)));
    }

    if let Some(p) = payload.pitch {
        if !p.is_finite() || !(-50.0..=50.0).contains(&p) {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid Pitch Parameter".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail:
                    "The 'pitch' parameter must be a finite number between -50.0 and 50.0 semitones"
                        .to_string(),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    if let Some(steps) = payload.num_step {
        if !(4..=64).contains(&steps) {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid num_step Parameter".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: "The 'num_step' parameter must be between 4 and 64".to_string(),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    if let Some(prec) = payload.precision {
        if prec != 16 && prec != 24 && prec != 32 {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid precision Parameter".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: "The 'precision' parameter must be 16, 24, or 32".to_string(),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    if let Some(pause_ms) = payload.sentence_pause_ms {
        if pause_ms > 5000 {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid sentence_pause_ms Parameter".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: "The 'sentence_pause_ms' parameter must be between 0 and 5000".to_string(),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    if let Some(ref profile) = payload.mastering_profile {
        let normalized = profile.trim().to_ascii_lowercase();
        if !normalized.is_empty() && !matches!(normalized.as_str(), "broadcast" | "intimate") {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid mastering_profile Parameter".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: "The 'mastering_profile' parameter must be 'broadcast' or 'intimate'"
                    .to_string(),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    if let Some(ref language) = payload.language {
        if !voxforge_engine::qwen3::is_valid_language_code(language) {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid language Parameter".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: format!(
                    "The 'language' parameter '{}' is not a valid BCP-47 language code (e.g. en-US, ml-IN) or AUTO",
                    language.trim()
                ),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    if let Some(policy_lang) = payload.policy.as_ref().and_then(|p| p.language.as_ref()) {
        if !voxforge_engine::qwen3::is_valid_language_code(policy_lang) {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid Policy language Parameter".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: format!(
                    "The 'policy.language' parameter '{}' is not a valid BCP-47 language code (e.g. en-US, ml-IN) or AUTO",
                    policy_lang.trim()
                ),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    Ok(())
}

/// Resolve engine + voice, honouring `SynthesisPolicy` when provided.
/// When no policy is present the legacy `resolve_voice` → `model` fallback path
/// is used unchanged, so all existing callers continue to work.
/// Prevent Malayalam number-to-word expansion when synthesizing pure Latin/English sentences.
/// Also resolves `AUTO`/blank requests from the text script instead of letting
/// the pronunciation normalizer fall into its generic English branch.
fn effective_pronunciation_language(text: &str, requested_lang: Option<&str>) -> Option<String> {
    if let Some(lang) = requested_lang
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.eq_ignore_ascii_case("AUTO"))
    {
        let is_ml = lang.eq_ignore_ascii_case("ml")
            || lang.to_ascii_lowercase().starts_with("ml-")
            || lang.eq_ignore_ascii_case("mal");
        if is_ml {
            let has_ml = text.chars().any(|c| ('\u{0D00}'..='\u{0D7F}').contains(&c));
            let has_latin = text.chars().any(|c| c.is_ascii_alphabetic());
            if !has_ml && has_latin {
                return Some("en-IN".to_string());
            }
        }
        return Some(lang.to_string());
    }
    voxforge_engine::qwen3::resolve_pronunciation_language(None, text)
}

async fn ensure_engine_runtime_ready(
    engine: &dyn TtsEngine,
    voice: &Voice,
    instance: &str,
) -> Result<(), (StatusCode, Json<ProblemDetails>)> {
    if engine.id() == "kokoro" {
        let probe = voxforge_engine::kokoro::KokoroTtsEngine::new();
        if !probe.has_live_sidecar().await {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/runtime-not-installed".to_string(),
                title: "Kokoro Neural Runtime Not Active".to_string(),
                status: StatusCode::FAILED_DEPENDENCY.as_u16(),
                detail: format!(
                    "Kokoro-82M voice '{}' requires a running Kokoro inference server at http://127.0.0.1:8880 (VOXFORGE_KOKORO_URL). Install 'kokoro' & start the Kokoro sidecar from Model Catalog / Hardware & Engines, or select an Edge-TTS neural voice.",
                    voice.id
                ),
                instance: instance.to_string(),
            };
            return Err((StatusCode::FAILED_DEPENDENCY, Json(err)));
        }
    }
    Ok(())
}

async fn resolve_engine_and_voice(
    state: &AppState,
    payload: &OpenAiSpeechRequest,
) -> Result<(Arc<dyn TtsEngine>, Voice), (StatusCode, Json<ProblemDetails>)> {
    // ── Policy-based routing path ─────────────────────────────────────────
    if let Some(policy) = &payload.policy {
        return match state
            .voice_router
            .route(
                policy,
                &payload.input,
                &payload.voice,
                payload.response_format,
            )
            .await
        {
            Ok((decision, _synth_req)) => {
                // Build a synthetic Voice so the rest of the handler stays unchanged
                let voice = Voice {
                    id: payload.voice.clone(),
                    name: payload.voice.clone(),
                    engine_id: decision.engine_id.clone(),
                    language: policy
                        .language
                        .clone()
                        .unwrap_or_else(|| "en-US".to_string()),
                    gender: voxforge_core::models::Gender::Neutral,
                    sample_rate_hz: 24000,
                    tags: vec![],
                    description: None,
                };
                Ok((decision.engine, voice))
            }
            Err(e) => {
                let err = ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/no-engine-for-policy"
                        .to_string(),
                    title: "No Engine Satisfies Policy".to_string(),
                    status: StatusCode::UNPROCESSABLE_ENTITY.as_u16(),
                    detail: e.to_string(),
                    instance: "/v1/audio/speech".to_string(),
                };
                Err((StatusCode::UNPROCESSABLE_ENTITY, Json(err)))
            }
        };
    }

    // ── Voice Identity resolution path (portable voice abstraction) ─────
    if let Ok(res) = state
        .voice_identities
        .resolve(&payload.voice, &state.engine_registry)
        .await
    {
        return Ok(res);
    }

    // ── Legacy path (concrete voice_id / model fallback) ───────────────────
    match state.engine_registry.resolve_voice(&payload.voice).await {
        Ok(res) => Ok(res),
        Err(_) => {
            if let Some(engine) = state.engine_registry.get(&payload.model).await {
                // Only use the named engine's default voice when the caller did
                // not ask for a specific voice (blank, or the engine/model id
                // itself). A concrete but unknown voice name must 404 instead of
                // silently returning a different speaker.
                let requested = payload.voice.trim();
                let wants_engine_default = requested.is_empty()
                    || requested.eq_ignore_ascii_case(&payload.model)
                    || requested.eq_ignore_ascii_case(engine.id());
                if !wants_engine_default {
                    let err = ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/voice-not-found".to_string(),
                        title: "Voice Not Found".to_string(),
                        status: StatusCode::NOT_FOUND.as_u16(),
                        detail: format!(
                            "Voice '{}' was not found in engine '{}'. Pass a registered voice id, or omit the voice to use the engine default.",
                            payload.voice,
                            engine.id()
                        ),
                        instance: "/v1/audio/speech".to_string(),
                    };
                    return Err((StatusCode::NOT_FOUND, Json(err)));
                }
                let voices = engine.voices().await.map_err(|e| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(ProblemDetails {
                            problem_type: "https://www.voxforge.run.place/errors/engine-error"
                                .to_string(),
                            title: "Voice Enumeration Failed".to_string(),
                            status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                            detail: format!(
                                "Engine '{}' failed to enumerate its voices: {e}",
                                engine.id()
                            ),
                            instance: "/v1/audio/speech".to_string(),
                        }),
                    )
                })?;
                let chosen_voice = voices.into_iter().next().unwrap_or(Voice {
                    id: payload.voice.clone(),
                    name: payload.voice.clone(),
                    engine_id: engine.id().to_string(),
                    language: "en-US".to_string(),
                    gender: voxforge_core::models::Gender::Neutral,
                    sample_rate_hz: 24000,
                    tags: vec![],
                    description: None,
                });
                Ok((engine, chosen_voice))
            } else {
                let err = ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/voice-not-found"
                        .to_string(),
                    title: "Voice or Engine Not Found".to_string(),
                    status: StatusCode::NOT_FOUND.as_u16(),
                    detail: format!(
                        "Neither voice '{}' nor engine '{}' could be found",
                        payload.voice, payload.model
                    ),
                    instance: "/v1/audio/speech".to_string(),
                };
                Err((StatusCode::NOT_FOUND, Json(err)))
            }
        }
    }
}

fn internal_error(
    problem_type: &str,
    title: &str,
    detail: String,
) -> (StatusCode, Json<ProblemDetails>) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(ProblemDetails {
            problem_type: problem_type.to_string(),
            title: title.to_string(),
            status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
            detail,
            instance: "/v1/audio/speech".to_string(),
        }),
    )
}

pub(crate) fn merge_synthesis_meta(acc: &mut ClonedSynthesisMeta, next: &ClonedSynthesisMeta) {
    if acc.backend.is_none() {
        acc.backend = next.backend.clone();
    }
    if acc.device.is_none() {
        acc.device = next.device.clone();
    }
    if acc.transcript_source.is_none() {
        acc.transcript_source = next.transcript_source.clone();
    }
    for warning in &next.warnings {
        if !warning.trim().is_empty() && !acc.warnings.iter().any(|w| w == warning) {
            acc.warnings.push(warning.clone());
        }
    }
}

fn insert_header_string(response: &mut Response, name: &'static str, value: &str) {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return;
    }
    match HeaderValue::from_str(trimmed) {
        Ok(parsed) => {
            response
                .headers_mut()
                .insert(header::HeaderName::from_static(name), parsed);
        }
        Err(err) => {
            warn!(header = name, error = %err, "Skipping non-ASCII sidecar metadata header");
        }
    }
}

pub(crate) fn apply_synthesis_meta_headers(response: &mut Response, meta: &ClonedSynthesisMeta) {
    if let Some(ref backend) = meta.backend {
        insert_header_string(response, "x-voxforge-backend", backend);
    }
    if let Some(ref device) = meta.device {
        insert_header_string(response, "x-voxforge-device", device);
    }
    if let Some(ref source) = meta.transcript_source {
        insert_header_string(response, "x-voxforge-transcript-source", source);
    }
    if let Some(warnings) = meta.warnings_header_value() {
        insert_header_string(response, "x-voxforge-warnings", &warnings);
    }
}

fn auto_watermark_enabled() -> bool {
    match std::env::var("VOXFORGE_AUTO_WATERMARK") {
        Ok(raw) => !matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        ),
        Err(_) => true,
    }
}

/// Embed VoxForge's imperceptible spread-spectrum provenance signature ("VX", ~-49 dBFS)
/// into floating-point audio samples without altering perceived timbre or loudness.
fn apply_auto_watermark_f32(samples: &mut [f32], sample_rate: u32) -> bool {
    if !auto_watermark_enabled() || samples.is_empty() {
        return false;
    }
    AudioWatermark::new(sample_rate).embed(samples, DEFAULT_SIGNATURE_PAYLOAD) > 0
}

fn apply_auto_watermark_i16(pcm: &mut [i16], sample_rate: u32) -> bool {
    if !auto_watermark_enabled() || pcm.is_empty() {
        return false;
    }
    let mut f32_buf: Vec<f32> = pcm.iter().map(|&s| s as f32 / 32768.0).collect();
    let embedded =
        AudioWatermark::new(sample_rate).embed(&mut f32_buf, DEFAULT_SIGNATURE_PAYLOAD) > 0;
    if embedded {
        for (dst, &src) in pcm.iter_mut().zip(f32_buf.iter()) {
            *dst = (src.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        }
    }
    embedded
}

async fn encode_chunk_to_response(
    audio_chunk: voxforge_core::models::AudioChunk,
    format: AudioContainerFormat,
    precision: Option<u16>,
    synthesis_meta: Option<&ClonedSynthesisMeta>,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    // PCM/WAV encoding is CPU-bound; run it on the blocking pool so a long clip
    // cannot stall the async runtime's worker threads.
    let (audio_bytes, content_type, watermarked): (Vec<u8>, &'static str, bool) = match format {
        AudioContainerFormat::Pcm => {
            let mut pcm = audio_chunk.pcm_data;
            let sample_rate = audio_chunk.sample_rate;
            tokio::task::spawn_blocking(move || {
                let wm = apply_auto_watermark_i16(&mut pcm, sample_rate);
                let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
                (bytes, "audio/pcm", wm)
            })
            .await
            .map_err(|e| {
                internal_error(
                    "https://www.voxforge.run.place/errors/encoding-failure",
                    "Audio Encoding Error",
                    e.to_string(),
                )
            })?
        }
        AudioContainerFormat::Wav => {
            let mut pcm = audio_chunk.pcm_data;
            let sample_rate = audio_chunk.sample_rate;
            let channels = audio_chunk.channels;
            let (encoded, wm) = tokio::task::spawn_blocking(move || {
                let wm = apply_auto_watermark_i16(&mut pcm, sample_rate);
                let res = if let Some(prec) = precision {
                    WavEncoder::encode_pcm_to_wav_with_precision(&pcm, sample_rate, channels, prec)
                } else {
                    WavEncoder::encode_pcm16_to_wav(&pcm, sample_rate, channels)
                }
                .map_err(|e| e.to_string());
                res.map(|bytes| (bytes, wm))
            })
            .await
            .map_err(|e| {
                internal_error(
                    "https://www.voxforge.run.place/errors/encoding-failure",
                    "Audio Encoding Error",
                    e.to_string(),
                )
            })?
            .map_err(|e| {
                internal_error(
                    "https://www.voxforge.run.place/errors/encoding-failure",
                    "Audio Encoding Error",
                    e,
                )
            })?;
            (encoded, "audio/wav", wm)
        }
        // MP3, Opus, FLAC, AAC encoding is not yet implemented locally.
        // Return 406 with a clear contract error rather than silently sending
        // WAV bytes under the wrong MIME type (which breaks every decoder).
        other => {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/format-not-supported"
                    .to_string(),
                title: "Output Format Not Supported".to_string(),
                status: StatusCode::NOT_ACCEPTABLE.as_u16(),
                detail: format!(
                    "Response format '{:?}' is not yet supported for local synthesis. \
                     Use 'wav' or 'pcm'. To get MP3/Opus output pass the request through \
                     an upstream router that supports transcoding (VOXFORGE_ROUTER_URL).",
                    other
                ),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::NOT_ACCEPTABLE, Json(err)));
        }
    };

    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, HeaderValue::from_static(content_type))
        .header(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"))
        .body(Body::from(audio_bytes))
        .map_err(|e| {
            internal_error(
                "https://www.voxforge.run.place/errors/internal",
                "Internal Error",
                e.to_string(),
            )
        })?;
    if watermarked {
        response
            .headers_mut()
            .insert("x-voxforge-watermark", HeaderValue::from_static("v1-vx"));
    }
    if let Some(meta) = synthesis_meta {
        apply_synthesis_meta_headers(&mut response, meta);
    }
    Ok(response)
}

pub async fn synthesize_speech(
    State(state): State<AppState>,
    Json(payload): Json<OpenAiSpeechRequest>,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    validate_speech_request(&payload)?;

    // ── Distributed worker dispatch path ──────────────────────────────────
    let is_explicit_worker = payload.model.starts_with("worker:");
    let worker_target = payload
        .model
        .strip_prefix("worker:")
        .unwrap_or(&payload.model);

    if is_explicit_worker || state.engine_registry.get(&payload.model).await.is_none() {
        if let Some(worker) = state.worker_pool.select_worker(worker_target).await {
            if let Err(e) = state.worker_pool.acquire_lease(&worker.worker_id).await {
                let err = ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/worker-busy".to_string(),
                    title: "Worker Node Busy".to_string(),
                    status: StatusCode::TOO_MANY_REQUESTS.as_u16(),
                    detail: format!("Worker '{}' at capacity: {}", worker.worker_id, e),
                    instance: "/v1/audio/speech".to_string(),
                };
                return Err((StatusCode::TOO_MANY_REQUESTS, Json(err)));
            }

            // From here the lease is held: the guard releases it on any early return
            // (serialization error, panic, client disconnect) as well as on the normal
            // path, so an aborted request cannot leak the worker's capacity.
            let lease = WorkerLease::new(state.worker_pool.clone(), worker.worker_id);

            let mut worker_payload = match serde_json::to_value(&payload) {
                Ok(val) => val,
                Err(e) => {
                    let err = ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/internal".to_string(),
                        title: "Payload Serialization Error".to_string(),
                        status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                        detail: e.to_string(),
                        instance: "/v1/audio/speech".to_string(),
                    };
                    return Err((StatusCode::INTERNAL_SERVER_ERROR, Json(err)));
                }
            };
            if let Some(obj) = worker_payload.as_object_mut() {
                obj.insert(
                    "model".to_string(),
                    serde_json::Value::String(worker_target.to_string()),
                );
            }

            let dispatch_res = state
                .worker_client
                .dispatch_raw(&worker, &worker_payload)
                .await;
            lease.release().await;

            return match dispatch_res {
                Ok(audio_bytes) => {
                    let content_type = payload.response_format.mime_type();
                    let response = Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, content_type)
                        .header("x-voxforge-dispatched-worker", worker.worker_id.to_string())
                        .body(Body::from(audio_bytes))
                        .map_err(|e| {
                            let err = ProblemDetails {
                                problem_type: "https://www.voxforge.run.place/errors/internal"
                                    .to_string(),
                                title: "Response Build Failed".to_string(),
                                status: 500,
                                detail: e.to_string(),
                                instance: "/v1/audio/speech".to_string(),
                            };
                            (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
                        })?;
                    Ok(response)
                }
                Err(e) => {
                    let err = ProblemDetails {
                        problem_type:
                            "https://www.voxforge.run.place/errors/worker-dispatch-failed"
                                .to_string(),
                        title: "Worker Dispatch Failed".to_string(),
                        status: StatusCode::BAD_GATEWAY.as_u16(),
                        detail: e.to_string(),
                        instance: "/v1/audio/speech".to_string(),
                    };
                    Err((StatusCode::BAD_GATEWAY, Json(err)))
                }
            };
        } else if is_explicit_worker {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/no-worker-available"
                    .to_string(),
                title: "No Worker Available".to_string(),
                status: StatusCode::NOT_FOUND.as_u16(),
                detail: format!(
                    "No available cluster worker node supports model '{worker_target}'"
                ),
                instance: "/v1/audio/speech".to_string(),
            };
            return Err((StatusCode::NOT_FOUND, Json(err)));
        }
    }

    // ── Cloned voice profile synthesis path ──────────────────────────────
    if let Some(profile) = state.voice_profiles.find(&payload.voice).await {
        let target_engine = match state.engine_registry.get(&profile.engine_id).await {
            Some(e) => Some(e),
            None => state.engine_registry.get("qwen3-tts").await,
        };
        if target_engine.is_some_and(|e| e.supports_cloning()) {
            let (audio_chunk, opt_f32, synthesis_meta) =
                synthesize_cloned_profile_chunks(&state, &payload, &profile, "/v1/audio/speech")
                    .await?;
            if let (Some(mut final_f32), true, true) = (
                opt_f32,
                payload.response_format == AudioContainerFormat::Wav,
                payload.precision.unwrap_or(16) > 16,
            ) {
                let watermarked = apply_auto_watermark_f32(&mut final_f32, audio_chunk.sample_rate);
                let wav_bytes = WavEncoder::encode_f32_to_wav_with_precision(
                    &final_f32,
                    audio_chunk.sample_rate,
                    audio_chunk.channels,
                    payload.precision.unwrap_or(24),
                )
                .map_err(|e| {
                    let err = ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/encoding-failure"
                            .to_string(),
                        title: "Encoding Error".to_string(),
                        status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                        detail: e.to_string(),
                        instance: "/v1/audio/speech".to_string(),
                    };
                    (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
                })?;

                let mut response = Response::new(Body::from(wav_bytes));
                response
                    .headers_mut()
                    .insert(header::CONTENT_TYPE, HeaderValue::from_static("audio/wav"));
                if watermarked {
                    response
                        .headers_mut()
                        .insert("x-voxforge-watermark", HeaderValue::from_static("v1-vx"));
                }
                apply_synthesis_meta_headers(&mut response, &synthesis_meta);
                return Ok(response);
            }

            return encode_chunk_to_response(
                audio_chunk,
                payload.response_format,
                payload.precision,
                Some(&synthesis_meta),
            )
            .await;
        }
    }

    let (engine, voice) = resolve_engine_and_voice(&state, &payload).await?;
    ensure_engine_runtime_ready(engine.as_ref(), &voice, "/v1/audio/speech").await?;
    let needs_sidecar_fallback = matches!(
        voxforge_engine::qwen3::detect_script_lang(&payload.input),
        "pa" | "or"
    );
    let _sidecar_lease =
        needs_sidecar_fallback.then(crate::sidecar_supervisor::begin_request_lease);
    if needs_sidecar_fallback {
        let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
    }
    let crossfade_ms = payload.crossfade_ms.unwrap_or(30);

    let start = std::time::Instant::now();
    let tagged_input = has_paralinguistic_tags(&payload.input);
    let mut sample_rate = voice.sample_rate_hz;
    let mut channels = 1;

    enum GenericPart {
        Speech(Vec<i16>),
        Event(voxforge_audio::ParalinguisticTag),
    }
    let mut parts: Vec<GenericPart> = Vec::new();
    let mut speech_sample_rate: Option<u32> = None;

    if tagged_input {
        let segments = parse_paralinguistic_text(&payload.input);
        let generic_speed = effective_generic_speed(payload.speed, payload.instruct.as_deref());
        for seg in &segments {
            let (text, whispered) = match seg {
                ParalinguisticSegment::Emotion(tag) => {
                    parts.push(GenericPart::Event(*tag));
                    continue;
                }
                ParalinguisticSegment::Text(text) => (text.as_str(), false),
                ParalinguisticSegment::Whisper(text) => (text.as_str(), true),
            };

            let chunks = split_text_into_chunks(text, 800);
            let eff_lang = payload
                .language
                .as_deref()
                .filter(|s| !s.trim().is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                .or(Some(voice.language.as_str()));
            for chunk_text in chunks {
                if !has_speakable_text(&chunk_text) {
                    continue;
                }
                let synth_lang = effective_pronunciation_language(&chunk_text, eff_lang);
                let synth_req = SynthesisRequest {
                    text: state
                        .pronunciation
                        .process_with_language(&chunk_text, synth_lang.as_deref()),
                    voice_id: voice.id.clone(),
                    speed: generic_speed,
                    pitch: payload.pitch.unwrap_or(0.0),
                    format: payload.response_format,
                };

                let chunk = state
                    .engine_registry
                    .synthesize_cached(engine.clone(), &synth_req)
                    .await
                    .map_err(|e| {
                        let (status_code, detail) = if matches!(&e, VoxForgeError::VoiceNotFound(_))
                        {
                            (StatusCode::NOT_FOUND.as_u16(), e.to_string())
                        } else {
                            e.classify_synthesis_error()
                        };
                        let err = ProblemDetails {
                            problem_type: "https://www.voxforge.run.place/errors/synthesis-failure"
                                .to_string(),
                            title: "Synthesis Error".to_string(),
                            status: status_code,
                            detail,
                            instance: "/v1/audio/speech".to_string(),
                        };
                        (
                            StatusCode::from_u16(status_code)
                                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                            Json(err),
                        )
                    })?;
                let mut pcm = chunk.pcm_data;
                let seg_instruct =
                    combined_segment_instruct(payload.instruct.as_deref(), whispered);
                if let Some(ins) = seg_instruct.as_deref() {
                    if !pcm.is_empty() {
                        voxforge_audio::apply_instruct_style(&mut pcm, chunk.sample_rate, ins);
                    }
                }
                let target_sr = match speech_sample_rate {
                    Some(sr) => sr,
                    None => {
                        speech_sample_rate = Some(chunk.sample_rate);
                        chunk.sample_rate
                    }
                };
                let pcm = if chunk.sample_rate != target_sr && !pcm.is_empty() {
                    voxforge_audio::Resampler::resample(&pcm, chunk.sample_rate, target_sr)
                } else {
                    pcm
                };
                sample_rate = target_sr;
                channels = chunk.channels;
                if !pcm.is_empty() {
                    parts.push(GenericPart::Speech(pcm));
                }
            }
        }
    } else {
        let chunks = split_text_into_chunks(&payload.input, 800);
        let generic_speed = effective_generic_speed(payload.speed, payload.instruct.as_deref());
        let eff_lang = payload
            .language
            .as_deref()
            .filter(|s| !s.trim().is_empty() && !s.eq_ignore_ascii_case("AUTO"))
            .or(Some(voice.language.as_str()));
        for chunk_text in chunks {
            let synth_lang = effective_pronunciation_language(&chunk_text, eff_lang);
            let synth_req = SynthesisRequest {
                text: state
                    .pronunciation
                    .process_with_language(&chunk_text, synth_lang.as_deref()),
                voice_id: voice.id.clone(),
                speed: generic_speed,
                pitch: payload.pitch.unwrap_or(0.0),
                format: payload.response_format,
            };

            let chunk = state
                .engine_registry
                .synthesize_cached(engine.clone(), &synth_req)
                .await
                .map_err(|e| {
                    let (status_code, detail) = if matches!(&e, VoxForgeError::VoiceNotFound(_)) {
                        (StatusCode::NOT_FOUND.as_u16(), e.to_string())
                    } else {
                        e.classify_synthesis_error()
                    };
                    let err = ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/synthesis-failure"
                            .to_string(),
                        title: "Synthesis Error".to_string(),
                        status: status_code,
                        detail,
                        instance: "/v1/audio/speech".to_string(),
                    };
                    (
                        StatusCode::from_u16(status_code)
                            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                        Json(err),
                    )
                })?;
            let target_sr = match speech_sample_rate {
                Some(sr) => sr,
                None => {
                    speech_sample_rate = Some(chunk.sample_rate);
                    chunk.sample_rate
                }
            };
            let pcm = if chunk.sample_rate != target_sr && !chunk.pcm_data.is_empty() {
                voxforge_audio::Resampler::resample(&chunk.pcm_data, chunk.sample_rate, target_sr)
            } else {
                chunk.pcm_data
            };
            sample_rate = target_sr;
            channels = chunk.channels;
            if !pcm.is_empty() {
                parts.push(GenericPart::Speech(pcm));
            }
        }
    }

    if let Some(sr) = speech_sample_rate {
        sample_rate = sr;
    }

    // Stitch speech chunks with equal-power crossfades, but never fade
    // procedural events/pauses into surrounding speech.
    let mut final_pcm = Vec::new();
    let mut speech_group: Vec<Vec<i16>> = Vec::new();
    for part in parts {
        match part {
            GenericPart::Event(tag) => {
                flush_speech_group(&mut speech_group, &mut final_pcm, sample_rate, crossfade_ms);
                let event_pcm = ParalinguisticSynthesizer::synthesize_event(tag, sample_rate);
                final_pcm.extend_from_slice(&event_pcm);
            }
            GenericPart::Speech(pcm) => speech_group.push(pcm),
        }
    }
    flush_speech_group(&mut speech_group, &mut final_pcm, sample_rate, crossfade_ms);

    // The cloned-voice path consumed `instruct` inside the engine, and the
    // tagged generic path already applied per-segment style while splitting
    // whisper spans; every other engine reaching here does not consume it, so
    // apply delivery style once to keep the studio control meaningful.
    if !tagged_input {
        if let Some(instruct) = payload.instruct.as_deref().filter(|s| !s.trim().is_empty()) {
            if !final_pcm.is_empty() {
                voxforge_audio::apply_instruct_style(&mut final_pcm, sample_rate, instruct);
            }
        }
    }

    let elapsed = start.elapsed();
    state
        .metrics
        .record_synthesis(elapsed.as_millis() as u64, final_pcm.len());

    let audio_chunk = AudioChunk {
        pcm_data: final_pcm,
        sample_rate,
        channels,
        is_final: true,
    };
    encode_chunk_to_response(
        audio_chunk,
        payload.response_format,
        payload.precision,
        None,
    )
    .await
}

fn flush_speech_group(
    group: &mut Vec<Vec<i16>>,
    out: &mut Vec<i16>,
    sample_rate: u32,
    crossfade_ms: u32,
) {
    match group.len() {
        0 => {}
        1 => out.extend_from_slice(&group[0]),
        _ => {
            let merged = {
                let slices: Vec<&[i16]> = group.iter().map(|v| v.as_slice()).collect();
                AudioMerger::concatenate_with_equal_power_crossfade(
                    &slices,
                    sample_rate,
                    crossfade_ms,
                )
            };
            out.extend_from_slice(&merged);
        }
    }
    group.clear();
}

fn split_text_into_chunks(text: &str, max_chunk_chars: usize) -> Vec<String> {
    voxforge_pronunciation::chunk_text(text, max_chunk_chars)
}

/// Returns true when a segment contains at least one Unicode letter or digit.
/// Skipping punctuation-only chunks trailing after cue tags (e.g. `"."` after
/// `[sigh]` or `"\""` after `[/whisper]`) stops cloud TTS relays from failing
/// with an empty audio stream.
fn has_speakable_text(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}

/// Scale a generic-engine speed request by the instruct `rate_scale` so
/// delivery directives like "urgent" / "slow pace" also change pace on
/// engines that only receive a speed multiplier (Edge, Kokoro, Piper, ...).
fn effective_generic_speed(speed: f32, instruct: Option<&str>) -> f32 {
    let scale = voxforge_audio::InstructModulation::from_str_opt(instruct).rate_scale;
    (speed.clamp(0.25, 4.0) * scale).clamp(0.25, 4.0)
}

/// Combine a request-level delivery directive with an inline `[whisper]` span
/// into one directive string so modulation is applied once (never twice).
fn combined_segment_instruct(base: Option<&str>, whispered: bool) -> Option<String> {
    let base = base.map(str::trim).filter(|s| !s.is_empty());
    match (base, whispered) {
        (Some(b), true) => {
            if b.to_ascii_lowercase().contains("whisper") {
                Some(b.to_string())
            } else {
                Some(format!("{b}, whisper"))
            }
        }
        (Some(b), false) => Some(b.to_string()),
        (None, true) => Some("whisper soft".to_string()),
        (None, false) => None,
    }
}

/// Track `[whisper]` / `[/whisper]` span state across chunk boundaries.
fn whisper_state_after(text: &str, mut open: bool) -> bool {
    let mut cursor = 0usize;
    while let Some(open_idx) = text[cursor..].find('[') {
        let tag_start = cursor + open_idx;
        let Some(close_idx) = text[tag_start..].find(']') else {
            break;
        };
        let tag_end = tag_start + close_idx;
        let tag = text[tag_start + 1..tag_end].trim().to_ascii_lowercase();
        match tag.as_str() {
            "whisper" | "whispered" => open = true,
            "/whisper" | "/whispered" => open = false,
            _ => {}
        }
        cursor = tag_end + 1;
    }
    open
}

fn validate_stream_format(
    format: AudioContainerFormat,
    instance: &str,
) -> Result<(), (StatusCode, Json<ProblemDetails>)> {
    match format {
        // `Wav` stays allowed because it is `AudioContainerFormat::default()`, so
        // callers omitting `response_format` keep working. Reject compressed formats
        // instead of silently returning raw PCM bytes.
        AudioContainerFormat::Pcm | AudioContainerFormat::Wav => Ok(()),
        other => Err((
            StatusCode::NOT_ACCEPTABLE,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/format-not-supported".to_string(),
                title: "Output Format Not Supported".to_string(),
                status: StatusCode::NOT_ACCEPTABLE.as_u16(),
                detail: format!(
                    "Streaming synthesis returns raw 16-bit PCM ('audio/pcm'); requested '{other:?}'. Use 'pcm' (or omit 'response_format')."
                ),
                instance: instance.to_string(),
            }),
        )),
    }
}

async fn synthesize_cloned_profile_chunks(
    state: &AppState,
    payload: &OpenAiSpeechRequest,
    profile: &voxforge_core::models::VoiceProfile,
    instance: &str,
) -> Result<(AudioChunk, Option<Vec<f32>>, ClonedSynthesisMeta), (StatusCode, Json<ProblemDetails>)>
{
    let engine_opt = state.engine_registry.get(&profile.engine_id).await;
    let target_engine = match engine_opt {
        Some(e) => Some(e),
        None => state.engine_registry.get("qwen3-tts").await,
    };
    let engine = target_engine
        .filter(|e| e.supports_cloning())
        .ok_or_else(|| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/cloning-failed"
                        .to_string(),
                    title: "Cloning Engine Unavailable".to_string(),
                    status: StatusCode::SERVICE_UNAVAILABLE.as_u16(),
                    detail: format!(
                        "No cloning-capable engine registered for profile '{}'",
                        profile.id
                    ),
                    instance: instance.to_string(),
                }),
            )
        })?;

    // Keep the sidecar alive for the whole synthesis and lazily start it when
    // this profile actually needs neural cloning. The lease is acquired before
    // ensure so the idle reaper can never stop it between the two steps.
    let _sidecar_lease = crate::sidecar_supervisor::begin_request_lease();
    let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;

    let effective_lang = payload
        .language
        .as_deref()
        .filter(|s| !s.trim().is_empty() && !s.eq_ignore_ascii_case("AUTO"))
        .map(voxforge_engine::qwen3::normalize_cloned_target_language);
    let chunks = split_text_into_chunks(&payload.input, 800);
    let mut whisper_open = false;
    let crossfade_ms = payload.crossfade_ms.unwrap_or(30);
    let mut pcm_chunks: Vec<Vec<i16>> = Vec::with_capacity(chunks.len());
    let mut f32_chunks: Vec<Vec<f32>> = Vec::with_capacity(chunks.len());
    let mut all_chunks_have_f32 = true;
    let mut sample_rate = 24000;
    let mut channels = 1;
    let mut synthesis_meta = ClonedSynthesisMeta::default();

    for raw_chunk_text in chunks {
        // Carry an open [whisper] span across the 800-char chunk boundary so
        // the next chunk continues whispering instead of reverting to voice.
        let chunk_text = if whisper_open {
            format!("[whisper] {raw_chunk_text}")
        } else {
            raw_chunk_text.clone()
        };
        whisper_open = whisper_state_after(&raw_chunk_text, whisper_open);
        let norm_lang = effective_pronunciation_language(
            &chunk_text,
            effective_lang
                .as_deref()
                .or(Some(profile.language.as_str())),
        );
        let cloned_req = voxforge_core::models::ClonedSynthesisRequest {
            text: state
                .pronunciation
                .process_neural_narration(&chunk_text, norm_lang.as_deref()),
            profile: profile.clone(),
            speed: payload.speed,
            pitch: payload.pitch.unwrap_or(0.0),
            format: payload.response_format,
            language: effective_lang.clone(),
            instruct: payload.instruct.clone(),
            num_step: payload.num_step,
            seed: payload.seed,
            precision: payload.precision,
            preprocess_prompt: payload.preprocess_prompt,
            split_sentences: payload.split_sentences,
            sentence_pause_ms: payload.sentence_pause_ms,
            isolate_vocals: payload.isolate_vocals,
            mastering: payload.mastering,
            mastering_profile: payload.mastering_profile.clone(),
            allow_tone_match: payload.allow_tone_match,
        };
        let (chunk, opt_f32, chunk_meta) = engine
            .synthesize_cloned_hq_with_meta(&cloned_req)
            .await
            .map_err(|e| {
                let status = match &e {
                    VoxForgeError::Config(_) => StatusCode::UNPROCESSABLE_ENTITY,
                    VoxForgeError::Engine(_) => StatusCode::SERVICE_UNAVAILABLE,
                    _ => StatusCode::INTERNAL_SERVER_ERROR,
                };
                let err = ProblemDetails {
                    problem_type: match status {
                        StatusCode::SERVICE_UNAVAILABLE => {
                            "https://www.voxforge.run.place/errors/cloning-failed"
                        }
                        _ => "https://www.voxforge.run.place/errors/cloned-synthesis-failure",
                    }
                    .to_string(),
                    title: match status {
                        StatusCode::UNPROCESSABLE_ENTITY => "Cloned Synthesis Rejected",
                        StatusCode::SERVICE_UNAVAILABLE => "Neural Sidecar Unavailable",
                        _ => "Cloned Synthesis Error",
                    }
                    .to_string(),
                    status: status.as_u16(),
                    detail: e.to_string(),
                    instance: instance.to_string(),
                };
                (status, Json(err))
            })?;
        merge_synthesis_meta(&mut synthesis_meta, &chunk_meta);
        sample_rate = chunk.sample_rate;
        channels = chunk.channels;
        pcm_chunks.push(chunk.pcm_data);
        if let Some(f32_buf) = opt_f32 {
            f32_chunks.push(f32_buf);
        } else {
            all_chunks_have_f32 = false;
        }
    }

    let final_f32 = if all_chunks_have_f32 && !f32_chunks.is_empty() {
        Some(if f32_chunks.len() == 1 {
            f32_chunks.remove(0)
        } else {
            let slices: Vec<&[f32]> = f32_chunks.iter().map(|v| v.as_slice()).collect();
            AudioMerger::concatenate_f32_with_equal_power_crossfade(
                &slices,
                sample_rate,
                crossfade_ms,
            )
        })
    } else {
        None
    };

    let final_pcm = if pcm_chunks.len() == 1 {
        pcm_chunks.remove(0)
    } else if pcm_chunks.is_empty() {
        Vec::new()
    } else {
        let slices: Vec<&[i16]> = pcm_chunks.iter().map(|v| v.as_slice()).collect();
        AudioMerger::concatenate_with_equal_power_crossfade(&slices, sample_rate, crossfade_ms)
    };

    Ok((
        AudioChunk {
            pcm_data: final_pcm,
            sample_rate,
            channels,
            is_final: true,
        },
        final_f32,
        synthesis_meta,
    ))
}

fn slice_audio_chunk_into_stream(chunk: AudioChunk) -> mpsc::Receiver<CoreResult<AudioChunk>> {
    let (tx, rx) = mpsc::channel(16);
    tokio::spawn(async move {
        let chunk_size = ((chunk.sample_rate as usize) / 10).max(1);
        let total = chunk.pcm_data.len();
        let mut offset = 0;
        while offset < total {
            let end = (offset + chunk_size).min(total);
            let sub = AudioChunk {
                sample_rate: chunk.sample_rate,
                channels: chunk.channels,
                pcm_data: chunk.pcm_data[offset..end].to_vec(),
                is_final: end >= total,
            };
            if tx.send(Ok(sub)).await.is_err() {
                break;
            }
            offset = end;
        }
    });
    rx
}

pub async fn synthesize_speech_stream(
    State(state): State<AppState>,
    Json(payload): Json<OpenAiSpeechRequest>,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    validate_speech_request(&payload)?;
    validate_stream_format(payload.response_format, "/v1/audio/speech/stream")?;
    let mut _stream_sidecar_lease: Option<crate::sidecar_supervisor::SidecarLease> = None;

    let (mut rx, synthesis_meta, apply_instruct): (
        mpsc::Receiver<CoreResult<AudioChunk>>,
        Option<ClonedSynthesisMeta>,
        bool,
    ) = if let Some(profile) = state.voice_profiles.find(&payload.voice).await {
        let (chunk, _f32, meta) =
            synthesize_cloned_profile_chunks(&state, &payload, &profile, "/v1/audio/speech/stream")
                .await?;
        (slice_audio_chunk_into_stream(chunk), Some(meta), false)
    } else {
        let (engine, voice) = resolve_engine_and_voice(&state, &payload).await?;
        ensure_engine_runtime_ready(engine.as_ref(), &voice, "/v1/audio/speech/stream").await?;
        let needs_sidecar_fallback = matches!(
            voxforge_engine::qwen3::detect_script_lang(&payload.input),
            "pa" | "or"
        );
        if needs_sidecar_fallback {
            _stream_sidecar_lease = Some(crate::sidecar_supervisor::begin_request_lease());
            let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
        }

        let rx = if has_paralinguistic_tags(&payload.input) {
            let (tx, rx) = mpsc::channel(16);
            let seg_state = state.clone();
            let seg_engine = engine.clone();
            let seg_voice = voice.clone();
            let seg_payload = payload.clone();
            tokio::spawn(async move {
                stream_tagged_segments(tx, seg_state, seg_engine, seg_payload, seg_voice).await;
            });
            rx
        } else {
            let eff_lang = payload
                .language
                .as_deref()
                .filter(|s| !s.trim().is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                .or(Some(voice.language.as_str()));
            let synth_lang = effective_pronunciation_language(&payload.input, eff_lang);
            let synth_req = SynthesisRequest {
                text: state
                    .pronunciation
                    .process_with_language(&payload.input, synth_lang.as_deref()),
                voice_id: voice.id.clone(),
                speed: effective_generic_speed(payload.speed, payload.instruct.as_deref()),
                pitch: payload.pitch.unwrap_or(0.0),
                format: payload.response_format,
            };
            engine.synthesize_stream(&synth_req).await.map_err(|e| {
                let (status_code, detail) = if matches!(&e, VoxForgeError::VoiceNotFound(_)) {
                    (StatusCode::NOT_FOUND.as_u16(), e.to_string())
                } else {
                    e.classify_synthesis_error()
                };
                let err = ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/synthesis-failure"
                        .to_string(),
                    title: "Streaming Synthesis Error".to_string(),
                    status: status_code,
                    detail,
                    instance: "/v1/audio/speech/stream".to_string(),
                };
                (
                    StatusCode::from_u16(status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                    Json(err),
                )
            })?
        };
        // Tagged streams apply the combined request+whisper directive per
        // segment inside stream_tagged_segments; applying it again here would
        // modulate whisper spans twice and diverge from the non-stream path.
        let apply_instruct = !has_paralinguistic_tags(&payload.input);
        (rx, None, apply_instruct)
    };

    // Wait for the first chunk before committing HTTP 200 so chunk-1 errors return
    // proper HTTP error status codes and headers report the real sample rate/channels.
    let first_chunk = match rx.recv().await {
        Some(Ok(chunk)) => chunk,
        Some(Err(e)) => {
            let (status_code, detail) = if matches!(&e, VoxForgeError::VoiceNotFound(_)) {
                (StatusCode::NOT_FOUND.as_u16(), e.to_string())
            } else {
                e.classify_synthesis_error()
            };
            return Err((
                StatusCode::from_u16(status_code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/synthesis-failure"
                        .to_string(),
                    title: "Streaming Synthesis Error".to_string(),
                    status: status_code,
                    detail,
                    instance: "/v1/audio/speech/stream".to_string(),
                }),
            ));
        }
        None => {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/synthesis-failure"
                        .to_string(),
                    title: "Empty Stream Output".to_string(),
                    status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                    detail: "Synthesis stream completed with no audio samples".to_string(),
                    instance: "/v1/audio/speech/stream".to_string(),
                }),
            ));
        }
    };

    let stream_sample_rate = first_chunk.sample_rate;
    let stream_channels = first_chunk.channels;
    let instruct_filter = if apply_instruct {
        payload.instruct.clone().filter(|s| !s.trim().is_empty())
    } else {
        None
    };

    let mut pending_first = Some(first_chunk);
    let stream = poll_fn(move |cx| {
        if let Some(mut chunk) = pending_first.take() {
            if let Some(instruct) = instruct_filter.as_deref() {
                if !chunk.pcm_data.is_empty() {
                    voxforge_audio::apply_instruct_style(
                        &mut chunk.pcm_data,
                        chunk.sample_rate,
                        instruct,
                    );
                }
            }
            let bytes: Vec<u8> = chunk
                .pcm_data
                .iter()
                .flat_map(|s| s.to_le_bytes())
                .collect();
            return std::task::Poll::Ready(Some(Ok::<_, std::io::Error>(Bytes::from(bytes))));
        }

        match rx.poll_recv(cx) {
            std::task::Poll::Ready(Some(Ok(mut chunk))) => {
                if let Some(instruct) = instruct_filter.as_deref() {
                    if !chunk.pcm_data.is_empty() {
                        voxforge_audio::apply_instruct_style(
                            &mut chunk.pcm_data,
                            chunk.sample_rate,
                            instruct,
                        );
                    }
                }
                let bytes: Vec<u8> = chunk
                    .pcm_data
                    .iter()
                    .flat_map(|s| s.to_le_bytes())
                    .collect();
                std::task::Poll::Ready(Some(Ok::<_, std::io::Error>(Bytes::from(bytes))))
            }
            std::task::Poll::Ready(Some(Err(e))) => {
                warn!("Streaming synthesis chunk error: {e}");
                std::task::Poll::Ready(Some(Err(std::io::Error::other(e.to_string()))))
            }
            std::task::Poll::Ready(None) => std::task::Poll::Ready(None),
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    });

    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, HeaderValue::from_static("audio/pcm"))
        .header(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"))
        .header(
            header::TRANSFER_ENCODING,
            HeaderValue::from_static("chunked"),
        )
        .body(Body::from_stream(stream))
        .map_err(|e| {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/internal".to_string(),
                title: "Internal Error".to_string(),
                status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                detail: e.to_string(),
                instance: "/v1/audio/speech/stream".to_string(),
            };
            (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
        })?;

    insert_header_string(
        &mut response,
        "x-voxforge-sample-rate",
        &stream_sample_rate.to_string(),
    );
    insert_header_string(
        &mut response,
        "x-voxforge-channels",
        &stream_channels.to_string(),
    );
    if let Some(ref meta) = synthesis_meta {
        apply_synthesis_meta_headers(&mut response, meta);
    }

    Ok(response)
}

/// Stream a tagged prompt one segment at a time, splicing procedural emotion
/// events inline and applying the whisper delivery style to whisper spans.
async fn stream_tagged_segments(
    tx: mpsc::Sender<CoreResult<AudioChunk>>,
    state: AppState,
    engine: Arc<dyn TtsEngine>,
    payload: OpenAiSpeechRequest,
    voice: Voice,
) {
    let mut stream_sample_rate: Option<u32> = None;
    let mut channels = 1u16;
    let mut pending_events: Vec<voxforge_audio::ParalinguisticTag> = Vec::new();

    for seg in parse_paralinguistic_text(&payload.input) {
        let (text, whispered) = match seg {
            ParalinguisticSegment::Emotion(tag) => {
                pending_events.push(tag);
                continue;
            }
            ParalinguisticSegment::Text(text) => (text, false),
            ParalinguisticSegment::Whisper(text) => (text, true),
        };

        let eff_lang = payload
            .language
            .as_deref()
            .filter(|s| !s.trim().is_empty() && !s.eq_ignore_ascii_case("AUTO"))
            .or(Some(voice.language.as_str()));
        let seg_instruct = combined_segment_instruct(payload.instruct.as_deref(), whispered);
        let generic_speed = effective_generic_speed(payload.speed, payload.instruct.as_deref());
        for chunk_text in split_text_into_chunks(&text, 800) {
            if !has_speakable_text(&chunk_text) {
                continue;
            }
            let synth_lang = effective_pronunciation_language(&chunk_text, eff_lang);
            let synth_req = SynthesisRequest {
                text: state
                    .pronunciation
                    .process_with_language(&chunk_text, synth_lang.as_deref()),
                voice_id: voice.id.clone(),
                speed: generic_speed,
                pitch: payload.pitch.unwrap_or(0.0),
                format: payload.response_format,
            };

            let mut rx = match engine.synthesize_stream(&synth_req).await {
                Ok(r) => r,
                Err(e) => {
                    let _ = tx.send(Err(e)).await;
                    return;
                }
            };
            while let Some(chunk_res) = rx.recv().await {
                match chunk_res {
                    Ok(mut chunk) => {
                        if let Some(ins) = seg_instruct.as_deref() {
                            if !chunk.pcm_data.is_empty() {
                                voxforge_audio::apply_instruct_style(
                                    &mut chunk.pcm_data,
                                    chunk.sample_rate,
                                    ins,
                                );
                            }
                        }
                        let target_sr = match stream_sample_rate {
                            Some(sr) => sr,
                            None => {
                                let sr = chunk.sample_rate;
                                stream_sample_rate = Some(sr);
                                channels = chunk.channels;
                                // Leading cues were buffered until the engine
                                // revealed its real output rate.
                                for tag in pending_events.drain(..) {
                                    let event_pcm =
                                        ParalinguisticSynthesizer::synthesize_event(tag, sr);
                                    if event_pcm.is_empty() {
                                        continue;
                                    }
                                    let event_chunk = AudioChunk {
                                        pcm_data: event_pcm,
                                        sample_rate: sr,
                                        channels,
                                        is_final: false,
                                    };
                                    if tx.send(Ok(event_chunk)).await.is_err() {
                                        return;
                                    }
                                }
                                sr
                            }
                        };
                        if chunk.sample_rate != target_sr && !chunk.pcm_data.is_empty() {
                            chunk.pcm_data = voxforge_audio::Resampler::resample(
                                &chunk.pcm_data,
                                chunk.sample_rate,
                                target_sr,
                            );
                        }
                        chunk.sample_rate = target_sr;
                        chunk.channels = channels;
                        if tx.send(Ok(chunk)).await.is_err() {
                            return;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(e)).await;
                        return;
                    }
                }
            }
        }
    }

    if !pending_events.is_empty() {
        let sr = stream_sample_rate.unwrap_or(voice.sample_rate_hz);
        for tag in pending_events {
            let event_pcm = ParalinguisticSynthesizer::synthesize_event(tag, sr);
            if event_pcm.is_empty() {
                continue;
            }
            let event_chunk = AudioChunk {
                pcm_data: event_pcm,
                sample_rate: sr,
                channels,
                is_final: false,
            };
            if tx.send(Ok(event_chunk)).await.is_err() {
                return;
            }
        }
    }
}

pub async fn speech_websocket(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    if !crate::middleware::request_origin_allowed(&headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/forbidden-origin".to_string(),
                title: "Cross-Origin WebSocket Blocked".to_string(),
                status: StatusCode::FORBIDDEN.as_u16(),
                detail: "Cross-origin WebSocket connections are not permitted.".to_string(),
                instance: "/v1/audio/speech/ws".to_string(),
            }),
        )
            .into_response();
    }
    ws.max_message_size(1024 * 1024)
        .max_frame_size(1024 * 1024)
        .on_upgrade(|socket| handle_speech_socket(socket, state))
}

const WS_MAX_MESSAGES_PER_WINDOW: usize = 600;
const WS_RATE_WINDOW: Duration = Duration::from_secs(60);

async fn handle_speech_socket(mut socket: WebSocket, state: AppState) {
    let mut message_times: VecDeque<Instant> = VecDeque::new();
    while let Some(msg_res) = socket.recv().await {
        let msg = match msg_res {
            Ok(m) => m,
            Err(_) => break,
        };

        match msg {
            Message::Text(text) => {
                let now = Instant::now();
                while message_times
                    .front()
                    .is_some_and(|t| now.duration_since(*t) >= WS_RATE_WINDOW)
                {
                    message_times.pop_front();
                }
                if message_times.len() >= WS_MAX_MESSAGES_PER_WINDOW {
                    let _ = socket
                        .send(Message::Text(
                            json!({ "error": "WebSocket message rate limit exceeded" })
                                .to_string()
                                .into(),
                        ))
                        .await;
                    break;
                }
                message_times.push_back(now);

                let req: OpenAiSpeechRequest = match serde_json::from_str(&text) {
                    Ok(r) => r,
                    Err(e) => {
                        let _ = socket
                            .send(Message::Text(
                                json!({ "error": format!("Invalid JSON: {e}") })
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                        continue;
                    }
                };

                if let Err((_status, err_json)) = validate_speech_request(&req) {
                    let _ = socket
                        .send(Message::Text(
                            json!({ "error": err_json.detail }).to_string().into(),
                        ))
                        .await;
                    continue;
                }

                if let Err((_status, err_json)) =
                    validate_stream_format(req.response_format, "/v1/audio/speech/ws")
                {
                    let _ = socket
                        .send(Message::Text(
                            json!({ "error": err_json.detail }).to_string().into(),
                        ))
                        .await;
                    continue;
                }

                let (mut rx, cloned_meta, apply_ws_instruct): (
                    mpsc::Receiver<CoreResult<AudioChunk>>,
                    Option<ClonedSynthesisMeta>,
                    bool,
                ) = if let Some(profile) = state.voice_profiles.find(&req.voice).await {
                    match synthesize_cloned_profile_chunks(
                        &state,
                        &req,
                        &profile,
                        "/v1/audio/speech/ws",
                    )
                    .await
                    {
                        Ok((chunk, _f32, meta)) => {
                            (slice_audio_chunk_into_stream(chunk), Some(meta), false)
                        }
                        Err((_status, err_json)) => {
                            let _ = socket
                                .send(Message::Text(
                                    json!({ "error": err_json.detail }).to_string().into(),
                                ))
                                .await;
                            continue;
                        }
                    }
                } else {
                    let (engine, voice) = match resolve_engine_and_voice(&state, &req).await {
                        Ok(res) => res,
                        Err((_status, err_json)) => {
                            let _ = socket
                                .send(Message::Text(
                                    json!({ "error": err_json.detail }).to_string().into(),
                                ))
                                .await;
                            continue;
                        }
                    };

                    if let Err((_status, err_json)) =
                        ensure_engine_runtime_ready(engine.as_ref(), &voice, "/v1/audio/speech/ws")
                            .await
                    {
                        let _ = socket
                            .send(Message::Text(
                                json!({ "error": err_json.detail }).to_string().into(),
                            ))
                            .await;
                        continue;
                    }

                    // Honour paralinguistic tags on the socket surface too, so tagged
                    // prompts aren't read literally.
                    let rx = if has_paralinguistic_tags(&req.input) {
                        let (tx, rx) = mpsc::channel(16);
                        let seg_state = state.clone();
                        let seg_engine = engine.clone();
                        let seg_voice = voice.clone();
                        let seg_req = req.clone();
                        tokio::spawn(async move {
                            stream_tagged_segments(tx, seg_state, seg_engine, seg_req, seg_voice)
                                .await;
                        });
                        rx
                    } else {
                        let eff_lang = req
                            .language
                            .as_deref()
                            .filter(|s| !s.trim().is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                            .or(Some(voice.language.as_str()));
                        let synth_lang = effective_pronunciation_language(&req.input, eff_lang);
                        let synth_req = SynthesisRequest {
                            text: state
                                .pronunciation
                                .process_with_language(&req.input, synth_lang.as_deref()),
                            voice_id: voice.id,
                            speed: effective_generic_speed(
                                req.speed.clamp(0.25, 4.0),
                                req.instruct.as_deref(),
                            ),
                            pitch: req.pitch.unwrap_or(0.0).clamp(-50.0, 50.0),
                            format: req.response_format,
                        };
                        match engine.synthesize_stream(&synth_req).await {
                            Ok(r) => r,
                            Err(e) => {
                                let _ = socket
                                    .send(Message::Text(
                                        json!({ "error": e.to_string() }).to_string().into(),
                                    ))
                                    .await;
                                continue;
                            }
                        }
                    };
                    let ws_apply_instruct = !has_paralinguistic_tags(&req.input);
                    (rx, None, ws_apply_instruct)
                };

                let ws_instruct = if apply_ws_instruct {
                    req.instruct.clone().filter(|s| !s.trim().is_empty())
                } else {
                    None
                };

                let mut sent_start = false;
                let mut total_samples = 0;
                let mut had_error = false;
                while let Some(chunk_res) = rx.recv().await {
                    match chunk_res {
                        Ok(mut chunk) => {
                            if !sent_start {
                                let mut start_ev = json!({
                                    "event": "start",
                                    "sample_rate": chunk.sample_rate,
                                    "channels": chunk.channels
                                });
                                if let Some(ref meta) = cloned_meta {
                                    if let Some(ref backend) = meta.backend {
                                        start_ev["backend"] = json!(backend);
                                    }
                                    if let Some(ref device) = meta.device {
                                        start_ev["device"] = json!(device);
                                    }
                                    if let Some(warnings) = meta.warnings_header_value() {
                                        start_ev["warnings"] = json!(warnings);
                                    }
                                }
                                if socket
                                    .send(Message::Text(start_ev.to_string().into()))
                                    .await
                                    .is_err()
                                {
                                    return;
                                }
                                sent_start = true;
                            }
                            if let Some(instruct) = ws_instruct.as_deref() {
                                if !chunk.pcm_data.is_empty() {
                                    voxforge_audio::apply_instruct_style(
                                        &mut chunk.pcm_data,
                                        chunk.sample_rate,
                                        instruct,
                                    );
                                }
                            }
                            total_samples += chunk.pcm_data.len();
                            let bytes: Vec<u8> = chunk
                                .pcm_data
                                .iter()
                                .flat_map(|s| s.to_le_bytes())
                                .collect();
                            if socket.send(Message::Binary(bytes.into())).await.is_err() {
                                return;
                            }
                        }
                        Err(e) => {
                            had_error = true;
                            let _ = socket
                                .send(Message::Text(
                                    json!({ "error": e.to_string() }).to_string().into(),
                                ))
                                .await;
                            break;
                        }
                    }
                }

                if !had_error {
                    let _ = socket
                        .send(Message::Text(
                            json!({ "event": "done", "total_samples": total_samples })
                                .to_string()
                                .into(),
                        ))
                        .await;
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse_request(value: serde_json::Value) -> OpenAiSpeechRequest {
        serde_json::from_value(value).expect("request fixture should deserialize")
    }

    #[test]
    fn test_validate_speech_request_accepts_new_neural_options() {
        let req = parse_request(json!({
            "model": "qwen3-tts",
            "input": "Hello from the studio.",
            "voice": "qwen3-cloned-test",
            "preprocess_prompt": false,
            "split_sentences": true,
            "sentence_pause_ms": 250,
            "isolate_vocals": true,
            "mastering": true,
            "mastering_profile": "intimate"
        }));
        assert_eq!(req.preprocess_prompt, Some(false));
        assert_eq!(req.split_sentences, Some(true));
        assert_eq!(req.sentence_pause_ms, Some(250));
        assert_eq!(req.isolate_vocals, Some(true));
        assert_eq!(req.mastering, Some(true));
        assert_eq!(req.mastering_profile.as_deref(), Some("intimate"));
        assert!(validate_speech_request(&req).is_ok());
    }

    #[test]
    fn test_validate_speech_request_rejects_non_audible_cue_only_input() {
        for bad_input in [
            "[whisper]",
            "[/whisper]",
            "[whisper][/whisper]",
            "[pause:0ms]",
        ] {
            let req = parse_request(json!({
                "model": "edge-tts",
                "input": bad_input,
                "voice": "en-US-AriaNeural"
            }));
            let (status, body) =
                validate_speech_request(&req).expect_err("non-audible cue-only input must fail");
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(
                body.0.problem_type,
                "https://www.voxforge.run.place/errors/empty-input"
            );
        }
        for ok_input in [
            "[pause:100ms]",
            "[laugh]",
            "[whisper]hi[/whisper]",
            "[whisper][pause:100ms]",
            "Say [laughing] now",
        ] {
            let req = parse_request(json!({
                "model": "edge-tts",
                "input": ok_input,
                "voice": "en-US-AriaNeural"
            }));
            assert!(
                validate_speech_request(&req).is_ok(),
                "input should be accepted: {ok_input}"
            );
        }
    }

    #[test]
    fn test_validate_speech_request_rejects_out_of_range_sentence_pause() {
        let req = parse_request(json!({
            "model": "qwen3-tts",
            "input": "Hello.",
            "voice": "qwen3-cloned-test",
            "sentence_pause_ms": 5001
        }));
        let (status, body) =
            validate_speech_request(&req).expect_err("pause above 5000ms must fail");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body.0.detail.contains("sentence_pause_ms"));
    }

    #[test]
    fn test_validate_speech_request_rejects_unknown_mastering_profile() {
        let req = parse_request(json!({
            "model": "qwen3-tts",
            "input": "Hello.",
            "voice": "qwen3-cloned-test",
            "mastering_profile": "cinema"
        }));
        let (status, body) = validate_speech_request(&req).expect_err("unknown profile must fail");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body.0.detail.contains("mastering_profile"));

        let upper = parse_request(json!({
            "model": "qwen3-tts",
            "input": "Hello.",
            "voice": "qwen3-cloned-test",
            "mastering_profile": "BROADCAST"
        }));
        assert!(validate_speech_request(&upper).is_ok());

        let empty = parse_request(json!({
            "model": "qwen3-tts",
            "input": "Hello.",
            "voice": "qwen3-cloned-test",
            "mastering_profile": ""
        }));
        assert!(validate_speech_request(&empty).is_ok());
    }

    #[test]
    fn test_merge_and_apply_synthesis_meta_headers() {
        let mut acc = ClonedSynthesisMeta {
            backend: Some("omnivoice".to_string()),
            warnings: vec!["first warning".to_string()],
            ..Default::default()
        };
        let next = ClonedSynthesisMeta {
            backend: Some("ignored".to_string()),
            device: Some("cpu".to_string()),
            transcript_source: Some("auto".to_string()),
            warnings: vec![
                "first warning".to_string(),
                "second warning".to_string(),
                "  ".to_string(),
            ],
        };
        merge_synthesis_meta(&mut acc, &next);
        assert_eq!(acc.backend.as_deref(), Some("omnivoice"));
        assert_eq!(acc.device.as_deref(), Some("cpu"));
        assert_eq!(acc.transcript_source.as_deref(), Some("auto"));
        assert_eq!(acc.warnings, vec!["first warning", "second warning"]);

        let mut response = Response::builder()
            .status(StatusCode::OK)
            .body(Body::empty())
            .expect("response should build");
        apply_synthesis_meta_headers(&mut response, &acc);
        assert_eq!(
            response
                .headers()
                .get("x-voxforge-backend")
                .and_then(|v| v.to_str().ok()),
            Some("omnivoice")
        );
        assert_eq!(
            response
                .headers()
                .get("x-voxforge-transcript-source")
                .and_then(|v| v.to_str().ok()),
            Some("auto")
        );
        assert_eq!(
            response
                .headers()
                .get("x-voxforge-warnings")
                .and_then(|v| v.to_str().ok()),
            Some("first warning | second warning")
        );
    }

    #[test]
    fn test_validate_stream_format_rejects_compressed_formats() {
        assert!(
            validate_stream_format(AudioContainerFormat::Pcm, "/v1/audio/speech/stream").is_ok()
        );
        assert!(
            validate_stream_format(AudioContainerFormat::Wav, "/v1/audio/speech/stream").is_ok()
        );
        for bad in [
            AudioContainerFormat::Mp3,
            AudioContainerFormat::Opus,
            AudioContainerFormat::Flac,
            AudioContainerFormat::Aac,
        ] {
            let (status, body) = validate_stream_format(bad, "/v1/audio/speech/stream")
                .expect_err("compressed stream format must be rejected");
            assert_eq!(status, StatusCode::NOT_ACCEPTABLE);
            assert!(body.0.detail.contains("audio/pcm"));
        }
    }

    #[test]
    fn test_effective_generic_speed_scales_with_instruct_rate() {
        assert!((effective_generic_speed(1.0, None) - 1.0).abs() < 1e-5);
        let fast = effective_generic_speed(1.0, Some("fast pace"));
        let slow = effective_generic_speed(1.0, Some("slow pace"));
        assert!(fast > 1.0, "fast pace should raise speed, got {fast}");
        assert!(slow < 1.0, "slow pace should lower speed, got {slow}");
        assert!(effective_generic_speed(4.0, Some("fast pace")) <= 4.0);
        assert!(effective_generic_speed(0.25, Some("slow pace")) >= 0.25);
    }

    #[test]
    fn test_combined_segment_instruct_merges_without_duplicating_whisper() {
        assert_eq!(combined_segment_instruct(None, false), None);
        assert_eq!(
            combined_segment_instruct(None, true).as_deref(),
            Some("whisper soft")
        );
        assert_eq!(combined_segment_instruct(Some("  "), false), None);
        assert_eq!(
            combined_segment_instruct(Some("cheerful"), false).as_deref(),
            Some("cheerful")
        );
        assert_eq!(
            combined_segment_instruct(Some("cheerful"), true).as_deref(),
            Some("cheerful, whisper")
        );
        assert_eq!(
            combined_segment_instruct(Some("whisper soft"), true).as_deref(),
            Some("whisper soft")
        );
        assert_eq!(
            combined_segment_instruct(Some("WHISPER"), true).as_deref(),
            Some("WHISPER")
        );
    }

    #[test]
    fn test_whisper_state_tracks_tags_across_chunk_boundaries() {
        assert!(!whisper_state_after("plain text", false));
        assert!(whisper_state_after("[whisper] starts", false));
        assert!(!whisper_state_after("[whisper] a [/whisper] b", false));
        assert!(whisper_state_after("still [whispered] open", false));
        assert!(!whisper_state_after("closing [/whisper]", true));
        // Already-open span stays open when next chunk has no tags.
        assert!(whisper_state_after("no tags here", true));
    }

    #[test]
    fn test_has_speakable_text_skips_punctuation_only_segments() {
        for punct in ["", "   ", ".", "...", "\".", "\"", "!", "?", "…"] {
            assert!(!has_speakable_text(punct), "expected skip for {punct:?}");
        }
        for spoken in ["Hello", "123", "മലയാളം", "नमस्ते", "مرحبا", "你好", "a."]
        {
            assert!(has_speakable_text(spoken), "expected keep for {spoken:?}");
        }
    }
}
