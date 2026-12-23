use async_trait::async_trait;
use chrono::Utc;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::sync::{mpsc, RwLock};
use uuid::Uuid;
use voxforge_core::error::{Result, VoxForgeError};
use voxforge_core::models::{
    AudioChunk, CloneVoiceRequest, ClonedSynthesisRequest, Gender, Voice, VoiceProfile,
};

use crate::traits::{ClonedSynthesisMeta, EngineCapabilities, SynthesisRequest, TtsEngine};

fn encode_base64_bytes(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn sidecar_header_opt(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn parse_sidecar_warnings_header(raw: &str) -> Vec<String> {
    raw.split(" | ")
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .map(ToString::to_string)
        .collect()
}

/// True when the bytes carry a compressed audio container/codec signature.
fn looks_like_compressed_audio(bytes: &[u8]) -> bool {
    bytes.starts_with(b"OggS")
        || bytes.starts_with(b"fLaC")
        || bytes.starts_with(b"ID3")
        || bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3])
        || (bytes.len() >= 12 && &bytes[4..8] == b"ftyp")
        || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)
}

/// Decode in-memory compressed audio (MP3, OGG/Vorbis, FLAC, M4A/AAC/ALAC) to mono PCM16.
fn decode_compressed_audio_to_pcm16(bytes: &[u8]) -> std::result::Result<(Vec<i16>, u32), String> {
    use std::io::Cursor;
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
    use symphonia::core::errors::Error as SymphoniaError;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    let cursor = Cursor::new(bytes.to_vec());
    let mss = MediaSourceStream::new(Box::new(cursor), Default::default());
    let mut hint = Hint::new();
    if bytes.starts_with(b"OggS") {
        hint.with_extension("ogg");
    } else if bytes.starts_with(b"fLaC") {
        hint.with_extension("flac");
    } else if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        hint.with_extension("m4a");
    } else if bytes.starts_with(b"ID3")
        || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)
    {
        hint.with_extension("mp3");
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("unsupported or malformed compressed audio: {e}"))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| "compressed audio contains no decodable track".to_string())?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("no decoder available for compressed audio: {e}"))?;

    let mut pcm_samples: Vec<i16> = Vec::new();
    let mut sample_rate = 24_000u32;
    let mut channels = 1usize;

    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(ref err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break
            }
            Err(SymphoniaError::ResetRequired) => break,
            Err(e) => return Err(format!("error reading compressed audio packet: {e}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(audio_buf) => {
                let spec = *audio_buf.spec();
                sample_rate = spec.rate;
                channels = spec.channels.count().max(1);
                let mut sample_buf = SampleBuffer::<i16>::new(audio_buf.capacity() as u64, spec);
                sample_buf.copy_interleaved_ref(audio_buf);
                pcm_samples.extend_from_slice(sample_buf.samples());
            }
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(SymphoniaError::IoError(ref err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break
            }
            Err(SymphoniaError::ResetRequired) => break,
            Err(e) => return Err(format!("error decoding compressed audio frame: {e}")),
        }
    }

    if pcm_samples.is_empty() {
        return Err("compressed audio decoded to zero samples".to_string());
    }
    let mono = if channels > 1 {
        voxforge_audio::WavEncoder::downmix_interleaved_to_mono(&pcm_samples, channels)
    } else {
        pcm_samples
    };
    Ok((mono, sample_rate))
}

/// Decode a reference audio payload (RIFF WAV, MP3/OGG/FLAC/M4A compressed, or legacy
/// raw 24 kHz PCM16) into mono PCM16 samples plus the source sample rate.
fn decode_reference_audio_bytes(bytes: &[u8]) -> std::result::Result<(Vec<i16>, u32), String> {
    if bytes.is_empty() {
        return Err("reference audio payload is empty".to_string());
    }
    if bytes.starts_with(b"RIFF") || bytes.starts_with(b"RIFX") || bytes.starts_with(b"RF64") {
        return voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(bytes)
            .map_err(|e| format!("invalid WAV reference audio: {e}"));
    }
    if looks_like_compressed_audio(bytes) {
        return decode_compressed_audio_to_pcm16(bytes);
    }
    if bytes.len() >= 4 {
        let pcm: Vec<i16> = bytes
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect();
        return Ok((pcm, 24_000));
    }
    Err("reference audio payload is too small or an unsupported format".to_string())
}

/// Ensure legacy profiles holding raw PCM16 or hex reach the sidecar wrapped in a RIFF WAV container.
fn normalize_reference_audio_for_sidecar(raw_or_b64: &str) -> String {
    let bytes = decode_audio_payload(raw_or_b64);
    if bytes.is_empty() {
        return raw_or_b64.to_string();
    }
    let has_known_container = bytes.starts_with(b"RIFF")
        || bytes.starts_with(b"RIFX")
        || bytes.starts_with(b"RF64")
        || looks_like_compressed_audio(&bytes);
    if has_known_container {
        return raw_or_b64.to_string();
    }
    if bytes.len() >= 4 && bytes.len().is_multiple_of(2) {
        let pcm: Vec<i16> = bytes
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect();
        if let Ok(wav_bytes) = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1) {
            return encode_base64_bytes(&wav_bytes);
        }
    }
    raw_or_b64.to_string()
}

fn decode_audio_payload(payload: &str) -> Vec<u8> {
    let clean = if let Some(idx) = payload.find(',') {
        payload[idx + 1..].trim()
    } else {
        payload.trim()
    };
    // 1. Try hex decode if all characters are valid hex
    if !clean.is_empty()
        && clean.chars().all(|c| c.is_ascii_hexdigit())
        && clean.len().is_multiple_of(2)
    {
        if let Ok(bytes) = hex::decode(clean) {
            return bytes;
        }
    }
    // 2. Base64 decode
    decode_base64(clean).unwrap_or_else(|| clean.as_bytes().to_vec())
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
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
            continue;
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

const TONE_MATCH_MODE_WARNING: &str = "Rendered with non-neural Tone Match (Edge-TTS + DSP). This matches timbre/prosody heuristics; it is not neural voice cloning.";

#[derive(Debug, Clone)]
struct SidecarCloningReady {
    base_url: String,
    backend: Option<String>,
    device: Option<String>,
}

#[derive(Debug, Clone)]
struct CloningModeResolution {
    mode: &'static str,
    base_url: Option<String>,
    backend: Option<String>,
    device: Option<String>,
    warning: Option<String>,
}

/// Derive the sidecar base URL from a configured endpoint that may include
/// `/synthesize` or another route suffix.
fn sidecar_base_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    let mut base = trimmed;
    for suffix in ["/synthesize", "/transcribe", "/health"] {
        if let Some(stripped) = base.strip_suffix(suffix) {
            base = stripped;
            break;
        }
    }
    base.trim_end_matches('/').to_string()
}

/// VoxForge Studio Engine — honest display name for the `qwen3-tts` engine ID.
///
/// The legacy ID stays `qwen3-tts` for API, profile, and alias compatibility.
/// Neural reference cloning is provided by the optional Python sidecar; when no
/// cloning-capable sidecar is ready, only the explicit `allow_tone_match`
/// opt-in selects the non-neural Edge-TTS + DSP Tone Match path.
pub struct Qwen3TtsEngine {
    sample_rate: u32,
    clone_count: AtomicUsize,
    endpoint_url: Option<String>,
    client: reqwest::Client,
    cloned_profiles: Arc<RwLock<HashMap<String, VoiceProfile>>>,
    sidecar_cache: std::sync::RwLock<Option<(std::time::Instant, Option<String>)>>,
}

impl Default for Qwen3TtsEngine {
    fn default() -> Self {
        Self::new(24000)
    }
}

impl Qwen3TtsEngine {
    pub fn new(sample_rate: u32) -> Self {
        let endpoint_url = match explicit_sidecar_config() {
            Some(url) => url,
            None => auto_detected_sidecar_url(),
        };

        let mut profiles_map = HashMap::new();
        if let Ok(dir_str) = std::env::var("VOXFORGE_PROFILES_DIR") {
            let dir = std::path::PathBuf::from(dir_str.trim());
            match std::fs::read_dir(&dir) {
                Ok(entries) => {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.is_file()
                            && path.extension().and_then(|s| s.to_str()) == Some("json")
                        {
                            match std::fs::read_to_string(&path) {
                                Ok(content) => {
                                    match serde_json::from_str::<VoiceProfile>(&content) {
                                        Ok(profile) => {
                                            profiles_map.insert(profile.id.clone(), profile);
                                        }
                                        Err(e) => tracing::warn!(
                                            path = %path.display(),
                                            error = %e,
                                            "Skipping unreadable voice profile JSON"
                                        ),
                                    }
                                }
                                Err(e) => tracing::warn!(
                                    path = %path.display(),
                                    error = %e,
                                    "Could not read voice profile file"
                                ),
                            }
                        }
                    }
                }
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => tracing::warn!(
                    dir = %dir.display(),
                    error = %e,
                    "Could not scan voice profile directory"
                ),
                Err(_) => {}
            }
        }

        let sidecar_cache =
            std::sync::RwLock::new(Some((std::time::Instant::now(), endpoint_url.clone())));

        let sidecar_timeout_secs = std::env::var("VOXFORGE_SIDECAR_TIMEOUT_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&s| s >= 10)
            .unwrap_or(600);

        Self {
            sample_rate,
            clone_count: AtomicUsize::new(0),
            endpoint_url,
            client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(sidecar_timeout_secs))
                .build()
                .unwrap_or_default(),
            cloned_profiles: Arc::new(RwLock::new(profiles_map)),
            sidecar_cache,
        }
    }

    pub fn with_endpoint(mut self, url: impl Into<String>) -> Self {
        let u = url.into();
        self.endpoint_url = Some(u.clone());
        if let Ok(mut guard) = self.sidecar_cache.write() {
            *guard = Some((std::time::Instant::now(), Some(u)));
        }
        self
    }

    pub fn resolve_sidecar_url(&self) -> Option<String> {
        if let Some(ref url) = self.endpoint_url {
            return Some(url.clone());
        }
        if let Some(configured) = explicit_sidecar_config() {
            return configured;
        }

        let now = std::time::Instant::now();
        if let Ok(guard) = self.sidecar_cache.read() {
            if let Some((checked_at, ref cached_url)) = *guard {
                if now.duration_since(checked_at) < std::time::Duration::from_secs(10) {
                    return cached_url.clone();
                }
            }
        }

        let detected = auto_detected_sidecar_url();

        if let Ok(mut guard) = self.sidecar_cache.write() {
            *guard = Some((now, detected.clone()));
        }

        detected
    }

    /// Probe the sidecar `/health` endpoint and require a ready, cloning-capable
    /// backend before neural cloning is allowed.
    async fn probe_sidecar_cloning_ready(&self, url: &str) -> Result<SidecarCloningReady> {
        let base = sidecar_base_url(url);
        let health_url = format!("{base}/health");
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(2))
            .build()
            .map_err(|e| {
                VoxForgeError::Engine(format!("Failed to build sidecar health probe client: {e}"))
            })?;
        let resp = client.get(&health_url).send().await.map_err(|e| {
            VoxForgeError::Engine(format!(
                "Voice cloning requires a ready, cloning-capable neural sidecar, but {health_url} is unreachable ({e}). Start the neural sidecar in Runtime Setup, or explicitly opt in to non-neural Tone Match (Edge-TTS + DSP) with allow_tone_match=true."
            ))
        })?;
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let parsed: serde_json::Value =
            serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
        let ready = parsed
            .get("ready")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let cloning_capable = parsed
            .get("cloning_capable")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let backend = parsed
            .get("backend")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let device = parsed
            .get("device")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let backend_label = backend.clone().unwrap_or_else(|| "unknown".to_string());
        if !status.is_success() && status.as_u16() != 503 {
            return Err(VoxForgeError::Engine(format!(
                "Neural sidecar health check at {health_url} returned HTTP {} (backend='{backend_label}'). Start a cloning-capable sidecar, or explicitly opt in to non-neural Tone Match (Edge-TTS + DSP) with allow_tone_match=true.",
                status.as_u16()
            )));
        }
        if !ready {
            let sidecar_error = parsed
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("sidecar reported ready=false");
            return Err(VoxForgeError::Engine(format!(
                "Neural sidecar at {base} is not ready (backend='{backend_label}', error='{sidecar_error}'). Wait for weights to load or start a cloning-capable sidecar; non-neural Tone Match (Edge-TTS + DSP) requires explicit allow_tone_match=true."
            )));
        }
        if !cloning_capable {
            return Err(VoxForgeError::Engine(format!(
                "Neural sidecar backend '{backend_label}' at {base} is ready but not cloning-capable. Start OmniVoice/F5-TTS/Pocket (cloning) sidecar, or explicitly opt in to non-neural Tone Match (Edge-TTS + DSP) with allow_tone_match=true."
            )));
        }
        Ok(SidecarCloningReady {
            base_url: base,
            backend,
            device,
        })
    }

    /// Resolve whether cloning should use the neural sidecar or the explicit
    /// non-neural Tone Match opt-in. Fails closed when neither applies.
    async fn resolve_cloning_mode(&self, allow_tone_match: bool) -> Result<CloningModeResolution> {
        if let Some(url) = self.resolve_sidecar_url() {
            match self.probe_sidecar_cloning_ready(&url).await {
                Ok(ready) => {
                    return Ok(CloningModeResolution {
                        mode: "neural-sidecar",
                        base_url: Some(ready.base_url),
                        backend: ready.backend,
                        device: ready.device,
                        warning: None,
                    });
                }
                Err(err) if allow_tone_match => {
                    return Ok(CloningModeResolution {
                        mode: "tone-match",
                        base_url: None,
                        backend: None,
                        device: None,
                        warning: Some(format!(
                            "Rendered with non-neural Tone Match (Edge-TTS + DSP) because the neural sidecar is unavailable: {err}"
                        )),
                    });
                }
                Err(err) => return Err(err),
            }
        }
        if allow_tone_match {
            return Ok(CloningModeResolution {
                mode: "tone-match",
                base_url: None,
                backend: None,
                device: None,
                warning: Some(TONE_MATCH_MODE_WARNING.to_string()),
            });
        }
        Err(VoxForgeError::Engine(
            "Voice cloning requires a ready, cloning-capable neural sidecar, but none is configured or detected. Start the neural sidecar (Runtime Setup → Full Cloning Studio), or explicitly opt in to non-neural Tone Match (Edge-TTS + DSP) with allow_tone_match=true."
                .to_string(),
        ))
    }

    /// Synthesize base (non-cloned) text for scripts with no working Edge voice
    /// (Punjabi Gurmukhi, Odia) through the local OmniVoice sidecar.
    async fn synthesize_base_via_sidecar(
        &self,
        request: &SynthesisRequest,
        script: &str,
    ) -> Result<AudioChunk> {
        let language = match script {
            "pa" => "pa-IN",
            "or" => "or-IN",
            other => {
                return Err(VoxForgeError::Engine(format!(
                    "Unsupported sidecar fallback script '{other}'"
                )))
            }
        };
        let Some(base_url) = self.resolve_sidecar_url() else {
            return Err(VoxForgeError::Engine(format!(
                "Edge-TTS has no working voice for script '{script}' and no neural sidecar is configured. Install and start the neural sidecar (Full PyTorch Sidecar) to synthesize Punjabi (Gurmukhi) or Odia."
            )));
        };
        let trimmed = base_url.trim_end_matches('/');
        let endpoint = if trimmed.ends_with("/synthesize") {
            trimmed.to_string()
        } else {
            format!("{trimmed}/synthesize")
        };
        let payload = serde_json::json!({
            "text": request.text,
            "language": language,
            "speed": request.speed,
            "pitch": request.pitch,
            "mastering": true,
        });
        let resp = self
            .client
            .post(&endpoint)
            .json(&payload)
            .send()
            .await
            .map_err(|err| {
                VoxForgeError::Engine(format!(
                    "Neural sidecar request failed at {endpoint} while synthesizing script '{script}': {err}. Start the neural sidecar from Runtime Setup, or choose a language supported by Edge-TTS."
                ))
            })?;
        let status = resp.status();
        if !status.is_success() {
            let detail = resp.text().await.unwrap_or_default();
            let detail = detail.trim();
            let detail = if detail.is_empty() {
                "no detail returned".to_string()
            } else {
                detail.to_string()
            };
            return Err(VoxForgeError::Engine(format!(
                "Neural sidecar rejected {language} synthesis (HTTP {}): {detail}",
                status.as_u16()
            )));
        }
        let bytes = resp.bytes().await.map_err(|err| {
            VoxForgeError::Engine(format!(
                "Failed to read neural sidecar WAV response for {language}: {err}"
            ))
        })?;
        if !bytes.starts_with(b"RIFF") {
            return Err(VoxForgeError::Engine(format!(
                "Neural sidecar returned a non-WAV response for {language}"
            )));
        }
        let (samples_f32, sr) = voxforge_audio::WavEncoder::decode_wav_to_mono_f32(&bytes)
            .map_err(|err| {
                VoxForgeError::Engine(format!(
                    "Neural sidecar returned an undecodable WAV for {language}: {err}"
                ))
            })?;
        if samples_f32.is_empty() {
            return Err(VoxForgeError::Engine(format!(
                "Neural sidecar returned empty audio for {language}"
            )));
        }
        let pcm: Vec<i16> = samples_f32
            .iter()
            .map(|&s| (s.clamp(-1.0, 1.0) * 32767.0).round() as i16)
            .collect();
        let peak = pcm.iter().map(|&s| (s as i32).abs()).max().unwrap_or(0);
        if peak < 64 {
            return Err(VoxForgeError::Engine(format!(
                "Neural sidecar returned silent audio for {language}"
            )));
        }
        Ok(AudioChunk {
            sample_rate: sr,
            channels: 1,
            pcm_data: pcm,
            is_final: true,
        })
    }

    /// Extract a 512-dimensional handcrafted acoustic feature vector from reference audio samples.
    /// Applies acoustic pre-conditioning: silence trimming, 70Hz high-pass filter
    /// (cuts mic thumps and room rumble), target RMS normalization, multi-scale acoustic analysis
    /// (F0 intonation, formants, 16-band perceptual filterbank), and L2 unit-vector normalization.
    pub fn extract_speaker_embedding(pcm_data: &[i16]) -> Vec<f32> {
        let mut embedding = vec![0.0f32; 512];
        if pcm_data.is_empty() {
            return embedding;
        }

        // 1. Acoustic pre-conditioning:
        // Strip leading/trailing dead air using SilenceTrimmer
        let trimmed = voxforge_audio::dsp::SilenceTrimmer::trim(pcm_data, 24000, -45.0, 40);
        let conditioned_raw = if trimmed.len() >= 2400 {
            trimmed
        } else {
            pcm_data.to_vec()
        };

        let mut conditioned = conditioned_raw;
        voxforge_audio::ParametricEq::high_pass(&mut conditioned, 24000, 70.0);
        voxforge_audio::AudioNormalizer::rms_normalize(&mut conditioned, 0.18);

        // 2. Comprehensive acoustic prosody and vocal tract analysis
        let prosody = voxforge_audio::ProsodyMirror::analyze(&conditioned, 24000);

        // 3. Populate structured 512-D acoustic embedding slots:
        // Slots 0..48: Pitch dynamics, vocal fold harmonics & intonation
        embedding[0] = (prosody.f0_mean_hz / 300.0).clamp(0.1, 2.0);
        embedding[1] = (prosody.f0_std_semitones / 6.0).clamp(0.0, 2.0);
        embedding[2] = prosody.voicing_ratio;
        embedding[3] = (prosody.f0_jitter_percent / 2.0).clamp(0.0, 2.0);
        embedding[4] = (prosody.rms_dbfs / -20.0).clamp(0.1, 2.0);
        embedding[5] = (prosody.syllable_rate / 4.5).clamp(0.2, 2.0);
        embedding[6] = (prosody.loudness_z_score / 3.0).clamp(-1.0, 1.0);
        embedding[7] = (prosody.pace_z_score / 3.0).clamp(-1.0, 1.0);
        embedding[8] = (prosody.spectral_tilt_db / 12.0).clamp(-1.0, 1.0);
        embedding[9] = (prosody.formant_f1_hz / 1000.0).clamp(0.1, 2.0);
        embedding[10] = (prosody.formant_f2_hz / 2500.0).clamp(0.2, 2.0);

        // Vocal tract formant dispersion (indicative of anatomical vocal tract length)
        let dispersion = (prosody.formant_f2_hz - prosody.formant_f1_hz) / 1000.0;
        embedding[11] = dispersion.clamp(0.1, 2.0);

        // Zero crossing rate & high-frequency articulation
        let len = conditioned.len();
        let mut zcr_count = 0usize;
        for i in 1..len {
            if (conditioned[i] >= 0 && conditioned[i - 1] < 0)
                || (conditioned[i] < 0 && conditioned[i - 1] >= 0)
            {
                zcr_count += 1;
            }
        }
        let zcr = zcr_count as f32 / len as f32;
        embedding[12] = (zcr * 10.0).clamp(0.0, 2.0);

        // Vocal tract F3, Harmonics-to-Noise Ratio (HNR), and micro-shimmer
        embedding[13] = (prosody.formant_f3_hz / 3200.0).clamp(0.2, 2.0);
        embedding[14] = (prosody.hnr_db / 25.0).clamp(0.0, 2.0);
        embedding[15] = (prosody.shimmer_percent / 4.0).clamp(0.0, 2.0);

        // Phase-invariant harmonic decay mapping fundamental frequency
        for (idx, slot) in embedding[16..48].iter_mut().enumerate() {
            let harmonic_idx = (idx + 1) as f32;
            let harmonic_freq = prosody.f0_mean_hz * harmonic_idx;
            let decay = 1.0 / (1.0 + (harmonic_freq / 2200.0).powi(2));
            *slot = decay.clamp(0.0, 1.0);
        }

        // Slots 48..128: 3-Formant Vocal tract resonance filterbank profile
        for (idx, slot) in embedding[48..128].iter_mut().enumerate() {
            let band_center = 200.0 + idx as f32 * 45.0; // 200Hz to 3800Hz
            let d1 = (band_center - prosody.formant_f1_hz).abs() / 150.0;
            let d2 = (band_center - prosody.formant_f2_hz).abs() / 250.0;
            let d3 = (band_center - prosody.formant_f3_hz).abs() / 300.0;
            let response = 1.0 / (1.0 + d1 * d1) * 0.45
                + 1.0 / (1.0 + d2 * d2) * 0.35
                + 1.0 / (1.0 + d3 * d3) * 0.20;
            *slot = response.clamp(0.0, 1.0);
        }

        // Slots 128..320: 16-band perceptual spectral filterbank (Long-Term Average Spectrum)
        let num_bands = 16;
        let mut band_powers = [0.0f32; 16];
        let total_energy: f64 = conditioned
            .iter()
            .map(|&s| (s as f64).powi(2))
            .sum::<f64>()
            .max(1.0);

        for (b, power_slot) in band_powers.iter_mut().enumerate() {
            let stride = (b + 1) * 2;
            if stride < len {
                let mut diff_sum = 0.0f64;
                for j in stride..len {
                    let diff = (conditioned[j] as f64) - (conditioned[j - stride] as f64);
                    diff_sum += diff * diff;
                }
                *power_slot = ((diff_sum / total_energy) * 10.0).clamp(0.0, 2.0) as f32;
            }
        }

        for (b, &base_val) in band_powers.iter().enumerate().take(num_bands) {
            for sub in 0..12 {
                let slot = 128 + b * 12 + sub;
                if slot < 320 {
                    let mod_weight = ((sub as f32 * 0.523).cos() * 0.5 + 0.5) * base_val;
                    embedding[slot] = mod_weight.clamp(0.0, 2.0);
                }
            }
        }

        // Slots 320..416 (96 slots): Shift-invariant Normalized Autocorrelation sequence R(tau).
        // Capped to the first 480 samples (20ms at 24kHz) to bound compute to O(96 × 480) = 46k ops
        // instead of O(96 × len) which could reach O(96 × 24000) = 2.3M ops per cloning request.
        let max_lag = 96.min(len.saturating_sub(1));
        let autocorr_window = len.min(480);
        let window_energy = conditioned[..autocorr_window]
            .iter()
            .map(|&s| (s as f64).powi(2))
            .sum::<f64>()
            .max(1.0);
        for lag in 1..=max_lag {
            let mut r = 0.0f64;
            let upper = autocorr_window.saturating_sub(lag);
            for i in 0..upper {
                r += conditioned[i] as f64 * conditioned[i + lag] as f64;
            }
            let norm_r = (r / window_energy).clamp(-1.0, 1.0) as f32;
            embedding[319 + lag] = norm_r;
        }

        // Slots 416..512 (96 slots): Cepstral Coefficients (DCT of 16-band log energies)
        let mut cepstra = [0.0f32; 16];
        for (m, cep_slot) in cepstra.iter_mut().enumerate() {
            let mut sum = 0.0f32;
            for (b, &power) in band_powers.iter().enumerate().take(num_bands) {
                let log_e = (1.0 + power).ln();
                let angle = std::f32::consts::PI * (m as f32) * (b as f32 + 0.5) / 16.0;
                sum += log_e * angle.cos();
            }
            *cep_slot = sum;
        }

        for (i, slot) in embedding[416..512].iter_mut().enumerate() {
            let cep_idx = i % 16;
            let octave = (i / 16) as f32;
            let val = cepstra[cep_idx] * (1.0 / (1.0 + octave * 0.3));
            *slot = val.clamp(-2.0, 2.0);
        }

        // 4. L2 Unit-Vector Normalization (ensures dot product equals cosine similarity)
        let l2_norm: f32 = embedding.iter().map(|&x| x * x).sum::<f32>().sqrt();
        if l2_norm > 1e-6 {
            for slot in &mut embedding {
                *slot /= l2_norm;
            }
        }

        embedding
    }

    /// Computes cosine similarity between two 512-dimensional handcrafted acoustic feature vectors.
    ///
    /// Embeddings produced by `extract_speaker_embedding` are L2 unit-normalized, so the
    /// cosine similarity *is* the dot product. We compute it directly in one pass.
    /// The fallback full-cosine path handles any externally supplied non-normalized vectors.
    pub fn compute_cosine_similarity(v1: &[f32], v2: &[f32]) -> f32 {
        if v1.len() != v2.len() || v1.is_empty() {
            return 0.0;
        }
        let dot: f32 = v1.iter().zip(v2.iter()).map(|(a, b)| a * b).sum();
        // Fast path: if both vectors are approximately unit-length, the dot product is the
        // cosine similarity — skip the two sqrt() calls entirely.
        let norm1_sq: f32 = v1.iter().map(|a| a * a).sum();
        let norm2_sq: f32 = v2.iter().map(|b| b * b).sum();
        let are_unit = (norm1_sq - 1.0).abs() < 0.01 && (norm2_sq - 1.0).abs() < 0.01;
        if are_unit {
            dot.clamp(-1.0, 1.0)
        } else if norm1_sq > 1e-12 && norm2_sq > 1e-12 {
            (dot / (norm1_sq.sqrt() * norm2_sq.sqrt())).clamp(-1.0, 1.0)
        } else {
            0.0
        }
    }
}

