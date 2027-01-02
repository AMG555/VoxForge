//! Speech-to-Speech (Voice Conversion / Neural Voice Changer) endpoints.
//!
//! | Method | Path                         | Description                             |
//! |--------|------------------------------|-----------------------------------------|
//! | POST   | `/v1/audio/speech-to-speech` | Convert source voice audio into target voice |
//! | POST   | `/v1/audio/voice-conversion` | Alias for speech-to-speech              |

use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderValue, StatusCode},
    response::Response,
    Json,
};
use serde::Deserialize;
use tracing::warn;
use voxforge_asr::TranscriptionOptions;
use voxforge_audio::WavEncoder;
use voxforge_core::error::{ProblemDetails, VoxForgeError};
use voxforge_core::models::{AudioContainerFormat, ClonedSynthesisRequest};
use voxforge_engine::{ClonedSynthesisMeta, SynthesisRequest};

use crate::routes::cloning::{decode_b64_bytes, looks_like_hex};
use crate::routes::speech::apply_synthesis_meta_headers;
use crate::state::AppState;

#[derive(Debug, Clone, Deserialize)]
pub struct SpeechToSpeechRequest {
    /// Base64-encoded audio (WAV, MP3, OGG, FLAC, M4A, or legacy raw PCM16).
    /// WebM/Opus is rejected by the server decoder; the Studio Voice Changer
    /// normalizes microphone recordings and browser-decodable files to WAV first.
    pub audio_base64: String,
    /// Target voice profile or voice ID to convert into.
    pub target_voice: String,
    /// Synthesis speed factor (0.5 - 2.5). Default: 1.0.
    #[serde(default = "default_speed")]
    pub speed: f32,
    /// Whether to estimate playback speed from the source duration so the
    /// re-synthesized speech roughly matches the source pace. Original pauses
    /// and timing details are not preserved (the source is transcribed and
    /// re-synthesized from text).
    #[serde(default)]
    pub preserve_tempo: bool,
    /// Optional explicit output/source language code (e.g. ml-IN, en-US, arb).
    #[serde(default)]
    pub language: Option<String>,
    /// Optional emotion / prosody instruction.
    #[serde(default)]
    pub instruct: Option<String>,
    /// Optional deterministic seed.
    #[serde(default)]
    pub seed: Option<u64>,
    /// Optional bit depth (16, 24, 32).
    #[serde(default)]
    pub precision: Option<u16>,
    /// Output container format.
    #[serde(default)]
    pub response_format: AudioContainerFormat,
    /// Optional ASR engine id used to transcribe the source audio (e.g.
    /// "whisper-base", "mock-asr"). Defaults to the registry's default engine.
    #[serde(default)]
    pub asr_model: Option<String>,
    /// Forwarded neural sidecar options (see `ClonedSynthesisRequest`).
    #[serde(default)]
    pub preprocess_prompt: Option<bool>,
    #[serde(default)]
    pub split_sentences: Option<bool>,
    #[serde(default)]
    pub sentence_pause_ms: Option<u32>,
    #[serde(default)]
    pub isolate_vocals: Option<bool>,
    #[serde(default)]
    pub mastering: Option<bool>,
    #[serde(default)]
    pub mastering_profile: Option<String>,
    /// Explicit opt-in to non-neural Tone Match (Edge-TTS + DSP) when no
    /// cloning-capable neural sidecar is ready.
    #[serde(default)]
    pub allow_tone_match: bool,
}

pub const MAX_AUDIO_PAYLOAD_CHARS: usize = 32 * 1024 * 1024;

fn default_speed() -> f32 {
    1.0
}

#[cfg(test)]
fn decode_b64(input: &str) -> Option<Vec<u8>> {
    decode_b64_bytes(input).ok()
}

