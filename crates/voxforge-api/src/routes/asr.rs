//! OpenAI-compatible Audio Transcription (ASR) endpoints.
//!
//! | Method | Path                         | Description                             |
//! |--------|------------------------------|-----------------------------------------|
//! | GET    | `/v1/asr/engines`            | List registered ASR inference engines   |
//! | POST   | `/v1/audio/transcriptions`   | Transcribe speech audio into text/subtitles |

use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use voxforge_asr::{
    AsrEngineInfo, TranscriptionOptions, TranscriptionResult, TranscriptionSegment,
};
use voxforge_core::error::ProblemDetails;

use crate::state::AppState;

#[derive(Debug, Serialize)]
pub struct AsrEnginesListResponse {
    pub count: usize,
    pub engines: Vec<AsrEngineInfo>,
}

/// `GET /v1/asr/engines` — list all registered ASR engines.
pub async fn list_asr_engines(State(state): State<AppState>) -> Json<AsrEnginesListResponse> {
    let engines = state.asr_registry.list().await;
    Json(AsrEnginesListResponse {
        count: engines.len(),
        engines,
    })
}

/// Request payload for `POST /v1/audio/transcriptions`.
#[derive(Debug, Clone, Deserialize)]
pub struct TranscriptionRequestPayload {
    /// Base64 or hex-encoded audio payload (WAV or raw 16-bit PCM).
    #[serde(default)]
    pub audio_base64: Option<String>,

    /// Path to a local audio file on disk.
    #[serde(default)]
    pub audio_path: Option<String>,

    /// Model ID or name (e.g. "whisper-base", "mock-asr"). Defaults to registry default.
    #[serde(default)]
    pub model: Option<String>,

    /// Target language code (e.g. "en", "es").
    #[serde(default)]
    pub language: Option<String>,

    /// Guiding prompt for transcription.
    #[serde(default)]
    pub prompt: Option<String>,

    /// Output format: "json", "text", "srt", "vtt", "verbose_json".
    #[serde(default)]
    pub response_format: Option<String>,

    /// Sampling temperature between 0.0 and 1.0.
    #[serde(default)]
    pub temperature: Option<f32>,

    /// Timestamp granularities: e.g. ["word", "segment"].
    #[serde(default)]
    pub timestamp_granularities: Option<Vec<String>>,
}