/// Measures the low, mid, and high frequency balance of speech to match vocal timbre.
/// Uses an exact orthogonal 3-band filterbank (low < 350Hz, mid 350Hz-3200Hz, high > 3200Hz).
fn compute_spectral_timbre_deltas(ref_pcm: &[i16], synth_pcm: &[i16]) -> (f32, f32, f32) {
    if ref_pcm.len() < 100 || synth_pcm.len() < 100 {
        return (0.0, 0.0, 0.0);
    }

    let band_energies = |samples: &[i16]| -> (f64, f64, f64) {
        let mut low_e = 0.0f64;
        let mut mid_e = 0.0f64;
        let mut high_e = 0.0f64;

        // Cutoff coefficients at 24kHz: 350Hz low-pass, 3200Hz high-pass
        let alpha_low = 0.9124f64; // exp(-2*pi*350/24000)
        let alpha_high = 0.4326f64; // exp(-2*pi*3200/24000)

        let mut y_low = 0.0f64;
        let mut y_high_lp = 0.0f64;

        let n = samples.len().min(48000);
        for &sample in &samples[..n] {
            let s = sample as f64;

            y_low = alpha_low * y_low + (1.0 - alpha_low) * s;
            y_high_lp = alpha_high * y_high_lp + (1.0 - alpha_high) * s;
            let y_high = s - y_high_lp;
            let y_mid = s - y_low - y_high;

            low_e += y_low * y_low;
            mid_e += y_mid * y_mid;
            high_e += y_high * y_high;
        }

        let total = (low_e + mid_e + high_e).max(1e-6);
        (low_e / total, mid_e / total, high_e / total)
    };

    let (ref_low, ref_mid, ref_high) = band_energies(ref_pcm);
    let (syn_low, syn_mid, syn_high) = band_energies(synth_pcm);

    let delta_low = (10.0 * (ref_low / syn_low.max(1e-4)).log10()).clamp(-6.0, 6.0) as f32;
    let delta_mid = (10.0 * (ref_mid / syn_mid.max(1e-4)).log10()).clamp(-4.0, 4.0) as f32;
    let delta_high = (10.0 * (ref_high / syn_high.max(1e-4)).log10()).clamp(-6.0, 6.0) as f32;

    (delta_low, delta_mid, delta_high)
}

/// Hand-tuned guess for an Edge-TTS voice's median pitch (Hz).
///
/// Only a fallback: the guesses are not reliable enough to drive a clone. This
/// voice table says `en-US-GuyNeural` sits at 118 Hz, but it measures ~147 Hz,
/// and `en-US-JennyNeural` (not in the table, so 215 Hz by the female default)
/// measures ~176 Hz. Prefer [`measured_base_voice_f0`], which renders one short
/// phrase and measures the result.
pub fn nominal_base_voice_f0(voice_id: &str) -> f32 {
    let lower = voice_id.to_lowercase();
    if lower.contains("guy") {
        return 118.0;
    } else if lower.contains("aria") {
        return 208.0;
    } else if lower.contains("ryan") {
        return 120.0;
    } else if lower.contains("sonia") {
        return 210.0;
    } else if lower.contains("midhun") {
        return 125.0;
    } else if lower.contains("sobhana") {
        return 220.0;
    } else if lower.contains("madhur") {
        return 120.0;
    } else if lower.contains("swara") {
        return 215.0;
    }

    for &(_bcp47, male, female) in EDGE_TTS_LANG_TABLE {
        if male.eq_ignore_ascii_case(voice_id) {
            return 120.0;
        }
        if female.eq_ignore_ascii_case(voice_id) {
            return 215.0;
        }
    }

    if lower.contains("female") {
        210.0
    } else if lower.contains("male") {
        120.0
    } else {
        210.0
    }
}

/// Measured base-voice pitch, cached per voice for the process lifetime.
static BASE_VOICE_F0_CACHE: OnceLock<tokio::sync::Mutex<HashMap<String, f32>>> = OnceLock::new();

/// Median F0 of `voice_id`, measured by rendering one short phrase.
///
/// Cloning converts "reference pitch minus base-voice pitch" into an absolute
/// Hertz offset for Edge-TTS, so the base voice's real pitch is the single most
/// important number in the pitch match. When it is guessed wrong, every clone
/// shifts by that error: `en-US-GuyNeural` came out 30 Hz too high and
/// `en-US-JennyNeural` 40 Hz too low, which is why different speakers collapsed
/// onto almost the same voice. One cached measurement per base voice fixes it.
pub async fn measured_base_voice_f0(voice_id: &str) -> f32 {
    let cache = BASE_VOICE_F0_CACHE.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()));
    if let Some(cached) = cache.lock().await.get(voice_id).copied() {
        return cached;
    }

    let measured = measure_base_voice_f0(voice_id).await;
    match measured {
        Some(f0) => {
            cache.lock().await.insert(voice_id.to_string(), f0);
            f0
        }
        None => {
            // Do not cache the fallback: a transient Edge-TTS failure would
            // otherwise pin the guessed pitch for the whole process.
            let guess = nominal_base_voice_f0(voice_id);
            tracing::warn!(
                voice = %voice_id,
                fallback_hz = guess,
                "Could not measure base-voice pitch; falling back to the nominal guess"
            );
            guess
        }
    }
}

/// Render a short neutral phrase with `voice_id` at zero pitch and measure its F0.
async fn measure_base_voice_f0(voice_id: &str) -> Option<f32> {
    const CALIBRATION_TEXT: &str = "The forge is warm and the anvil is ready for the next voice.";
    let edge = crate::edge_tts::EdgeTtsEngine::new();
    let request = SynthesisRequest {
        text: CALIBRATION_TEXT.to_string(),
        voice_id: voice_id.to_string(),
        speed: 1.0,
        pitch: 0.0,
        format: voxforge_core::models::AudioContainerFormat::Wav,
    };
    let chunk = edge.synthesize(&request).await.ok()?;
    if chunk.pcm_data.len() < 4800 {
        return None;
    }
    let features = voxforge_audio::ProsodyMirror::analyze(&chunk.pcm_data, chunk.sample_rate);
    let f0 = features.f0_mean_hz;
    (f0.is_finite() && (60.0..=500.0).contains(&f0)).then_some(f0)
}

#[async_trait]
impl TtsEngine for Qwen3TtsEngine {
    fn id(&self) -> &'static str {
        "qwen3-tts"
    }

    fn name(&self) -> &'static str {
        "VoxForge Studio Engine"
    }

    fn is_local(&self) -> bool {
        true
    }

    fn capabilities(&self) -> EngineCapabilities {
        EngineCapabilities {
            cost_per_1k_chars: 0.0,
            avg_latency_ms: 120,
            quality_score: 0.95,
            languages: EDGE_TTS_LANG_TABLE
                .iter()
                .map(|(bcp47, _, _)| bcp47.to_string())
                .collect(),
            is_local: true,
            supports_cloning: true,
            supports_streaming: true,
        }
    }

    async fn voices(&self) -> Result<Vec<Voice>> {
        let mut list = vec![
            Voice {
                id: "qwen3-female-conversational".to_string(),
                name: "VoxForge Conversational Female".to_string(),
                engine_id: self.id().to_string(),
                language: "en-US".to_string(),
                gender: Gender::Female,
                sample_rate_hz: self.sample_rate,
                tags: vec!["neural".to_string(), "conversational".to_string()],
                description: Some(
                    "Expressive neural voice suited for conversational dialogue".to_string(),
                ),
            },
            Voice {
                id: "qwen3-male-narrator".to_string(),
                name: "VoxForge Studio Narrator".to_string(),
                engine_id: self.id().to_string(),
                language: "en-US".to_string(),
                gender: Gender::Male,
                sample_rate_hz: self.sample_rate,
                tags: vec![
                    "neural".to_string(),
                    "narration".to_string(),
                    "audiobook".to_string(),
                ],
                description: Some(
                    "Deep, authoritative narration voice for long-form content".to_string(),
                ),
            },
        ];

        // Append cloned profiles so resolve_voice finds them
        let profiles = self.cloned_profiles.read().await;
        for p in profiles.values() {
            let is_tone_match = p.metadata.get("cloning_mode").map(String::as_str)
                == Some("tone-match")
                || p.metadata.get("zero_shot").map(String::as_str) == Some("false");
            list.push(Voice {
                id: p.id.clone(),
                name: format!("{} (Cloned)", p.name),
                engine_id: self.id().to_string(),
                language: p.language.clone(),
                gender: p.gender.clone().unwrap_or(Gender::Neutral),
                sample_rate_hz: self.sample_rate,
                tags: if is_tone_match {
                    vec![
                        "cloned".to_string(),
                        "tone-match".to_string(),
                        "non-neural".to_string(),
                    ]
                } else {
                    vec!["cloned".to_string(), "reference-conditioned".to_string()]
                },
                description: p.description.clone().or_else(|| {
                    Some(if is_tone_match {
                        "Non-neural Tone Match voice profile (Edge-TTS + DSP)".to_string()
                    } else {
                        "Reference-conditioned cloned voice profile".to_string()
                    })
                }),
            });
        }

        Ok(list)
    }

    async fn synthesize(&self, request: &SynthesisRequest) -> Result<AudioChunk> {
        // If this is a cloned voice request, dispatch to synthesize_cloned
        let profile_opt = {
            let profiles = self.cloned_profiles.read().await;
            if let Some(p) = profiles.get(&request.voice_id) {
                Some(p.clone())
            } else {
                let clean_name = request
                    .voice_id
                    .trim_end_matches(" (Cloned)")
                    .trim()
                    .to_lowercase();
                profiles
                    .values()
                    .find(|p| {
                        p.name.trim().to_lowercase() == clean_name
                            || p.id.to_lowercase() == clean_name
                            || request.voice_id.contains(&p.id)
                    })
                    .cloned()
            }
        };

        if let Some(profile) = profile_opt {
            let cloned_req = ClonedSynthesisRequest {
                text: request.text.clone(),
                profile,
                speed: request.speed,
                pitch: request.pitch,
                format: request.format,
                language: None,
                instruct: None,
                num_step: None,
                seed: None,
                precision: None,
                preprocess_prompt: None,
                split_sentences: None,
                sentence_pause_ms: None,
                isolate_vocals: None,
                mastering: None,
                mastering_profile: None,
                allow_tone_match: false,
            };
            return self.synthesize_cloned(&cloned_req).await;
        }

        // Punjabi (Gurmukhi) and Odia have no working Microsoft Edge voice at
        // all (Edge returns empty/silent audio for every locale and multilingual
        // voice). Route those scripts directly to the local OmniVoice sidecar
        // instead of burning retries against Edge.
        let request_script = detect_script_lang(&request.text);
        if crate::edge_tts::edge_script_needs_sidecar(request_script) {
            return self
                .synthesize_base_via_sidecar(request, request_script)
                .await;
        }

        let fallback_gender = if request.voice_id.contains("female") {
            Some(Gender::Female)
        } else {
            Some(Gender::Male)
        };
        let fallback_voice =
            resolve_cross_lingual_base_voice(fallback_gender.as_ref(), &request.text, "en-US");
        let edge = crate::edge_tts::EdgeTtsEngine::new();
        let synth_req = SynthesisRequest {
            text: request.text.clone(),
            voice_id: fallback_voice.to_string(),
            speed: request.speed,
            pitch: request.pitch,
            format: request.format,
        };
        let mut chunk = edge.synthesize(&synth_req).await?;

        // Apply full biometric realism chain: micro-tremor, warmth, soft envelope, breath
        voxforge_audio::HumanMicroTremor::process(
            &mut chunk.pcm_data,
            chunk.sample_rate,
            0.35,
            0.28,
        );
        voxforge_audio::HarmonicWarmth::process(&mut chunk.pcm_data, 0.25, 0.28);
        voxforge_audio::DeEsser::process(
            &mut chunk.pcm_data,
            chunk.sample_rate,
            6500.0,
            -22.0,
            4.5,
        );
        voxforge_audio::BrickwallLimiter::process_sr(&mut chunk.pcm_data, -0.5, chunk.sample_rate);
        voxforge_audio::SoftEnvelope::process(&mut chunk.pcm_data, chunk.sample_rate, 6.0, 24.0);

        if chunk.pcm_data.len() > (chunk.sample_rate as usize) {
            let mut breath =
                voxforge_audio::NaturalBreath::generate(chunk.sample_rate, 120.0, -36.0, 1750.0);
            voxforge_audio::SoftEnvelope::process(&mut breath, chunk.sample_rate, 8.0, 8.0);
            let pause_samples = (chunk.sample_rate as f32 * 0.025).round() as usize;
            breath.resize(breath.len() + pause_samples, 0);
            breath.extend(chunk.pcm_data);
            chunk.pcm_data = breath;
        }

        Ok(chunk)
    }

    async fn synthesize_stream(
        &self,
        request: &SynthesisRequest,
    ) -> Result<mpsc::Receiver<Result<AudioChunk>>> {
        let (tx, rx) = mpsc::channel(4);
        let chunk = self.synthesize(request).await?;

        tokio::spawn(async move {
            let chunk_size = 2400;
            let mut offset = 0;
            let total = chunk.pcm_data.len();

            while offset < total {
                let end = (offset + chunk_size).min(total);
                let is_final = end >= total;
                let slice = chunk.pcm_data[offset..end].to_vec();

                let sub_chunk = AudioChunk {
                    sample_rate: chunk.sample_rate,
                    channels: chunk.channels,
                    pcm_data: slice,
                    is_final,
                };

                if tx.send(Ok(sub_chunk)).await.is_err() {
                    break;
                }
                offset = end;
            }
        });

        Ok(rx)
    }

    async fn health_check(&self) -> Result<bool> {
        Ok(true)
    }

    fn supports_cloning(&self) -> bool {
        true
    }

    async fn clone_voice(&self, request: &CloneVoiceRequest) -> Result<VoiceProfile> {
        if request.reference_audio_base64.is_none() && request.reference_audio_path.is_none() {
            return Err(VoxForgeError::Config(
                "Voice cloning requires either reference_audio_base64 or reference_audio_path"
                    .to_string(),
            ));
        }

        let (pcm, ref_features) = if let Some(ref b64) = request.reference_audio_base64 {
            let bytes = decode_audio_payload(b64);
            let (raw_samples, sr) = decode_reference_audio_bytes(&bytes).map_err(|e| {
                VoxForgeError::Config(format!(
                    "Reference audio could not be decoded: {e} (send WAV, MP3, OGG, FLAC, or M4A)"
                ))
            })?;
            // Anti-aliased polyphase resampler — replaces naive 2:1 decimation that caused
            // sibilance aliasing artifacts in cloned voices
            let samples = resample_to_24k(&raw_samples, sr);
            // For long recordings (>30s), extract the best 10s window via sliding-window
            // quality scoring.
            let samples = if samples.len() > 24000 * 30 {
                let best = voxforge_audio::dsp::SilenceTrimmer::best_reference_window(
                    &samples, 24000, 10.0, 2.0,
                );
                if best.len() >= 2400 {
                    best
                } else {
                    samples
                }
            } else {
                samples
            };
            // VAD-based silence trimming: strip dead air at edges
            let samples = {
                let trimmed = voxforge_audio::dsp::SilenceTrimmer::trim(&samples, 24000, -45.0, 40);
                if trimmed.len() >= 2400 {
                    trimmed
                } else {
                    samples
                }
            };
            // Snap window edges to natural pause boundaries
            let samples = {
                let snapped = voxforge_audio::dsp::SilenceTrimmer::trim_passage_to_pauses(
                    &samples, 24000, 1500, 50, -55.0,
                );
                if snapped.len() >= 2400 {
                    snapped
                } else {
                    samples
                }
            };
            let feat = voxforge_audio::ProsodyMirror::analyze(&samples, 24000);
            (samples, Some(feat))
        } else if let Some(ref path) = request.reference_audio_path {
            let trimmed_path = path.trim();
            let p = std::path::Path::new(trimmed_path);
            if p.components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return Err(VoxForgeError::Config(
                    "Path traversal prohibited in reference_audio_path".to_string(),
                ));
            }
            let bytes = std::fs::read(p).map_err(|e| {
                VoxForgeError::Config(format!("Failed reading reference audio file: {e}"))
            })?;
            let (raw_samples, sr) = decode_reference_audio_bytes(&bytes).map_err(|e| {
                VoxForgeError::Config(format!(
                    "Reference audio file could not be decoded: {e} (use WAV, MP3, OGG, FLAC, or M4A)"
                ))
            })?;
            let samples = resample_to_24k(&raw_samples, sr);
            // For long recordings (>30s), extract the best 10s window via sliding-window
            // quality scoring.
            let samples = if samples.len() > 24000 * 30 {
                let best = voxforge_audio::dsp::SilenceTrimmer::best_reference_window(
                    &samples, 24000, 10.0, 2.0,
                );
                if best.len() >= 2400 {
                    best
                } else {
                    samples
                }
            } else {
                samples
            };
            let samples = {
                let trimmed = voxforge_audio::dsp::SilenceTrimmer::trim(&samples, 24000, -45.0, 40);
                if trimmed.len() >= 2400 {
                    trimmed
                } else {
                    samples
                }
            };
            // Snap window edges to natural pause boundaries
            let samples = {
                let snapped = voxforge_audio::dsp::SilenceTrimmer::trim_passage_to_pauses(
                    &samples, 24000, 1500, 50, -55.0,
                );
                if snapped.len() >= 2400 {
                    snapped
                } else {
                    samples
                }
            };
            let feat = voxforge_audio::ProsodyMirror::analyze(&samples, 24000);
            (samples, Some(feat))
        } else {
            (Vec::new(), None)
        };

        // A reference that decodes to (near-)nothing, or to digital silence, produces
        // an all-zero acoustic feature vector. That profile is stored and returned as a
        // success, but it cannot actually clone anything. Reject it as the
        // client-input problem it is (mirrors `refine_voice_embedding`).
        if pcm.len() < 2400 {
            return Err(VoxForgeError::Config(format!(
                "Reference audio is too short: decoded {} samples ({:.0} ms); minimum 100 ms (2400 samples at 24 kHz) is required",
                pcm.len(),
                pcm.len() as f32 / 24.0
            )));
        }
        if pcm.iter().all(|&s| s == 0) {
            return Err(VoxForgeError::Config(
                "Reference audio is digital silence; an acoustic feature vector cannot be extracted from an empty signal".to_string(),
            ));
        }

        // Primary embedding from the first reference sample
        // Score primary reference quality and store in metadata
        let primary_quality =
            voxforge_audio::dsp::SilenceTrimmer::score_reference_quality(&pcm, 24000);
        // Reject steady tones / constant noise for clips long enough that we
        // expect real speech. Short synthetic fixtures are exempt (the engine
        // unit tests use 0.1–0.2s periodic waveforms).
        let duration_s = pcm.len() as f32 / 24000.0;
        if duration_s >= 1.0 {
            let modulation_cv =
                voxforge_audio::dsp::SilenceTrimmer::energy_modulation_cv(&pcm, 24000);
            if modulation_cv < 0.12 {
                return Err(VoxForgeError::Config(format!(
                    "Reference audio looks like a steady tone or continuous noise (energy modulation {:.3}, expected natural speech); record 5–15s of natural speaking voice",
                    modulation_cv
                )));
            }
            if primary_quality < 0.22 {
                return Err(VoxForgeError::Config(format!(
                    "Reference audio quality is too low for reliable cloning (score {:.2}); use a cleaner, less noisy 5–15s speech recording",
                    primary_quality
                )));
            }
        }
        let cloning_mode = self.resolve_cloning_mode(request.allow_tone_match).await?;
        let primary_embedding = Self::extract_speaker_embedding(&pcm);

        // Multi-sample aggregation: compute per-sample embeddings and average them.
        // Clips the additional sample list to 7 max to prevent excessive processing.
        // Uses polyphase resampler (not naive 2:1 decimation) for each extra sample.
        let mut all_embeddings: Vec<Vec<f32>> = vec![primary_embedding.clone()];
        let extra_limit = request.additional_reference_audio_base64.len().min(7);
        for extra_b64 in &request.additional_reference_audio_base64[..extra_limit] {
            let extra_bytes = decode_audio_payload(extra_b64);
            let (extra_samples_raw, extra_sr) = match decode_reference_audio_bytes(&extra_bytes) {
                Ok(decoded) => decoded,
                Err(e) => {
                    tracing::warn!(error = %e, "Skipping undecodable additional reference sample");
                    continue;
                }
            };
            // Anti-aliased polyphase resampler for all extra samples
            let extra_samples = resample_to_24k(&extra_samples_raw, extra_sr);
            // VAD trimming on extra samples too
            let extra_samples = {
                let t = voxforge_audio::dsp::SilenceTrimmer::trim(&extra_samples, 24000, -45.0, 40);
                if t.len() >= 2400 {
                    t
                } else {
                    extra_samples
                }
            };
            if extra_samples.len() >= 2400 {
                // Only include extra samples that pass the quality gate
                let quality = voxforge_audio::dsp::SilenceTrimmer::score_reference_quality(
                    &extra_samples,
                    24000,
                );
                if quality >= 0.2 {
                    all_embeddings.push(Self::extract_speaker_embedding(&extra_samples));
                }
            }
        }

        // Outlier rejection: drop embeddings whose cosine distance from the preliminary centroid
        // exceeds 2.0 std deviations. Protects against noisy/background reference samples.
        let embedding = if all_embeddings.len() <= 2 {
            // With 1-2 samples, compute centroid directly — not enough for outlier statistics.
            compute_l2_centroid(&all_embeddings)
        } else {
            // 1. Preliminary centroid
            let prelim = compute_l2_centroid(&all_embeddings);
            // 2. Compute cosine similarities to centroid
            let sims: Vec<f32> = all_embeddings
                .iter()
                .map(|e| Self::compute_cosine_similarity(e, &prelim))
                .collect();
            // 3. Mean and std dev of similarities
            let mean_sim = sims.iter().sum::<f32>() / sims.len() as f32;
            let std_sim = {
                let var =
                    sims.iter().map(|&s| (s - mean_sim).powi(2)).sum::<f32>() / sims.len() as f32;
                var.sqrt().max(1e-6)
            };
            // 4. Keep embeddings within mean ± 2.0σ
            let threshold = mean_sim - 2.0 * std_sim;
            let kept: Vec<Vec<f32>> = all_embeddings
                .iter()
                .zip(sims.iter())
                .filter_map(|(e, &s)| {
                    if s >= threshold {
                        Some(e.clone())
                    } else {
                        None
                    }
                })
                .collect();
            // Fall back to all embeddings if outlier rejection removed everything
            if kept.is_empty() {
                compute_l2_centroid(&all_embeddings)
            } else {
                compute_l2_centroid(&kept)
            }
        };

        // Intra-sample cosine similarity: measures how consistent the reference samples are.
        // A score near 1.0 means all samples sound like the same person (high-quality clone).
        let similarity_score = if all_embeddings.len() > 1 {
            let mut total_sim = 0.0f32;
            let mut pair_count = 0u32;
            for i in 0..all_embeddings.len() {
                for j in (i + 1)..all_embeddings.len() {
                    total_sim +=
                        Self::compute_cosine_similarity(&all_embeddings[i], &all_embeddings[j]);
                    pair_count += 1;
                }
            }
            if pair_count > 0 {
                Some((total_sim / pair_count as f32).clamp(0.0, 1.0))
            } else {
                None
            }
        } else {
            // Single sample: self-similarity is trivially 1.0; omit to avoid misleading the user.
            None
        };

        let sample_count = all_embeddings.len() as u32;

        self.clone_count.fetch_add(1, Ordering::SeqCst);
        let profile_id = format!("qwen3-cloned-{}", Uuid::new_v4());

        let mut metadata = HashMap::new();
        metadata.extend(request.metadata.clone());
        metadata.insert("engine".to_string(), "qwen3-tts".to_string());
        metadata.insert(
            "zero_shot".to_string(),
            if cloning_mode.mode == "neural-sidecar" {
                "true"
            } else {
                "false"
            }
            .to_string(),
        );
        metadata.insert("cloning_mode".to_string(), cloning_mode.mode.to_string());
        if let Some(ref backend) = cloning_mode.backend {
            metadata.insert("cloning_backend".to_string(), backend.clone());
        } else if cloning_mode.mode == "tone-match" {
            metadata.insert("cloning_backend".to_string(), "local-dsp".to_string());
        }
        if let Some(ref device) = cloning_mode.device {
            metadata.insert("cloning_device".to_string(), device.clone());
        }
        if let Some(ref warning) = cloning_mode.warning {
            metadata.insert("cloning_warning".to_string(), warning.clone());
        }
        if let Some(ref f) = ref_features {
            metadata.insert("f0_mean_hz".to_string(), format!("{:.1}", f.f0_mean_hz));
            metadata.insert(
                "f0_std_semitones".to_string(),
                format!("{:.2}", f.f0_std_semitones),
            );
            metadata.insert(
                "formant_f1_hz".to_string(),
                format!("{:.1}", f.formant_f1_hz),
            );
            metadata.insert(
                "formant_f2_hz".to_string(),
                format!("{:.1}", f.formant_f2_hz),
            );
            metadata.insert(
                "formant_f3_hz".to_string(),
                format!("{:.1}", f.formant_f3_hz),
            );
            metadata.insert("hnr_db".to_string(), format!("{:.2}", f.hnr_db));
            metadata.insert(
                "shimmer_percent".to_string(),
                format!("{:.2}", f.shimmer_percent),
            );
            metadata.insert(
                "syllable_rate".to_string(),
                format!("{:.2}", f.syllable_rate),
            );
            metadata.insert(
                "voicing_ratio".to_string(),
                format!("{:.3}", f.voicing_ratio),
            );
            metadata.insert(
                "f0_jitter_percent".to_string(),
                format!("{:.3}", f.f0_jitter_percent),
            );
            metadata.insert(
                "spectral_tilt_db".to_string(),
                format!("{:.2}", f.spectral_tilt_db),
            );
            metadata.insert(
                "energy_dynamic_range_db".to_string(),
                format!("{:.2}", f.energy_dynamic_range_db),
            );
            if !f.f0_contour_8.is_empty() {
                let contour_str = f
                    .f0_contour_8
                    .iter()
                    .map(|v| format!("{v:.2}"))
                    .collect::<Vec<_>>()
                    .join(",");
                metadata.insert("f0_contour_8".to_string(), contour_str);
            }
        }
        // Record aggregation quality in metadata for observability
        metadata.insert("sample_count".to_string(), format!("{}", sample_count));
        if let Some(sim) = similarity_score {
            metadata.insert("intra_sample_similarity".to_string(), format!("{:.4}", sim));
        }
        // Reference audio quality score (0.0 = unusable, 1.0 = broadcast quality)
        metadata.insert(
            "reference_quality_score".to_string(),
            format!("{:.3}", primary_quality),
        );

        let mut clone_capabilities = if cloning_mode.mode == "neural-sidecar" {
            vec![
                "reference-conditioned".to_string(),
                "cross-lingual".to_string(),
                "prosody-transfer".to_string(),
            ]
        } else {
            vec![
                "tone-match".to_string(),
                "cross-lingual".to_string(),
                "prosody-transfer".to_string(),
            ]
        };
        if sample_count > 1 {
            clone_capabilities.push("multi-sample-aggregated".to_string());
        }

        let profile = VoiceProfile {
            id: profile_id.clone(),
            name: request.name.clone(),
            engine_id: self.id().to_string(),
            description: request.description.clone(),
            language: request.language.clone(),
            gender: request.gender.clone(),
            reference_audio_path: request.reference_audio_path.clone(),
            reference_audio_base64: request.reference_audio_base64.clone(),
            reference_transcript: request.reference_transcript.clone(),
            embedding: Some(embedding),
            clone_capabilities: Some(clone_capabilities),
            similarity_score,
            sample_count,
            version: 1,
            metadata,
            created_at: Utc::now(),
            refined_at: None,
        };

        self.cloned_profiles
            .write()
            .await
            .insert(profile_id.clone(), profile.clone());

        // Persist to data/voice_profiles so it survives restarts. The write is
        // reported, not swallowed: a profile that exists only in memory would
        // disappear on the next restart with no trace of why.
        let profiles_dir = std::env::var("VOXFORGE_PROFILES_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::path::PathBuf::from("data/voice_profiles"));
        if let Err(e) = crate::profile_store::persist_profile_json(&profiles_dir, &profile) {
            tracing::warn!(
                profile_id = %profile_id,
                dir = %profiles_dir.display(),
                error = %e,
                "Cloned voice profile is live in memory but was not persisted to disk"
            );
        }

        Ok(profile)
    }

    async fn refine_voice_embedding(
        &self,
        profile: &VoiceProfile,
        new_reference_audio_base64: &str,
        new_reference_transcript: Option<&str>,
    ) -> Result<VoiceProfile> {
        if new_reference_audio_base64.is_empty() {
            return Err(VoxForgeError::Config(
                "refine_voice_embedding requires non-empty new_reference_audio_base64".to_string(),
            ));
        }

        let existing_embedding = profile.embedding.as_deref().ok_or_else(|| {
            VoxForgeError::Config("Profile has no existing embedding to refine".to_string())
        })?;

        // Decode and extract embedding from the new sample
        let bytes = decode_audio_payload(new_reference_audio_base64);
        let (raw_samples, sr) = decode_reference_audio_bytes(&bytes).map_err(|e| {
            VoxForgeError::Config(format!(
                "New reference audio could not be decoded: {e} (send WAV, MP3, OGG, FLAC, or M4A)"
            ))
        })?;
        let new_samples = resample_to_24k(&raw_samples, sr);

        if new_samples.len() < 2400 {
            return Err(VoxForgeError::Config(
                "New reference audio is too short; minimum 100ms (2400 samples at 24kHz) required"
                    .to_string(),
            ));
        }

        // Keep the fail-closed contract: refining a neural/sidecar profile needs
        // a ready cloning sidecar, while explicitly created Tone Match profiles
        // remain refinable without one.
        if profile.metadata.get("cloning_mode").map(String::as_str) != Some("tone-match") {
            self.resolve_cloning_mode(false).await?;
        }

        // Neural cloning conditions on the stored reference clip, not the Rust
        // embedding. Fold the new sample into the stored reference audio so
        // refinement genuinely changes future neural synthesis takes. The
        // merged reference needs a transcript that describes ALL merged audio:
        // combine the old and new transcripts when both are known and neither
        // side was trimmed; otherwise clear it and let the sidecar
        // auto-transcribe the merged reference (which splits long pauses).
        let old_transcript_clean = profile
            .reference_transcript
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty());
        let new_transcript_clean = new_reference_transcript
            .map(str::trim)
            .filter(|t| !t.is_empty());
        let mut merged_transcript: Option<String> = None;
        let merged_reference_wav = (|| -> Option<Vec<u8>> {
            let existing_bytes = if let Some(ref b64) = profile.reference_audio_base64 {
                decode_audio_payload(b64)
            } else {
                let path = profile.reference_audio_path.as_ref()?;
                std::fs::read(path).ok()?
            };
            let (old_pcm16, old_sr) = decode_reference_audio_bytes(&existing_bytes).ok()?;
            let mut merged = resample_to_24k(&old_pcm16, old_sr);
            let old_len = merged.len();
            // 250 ms natural gap between the previous reference and the new sample.
            merged.extend(std::iter::repeat_n(0i16, 6_000));
            merged.extend_from_slice(&new_samples);
            // Keep the payload bounded (~20s); retain the newest material when trimming.
            let max_len = 24_000 * 20;
            let mut dropped = 0usize;
            if merged.len() > max_len {
                dropped = merged.len() - max_len;
                merged.drain(0..dropped);
            }
            let old_fully_removed = old_len > 0 && dropped >= old_len;
            let old_partially_trimmed = dropped > 0 && !old_fully_removed;
            merged_transcript = match (old_transcript_clean, new_transcript_clean) {
                (Some(_), Some(new)) if old_fully_removed => Some(new.to_string()),
                (Some(old), Some(new)) if !old_partially_trimmed => {
                    Some(format!("{} {}", old, new))
                }
                (None, Some(new)) if old_len == 0 || old_fully_removed => Some(new.to_string()),
                _ => None,
            };
            voxforge_audio::WavEncoder::encode_pcm16_to_wav(&merged, 24_000, 1).ok()
        })();

        let new_embedding = Self::extract_speaker_embedding(&new_samples);

        // Weighted averaging: weight = sample_count / (sample_count + 1).
        // This gives more weight to the existing (potentially aggregated) embedding,
        // letting each new sample contribute a diminishing but meaningful update.
        let existing_count = profile.sample_count.max(1) as f32;
        let weight_old = existing_count / (existing_count + 1.0);
        let weight_new = 1.0 / (existing_count + 1.0);

        let mut refined = vec![0.0f32; 512];
        for (slot, (&old, &new)) in refined
            .iter_mut()
            .zip(existing_embedding.iter().zip(new_embedding.iter()))
        {
            *slot = weight_old * old + weight_new * new;
        }

        // Re-normalize to unit sphere
        let l2: f32 = refined.iter().map(|&x| x * x).sum::<f32>().sqrt();
        if l2 > 1e-6 {
            for slot in &mut refined {
                *slot /= l2;
            }
        }

        // Cross-version similarity: how much did the embedding shift?
        let refinement_similarity = Self::compute_cosine_similarity(existing_embedding, &refined);

        let mut updated = profile.clone();
        updated.embedding = Some(refined);
        updated.version = profile.version.saturating_add(1);
        updated.sample_count = profile.sample_count.saturating_add(1);
        updated.refined_at = Some(Utc::now());
        updated.similarity_score = Some(refinement_similarity.clamp(0.0, 1.0));
        updated.metadata.insert(
            "refinement_similarity".to_string(),
            format!("{:.4}", refinement_similarity),
        );
        updated.metadata.insert(
            "sample_count".to_string(),
            format!("{}", updated.sample_count),
        );
        updated
            .metadata
            .insert("version".to_string(), format!("{}", updated.version));
        if let Some(ref wav) = merged_reference_wav {
            updated.reference_audio_base64 = Some(encode_base64_bytes(wav));
            updated.reference_audio_path = None;
            updated.reference_transcript = merged_transcript;
            updated
                .metadata
                .insert("reference_refined".to_string(), "true".to_string());
        } else {
            tracing::warn!(
                profile_id = %profile.id,
                "Refinement updated embedding but could not merge stored reference audio; neural synthesis will keep using the previous reference clip"
            );
        }

        // Persist updated profile to disk through the shared atomic writer, which
        // sanitizes the id: joining a stored id raw used to allow `..` or a path
        // separator to write an arbitrary `*.json` outside the profiles directory.
        // The in-memory map is authoritative for this session either way.
        let profiles_dir = std::env::var("VOXFORGE_PROFILES_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::path::PathBuf::from("data/voice_profiles"));
        if let Err(e) = crate::profile_store::persist_profile_json(&profiles_dir, &updated) {
            tracing::warn!(
                profile_id = %updated.id,
                dir = %profiles_dir.display(),
                error = %e,
                "Refined voice profile is live in memory but was not persisted to disk"
            );
        }

        // Update in-memory store
        self.cloned_profiles
            .write()
            .await
            .insert(updated.id.clone(), updated.clone());

        Ok(updated)
    }

    /// Synthesize speech conditioned on a cloned voice profile with optional lossless f32 payload.
    async fn synthesize_cloned_hq(
        &self,
        request: &ClonedSynthesisRequest,
    ) -> Result<(AudioChunk, Option<Vec<f32>>)> {
        let (chunk, samples_f32, _meta) = self.synthesize_cloned_hq_inner(request).await?;
        Ok((chunk, samples_f32))
    }

    async fn synthesize_cloned_hq_with_meta(
        &self,
        request: &ClonedSynthesisRequest,
    ) -> Result<(AudioChunk, Option<Vec<f32>>, ClonedSynthesisMeta)> {
        self.synthesize_cloned_hq_inner(request).await
    }

    async fn synthesize_cloned(&self, request: &ClonedSynthesisRequest) -> Result<AudioChunk> {
        let (chunk, _samples_f32, _meta) = self.synthesize_cloned_hq_inner(request).await?;
        Ok(chunk)
    }
}

