//! Sidecar auto-detection, transcription client, and audio resampling/embedding helpers.

// ---------------------------------------------------------------------------
// Private helpers used by Qwen3TtsEngine
// ---------------------------------------------------------------------------

/// Resample audio to the engine's 24 kHz working rate using the polyphase anti-alias filter.
///
/// Replaces the previous naive 2:1 decimation which aliased high-frequency speech content
/// (sibilance 5–8 kHz) into the baseband, causing "buzzy" or "robotic" artefacts in cloned voices.
/// The polyphase resampler applies a Kaiser-windowed sinc anti-alias filter before decimation.
pub(super) fn resample_to_24k(samples: &[i16], src_rate: u32) -> Vec<i16> {
    if src_rate == 24000 {
        return samples.to_vec();
    }
    voxforge_audio::Resampler::resample(samples, src_rate, 24000)
}

/// Compute the L2-normalized centroid (mean) of a set of 512-D embeddings.
pub(super) fn compute_l2_centroid(embeddings: &[Vec<f32>]) -> Vec<f32> {
    if embeddings.is_empty() {
        return vec![0.0f32; 512];
    }
    if embeddings.len() == 1 {
        return embeddings[0].clone();
    }
    let n = embeddings.len() as f32;
    let dim = embeddings[0].len();
    let mut centroid = vec![0.0f32; dim];
    for emb in embeddings {
        for (slot, &val) in centroid.iter_mut().zip(emb.iter()) {
            *slot += val;
        }
    }
    for slot in &mut centroid {
        *slot /= n;
    }
    // Re-normalize to unit sphere
    let l2: f32 = centroid.iter().map(|&x| x * x).sum::<f32>().sqrt();
    if l2 > 1e-6 {
        for slot in &mut centroid {
            *slot /= l2;
        }
    }
    centroid
}

/// Bumped whenever the API's sidecar supervisor starts or stops a managed
/// sidecar, so engine-side auto-detection caches cannot keep returning a stale
/// ``None``/dead URL after a lazy start or idle stop.
static SIDECAR_CACHE_GENERATION: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

pub(super) fn sidecar_cache_generation() -> u64 {
    SIDECAR_CACHE_GENERATION.load(std::sync::atomic::Ordering::Relaxed)
}

/// Force every `Qwen3TtsEngine` instance to re-scan local sidecar ports on the
/// next URL resolution.
pub fn invalidate_sidecar_detection_cache() {
    SIDECAR_CACHE_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
}

/// Auto-discover a local neural sidecar on the well-known ports.
///
/// Unit tests must stay hermetic: a developer running the app with a live sidecar
/// on port 9000 used to leak that server into engine tests (fake reference audio
/// was rejected by the real OmniVoice worker). Explicit `VOXFORGE_*_URL` env vars
/// and `with_endpoint` still work under test.
#[cfg(not(test))]
pub(super) fn auto_detected_sidecar_url() -> Option<String> {
    for port in [9000u16, 8880, 9880, 8000, 5000] {
        if auto_detect_local_port(port) {
            return Some(format!("http://127.0.0.1:{port}"));
        }
    }
    None
}

#[cfg(test)]
pub(super) fn auto_detected_sidecar_url() -> Option<String> {
    None
}

/// Return true only when an HTTP `/health` JSON response actually identifies
/// as a VoxForge neural sidecar (prevents unrelated apps on :8000/:5000 from
/// hijacking auto-discovery).
pub(super) fn is_voxforge_sidecar_health_response(http_response: &str) -> bool {
    let body = http_response
        .split_once("\r\n\r\n")
        .or_else(|| http_response.split_once("\n\n"))
        .map(|(_, b)| b.trim())
        .unwrap_or(http_response.trim());
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    obj.contains_key("cloning_capable")
        || obj.contains_key("available_backends")
        || obj.contains_key("backend")
}

#[cfg(not(test))]
fn auto_detect_local_port(port: u16) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(25)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(100)));
    if stream
        .write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 512];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() >= 16_384 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&buf);
    is_voxforge_sidecar_health_response(&text)
}