/// Default JSON response format for OpenAI compatibility.
#[derive(Debug, Serialize)]
pub struct SimpleTranscriptionResponse {
    pub text: String,
    /// Language detected directly from the audio by the neural sidecar, when available.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// Confidence (0.0–1.0) of the audio language detector, when available.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language_probability: Option<f32>,
    /// Why an automatic transcript was rejected or left empty, when applicable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

fn with_asr_source_header(mut res: Response, source: &str) -> Response {
    let value =
        HeaderValue::from_str(source).unwrap_or_else(|_| HeaderValue::from_static("local-engine"));
    res.headers_mut().insert(
        header::HeaderName::from_static("x-voxforge-asr-source"),
        value,
    );
    res
}

/// The neural sidecar serves Whisper transcription. Only absent model selection
/// or a Whisper-compatible id may be routed to it: an explicitly requested
/// unknown engine must still surface the registry's 404 instead of being
/// silently handled by a live sidecar.
pub(crate) fn sidecar_should_handle_model(model: Option<&str>) -> bool {
    match model.map(str::trim).filter(|m| !m.is_empty()) {
        None => true,
        Some(m) => matches!(
            m.to_ascii_lowercase().as_str(),
            "whisper-base" | "whisper-small" | "neural-sidecar"
        ),
    }
}

/// Produce the base64 payload for a sidecar `/transcribe` call from either the
/// inline base64 body or a validated local WAV path.
async fn sidecar_input_audio(payload: &TranscriptionRequestPayload) -> Option<String> {
    if let Some(b64) = payload.audio_base64.as_deref() {
        if !b64.trim().is_empty() && b64.len() <= 35 * 1024 * 1024 {
            return Some(b64.to_string());
        }
        return None;
    }
    let path = payload.audio_path.as_deref()?;
    if !is_safe_audio_path(path) {
        return None;
    }
    let meta = tokio::fs::metadata(path).await.ok()?;
    if meta.len() > 35 * 1024 * 1024 {
        return None;
    }
    let bytes = tokio::fs::read(path).await.ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(crate::routes::cloning::base64_encode(&bytes))
}

/// Resolve the language reported by the simple JSON transcription response:
/// prefer the sidecar's detected audio language, then fall back to the explicit
/// requested language (normalized to BCP-47) when hint mode skipped detection.
fn simple_response_language(
    neural: &voxforge_engine::qwen3::SidecarTranscription,
    requested_language: Option<&str>,
) -> Option<String> {
    neural
        .detected_language
        .as_deref()
        .map(voxforge_engine::qwen3::normalize_detected_language_code)
        .or_else(|| {
            requested_language
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                .map(|s| {
                    voxforge_engine::qwen3::normalize_detected_language_code(
                        &voxforge_engine::qwen3::normalize_language_code(s),
                    )
                })
        })
}

fn transcription_result_from_sidecar(
    neural: &voxforge_engine::qwen3::SidecarTranscription,
    requested_language: Option<&str>,
    text: String,
) -> TranscriptionResult {
    let language =
        simple_response_language(neural, requested_language).unwrap_or_else(|| "und".to_string());
    let duration_seconds = neural.duration_seconds.unwrap_or(0.0);
    let source_segments = if neural.valid && !text.is_empty() {
        neural.segments.as_slice()
    } else {
        &[]
    };
    let mut segments: Vec<TranscriptionSegment> = source_segments
        .iter()
        .enumerate()
        .map(|(i, seg)| {
            let start_ms = (seg.start_seconds.max(0.0) * 1000.0).round() as u64;
            let end_ms = (seg.end_seconds.max(seg.start_seconds) * 1000.0).round() as u64;
            TranscriptionSegment {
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
        .collect();
    if segments.is_empty() && !text.is_empty() {
        segments.push(TranscriptionSegment {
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
    TranscriptionResult {
        text,
        task: "transcribe".to_string(),
        language,
        duration_seconds,
        segments,
        words: Vec::new(),
    }
}

fn serialize_transcription_result(result: TranscriptionResult, format_str: &str) -> Response {
    match format_str {
        "text" => {
            let mut res = Response::new(Body::from(result.text));
            res.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            );
            res
        }
        "srt" => {
            let srt = result.to_srt();
            let mut res = Response::new(Body::from(srt));
            res.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            );
            res
        }
        "vtt" => {
            let vtt = result.to_vtt();
            let mut res = Response::new(Body::from(vtt));
            res.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/vtt; charset=utf-8"),
            );
            res
        }
        "verbose_json" => Json(result).into_response(),
        _ => {
            let language = result.language.trim();
            let simple = SimpleTranscriptionResponse {
                text: result.text,
                language: if language.is_empty() {
                    None
                } else {
                    Some(voxforge_engine::qwen3::normalize_detected_language_code(
                        language,
                    ))
                },
                language_probability: None,
                warning: None,
            };
            Json(simple).into_response()
        }
    }
}

/// `POST /v1/audio/transcriptions` — OpenAI-compatible transcription endpoint.
pub async fn transcribe_audio(
    State(state): State<AppState>,
    Json(payload): Json<TranscriptionRequestPayload>,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    let format_str = payload
        .response_format
        .clone()
        .unwrap_or_else(|| "json".to_string())
        .to_lowercase();

    if let Some(ref language) = payload.language {
        if !voxforge_engine::qwen3::is_valid_language_code(language) {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                    title: "Invalid language Parameter".to_string(),
                    status: StatusCode::BAD_REQUEST.as_u16(),
                    detail: format!(
                        "The 'language' parameter '{}' is not a valid BCP-47 language code (e.g. en-US, ml-IN) or AUTO",
                        language.trim()
                    ),
                    instance: "/v1/audio/transcriptions".to_string(),
                }),
            ));
        }
    }