impl Qwen3TtsEngine {
    async fn synthesize_cloned_hq_inner(
        &self,
        request: &ClonedSynthesisRequest,
    ) -> Result<(AudioChunk, Option<Vec<f32>>, ClonedSynthesisMeta)> {
        let target_lang = resolve_cloned_target_language(request);

        // 1. Resolve cloning mode. Neural sidecar must be ready AND cloning-capable;
        // otherwise only the explicit allow_tone_match opt-in (or a profile that
        // was explicitly created in tone-match mode) may use non-neural DSP.
        let allow_tone_match = request.allow_tone_match
            || request
                .profile
                .metadata
                .get("cloning_mode")
                .map(String::as_str)
                == Some("tone-match");
        let cloning_mode = self.resolve_cloning_mode(allow_tone_match).await?;
        let sidecar_url = if cloning_mode.mode == "neural-sidecar" {
            self.resolve_sidecar_url()
                .or_else(|| cloning_mode.base_url.clone())
        } else {
            None
        };

        if let Some(ref url) = sidecar_url {
            let num_step: u32 = request
                .num_step
                .or_else(|| {
                    request
                        .profile
                        .metadata
                        .get("num_step")
                        .and_then(|s| s.parse().ok())
                })
                .unwrap_or(32);
            let instruct = request
                .instruct
                .clone()
                .or_else(|| request.profile.metadata.get("instruct").cloned());
            let seed: Option<u64> = request.seed.or_else(|| {
                request
                    .profile
                    .metadata
                    .get("seed")
                    .and_then(|s| s.parse().ok())
            });
            let precision: u16 = request
                .precision
                .or_else(|| {
                    request
                        .profile
                        .metadata
                        .get("precision")
                        .and_then(|s| s.parse().ok())
                })
                .unwrap_or(16);

            let normalized_ref_audio = request
                .profile
                .reference_audio_base64
                .as_deref()
                .map(normalize_reference_audio_for_sidecar);
            let payload = serde_json::json!({
                "text": request.text,
                "voice_profile_id": request.profile.id,
                "reference_audio": normalized_ref_audio,
                "reference_transcript": request.profile.reference_transcript,
                "reference_language": request.profile.language,
                "language": target_lang,
                "speed": request.speed,
                "pitch": request.pitch,
                "num_step": num_step,
                "precision": precision,
                "instruct": instruct,
                "seed": seed,
                "mastering": request.mastering.unwrap_or(true),
                "mastering_profile": request.mastering_profile,
                "preprocess_prompt": request.preprocess_prompt,
                "split_sentences": request.split_sentences,
                "sentence_pause_ms": request.sentence_pause_ms,
                "isolate_vocals": request.isolate_vocals
            });

            match self.client.post(url).json(&payload).send().await {
                Ok(resp) => {
                    let status = resp.status();
                    let header_str = |name: &str| {
                        resp.headers()
                            .get(name)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string()
                    };
                    let sidecar_backend = header_str("x-voxforge-backend");
                    let sidecar_device = header_str("x-voxforge-device");
                    let sidecar_warnings = header_str("x-voxforge-warnings");
                    let sidecar_transcript_source = header_str("x-voxforge-transcript-source");
                    let sidecar_meta = ClonedSynthesisMeta {
                        backend: sidecar_header_opt(&sidecar_backend),
                        device: sidecar_header_opt(&sidecar_device),
                        transcript_source: sidecar_header_opt(&sidecar_transcript_source),
                        warnings: parse_sidecar_warnings_header(&sidecar_warnings),
                    };
                    if status.is_success() {
                        tracing::info!(
                            url = %url,
                            backend = %sidecar_backend,
                            device = %sidecar_device,
                            transcript_source = %sidecar_transcript_source,
                            num_step,
                            "Neural sidecar synthesis succeeded"
                        );
                        if !sidecar_warnings.trim().is_empty() {
                            tracing::warn!(
                                url = %url,
                                warnings = %sidecar_warnings,
                                "Neural sidecar reported synthesis warnings"
                            );
                        }
                        let content_type = resp
                            .headers()
                            .get("content-type")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        match resp.bytes().await {
                            Ok(bytes) if bytes.starts_with(b"RIFF") => {
                                match voxforge_audio::WavEncoder::decode_wav_to_mono_f32(&bytes) {
                                    Ok((samples_f32, sr)) if !samples_f32.is_empty() => {
                                        let pcm: Vec<i16> = samples_f32
                                            .iter()
                                            .map(|&s| (s.clamp(-1.0, 1.0) * 32767.0).round() as i16)
                                            .collect();
                                        let peak = pcm
                                            .iter()
                                            .map(|&s| (s as i32).abs())
                                            .max()
                                            .unwrap_or(0);
                                        if peak < 8 {
                                            tracing::error!(
                                                url = %url,
                                                backend = %sidecar_backend,
                                                transcript_source = %sidecar_transcript_source,
                                                warnings = %sidecar_warnings,
                                                "Neural sidecar returned a silent RIFF WAV payload"
                                            );
                                            return Err(voxforge_core::error::VoxForgeError::Engine(
                                                format!(
                                                    "Neural sidecar returned a silent WAV payload (backend='{}', transcript source='{}')",
                                                    sidecar_backend.trim(),
                                                    sidecar_transcript_source.trim()
                                                ),
                                            ));
                                        }
                                        return Ok((
                                            AudioChunk {
                                                sample_rate: sr,
                                                channels: 1,
                                                pcm_data: pcm,
                                                is_final: true,
                                            },
                                            Some(samples_f32),
                                            sidecar_meta.clone(),
                                        ));
                                    }
                                    Ok(_) => {
                                        tracing::error!(
                                            url = %url,
                                            backend = %sidecar_backend,
                                            transcript_source = %sidecar_transcript_source,
                                            warnings = %sidecar_warnings,
                                            "Neural sidecar returned an empty RIFF WAV payload"
                                        );
                                        return Err(voxforge_core::error::VoxForgeError::Engine(
                                            format!(
                                                "Neural sidecar returned an empty WAV payload (backend='{}', transcript source='{}')",
                                                sidecar_backend.trim(),
                                                sidecar_transcript_source.trim()
                                            ),
                                        ));
                                    }
                                    Err(err) => {
                                        tracing::warn!(url = %url, error = %err, "Failed to decode sidecar RIFF WAV as float; trying PCM16 decoder");
                                        if let Ok((pcm, sr)) =
                                            voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(
                                                &bytes,
                                            )
                                        {
                                            if pcm.is_empty() {
                                                return Err(voxforge_core::error::VoxForgeError::Engine(
                                                    format!(
                                                        "Neural sidecar returned an empty WAV payload (backend='{}', transcript source='{}')",
                                                        sidecar_backend.trim(),
                                                        sidecar_transcript_source.trim()
                                                    ),
                                                ));
                                            }
                                            let peak = pcm
                                                .iter()
                                                .map(|&s| (s as i32).abs())
                                                .max()
                                                .unwrap_or(0);
                                            if peak < 8 {
                                                return Err(voxforge_core::error::VoxForgeError::Engine(
                                                    format!(
                                                        "Neural sidecar returned a silent WAV payload (backend='{}', transcript source='{}')",
                                                        sidecar_backend.trim(),
                                                        sidecar_transcript_source.trim()
                                                    ),
                                                ));
                                            }
                                            return Ok((
                                                AudioChunk {
                                                    sample_rate: sr,
                                                    channels: 1,
                                                    pcm_data: pcm,
                                                    is_final: true,
                                                },
                                                None,
                                                sidecar_meta.clone(),
                                            ));
                                        }
                                        return Err(voxforge_core::error::VoxForgeError::Engine(
                                            format!("Neural sidecar returned an undecodable WAV payload: {err}"),
                                        ));
                                    }
                                }
                            }
                            Ok(bytes) if !bytes.is_empty() => {
                                // A non-RIFF, non-empty body is only raw little-endian
                                // PCM16 when the server says so. Anything else (a JSON
                                // error page served with 200, an unexpected container)
                                // must not be bit-reinterpreted as samples — that would
                                // return ear-splitting noise as a successful synthesis.
                                let is_raw_pcm = content_type.contains("octet-stream")
                                    || content_type.contains("pcm")
                                    || content_type.contains("l16")
                                    || content_type.contains("raw");
                                if is_raw_pcm {
                                    let pcm: Vec<i16> = bytes
                                        .chunks_exact(2)
                                        .map(|c| i16::from_le_bytes([c[0], c[1]]))
                                        .collect();
                                    return Ok((
                                        AudioChunk {
                                            sample_rate: self.sample_rate,
                                            channels: 1,
                                            pcm_data: pcm,
                                            is_final: true,
                                        },
                                        None,
                                        sidecar_meta.clone(),
                                    ));
                                }
                                tracing::error!(
                                    url = %url,
                                    content_type = %content_type,
                                    "Neural sidecar returned a non-RIFF, non-PCM body"
                                );
                                return Err(voxforge_core::error::VoxForgeError::Engine(format!(
                                    "Neural sidecar returned an unsupported content type '{content_type}'"
                                )));
                            }
                            Ok(_) => {
                                tracing::error!(url = %url, "Neural sidecar returned an empty response body");
                                return Err(voxforge_core::error::VoxForgeError::Engine(
                                    "Neural sidecar returned an empty response body".to_string(),
                                ));
                            }
                            Err(err) => {
                                tracing::error!(url = %url, error = %err, "Failed to read neural sidecar response bytes");
                                return Err(voxforge_core::error::VoxForgeError::Engine(format!(
                                    "Failed to read neural sidecar response: {err}"
                                )));
                            }
                        }
                    } else {
                        let err_body = resp.text().await.unwrap_or_default();
                        tracing::error!(
                            url = %url,
                            %status,
                            body = %err_body,
                            backend = %sidecar_backend,
                            device = %sidecar_device,
                            "Neural sidecar rejected synthesis request"
                        );
                        let detail = serde_json::from_str::<serde_json::Value>(&err_body)
                            .ok()
                            .and_then(|v| {
                                v.get("error")
                                    .and_then(|e| e.as_str())
                                    .map(|s| s.to_string())
                            })
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| {
                                err_body.lines().take(4).collect::<Vec<_>>().join(" | ")
                            });
                        return Err(voxforge_core::error::VoxForgeError::Engine(format!(
                            "Neural sidecar failed ({status}): {detail}"
                        )));
                    }
                }
                Err(err) => {
                    tracing::error!(
                        url = %url,
                        error = %err,
                        "Neural sidecar HTTP request failed"
                    );
                    return Err(voxforge_core::error::VoxForgeError::Engine(format!(
                        "Neural sidecar unreachable at {url}: {err}. Restart the neural sidecar from Runtime Setup, or explicitly opt in to non-neural Tone Match (Edge-TTS + DSP) with allow_tone_match=true."
                    )));
                }
            }
        }

        // 2. Decode reference audio PCM if present
        let ref_audio_opt = if let Some(ref b64) = request.profile.reference_audio_base64 {
            let bytes = decode_audio_payload(b64);
            match decode_reference_audio_bytes(&bytes) {
                Ok(pcm) => Some(pcm),
                Err(e) => {
                    // Do not silently fall back to metadata features: say why the
                    // stored reference was unusable so the quality drop is traceable.
                    tracing::warn!(
                        error = %e,
                        "Failed to decode the stored reference audio; falling back to profile metadata features"
                    );
                    None
                }
            }
        } else if let Some(ref path_str) = request.profile.reference_audio_path {
            match std::fs::read(path_str) {
                Ok(bytes) => match decode_reference_audio_bytes(&bytes) {
                    Ok(pcm) => Some(pcm),
                    Err(e) => {
                        tracing::warn!(
                            path = %path_str,
                            error = %e,
                            "Failed to decode the reference audio file on disk; falling back to profile metadata features"
                        );
                        None
                    }
                },
                Err(e) => {
                    tracing::warn!(
                        path = %path_str,
                        error = %e,
                        "Failed to read the reference audio file; falling back to profile metadata features"
                    );
                    None
                }
            }
        } else {
            None
        };

        // 3. Acoustic prosody & timbre analysis (with persistent profile metadata fallback)
        let (ref_pcm, mut ref_features_opt) = match ref_audio_opt {
            Some((pcm, sr)) if !pcm.is_empty() => {
                let trimmed = voxforge_audio::dsp::SilenceTrimmer::trim(&pcm, sr, -45.0, 40);
                let active = if trimmed.len() >= 2400 {
                    &trimmed
                } else {
                    &pcm
                };
                let features = voxforge_audio::ProsodyMirror::analyze(active, sr);
                (Some(pcm), Some(features))
            }
            _ => (None, None),
        };

        // Reconstruct acoustic feature profile from persistent metadata if raw audio was purged
        if ref_features_opt.is_none() {
            let f0 = request
                .profile
                .metadata
                .get("f0_mean_hz")
                .and_then(|s| s.parse::<f32>().ok());
            let f1 = request
                .profile
                .metadata
                .get("formant_f1_hz")
                .and_then(|s| s.parse::<f32>().ok());
            let f2 = request
                .profile
                .metadata
                .get("formant_f2_hz")
                .and_then(|s| s.parse::<f32>().ok());
            let f3 = request
                .profile
                .metadata
                .get("formant_f3_hz")
                .and_then(|s| s.parse::<f32>().ok());
            let hnr = request
                .profile
                .metadata
                .get("hnr_db")
                .and_then(|s| s.parse::<f32>().ok());
            let shimmer = request
                .profile
                .metadata
                .get("shimmer_percent")
                .and_then(|s| s.parse::<f32>().ok());
            let voicing = request
                .profile
                .metadata
                .get("voicing_ratio")
                .and_then(|s| s.parse::<f32>().ok());
            let jitter = request
                .profile
                .metadata
                .get("f0_jitter_percent")
                .and_then(|s| s.parse::<f32>().ok());
            let rate = request
                .profile
                .metadata
                .get("syllable_rate")
                .and_then(|s| s.parse::<f32>().ok());
            let tilt = request
                .profile
                .metadata
                .get("spectral_tilt_db")
                .and_then(|s| s.parse::<f32>().ok());
            let dyn_range = request
                .profile
                .metadata
                .get("energy_dynamic_range_db")
                .and_then(|s| s.parse::<f32>().ok())
                .unwrap_or(8.0);
            let contour_8: Vec<f32> = request
                .profile
                .metadata
                .get("f0_contour_8")
                .map(|raw| {
                    raw.split(',')
                        .filter_map(|p| p.trim().parse::<f32>().ok())
                        .collect()
                })
                .unwrap_or_default();

            if let Some(f0_val) = f0 {
                ref_features_opt = Some(voxforge_audio::dsp::AcousticFeatures {
                    f0_mean_hz: f0_val,
                    f0_std_semitones: request
                        .profile
                        .metadata
                        .get("f0_std_semitones")
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(1.5),
                    rms_dbfs: -20.0,
                    syllable_rate: rate.unwrap_or(4.2),
                    voicing_ratio: voicing.unwrap_or(0.65),
                    loudness_z_score: 0.0,
                    pace_z_score: 0.0,
                    f0_jitter_percent: jitter.unwrap_or(0.5),
                    spectral_tilt_db: tilt.unwrap_or(0.0),
                    formant_f1_hz: f1.unwrap_or(500.0),
                    formant_f2_hz: f2.unwrap_or(1500.0),
                    formant_f3_hz: f3.unwrap_or(2600.0),
                    hnr_db: hnr.unwrap_or(18.0),
                    shimmer_percent: shimmer.unwrap_or(2.5),
                    f0_contour_8: contour_8,
                    energy_dynamic_range_db: dyn_range,
                });
            }
        }