fn decode_audio(payload: &str) -> Result<(Vec<i16>, u32), String> {
    let clean = if let Some(idx) = payload.find(',') {
        payload[idx + 1..].trim()
    } else {
        payload.trim()
    };

    let bytes = if looks_like_hex(clean) {
        hex::decode(clean).map_err(|e| format!("Invalid hex audio payload: {e}"))?
    } else {
        decode_b64_bytes(clean).or_else(|_| {
            hex::decode(clean).map_err(|_| {
                "Invalid audio payload: expected valid base64 or hex encoding".to_string()
            })
        })?
    };

    if bytes.is_empty() {
        return Err("Decoded audio payload is empty".to_string());
    }

    // RIFF/WAVE is decoded through the shared WAV decoder (16/24/32-bit int and
    // 32-bit float, stereo downmix, header validation).
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        let (samples, sr) = voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(&bytes)
            .map_err(|e| format!("Invalid WAV container: {e}"))?;
        return Ok((samples, sr));
    }

    // Compressed containers supported by the bundled symphonia decoder
    // (MP3, OGG/Vorbis, FLAC, M4A/AAC/ALAC). Previously these bytes fell through
    // to the raw-PCM branch and were reinterpreted as 16 kHz samples, yielding a
    // garbage "transcript" from noise.
    if bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        return Err(
            "WebM/Opus audio is not supported by the server decoder; send WAV, MP3, OGG, FLAC, or M4A audio (the Studio Voice Changer normalizes recordings automatically)"
                .to_string(),
        );
    }
    if voxforge_engine::qwen3::looks_like_compressed_audio(&bytes) {
        let (samples, sr) = voxforge_engine::qwen3::decode_compressed_audio_to_pcm16(&bytes)?;
        if samples.is_empty() {
            return Err("Compressed audio decoded to zero samples".to_string());
        }
        return Ok((samples, sr));
    }

    // Legacy raw 16-bit little-endian PCM fallback (16 kHz contract).
    if bytes.len() % 2 != 0 {
        return Err("Raw PCM payload byte length must be even (16-bit samples)".to_string());
    }
    let samples: Vec<i16> = bytes
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    if samples.is_empty() {
        return Err("Decoded audio payload is empty".to_string());
    }
    Ok((samples, 16000))
}