    // Try real neural Whisper sidecar first when available and a compatible
    // model was requested (or none was specified).
    if sidecar_should_handle_model(payload.model.as_deref()) {
        if let Some(sidecar_audio) = sidecar_input_audio(&payload).await {
            let _sidecar_lease = crate::sidecar_supervisor::begin_request_lease();
            let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
            match voxforge_engine::qwen3::transcribe_via_sidecar_outcome_with_autodetect(
                &sidecar_audio,
                payload.language.as_deref(),
                state.sidecar_autodetect,
            )
            .await
            {
                voxforge_engine::qwen3::SidecarTranscriptionOutcome::Success(neural) => {
                    let valid_text = if neural.valid {
                        neural.text.trim().to_string()
                    } else {
                        String::new()
                    };
                    if format_str == "text" {
                        let mut res = Response::new(Body::from(valid_text));
                        res.headers_mut().insert(
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("text/plain; charset=utf-8"),
                        );
                        return Ok(with_asr_source_header(res, "neural-sidecar"));
                    }
                    if matches!(format_str.as_str(), "srt" | "vtt" | "verbose_json") {
                        let result = transcription_result_from_sidecar(
                            &neural,
                            payload.language.as_deref(),
                            valid_text,
                        );
                        let response = serialize_transcription_result(result, &format_str);
                        return Ok(with_asr_source_header(response, "neural-sidecar"));
                    }
                    // Return Whisper's audio language detection even when transcript
                    // validation rejected the text: language identification is still
                    // valid evidence for cloning and UI display. When the caller
                    // supplied an explicit language and the hint path did not run
                    // detection, report the requested language instead of null.
                    let simple = SimpleTranscriptionResponse {
                        text: valid_text,
                        language: simple_response_language(&neural, payload.language.as_deref()),
                        language_probability: neural.language_probability,
                        warning: neural.warning.clone(),
                    };
                    return Ok(with_asr_source_header(
                        Json(simple).into_response(),
                        "neural-sidecar",
                    ));
                }
                voxforge_engine::qwen3::SidecarTranscriptionOutcome::Offline => {}
                voxforge_engine::qwen3::SidecarTranscriptionOutcome::Failed(failure) => {
                    let status = if failure.timed_out {
                        StatusCode::GATEWAY_TIMEOUT
                    } else {
                        StatusCode::BAD_GATEWAY
                    };
                    let hint = if failure.timed_out {
                        "Type the reference transcript manually or retry once the sidecar is idle."
                    } else {
                        "Check the neural sidecar log or type the reference transcript manually."
                    };
                    return Err((
                        status,
                        Json(ProblemDetails {
                            problem_type:
                                "https://www.voxforge.run.place/errors/neural-transcription-failed"
                                    .to_string(),
                            title: "Neural Transcription Failed".to_string(),
                            status: status.as_u16(),
                            detail: format!(
                                "{} while transcribing the reference clip. {hint}",
                                failure.message
                            ),
                            instance: "/v1/audio/transcriptions".to_string(),
                        }),
                    ));
                }
            }
        }
    }

    // 1. Decode audio data
    let (pcm_samples, sample_rate) = decode_audio_input(&payload).await.map_err(|detail| {
        (
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-audio-input"
                    .to_string(),
                title: "Invalid Audio Input".to_string(),
                status: 400,
                detail,
                instance: "/v1/audio/transcriptions".to_string(),
            }),
        )
    })?;

    // 2. Resolve target ASR engine
    let engine = if let Some(model_id) = &payload.model {
        state.asr_registry.get(model_id).await.ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/asr-engine-not-found"
                        .to_string(),
                    title: "ASR Engine Not Found".to_string(),
                    status: 404,
                    detail: format!("ASR engine '{model_id}' not found in registry"),
                    instance: "/v1/audio/transcriptions".to_string(),
                }),
            )
        })?
    } else {
        state.asr_registry.default_engine().await.ok_or_else(|| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/no-asr-engine".to_string(),
                    title: "No Default ASR Engine".to_string(),
                    status: 500,
                    detail: "No default ASR engine registered".to_string(),
                    instance: "/v1/audio/transcriptions".to_string(),
                }),
            )
        })?
    };

    // 3. Configure options
    let wants_words = payload
        .timestamp_granularities
        .as_ref()
        .map(|g| g.iter().any(|s| s == "word"))
        .unwrap_or(true);

    let options = TranscriptionOptions {
        language: payload.language.clone(),
        temperature: payload.temperature,
        prompt: payload.prompt.clone(),
        word_timestamps: wants_words,
        response_format: format_str.clone(),
    };

    // 4. Perform transcription
    let result = engine
        .transcribe(&pcm_samples, sample_rate, &options)
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/transcription-failed"
                        .to_string(),
                    title: "Transcription Failed".to_string(),
                    status: 500,
                    detail: e.to_string(),
                    instance: "/v1/audio/transcriptions".to_string(),
                }),
            )
        })?;

    // 5. Serialize output according to response_format (mark fallback source honestly via header)
    let response = serialize_transcription_result(result, format_str.as_str());
    let source = engine.id();
    Ok(with_asr_source_header(response, &source))
}