        let instruct_opt = request
            .instruct
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                request
                    .profile
                    .metadata
                    .get("instruct")
                    .map(|s| s.as_str())
                    .filter(|s| !s.trim().is_empty())
            });
        let instruct_mod = voxforge_audio::InstructModulation::from_str_opt(instruct_opt);

        // 4. Determine acoustic gender & base voice (honor explicit Female/Male choice over F0 inference)
        let acoustic_gender = resolve_cloned_profile_gender(
            request.profile.gender.as_ref(),
            ref_features_opt.as_ref().map(|f| f.f0_mean_hz),
        );

        let fallback_voice =
            resolve_cross_lingual_base_voice(Some(&acoustic_gender), &request.text, &target_lang);

        // 5. Calculate pitch delta matching the cloned speaker's exact fundamental pitch + instruct offset
        let mut pitch_offset = request.pitch + instruct_mod.pitch_offset_st * 2.0;
        if let Some(ref f) = ref_features_opt {
            // Measured, not guessed: the base voice's real pitch is what the
            // absolute-Hz offset below has to be relative to.
            let base_f0 = measured_base_voice_f0(fallback_voice).await;
            let target_f0 = f.f0_mean_hz.clamp(65.0, 420.0);
            let delta_hz = target_f0 - base_f0;
            // edge_tts multiplies request.pitch by 5.0 to generate pitch_hz in SSML.
            // Setting f0_pitch_delta = delta_hz / 5.0 ensures pitch_hz == delta_hz (exact Hz-for-Hz alignment).
            let f0_pitch_delta = (delta_hz / 5.0).clamp(-10.0, 10.0);
            if delta_hz.abs() > 50.0 {
                tracing::warn!(
                    voice = %fallback_voice,
                    base_f0_hz = base_f0,
                    target_f0_hz = target_f0,
                    "Cloned pitch is more than 50 Hz from the base voice; Edge-TTS cannot shift that far, so this clone will sit off its reference pitch"
                );
            }
            pitch_offset += f0_pitch_delta;
        } else if let Some(ref emb) = request.profile.embedding {
            let avg_centroid = emb.iter().take(32).sum::<f32>() / 32.0;
            pitch_offset += (avg_centroid * 4.0).clamp(-6.0, 6.0);
        }

        // 6. Natural speech cadence / tempo alignment + instruct steering
        let base_speed = if (request.speed - 1.0).abs() < 0.05 {
            if let Some(ref f) = ref_features_opt {
                (f.syllable_rate / 4.2).clamp(0.85, 1.25)
            } else {
                request.speed
            }
        } else {
            request.speed
        };
        let speed = (base_speed * instruct_mod.rate_scale).clamp(0.65, 1.50);

        // 7. Base voice synthesis pass with speaker-calibrated clause intonation & pause cadence
        let edge = crate::edge_tts::EdgeTtsEngine::new();
        let ref_contour: &[f32] = ref_features_opt
            .as_ref()
            .map(|f| f.f0_contour_8.as_slice())
            .unwrap_or(&[]);
        let ref_f0_std = ref_features_opt
            .as_ref()
            .map(|f| f.f0_std_semitones)
            .unwrap_or(1.5);
        let ref_syl_rate = ref_features_opt
            .as_ref()
            .map(|f| f.syllable_rate)
            .unwrap_or(4.2);

        let sentences = split_text_to_sentences(&request.text);
        let pause_ms = ((145.0 / (ref_syl_rate / 4.2).clamp(0.70, 1.40)) * instruct_mod.pause_scale)
            .round()
            .clamp(60.0, 380.0) as u32;

        let mut chunk = if sentences.len() > 1 || request.text.len() > 400 {
            let clause_total = sentences.len().max(1);
            let mut chunks: Vec<AudioChunk> = Vec::with_capacity(clause_total);
            for (idx, sentence) in sentences.iter().enumerate() {
                if sentence.trim().is_empty() {
                    continue;
                }
                let progress = if clause_total <= 1 {
                    0.5
                } else {
                    idx as f32 / (clause_total - 1) as f32
                };
                let contour_st = if ref_contour.is_empty() {
                    0.0
                } else {
                    let pos = progress * (ref_contour.len() - 1) as f32;
                    let i0 = pos.floor() as usize;
                    let i1 = (i0 + 1).min(ref_contour.len() - 1);
                    let frac = pos - i0 as f32;
                    ref_contour[i0] + frac * (ref_contour[i1] - ref_contour[i0])
                };
                let trimmed_sent = sentence.trim();
                let punct_bias = if trimmed_sent.ends_with('?') || trimmed_sent.ends_with('؟') {
                    0.9 * (ref_f0_std / 1.8).clamp(0.6, 1.5)
                } else if trimmed_sent.ends_with('!') {
                    0.6 * (ref_f0_std / 1.8).clamp(0.6, 1.5)
                } else if idx + 1 == clause_total {
                    -0.5 * (ref_f0_std / 1.8).clamp(0.6, 1.5)
                } else {
                    0.0
                };
                let clause_pitch =
                    (pitch_offset + contour_st * 0.45 + punct_bias).clamp(-45.0, 45.0);

                let req = SynthesisRequest {
                    text: sentence.clone(),
                    voice_id: fallback_voice.to_string(),
                    speed,
                    pitch: clause_pitch,
                    format: request.format,
                };
                let c = edge.synthesize(&req).await.map_err(|e| {
                    VoxForgeError::Engine(format!(
                        "Cloned synthesis failed for sentence {} of {}: {}",
                        idx + 1,
                        clause_total,
                        e
                    ))
                })?;
                chunks.push(c);
            }
            if chunks.is_empty() {
                let synth_req = SynthesisRequest {
                    text: request.text.clone(),
                    voice_id: fallback_voice.to_string(),
                    speed,
                    pitch: pitch_offset,
                    format: request.format,
                };
                edge.synthesize(&synth_req).await?
            } else {
                let sample_rate = chunks[0].sample_rate;
                let pcm_slices: Vec<&[i16]> =
                    chunks.iter().map(|c| c.pcm_data.as_slice()).collect();
                let stitched = voxforge_audio::AudioMerger::silence_gap_join(
                    &pcm_slices,
                    sample_rate,
                    20,
                    pause_ms,
                );
                AudioChunk {
                    sample_rate,
                    channels: 1,
                    pcm_data: stitched,
                    is_final: true,
                }
            }
        } else {
            let synth_req = SynthesisRequest {
                text: request.text.clone(),
                voice_id: fallback_voice.to_string(),
                speed,
                pitch: pitch_offset,
                format: request.format,
            };
            edge.synthesize(&synth_req).await?
        };

        // 7b. Broadcast-grade pure-Rust prosody & modulation transfer (intonation span, contour,
        // syllabic stress contrast, spectral tilt, and instruct delivery steering)
        voxforge_audio::ModulationTransfer::apply(
            &mut chunk.pcm_data,
            chunk.sample_rate,
            ref_features_opt.as_ref(),
            instruct_opt,
        );

        // 8. Formant & Spectral Timbre Morphing (match cloned speaker's frequency envelope)
        if let Some(ref ref_samples) = ref_pcm {
            let (low_gain, mid_gain, high_gain) =
                compute_spectral_timbre_deltas(ref_samples, &chunk.pcm_data);
            voxforge_audio::ParametricEq::process_3band(
                &mut chunk.pcm_data,
                chunk.sample_rate,
                low_gain,
                mid_gain,
                high_gain,
            );

            if let Some(ref f) = ref_features_opt {
                // Vocal tract anatomical formant resonance match (F1, F2, F3, Presence)
                let f1_gain = (low_gain * 0.6).clamp(-4.0, 4.0);
                let f2_gain = (mid_gain * 0.6).clamp(-4.0, 4.0);
                let f3_gain = (mid_gain * 0.4 + high_gain * 0.2).clamp(-3.5, 3.5);
                let presence_gain = (high_gain * 0.5).clamp(-3.0, 3.0);
                voxforge_audio::VocalTractResonator::process_4band(
                    &mut chunk.pcm_data,
                    chunk.sample_rate,
                    f.formant_f1_hz,
                    f1_gain,
                    f.formant_f2_hz,
                    f2_gain,
                    f.formant_f3_hz,
                    f3_gain,
                    presence_gain,
                );

                if f.voicing_ratio > 0.40 {
                    let warmth_drive = (0.25 + (f.voicing_ratio * 0.15).clamp(0.0, 0.25))
                        * (f.hnr_db / 20.0).clamp(0.7, 1.3);
                    voxforge_audio::HarmonicWarmth::process(
                        &mut chunk.pcm_data,
                        warmth_drive.clamp(0.1, 0.6),
                        0.30,
                    );
                }
            }
        } else if let Some(ref emb) = request.profile.embedding {
            // Modulate timbre from 512-dim embedding slots
            let low_bias =
                (emb.iter().skip(32).take(64).sum::<f32>() / 64.0 * 6.0).clamp(-4.0, 4.0);
            let mid_bias =
                (emb.iter().skip(96).take(96).sum::<f32>() / 96.0 * 4.0).clamp(-3.0, 3.0);
            let high_bias =
                (emb.iter().skip(192).take(128).sum::<f32>() / 128.0 * 6.0).clamp(-4.0, 4.0);
            voxforge_audio::ParametricEq::process_3band(
                &mut chunk.pcm_data,
                chunk.sample_rate,
                low_bias,
                mid_bias,
                high_bias,
            );

            if let Some(ref f) = ref_features_opt {
                let f1_gain = (low_bias * 0.6).clamp(-4.0, 4.0);
                let f2_gain = (mid_bias * 0.6).clamp(-4.0, 4.0);
                let f3_gain = (mid_bias * 0.4 + high_bias * 0.2).clamp(-3.5, 3.5);
                let presence_gain = (high_bias * 0.5).clamp(-3.0, 3.0);
                voxforge_audio::VocalTractResonator::process_4band(
                    &mut chunk.pcm_data,
                    chunk.sample_rate,
                    f.formant_f1_hz,
                    f1_gain,
                    f.formant_f2_hz,
                    f2_gain,
                    f.formant_f3_hz,
                    f3_gain,
                    presence_gain,
                );

                if f.voicing_ratio > 0.40 {
                    let warmth_drive = (0.25 + (f.voicing_ratio * 0.15).clamp(0.0, 0.25))
                        * (f.hnr_db / 20.0).clamp(0.7, 1.3);
                    voxforge_audio::HarmonicWarmth::process(
                        &mut chunk.pcm_data,
                        warmth_drive.clamp(0.1, 0.6),
                        0.30,
                    );
                }
            } else {
                let f1_gain = (low_bias * 0.6).clamp(-4.0, 4.0);
                let f2_gain = (mid_bias * 0.6).clamp(-4.0, 4.0);
                let f3_gain = (mid_bias * 0.4 + high_bias * 0.2).clamp(-3.5, 3.5);
                let presence_gain = (high_bias * 0.5).clamp(-3.0, 3.0);
                voxforge_audio::VocalTractResonator::process_4band(
                    &mut chunk.pcm_data,
                    chunk.sample_rate,
                    520.0,
                    f1_gain,
                    1550.0,
                    f2_gain,
                    2650.0,
                    f3_gain,
                    presence_gain,
                );
            }
        }

        // 9. Physiological vocal fold micro-tremor (jitter & shimmer)
        let jitter_depth = if let Some(ref f) = ref_features_opt {
            (f.f0_jitter_percent / 2.0).clamp(0.20, 0.55)
        } else {
            0.35
        };
        let shimmer_depth = if let Some(ref f) = ref_features_opt {
            (f.shimmer_percent / 4.0).clamp(0.15, 0.55)
        } else {
            0.28
        };
        voxforge_audio::HumanMicroTremor::process(
            &mut chunk.pcm_data,
            chunk.sample_rate,
            jitter_depth,
            shimmer_depth,
        );

        // 10. Soft de-essing to tame harsh sibilance
        voxforge_audio::DeEsser::process(
            &mut chunk.pcm_data,
            chunk.sample_rate,
            6500.0,
            -22.0,
            5.0,
        );

        // 11. Phrase leveler (primary perceptual quality step).
        //     400ms slow EMA + speech gate: equalises phrase-to-phrase loudness WITHOUT
        //     compressing syllable peaks. Must run BEFORE the mastering compressor so the
        //     compressor sees an already-level signal and operates in its linear region.
        voxforge_audio::PhraseLeveler::process(&mut chunk.pcm_data, chunk.sample_rate);

        // 11b. Studio peak normalization & brickwall limiting (look-ahead, 5ms, 40ms release)
        let max_amp = chunk
            .pcm_data
            .iter()
            .map(|&s| s.unsigned_abs() as u32)
            .max()
            .unwrap_or(0) as f32;
        if max_amp > 100.0 && max_amp < 28000.0 {
            let gain = (28000.0 / max_amp).min(1.6);
            for s in &mut chunk.pcm_data {
                *s = ((*s as f32 * gain).clamp(-32767.0, 32767.0)) as i16;
            }
        }
        voxforge_audio::BrickwallLimiter::process_sr(&mut chunk.pcm_data, -0.5, chunk.sample_rate);

        // 11c. Mastering pass calibrated for instruct profile (close-mic intimate vs Podcast vs Broadcast)
        let wants_intimate = instruct_opt
            .map(|raw| {
                let lower = raw.to_ascii_lowercase();
                lower.contains("intimate")
                    || lower.contains("close-mic")
                    || lower.contains("close mic")
            })
            .unwrap_or(false);
        if wants_intimate {
            voxforge_audio::MasteringProfile::CloseMicIntimate
                .apply(&mut chunk.pcm_data, chunk.sample_rate);
        } else if instruct_mod.target_lufs < -17.5 {
            voxforge_audio::MasteringProfile::Podcast.apply(&mut chunk.pcm_data, chunk.sample_rate);
        } else {
            voxforge_audio::MasteringProfile::Broadcast
                .apply(&mut chunk.pcm_data, chunk.sample_rate);
        }

        // 11d. Room-tone gap fill: replace digital-zero pauses with spectrally-shaped
        //      room tone from the take itself. Eliminates the gating artefact audible on
        //      headphones.
        voxforge_audio::RoomToneGapFill::process(&mut chunk.pcm_data, chunk.sample_rate);

        // 12. Soft anti-click envelope on speech core
        voxforge_audio::SoftEnvelope::process(&mut chunk.pcm_data, chunk.sample_rate, 6.0, 24.0);

        // 13. Organic Pre-Speech Inhalation Aspiration
        if chunk.pcm_data.len() > (chunk.sample_rate as usize) {
            let breath_center = ref_features_opt
                .as_ref()
                .map(|f| f.formant_f2_hz)
                .unwrap_or(1750.0);
            let mut breath = voxforge_audio::NaturalBreath::generate(
                chunk.sample_rate,
                140.0,
                -34.0,
                breath_center,
            );
            voxforge_audio::SoftEnvelope::process(&mut breath, chunk.sample_rate, 8.0, 8.0);
            let pause_samples = (chunk.sample_rate as f32 * 0.030).round() as usize;
            breath.resize(breath.len() + pause_samples, 0);
            breath.extend(chunk.pcm_data);
            chunk.pcm_data = breath;
        }

        // 14. Paralinguistic event injection from text markup.
        // Parses [laugh], [sigh], [gasp], [cough], [pause:Xms] tags in the input text
        // and inserts synthesized acoustic events at the correct positions.
        // This runs after all realism processing so event audio matches the cloned voice's sample rate.
        if voxforge_audio::has_paralinguistic_tags(&request.text) {
            let sr = chunk.sample_rate;
            let segments = voxforge_audio::parse_paralinguistic_text(&request.text);

            // Count the non-tag text segments to estimate proportional placement
            let text_parts: Vec<&str> = segments
                .iter()
                .filter_map(|s| match s {
                    voxforge_audio::ParalinguisticSegment::Text(t)
                    | voxforge_audio::ParalinguisticSegment::Whisper(t) => Some(t.as_str()),
                    _ => None,
                })
                .collect();
            let total_text_chars: usize = text_parts.iter().map(|t| t.len()).sum::<usize>().max(1);

            // Rebuild PCM with emotion events spliced in at proportional positions
            let mut assembled: Vec<i16> = Vec::with_capacity(chunk.pcm_data.len() + sr as usize);
            let mut text_chars_seen = 0usize;

            for segment in &segments {
                match segment {
                    voxforge_audio::ParalinguisticSegment::Text(text)
                    | voxforge_audio::ParalinguisticSegment::Whisper(text) => {
                        let whispered =
                            matches!(segment, voxforge_audio::ParalinguisticSegment::Whisper(_));
                        // Slice the proportional chunk of speech audio for this text segment
                        let char_fraction = text.len() as f32 / total_text_chars as f32;
                        let sample_count =
                            (chunk.pcm_data.len() as f32 * char_fraction).round() as usize;
                        let start = (chunk.pcm_data.len() as f32
                            * (text_chars_seen as f32 / total_text_chars as f32))
                            .round() as usize;
                        let end = (start + sample_count).min(chunk.pcm_data.len());
                        if whispered {
                            let mut seg = chunk.pcm_data[start..end].to_vec();
                            voxforge_audio::apply_whisper_style(&mut seg, sr);
                            assembled.extend_from_slice(&seg);
                        } else {
                            assembled.extend_from_slice(&chunk.pcm_data[start..end]);
                        }
                        text_chars_seen += text.len();
                    }
                    voxforge_audio::ParalinguisticSegment::Emotion(tag) => {
                        let mut event =
                            voxforge_audio::ParalinguisticSynthesizer::synthesize_event(*tag, sr);
                        // Apply soft envelope to the event so it blends cleanly
                        voxforge_audio::SoftEnvelope::process(&mut event, sr, 4.0, 8.0);
                        assembled.extend_from_slice(&event);
                    }
                }
            }

            // Only replace if assembly produced a plausible result
            if assembled.len() >= chunk.pcm_data.len() / 2 {
                voxforge_audio::BrickwallLimiter::process_sr(&mut assembled, -0.5, sr);
                chunk.pcm_data = assembled;
            }
        }

        // 15. EBU R128 / LUFS loudness normalization calibrated to instruct target (e.g. -20.5 whisper vs -16 default)
        let target_lufs = if (instruct_mod.target_lufs - (-16.0)).abs() > 0.25 {
            instruct_mod.target_lufs
        } else {
            voxforge_audio::LUFS_TARGET_VOICE
        };
        voxforge_audio::AudioNormalizer::lufs_normalize(
            &mut chunk.pcm_data,
            chunk.sample_rate,
            target_lufs,
        );
        // Final brickwall to guard against any LUFS gain boost causing clipping (look-ahead)
        voxforge_audio::BrickwallLimiter::process_sr(&mut chunk.pcm_data, -0.5, chunk.sample_rate);

        let mut warnings = local_dsp_synthesis_warnings(request.isolate_vocals);
        if let Some(ref mode_warning) = cloning_mode.warning {
            warnings.insert(0, mode_warning.clone());
        } else {
            warnings.insert(0, TONE_MATCH_MODE_WARNING.to_string());
        }
        Ok((
            chunk,
            None,
            ClonedSynthesisMeta {
                backend: Some("local-dsp".to_string()),
                warnings,
                ..Default::default()
            },
        ))
    }
}

fn local_dsp_synthesis_warnings(isolate_vocals: Option<bool>) -> Vec<String> {
    let mut warnings = Vec::new();
    if isolate_vocals == Some(true) {
        warnings.push(
            "isolate_vocals requires the neural sidecar with Demucs; the local DSP path used the raw reference audio."
                .to_string(),
        );
    }
    warnings
}

// ---------------------------------------------------------------------------
// Private helpers used by Qwen3TtsEngine
// ---------------------------------------------------------------------------

/// Resample audio to the engine's 24 kHz working rate using the polyphase anti-alias filter.
///
/// Replaces the previous naive 2:1 decimation which aliased high-frequency speech content
/// (sibilance 5–8 kHz) into the baseband, causing "buzzy" or "robotic" artefacts in cloned voices.
/// The polyphase resampler applies a Kaiser-windowed sinc anti-alias filter before decimation.
fn resample_to_24k(samples: &[i16], src_rate: u32) -> Vec<i16> {
    if src_rate == 24000 {
        return samples.to_vec();
    }
    voxforge_audio::Resampler::resample(samples, src_rate, 24000)
}