/// Parse a configured sidecar base URL. Blank values and explicit disable
/// sentinels (`off`, `none`, `disabled`) resolve to `None` instead of being
/// used as literal endpoints.
pub(super) fn parse_sidecar_endpoint(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty()
        || matches!(
            trimmed.to_ascii_lowercase().as_str(),
            "off" | "none" | "disabled"
        )
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Read the explicit sidecar environment configuration.
///
/// Returns `Some(None)` when the operator explicitly disabled the sidecar,
/// `Some(Some(url))` when an endpoint is configured, and `None` when neither
/// variable is set (auto-discovery may then run).
pub(super) fn explicit_sidecar_config() -> Option<Option<String>> {
    if let Ok(raw) = std::env::var("VOXFORGE_SIDECAR_URL") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(parse_sidecar_endpoint(trimmed));
        }
    }
    if let Ok(raw) = std::env::var("VOXFORGE_QWEN3_URL") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(parse_sidecar_endpoint(trimmed));
        }
    }
    None
}

/// Resolve the sidecar base URL used by standalone transcription calls.
///
/// Explicit `VOXFORGE_SIDECAR_URL`/`VOXFORGE_QWEN3_URL` configuration always
/// wins (including explicit disable sentinels). Auto-discovery on well-known
/// ports is opt-in so callers such as API unit tests can stay hermetic even
/// when the dependency is compiled without `cfg(test)`.
pub(super) fn transcription_sidecar_base_url_with_autodetect(auto_detect: bool) -> Option<String> {
    if let Some(configured) = explicit_sidecar_config() {
        return configured;
    }
    if auto_detect {
        auto_detected_sidecar_url()
    } else {
        None
    }
}

/// One timed segment returned by the sidecar `/transcribe` endpoint.
#[derive(Debug, Clone, PartialEq)]
pub struct SidecarSegment {
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub text: String,
}

/// Structured result from the local neural Whisper sidecar `/transcribe`.
#[derive(Debug, Clone, PartialEq)]
pub struct SidecarTranscription {
    pub text: String,
    pub valid: bool,
    pub warning: Option<String>,
    pub detected_language: Option<String>,
    pub language_probability: Option<f32>,
    pub duration_seconds: Option<f32>,
    pub segments: Vec<SidecarSegment>,
}

/// Why a sidecar `/transcribe` call did not produce a structured response.
#[derive(Debug, Clone, PartialEq)]
pub struct SidecarTranscriptionFailure {
    pub message: String,
    pub timed_out: bool,
    pub status: Option<u16>,
}

/// Outcome of calling the local sidecar `/transcribe` endpoint.
#[derive(Debug, Clone, PartialEq)]
pub enum SidecarTranscriptionOutcome {
    /// Sidecar produced a structured (valid or rejected) transcription.
    Success(SidecarTranscription),
    /// No sidecar is configured or discovered; callers may use local engines.
    Offline,
    /// A sidecar was discovered/configured but the request failed.
    Failed(SidecarTranscriptionFailure),
}