/// Convert spoken audio into target voice.
pub async fn speech_to_speech(
    State(state): State<AppState>,
    Json(payload): Json<SpeechToSpeechRequest>,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    if payload.audio_base64.trim().is_empty() {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/empty-payload".to_string(),
            title: "Missing Audio Payload".to_string(),
            status: StatusCode::BAD_REQUEST.as_u16(),
            detail: "The 'audio_base64' parameter must not be empty".to_string(),
            instance: "/v1/audio/speech-to-speech".to_string(),
        };
        return Err((StatusCode::BAD_REQUEST, Json(err)));
    }

    if payload.audio_base64.len() > MAX_AUDIO_PAYLOAD_CHARS {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/payload-too-large".to_string(),
            title: "Audio Payload Too Large".to_string(),
            status: StatusCode::PAYLOAD_TOO_LARGE.as_u16(),
            detail: format!(
                "The 'audio_base64' payload exceeds the 32MB limit (was {} bytes)",
                payload.audio_base64.len()
            ),
            instance: "/v1/audio/speech-to-speech".to_string(),
        };
        return Err((StatusCode::PAYLOAD_TOO_LARGE, Json(err)));
    }

    // The encoder treats any precision other than 24/32 as 16-bit, so an
    // unsupported value would silently downgrade the output instead of erroring.
    if let Some(p) = payload.precision {
        if !matches!(p, 16 | 24 | 32) {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-precision".to_string(),
                title: "Invalid Audio Precision".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: format!("'precision' must be 16, 24, or 32 (got {p})"),
                instance: "/v1/audio/speech-to-speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    // This endpoint always returns a RIFF/WAVE body (the handler sets the
    // content-type and encodes WAV). A request for mp3/opus/flac/aac/pcm used to
    // be accepted and answered with WAV bytes, so the caller decoded garbage.
    // Reject anything that is not WAV instead of silently substituting it.
    if payload.response_format != AudioContainerFormat::Wav {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/format-not-supported".to_string(),
            title: "Output Format Not Supported".to_string(),
            status: StatusCode::NOT_ACCEPTABLE.as_u16(),
            detail: format!(
                "Voice conversion always returns WAV; requested '{:?}'. Use response_format 'wav'.",
                payload.response_format
            ),
            instance: "/v1/audio/speech-to-speech".to_string(),
        };
        return Err((StatusCode::NOT_ACCEPTABLE, Json(err)));
    }

    // Reject malformed language tags up front instead of letting them reach
    // ASR or pronunciation logic and silently collapse to English.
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
                instance: "/v1/audio/speech-to-speech".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }

    let (pcm_samples, sample_rate) = decode_audio(&payload.audio_base64).map_err(|detail| {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/invalid-audio-input".to_string(),
            title: "Invalid Audio Input".to_string(),
            status: StatusCode::BAD_REQUEST.as_u16(),
            detail,
            instance: "/v1/audio/speech-to-speech".to_string(),
        };
        (StatusCode::BAD_REQUEST, Json(err))
    })?;

    // 1. Transcribe source speech and capture the language actually detected
    // from the audio. The neural sidecar is only used when no explicit
    // non-Whisper ASR engine was requested, so `asr_model` is honored.
    let source_duration_sec = pcm_samples.len() as f64 / sample_rate.max(1) as f64;
    // Speech conversion may use the sidecar for ASR and/or cloning; hold one
    // lease for the whole request and lazily start it if it is not warm.
    let _sidecar_lease = crate::sidecar_supervisor::begin_request_lease();
    let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
    let mut detected_language: Option<String> = None;
    let mut detected_probability: Option<f32> = None;
    let sidecar_eligible =
        crate::routes::asr::sidecar_should_handle_model(payload.asr_model.as_deref());
    let mut sidecar_transcription: Option<(String, f64)> = None;
    if sidecar_eligible {
        if let Some(neural) = crate::routes::asr::try_sidecar_transcribe_detailed(
            &payload.audio_base64,
            payload.language.as_deref(),
            state.sidecar_autodetect,
        )
        .await
        {
            detected_language = neural
                .detected_language
                .as_deref()
                .map(voxforge_engine::qwen3::normalize_detected_language_code)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("und"));
            detected_probability = neural.language_probability;
            if neural.valid && !neural.text.trim().is_empty() {
                sidecar_transcription = Some((neural.text, source_duration_sec));
            }
        }
    }
    let (raw_text, measured_duration) = if let Some(found) = sidecar_transcription {
        found
    } else {
        let asr_engine = if let Some(model_id) = payload.asr_model.as_deref() {
            // An explicitly requested ASR engine that is not registered is an
            // error, not a silent fall back to the default engine.
            state.asr_registry.get(model_id).await.ok_or_else(|| {
                let err = ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/asr-engine-not-found"
                        .to_string(),
                    title: "ASR Engine Not Found".to_string(),
                    status: StatusCode::NOT_FOUND.as_u16(),
                    detail: format!("ASR engine '{model_id}' not found in registry"),
                    instance: "/v1/audio/speech-to-speech".to_string(),
                };
                (StatusCode::NOT_FOUND, Json(err))
            })?
        } else {
            state.asr_registry.default_engine().await.ok_or_else(|| {
                let err = ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/no-asr-engine".to_string(),
                    title: "No Default ASR Engine".to_string(),
                    status: 500,
                    detail: "No default speech recognition engine registered".to_string(),
                    instance: "/v1/audio/speech-to-speech".to_string(),
                };
                (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
            })?
        };

        let opts = TranscriptionOptions {
            language: payload
                .language
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                .map(str::to_string),
            ..TranscriptionOptions::default()
        };
        let transcription = asr_engine
            .transcribe(&pcm_samples, sample_rate, &opts)
            .await
            .map_err(|e| {
                let err = ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/transcription-failure"
                        .to_string(),
                    title: "ASR Transcription Failed".to_string(),
                    status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                    detail: format!("Failed to transcribe input voice: {}", e),
                    instance: "/v1/audio/speech-to-speech".to_string(),
                };
                (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
            })?;
        if detected_language.is_none() {
            let from_engine = transcription.language.trim();
            if !from_engine.is_empty() && !from_engine.eq_ignore_ascii_case("und") {
                detected_language = Some(voxforge_engine::qwen3::normalize_detected_language_code(
                    from_engine,
                ));
            }
        }
        (transcription.text, transcription.duration_seconds as f64)
    };

    let text = raw_text.trim();
    if text.is_empty() {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/no-speech".to_string(),
            title: "No Speech Detected".to_string(),
            status: StatusCode::UNPROCESSABLE_ENTITY.as_u16(),
            detail: "No intelligible speech detected in source audio".to_string(),
            instance: "/v1/audio/speech-to-speech".to_string(),
        };
        return Err((StatusCode::UNPROCESSABLE_ENTITY, Json(err)));
    }

    // 2. Compute speed adjustment if preserve_tempo is requested
    let requested_speed = if payload.speed.is_finite() {
        payload.speed.clamp(0.25, 4.0)
    } else {
        1.0
    };
    let target_speed = if payload.preserve_tempo && measured_duration > 0.5 {
        let unit_count = spoken_unit_count(text).max(1);
        let estimated_normal_dur = unit_count as f64 / 2.8;
        let tempo_ratio = estimated_normal_dur / measured_duration;
        (tempo_ratio as f32 * requested_speed).clamp(0.6, 2.2)
    } else {
        requested_speed
    };

    // Requested language wins when explicit; otherwise use the language
    // detected from the source audio. `AUTO` is never forwarded.
    let eff_lang_opt = payload
        .language
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
        .map(voxforge_engine::qwen3::normalize_cloned_target_language)
        .or_else(|| detected_language.clone());
    let prec = payload.precision.unwrap_or(16);

    // 3. Target cloned profile path OR standard registry voice
    let (target_voice_id, wav_bytes, synthesis_meta) = if let Some(profile) =
        state.voice_profiles.find(&payload.target_voice).await
    {
        let engine = match state.engine_registry.get(&profile.engine_id).await {
            Some(e) => Some(e),
            None => {
                warn!(
                    profile_id = %profile.id,
                    engine_id = %profile.engine_id,
                    "Profile engine is not registered; falling back to qwen3-tts for voice conversion"
                );
                state.engine_registry.get("qwen3-tts").await
            }
        };
        if let Some(eng) = engine.filter(|e| e.supports_cloning()) {
            let profile_lang = profile.language.trim();
            let profile_lang_opt = (!profile_lang.is_empty()
                && !profile_lang.eq_ignore_ascii_case("AUTO"))
            .then_some(profile_lang);
            let pron_lang = eff_lang_opt
                .as_deref()
                .or(profile_lang_opt)
                .map(str::to_string)
                .or_else(|| voxforge_engine::qwen3::resolve_pronunciation_language(None, text));
            let cloned_req = ClonedSynthesisRequest {
                text: state
                    .pronunciation
                    .process_neural_narration(text, pron_lang.as_deref()),
                profile: profile.clone(),
                speed: target_speed,
                pitch: 0.0,
                format: payload.response_format,
                language: eff_lang_opt.clone(),
                instruct: payload.instruct.clone(),
                num_step: None,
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
            let (chunk, opt_f32, mut chunk_meta) = eng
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
                            _ => "https://www.voxforge.run.place/errors/synthesis-failure",
                        }
                        .to_string(),
                        title: match status {
                            StatusCode::UNPROCESSABLE_ENTITY => "Voice Conversion Rejected",
                            StatusCode::SERVICE_UNAVAILABLE => "Neural Sidecar Unavailable",
                            _ => "Voice Conversion Synthesis Failed",
                        }
                        .to_string(),
                        status: status.as_u16(),
                        detail: e.to_string(),
                        instance: "/v1/audio/speech-to-speech".to_string(),
                    };
                    (status, Json(err))
                })?;
            if chunk_meta.backend.is_none() {
                chunk_meta.backend = Some(eng.id().to_string());
            }
            let bytes = if let (Some(f32_buf), true) = (opt_f32.as_ref(), prec > 16) {
                WavEncoder::encode_f32_to_wav_with_precision(
                    f32_buf,
                    chunk.sample_rate,
                    chunk.channels,
                    prec,
                )
            } else {
                WavEncoder::encode_pcm_to_wav_with_precision(
                    &chunk.pcm_data,
                    chunk.sample_rate,
                    chunk.channels,
                    prec,
                )
            }
            .map_err(|e| {
                let err = ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/encoding-failure"
                        .to_string(),
                    title: "Audio Encoding Error".to_string(),
                    status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                    detail: e.to_string(),
                    instance: "/v1/audio/speech-to-speech".to_string(),
                };
                (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
            })?;
            (profile.id, bytes, chunk_meta)
        } else {
            let (voice_id, bytes, meta) = synthesize_standard_sts(
                &state,
                &payload,
                text,
                target_speed,
                eff_lang_opt.as_deref(),
                prec,
            )
            .await?;
            (voice_id, bytes, meta)
        }
    } else {
        let (voice_id, bytes, meta) = synthesize_standard_sts(
            &state,
            &payload,
            text,
            target_speed,
            eff_lang_opt.as_deref(),
            prec,
        )
        .await?;
        (voice_id, bytes, meta)
    };

    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "audio/wav")
        .body(Body::from(wav_bytes))
        .map_err(|e| {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/internal".to_string(),
                title: "Response Build Failed".to_string(),
                status: 500,
                detail: e.to_string(),
                instance: "/v1/audio/speech-to-speech".to_string(),
            };
            (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
        })?;

    response.headers_mut().insert(
        header::HeaderName::from_static("x-voxforge-source-duration-sec"),
        HeaderValue::from_str(&format!("{:.2}", measured_duration))
            .unwrap_or_else(|_| HeaderValue::from_static("0.00")),
    );
    response.headers_mut().insert(
        header::HeaderName::from_static("x-voxforge-target-voice"),
        HeaderValue::from_str(&target_voice_id)
            .unwrap_or_else(|_| HeaderValue::from_static("unknown")),
    );
    if let Some(ref lang) = eff_lang_opt {
        if let Ok(value) = HeaderValue::from_str(lang) {
            response.headers_mut().insert(
                header::HeaderName::from_static("x-voxforge-language"),
                value,
            );
        }
    }
    if let Some(prob) = detected_probability {
        if let Ok(value) = HeaderValue::from_str(&format!("{:.3}", prob.clamp(0.0, 1.0))) {
            response.headers_mut().insert(
                header::HeaderName::from_static("x-voxforge-detected-language-probability"),
                value,
            );
        }
    }

    apply_synthesis_meta_headers(&mut response, &synthesis_meta);

    Ok(response)
}