/// Compute the L2-normalized centroid (mean) of a set of 512-D embeddings.
fn compute_l2_centroid(embeddings: &[Vec<f32>]) -> Vec<f32> {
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

/// Comprehensive Edge-TTS language voice table: (BCP-47 prefix, male voice, female voice).
///
/// Covers all languages supported by Microsoft Edge-TTS neural voices.
/// Script-based detection handles non-Latin scripts (Indic, CJK, Arabic, etc.);
/// BCP-47 prefix matching covers all Latin-script languages.
///
/// Based on `edge-tts --list-voices` — 100+ language/locale pairs.
pub(crate) static EDGE_TTS_LANG_TABLE: &[(&str, &str, &str)] = &[
    // ── Indic (script-detected, also prefix-matched) ──────────────────────
    ("ml-IN", "ml-IN-MidhunNeural", "ml-IN-SobhanaNeural"),
    ("hi-IN", "hi-IN-MadhurNeural", "hi-IN-SwaraNeural"),
    ("ta-IN", "ta-IN-ValluvarNeural", "ta-IN-PallaviNeural"),
    ("te-IN", "te-IN-MohanNeural", "te-IN-ShrutiNeural"),
    ("kn-IN", "kn-IN-GaganNeural", "kn-IN-SapnaNeural"),
    ("bn-IN", "bn-IN-BashkarNeural", "bn-IN-TanishaaNeural"),
    ("bn-BD", "bn-BD-PradeepNeural", "bn-BD-NabanitaNeural"),
    ("gu-IN", "gu-IN-NiranjanNeural", "gu-IN-DhwaniNeural"),
    // Edge-TTS has no live pa-IN voice; use live Hindi neural fallbacks.
    ("pa-IN", "hi-IN-MadhurNeural", "hi-IN-SwaraNeural"),
    ("mr-IN", "mr-IN-ManoharNeural", "mr-IN-AarohiNeural"),
    ("ur-IN", "ur-IN-SalmanNeural", "ur-IN-GulNeural"),
    ("ur-PK", "ur-PK-AsadNeural", "ur-PK-UzmaNeural"),
    // Edge-TTS has no live or-IN voice; use live Bengali neural fallbacks.
    ("or-IN", "bn-IN-BashkarNeural", "bn-IN-TanishaaNeural"),
    ("ne-NP", "ne-NP-SagarNeural", "ne-NP-HemkalaNeural"),
    ("si-LK", "si-LK-SameeraNeural", "si-LK-ThiliniNeural"),
    ("my-MM", "my-MM-ThihaNeural", "my-MM-NilarNeural"),
    ("km-KH", "km-KH-PisethNeural", "km-KH-SreymomNeural"),
    ("lo-LA", "lo-LA-ChanthavongNeural", "lo-LA-KeomanyNeural"),
    // ── East Asian ────────────────────────────────────────────────────────
    ("ja-JP", "ja-JP-KeitaNeural", "ja-JP-NanamiNeural"),
    ("zh-CN", "zh-CN-YunxiNeural", "zh-CN-XiaoxiaoNeural"),
    ("zh-TW", "zh-TW-YunJheNeural", "zh-TW-HsiaoChenNeural"),
    ("zh-HK", "zh-HK-WanLungNeural", "zh-HK-HiuGaaiNeural"),
    ("ko-KR", "ko-KR-InJoonNeural", "ko-KR-SunHiNeural"),
    // mn-CN voices are retired; mn-MN is live and speaks the same Cyrillic Mongolian.
    ("mn-CN", "mn-MN-BataaNeural", "mn-MN-YesuiNeural"),
    ("mn-MN", "mn-MN-BataaNeural", "mn-MN-YesuiNeural"),
    // ── Southeast Asian ───────────────────────────────────────────────────
    ("id-ID", "id-ID-ArdiNeural", "id-ID-GadisNeural"),
    ("ms-MY", "ms-MY-OsmanNeural", "ms-MY-YasminNeural"),
    ("th-TH", "th-TH-NiwatNeural", "th-TH-PremwadeeNeural"),
    ("vi-VN", "vi-VN-NamMinhNeural", "vi-VN-HoaiMyNeural"),
    ("fil-PH", "fil-PH-AngeloNeural", "fil-PH-BlessicaNeural"),
    ("jv-ID", "jv-ID-DimasNeural", "jv-ID-SitiNeural"),
    ("su-ID", "su-ID-JajangNeural", "su-ID-TutiNeural"),
    // ── Middle East / North Africa ────────────────────────────────────────
    ("ar-SA", "ar-SA-HamedNeural", "ar-SA-ZariyahNeural"),
    ("ar-EG", "ar-EG-ShakirNeural", "ar-EG-SalmaNeural"),
    ("ar-AE", "ar-AE-HamdanNeural", "ar-AE-FatimaNeural"),
    ("ar-DZ", "ar-DZ-IsmaelNeural", "ar-DZ-AminaNeural"),
    ("ar-BH", "ar-BH-AliNeural", "ar-BH-LailaNeural"),
    ("ar-IQ", "ar-IQ-BasselNeural", "ar-IQ-RanaNeural"),
    ("ar-JO", "ar-JO-TaimNeural", "ar-JO-SanaNeural"),
    ("ar-KW", "ar-KW-FahedNeural", "ar-KW-NouraNeural"),
    ("ar-LB", "ar-LB-RamiNeural", "ar-LB-LaylaNeural"),
    ("ar-LY", "ar-LY-OmarNeural", "ar-LY-ImanNeural"),
    ("ar-MA", "ar-MA-JamalNeural", "ar-MA-MounaNeural"),
    ("ar-OM", "ar-OM-AbdullahNeural", "ar-OM-AyshaNeural"),
    ("ar-QA", "ar-QA-MoazNeural", "ar-QA-AmalNeural"),
    ("ar-SY", "ar-SY-LaithNeural", "ar-SY-AmanyNeural"),
    ("ar-TN", "ar-TN-HediNeural", "ar-TN-ReemNeural"),
    ("ar-YE", "ar-YE-SalehNeural", "ar-YE-MaryamNeural"),
    ("fa-IR", "fa-IR-FaridNeural", "fa-IR-DilaraNeural"),
    ("he-IL", "he-IL-AvriNeural", "he-IL-HilaNeural"),
    ("tr-TR", "tr-TR-AhmetNeural", "tr-TR-EmelNeural"),
    // ── English variants ──────────────────────────────────────────────────
    ("en-US", "en-US-GuyNeural", "en-US-AriaNeural"),
    ("en-GB", "en-GB-RyanNeural", "en-GB-SoniaNeural"),
    (
        "en-AU",
        "en-AU-WilliamMultilingualNeural",
        "en-AU-NatashaNeural",
    ),
    ("en-CA", "en-CA-LiamNeural", "en-CA-ClaraNeural"),
    ("en-NZ", "en-NZ-MitchellNeural", "en-NZ-MollyNeural"),
    ("en-IN", "en-IN-PrabhatNeural", "en-IN-NeerjaNeural"),
    ("en-IE", "en-IE-ConnorNeural", "en-IE-EmilyNeural"),
    ("en-ZA", "en-ZA-LukeNeural", "en-ZA-LeahNeural"),
    ("en-SG", "en-SG-WayneNeural", "en-SG-LunaNeural"),
    ("en-TZ", "en-TZ-ElimuNeural", "en-TZ-ImaniNeural"),
    ("en-KE", "en-KE-ChilembaNeural", "en-KE-AsiliaNeural"),
    ("en-NG", "en-NG-AbeoNeural", "en-NG-EzinneNeural"),
    ("en-PH", "en-PH-JamesNeural", "en-PH-RosaNeural"),
    ("en-HK", "en-HK-SamNeural", "en-HK-YanNeural"),
    // ── Western Europe ────────────────────────────────────────────────────
    ("de-DE", "de-DE-ConradNeural", "de-DE-KatjaNeural"),
    ("de-AT", "de-AT-JonasNeural", "de-AT-IngridNeural"),
    ("de-CH", "de-CH-JanNeural", "de-CH-LeniNeural"),
    ("fr-FR", "fr-FR-HenriNeural", "fr-FR-DeniseNeural"),
    ("fr-BE", "fr-BE-GerardNeural", "fr-BE-CharlineNeural"),
    ("fr-CH", "fr-CH-FabriceNeural", "fr-CH-ArianeNeural"),
    ("fr-CA", "fr-CA-AntoineNeural", "fr-CA-SylvieNeural"),
    ("es-ES", "es-ES-AlvaroNeural", "es-ES-ElviraNeural"),
    ("es-MX", "es-MX-JorgeNeural", "es-MX-DaliaNeural"),
    ("es-AR", "es-AR-TomasNeural", "es-AR-ElenaNeural"),
    ("es-CO", "es-CO-GonzaloNeural", "es-CO-SalomeNeural"),
    ("es-CL", "es-CL-LorenzoNeural", "es-CL-CatalinaNeural"),
    ("es-PE", "es-PE-AlexNeural", "es-PE-CamilaNeural"),
    ("es-VE", "es-VE-SebastianNeural", "es-VE-PaolaNeural"),
    ("es-US", "es-US-AlonsoNeural", "es-US-PalomaNeural"),
    ("es-CU", "es-CU-ManuelNeural", "es-CU-BelkysNeural"),
    ("es-UY", "es-UY-MateoNeural", "es-UY-ValentinaNeural"),
    ("es-PY", "es-PY-MarioNeural", "es-PY-TaniaNeural"),
    ("es-NI", "es-NI-FedericoNeural", "es-NI-YolandaNeural"),
    ("es-PA", "es-PA-RobertoNeural", "es-PA-MargaritaNeural"),
    ("es-DO", "es-DO-EmilioNeural", "es-DO-RamonaNeural"),
    ("es-EC", "es-EC-LuisNeural", "es-EC-AndreaNeural"),
    ("es-GT", "es-GT-AndresNeural", "es-GT-MartaNeural"),
    ("es-HN", "es-HN-CarlosNeural", "es-HN-KarlaNeural"),
    ("es-SV", "es-SV-RodrigoNeural", "es-SV-LorenaNeural"),
    ("es-BO", "es-BO-MarceloNeural", "es-BO-SofiaNeural"),
    ("es-PR", "es-PR-VictorNeural", "es-PR-KarinaNeural"),
    ("es-CR", "es-CR-JuanNeural", "es-CR-MariaNeural"),
    ("es-GQ", "es-GQ-JavierNeural", "es-GQ-TeresaNeural"),
    ("pt-BR", "pt-BR-AntonioNeural", "pt-BR-FranciscaNeural"),
    ("pt-PT", "pt-PT-DuarteNeural", "pt-PT-RaquelNeural"),
    ("it-IT", "it-IT-DiegoNeural", "it-IT-ElsaNeural"),
    ("nl-NL", "nl-NL-MaartenNeural", "nl-NL-FennaNeural"),
    ("nl-BE", "nl-BE-ArnaudNeural", "nl-BE-DenaNeural"),
    ("sv-SE", "sv-SE-MattiasNeural", "sv-SE-SofieNeural"),
    ("nb-NO", "nb-NO-FinnNeural", "nb-NO-PernilleNeural"),
    ("da-DK", "da-DK-JeppeNeural", "da-DK-ChristelNeural"),
    ("fi-FI", "fi-FI-HarriNeural", "fi-FI-NooraNeural"),
    ("pl-PL", "pl-PL-MarekNeural", "pl-PL-ZofiaNeural"),
    ("cs-CZ", "cs-CZ-AntoninNeural", "cs-CZ-VlastaNeural"),
    ("sk-SK", "sk-SK-LukasNeural", "sk-SK-ViktoriaNeural"),
    ("hu-HU", "hu-HU-TamasNeural", "hu-HU-NoemiNeural"),
    ("ro-RO", "ro-RO-EmilNeural", "ro-RO-AlinaNeural"),
    ("bg-BG", "bg-BG-BorislavNeural", "bg-BG-KalinaNeural"),
    ("hr-HR", "hr-HR-SreckoNeural", "hr-HR-GabrijelaNeural"),
    ("sl-SI", "sl-SI-RokNeural", "sl-SI-PetraNeural"),
    ("sr-RS", "sr-RS-NicholasNeural", "sr-RS-SophieNeural"),
    ("bs-BA", "bs-BA-GoranNeural", "bs-BA-VesnaNeural"),
    ("mk-MK", "mk-MK-AleksandarNeural", "mk-MK-MarijaNeural"),
    ("sq-AL", "sq-AL-IlirNeural", "sq-AL-AnilaNeural"),
    ("mt-MT", "mt-MT-JosephNeural", "mt-MT-GraceNeural"),
    ("is-IS", "is-IS-GunnarNeural", "is-IS-GudrunNeural"),
    ("lv-LV", "lv-LV-NilsNeural", "lv-LV-EveritaNeural"),
    ("lt-LT", "lt-LT-LeonasNeural", "lt-LT-OnaNeural"),
    ("et-EE", "et-EE-KertNeural", "et-EE-AnuNeural"),
    ("ga-IE", "ga-IE-ColmNeural", "ga-IE-OrlaNeural"),
    ("cy-GB", "cy-GB-AledNeural", "cy-GB-NiaNeural"),
    // ── Eastern Europe / Former Soviet ────────────────────────────────────
    ("ru-RU", "ru-RU-DmitryNeural", "ru-RU-SvetlanaNeural"),
    ("uk-UA", "uk-UA-OstapNeural", "uk-UA-PolinaNeural"),
    // be-BY voices are retired; use live Russian neural fallbacks (Cyrillic).
    ("be-BY", "ru-RU-DmitryNeural", "ru-RU-SvetlanaNeural"),
    ("az-AZ", "az-AZ-BabekNeural", "az-AZ-BanuNeural"),
    ("kk-KZ", "kk-KZ-DauletNeural", "kk-KZ-AigulNeural"),
    // ky-KG voices are retired; live Kazakh neural voices render Kyrgyz Cyrillic.
    ("ky-KG", "kk-KZ-DauletNeural", "kk-KZ-AigulNeural"),
    ("uz-UZ", "uz-UZ-SardorNeural", "uz-UZ-MadinaNeural"),
    // tk-TM voices are retired; live Turkish neural voices render Turkmen Latin.
    ("tk-TM", "tr-TR-AhmetNeural", "tr-TR-EmelNeural"),
    ("ka-GE", "ka-GE-GiorgiNeural", "ka-GE-EkaNeural"),
    // hy-AM voices are retired; fall back to the live Georgian regional voices.
    ("hy-AM", "ka-GE-GiorgiNeural", "ka-GE-EkaNeural"),
    // ── Africa ────────────────────────────────────────────────────────────
    ("af-ZA", "af-ZA-WillemNeural", "af-ZA-AdriNeural"),
    ("sw-KE", "sw-KE-RafikiNeural", "sw-KE-ZuriNeural"),
    ("sw-TZ", "sw-TZ-DaudiNeural", "sw-TZ-RehemaNeural"),
    ("am-ET", "am-ET-AmehaNeural", "am-ET-MekdesNeural"),
    ("so-SO", "so-SO-MuuseNeural", "so-SO-UbaxNeural"),
    ("zu-ZA", "zu-ZA-ThembaNeural", "zu-ZA-ThandoNeural"),
    // yo-NG voices are retired; live Nigerian English voices render Yoruba Latin.
    ("yo-NG", "en-NG-AbeoNeural", "en-NG-EzinneNeural"),
    // ig-NG voices are retired; live Nigerian English voices render Igbo Latin.
    ("ig-NG", "en-NG-AbeoNeural", "en-NG-EzinneNeural"),
    // ha-NG voices are retired; live Nigerian English voices render Hausa Latin.
    ("ha-NG", "en-NG-AbeoNeural", "en-NG-EzinneNeural"),
    ("ps-AF", "ps-AF-GulNawazNeural", "ps-AF-LatifaNeural"),
    // ── Americas (additional) ─────────────────────────────────────────────
    ("gl-ES", "gl-ES-RoiNeural", "gl-ES-SabelaNeural"),
    ("ca-ES", "ca-ES-EnricNeural", "ca-ES-JoanaNeural"),
    // eu-ES voices are retired; live Spanish neural voices render Basque Latin.
    ("eu-ES", "es-ES-AlvaroNeural", "es-ES-ElviraNeural"),
    // ht-HT voices are retired; live French neural voices render Haitian Creole Latin.
    ("ht-HT", "fr-FR-YvesNeural", "fr-FR-YvetteNeural"),
    // qu-PE voices are retired; live Peruvian Spanish voices render Quechua Latin.
    ("qu-PE", "es-PE-AlexNeural", "es-PE-CamilaNeural"),
    // ── Pacific ───────────────────────────────────────────────────────────
    // wuu-CN voices are retired; live Mandarin neural voices render Wu Chinese.
    ("wuu-CN", "zh-CN-YunxiNeural", "zh-CN-XiaoxiaoNeural"),
    // yue-CN voices are retired; live Cantonese zh-HK voices render Yue Chinese.
    ("yue-CN", "zh-HK-WanLungNeural", "zh-HK-HiuGaaiNeural"),
    (
        "zh-CN-liaoning",
        "zh-CN-liaoning-XiaobeiNeural",
        "zh-CN-liaoning-XiaobeiNeural",
    ),
    ("el-GR", "el-GR-NestorasNeural", "el-GR-AthinaNeural"),
];

const LANGUAGE_CATALOG_TSV: &str = include_str!("../../../data/lang_id_name_map.tsv");

/// Primary language subtags supported by the bundled 646-language catalog,
/// the Edge-TTS locale table, and the lenient alias normalizer. Rejecting
/// unknown primary subtags (e.g. `zz`, `xx`) catches bogus codes such as
/// `zz_INVALID` that are syntactically BCP-47 shaped but not real languages.
fn known_language_bases() -> &'static std::collections::HashSet<&'static str> {
    static BASES: OnceLock<std::collections::HashSet<&'static str>> = OnceLock::new();
    BASES.get_or_init(|| {
        let mut bases = std::collections::HashSet::new();
        for line in LANGUAGE_CATALOG_TSV.lines().skip(1) {
            let mut cols = line.split('\t');
            if let Some(id) = cols.next() {
                let id = id.trim();
                if !id.is_empty() {
                    bases.insert(id);
                }
            }
            let _name = cols.next();
            if let Some(iso) = cols.next() {
                let iso = iso.trim();
                if !iso.is_empty() {
                    bases.insert(iso);
                }
            }
        }
        for &(locale, _, _) in EDGE_TTS_LANG_TABLE {
            if let Some(base) = locale.split('-').next() {
                bases.insert(base);
            }
        }
        for alias in [
            "acm", "aeb", "ajp", "apd", "apc", "arb", "ary", "arz", "arm", "bur", "ces", "cmn",
            "cze", "dut", "ell", "fas", "fre", "geo", "ger", "gre", "hye", "jav", "jw", "kat",
            "msa", "mya", "nep", "nno", "nob", "nor", "npi", "pan", "per", "rum", "sun", "tgl",
            "tl", "wuu", "zho", "zsm",
        ] {
            bases.insert(alias);
        }
        bases
    })
}

/// Return `true` when `lang` is empty, `AUTO`, a known display name, or a
/// supported BCP-47-shaped language tag (`en`, `en-US`, `ml-IN`,
/// `zh-CN-liaoning`, `arb`).
///
/// `normalize_language_code` is deliberately lenient because profile data may
/// contain legacy values, but request validation must not silently turn
/// garbage such as `"not-a-lang"` or an unknown primary subtag such as
/// `"zz_INVALID"` into a fake profile language.
pub fn is_valid_language_code(lang: &str) -> bool {
    let trimmed = lang.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("AUTO") {
        return true;
    }
    let lower = trimmed.to_lowercase();
    if matches!(
        lower.as_str(),
        "portuguese (brazil)"
            | "brazilian portuguese"
            | "portuguese (portugal)"
            | "european portuguese"
            | "chinese (simplified)"
            | "chinese (traditional)"
            | "chinese (hong kong)"
    ) {
        return true;
    }
    let normalized = trimmed.replace('_', "-");
    let mut parts = normalized.split('-');
    let Some(primary) = parts.next() else {
        return false;
    };
    if !(2..=8).contains(&primary.len()) || !primary.chars().all(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    let primary_lower = primary.to_ascii_lowercase();
    if !known_language_bases().contains(primary_lower.as_str()) {
        return false;
    }
    parts.all(|part| {
        (2..=8).contains(&part.len()) && part.chars().all(|c| c.is_ascii_alphanumeric())
    })
}

/// Normalize BCP-47 locales, ISO 639-3 macrolanguage codes, Romanized tags, and display names.
pub fn normalize_language_code(lang: &str) -> String {
    let trimmed = lang.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("AUTO") {
        return "en-US".to_string();
    }

    let lower = trimmed.to_ascii_lowercase().replace('_', "-");
    match lower.as_str() {
        "portuguese (brazil)" | "brazilian portuguese" => return "pt-BR".to_string(),
        "portuguese (portugal)" | "european portuguese" => return "pt-PT".to_string(),
        "chinese (simplified)" => return "zh-CN".to_string(),
        "chinese (traditional)" => return "zh-TW".to_string(),
        "chinese (hong kong)" => return "zh-HK".to_string(),
        "ml-latn" => return "ml".to_string(),
        "hi-latn" => return "hi".to_string(),
        "ta-latn" => return "ta".to_string(),
        _ => {}
    }

    fn map_macro(code: &str) -> &str {
        match code {
            "arb" | "arz" | "acm" | "apc" | "ary" | "ajp" | "aeb" | "apd" => "ar",
            "cmn" | "zho" | "wuu" => "zh",
            "jw" | "jav" => "jv",
            "tl" | "tgl" => "fil",
            "no" | "nor" | "nob" => "nb",
            "nno" => "nn",
            "msa" | "zsm" => "ms",
            "sun" => "su",
            "mal" => "ml",
            "hin" => "hi",
            "tam" => "ta",
            "tel" => "te",
            "kan" => "kn",
            "ben" => "bn",
            "urd" => "ur",
            "npi" | "nep" => "ne",
            "jpn" => "ja",
            "kor" => "ko",
            "fra" | "fre" => "fr",
            "deu" | "ger" => "de",
            "spa" => "es",
            "por" => "pt",
            "rus" => "ru",
            "ita" => "it",
            "nld" | "dut" => "nl",
            "tur" => "tr",
            "vie" => "vi",
            "ind" => "id",
            "tha" => "th",
            "ell" | "gre" => "el",
            "heb" => "he",
            "ukr" => "uk",
            "pol" => "pl",
            "ces" | "cze" => "cs",
            "swe" => "sv",
            "ron" | "rum" => "ro",
            "hun" => "hu",
            "fas" | "per" => "fa",
            "mar" => "mr",
            "guj" => "gu",
            "pan" => "pa",
            "sin" => "si",
            "khm" => "km",
            "lao" => "lo",
            "mya" | "bur" => "my",
            "amh" => "am",
            "kat" | "geo" => "ka",
            "hye" | "arm" => "hy",
            _ => code,
        }
    }

    let parts: Vec<&str> = lower.split('-').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return "en-US".to_string();
    }
    let base = map_macro(parts[0]);
    if parts.len() >= 2 {
        let region = parts[1];
        if region == "latn" {
            return base.to_string();
        }
        if base == "zh" && matches!(region, "hans" | "cn" | "sg") {
            if region == "cn" && parts.get(2) == Some(&"liaoning") {
                return "zh-CN-liaoning".to_string();
            }
            return format!("{base}-CN");
        }
        if base == "zh" && region == "hk" {
            return "zh-HK".to_string();
        }
        if base == "zh" && matches!(region, "hant" | "tw") {
            return format!("{base}-TW");
        }
        if region.len() == 2 {
            return format!("{base}-{}", region.to_ascii_uppercase());
        }
        return format!("{base}-{region}");
    }
    base.to_string()
}

/// Resolve a language for pronunciation/normalization without ever returning
/// `AUTO` or forcing a generic English branch when the text is non-Latin.
///
/// `explicit` wins when it is a real language. Otherwise the script of `text`
/// is used; `None` means "unknown" so callers can fall back to the voice
/// profile default or leave normalization neutral.
pub fn resolve_pronunciation_language(explicit: Option<&str>, text: &str) -> Option<String> {
    if let Some(lang) = explicit
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
    {
        // Legacy profile strings may be display names or aliases;
        // `normalize_language_code` stays lenient and never returns AUTO here.
        return Some(normalize_language_code(lang));
    }
    let script = detect_script_lang(text);
    if !script.is_empty() {
        return Some(normalize_detected_language_code(script));
    }
    None
}

/// Normalize a language code reported by an audio language detector (Whisper
/// returns bare ISO-639-1 codes such as `en`, `ml`, `zh`) into a regional
/// BCP-47 tag that the voice catalog and synthesis routing both understand.
pub fn normalize_detected_language_code(lang: &str) -> String {
    let normalized = normalize_language_code(lang);
    if normalized.contains('-') {
        return normalized;
    }
    let regioned = match normalized.as_str() {
        "en" => "en-US",
        "ml" => "ml-IN",
        "hi" => "hi-IN",
        "ta" => "ta-IN",
        "te" => "te-IN",
        "kn" => "kn-IN",
        "bn" => "bn-IN",
        "mr" => "mr-IN",
        "gu" => "gu-IN",
        "pa" => "pa-IN",
        "ur" => "ur-IN",
        "or" => "or-IN",
        "ne" => "ne-NP",
        "si" => "si-LK",
        "my" => "my-MM",
        "km" => "km-KH",
        "lo" => "lo-LA",
        "ja" => "ja-JP",
        "zh" => "zh-CN",
        "ko" => "ko-KR",
        "mn" => "mn-MN",
        "ar" => "ar-SA",
        "fa" => "fa-IR",
        "de" => "de-DE",
        "fr" => "fr-FR",
        "es" => "es-ES",
        "pt" => "pt-BR",
        "it" => "it-IT",
        "ru" => "ru-RU",
        "nl" => "nl-NL",
        "tr" => "tr-TR",
        "vi" => "vi-VN",
        "id" => "id-ID",
        "th" => "th-TH",
        "el" => "el-GR",
        "he" => "he-IL",
        "uk" => "uk-UA",
        "pl" => "pl-PL",
        "cs" => "cs-CZ",
        "sv" => "sv-SE",
        "ro" => "ro-RO",
        "hu" => "hu-HU",
        "bg" => "bg-BG",
        "hr" => "hr-HR",
        "sr" => "sr-RS",
        "sk" => "sk-SK",
        "sl" => "sl-SI",
        "lt" => "lt-LT",
        "lv" => "lv-LV",
        "et" => "et-EE",
        "is" => "is-IS",
        "da" => "da-DK",
        "fi" => "fi-FI",
        "nb" | "no" => "nb-NO",
        "ca" => "ca-ES",
        "gl" => "gl-ES",
        "eu" => "eu-ES",
        "cy" => "cy-GB",
        "ga" => "ga-IE",
        "af" => "af-ZA",
        "sw" => "sw-KE",
        "zu" => "zu-ZA",
        "ha" => "ha-NG",
        "yo" => "yo-NG",
        "ig" => "ig-NG",
        "so" => "so-SO",
        "kk" => "kk-KZ",
        "uz" => "uz-UZ",
        "az" => "az-AZ",
        "be" => "be-BY",
        "bs" => "bs-BA",
        "fil" => "fil-PH",
        "ht" => "ht-HT",
        "jv" => "jv-ID",
        "ky" => "ky-KG",
        "mk" => "mk-MK",
        "ms" => "ms-MY",
        "mt" => "mt-MT",
        "ps" => "ps-AF",
        "qu" => "qu-PE",
        "sq" => "sq-AL",
        "su" => "su-ID",
        "tk" => "tk-TM",
        "wuu" => "wuu-CN",
        "yue" => "yue-CN",
        "ka" => "ka-GE",
        "hy" => "hy-AM",
        "am" => "am-ET",
        _ => return normalized,
    };
    regioned.to_string()
}

/// Minimum Whisper language-probability accepted before preferring audio
/// detection over transcript-text detection.
pub const MIN_AUDIO_LANGUAGE_PROBABILITY: f32 = 0.5;

fn is_plausible_transcript(text: &str) -> bool {
    let cleaned = text.trim();
    cleaned.chars().count() >= 3
        && !cleaned.contains('\u{FFFD}')
        && cleaned.chars().any(|c| c.is_alphanumeric())
}

fn resolve_clone_language(
    requested_language: &str,
    audio_detected: Option<(&str, Option<f32>)>,
    transcript: Option<&str>,
) -> (String, &'static str, Option<f32>) {
    let requested = requested_language.trim();
    if !requested.is_empty() && !requested.eq_ignore_ascii_case("AUTO") {
        return (normalize_language_code(requested), "explicit", None);
    }
    if let Some((lang, probability)) = audio_detected {
        let confident = probability
            .map(|p| p >= MIN_AUDIO_LANGUAGE_PROBABILITY)
            .unwrap_or(true);
        let lang = lang.trim();
        if !lang.is_empty() && confident {
            return (
                normalize_detected_language_code(lang),
                "audio-detection",
                probability,
            );
        }
    }
    if let Some(detected) = transcript.and_then(crate::lang_detect::detect_language) {
        return (
            normalize_detected_language_code(detected.code),
            "transcript-detection",
            None,
        );
    }
    ("AUTO".to_string(), "unresolved", None)
}

/// Resolved reference metadata for a clone request: the transcript to store,
/// the profile language, and how each was obtained.
#[derive(Debug, Clone, PartialEq)]
pub struct CloneReferencePrep {
    pub language: String,
    pub language_source: String,
    pub language_probability: Option<f32>,
    pub transcript: Option<String>,
    pub transcript_source: Option<String>,
}

/// Resolve a clone request's profile language and reference transcript.
///
/// For `AUTO` (or empty language), Whisper's direct audio-language detection
/// from the reference clip wins, even when the caller supplied a transcript.
/// If the sidecar is offline or the clip had no confident language detection,
/// fall back to the transcript text detector, then honestly keep `AUTO`.
pub async fn prepare_clone_reference(
    requested_language: &str,
    provided_transcript: Option<&str>,
    audio_base64: Option<&str>,
) -> CloneReferencePrep {
    let requested = requested_language.trim();
    let auto_language = requested.is_empty() || requested.eq_ignore_ascii_case("AUTO");
    let provided = provided_transcript
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    let transcript_was_provided = provided.is_some();
    let mut transcript = provided;
    let mut transcript_source = if transcript_was_provided {
        Some("provided".to_string())
    } else {
        None
    };
    let mut audio_detected: Option<(String, Option<f32>)> = None;

    if let Some(audio) = audio_base64.map(str::trim).filter(|s| !s.is_empty()) {
        if transcript.is_none() || auto_language {
            let hint = if auto_language { None } else { Some(requested) };
            let allow_language_fallback = !auto_language;
            if let Some(result) =
                transcribe_via_sidecar_detailed_with_options(audio, hint, allow_language_fallback)
                    .await
            {
                if auto_language {
                    if let Some(lang) = result
                        .detected_language
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        audio_detected = Some((lang.to_string(), result.language_probability));
                    }
                }
                if transcript.is_none() && result.valid {
                    let cleaned = result.text.trim();
                    if is_plausible_transcript(cleaned) {
                        transcript = Some(cleaned.to_string());
                        transcript_source = Some("auto".to_string());
                    } else if !cleaned.is_empty() {
                        tracing::warn!(
                            transcript = %cleaned,
                            "Discarding implausible auto-transcript for cloned reference audio"
                        );
                    }
                }
            }
        }
    }

    let (language, language_source, language_probability) = resolve_clone_language(
        requested,
        audio_detected
            .as_ref()
            .map(|(lang, prob)| (lang.as_str(), *prob)),
        transcript.as_deref(),
    );
    CloneReferencePrep {
        language,
        language_source: language_source.to_string(),
        language_probability,
        transcript,
        transcript_source,
    }
}

/// Minimum confidence for a Latin-script text detector result to override a
/// mismatched profile language. `lang_detect::detect_language` already returns
/// `None` for ambiguous/short input; this extra floor keeps that contract
/// explicit if its scoring changes.
const MIN_TEXT_TARGET_LANGUAGE_CONFIDENCE: f32 = 0.60;

/// Whether `lang` is an exact language ID from the bundled 646-language
/// catalog (case/underscore normalized on lookup).
fn is_catalog_language_id(lang: &str) -> bool {
    static CATALOG_IDS: OnceLock<std::collections::HashSet<&'static str>> = OnceLock::new();
    let ids = CATALOG_IDS.get_or_init(|| {
        LANGUAGE_CATALOG_TSV
            .lines()
            .skip(1)
            .filter_map(|line| {
                let id = line.split('\t').next()?.trim();
                if id.is_empty() {
                    None
                } else {
                    Some(id)
                }
            })
            .collect()
    });
    let lower = lang.trim().replace('_', "-").to_ascii_lowercase();
    ids.contains(lower.as_str())
}

/// Normalize a cloned-synthesis target language without collapsing distinct
/// catalog IDs that the generic macro map aliases.
///
/// `normalize_language_code` intentionally maps ISO macrocodes such as `arb`
/// and `no` to BCP-47 bases for Edge-TTS/ASR. OmniVoice, however, has separate
/// catalog entries for Arabic dialects and Norwegian, so collapsing them to
/// `ar`/`nb` makes distinct requests produce identical conditioning. Preserve
/// exact catalog IDs (and catalog base IDs whose macro map would change them)
/// for cloned targets, e.g. `acm` stays `acm`, `no` stays `no`.
pub fn normalize_cloned_target_language(lang: &str) -> String {
    let trimmed = lang.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("AUTO") {
        return "en-US".to_string();
    }
    let lower = trimmed.replace('_', "-").to_ascii_lowercase();
    if is_catalog_language_id(&lower) {
        return lower;
    }
    let normalized = normalize_language_code(trimmed);
    if let Some(primary) = lower.split('-').next() {
        if !primary.is_empty() && is_catalog_language_id(primary) {
            let normalized_base = normalized.split('-').next().unwrap_or("");
            if normalized_base != primary {
                return primary.to_string();
            }
        }
    }
    normalized
}