fn sidecar_transcribe_timeout() -> std::time::Duration {
    std::env::var("VOXFORGE_SIDECAR_TRANSCRIBE_TIMEOUT_SECS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|secs| *secs > 0)
        .map(std::time::Duration::from_secs)
        .unwrap_or_else(|| std::time::Duration::from_secs(300))
}

/// Parse and validate a sidecar `/transcribe` JSON payload.
///
/// A transcript is only valid when the sidecar explicitly says `valid: true`
/// and supplies non-empty text; malformed payloads return `None` so callers
/// never surface an empty 200 transcript as success.
pub fn parse_sidecar_transcription_payload(
    json: &serde_json::Value,
) -> Option<SidecarTranscription> {
    if !json.is_object()
        || (json.get("text").is_none()
            && json.get("valid").is_none()
            && json.get("language").is_none())
    {
        return None;
    }
    let text = json
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let explicit_valid = json.get("valid").and_then(|v| v.as_bool());
    let valid = explicit_valid.unwrap_or(false) && !text.is_empty();
    let warning = json
        .get("warning")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let detected_language = json
        .get("language")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let language_probability = json
        .get("language_probability")
        .and_then(|v| v.as_f64())
        .map(|p| p as f32);
    let duration_seconds = json
        .get("duration_seconds")
        .and_then(|v| v.as_f64())
        .filter(|d| d.is_finite() && *d >= 0.0)
        .map(|d| d as f32);
    let segments = if valid {
        json.get("segments")
            .and_then(|v| v.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|seg| {
                        let text = seg
                            .get("text")
                            .and_then(|t| t.as_str())
                            .map(str::trim)
                            .filter(|t| !t.is_empty())?
                            .to_string();
                        let start = seg
                            .get("start")
                            .and_then(|s| s.as_f64())
                            .filter(|s| s.is_finite())
                            .unwrap_or(0.0)
                            .max(0.0);
                        let end = seg
                            .get("end")
                            .and_then(|e| e.as_f64())
                            .filter(|e| e.is_finite())
                            .unwrap_or(start)
                            .max(start);
                        Some(SidecarSegment {
                            start_seconds: start,
                            end_seconds: end,
                            text,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    Some(SidecarTranscription {
        text,
        valid,
        warning,
        detected_language,
        language_probability,
        duration_seconds,
        segments,
    })
}

pub(super) fn sidecar_transcribe_payload(
    audio_base64: &str,
    language: Option<&str>,
    allow_language_fallback: bool,
) -> serde_json::Value {
    serde_json::json!({
        "audio_base64": audio_base64,
        "language": language,
        "allow_language_fallback": allow_language_fallback,
    })
}

/// Probe and invoke the local neural Whisper sidecar `/transcribe` endpoint.
///
/// Calls are structured so HTTP endpoints can tell "sidecar offline" apart from
/// "sidecar live but transcription failed/timed out" and never collapse the
/// latter into a misleading local-engine failure.
pub async fn transcribe_via_sidecar_outcome(
    audio_base64: &str,
    language: Option<&str>,
) -> SidecarTranscriptionOutcome {
    transcribe_via_sidecar_outcome_with_options(audio_base64, language, false).await
}

/// Variant of [`transcribe_via_sidecar_outcome`] that lets the caller disable
/// auto-discovery on well-known local ports while still honoring explicit
/// `VOXFORGE_SIDECAR_URL`/`VOXFORGE_QWEN3_URL` configuration.
pub async fn transcribe_via_sidecar_outcome_with_autodetect(
    audio_base64: &str,
    language: Option<&str>,
    auto_detect: bool,
) -> SidecarTranscriptionOutcome {
    transcribe_via_sidecar_outcome_with_options_and_autodetect(
        audio_base64,
        language,
        false,
        auto_detect,
    )
    .await
}

/// Variant of [`transcribe_via_sidecar_outcome`] that controls whether the
/// sidecar may retry with auto-detected language when an explicit hint yields
/// a rejected transcript. Public ASR endpoints keep this `false` so callers
/// never receive a relabelled language; reference-audio prep may enable it to
/// recover transcripts for clips whose spoken language differs from the hint.
pub async fn transcribe_via_sidecar_outcome_with_options(
    audio_base64: &str,
    language: Option<&str>,
    allow_language_fallback: bool,
) -> SidecarTranscriptionOutcome {
    transcribe_via_sidecar_outcome_with_options_and_autodetect(
        audio_base64,
        language,
        allow_language_fallback,
        true,
    )
    .await
}

async fn transcribe_via_sidecar_outcome_with_options_and_autodetect(
    audio_base64: &str,
    language: Option<&str>,
    allow_language_fallback: bool,
    auto_detect: bool,
) -> SidecarTranscriptionOutcome {
    if audio_base64.trim().is_empty() {
        return SidecarTranscriptionOutcome::Offline;
    }

    let Some(base_url) = transcription_sidecar_base_url_with_autodetect(auto_detect) else {
        return SidecarTranscriptionOutcome::Offline;
    };

    let endpoint = if base_url.ends_with("/synthesize") {
        format!("{}/transcribe", base_url.trim_end_matches("/synthesize"))
    } else {
        format!("{base_url}/transcribe")
    };

    let timeout = sidecar_transcribe_timeout();
    let client = match reqwest::Client::builder().timeout(timeout).build() {
        Ok(client) => client,
        Err(err) => {
            return SidecarTranscriptionOutcome::Failed(SidecarTranscriptionFailure {
                message: format!("could not initialize HTTP client: {err}"),
                timed_out: false,
                status: None,
            })
        }
    };

    let payload = sidecar_transcribe_payload(audio_base64, language, allow_language_fallback);

    match client
        .post(&endpoint)
        .header(
            voxforge_core::sidecar_auth::SIDECAR_TOKEN_HEADER,
            voxforge_core::sidecar_auth::token(),
        )
        .json(&payload)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let status = resp.status();
            let json = match resp.json::<serde_json::Value>().await {
                Ok(json) => json,
                Err(err) => {
                    tracing::warn!(endpoint = %endpoint, error = %err, "Sidecar /transcribe returned an unreadable payload");
                    return SidecarTranscriptionOutcome::Failed(SidecarTranscriptionFailure {
                        message: format!("sidecar returned unreadable JSON: {err}"),
                        timed_out: false,
                        status: Some(status.as_u16()),
                    });
                }
            };
            let Some(parsed) = parse_sidecar_transcription_payload(&json) else {
                tracing::warn!(endpoint = %endpoint, "Sidecar /transcribe returned a malformed payload");
                return SidecarTranscriptionOutcome::Failed(SidecarTranscriptionFailure {
                    message: "sidecar returned a malformed transcription payload".to_string(),
                    timed_out: false,
                    status: Some(status.as_u16()),
                });
            };
            if !parsed.valid {
                tracing::warn!(
                    endpoint = %endpoint,
                    warning = ?parsed.warning,
                    "Sidecar transcription rejected by validation; not storing as reference transcript"
                );
            }
            SidecarTranscriptionOutcome::Success(parsed)
        }
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            let detail = body.trim();
            let message = if detail.is_empty() {
                format!("sidecar returned HTTP {}", status.as_u16())
            } else {
                format!("sidecar returned HTTP {}: {}", status.as_u16(), detail)
            };
            tracing::warn!(status = %status, endpoint = %endpoint, "Sidecar /transcribe non-success status");
            SidecarTranscriptionOutcome::Failed(SidecarTranscriptionFailure {
                message,
                timed_out: false,
                status: Some(status.as_u16()),
            })
        }
        Err(err) => {
            let timed_out = err.is_timeout();
            tracing::warn!(
                error = %err,
                timeout_secs = timeout.as_secs(),
                endpoint = %endpoint,
                "Sidecar /transcribe request failed"
            );
            let message = if timed_out {
                format!(
                    "neural sidecar transcription timed out after {}s",
                    timeout.as_secs()
                )
            } else {
                format!("neural sidecar request failed: {err}")
            };
            SidecarTranscriptionOutcome::Failed(SidecarTranscriptionFailure {
                message,
                timed_out,
                status: None,
            })
        }
    }
}

/// Probe and invoke the local neural Whisper sidecar `/transcribe` endpoint if live.
/// Returns `None` without fabricated placeholder text when offline or unavailable.
pub async fn transcribe_via_sidecar_detailed(
    audio_base64: &str,
    language: Option<&str>,
) -> Option<SidecarTranscription> {
    transcribe_via_sidecar_detailed_with_options(audio_base64, language, false).await
}

/// Variant of [`transcribe_via_sidecar_detailed`] that controls sidecar
/// language fallback. See [`transcribe_via_sidecar_outcome_with_options`].
pub async fn transcribe_via_sidecar_detailed_with_options(
    audio_base64: &str,
    language: Option<&str>,
    allow_language_fallback: bool,
) -> Option<SidecarTranscription> {
    detailed_from_outcome(
        transcribe_via_sidecar_outcome_with_options(
            audio_base64,
            language,
            allow_language_fallback,
        )
        .await,
    )
}

/// Variant of [`transcribe_via_sidecar_detailed`] that lets the caller disable
/// auto-discovery on well-known local ports while still honoring explicit
/// `VOXFORGE_SIDECAR_URL`/`VOXFORGE_QWEN3_URL` configuration.
pub async fn transcribe_via_sidecar_detailed_with_autodetect(
    audio_base64: &str,
    language: Option<&str>,
    auto_detect: bool,
) -> Option<SidecarTranscription> {
    detailed_from_outcome(
        transcribe_via_sidecar_outcome_with_autodetect(audio_base64, language, auto_detect).await,
    )
}

fn detailed_from_outcome(outcome: SidecarTranscriptionOutcome) -> Option<SidecarTranscription> {
    match outcome {
        SidecarTranscriptionOutcome::Success(parsed) => Some(parsed),
        SidecarTranscriptionOutcome::Offline => None,
        SidecarTranscriptionOutcome::Failed(failure) => {
            tracing::warn!(error = %failure.message, "Sidecar /transcribe failed");
            None
        }
    }
}

/// Probe and invoke the local neural Whisper sidecar `/transcribe` endpoint if live.
/// Returns `None` without fabricated placeholder text when offline or unavailable.
pub async fn transcribe_via_sidecar(audio_base64: &str, language: Option<&str>) -> Option<String> {
    let result = transcribe_via_sidecar_detailed(audio_base64, language).await?;
    if !result.valid {
        return None;
    }
    let text = result.text.trim();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

/// Result of a sidecar `/bake` request, with response bytes independently
/// verified against the hashes and pinned runtime/model contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarBakeResponse {
    pub state_bytes: Vec<u8>,
    pub reference_sha256: String,
    pub normalized_reference_wav: Vec<u8>,
    pub runtime_version: String,
    pub model_id: String,
    pub model_revision: String,
    pub sample_rate: u32,
    pub tensor_count: usize,
}

/// Failure detail for a configured/discovered sidecar `/bake` request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarBakeFailure {
    pub message: String,
    pub timed_out: bool,
    pub status: Option<u16>,
}

/// Outcome of calling the sidecar `/bake` endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidecarBakeOutcome {
    Success(SidecarBakeResponse),
    Offline,
    Failed(SidecarBakeFailure),
}

fn sidecar_bake_timeout() -> std::time::Duration {
    std::env::var("VOXFORGE_SIDECAR_BAKE_TIMEOUT_SECS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|secs| *secs > 0)
        .map(std::time::Duration::from_secs)
        .unwrap_or_else(|| std::time::Duration::from_secs(900))
}

fn sidecar_endpoint(base_url: &str, route: &str) -> String {
    let stripped = base_url
        .trim()
        .trim_end_matches('/')
        .strip_suffix("/synthesize")
        .unwrap_or_else(|| base_url.trim().trim_end_matches('/'));
    format!("{stripped}{route}")
}

fn json_u64_field(json: &serde_json::Value, field: &str) -> Option<u64> {
    json.get(field).and_then(|v| v.as_u64())
}

/// Parse and verify a sidecar `/bake` payload.
///
/// The sidecar normalizes the reference audio and exports the Pocket streaming
/// state. Rust independently checks the returned hashes/sizes, decoded state
/// schema, pinned runtime/model identifiers, and that the returned normalized
/// WAV bytes match `reference_sha256`.
pub fn parse_sidecar_bake_payload(json: &serde_json::Value) -> Result<SidecarBakeResponse, String> {
    use voxforge_core::voxpack::{
        is_sha256_hex, sha256_hex, POCKET_MULTILINGUAL_MODEL_ID, POCKET_MULTILINGUAL_REVISION,
        POCKET_RUNTIME_VERSION, POCKET_TENSOR_COUNT,
    };

    let state_base64 = json
        .get("state_base64")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "sidecar /bake response is missing state_base64".to_string())?;
    let state_bytes = crate::base64::decode(state_base64)
        .ok_or_else(|| "sidecar /bake state_base64 is not valid Base64".to_string())?;
    if state_bytes.is_empty() {
        return Err("sidecar /bake returned an empty voice state".to_string());
    }
    if state_bytes.len() > voxforge_core::voxpack::MAX_PACK_STATE_BYTES {
        return Err("sidecar /bake returned a voice state larger than 32 MB".to_string());
    }
    let actual_state_sha = sha256_hex(&state_bytes);
    let reported_state_sha = json
        .get("state_sha256")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "sidecar /bake response is missing state_sha256".to_string())?;
    if !is_sha256_hex(reported_state_sha) || reported_state_sha != actual_state_sha {
        return Err("sidecar /bake state_sha256 does not match returned state bytes".to_string());
    }
    let reported_state_size = json_u64_field(json, "state_size_bytes")
        .ok_or_else(|| "sidecar /bake response is missing state_size_bytes".to_string())?;
    if reported_state_size != state_bytes.len() as u64 {
        return Err(
            "sidecar /bake state_size_bytes does not match returned state bytes".to_string(),
        );
    }

    let reference_sha256 = json
        .get("reference_sha256")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "sidecar /bake response is missing reference_sha256".to_string())?
        .to_string();
    if !is_sha256_hex(&reference_sha256) {
        return Err("sidecar /bake reference_sha256 is not a SHA-256 hex digest".to_string());
    }
    let normalized_ref_base64 = json
        .get("normalized_reference_base64")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            "sidecar /bake response is missing normalized_reference_base64".to_string()
        })?;
    let normalized_reference_wav = crate::base64::decode(normalized_ref_base64)
        .ok_or_else(|| "sidecar /bake normalized reference is not valid Base64".to_string())?;
    if normalized_reference_wav.len() < 44 {
        return Err("sidecar /bake returned an invalid normalized reference WAV".to_string());
    }
    let reported_ref_size =
        json_u64_field(json, "normalized_reference_bytes").ok_or_else(|| {
            "sidecar /bake response is missing normalized_reference_bytes".to_string()
        })?;
    if reported_ref_size != normalized_reference_wav.len() as u64 {
        return Err(
            "sidecar /bake normalized_reference_bytes does not match returned reference bytes"
                .to_string(),
        );
    }
    if sha256_hex(&normalized_reference_wav) != reference_sha256 {
        return Err(
            "sidecar /bake reference_sha256 does not match returned normalized reference bytes"
                .to_string(),
        );
    }

    let runtime_version = json
        .get("runtime_version")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "sidecar /bake response is missing runtime_version".to_string())?;
    if runtime_version != POCKET_RUNTIME_VERSION {
        return Err(format!(
            "sidecar /bake runtime_version '{runtime_version}' does not match required '{POCKET_RUNTIME_VERSION}'"
        ));
    }
    let model = json
        .get("model")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "sidecar /bake response is missing model binding".to_string())?;
    let model_id = model
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "sidecar /bake response is missing model.id".to_string())?;
    let model_revision = model
        .get("revision")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "sidecar /bake response is missing model.revision".to_string())?;
    if model_id != POCKET_MULTILINGUAL_MODEL_ID || model_revision != POCKET_MULTILINGUAL_REVISION {
        return Err(format!(
            "sidecar /bake model '{model_id}@{model_revision}' does not match the pinned Pocket TTS Multilingual release"
        ));
    }
    let sample_rate = json_u64_field(json, "sample_rate")
        .filter(|rate| *rate > 0 && *rate <= u32::MAX as u64)
        .ok_or_else(|| "sidecar /bake response has an invalid sample_rate".to_string())?
        as u32;
    let tensor_count = json_u64_field(json, "tensor_count")
        .ok_or_else(|| "sidecar /bake response is missing tensor_count".to_string())?;
    if tensor_count != POCKET_TENSOR_COUNT as u64 {
        return Err(format!(
            "sidecar /bake reported tensor_count {tensor_count}; expected {POCKET_TENSOR_COUNT}"
        ));
    }

    Ok(SidecarBakeResponse {
        state_bytes,
        reference_sha256,
        normalized_reference_wav,
        runtime_version: runtime_version.to_string(),
        model_id: model_id.to_string(),
        model_revision: model_revision.to_string(),
        sample_rate,
        tensor_count: tensor_count as usize,
    })
}