pub(crate) fn path_hits_forbidden_system_dir(path: &str) -> bool {
    let normalized = path
        .trim()
        .trim_start_matches(r"\\?\")
        .to_lowercase()
        .replace('\\', "/");
    const FORBIDDEN_DIR_PREFIXES: &[&str] = &[
        "c:/windows",
        "c:/program files",
        "c:/program files (x86)",
        "c:/system volume information",
        "/etc",
        "/proc",
        "/sys",
        "/bin",
        "/sbin",
        "/usr/bin",
        "/dev",
        "/root",
        "/boot",
    ];
    FORBIDDEN_DIR_PREFIXES
        .iter()
        .any(|prefix| normalized == *prefix || normalized.starts_with(&format!("{prefix}/")))
}

fn is_safe_audio_path(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return false;
    }
    // Block Windows UNC paths, device paths, and network paths
    if trimmed.starts_with(r"\\")
        || trimmed.starts_with("//")
        || trimmed.starts_with(r"\??\")
        || trimmed.starts_with(r"\\.\")
    {
        return false;
    }
    let p = std::path::Path::new(trimmed);
    for component in p.components() {
        match component {
            std::path::Component::ParentDir => return false,
            std::path::Component::Prefix(prefix) => {
                use std::path::Prefix;
                match prefix.kind() {
                    Prefix::UNC(..) | Prefix::DeviceNS(..) => return false,
                    _ => {}
                }
            }
            _ => {}
        }
    }
    let Some(ext) = p.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    if !matches!(ext.to_lowercase().as_str(), "wav" | "wave") {
        return false;
    }

    // Reject absolute paths and symlink targets inside known-sensitive system directories.
    if path_hits_forbidden_system_dir(trimmed) {
        return false;
    }
    if let Ok(canon) = std::fs::canonicalize(p) {
        if path_hits_forbidden_system_dir(&canon.to_string_lossy()) {
            return false;
        }
    }
    true
}

fn decode_base64_str(input: &str) -> Option<Vec<u8>> {
    let mut table = [0xFFu8; 256];
    for (i, &b) in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        .iter()
        .enumerate()
    {
        table[b as usize] = i as u8;
    }
    table[b'-' as usize] = 62;
    table[b'_' as usize] = 63;

    if input.is_empty() {
        return None;
    }

    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = table[b as usize];
        if val == 0xFF {
            // Strict: reject characters outside the base64 alphabet so invalid input
            // is not silently skipped into garbage samples, and the hex path below
            // can run.
            return None;
        }
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Helper function to parse input audio from base64 string or file path with security checks.
///
/// Async because the file-path branch reads from disk: doing that on the runtime
/// thread would stall other requests while a large file is read.
async fn decode_audio_input(
    payload: &TranscriptionRequestPayload,
) -> Result<(Vec<i16>, u32), String> {
    if let Some(b64) = &payload.audio_base64 {
        if b64.len() > 35 * 1024 * 1024 {
            return Err("Audio payload exceeds maximum permitted size (35MB)".to_string());
        }

        let clean = if let Some(idx) = b64.find(',') {
            b64[idx + 1..].trim()
        } else {
            b64.trim()
        };

        let bytes = if crate::routes::cloning::looks_like_hex(clean) {
            hex::decode(clean).map_err(|e| format!("Invalid hex audio payload: {e}"))?
        } else if let Some(decoded) = decode_base64_str(clean) {
            decoded
        } else {
            return Err("Invalid audio payload: expected base64 or hex encoded audio".to_string());
        };

        if bytes.is_empty() {
            return Err("Decoded audio payload is empty".to_string());
        }

        // A RIFF/WAVE container is decoded through the shared WAV decoder, which
        // handles 16/24/32-bit int and 32-bit float, validates the header, and caps
        // the sample count. A container that cannot be decoded is an error — never
        // fall through to the raw-PCM branch below, which would feed garbage to the
        // ASR engine and return a fabricated transcript with HTTP 200.
        if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
            let (samples, sample_rate) =
                voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(&bytes)
                    .map_err(|e| format!("Invalid WAV audio payload: {e}"))?;
            if samples.is_empty() {
                return Err("WAV file contains no audio samples".to_string());
            }
            return Ok((samples, sample_rate));
        }

        // Fallback: parse 16-bit little-endian samples at 16000Hz
        let mut samples = Vec::with_capacity(bytes.len() / 2);
        for chunk in bytes.chunks_exact(2) {
            samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
        }

        if samples.is_empty() {
            return Err("No valid 16-bit PCM audio samples found in payload".to_string());
        }

        return Ok((samples, 16000));
    }

    if let Some(path) = &payload.audio_path {
        if !is_safe_audio_path(path) {
            return Err("Invalid audio file path: directory traversal is strictly forbidden and file must be a .wav".to_string());
        }

        const MAX_AUDIO_FILE_BYTES: u64 = 35 * 1024 * 1024;
        let meta = tokio::fs::metadata(path)
            .await
            .map_err(|e| format!("Could not stat audio file '{path}': {e}"))?;
        if meta.len() > MAX_AUDIO_FILE_BYTES {
            return Err(format!(
                "Audio file '{path}' exceeds the 35MB limit ({} bytes)",
                meta.len()
            ));
        }

        let bytes = tokio::fs::read(path)
            .await
            .map_err(|e| format!("Could not read audio file '{path}': {e}"))?;
        let (samples, sample_rate) = voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(&bytes)
            .map_err(|e| format!("Invalid WAV file at '{path}': {e}"))?;
        if samples.is_empty() {
            return Err(format!("WAV file at '{path}' contains no audio samples"));
        }
        return Ok((samples, sample_rate));
    }

    Err("Either 'audio_base64' or 'audio_path' must be provided".to_string())
}

/// Probe and invoke the local neural Whisper sidecar `/transcribe` endpoint if live.
/// Never falls back to synthetic placeholder strings so callers only receive real transcripts.
pub async fn try_sidecar_transcribe(audio_base64: &str, language: Option<&str>) -> Option<String> {
    voxforge_engine::qwen3::transcribe_via_sidecar(audio_base64, language).await
}

/// Detailed variant that also carries the language Whisper detected from the audio.
pub async fn try_sidecar_transcribe_detailed(
    audio_base64: &str,
    language: Option<&str>,
    auto_detect: bool,
) -> Option<voxforge_engine::qwen3::SidecarTranscription> {
    let _sidecar_lease = crate::sidecar_supervisor::begin_request_lease();
    let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
    voxforge_engine::qwen3::transcribe_via_sidecar_detailed_with_autodetect(
        audio_base64,
        language,
        auto_detect,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_safe_audio_path() {
        // Valid paths
        assert!(is_safe_audio_path("samples/speech.wav"));
        assert!(is_safe_audio_path("audio.WAVE"));

        // Path traversal attempts
        assert!(!is_safe_audio_path("../secret.wav"));
        assert!(!is_safe_audio_path("samples/../../etc/passwd.wav"));

        // UNC injection and Windows device paths
        assert!(!is_safe_audio_path(r"\\192.168.1.100\share\audio.wav"));
        assert!(!is_safe_audio_path("//malicious.com/share/audio.wav"));
        assert!(!is_safe_audio_path(r"\??\C:\boot.ini.wav"));
        assert!(!is_safe_audio_path(r"\\.\COM1.wav"));

        // Null bytes & empty
        assert!(!is_safe_audio_path(""));
        assert!(!is_safe_audio_path("audio\0.wav"));

        // Non-audio extensions
        assert!(!is_safe_audio_path("payload.exe"));
        assert!(!is_safe_audio_path("config.json"));

        // Absolute paths into sensitive system directories are blocked, even though
        // they are not directory traversal.
        assert!(!is_safe_audio_path("/etc/passwd.wav"));
        assert!(!is_safe_audio_path("/proc/self/environ.wav"));
        assert!(!is_safe_audio_path(r"C:\Windows\System32\secret.wav"));
        assert!(!is_safe_audio_path(r"C:\Program Files\app\audio.wav"));
        // Absolute paths outside those directories are still allowed (local-first API).
        assert!(is_safe_audio_path(r"C:\Users\me\voice.wav"));
        assert!(path_hits_forbidden_system_dir(
            r"\\?\C:\Windows\System32\secret.wav"
        ));
        assert!(!path_hits_forbidden_system_dir("/etcetera/voice.wav"));
    }

    fn payload_with_base64(b64: &str) -> TranscriptionRequestPayload {
        TranscriptionRequestPayload {
            audio_base64: Some(b64.to_string()),
            audio_path: None,
            model: None,
            language: None,
            prompt: None,
            response_format: None,
            temperature: None,
            timestamp_granularities: None,
        }
    }

    #[test]
    fn test_simple_transcription_response_serializes_audio_language() {
        let with_language = SimpleTranscriptionResponse {
            text: "നമസ്കാരം".to_string(),
            language: Some("ml-IN".to_string()),
            language_probability: Some(0.91),
            warning: None,
        };
        let json = serde_json::to_value(&with_language).expect("serializes");
        assert_eq!(json["text"], "നമസ്കാരം");
        assert_eq!(json["language"], "ml-IN");
        assert!((json["language_probability"].as_f64().unwrap() - 0.91).abs() < 1e-6);

        let without_language = SimpleTranscriptionResponse {
            text: "hello".to_string(),
            language: None,
            language_probability: None,
            warning: None,
        };
        let json = serde_json::to_value(&without_language).expect("serializes");
        assert!(json.get("language").is_none());
        assert!(json.get("language_probability").is_none());
    }

    #[test]
    fn test_simple_response_language_falls_back_to_explicit_request() {
        let base = voxforge_engine::qwen3::SidecarTranscription {
            text: "నమస్కారం".to_string(),
            valid: true,
            warning: None,
            detected_language: None,
            language_probability: None,
            duration_seconds: Some(1.5),
            segments: Vec::new(),
        };
        assert_eq!(
            simple_response_language(&base, Some("te")).as_deref(),
            Some("te-IN")
        );
        assert_eq!(simple_response_language(&base, Some("AUTO")), None);
        let mut detected = base;
        detected.detected_language = Some("ml".to_string());
        assert_eq!(
            simple_response_language(&detected, Some("te")).as_deref(),
            Some("ml-IN")
        );
    }

    #[test]
    fn test_decode_base64_str_is_strict() {
        assert_eq!(decode_base64_str("SGVsbG8="), Some(b"Hello".to_vec()));
        // A character outside the base64 alphabet must fail, not be skipped.
        assert_eq!(decode_base64_str("SGVs*bG8="), None);
    }

    #[tokio::test]
    async fn test_hex_audio_is_decoded_not_misread_as_base64() {
        // Raw 16-bit PCM samples 512, 1024 hex-encode to "00020004"; the field is
        // documented as base64 *or* hex, and hex is also valid base64, so this must
        // not be silently base64-decoded into garbage.
        let (samples, _sr) = decode_audio_input(&payload_with_base64("00020004"))
            .await
            .unwrap();
        assert_eq!(samples, vec![512, 1024]);
    }

    #[tokio::test]
    async fn test_invalid_audio_payload_errors() {
        assert!(
            decode_audio_input(&payload_with_base64("not valid audio!!"))
                .await
                .is_err()
        );
    }

    fn wav_bytes_float32() -> Vec<u8> {
        use hound::{SampleFormat, WavSpec, WavWriter};
        let spec = WavSpec {
            channels: 1,
            sample_rate: 16000,
            bits_per_sample: 32,
            sample_format: SampleFormat::Float,
        };
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut writer = WavWriter::new(&mut buf, spec).unwrap();
            for _ in 0..160 {
                writer.write_sample(0.1f32).unwrap();
            }
            writer.finalize().unwrap();
        }
        buf.into_inner()
    }

    #[tokio::test]
    async fn test_decode_converts_non_16_bit_wav_instead_of_garbage_pcm() {
        // A RIFF/WAVE container holding 32-bit float samples used to fail the direct
        // 16-bit read and fall through to the raw-PCM branch, feeding garbage to the
        // ASR engine. It must now be decoded properly (converted to 16-bit PCM).
        let wav = wav_bytes_float32();
        assert_eq!(&wav[0..4], b"RIFF");
        let (samples, sr) = decode_audio_input(&payload_with_base64(&hex::encode(&wav)))
            .await
            .expect("float WAV decodes");
        assert_eq!(samples.len(), 160);
        assert_eq!(sr, 16000);
        // 0.1 * 32767 ≈ 3277, well inside i16 range and not a zero/garbage block.
        assert!(samples.iter().any(|&s| s != 0));
    }

    #[tokio::test]
    async fn test_decode_rejects_malformed_wav_container() {
        // A file that claims to be RIFF/WAVE but cannot be parsed must error, not be
        // reinterpreted as raw PCM.
        let bad = b"RIFF____WAVE______________________".to_vec();
        let err = decode_audio_input(&payload_with_base64(&hex::encode(&bad)))
            .await
            .expect_err("malformed WAV container must be rejected");
        assert!(err.contains("Invalid WAV audio payload"), "got: {err}");
    }

    #[tokio::test]
    async fn test_decode_accepts_valid_16_bit_wav() {
        use hound::{SampleFormat, WavSpec, WavWriter};
        let spec = WavSpec {
            channels: 1,
            sample_rate: 16000,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut writer = WavWriter::new(&mut buf, spec).unwrap();
            for i in 0..160i16 {
                writer.write_sample(i * 100).unwrap();
            }
            writer.finalize().unwrap();
        }
        let (samples, sr) =
            decode_audio_input(&payload_with_base64(&hex::encode(buf.into_inner())))
                .await
                .unwrap();
        assert_eq!(samples.len(), 160);
        assert_eq!(sr, 16000);
    }

    #[test]
    fn test_sidecar_should_handle_model_gates_whisper_only() {
        assert!(sidecar_should_handle_model(None));
        assert!(sidecar_should_handle_model(Some("  ")));
        assert!(sidecar_should_handle_model(Some("whisper-base")));
        assert!(sidecar_should_handle_model(Some("WHISPER-SMALL")));
        assert!(sidecar_should_handle_model(Some("neural-sidecar")));
        // Explicit non-Whisper engines must bypass the sidecar.
        assert!(!sidecar_should_handle_model(Some("mock-asr")));
        assert!(!sidecar_should_handle_model(Some("unknown-engine")));
    }

    #[test]
    fn test_transcription_result_from_sidecar_valid_and_invalid() {
        let valid = voxforge_engine::qwen3::SidecarTranscription {
            text: "നമസ്കാരം".to_string(),
            valid: true,
            warning: None,
            detected_language: Some("ml".to_string()),
            language_probability: Some(0.9),
            duration_seconds: Some(2.0),
            segments: vec![voxforge_engine::qwen3::SidecarSegment {
                start_seconds: 0.5,
                end_seconds: 1.5,
                text: "നമസ്കാരം".to_string(),
            }],
        };
        let res = transcription_result_from_sidecar(&valid, None, valid.text.clone());
        assert_eq!(res.language, "ml-IN");
        assert_eq!(res.segments.len(), 1);
        assert_eq!(res.segments[0].start_ms, 500);
        assert_eq!(res.segments[0].end_ms, 1500);

        // Invalid transcript: segments suppressed, but detected language is kept.
        let invalid = voxforge_engine::qwen3::SidecarTranscription {
            text: String::new(),
            valid: false,
            warning: Some("transcript too short".to_string()),
            detected_language: Some("en".to_string()),
            language_probability: Some(0.3),
            duration_seconds: Some(1.0),
            segments: vec![voxforge_engine::qwen3::SidecarSegment {
                start_seconds: 0.0,
                end_seconds: 0.8,
                text: "bogus".to_string(),
            }],
        };
        let res = transcription_result_from_sidecar(&invalid, Some("ml-IN"), String::new());
        assert_eq!(res.language, "en-US");
        assert!(res.text.is_empty());
        assert!(res.segments.is_empty());
    }

    #[test]
    fn test_transcription_result_from_sidecar_falls_back_to_requested_language_and_segment() {
        let valid = voxforge_engine::qwen3::SidecarTranscription {
            text: "hello".to_string(),
            valid: true,
            warning: None,
            detected_language: None,
            language_probability: None,
            duration_seconds: Some(1.2),
            segments: Vec::new(),
        };
        let res = transcription_result_from_sidecar(&valid, Some("en-GB"), valid.text.clone());
        assert_eq!(res.language, "en-GB");
        assert_eq!(res.segments.len(), 1);
        assert_eq!(res.segments[0].end_ms, 1200);

        let res = transcription_result_from_sidecar(&valid, Some("AUTO"), valid.text.clone());
        assert_eq!(res.language, "und");
    }

    #[tokio::test]
    async fn test_sidecar_input_audio_validates_base64_and_paths() {
        let mut payload = payload_with_base64("SGVsbG8=");
        assert_eq!(
            sidecar_input_audio(&payload).await.as_deref(),
            Some("SGVsbG8=")
        );
        payload.audio_base64 = Some("   ".to_string());
        assert!(sidecar_input_audio(&payload).await.is_none());

        // Unsafe paths must never be read for sidecar transcription.
        let mut path_payload = payload_with_base64("");
        path_payload.audio_base64 = None;
        path_payload.audio_path = Some("../secret.wav".to_string());
        assert!(sidecar_input_audio(&path_payload).await.is_none());
        path_payload.audio_path = Some("C:\\Windows\\System32\\secret.wav".to_string());
        assert!(sidecar_input_audio(&path_payload).await.is_none());
        path_payload.audio_path = Some("does-not-exist-12345.wav".to_string());
        assert!(sidecar_input_audio(&path_payload).await.is_none());

        // A real local WAV is base64-encoded for the sidecar. Keep the fixture
        // out of the OS temp dir, which on some Windows hosts lives under a
        // blocked system prefix like C:\Windows\Temp.
        let tmp_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("asr-sidecar-test");
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let tmp = tmp_dir.join(format!(
            "voxforge-asr-sidecar-test-{}.wav",
            std::process::id()
        ));
        std::fs::write(&tmp, b"RIFFdata").unwrap();
        path_payload.audio_path = Some(tmp.to_string_lossy().to_string());
        let encoded = sidecar_input_audio(&path_payload).await;
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(
            encoded.as_deref(),
            Some(crate::routes::cloning::base64_encode(b"RIFFdata").as_str())
        );
    }

    #[tokio::test]
    async fn test_transcribe_rejects_invalid_language_parameter() {
        let registry = std::sync::Arc::new(voxforge_engine::EngineRegistry::new());
        let store = std::sync::Arc::new(voxforge_core::store::memory::MemoryStore::new());
        let hardware = voxforge_hardware::HardwareProbe::probe();
        let state = AppState::new(registry, store, hardware, None);
        let mut payload = payload_with_base64("SGVsbG8=");
        payload.language = Some("not a language!!".to_string());
        let err = transcribe_audio(State(state), Json(payload))
            .await
            .expect_err("invalid language must fail with 400");
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
        assert!(err.1.detail.contains("not a valid BCP-47"));
    }
}