/// Resolve the target synthesis language for a cloned-voice request.
///
/// Explicit request language wins, then text evidence, then the profile
/// language. A profile language must not override an unmistakable non-Latin
/// script in the text: cloning an English voice and asking it to speak
/// Malayalam/Japanese/Arabic without an explicit `language` must target that
/// script's language, not force English-accented decoding. For Latin-script
/// text, a confident different language also overrides a mismatched profile
/// (for example an English-cloned voice speaking a full German sentence).
/// Matching regional variants are preserved (`en-GB` stays `en-GB` for
/// English text), and short/ambiguous text keeps the profile language. When
/// both are unset/AUTO, infer from the text instead of forcing en-US.
fn resolve_cloned_target_language(request: &ClonedSynthesisRequest) -> String {
    let explicit_language = request
        .language
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"));
    if let Some(lang) = explicit_language {
        return normalize_cloned_target_language(lang);
    }
    let script = detect_script_lang(&request.text);
    let profile_language = request.profile.language.trim();
    if !profile_language.is_empty() && !profile_language.eq_ignore_ascii_case("AUTO") {
        let normalized_profile = normalize_cloned_target_language(profile_language);
        let profile_for_matching = normalize_language_code(profile_language);
        let profile_base = profile_for_matching.split('-').next().unwrap_or("");
        if !script.is_empty() {
            if language_matches_script(profile_base, script) {
                return normalized_profile;
            }
            return normalize_detected_language_code(script);
        }
        // Latin script (or text with no detectable script): let a confident
        // language classifier catch cross-lingual text against a mismatched
        // profile. Same-language text keeps the profile's regional variant.
        if let Some(detected) = crate::lang_detect::detect_language(&request.text) {
            if detected.confidence >= MIN_TEXT_TARGET_LANGUAGE_CONFIDENCE {
                let normalized_detected = normalize_detected_language_code(detected.code);
                let detected_base = normalized_detected.split('-').next().unwrap_or("");
                if !detected_base.is_empty() && detected_base != profile_base {
                    return normalized_detected;
                }
            }
        }
        return normalized_profile;
    }
    if !script.is_empty() {
        return normalize_detected_language_code(script);
    }
    if let Some(detected) = crate::lang_detect::detect_language(&request.text) {
        return normalize_detected_language_code(detected.code);
    }
    "en-US".to_string()
}

/// Whether a language's primary code is normally written in `script`
/// (as returned by [`detect_script_lang`]). Used to decide if a stored voice
/// profile language actually suits the requested text.
fn language_matches_script(language_base: &str, script: &str) -> bool {
    match script {
        "ml" => matches!(language_base, "ml"),
        // Devanagari is shared by Hindi, Marathi, Nepali, Sanskrit, etc.
        "hi" => matches!(language_base, "hi" | "mr" | "ne" | "sa"),
        "ta" => matches!(language_base, "ta"),
        "te" => matches!(language_base, "te"),
        "kn" => matches!(language_base, "kn"),
        // Assamese uses the Bengali script.
        "bn" => matches!(language_base, "bn" | "as"),
        "gu" => matches!(language_base, "gu"),
        "pa" => matches!(language_base, "pa"),
        "or" => matches!(language_base, "or"),
        // Arabic script is shared by Arabic, Persian, Urdu, Pashto, Sindhi, Kurdish.
        "ar" => matches!(language_base, "ar" | "fa" | "ur" | "ps" | "sd" | "ku"),
        "ja" => matches!(language_base, "ja"),
        "zh" => matches!(language_base, "zh"),
        "ko" => matches!(language_base, "ko"),
        "si" => matches!(language_base, "si"),
        "km" => matches!(language_base, "km"),
        "lo" => matches!(language_base, "lo"),
        "my" => matches!(language_base, "my"),
        // Cyrillic script is shared across Slavic and Turkic languages.
        "ru" => matches!(
            language_base,
            "ru" | "uk" | "be" | "bg" | "sr" | "mk" | "kk" | "ky" | "tg" | "mn" | "ba" | "tt"
        ),
        "el" => matches!(language_base, "el"),
        "he" => matches!(language_base, "he" | "yi"),
        "th" => matches!(language_base, "th"),
        "ka" => matches!(language_base, "ka"),
        "hy" => matches!(language_base, "hy"),
        "am" => matches!(language_base, "am" | "ti"),
        _ => true,
    }
}

/// Detect which Unicode script block dominates the text.
/// Returns a BCP-47 script-based language code or empty string if Latin/unknown.
pub fn detect_script_lang(text: &str) -> &'static str {
    let mut counts = [0u32; 24];
    // 0=ml, 1=hi, 2=ta, 3=te, 4=kn, 5=bn, 6=gu, 7=pa,
    // 8=ar, 9=ja, 10=zh, 11=ko, 12=si, 13=km, 14=lo, 15=my,
    // 16=ru(Cyrillic), 17=el(Greek), 18=he(Hebrew), 19=th(Thai),
    // 20=ka(Georgian), 21=hy(Armenian), 22=am(Ethiopic), 23=or(Odia)
    for c in text.chars() {
        let cp = c as u32;
        match cp {
            0x0D00..=0x0D7F => counts[0] += 1,
            0x0900..=0x097F => counts[1] += 1,
            0x0B80..=0x0BFF => counts[2] += 1,
            0x0C00..=0x0C7F => counts[3] += 1,
            0x0C80..=0x0CFF => counts[4] += 1,
            0x0980..=0x09FF => counts[5] += 1,
            0x0A80..=0x0AFF => counts[6] += 1,
            0x0A00..=0x0A7F => counts[7] += 1,
            0x0600..=0x06FF | 0x0750..=0x077F | 0xFB50..=0xFDFF => counts[8] += 1,
            0x3040..=0x30FF | 0x31F0..=0x31FF => counts[9] += 1,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF => counts[10] += 1,
            0xAC00..=0xD7A3 | 0x1100..=0x11FF => counts[11] += 1,
            0x0D80..=0x0DFF => counts[12] += 1,
            0x1780..=0x17FF => counts[13] += 1,
            0x0E80..=0x0EFF => counts[14] += 1,
            0x1000..=0x109F => counts[15] += 1,
            0x0400..=0x04FF => counts[16] += 1,
            0x0370..=0x03FF => counts[17] += 1,
            0x0590..=0x05FF => counts[18] += 1,
            0x0E00..=0x0E7F => counts[19] += 1,
            0x10A0..=0x10FF => counts[20] += 1,
            0x0530..=0x058F => counts[21] += 1,
            0x1200..=0x137F => counts[22] += 1,
            0x0B00..=0x0B7F => counts[23] += 1,
            _ => {}
        }
    }
    let max_idx = counts
        .iter()
        .enumerate()
        .max_by_key(|(_, &v)| v)
        .map(|(i, _)| i)
        .unwrap_or(0);
    if counts[max_idx] == 0 {
        return "";
    }
    match max_idx {
        0 => "ml",
        1 => "hi",
        2 => "ta",
        3 => "te",
        4 => "kn",
        5 => "bn",
        6 => "gu",
        7 => "pa",
        8 => "ar",
        9 => "ja",
        10 => "zh",
        11 => "ko",
        12 => "si",
        13 => "km",
        14 => "lo",
        15 => "my",
        16 => "ru",
        17 => "el",
        18 => "he",
        19 => "th",
        20 => "ka",
        21 => "hy",
        22 => "am",
        23 => "or",
        _ => "",
    }
}

fn resolve_cloned_profile_gender(explicit: Option<&Gender>, f0_mean_hz: Option<f32>) -> Gender {
    match explicit {
        Some(Gender::Male) => Gender::Male,
        Some(Gender::Female) => Gender::Female,
        Some(Gender::Neutral) | None => match f0_mean_hz {
            Some(f0) if f0 > 0.0 && f0 < 165.0 => Gender::Male,
            _ => Gender::Female,
        },
    }
}

/// Resolve the best-matching Edge-TTS base voice for a given speaker gender + language tag.
///
/// Resolution priority:
/// 1. Script detection from text (non-Latin scripts only).
/// 2. Exact BCP-47 locale match in `EDGE_TTS_LANG_TABLE` (e.g. `en-GB`).
/// 3. Language-prefix match (e.g. `ar-` matches `ar-SA` as first entry).
/// 4. English fallback.
pub fn resolve_cross_lingual_base_voice(
    gender: Option<&Gender>,
    text: &str,
    profile_lang: &str,
) -> &'static str {
    let is_male = matches!(gender, Some(Gender::Male));
    let pick = |male: &'static str, female: &'static str| {
        if is_male {
            male
        } else {
            female
        }
    };

    // 1. Script detection — non-Latin scripts short-circuit the profile tag entirely.
    //    e.g. Malayalam text with profile_lang="en-US" must still return an ml-* voice.
    let script_lang = if !text.trim().is_empty() {
        detect_script_lang(text)
    } else {
        ""
    };

    if !script_lang.is_empty() {
        // Script was detected: search by script prefix first.
        let script_prefix = script_lang.split('-').next().unwrap_or(script_lang);
        for &(bcp47, male, female) in EDGE_TTS_LANG_TABLE {
            if bcp47.starts_with(script_prefix) {
                return pick(male, female);
            }
        }
    }

    let normalized = normalize_language_code(profile_lang);
    let prefix = normalized.split('-').next().unwrap_or(&normalized);

    // Edge-TTS Malayalam voices glitch badly on pure Latin/English text, so route
    // Latin-only text targeted at a Malayalam profile through Indian-English voices.
    if prefix.eq_ignore_ascii_case("ml") && text.chars().any(|c| c.is_ascii_alphabetic()) {
        return pick("en-IN-PrabhatNeural", "en-IN-NeerjaNeural");
    }

    // 2. Exact locale match (e.g. "en-GB", "fr-CA", "pt-BR", "pt-PT") — only reached for Latin/undetected scripts.
    for &(bcp47, male, female) in EDGE_TTS_LANG_TABLE {
        if profile_lang.eq_ignore_ascii_case(bcp47) || normalized.eq_ignore_ascii_case(bcp47) {
            return pick(male, female);
        }
    }

    // 3. Language-prefix match on normalized language code (e.g. "arb"->"ar" matches "ar-SA")
    for &(bcp47, male, female) in EDGE_TTS_LANG_TABLE {
        if bcp47.starts_with(prefix) && !prefix.is_empty() {
            return pick(male, female);
        }
    }

    // 4. English fallback
    pick("en-US-GuyNeural", "en-US-AriaNeural")
}

/// Auto-discover a local neural sidecar on the well-known ports.
///
/// Unit tests must stay hermetic: a developer running the app with a live sidecar
/// on port 9000 used to leak that server into engine tests (fake reference audio
/// was rejected by the real OmniVoice worker). Explicit `VOXFORGE_*_URL` env vars
/// and `with_endpoint` still work under test.
#[cfg(not(test))]
fn auto_detected_sidecar_url() -> Option<String> {
    for port in [9000u16, 8880, 9880, 8000, 5000] {
        if auto_detect_local_port(port) {
            return Some(format!("http://127.0.0.1:{port}"));
        }
    }
    None
}

#[cfg(test)]
fn auto_detected_sidecar_url() -> Option<String> {
    None
}

#[cfg(not(test))]
fn auto_detect_local_port(port: u16) -> bool {
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(15)).is_ok()
}

