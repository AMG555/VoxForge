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
use voxforge_asr::{AsrEngineInfo, TranscriptionOptions};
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

    // Try real neural Whisper sidecar first when available and mock engine isn't explicitly requested.
    if payload.model.as_deref() != Some("mock-asr") {
        if let Some(ref b64) = payload.audio_base64 {
            if let Some(neural) =
                try_sidecar_transcribe_detailed(b64, payload.language.as_deref()).await
            {
                let detected_language = neural
                    .detected_language
                    .as_deref()
                    .map(voxforge_engine::qwen3::normalize_detected_language_code);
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
                // Return Whisper's audio language detection even when transcript
                // validation rejected the text: language identification is still
                // valid evidence for cloning and UI display.
                let simple = SimpleTranscriptionResponse {
                    text: valid_text,
                    language: detected_language,
                    language_probability: neural.language_probability,
                };
                return Ok(with_asr_source_header(
                    Json(simple).into_response(),
                    "neural-sidecar",
                ));
            }
        }
    }

    // 1. Decode audio data
    let (pcm_samples, sample_rate) = decode_audio_input(&payload).await.map_err(|detail| {
        (
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/invalid-audio-input".to_string(),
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
                    problem_type: "https://voxforge.org/errors/asr-engine-not-found".to_string(),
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
                    problem_type: "https://voxforge.org/errors/no-asr-engine".to_string(),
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
                    problem_type: "https://voxforge.org/errors/transcription-failed".to_string(),
                    title: "Transcription Failed".to_string(),
                    status: 500,
                    detail: e.to_string(),
                    instance: "/v1/audio/transcriptions".to_string(),
                }),
            )
        })?;

    // 5. Serialize output according to response_format (mark fallback source honestly via header)
    let response = match format_str.as_str() {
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
            // Default OpenAI simple json
            let simple = SimpleTranscriptionResponse {
                text: result.text,
                language: None,
                language_probability: None,
            };
            Json(simple).into_response()
        }
    };
    let source = engine.id();
    Ok(with_asr_source_header(response, &source))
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

    // Reject absolute paths into known-sensitive system directories. Documented in
    // SECURITY.md but previously only relative traversal (`..`) was blocked, so an
    // absolute `/etc/...` or `C:\Windows\...` path would still be opened and its
    // contents leaked back as a transcript. Normalise separators so the check works
    // for both POSIX and Windows paths.
    let normalized = trimmed.to_lowercase().replace('\\', "/");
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
    !FORBIDDEN_DIR_PREFIXES
        .iter()
        .any(|prefix| normalized.starts_with(prefix))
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
) -> Option<voxforge_engine::qwen3::SidecarTranscription> {
    voxforge_engine::qwen3::transcribe_via_sidecar_detailed(audio_base64, language).await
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
        };
        let json = serde_json::to_value(&with_language).expect("serializes");
        assert_eq!(json["text"], "നമസ്കാരം");
        assert_eq!(json["language"], "ml-IN");
        assert!((json["language_probability"].as_f64().unwrap() - 0.91).abs() < 1e-6);

        let without_language = SimpleTranscriptionResponse {
            text: "hello".to_string(),
            language: None,
            language_probability: None,
        };
        let json = serde_json::to_value(&without_language).expect("serializes");
        assert!(json.get("language").is_none());
        assert!(json.get("language_probability").is_none());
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
}