/// Estimate spoken syllable/word units for tempo matching. Whitespace word
/// counts collapse CJK/Thai/Lao/Khmer/Myanmar lines to `1`, which clamped the
/// speed calculation; count characters for scripts that do not separate words
/// with spaces.
fn spoken_unit_count(text: &str) -> usize {
    fn is_unspaced_script(c: char) -> bool {
        matches!(
            c as u32,
            0x0E00..=0x0E7F | 0x0E80..=0x0EFF | 0x1000..=0x109F | 0x1780..=0x17FF
                | 0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF
                | 0xF900..=0xFAFF | 0x20000..=0x2FA1F
        )
    }
    let mut units = 0usize;
    for word in text.split_whitespace() {
        let unspaced_chars = word.chars().filter(|&c| is_unspaced_script(c)).count();
        if unspaced_chars > 0 {
            // Count script characters plus any remaining Latin/digit tokens.
            let other_chars = word
                .chars()
                .filter(|c| !is_unspaced_script(*c) && c.is_alphanumeric())
                .count();
            units += unspaced_chars + (other_chars / 4);
        } else {
            units += 1;
        }
    }
    units
}

async fn synthesize_standard_sts(
    state: &AppState,
    payload: &SpeechToSpeechRequest,
    text: &str,
    target_speed: f32,
    eff_lang: Option<&str>,
    prec: u16,
) -> Result<(String, Vec<u8>, ClonedSynthesisMeta), (StatusCode, Json<ProblemDetails>)> {
    let (engine, voice) = state
        .engine_registry
        .resolve_voice(&payload.target_voice)
        .await
        .map_err(|e| {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/voice-not-found".to_string(),
                title: "Target Voice Not Found".to_string(),
                status: StatusCode::NOT_FOUND.as_u16(),
                detail: e.to_string(),
                instance: "/v1/audio/speech-to-speech".to_string(),
            };
            (StatusCode::NOT_FOUND, Json(err))
        })?;
    let backend = engine.id().to_string();

    let stripped = voxforge_audio::strip_paralinguistic_tags(text);
    let tag_only = stripped.is_empty() && voxforge_audio::has_paralinguistic_tags(text);
    let spoken_text = if stripped.is_empty() && !tag_only {
        text
    } else {
        stripped.as_str()
    };
    let rate_scale = payload
        .instruct
        .as_deref()
        .map(|ins| voxforge_audio::InstructModulation::from_str_opt(Some(ins)).rate_scale)
        .unwrap_or(1.0);

    let mut chunk = if tag_only {
        voxforge_core::models::AudioChunk {
            pcm_data: Vec::new(),
            sample_rate: voice.sample_rate_hz.max(8_000),
            channels: 1,
            is_final: true,
        }
    } else {
        let synth_req = SynthesisRequest {
            text: state
                .pronunciation
                .process_with_language(spoken_text, eff_lang.or(Some(voice.language.as_str()))),
            voice_id: voice.id.clone(),
            speed: (target_speed.clamp(0.25, 4.0) * rate_scale).clamp(0.25, 4.0),
            pitch: 0.0,
            format: payload.response_format,
        };

        state
            .engine_registry
            .synthesize_cached(engine, &synth_req)
            .await
            .map_err(|e| {
                let err = ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/synthesis-failure"
                        .to_string(),
                    title: "Voice Conversion Synthesis Failed".to_string(),
                    status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                    detail: e.to_string(),
                    instance: "/v1/audio/speech-to-speech".to_string(),
                };
                (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
            })?
    };

    if let Some(ins) = payload
        .instruct
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !chunk.pcm_data.is_empty() {
            voxforge_audio::apply_instruct_style(&mut chunk.pcm_data, chunk.sample_rate, ins);
        }
    }
    voxforge_audio::apply_paralinguistic_effects(&mut chunk.pcm_data, chunk.sample_rate, text);

    let wav_bytes = WavEncoder::encode_pcm_to_wav_with_precision(
        &chunk.pcm_data,
        chunk.sample_rate,
        chunk.channels,
        prec,
    )
    .map_err(|e| {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/encoding-failure".to_string(),
            title: "Audio Encoding Error".to_string(),
            status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
            detail: e.to_string(),
            instance: "/v1/audio/speech-to-speech".to_string(),
        };
        (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
    })?;

    Ok((
        voice.id,
        wav_bytes,
        ClonedSynthesisMeta {
            backend: Some(backend),
            ..Default::default()
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_decode_b64_standard() {
        let res = decode_b64("SGVsbG8gV29ybGQ=");
        assert_eq!(res, Some(b"Hello World".to_vec()));
    }

    #[test]
    fn test_decode_b64_url_safe() {
        // - and _ in place of + and /
        let res = decode_b64("-_==");
        assert!(res.is_some());
    }

    #[test]
    fn test_decode_b64_whitespace_and_padding() {
        let res = decode_b64("  SGVsbG8g\nV29ybGQ= \n");
        assert_eq!(res, Some(b"Hello World".to_vec()));
    }

    #[test]
    fn test_decode_b64_empty_and_invalid() {
        assert_eq!(decode_b64(""), None);
        assert_eq!(decode_b64("   "), None);
    }

    #[test]
    fn test_decode_audio_wav_payload() {
        let wav_bytes = WavEncoder::encode_pcm16_to_wav(&[100, 200, -200, -100], 16000, 1).unwrap();
        let b64 = format!("data:audio/wav;base64,{}", hex_sim_or_b64(&wav_bytes));
        let (samples, sr) = decode_audio(&b64).unwrap();
        assert_eq!(sr, 16000);
        assert_eq!(samples.len(), 4);
        assert_eq!(samples, vec![100, 200, -200, -100]);
    }

    #[test]
    fn test_decode_audio_raw_pcm_fallback() {
        // 2 raw 16-bit samples: 512, 1024
        let pcm_bytes = vec![0x00, 0x02, 0x00, 0x04];
        let b64 = hex_sim_or_b64(&pcm_bytes);
        let (samples, sr) = decode_audio(&b64).unwrap();
        assert_eq!(sr, 16000);
        assert_eq!(samples, vec![512, 1024]);
    }

    #[test]
    fn test_decode_audio_stereo_wav_downmix() {
        // Interleaved stereo samples: (100, 200), (-100, -200) -> mono: (150, -150)
        let wav_bytes = WavEncoder::encode_pcm16_to_wav(&[100, 200, -100, -200], 16000, 2).unwrap();
        let b64 = format!("data:audio/wav;base64,{}", hex_sim_or_b64(&wav_bytes));
        let (samples, sr) = decode_audio(&b64).unwrap();
        assert_eq!(sr, 16000);
        assert_eq!(samples.len(), 2);
        assert_eq!(samples, vec![150, -150]);
    }

    #[test]
    fn test_decode_audio_odd_raw_pcm_rejected() {
        // 3 bytes cannot form 16-bit PCM
        let odd_pcm = vec![0x00, 0x02, 0x00];
        let b64 = hex_sim_or_b64(&odd_pcm);
        assert!(decode_audio(&b64).is_err());
    }

    #[test]
    fn test_decode_audio_empty_err() {
        assert!(decode_audio("").is_err());
        assert!(decode_audio("   ").is_err());
    }

    #[test]
    fn test_decode_audio_compressed_containers() {
        let fixtures: [(&str, &[u8]); 4] = [
            (
                "mp3",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../voxforge-engine/tests/fixtures/ref_sample.mp3"
                )),
            ),
            (
                "ogg",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../voxforge-engine/tests/fixtures/ref_sample.ogg"
                )),
            ),
            (
                "flac",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../voxforge-engine/tests/fixtures/ref_sample.flac"
                )),
            ),
            (
                "m4a",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../voxforge-engine/tests/fixtures/ref_sample.m4a"
                )),
            ),
        ];
        for (name, bytes) in fixtures {
            let payload = hex::encode(bytes);
            let (samples, sr) = decode_audio(&payload)
                .unwrap_or_else(|e| panic!("{name} compressed input failed to decode: {e}"));
            assert!(!samples.is_empty(), "{name} decoded to zero samples");
            assert!(sr > 0, "{name} returned zero sample rate");
            assert!(samples.iter().any(|&s| s != 0), "{name} decoded to silence");
        }
    }

    #[test]
    fn test_decode_audio_webm_rejected_with_actionable_error() {
        // EBML/WebM header (symphonia build has no Opus decoder); must not be
        // reinterpreted as raw 16 kHz PCM.
        let mut webm = vec![0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04];
        webm.extend_from_slice(&[0u8; 16]);
        let err = decode_audio(&hex::encode(&webm)).unwrap_err();
        assert!(
            err.contains("WebM/Opus") && err.contains("WAV"),
            "unexpected WebM error: {err}"
        );
    }

    #[test]
    fn test_spoken_unit_count_handles_unspaced_scripts() {
        // Whitespace tokenization would collapse Chinese/Japanese to one token.
        assert_eq!(spoken_unit_count("hello world"), 2);
        assert_eq!(spoken_unit_count("你好世界"), 4);
        assert_eq!(spoken_unit_count("こんにちは"), 5);
        assert_eq!(spoken_unit_count("สวัสดี"), 6);
        assert_eq!(spoken_unit_count(""), 0);
        // Mixed Latin + CJK: script chars plus Latin quarter-units.
        assert_eq!(spoken_unit_count("你好ab"), 2);
    }

    fn hex_sim_or_b64(bytes: &[u8]) -> String {
        const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
            let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(CHARS[((n >> 18) & 63) as usize] as char);
            out.push(CHARS[((n >> 12) & 63) as usize] as char);
            if chunk.len() > 1 {
                out.push(CHARS[((n >> 6) & 63) as usize] as char);
            } else {
                out.push('=');
            }
            if chunk.len() > 2 {
                out.push(CHARS[(n & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
        out
    }
}