pub(super) fn sidecar_bake_base_url_with_autodetect(auto_detect: bool) -> Option<String> {
    transcription_sidecar_base_url_with_autodetect(auto_detect)
}

/// Invoke the local sidecar `/bake` endpoint to encode a normalized reference
/// WAV into pinned Pocket TTS Multilingual streaming state.
pub async fn bake_pocket_state_via_sidecar(
    reference_audio: &str,
    config_path: &str,
    weights_path: &str,
    tokenizer_path: &str,
) -> SidecarBakeOutcome {
    bake_pocket_state_via_sidecar_with_autodetect(
        reference_audio,
        config_path,
        weights_path,
        tokenizer_path,
        true,
    )
    .await
}

/// Variant of [`bake_pocket_state_via_sidecar`] that lets the caller disable
/// local port auto-discovery while honoring explicit sidecar env config.
pub async fn bake_pocket_state_via_sidecar_with_autodetect(
    reference_audio: &str,
    config_path: &str,
    weights_path: &str,
    tokenizer_path: &str,
    auto_detect: bool,
) -> SidecarBakeOutcome {
    if reference_audio.trim().is_empty() {
        return SidecarBakeOutcome::Failed(SidecarBakeFailure {
            message: "reference audio is empty".to_string(),
            timed_out: false,
            status: None,
        });
    }
    let Some(base_url) = sidecar_bake_base_url_with_autodetect(auto_detect) else {
        return SidecarBakeOutcome::Offline;
    };
    let endpoint = sidecar_endpoint(&base_url, "/bake");
    let timeout = sidecar_bake_timeout();
    let client = match reqwest::Client::builder().timeout(timeout).build() {
        Ok(client) => client,
        Err(err) => {
            return SidecarBakeOutcome::Failed(SidecarBakeFailure {
                message: format!("could not initialize HTTP client: {err}"),
                timed_out: false,
                status: None,
            })
        }
    };
    let payload = serde_json::json!({
        "reference_audio": reference_audio,
        "config_path": config_path,
        "weights_path": weights_path,
        "tokenizer_path": tokenizer_path,
    });

    match client
        .post(&endpoint)
        .header(
            voxforge_core::sidecar_auth::SIDECAR_TOKEN_HEADER,
            voxforge_core::sidecar_auth::token(),
        )
        .json(&payload)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let status = resp.status();
            let json = match resp.json::<serde_json::Value>().await {
                Ok(json) => json,
                Err(err) => {
                    tracing::warn!(endpoint = %endpoint, error = %err, "Sidecar /bake returned an unreadable payload");
                    return SidecarBakeOutcome::Failed(SidecarBakeFailure {
                        message: format!("sidecar returned unreadable JSON: {err}"),
                        timed_out: false,
                        status: Some(status.as_u16()),
                    });
                }
            };
            match parse_sidecar_bake_payload(&json) {
                Ok(parsed) => SidecarBakeOutcome::Success(parsed),
                Err(message) => {
                    tracing::warn!(endpoint = %endpoint, error = %message, "Sidecar /bake returned an invalid payload");
                    SidecarBakeOutcome::Failed(SidecarBakeFailure {
                        message,
                        timed_out: false,
                        status: Some(status.as_u16()),
                    })
                }
            }
        }
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            let detail = body.trim();
            let message = if detail.is_empty() {
                format!("sidecar returned HTTP {}", status.as_u16())
            } else {
                format!("sidecar returned HTTP {}: {}", status.as_u16(), detail)
            };
            tracing::warn!(status = %status, endpoint = %endpoint, "Sidecar /bake non-success status");
            SidecarBakeOutcome::Failed(SidecarBakeFailure {
                message,
                timed_out: false,
                status: Some(status.as_u16()),
            })
        }
        Err(err) => {
            let timed_out = err.is_timeout();
            tracing::warn!(
                error = %err,
                timeout_secs = timeout.as_secs(),
                endpoint = %endpoint,
                "Sidecar /bake request failed"
            );
            let message = if timed_out {
                format!("neural sidecar bake timed out after {}s", timeout.as_secs())
            } else {
                format!("neural sidecar request failed: {err}")
            };
            SidecarBakeOutcome::Failed(SidecarBakeFailure {
                message,
                timed_out,
                status: None,
            })
        }
    }
}