/// Parse a configured sidecar base URL. Blank values and explicit disable
/// sentinels (`off`, `none`, `disabled`) resolve to `None` instead of being
/// used as literal endpoints.
fn parse_sidecar_endpoint(raw: &str) -> Option<String> {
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
fn explicit_sidecar_config() -> Option<Option<String>> {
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
fn transcription_sidecar_base_url_with_autodetect(auto_detect: bool) -> Option<String> {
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

fn sidecar_transcribe_payload(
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

    match client.post(&endpoint).json(&payload).send().await {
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

#[cfg(test)]
mod tests {
    use super::*;
    use voxforge_core::models::AudioContainerFormat;

    struct MockSidecar {
        base_url: String,
        handle: tokio::task::JoinHandle<()>,
    }

    impl MockSidecar {
        fn endpoint(&self) -> String {
            format!("{}/synthesize", self.base_url)
        }
    }

    impl Drop for MockSidecar {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    /// Hermetic loopback sidecar for cloning-mode tests. Serves `health_status`
    /// and `health_body` on every GET, and when `wav` is Some serves a WAV on
    /// POST with the supplied sidecar metadata headers.
    async fn spawn_mock_sidecar(
        health_status: u16,
        health_body: &'static str,
        wav: Option<Vec<u8>>,
    ) -> MockSidecar {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    match socket.read(&mut chunk).await {
                        Ok(0) | Err(_) => break None,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                break Some(pos + 4);
                            }
                        }
                    }
                };
                let Some(header_end) = header_end else {
                    continue;
                };
                let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let content_length = head
                    .lines()
                    .find_map(|line| {
                        let lower = line.to_ascii_lowercase();
                        lower
                            .strip_prefix("content-length:")
                            .and_then(|v| v.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                while buf.len() < header_end + content_length {
                    match socket.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let is_get = head.starts_with("GET ");
                let (status_line, headers, body): (&str, String, Vec<u8>) = if is_get {
                    (
                        if health_status == 200 {
                            "HTTP/1.1 200 OK"
                        } else {
                            "HTTP/1.1 503 Service Unavailable"
                        },
                        "Content-Type: application/json\r\n".to_string(),
                        health_body.as_bytes().to_vec(),
                    )
                } else if let Some(ref wav_bytes) = wav {
                    (
                        "HTTP/1.1 200 OK",
                        "Content-Type: audio/wav\r\n\
                         X-VoxForge-Backend: omnivoice\r\n\
                         X-VoxForge-Device: cpu\r\n\
                         X-VoxForge-Transcript-Source: auto\r\n\
                         X-VoxForge-Warnings: prompt cache miss | transcript reviewed\r\n"
                            .to_string(),
                        wav_bytes.clone(),
                    )
                } else {
                    (
                        "HTTP/1.1 503 Service Unavailable",
                        "Content-Type: application/json\r\n".to_string(),
                        br#"{"error":"synth unavailable"}"#.to_vec(),
                    )
                };
                let response_head = format!(
                    "{status_line}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(response_head.as_bytes()).await;
                let _ = socket.write_all(&body).await;
                let _ = socket.shutdown().await;
            }
        });
        MockSidecar {
            base_url: format!("http://{addr}"),
            handle,
        }
    }

    fn valid_clone_pcm() -> Vec<i16> {
        (0..2400)
            .map(|i| (((i % 100) * 120) - 5000) as i16)
            .collect()
    }

    fn clone_request_for_tests(pcm: &[i16], allow_tone_match: bool) -> CloneVoiceRequest {
        let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        CloneVoiceRequest {
            name: "Mode Test Speaker".to_string(),
            engine_id: "qwen3-tts".to_string(),
            reference_audio_base64: Some(hex::encode(bytes)),
            reference_audio_path: None,
            reference_audio_url: None,
            reference_transcript: Some("Mode test reference sentence.".to_string()),
            additional_reference_audio_base64: vec![],
            language: "en-US".to_string(),
            description: None,
            gender: Some(Gender::Female),
            metadata: HashMap::new(),
            allow_tone_match,
        }
    }

    fn synth_request_for_profile(
        profile: VoiceProfile,
        allow_tone_match: bool,
    ) -> ClonedSynthesisRequest {
        ClonedSynthesisRequest {
            text: "Testing honest backend metadata.".to_string(),
            profile,
            speed: 1.0,
            pitch: 0.0,
            format: AudioContainerFormat::Wav,
            language: None,
            instruct: None,
            num_step: None,
            seed: None,
            precision: None,
            preprocess_prompt: None,
            split_sentences: None,
            sentence_pause_ms: None,
            isolate_vocals: None,
            mastering: None,
            mastering_profile: None,
            allow_tone_match,
        }
    }

    #[tokio::test]
    async fn test_engine_display_name_preserves_legacy_id_and_voice_ids() {
        let engine = Qwen3TtsEngine::default();
        assert_eq!(engine.id(), "qwen3-tts");
        assert_eq!(engine.name(), "VoxForge Studio Engine");
        let voices = engine.voices().await.unwrap();
        let conversational = voices
            .iter()
            .find(|v| v.id == "qwen3-female-conversational")
            .expect("legacy conversational voice id must remain stable");
        assert_eq!(conversational.name, "VoxForge Conversational Female");
        let narrator = voices
            .iter()
            .find(|v| v.id == "qwen3-male-narrator")
            .expect("legacy narrator voice id must remain stable");
        assert_eq!(narrator.name, "VoxForge Studio Narrator");
    }

    #[tokio::test]
    async fn test_clone_voice_fails_closed_without_sidecar_or_opt_in() {
        let engine = Qwen3TtsEngine::default();
        let req = clone_request_for_tests(&valid_clone_pcm(), false);
        let err = engine
            .clone_voice(&req)
            .await
            .expect_err("cloning must fail closed without a ready sidecar");
        let message = err.to_string();
        assert!(
            message.contains("allow_tone_match"),
            "error must explain the explicit opt-in: {message}"
        );
        assert!(
            message.contains("neural sidecar"),
            "error must name the missing neural sidecar: {message}"
        );
    }

    #[tokio::test]
    async fn test_clone_voice_tone_match_opt_in_marks_profile_honestly() {
        let engine = Qwen3TtsEngine::default();
        let mut req = clone_request_for_tests(&valid_clone_pcm(), true);
        req.metadata
            .insert("cloning_mode".to_string(), "neural-sidecar".to_string());
        let profile = engine
            .clone_voice(&req)
            .await
            .expect("explicit Tone Match opt-in must succeed without a sidecar");
        assert_eq!(
            profile.metadata.get("cloning_mode").map(String::as_str),
            Some("tone-match"),
            "caller metadata must not overwrite the authoritative mode"
        );
        assert_eq!(
            profile.metadata.get("zero_shot").map(String::as_str),
            Some("false")
        );
        assert_eq!(
            profile.metadata.get("cloning_backend").map(String::as_str),
            Some("local-dsp")
        );
        assert!(profile
            .metadata
            .get("cloning_warning")
            .is_some_and(|w| w.contains("non-neural Tone Match")));
        let capabilities = profile.clone_capabilities.unwrap_or_default();
        assert!(capabilities.iter().any(|c| c == "tone-match"));
        assert!(!capabilities.iter().any(|c| c == "zero-shot"));
    }

    #[tokio::test]
    async fn test_dead_sidecar_fails_closed_and_opt_in_resolves_tone_match() {
        let engine = Qwen3TtsEngine::default().with_endpoint("http://127.0.0.1:1");
        let req = clone_request_for_tests(&valid_clone_pcm(), false);
        assert!(
            engine.clone_voice(&req).await.is_err(),
            "unreachable sidecar must fail closed without opt-in"
        );
        let resolution = engine
            .resolve_cloning_mode(true)
            .await
            .expect("explicit opt-in must resolve to Tone Match when sidecar is dead");
        assert_eq!(resolution.mode, "tone-match");
        assert!(resolution
            .warning
            .as_deref()
            .is_some_and(|w| w.contains("non-neural Tone Match")));

        let profile = engine
            .clone_voice(&clone_request_for_tests(&valid_clone_pcm(), true))
            .await
            .expect("Tone Match opt-in must still create a profile when sidecar is dead");
        assert_eq!(
            profile.metadata.get("cloning_mode").map(String::as_str),
            Some("tone-match")
        );
        assert!(profile
            .metadata
            .get("cloning_warning")
            .is_some_and(|w| w.contains("unavailable")));
    }

    #[tokio::test]
    async fn test_sidecar_not_ready_or_not_cloning_capable_fails_closed() {
        let not_ready = spawn_mock_sidecar(
            503,
            r#"{"status":"starting","ready":false,"backend":"omnivoice","cloning_capable":false,"error":"loading weights"}"#,
            None,
        )
        .await;
        let engine = Qwen3TtsEngine::default().with_endpoint(not_ready.endpoint());
        let req = clone_request_for_tests(&valid_clone_pcm(), false);
        let err = engine
            .clone_voice(&req)
            .await
            .expect_err("ready=false sidecar must fail closed");
        assert!(err.to_string().contains("not ready"), "got: {err}");
        let tone_match = engine
            .clone_voice(&clone_request_for_tests(&valid_clone_pcm(), true))
            .await
            .expect("explicit opt-in may use Tone Match when sidecar is not ready");
        assert!(tone_match
            .metadata
            .get("cloning_warning")
            .is_some_and(|w| w.contains("not ready")));

        let non_cloning = spawn_mock_sidecar(
            200,
            r#"{"status":"ready","ready":true,"backend":"kokoro","cloning_capable":false,"device":"cpu"}"#,
            None,
        )
        .await;
        let engine = Qwen3TtsEngine::default().with_endpoint(non_cloning.endpoint());
        let err = engine
            .clone_voice(&req)
            .await
            .expect_err("non-cloning sidecar must fail closed");
        assert!(
            err.to_string().contains("not cloning-capable"),
            "got: {err}"
        );
    }

    #[tokio::test]
    async fn test_neural_sidecar_synthesis_returns_backend_metadata() {
        let pcm: Vec<i16> = (0..2400).map(|i| ((i % 200) - 100) as i16 * 80).collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
        let mock = spawn_mock_sidecar(
            200,
            r#"{"status":"ready","ready":true,"backend":"omnivoice","cloning_capable":true,"device":"cpu"}"#,
            Some(wav),
        )
        .await;
        let engine = Qwen3TtsEngine::default().with_endpoint(mock.endpoint());
        let profile = engine
            .clone_voice(&clone_request_for_tests(&valid_clone_pcm(), false))
            .await
            .expect("ready cloning sidecar must allow clone_voice");
        assert_eq!(
            profile.metadata.get("cloning_mode").map(String::as_str),
            Some("neural-sidecar")
        );
        assert_eq!(
            profile.metadata.get("zero_shot").map(String::as_str),
            Some("true")
        );
        assert_eq!(
            profile.metadata.get("cloning_backend").map(String::as_str),
            Some("omnivoice")
        );
        assert_eq!(
            profile.metadata.get("cloning_device").map(String::as_str),
            Some("cpu")
        );

        let (chunk, _, meta) = engine
            .synthesize_cloned_hq_with_meta(&synth_request_for_profile(profile, false))
            .await
            .expect("mock neural sidecar synthesis must succeed");
        assert!(!chunk.pcm_data.is_empty());
        assert_eq!(meta.backend.as_deref(), Some("omnivoice"));
        assert_eq!(meta.device.as_deref(), Some("cpu"));
        assert_eq!(meta.transcript_source.as_deref(), Some("auto"));
        assert_eq!(
            meta.warnings,
            vec!["prompt cache miss", "transcript reviewed"]
        );
        assert!(meta
            .warnings
            .iter()
            .all(|w| !w.contains("non-neural Tone Match")));
    }

    #[tokio::test]
    async fn test_qwen3_cloning_and_synthesis() {
        let engine = Qwen3TtsEngine::default();
        assert!(engine.supports_cloning());

        let fake_pcm: Vec<i16> = (0..2400).map(|i| ((i % 100) * 100) as i16).collect();
        let bytes: Vec<u8> = fake_pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        let b64 = hex::encode(bytes);

        let req = CloneVoiceRequest {
            name: "Sample Speaker".to_string(),
            engine_id: "qwen3-tts".to_string(),
            reference_audio_base64: Some(b64),
            reference_audio_path: None,
            reference_audio_url: None,
            reference_transcript: Some("Sample speaker reference sentence.".to_string()),
            additional_reference_audio_base64: vec![],
            language: "en-US".to_string(),
            description: Some("Custom cloned speaker".to_string()),
            gender: Some(Gender::Female),
            metadata: HashMap::new(),
            allow_tone_match: true,
        };

        let profile = engine
            .clone_voice(&req)
            .await
            .expect("Cloning must succeed");
        assert_eq!(profile.name, "Sample Speaker");
        assert!(profile.embedding.is_some());
        assert_eq!(profile.embedding.as_ref().unwrap().len(), 512);

        let synth_req = ClonedSynthesisRequest {
            text: "Testing cloned synthesis output with Qwen3-TTS".to_string(),
            profile,
            speed: 1.0,
            pitch: 0.0,
            format: AudioContainerFormat::Wav,
            language: None,
            instruct: None,
            num_step: None,
            seed: None,
            precision: None,
            preprocess_prompt: None,
            split_sentences: None,
            sentence_pause_ms: None,
            isolate_vocals: None,
            mastering: None,
            mastering_profile: None,
            allow_tone_match: true,
        };

        match engine.synthesize_cloned(&synth_req).await {
            Ok(chunk) => {
                assert_eq!(chunk.sample_rate, 24000);
                assert!(!chunk.pcm_data.is_empty());
            }
            Err(e) => {
                let err_str = e.to_string();
                assert!(
                    err_str.contains("No such host is known")
                        || err_str.contains("failed to lookup address")
                        || err_str.contains("Connect")
                        || err_str.contains("timeout")
                        || err_str.contains("timed out")
                        || err_str.contains("Edge TTS WebSocket error"),
                    "Unexpected synthesis error: {err_str}"
                );
            }
        }
    }

    fn clone_request_from_pcm(pcm: &[i16]) -> CloneVoiceRequest {
        let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        CloneVoiceRequest {
            name: "Guard Speaker".to_string(),
            engine_id: "qwen3-tts".to_string(),
            reference_audio_base64: Some(hex::encode(bytes)),
            reference_audio_path: None,
            reference_audio_url: None,
            reference_transcript: None,
            additional_reference_audio_base64: vec![],
            language: "en-US".to_string(),
            description: None,
            gender: None,
            metadata: HashMap::new(),
            allow_tone_match: false,
        }
    }

    #[tokio::test]
    async fn test_clone_voice_rejects_too_short_reference() {
        // A 50 ms reference cannot yield a real handcrafted acoustic feature vector; cloning used to
        // succeed and store an all-zero embedding instead.
        let engine = Qwen3TtsEngine::default();
        let pcm: Vec<i16> = (0..1200).map(|i| ((i % 100) * 100 - 5000) as i16).collect();
        let err = engine
            .clone_voice(&clone_request_from_pcm(&pcm))
            .await
            .expect_err("too-short reference audio must be rejected");
        assert!(
            matches!(err, VoxForgeError::Config(_)),
            "expected Config error, got {err:?}"
        );
        assert!(err.to_string().contains("too short"), "got: {err}");
    }

    #[tokio::test]
    async fn test_clone_voice_rejects_digital_silence() {
        // Two seconds of pure zeros is long enough by sample count but carries no
        // speaker information; it must not become a stored profile.
        let engine = Qwen3TtsEngine::default();
        let pcm: Vec<i16> = vec![0; 48_000];
        let err = engine
            .clone_voice(&clone_request_from_pcm(&pcm))
            .await
            .expect_err("digital silence must be rejected");
        assert!(
            matches!(err, VoxForgeError::Config(_)),
            "expected Config error, got {err:?}"
        );
        assert!(err.to_string().contains("silence"), "got: {err}");
    }

    #[test]
    fn test_resolve_cross_lingual_base_voice() {
        // Malayalam text with male gender -> ml-IN-MidhunNeural
        let ml_voice_male =
            resolve_cross_lingual_base_voice(Some(&Gender::Male), "നമസ്കാരം സുഖമാണോ", "en-US");
        assert_eq!(ml_voice_male, "ml-IN-MidhunNeural");

        // Malayalam text with female gender -> ml-IN-SobhanaNeural
        let ml_voice_female =
            resolve_cross_lingual_base_voice(Some(&Gender::Female), "നമസ്കാരം", "en-US");
        assert_eq!(ml_voice_female, "ml-IN-SobhanaNeural");

        // Hindi text -> hi-IN-SwaraNeural
        let hi_voice =
            resolve_cross_lingual_base_voice(Some(&Gender::Female), "नमस्ते भारत", "en-US");
        assert_eq!(hi_voice, "hi-IN-SwaraNeural");

        // German profile language -> de-DE-KatjaNeural
        let de_voice =
            resolve_cross_lingual_base_voice(Some(&Gender::Female), "Guten Morgen", "de-DE");
        assert_eq!(de_voice, "de-DE-KatjaNeural");

        // English text with male gender -> en-US-GuyNeural
        let en_voice =
            resolve_cross_lingual_base_voice(Some(&Gender::Male), "Hello world", "en-US");
        assert_eq!(en_voice, "en-US-GuyNeural");

        // ISO 639-3 macrolanguage codes & expanded scripts
        assert_eq!(normalize_language_code("arb"), "ar");
        assert!(is_valid_language_code("en"));
        assert!(is_valid_language_code("en-US"));
        assert!(is_valid_language_code("ml_IN"));
        assert!(is_valid_language_code("zh-CN-liaoning"));
        assert!(is_valid_language_code("AUTO"));
        assert!(is_valid_language_code("Portuguese (Brazil)"));
        assert!(!is_valid_language_code("not-a-lang"));
        assert!(!is_valid_language_code("english please"));
        assert!(!is_valid_language_code("-en"));
        assert!(!is_valid_language_code("en-"));
        assert!(!is_valid_language_code("x1"));
        assert_eq!(normalize_language_code("arb"), "ar");
        assert_eq!(normalize_language_code("mal"), "ml");
        assert_eq!(normalize_language_code("ml-Latn"), "ml");
        assert_eq!(normalize_language_code("Portuguese (Brazil)"), "pt-BR");
        assert_eq!(
            resolve_cross_lingual_base_voice(Some(&Gender::Male), "Marhaba", "arb"),
            "ar-SA-HamedNeural"
        );
        assert_eq!(detect_script_lang("Привет мир"), "ru");
        assert_eq!(detect_script_lang("Γεια σου"), "el");
        assert_eq!(detect_script_lang("שלום"), "he");
        assert_eq!(detect_script_lang("สวัสดี"), "th");
        assert_eq!(detect_script_lang("გამარჯობა"), "ka");
        assert_eq!(detect_script_lang("Բարև"), "hy");
        assert_eq!(detect_script_lang("ሰላም"), "am");
        assert!((nominal_base_voice_f0("ar-SA-HamedNeural") - 120.0).abs() < 1.0);
        assert!((nominal_base_voice_f0("ru-RU-DmitryNeural") - 120.0).abs() < 1.0);
        assert!((nominal_base_voice_f0("el-GR-NestorasNeural") - 120.0).abs() < 1.0);
    }

    #[test]
    fn test_is_valid_language_code_rejects_unknown_primary_subtags() {
        // Syntactically BCP-47 shaped but not a real supported language.
        assert!(!is_valid_language_code("zz_INVALID"));
        assert!(!is_valid_language_code("xx-XX"));
        // Supported catalog/Edge/alias codes still validate.
        for code in [
            "en",
            "en-US",
            "ml-IN",
            "or-IN",
            "ory",
            "pa-IN",
            "ru-RU",
            "el-GR",
            "th-TH",
            "hy-AM",
            "zh-CN-liaoning",
            "arb",
            "fil",
            "yue",
        ] {
            assert!(is_valid_language_code(code), "{code}");
        }
        for line in LANGUAGE_CATALOG_TSV.lines().skip(1) {
            if let Some(id) = line.split('\t').next() {
                let id = id.trim();
                assert!(is_valid_language_code(id), "catalog id {id}");
            }
        }
    }

    #[test]
    fn test_normalize_detected_language_code_maps_bare_whisper_codes() {
        assert_eq!(normalize_detected_language_code("en"), "en-US");
        assert_eq!(normalize_detected_language_code("ml"), "ml-IN");
        assert_eq!(normalize_detected_language_code("hi"), "hi-IN");
        assert_eq!(normalize_detected_language_code("zh"), "zh-CN");
        assert_eq!(normalize_detected_language_code("ml-IN"), "ml-IN");
        assert_eq!(normalize_detected_language_code("en-GB"), "en-GB");
        assert_eq!(normalize_detected_language_code("ind"), "id-ID");
        assert_eq!(normalize_detected_language_code("aeb"), "ar-SA");
        assert_eq!(normalize_detected_language_code("wuu"), "zh-CN");
        assert_eq!(normalize_detected_language_code("jw"), "jv-ID");
        assert_eq!(normalize_detected_language_code("tl"), "fil-PH");
        assert_eq!(normalize_detected_language_code("no"), "nb-NO");
        assert_eq!(normalize_detected_language_code("yue"), "yue-CN");
        assert_eq!(normalize_detected_language_code("be"), "be-BY");
        assert_eq!(normalize_detected_language_code("hy"), "hy-AM");
    }

    #[test]
    fn test_language_matrix_edge_table_scripts_and_detection_parity() {
        let mut seen = std::collections::HashSet::new();
        for &(locale, male, female) in EDGE_TTS_LANG_TABLE {
            assert!(
                seen.insert(locale),
                "duplicate locale in EDGE_TTS_LANG_TABLE: {locale}"
            );
            assert!(!male.is_empty() && !female.is_empty());
            let base = locale.split('-').next().unwrap_or(locale);
            let detected = normalize_detected_language_code(base);
            assert!(
                EDGE_TTS_LANG_TABLE.iter().any(|&(l, _, _)| l == detected),
                "detected language {detected} for base {base} is missing from EDGE_TTS_LANG_TABLE"
            );
            assert_eq!(
                resolve_cross_lingual_base_voice(Some(&Gender::Male), "", locale),
                male,
                "male voice resolution mismatch for {locale}"
            );
            assert_eq!(
                resolve_cross_lingual_base_voice(Some(&Gender::Female), "", locale),
                female,
                "female voice resolution mismatch for {locale}"
            );
        }
        assert_eq!(seen.len(), 151);

        let script_samples = [
            ("നമസ്കാരം", "ml"),
            ("नमस्ते", "hi"),
            ("வணக்கம்", "ta"),
            ("నమస్కారం", "te"),
            ("ನಮಸ್ಕಾರ", "kn"),
            ("নমস্কার", "bn"),
            ("નમસ્તે", "gu"),
            ("ਸਤ ਸ੍ਰੀ ਅਕਾਲ", "pa"),
            ("ନମସ୍କାର", "or"),
            ("ආයුබෝවන්", "si"),
            ("مرحبا", "ar"),
            ("Привет", "ru"),
            ("こんにちは", "ja"),
            ("你好", "zh"),
            ("안녕하세요", "ko"),
            ("Γεια σου", "el"),
            ("שלום", "he"),
            ("สวัสดี", "th"),
            ("ສະບາຍດີ", "lo"),
            ("မင်္ဂလာပါ", "my"),
            ("សួស្តី", "km"),
            ("გამარჯობა", "ka"),
            ("Բարև", "hy"),
            ("ሰላም", "am"),
        ];
        for (sample, expected) in script_samples {
            let detected = detect_script_lang(sample);
            assert_eq!(detected, expected, "script detection failed for {sample}");
            let locale = normalize_detected_language_code(detected);
            assert!(
                EDGE_TTS_LANG_TABLE.iter().any(|&(l, _, _)| l == locale),
                "script language {detected} resolved to unsupported locale {locale}"
            );
        }
    }

    #[test]
    fn test_all_catalog_and_edge_locales_validate_and_route() {
        let catalog_rows: Vec<(&str, &str)> = LANGUAGE_CATALOG_TSV
            .lines()
            .skip(1)
            .filter_map(|line| {
                let mut cols = line.split('\t');
                let id = cols.next()?.trim();
                let _name = cols.next()?;
                let iso = cols.next().unwrap_or("").trim();
                if id.is_empty() {
                    None
                } else {
                    Some((id, iso))
                }
            })
            .collect();
        assert_eq!(catalog_rows.len(), 646, "catalog row count changed");
        let unique_ids: std::collections::HashSet<&str> =
            catalog_rows.iter().map(|(id, _)| *id).collect();
        assert_eq!(unique_ids.len(), 646, "duplicate catalog language id");
        for &(id, iso) in &catalog_rows {
            assert!(is_valid_language_code(id), "catalog id rejected: {id}");
            if !iso.is_empty() {
                assert!(is_valid_language_code(iso), "catalog iso rejected: {iso}");
            }
            let normalized = normalize_language_code(id);
            assert!(
                !normalized.is_empty(),
                "catalog id normalized to empty: {id}"
            );
            assert!(
                !normalized.eq_ignore_ascii_case("AUTO"),
                "catalog id normalized to AUTO: {id}"
            );
        }

        let make_req = |profile_language: &str, request_language: Option<&str>, text: &str| {
            ClonedSynthesisRequest {
                text: text.to_string(),
                profile: voxforge_core::models::VoiceProfile {
                    id: "matrix-profile".to_string(),
                    name: "Matrix".to_string(),
                    engine_id: "qwen3-tts".to_string(),
                    description: None,
                    language: profile_language.to_string(),
                    gender: None,
                    reference_audio_path: None,
                    reference_audio_base64: None,
                    reference_transcript: None,
                    embedding: None,
                    clone_capabilities: None,
                    similarity_score: None,
                    sample_count: 1,
                    version: 1,
                    metadata: HashMap::new(),
                    created_at: Utc::now(),
                    refined_at: None,
                },
                speed: 1.0,
                pitch: 0.0,
                format: AudioContainerFormat::Wav,
                language: request_language.map(str::to_string),
                instruct: None,
                num_step: None,
                seed: None,
                precision: None,
                preprocess_prompt: None,
                split_sentences: None,
                sentence_pause_ms: None,
                isolate_vocals: None,
                mastering: None,
                mastering_profile: None,
                allow_tone_match: false,
            }
        };

        for &(locale, _, _) in EDGE_TTS_LANG_TABLE {
            assert!(
                is_valid_language_code(locale),
                "edge locale rejected: {locale}"
            );
            let normalized = normalize_language_code(locale);
            assert!(
                !normalized.is_empty() && !normalized.eq_ignore_ascii_case("AUTO"),
                "edge locale normalized badly: {locale} -> {normalized}"
            );
            assert_eq!(
                resolve_cloned_target_language(&make_req(locale, Some(locale), "123")),
                normalized,
                "explicit target language mismatch for {locale}"
            );
            assert_eq!(
                resolve_cloned_target_language(&make_req(locale, None, "123")),
                normalized,
                "profile target language mismatch for {locale}"
            );
        }
    }

    #[test]
    fn test_normalize_language_code_aliases_and_macros() {
        assert_eq!(normalize_language_code("Portuguese (Brazil)"), "pt-BR");
        assert_eq!(normalize_language_code("Chinese (Simplified)"), "zh-CN");
        assert_eq!(normalize_language_code("Chinese (Traditional)"), "zh-TW");
        assert_eq!(normalize_language_code("ml-Latn"), "ml");
        assert_eq!(normalize_language_code("hi_Latn"), "hi");
        assert_eq!(normalize_language_code("zh-Hans"), "zh-CN");
        assert_eq!(normalize_language_code("zh-Hant"), "zh-TW");
        assert_eq!(normalize_language_code("ces"), "cs");
        assert_eq!(normalize_language_code("deu"), "de");
        assert_eq!(normalize_language_code("en_gb"), "en-GB");
        assert_eq!(normalize_language_code("en-HK"), "en-HK");
        assert_eq!(normalize_language_code("de-CH"), "de-CH");
        assert_eq!(normalize_language_code("jw"), "jv");
        assert_eq!(normalize_language_code("tl"), "fil");
        assert_eq!(normalize_language_code("no"), "nb");
        assert_eq!(normalize_language_code("nor"), "nb");
        assert_eq!(normalize_language_code("yue"), "yue");
        assert_eq!(normalize_language_code("yue-CN"), "yue-CN");
        assert_eq!(normalize_language_code("zh-HK"), "zh-HK");
        assert_eq!(normalize_language_code("zh-CN-liaoning"), "zh-CN-liaoning");
        assert_eq!(normalize_language_code("Chinese (Hong Kong)"), "zh-HK");
        assert_eq!(normalize_language_code("AUTO"), "en-US");
        assert_eq!(normalize_language_code("  "), "en-US");
    }

    #[test]
    fn test_resolve_pronunciation_language_never_returns_auto() {
        assert_eq!(
            resolve_pronunciation_language(Some("AUTO"), "നമസ്കാരം"),
            Some("ml-IN".to_string())
        );
        assert_eq!(
            resolve_pronunciation_language(Some("en-US"), "നമസ്കാരം"),
            Some("en-US".to_string())
        );
        assert_eq!(
            resolve_pronunciation_language(None, "नमस्ते दुनिया"),
            Some("hi-IN".to_string())
        );
        assert_eq!(resolve_pronunciation_language(None, "hello world"), None);
        assert_eq!(
            resolve_pronunciation_language(Some("  "), "hello world"),
            None
        );
    }

    #[test]
    fn test_sidecar_transcribe_payload_defaults_strict_and_forwards_opt_in() {
        let strict = sidecar_transcribe_payload("ZHVtbXk=", Some("te-IN"), false);
        assert_eq!(strict["language"], "te-IN");
        assert_eq!(strict["allow_language_fallback"], false);
        let fallback = sidecar_transcribe_payload("ZHVtbXk=", Some("te-IN"), true);
        assert_eq!(fallback["allow_language_fallback"], true);
        let auto = sidecar_transcribe_payload("ZHVtbXk=", None, false);
        assert!(auto["language"].is_null());
    }

    #[test]
    fn test_parse_sidecar_endpoint_handles_sentinels_and_trailing_slashes() {
        for sentinel in ["off", " OFF ", "none", "disabled", "  "] {
            assert_eq!(parse_sidecar_endpoint(sentinel), None, "{sentinel}");
        }
        assert_eq!(
            parse_sidecar_endpoint(" http://127.0.0.1:9000/ "),
            Some("http://127.0.0.1:9000".to_string())
        );
    }

    #[test]
    fn test_parse_sidecar_warnings_header_splits_and_trims() {
        assert!(parse_sidecar_warnings_header("").is_empty());
        assert_eq!(
            parse_sidecar_warnings_header(
                "auto transcript rejected: empty | reference cache miss | "
            ),
            vec!["auto transcript rejected: empty", "reference cache miss"]
        );
    }

    #[test]
    fn test_parse_sidecar_transcription_payload_validation() {
        // Malformed / empty objects are rejected outright.
        assert!(parse_sidecar_transcription_payload(&serde_json::json!({})).is_none());
        assert!(parse_sidecar_transcription_payload(&serde_json::json!("not-an-object")).is_none());

        // Missing explicit `valid` is treated as invalid, never as an empty success.
        let unvalidated = parse_sidecar_transcription_payload(&serde_json::json!({
            "text": "hello",
            "language": "en",
        }))
        .expect("has text field");
        assert!(!unvalidated.valid);
        assert!(unvalidated.segments.is_empty());

        // Valid transcript preserves language metadata and timed segments.
        let valid = parse_sidecar_transcription_payload(&serde_json::json!({
            "text": "  നമസ്കാരം  ",
            "valid": true,
            "language": "ml",
            "language_probability": 0.91,
            "duration_seconds": 2.4,
            "segments": [
                { "start": 0.2, "end": 1.4, "text": "നമസ്കാരം" },
                { "start": 1.5, "end": 0.1, "text": "  " },
            ],
        }))
        .expect("valid payload parses");
        assert!(valid.valid);
        assert_eq!(valid.text, "നമസ്കാരം");
        assert_eq!(valid.detected_language.as_deref(), Some("ml"));
        assert_eq!(valid.segments.len(), 1);
        assert_eq!(valid.segments[0].start_seconds, 0.2);
        assert_eq!(valid.segments[0].end_seconds, 1.4);

        // Valid=false suppresses any segments even if the sidecar included them.
        let invalid = parse_sidecar_transcription_payload(&serde_json::json!({
            "text": "loop loop loop",
            "valid": false,
            "language": "en",
            "segments": [{ "start": 0.0, "end": 1.0, "text": "loop loop loop" }],
        }))
        .expect("invalid payload still returns metadata");
        assert!(!invalid.valid);
        assert!(invalid.segments.is_empty());
        assert_eq!(invalid.detected_language.as_deref(), Some("en"));
    }

    #[test]
    fn test_resolve_clone_language_prefers_confident_audio_detection() {
        let (lang, source, probability) = resolve_clone_language(
            "AUTO",
            Some(("ml", Some(0.94))),
            Some("This is clearly an English transcript supplied by the caller."),
        );
        assert_eq!(lang, "ml-IN");
        assert_eq!(source, "audio-detection");
        assert_eq!(probability, Some(0.94));

        // Low-confidence audio guess falls back to the transcript text detector.
        let (lang, source, probability) = resolve_clone_language(
            "AUTO",
            Some(("ml", Some(0.20))),
            Some("This is clearly an English transcript supplied by the caller."),
        );
        assert_eq!(lang, "en-US");
        assert_eq!(source, "transcript-detection");
        assert_eq!(probability, None);

        // Explicit user choice always wins over audio detection.
        let (lang, source, _) = resolve_clone_language("en-GB", Some(("ml", Some(0.99))), None);
        assert_eq!(lang, "en-GB");
        assert_eq!(source, "explicit");

        // No evidence at all stays honestly unresolved.
        let (lang, source, _) = resolve_clone_language("AUTO", None, None);
        assert_eq!(lang, "AUTO");
        assert_eq!(source, "unresolved");
    }

    #[test]
    fn test_resolve_cross_lingual_malayalam_profile_latin_text() {
        assert_eq!(
            resolve_cross_lingual_base_voice(
                Some(&Gender::Male),
                "What are you doing for me?",
                "ml-IN"
            ),
            "en-IN-PrabhatNeural"
        );
        assert_eq!(
            resolve_cross_lingual_base_voice(
                Some(&Gender::Female),
                "What are you doing for me?",
                "ml-IN"
            ),
            "en-IN-NeerjaNeural"
        );
        assert_eq!(
            resolve_cross_lingual_base_voice(Some(&Gender::Male), "നമസ്കാരം", "ml-IN"),
            "ml-IN-MidhunNeural"
        );
    }

    #[test]
    fn test_resolve_cloned_profile_gender_honors_explicit_choice() {
        assert_eq!(
            resolve_cloned_profile_gender(Some(&Gender::Female), Some(0.0)),
            Gender::Female
        );
        assert_eq!(
            resolve_cloned_profile_gender(Some(&Gender::Female), Some(115.0)),
            Gender::Female
        );
        assert_eq!(
            resolve_cloned_profile_gender(Some(&Gender::Male), Some(215.0)),
            Gender::Male
        );
        assert_eq!(
            resolve_cloned_profile_gender(Some(&Gender::Neutral), Some(125.0)),
            Gender::Male
        );
        assert_eq!(
            resolve_cloned_profile_gender(None, Some(0.0)),
            Gender::Female
        );
    }

    #[test]
    fn test_extract_speaker_embedding_with_acoustic_preconditioning() {
        // Empty buffer returns zeros
        let empty_emb = Qwen3TtsEngine::extract_speaker_embedding(&[]);
        assert_eq!(empty_emb.len(), 512);
        assert!(empty_emb.iter().all(|&v| v == 0.0));

        // Audio with low rumble (25Hz) plus speech frequencies (400Hz)
        let sample_rate = 24000f32;
        let pcm: Vec<i16> = (0..4800)
            .map(|i| {
                let t = i as f32 / sample_rate;
                let rumble = (2.0 * std::f32::consts::PI * 25.0 * t).sin() * 8000.0;
                let voice = (2.0 * std::f32::consts::PI * 400.0 * t).sin() * 12000.0;
                (rumble + voice).round() as i16
            })
            .collect();

        let emb = Qwen3TtsEngine::extract_speaker_embedding(&pcm);
        assert_eq!(emb.len(), 512);
        assert!(emb.iter().all(|&v| v.is_finite()));
        // Embedding should have non-trivial variation
        let non_zero_count = emb.iter().filter(|&&v| v.abs() > 0.0001).count();
        assert!(non_zero_count > 400);
    }

    #[test]
    fn test_cloned_target_language_auto_resolves_from_text() {
        let make_req = |profile_language: &str, request_language: Option<&str>, text: &str| {
            ClonedSynthesisRequest {
                text: text.to_string(),
                profile: voxforge_core::models::VoiceProfile {
                    id: "auto-lang-profile".to_string(),
                    name: "Auto Lang".to_string(),
                    engine_id: "qwen3-tts".to_string(),
                    description: None,
                    language: profile_language.to_string(),
                    gender: None,
                    reference_audio_path: None,
                    reference_audio_base64: None,
                    reference_transcript: None,
                    embedding: None,
                    clone_capabilities: None,
                    similarity_score: None,
                    sample_count: 1,
                    version: 1,
                    metadata: HashMap::new(),
                    created_at: Utc::now(),
                    refined_at: None,
                },
                speed: 1.0,
                pitch: 0.0,
                format: AudioContainerFormat::Wav,
                language: request_language.map(str::to_string),
                instruct: None,
                num_step: None,
                seed: None,
                precision: None,
                preprocess_prompt: None,
                split_sentences: None,
                sentence_pause_ms: None,
                isolate_vocals: None,
                mastering: None,
                mastering_profile: None,
                allow_tone_match: false,
            }
        };

        // AUTO profile + Malayalam text must target Malayalam, not en-US.
        assert_eq!(
            resolve_cloned_target_language(&make_req("AUTO", None, "നമസ്കാരം, സുഖമാണോ?")),
            "ml-IN"
        );
        // Explicit request language wins.
        assert_eq!(
            resolve_cloned_target_language(&make_req("AUTO", Some("en-US"), "നമസ്കാരം")),
            "en-US"
        );
        // Resolved profile language is kept.
        assert_eq!(
            resolve_cloned_target_language(&make_req("ml-IN", None, "Hello there")),
            "ml-IN"
        );
        // A non-Latin text script overrides a mismatched profile language
        // (e.g. English-cloned voice speaking Malayalam without `language`).
        assert_eq!(
            resolve_cloned_target_language(&make_req("en-US", None, "നമസ്കാരം, സുഖമാണോ?")),
            "ml-IN"
        );
        assert_eq!(
            resolve_cloned_target_language(&make_req("en-US", None, "مرحبا. هذا اختبار.")),
            "ar-SA"
        );
        assert_eq!(
            resolve_cloned_target_language(&make_req("en-US", None, "こんにちは。")),
            "ja-JP"
        );
        // Profiles already written in that script keep their regional variant.
        assert_eq!(
            resolve_cloned_target_language(&make_req("mr-IN", None, "नमस्कार. ही एक चाचणी आहे.")),
            "mr-IN"
        );
        assert_eq!(
            resolve_cloned_target_language(&make_req("fa-IR", None, "سلام. این یک آزمون است.")),
            "fa-IR"
        );
        assert_eq!(
            resolve_cloned_target_language(&make_req("uk-UA", None, "Вітаю. Це мовний тест.")),
            "uk-UA"
        );
        // An explicit request language still wins over script detection.
        assert_eq!(
            resolve_cloned_target_language(&make_req("en-US", Some("hi-IN"), "こんにちは。")),
            "hi-IN"
        );
        // Latin text under AUTO resolves via language detection or en-US fallback.
        assert_eq!(
            resolve_cloned_target_language(&make_req("AUTO", None, "Hello there, how are you?")),
            "en-US"
        );
        // A confident Latin-script language different from the profile language
        // overrides it, matching the non-Latin script behavior.
        assert_eq!(
            resolve_cloned_target_language(&make_req(
                "en-US",
                None,
                "Ich heiße Anna und ich arbeite jeden Tag mit einem kleinen Team."
            )),
            "de-DE"
        );
        assert_eq!(
            resolve_cloned_target_language(&make_req(
                "ml-IN",
                None,
                "Je m'appelle Marie et je travaille dans une petite équipe tous les jours."
            )),
            "fr-FR"
        );
        // Same-language Latin text keeps the profile's regional variant.
        assert_eq!(
            resolve_cloned_target_language(&make_req(
                "en-GB",
                None,
                "The workshop is quiet and the light is good for this kind of work."
            )),
            "en-GB"
        );
        // Short or ambiguous Latin text does not have enough evidence to
        // override the profile language.
        assert_eq!(
            resolve_cloned_target_language(&make_req("de-DE", None, "Guten Morgen")),
            "de-DE"
        );
        assert_eq!(
            resolve_cloned_target_language(&make_req("de-DE", None, "Hello there")),
            "de-DE"
        );
        // Explicit request language still wins over Latin text detection.
        assert_eq!(
            resolve_cloned_target_language(&make_req(
                "en-US",
                Some("de-DE"),
                "Hello there, how are you?"
            )),
            "de-DE"
        );

        // Catalog-specific IDs that the generic macro map aliases must stay
        // distinct for OmniVoice conditioning instead of collapsing to ar/nb.
        for (code, expected) in [
            ("acm", "acm"),
            ("aeb", "aeb"),
            ("apc", "apc"),
            ("apd", "apd"),
            ("arb", "arb"),
            ("ary", "ary"),
            ("arz", "arz"),
            ("no", "no"),
            ("npi", "npi"),
            ("acm-IQ", "acm"),
            ("no-NO", "no"),
        ] {
            assert_eq!(
                resolve_cloned_target_language(&make_req("AUTO", Some(code), "123")),
                expected,
                "explicit catalog target changed for {code}"
            );
        }
        // Profile catalog targets are preserved when they match the text.
        assert_eq!(
            resolve_cloned_target_language(&make_req("arb", None, "مرحبا. هذا اختبار.")),
            "arb"
        );
        assert_eq!(
            resolve_cloned_target_language(&make_req("no", None, "123")),
            "no"
        );
        // Ordinary regional tags still keep their region.
        assert_eq!(
            resolve_cloned_target_language(&make_req("en-US", Some("en-US"), "123")),
            "en-US"
        );
    }

    #[test]
    fn test_cloned_target_language_preserves_all_catalog_ids() {
        let make_req = |profile_language: &str, request_language: Option<&str>, text: &str| {
            ClonedSynthesisRequest {
                text: text.to_string(),
                profile: voxforge_core::models::VoiceProfile {
                    id: "catalog-target-profile".to_string(),
                    name: "Catalog Target".to_string(),
                    engine_id: "qwen3-tts".to_string(),
                    description: None,
                    language: profile_language.to_string(),
                    gender: None,
                    reference_audio_path: None,
                    reference_audio_base64: None,
                    reference_transcript: None,
                    embedding: None,
                    clone_capabilities: None,
                    similarity_score: None,
                    sample_count: 1,
                    version: 1,
                    metadata: HashMap::new(),
                    created_at: Utc::now(),
                    refined_at: None,
                },
                speed: 1.0,
                pitch: 0.0,
                format: AudioContainerFormat::Wav,
                language: request_language.map(str::to_string),
                instruct: None,
                num_step: None,
                seed: None,
                precision: None,
                preprocess_prompt: None,
                split_sentences: None,
                sentence_pause_ms: None,
                isolate_vocals: None,
                mastering: None,
                mastering_profile: None,
                allow_tone_match: false,
            }
        };
        for line in LANGUAGE_CATALOG_TSV.lines().skip(1) {
            let id = line.split('\t').next().unwrap_or("").trim();
            if id.is_empty() {
                continue;
            }
            assert_eq!(
                resolve_cloned_target_language(&make_req("AUTO", Some(id), "123")),
                id,
                "explicit catalog target changed for {id}"
            );
        }
    }

    #[test]
    fn test_local_dsp_warns_when_isolate_vocals_requested() {
        assert!(local_dsp_synthesis_warnings(None).is_empty());
        assert!(local_dsp_synthesis_warnings(Some(false)).is_empty());
        let warnings = local_dsp_synthesis_warnings(Some(true));
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("isolate_vocals"));
        assert!(warnings[0].contains("Demucs"));
        assert!(warnings[0].contains("raw reference"));
    }

    #[test]
    fn test_decode_compressed_reference_formats() {
        // Tiny 0.1s 8kHz tone fixtures encoded by ffmpeg in MP3/OGG/FLAC/M4A.
        // Every container the API accepts must decode to real samples instead of
        // being reinterpreted as raw PCM16 garbage.
        let fixtures: [(&str, &[u8]); 4] = [
            (
                "mp3",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/fixtures/ref_sample.mp3"
                )),
            ),
            (
                "ogg",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/fixtures/ref_sample.ogg"
                )),
            ),
            (
                "flac",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/fixtures/ref_sample.flac"
                )),
            ),
            (
                "m4a",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/fixtures/ref_sample.m4a"
                )),
            ),
        ];
        for (name, bytes) in fixtures {
            assert!(
                looks_like_compressed_audio(bytes),
                "{name} fixture must be detected as compressed"
            );
            let (samples, sr) = decode_reference_audio_bytes(bytes)
                .unwrap_or_else(|e| panic!("{name} fixture failed to decode: {e}"));
            assert!(!samples.is_empty(), "{name} decoded to zero samples");
            assert!(sr > 0, "{name} returned zero sample rate");
            assert!(samples.iter().any(|&s| s != 0), "{name} decoded to silence");

            // Compressed payloads already have a container; normalization must
            // leave them untouched rather than wrapping them as raw PCM16.
            let b64 = encode_base64_bytes(bytes);
            assert_eq!(normalize_reference_audio_for_sidecar(&b64), b64);
        }
    }

    #[test]
    fn test_decode_audio_payload_handles_data_url() {
        let raw_bytes = b"RIFFfakeaudioWAVEfmt ";
        let b64 = format!(
            "data:audio/wav;base64,{}",
            std::str::from_utf8(&filtered_base64(raw_bytes)).unwrap()
        );
        let decoded = decode_audio_payload(&b64);
        assert_eq!(decoded, raw_bytes);
    }
    fn filtered_base64(input: &[u8]) -> Vec<u8> {
        const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = Vec::new();
        let mut buf = 0u32;
        let mut bits = 0;
        for &b in input {
            buf = (buf << 8) | (b as u32);
            bits += 8;
            while bits >= 6 {
                bits -= 6;
                out.push(CHARS[((buf >> bits) & 0x3F) as usize]);
            }
        }
        if bits > 0 {
            out.push(CHARS[((buf << (6 - bits)) & 0x3F) as usize]);
            while out.len() % 4 != 0 {
                out.push(b'=');
            }
        }
        out
    }

    #[test]
    fn test_compute_spectral_timbre_deltas() {
        let empty_deltas = compute_spectral_timbre_deltas(&[], &[]);
        assert_eq!(empty_deltas, (0.0, 0.0, 0.0));

        let ref_pcm: Vec<i16> = (0..2400).map(|i| (i % 50 * 200) as i16).collect();
        let syn_pcm: Vec<i16> = (0..2400).map(|i| (i % 20 * 400) as i16).collect();
        let (low, mid, high) = compute_spectral_timbre_deltas(&ref_pcm, &syn_pcm);
        assert!(low.is_finite());
        assert!(mid.is_finite());
        assert!(high.is_finite());
    }

    #[test]
    fn test_speaker_embedding_cosine_similarity_consistency() {
        let sample_rate = 24000f32;
        // Speaker A: 130Hz male tone with formants at 500Hz and 1500Hz
        let pcm_a1: Vec<i16> = (0..9600)
            .map(|i| {
                let t = i as f32 / sample_rate;
                let s = (2.0 * std::f32::consts::PI * 130.0 * t).sin() * 12000.0
                    + (2.0 * std::f32::consts::PI * 500.0 * t).sin() * 4000.0
                    + (2.0 * std::f32::consts::PI * 1500.0 * t).sin() * 2000.0;
                s.round() as i16
            })
            .collect();

        // Speaker A variation: same speaker with slight amplitude change and 20ms offset
        let pcm_a2: Vec<i16> = (480..10080)
            .map(|i| {
                let t = i as f32 / sample_rate;
                let s = (2.0 * std::f32::consts::PI * 130.0 * t).sin() * 14000.0
                    + (2.0 * std::f32::consts::PI * 500.0 * t).sin() * 4500.0
                    + (2.0 * std::f32::consts::PI * 1500.0 * t).sin() * 2300.0;
                s.round() as i16
            })
            .collect();

        // Speaker B: 260Hz female tone with different formants
        let pcm_b: Vec<i16> = (0..9600)
            .map(|i| {
                let t = i as f32 / sample_rate;
                let s = (2.0 * std::f32::consts::PI * 260.0 * t).sin() * 12000.0
                    + (2.0 * std::f32::consts::PI * 850.0 * t).sin() * 5000.0
                    + (2.0 * std::f32::consts::PI * 2200.0 * t).sin() * 3000.0;
                s.round() as i16
            })
            .collect();

        let emb_a1 = Qwen3TtsEngine::extract_speaker_embedding(&pcm_a1);
        let emb_a2 = Qwen3TtsEngine::extract_speaker_embedding(&pcm_a2);
        let emb_b = Qwen3TtsEngine::extract_speaker_embedding(&pcm_b);

        // Identical audio must have similarity 1.0
        let sim_self = Qwen3TtsEngine::compute_cosine_similarity(&emb_a1, &emb_a1);
        assert!(
            (sim_self - 1.0).abs() < 1e-4,
            "Self similarity must equal 1.0"
        );

        // Same speaker across different recordings must exhibit high consistency (>0.85)
        let sim_same = Qwen3TtsEngine::compute_cosine_similarity(&emb_a1, &emb_a2);
        assert!(
            sim_same > 0.85,
            "Same speaker similarity should be >0.85, got {sim_same}"
        );

        // Different speaker must have lower similarity
        let sim_diff = Qwen3TtsEngine::compute_cosine_similarity(&emb_a1, &emb_b);
        assert!(
            sim_same > sim_diff,
            "Same speaker ({sim_same}) must be higher than different speaker ({sim_diff})"
        );
    }

    #[tokio::test]
    async fn test_clone_voice_from_reference_path() {
        let engine = Qwen3TtsEngine::default();
        let temp_dir = std::env::temp_dir().join(format!("voxforge_test_{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&temp_dir);
        let wav_path = temp_dir.join("ref_sample.wav");

        let pcm: Vec<i16> = (0..4800).map(|i| ((i % 80) * 150) as i16).collect();
        let wav_bytes = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1)
            .expect("WAV encoding must succeed");
        std::fs::write(&wav_path, wav_bytes).expect("Write wav must succeed");

        let req = CloneVoiceRequest {
            name: "Path Cloned Speaker".to_string(),
            engine_id: "qwen3-tts".to_string(),
            reference_audio_base64: None,
            reference_audio_path: Some(wav_path.to_str().unwrap().to_string()),
            reference_audio_url: None,
            reference_transcript: Some("Testing path cloning.".to_string()),
            additional_reference_audio_base64: vec![],
            language: "en-US".to_string(),
            description: Some("Speaker cloned from local WAV path".to_string()),
            gender: Some(Gender::Male),
            metadata: HashMap::new(),
            allow_tone_match: true,
        };

        let profile = engine
            .clone_voice(&req)
            .await
            .expect("Path cloning must succeed");
        assert_eq!(profile.name, "Path Cloned Speaker");
        assert!(profile.embedding.is_some());
        assert_eq!(profile.embedding.as_ref().unwrap().len(), 512);
        assert!(profile.metadata.contains_key("f0_mean_hz"));

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn test_clone_voice_multi_sample_aggregation() {
        let engine = Qwen3TtsEngine::default();

        // Build two distinct synthetic PCM blobs
        let make_pcm_b64 = |seed: i16| -> String {
            let pcm: Vec<i16> = (0..4800)
                .map(|i| ((i % 100 + seed as usize) * 100 % 32000) as i16)
                .collect();
            let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
            hex::encode(bytes)
        };

        let primary = make_pcm_b64(1);
        let extra = make_pcm_b64(50);

        let req = CloneVoiceRequest {
            name: "Multi-Sample Speaker".to_string(),
            engine_id: "qwen3-tts".to_string(),
            reference_audio_base64: Some(primary),
            reference_audio_path: None,
            reference_audio_url: None,
            reference_transcript: None,
            additional_reference_audio_base64: vec![extra],
            language: "en-US".to_string(),
            description: None,
            gender: None,
            metadata: HashMap::new(),
            allow_tone_match: true,
        };

        let profile = engine
            .clone_voice(&req)
            .await
            .expect("Multi-sample clone must succeed");
        assert_eq!(profile.sample_count, 2);
        assert_eq!(profile.version, 1);
        assert!(profile
            .clone_capabilities
            .as_deref()
            .unwrap_or_default()
            .contains(&"multi-sample-aggregated".to_string()));
        // similarity_score is set when more than 1 sample is provided
        assert!(profile.similarity_score.is_some());
        let sim = profile.similarity_score.unwrap();
        assert!((0.0..=1.0).contains(&sim), "Similarity must be in [0,1]");

        let emb = profile.embedding.as_ref().unwrap();
        assert_eq!(emb.len(), 512);
        // Centroid must be unit-normalized
        let l2: f32 = emb.iter().map(|&x| x * x).sum::<f32>().sqrt();
        assert!(
            (l2 - 1.0).abs() < 1e-3,
            "Centroid embedding must be unit-normalized"
        );
    }

    #[tokio::test]
    async fn test_refine_voice_embedding() {
        let engine = Qwen3TtsEngine::default();

        let make_pcm_b64 = |seed: i16| -> String {
            let pcm: Vec<i16> = (0..4800)
                .map(|i| ((i % 120 + seed as usize) * 90 % 32000) as i16)
                .collect();
            let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
            hex::encode(bytes)
        };

        // Create initial profile
        let req = CloneVoiceRequest {
            name: "Refineable Speaker".to_string(),
            engine_id: "qwen3-tts".to_string(),
            reference_audio_base64: Some(make_pcm_b64(10)),
            reference_audio_path: None,
            reference_audio_url: None,
            reference_transcript: None,
            additional_reference_audio_base64: vec![],
            language: "en-US".to_string(),
            description: None,
            gender: None,
            metadata: HashMap::new(),
            allow_tone_match: true,
        };

        let profile_v1 = engine
            .clone_voice(&req)
            .await
            .expect("Initial clone must succeed");
        assert_eq!(profile_v1.version, 1);
        assert_eq!(profile_v1.sample_count, 1);
        assert!(profile_v1.refined_at.is_none());

        // Refine with a second sample
        let original_reference = profile_v1.reference_audio_base64.clone();
        let profile_v2 = engine
            .refine_voice_embedding(
                &voxforge_core::models::VoiceProfile {
                    reference_transcript: Some("Old clip transcript".to_string()),
                    ..profile_v1.clone()
                },
                &make_pcm_b64(75),
                None,
            )
            .await
            .expect("Refinement must succeed");

        assert_eq!(profile_v2.version, 2);
        assert_eq!(profile_v2.sample_count, 2);
        assert!(profile_v2.refined_at.is_some());
        assert!(profile_v2.similarity_score.is_some());
        let sim = profile_v2.similarity_score.unwrap();
        assert!((0.0..=1.0).contains(&sim));

        // Neural synthesis conditions on the stored reference audio, so refinement
        // must fold the new sample into that reference and drop the stale
        // transcript rather than only updating the Rust embedding metadata.
        let refined_reference = profile_v2
            .reference_audio_base64
            .as_ref()
            .expect("Refinement must keep merged reference audio");
        assert_ne!(Some(refined_reference), original_reference.as_ref());
        assert!(profile_v2.reference_transcript.is_none());
        assert_eq!(
            profile_v2
                .metadata
                .get("reference_refined")
                .map(String::as_str),
            Some("true")
        );
        let refined_bytes = decode_audio_payload(refined_reference);
        assert!(refined_bytes.starts_with(b"RIFF"));
        let (merged_pcm, merged_sr) =
            voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(&refined_bytes)
                .expect("Merged reference must be a valid WAV");
        assert_eq!(merged_sr, 24_000);
        // 4800 samples old + 6000 samples gap + 4800 samples new = 15600
        assert_eq!(merged_pcm.len(), 15_600);

        // Embedding must still be unit-normalized
        let emb = profile_v2.embedding.as_ref().unwrap();
        let l2: f32 = emb.iter().map(|&x| x * x).sum::<f32>().sqrt();
        assert!(
            (l2 - 1.0).abs() < 1e-3,
            "Refined embedding must be unit-normalized"
        );

        // When both the old and new transcripts are known, refinement keeps
        // the merged reference aligned by concatenating them.
        let profile_v3 = engine
            .refine_voice_embedding(
                &voxforge_core::models::VoiceProfile {
                    reference_transcript: Some(
                        " The quick brown fox jumps over the lazy dog. ".to_string(),
                    ),
                    ..profile_v2.clone()
                },
                &make_pcm_b64(75),
                Some(" A second distinct studio sentence. "),
            )
            .await
            .expect("Refinement with transcripts must succeed");
        assert_eq!(
            profile_v3.reference_transcript.as_deref(),
            Some("The quick brown fox jumps over the lazy dog. A second distinct studio sentence.")
        );
        // Old transcript without a new transcript cannot describe the merged
        // clip, so it must be cleared rather than left stale.
        assert!(profile_v2.reference_transcript.is_none());

        // Verify refinement rejects empty audio
        let err = engine.refine_voice_embedding(&profile_v3, "", None).await;
        assert!(err.is_err());
    }
}

/// Split text into sentence-sized chunks for chunked synthesis.
///
/// Splits on sentence-ending punctuation (`.`, `!`, `?`, `。`, `।`, `؟`)
/// followed by whitespace or end-of-string. Respects common abbreviations
/// by not splitting on single-char prefixes like "Dr." or "Mr.".
/// Chunks that are too short (<10 chars) are merged into the previous chunk.
/// Maximum chunk length: 300 chars (avoids Edge-TTS SSML length limits).
/// Language-aware sentence chunker.
///
/// Advanced multilingual sentence chunking:
/// - CJK split on 。！？（fullstop/exclaim/question）as well as ；（semicolon）
/// - Arabic split on ؟ (Arabic question mark) and ۔ (Urdu fullstop)
/// - Devanagari split on । (danda) and ॥ (double danda)
/// - Korean split on 。？！ and also newlines (Korean often uses line-breaks between thoughts)
/// - Length-balanced: target 300–500 chars per chunk; short chunks (<10 chars) are merged
///   into the previous one; chunks > MAX are force-split at the last whitespace or CJK boundary
fn split_text_to_sentences(text: &str) -> Vec<String> {
    if text.is_empty() {
        return vec![];
    }

    // Target: 300–500 chars per chunk. Force-split above MAX.
    const TARGET_MIN: usize = 50;
    const MAX_CHUNK: usize = 450;

    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut chunks: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut i = 0;

    while i < n {
        current.push(chars[i]);

        // Detect sentence-ending punctuation (Latin, CJK, Arabic, Indic)
        let is_sentence_end = matches!(
            chars[i],
            '.' | '!' | '?' |     // Latin
            '。' | '！' | '？' | '；' |  // CJK fullwidth
            '।' | '॥' |          // Devanagari danda
            '؟' | '۔' // Arabic/Urdu
        );

        if is_sentence_end {
            // For Latin '.', avoid splitting abbreviations (Dr., Mr., 2 a.m., etc.)
            let is_abbreviation = if chars[i] == '.' {
                let prev_word = current
                    .trim_end_matches('.')
                    .split_whitespace()
                    .last()
                    .unwrap_or("");
                // Single uppercase letter (initials) or ≤3-char word (Dr, Mr, St, etc.)
                prev_word.len() <= 3
                    || (prev_word.len() == 1
                        && prev_word
                            .chars()
                            .next()
                            .map(|c| c.is_uppercase())
                            .unwrap_or(false))
            } else {
                false
            };

            // For Latin punctuation, require following whitespace or end-of-string.
            // For CJK/Arabic/Indic, split immediately (no space needed after 。）
            let is_cjk_or_indic =
                matches!(chars[i], '。' | '！' | '？' | '；' | '।' | '॥' | '؟' | '۔');
            let next_is_space_or_end =
                i + 1 >= n || chars[i + 1].is_whitespace() || is_cjk_or_indic;

            if !is_abbreviation && next_is_space_or_end && current.chars().count() >= TARGET_MIN {
                let chunk = current.trim().to_string();
                if !chunk.is_empty() {
                    chunks.push(chunk);
                    current = String::new();
                }
                // Skip whitespace after Latin sentence end
                while i + 1 < n && chars[i + 1].is_whitespace() {
                    i += 1;
                }
            }
        }

        // Also split on paragraph breaks (double newline)
        if chars[i] == '\n' && i + 1 < n && chars[i + 1] == '\n' {
            let chunk = current.trim().to_string();
            if chunk.chars().count() >= TARGET_MIN {
                chunks.push(chunk);
                current = String::new();
            }
            while i + 1 < n && chars[i + 1].is_whitespace() {
                i += 1;
            }
        }

        // Force-split at MAX_CHUNK — prefer last ASCII space; for CJK split at char boundary
        if current.chars().count() >= MAX_CHUNK {
            // Try to find the last ASCII space for a clean word boundary
            if let Some(last_space) = current.rfind(' ') {
                let head = current[..last_space].trim().to_string();
                let tail = current[last_space + 1..].to_string();
                if !head.is_empty() {
                    chunks.push(head);
                }
                current = tail;
            } else {
                // CJK or no-space text: split at a CJK char boundary
                // Find split point in chars (not bytes)
                let cur_chars: Vec<char> = current.chars().collect();
                let split_at = MAX_CHUNK * 2 / 3; // split at 2/3 to avoid tiny trailing chunks
                let split_at = split_at.min(cur_chars.len().saturating_sub(1));
                let head: String = cur_chars[..split_at].iter().collect();
                let tail: String = cur_chars[split_at..].iter().collect();
                if !head.is_empty() {
                    chunks.push(head.trim().to_string());
                }
                current = tail;
            }
        }

        i += 1;
    }

    // Flush remainder
    let remainder = current.trim().to_string();
    if !remainder.is_empty() {
        // Merge very short tails (<10 chars) into the previous chunk
        if remainder.chars().count() < 10 && !chunks.is_empty() {
            let last = chunks.last_mut().unwrap();
            last.push(' ');
            last.push_str(&remainder);
        } else {
            chunks.push(remainder);
        }
    }

    if chunks.is_empty() {
        vec![text.to_string()]
    } else {
        chunks
    }
}

#[cfg(test)]
mod sentence_splitter_tests {
    use super::*;

    #[test]
    fn test_split_empty_and_short() {
        assert!(split_text_to_sentences("").is_empty());
        // Short text below TARGET_MIN — returned as single chunk
        let result = split_text_to_sentences("Hello world.");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0], "Hello world.");
    }

    #[test]
    fn test_split_multiple_sentences_long_enough() {
        // Sentences must be ≥ TARGET_MIN (50 chars) each before the splitter fires
        let s1 = "This is a first sentence that is long enough to trigger a split here.";
        let s2 = "This is the second sentence and it is also long enough to split.";
        let s3 = "And here is sentence three which should round out the test just fine?";
        let text = format!("{} {} {}", s1, s2, s3);
        let result = split_text_to_sentences(&text);
        assert!(
            result.len() >= 2,
            "Must split into ≥2 chunks, got: {:?}",
            result
        );
        assert!(result.iter().all(|s| !s.is_empty()));
    }

    #[test]
    fn test_split_does_not_split_abbreviations() {
        // The whole string is short (<TARGET_MIN after each '.') — stays as 1 chunk
        let text = "Dr. Smith was here. He left.";
        let result = split_text_to_sentences(text);
        // All pieces are < 50 chars → no split is triggered
        assert_eq!(
            result.len(),
            1,
            "Short abbreviation text should stay as 1 chunk, got: {:?}",
            result
        );
    }

    #[test]
    fn test_split_long_text_max_chunk() {
        // Build a long text without sentence punctuation (should force-split at MAX_CHUNK=450)
        let long_word = "word ";
        let text: String = long_word.repeat(200); // 1000 chars
        let result = split_text_to_sentences(&text);
        assert!(
            result.iter().all(|c| c.chars().count() <= 460),
            "No chunk exceeds max"
        );
        assert!(!result.is_empty());
    }

    #[test]
    fn test_split_cjk_text() {
        // CJK text with 。 sentence boundaries — should split without needing whitespace
        let text = "これは最初の文です。これは二番目の文です！三番目の文はここにあります。四番目の文も長くなるように書きました。";
        let result = split_text_to_sentences(text);
        // All CJK sentences are short — stays as few chunks, but must not panic
        assert!(!result.is_empty());
        assert!(result.iter().all(|s| !s.is_empty()));
    }

    #[test]
    fn test_split_devanagari_danda() {
        // Devanagari text with दanda (।) — should recognise as sentence boundary
        let text = "यह पहला वाक्य है जो काफी लंबा है। यह दूसरा वाक्य है जो भी काफी लंबा होना चाहिए।";
        let result = split_text_to_sentences(text);
        assert!(!result.is_empty());
        assert!(result.iter().all(|s| !s.is_empty()));
    }

    #[test]
    fn test_split_paragraph_break() {
        // Double newline should force a chunk boundary
        let para1 =
            "First paragraph with enough text to exceed the minimum chunk size for splitting.";
        let para2 = "Second paragraph also has enough text to be a standalone chunk in the output.";
        let text = format!("{}\n\n{}", para1, para2);
        let result = split_text_to_sentences(&text);
        assert!(
            result.len() >= 2,
            "Double newline must create at least 2 chunks, got: {:?}",
            result
        );
    }

    #[test]
    fn test_extract_speaker_embedding_full_scale_no_overflow() {
        let pcm: Vec<i16> = (0..4800)
            .map(|i| if i % 2 == 0 { i16::MAX } else { i16::MIN })
            .collect();
        let emb = Qwen3TtsEngine::extract_speaker_embedding(&pcm);
        assert_eq!(emb.len(), 512);
        assert!(emb.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn test_modulation_transfer_diverges_by_speaker_and_instruct() {
        let sr = 24_000u32;
        let len = (sr as usize) * 2;
        let mut phase = 0.0f32;
        let ref_pcm: Vec<i16> = (0..len)
            .map(|i| {
                let frac = i as f32 / len as f32;
                let f0 = 135.0 + 95.0 * frac;
                phase += 2.0 * std::f32::consts::PI * f0 / sr as f32;
                let env = if (i / 4800) % 2 == 0 { 0.85 } else { 0.25 };
                ((phase.sin() * 0.7 + (2.0 * phase).sin() * 0.25) * env * 14000.0)
                    .round()
                    .clamp(i16::MIN as f32, i16::MAX as f32) as i16
            })
            .collect();

        let ref_features = voxforge_audio::ProsodyMirror::analyze(&ref_pcm, sr);
        assert_eq!(ref_features.f0_contour_8.len(), 8);
        assert!(ref_features.energy_dynamic_range_db > 1.0);

        let flat_synth: Vec<i16> = (0..sr as usize)
            .map(|i| {
                let t = i as f32 / sr as f32;
                ((2.0 * std::f32::consts::PI * 165.0 * t).sin() * 9000.0).round() as i16
            })
            .collect();

        let urgent = voxforge_audio::InstructModulation::from_str_opt(Some("urgent cheerful"));
        let whisper = voxforge_audio::InstructModulation::from_str_opt(Some("whisper soft"));
        assert!(urgent.pitch_range_scale > whisper.pitch_range_scale);
        assert!(whisper.breathiness_mix > urgent.breathiness_mix);

        let mut out_urgent = flat_synth.clone();
        voxforge_audio::ModulationTransfer::apply(
            &mut out_urgent,
            sr,
            Some(&ref_features),
            Some("urgent cheerful"),
        );
        let mut out_whisper = flat_synth;
        voxforge_audio::ModulationTransfer::apply(
            &mut out_whisper,
            sr,
            Some(&ref_features),
            Some("whisper soft"),
        );

        assert_eq!(out_urgent.len(), sr as usize);
        assert_eq!(out_whisper.len(), sr as usize);
        let diff: i64 = out_urgent
            .iter()
            .zip(out_whisper.iter())
            .map(|(a, b)| (*a as i64 - *b as i64).abs())
            .sum();
        assert!(
            diff > 10_000,
            "Urgent and whisper modulations must produce measurably distinct waveforms (diff={})",
            diff
        );
    }
}
