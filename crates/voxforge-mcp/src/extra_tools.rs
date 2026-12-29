//! Extended MCP tools mirroring the REST API surface.
//!
//! Each handler validates and returns the same payload shape as its REST
//! counterpart so agents and HTTP clients see one contract.

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use voxforge_audio::{
    apply_instruct_style, apply_paralinguistic_effects, strip_paralinguistic_tags, AudioAnalyzer,
    BrickwallLimiter, InstructModulation, MasteringProfile, ParametricEq, ProsodyMirror, Resampler,
    SilenceTrimmer, WavEncoder,
};
use voxforge_benchmark::{
    capture_profile, compare_profile, CompareRequest, CreateProfileRequest, VoiceCiError,
};
use voxforge_core::models::{
    AudioChunk, AudioContainerFormat, ClonedSynthesisRequest, VoiceIdentity, VoiceProfile,
};
use voxforge_engine::{
    AbTestRunner, AbTestScenario, ArchetypeBank, ClonedSynthesisMeta, SynthesisRequest,
    VoiceDesignRequest,
};
use voxforge_pipeline::checkpoint::JobCheckpointManifest;
use voxforge_worker::WorkerRegistration;

use crate::protocol::ToolCallResult;
use crate::security::validate_safe_output_path;
use crate::server::{is_wav_container, run_blocking, McpServer};

const MAX_AUDIO_INPUT_BYTES: usize = 35 * 1024 * 1024;

fn fail(msg: impl Into<String>) -> ToolCallResult {
    ToolCallResult::error(msg)
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(|v| v.as_str())
}

fn required_str(args: &Value, key: &str) -> Result<String, ToolCallResult> {
    match args.get(key).and_then(|v| v.as_str()) {
        Some(s) => Ok(s.to_string()),
        None => Err(fail(format!("Missing required parameter '{key}'"))),
    }
}

pub(crate) fn base64_encode(data: &[u8]) -> String {
    const CHARSET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < data.len() {
        let b0 = data[i] as u32;
        let b1 = if i + 1 < data.len() {
            data[i + 1] as u32
        } else {
            0
        };
        let b2 = if i + 2 < data.len() {
            data[i + 2] as u32
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(CHARSET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(CHARSET[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if i + 1 < data.len() {
            CHARSET[((triple >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if i + 2 < data.len() {
            CHARSET[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
        i += 3;
    }
    out
}

fn looks_like_hex(s: &str) -> bool {
    s.len() >= 8 && s.len().is_multiple_of(2) && s.chars().take(32).all(|c| c.is_ascii_hexdigit())
}

fn decode_b64_bytes(input: &str) -> Result<Vec<u8>, String> {
    let clean = if let Some(idx) = input.find(',') {
        input[idx + 1..].trim()
    } else {
        input.trim()
    };
    if clean.is_empty() {
        return Err("Empty audio payload".to_string());
    }
    let mut table = [0xFFu8; 256];
    for (i, &b) in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        .iter()
        .enumerate()
    {
        table[b as usize] = i as u8;
    }
    table[b'-' as usize] = 62;
    table[b'_' as usize] = 63;

    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0;
    for b in clean.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = table[b as usize];
        if val == 0xFF {
            return Err(format!(
                "Invalid base64 character in audio payload: {:?}",
                b as char
            ));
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
        return Err("Empty decoded audio payload".to_string());
    }
    Ok(out)
}

fn decode_b64_to_pcm(input: &str) -> Result<(Vec<i16>, u32, u16), String> {
    let clean = if let Some(idx) = input.find(',') {
        input[idx + 1..].trim()
    } else {
        input.trim()
    };
    if clean.is_empty() {
        return Err("Empty audio payload".to_string());
    }
    let out = if looks_like_hex(clean) {
        hex::decode(clean).map_err(|e| format!("Invalid hex audio payload: {e}"))?
    } else {
        decode_b64_bytes(clean)
            .or_else(|_| hex::decode(clean).map_err(|e| format!("Invalid audio encoding: {e}")))?
    };
    if out.is_empty() {
        return Err("Decoded audio payload is empty".to_string());
    }
    if is_wav_container(&out) {
        let (mono, sr) = WavEncoder::decode_wav_to_mono_pcm16(&out)
            .map_err(|e| format!("Invalid WAV container: {e}"))?;
        return Ok((mono, sr, 1));
    }
    if !out.len().is_multiple_of(2) {
        return Err("Raw PCM payload byte length must be even (16-bit samples)".to_string());
    }
    let samples = out
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    Ok((samples, 24000, 1))
}

fn decode_bytes_to_pcm(out: &[u8]) -> Result<(Vec<i16>, u32, u16), String> {
    if out.is_empty() {
        return Err("Decoded audio payload is empty".to_string());
    }
    if is_wav_container(out) {
        let (mono, sr) = WavEncoder::decode_wav_to_mono_pcm16(out)
            .map_err(|e| format!("Invalid WAV container: {e}"))?;
        return Ok((mono, sr, 1));
    }
    if !out.len().is_multiple_of(2) {
        return Err("Raw PCM payload byte length must be even (16-bit samples)".to_string());
    }
    let samples = out
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    Ok((samples, 24000, 1))
}

async fn read_audio_path(path_str: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let path_owned = path_str.to_string();
    run_blocking(move || crate::security::read_input_file_capped(&path_owned, max_bytes as u64))
        .await
}

async fn pcm_from_args(
    args: &Value,
    base_key: &str,
    path_key: &str,
) -> Result<(Vec<i16>, u32, u16), String> {
    if let Some(encoded) = args.get(base_key).and_then(|v| v.as_str()) {
        if encoded.trim().is_empty() {
            return Err(format!("The '{base_key}' field must not be empty"));
        }
        if encoded.len() > MAX_AUDIO_INPUT_BYTES {
            return Err(
                "Reference audio payload exceeds maximum permitted size (35MB)".to_string(),
            );
        }
        return decode_b64_to_pcm(encoded);
    }
    if let Some(path_str) = args.get(path_key).and_then(|v| v.as_str()) {
        if path_str.trim().is_empty() {
            return Err(format!("File path for '{path_key}' cannot be empty"));
        }
        let bytes = read_audio_path(path_str, MAX_AUDIO_INPUT_BYTES).await?;
        return decode_bytes_to_pcm(&bytes);
    }
    Err(format!("Either '{base_key}' or '{path_key}' is required"))
}

// ---------------------------------------------------------------------------
// Voice assessment / cleaning / verification / comparison / blending
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
struct ReferenceClipMetrics {
    duration_seconds: f64,
    sample_rate: u32,
    channels: u16,
    peak_dbfs: f32,
    rms_dbfs: f32,
    snr_estimate_db: f32,
    clipping_detected: bool,
    is_silent: bool,
}

impl ReferenceClipMetrics {
    fn from_pcm(samples: &[i16], sample_rate: u32) -> Self {
        let m = AudioAnalyzer::analyze_pcm16(samples, sample_rate, 1);
        Self {
            duration_seconds: m.duration_seconds,
            sample_rate: m.sample_rate,
            channels: 1,
            peak_dbfs: m.peak_dbfs,
            rms_dbfs: m.rms_dbfs,
            snr_estimate_db: m.snr_estimate_db,
            clipping_detected: m.clipping_samples_count > 0,
            is_silent: m.is_silent,
        }
    }
}

const MAX_CLEAN_BOOST_DB: f32 = 14.0;

fn normalize_peak_limited(samples: &mut [i16], target_peak_dbfs: f32) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let peak_abs = samples.iter().map(|&s| (s as i32).abs()).max().unwrap_or(0);
    if peak_abs < 16 {
        return 0.0;
    }
    let target_linear = 10f32.powf(target_peak_dbfs.clamp(-12.0, -0.1) / 20.0);
    let current_linear = peak_abs as f32 / 32768.0;
    let mut gain = target_linear / current_linear.max(1e-6);
    let max_boost = 10f32.powf(MAX_CLEAN_BOOST_DB / 20.0);
    if gain > max_boost {
        gain = max_boost;
    }
    let gain_db = 20.0 * gain.log10();
    if (gain - 1.0).abs() < 0.001 {
        return 0.0;
    }
    for sample in samples.iter_mut() {
        let scaled = (*sample as f32 * gain).round();
        if scaled.is_finite() {
            *sample = scaled.clamp(-32768.0, 32767.0) as i16;
        }
    }
    gain_db
}

fn pitch_and_formant_agreement(
    reference_f0: f32,
    reference_f1: f32,
    reference_f2: f32,
    test_f0: f32,
    test_f1: f32,
    test_f2: f32,
) -> (f32, f32) {
    let pitch = (1.0 - ((reference_f0 - test_f0).abs() / reference_f0.max(50.0))).clamp(0.0, 1.0);
    let f1 = (1.0 - ((reference_f1 - test_f1).abs() / reference_f1.max(100.0))).clamp(0.0, 1.0);
    let f2 = (1.0 - ((reference_f2 - test_f2).abs() / reference_f2.max(200.0))).clamp(0.0, 1.0);
    (pitch, f1 * 0.5 + f2 * 0.5)
}

const IDENTITY_PITCH_FLOOR: f32 = 0.88;
const IDENTITY_FORMANT_FLOOR: f32 = 0.85;

async fn assess_reference_audio(args: &Value) -> ToolCallResult {
    let has_base = args.get("audio_base64").is_some();
    let has_path = args.get("audio_path").is_some();
    if !has_base && !has_path {
        return fail("The 'audio_base64' field must not be empty");
    }
    if let Some(encoded) = str_arg(args, "audio_base64") {
        if encoded.trim().is_empty() {
            return fail("The 'audio_base64' field must not be empty");
        }
        if encoded.len() > 35 * 1024 * 1024 {
            return fail("Reference audio payload exceeds maximum permitted size (35MB)");
        }
    }
    let (samples, sample_rate, channels) =
        match pcm_from_args(args, "audio_base64", "audio_path").await {
            Ok(v) => v,
            Err(e) => return fail(e),
        };
    let metrics = match run_blocking(move || {
        Ok(AudioAnalyzer::analyze_pcm16(
            &samples,
            sample_rate,
            channels,
        ))
    })
    .await
    {
        Ok(m) => m,
        Err(e) => return fail(e),
    };
    let clipping_detected = metrics.clipping_samples_count > 0;
    let clarity_rating =
        if metrics.snr_estimate_db >= 25.0 && !clipping_detected && metrics.duration_seconds >= 3.0
        {
            "excellent"
        } else if metrics.snr_estimate_db >= 16.0 && metrics.clipping_samples_count < 10 {
            "good"
        } else if metrics.snr_estimate_db >= 10.0 {
            "fair"
        } else {
            "noisy"
        };
    let mut recommendations = Vec::new();
    if metrics.duration_seconds < 3.0 {
        recommendations.push(
            "Audio sample is short (<3s). Provide 5–15 seconds for optimal voice cloning."
                .to_string(),
        );
    } else if metrics.duration_seconds < 7.0 {
        recommendations.push(
            "Clip is brief (<7s). Reading a full 10–18s calibration passage captures broader vowels, consonants, and natural pitch contours."
                .to_string(),
        );
    } else if metrics.duration_seconds > 60.0 {
        recommendations.push(
            "Audio sample is long (>60s). Trim to a focused 10–20 second clean speech segment."
                .to_string(),
        );
    }
    if clipping_detected {
        recommendations.push(
            "Audio clipping detected. Lower your microphone recording gain to avoid harsh distortion."
                .to_string(),
        );
    }
    if metrics.snr_estimate_db < 15.0 && !metrics.is_silent {
        recommendations.push(
            "High room noise floor detected. Use studio high-pass cut and noise gating."
                .to_string(),
        );
    }
    if metrics.is_silent {
        recommendations.push(
            "Audio is completely silent or muted. Check microphone input permissions.".to_string(),
        );
    }
    if recommendations.is_empty() {
        recommendations
            .push("Studio-grade reference audio ready for neural voice cloning.".to_string());
    }
    ToolCallResult::json(&json!({
        "duration_seconds": metrics.duration_seconds,
        "sample_rate": metrics.sample_rate,
        "channels": metrics.channels,
        "peak_dbfs": metrics.peak_dbfs,
        "rms_dbfs": metrics.rms_dbfs,
        "snr_estimate_db": metrics.snr_estimate_db,
        "clipping_detected": clipping_detected,
        "is_silent": metrics.is_silent,
        "clarity_rating": clarity_rating,
        "recommendations": recommendations,
    }))
}

async fn clean_reference_audio(args: &Value) -> ToolCallResult {
    let has_base = args.get("audio_base64").is_some();
    let has_path = args.get("audio_path").is_some();
    if !has_base && !has_path {
        return fail("The 'audio_base64' field must not be empty");
    }
    if let Some(encoded) = str_arg(args, "audio_base64") {
        if encoded.trim().is_empty() {
            return fail("The 'audio_base64' field must not be empty");
        }
        if encoded.len() > 35 * 1024 * 1024 {
            return fail("Reference audio payload exceeds maximum permitted size (35MB)");
        }
    }
    let (mut samples, sample_rate, _channels) =
        match pcm_from_args(args, "audio_base64", "audio_path").await {
            Ok(v) => v,
            Err(e) => return fail(e),
        };
    if sample_rate == 0 {
        return fail("Audio sample rate cannot be zero");
    }
    let original_metrics = ReferenceClipMetrics::from_pcm(&samples, sample_rate);
    if original_metrics.is_silent || samples.is_empty() {
        return fail("The clip is silent or muted — there is no speech to clean.");
    }
    let high_pass_hz = args
        .get("high_pass_hz")
        .and_then(|v| v.as_f64())
        .map(|v| v as f32)
        .unwrap_or(80.0);
    if !high_pass_hz.is_finite() || !(0.0..=200.0).contains(&high_pass_hz) {
        return fail("'high_pass_hz' must be between 0 and 200 Hz");
    }
    let trim_threshold_dbfs = args
        .get("trim_threshold_dbfs")
        .and_then(|v| v.as_f64())
        .map(|v| v as f32)
        .unwrap_or(-45.0);
    if !trim_threshold_dbfs.is_finite() || !(-70.0..=-20.0).contains(&trim_threshold_dbfs) {
        return fail("'trim_threshold_dbfs' must be between -70 and -20 dBFS");
    }
    let padding_ms = args
        .get("padding_ms")
        .and_then(|v| v.as_u64())
        .map(|v| v as u32)
        .unwrap_or(50)
        .min(500);
    let target_peak_dbfs = args
        .get("target_peak_dbfs")
        .and_then(|v| v.as_f64())
        .map(|v| v as f32)
        .unwrap_or(-1.0);
    if !target_peak_dbfs.is_finite() || !(-12.0..=-0.1).contains(&target_peak_dbfs) {
        return fail("'target_peak_dbfs' must be between -12.0 and -0.1 dBFS");
    }

    let mut changes: Vec<String> = Vec::new();
    if high_pass_hz > 0.0 {
        ParametricEq::high_pass(&mut samples, sample_rate, high_pass_hz);
        changes.push(format!(
            "Applied {high_pass_hz:.0} Hz high-pass rumble filter"
        ));
    }
    let before_trim = samples.len();
    let trimmed = SilenceTrimmer::trim(&samples, sample_rate, trim_threshold_dbfs, padding_ms);
    let trimmed_seconds;
    if trimmed.is_empty() {
        trimmed_seconds = 0.0;
        changes.push("Skipped silence trim (no voiced window crossed the threshold)".to_string());
    } else {
        let removed = before_trim.saturating_sub(trimmed.len());
        trimmed_seconds = removed as f64 / sample_rate as f64;
        if removed > 0 {
            changes.push(format!(
                "Trimmed {:.2}s of leading/trailing silence",
                trimmed_seconds
            ));
        }
        samples = trimmed;
    }
    let gain_db = normalize_peak_limited(&mut samples, target_peak_dbfs);
    if gain_db.abs() >= 0.05 {
        changes.push(format!(
            "Peak normalized to {:.1} dBFS ({:+.1} dB)",
            target_peak_dbfs, gain_db
        ));
    }
    let wav_bytes = match WavEncoder::encode_pcm_to_wav_with_precision(&samples, sample_rate, 1, 16)
    {
        Ok(b) => b,
        Err(e) => return fail(e.to_string()),
    };
    let cleaned_metrics = ReferenceClipMetrics::from_pcm(&samples, sample_rate);
    if changes.is_empty() {
        changes
            .push("Clip was already clean — encoded as standardized 16-bit mono WAV".to_string());
    }
    ToolCallResult::json(&json!({
        "audio_base64": base64_encode(&wav_bytes),
        "sample_rate": sample_rate,
        "original_metrics": original_metrics,
        "cleaned_metrics": cleaned_metrics,
        "changes": changes,
        "trimmed_seconds": trimmed_seconds,
        "gain_db": gain_db,
        "original_preserved": true,
    }))
}

async fn verify_voice(server: &McpServer, args: &Value) -> ToolCallResult {
    let has_test = args
        .get("test_audio_base64")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
        || args
            .get("test_audio_path")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
    if !has_test {
        return fail("'test_audio_base64' is required for voice verification");
    }
    let (test_samples, test_sr, _) =
        match pcm_from_args(args, "test_audio_base64", "test_audio_path").await {
            Ok(v) => v,
            Err(e) => return fail(e),
        };
    let test_emb = voxforge_engine::Qwen3TtsEngine::extract_speaker_embedding(&test_samples);
    let test_prosody = ProsodyMirror::analyze(&test_samples, test_sr);

    let requested_profile_id = args
        .get("voice_profile_id")
        .or_else(|| args.get("profile_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (ref_emb, ref_f0, ref_f1, ref_f2, ref_pace) = if let Some(profile_id) = requested_profile_id
    {
        let profile = match server.voice_profiles.get(profile_id).await {
            Some(p) => Some(p),
            None => {
                let list = server.voice_profiles.list().await;
                list.into_iter()
                    .find(|p| p.name.eq_ignore_ascii_case(profile_id))
            }
        };
        let Some(profile) = profile else {
            return fail(format!("Voice profile '{profile_id}' not found"));
        };
        let emb = if let Some(e) = profile.embedding.clone().filter(|e| !e.is_empty()) {
            Some(e)
        } else {
            let from_b64 = profile
                .reference_audio_base64
                .as_deref()
                .filter(|b64| b64.len() <= MAX_AUDIO_INPUT_BYTES)
                .and_then(|b64| decode_b64_to_pcm(b64).ok())
                .map(|(samples, _, _)| {
                    voxforge_engine::Qwen3TtsEngine::extract_speaker_embedding(&samples)
                });
            let from_path = match from_b64 {
                Some(emb) => Some(emb),
                None => match profile.reference_audio_path.as_deref() {
                    Some(path) => match read_audio_path(path, MAX_AUDIO_INPUT_BYTES).await {
                        Ok(bytes) => run_blocking(move || {
                            WavEncoder::decode_wav_to_mono_pcm16(&bytes)
                                .map(|(samples, _)| {
                                    voxforge_engine::Qwen3TtsEngine::extract_speaker_embedding(
                                        &samples,
                                    )
                                })
                                .map_err(|e| format!("WAV decode error: {e}"))
                        })
                        .await
                        .ok(),
                        Err(_) => None,
                    },
                    None => None,
                },
            };
            from_path
        };
        let Some(emb) = emb else {
            return fail(format!(
                "Voice profile '{profile_id}' has no stored embedding and its reference audio is missing or unreadable"
            ));
        };
        let f0 = profile
            .metadata
            .get("f0_mean_hz")
            .and_then(|s| s.parse().ok())
            .unwrap_or(150.0);
        let f1 = profile
            .metadata
            .get("formant_f1_hz")
            .and_then(|s| s.parse().ok())
            .unwrap_or(500.0);
        let f2 = profile
            .metadata
            .get("formant_f2_hz")
            .and_then(|s| s.parse().ok())
            .unwrap_or(1500.0);
        let pace = profile
            .metadata
            .get("syllable_rate")
            .and_then(|s| s.parse().ok())
            .unwrap_or(4.2);
        (emb, f0, f1, f2, pace)
    } else if args
        .get("reference_audio_base64")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
        || args
            .get("reference_audio_path")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    {
        let (ref_samples, ref_sr, _) =
            match pcm_from_args(args, "reference_audio_base64", "reference_audio_path").await {
                Ok(v) => v,
                Err(e) => return fail(e),
            };
        let emb = voxforge_engine::Qwen3TtsEngine::extract_speaker_embedding(&ref_samples);
        let prosody = ProsodyMirror::analyze(&ref_samples, ref_sr);
        (
            emb,
            prosody.f0_mean_hz,
            prosody.formant_f1_hz,
            prosody.formant_f2_hz,
            prosody.syllable_rate,
        )
    } else {
        return fail("Provide either 'reference_audio_base64' or 'voice_profile_id'");
    };

    let embedding_similarity =
        voxforge_engine::Qwen3TtsEngine::compute_cosine_similarity(&ref_emb, &test_emb);
    let (pitch_ratio, formant_ratio) = pitch_and_formant_agreement(
        ref_f0,
        ref_f1,
        ref_f2,
        test_prosody.f0_mean_hz,
        test_prosody.formant_f1_hz,
        test_prosody.formant_f2_hz,
    );
    let pitch_match_percent = (pitch_ratio * 10_000.0).round() / 100.0;
    let formant_match_percent = (formant_ratio * 100.0).round();
    let timbre_match_percent = ((embedding_similarity.clamp(0.0, 1.0)) * 100.0).round();
    let pace_delta = (ref_pace - test_prosody.syllable_rate).abs();
    let cadence_match_percent =
        ((1.0 - (pace_delta / ref_pace.max(1.0))).clamp(0.0, 1.0) * 100.0).round();
    let timbre_ratio = embedding_similarity.clamp(0.0, 1.0);
    let similarity_score =
        (pitch_ratio * 0.50 + formant_ratio * 0.35 + timbre_ratio * 0.15).clamp(0.0, 1.0);
    let overall_biometric_score = (f64::from(similarity_score) * 1000.0).round() as f32 / 10.0;
    let is_match = pitch_ratio >= IDENTITY_PITCH_FLOOR && formant_ratio >= IDENTITY_FORMANT_FLOOR;
    let confidence_rating = if !is_match {
        "low"
    } else if pitch_ratio >= 0.92 && formant_ratio >= 0.92 {
        "high"
    } else {
        "medium"
    };
    let mut recommendations = Vec::new();
    if is_match {
        recommendations.push(format!(
            "Speaker identity verified: pitch and formant envelope agree with the reference ({overall_biometric_score:.1}% aggregate agreement)."
        ));
    } else {
        recommendations.push(
            "Acoustic disparity detected between reference identity and generated speech."
                .to_string(),
        );
        if pitch_ratio < 0.88 {
            recommendations.push(format!(
                "Pitch offset needed: target is {ref_f0:.1}Hz vs synthesized {:.1}Hz.",
                test_prosody.f0_mean_hz
            ));
        }
        if formant_ratio < 0.85 {
            recommendations.push(
                "Formant envelope mismatch: adjust vocal tract resonance parameters.".to_string(),
            );
        }
    }
    ToolCallResult::json(&json!({
        "similarity_score": similarity_score,
        "embedding_similarity": embedding_similarity,
        "is_match": is_match,
        "confidence_rating": confidence_rating,
        "reference_f0_hz": ref_f0,
        "test_f0_hz": test_prosody.f0_mean_hz,
        "pitch_match_percent": pitch_match_percent,
        "timbre_match_percent": timbre_match_percent,
        "formant_match_percent": formant_match_percent,
        "cadence_match_percent": cadence_match_percent,
        "overall_biometric_score": overall_biometric_score,
        "recommendations": recommendations,
    }))
}

async fn compare_voice_profiles(server: &McpServer, args: &Value) -> ToolCallResult {
    let profile_id_a = required_str(args, "profile_id_a").unwrap_or_default();
    let profile_id_b = required_str(args, "profile_id_b").unwrap_or_default();
    if profile_id_a.is_empty() {
        return fail("Missing required parameter 'profile_id_a'");
    }
    if profile_id_b.is_empty() {
        return fail("Missing required parameter 'profile_id_b'");
    }
    let profile_a = match server.voice_profiles.get(&profile_id_a).await {
        Some(p) => p,
        None => return fail(format!("Voice profile '{}' not found", profile_id_a)),
    };
    let profile_b = match server.voice_profiles.get(&profile_id_b).await {
        Some(p) => p,
        None => return fail(format!("Voice profile '{}' not found", profile_id_b)),
    };
    let emb_a = profile_a.embedding.as_deref().unwrap_or(&[]);
    let emb_b = profile_b.embedding.as_deref().unwrap_or(&[]);
    if emb_a.is_empty() || emb_b.is_empty() {
        return fail("One or both profiles lack an acoustic feature vector");
    }
    let cosine_similarity =
        voxforge_engine::Qwen3TtsEngine::compute_cosine_similarity(emb_a, emb_b);
    let fingerprint = |profile: &VoiceProfile| {
        let read = |key: &str| {
            profile
                .metadata
                .get(key)
                .and_then(|value| value.parse::<f32>().ok())
        };
        match (
            read("f0_mean_hz"),
            read("formant_f1_hz"),
            read("formant_f2_hz"),
        ) {
            (Some(f0), Some(f1), Some(f2)) => Some((f0, f1, f2)),
            _ => None,
        }
    };
    let (is_same_speaker, pitch_match_percent, formant_match_percent, confidence, basis) =
        match (fingerprint(&profile_a), fingerprint(&profile_b)) {
            (Some((a_f0, a_f1, a_f2)), Some((b_f0, b_f1, b_f2))) => {
                let (pitch, formant) =
                    pitch_and_formant_agreement(a_f0, a_f1, a_f2, b_f0, b_f1, b_f2);
                let same = pitch >= IDENTITY_PITCH_FLOOR && formant >= IDENTITY_FORMANT_FLOOR;
                let confidence = if !same {
                    "low"
                } else if pitch >= 0.92 && formant >= 0.92 {
                    "high"
                } else {
                    "medium"
                };
                (
                    same,
                    Some((pitch * 10_000.0).round() / 100.0),
                    Some((formant * 100.0).round()),
                    confidence,
                    "pitch_and_formants",
                )
            }
            _ => (false, None, None, "low", "profile_metadata_missing"),
        };
    ToolCallResult::json(&json!({
        "profile_id_a": profile_id_a,
        "profile_id_b": profile_id_b,
        "cosine_similarity": cosine_similarity,
        "pitch_match_percent": pitch_match_percent,
        "formant_match_percent": formant_match_percent,
        "is_same_speaker": is_same_speaker,
        "confidence": confidence,
        "basis": basis,
    }))
}

async fn blend_voice_profiles(server: &McpServer, args: &Value) -> ToolCallResult {
    let name = str_arg(args, "name").unwrap_or("").to_string();
    if name.trim().is_empty() {
        return fail("The 'name' field cannot be empty");
    }
    if name.len() > 128 {
        return fail("The 'name' field cannot exceed 128 characters");
    }
    let profile_id_a = required_str(args, "profile_id_a").unwrap_or_default();
    let profile_id_b = required_str(args, "profile_id_b").unwrap_or_default();
    if profile_id_a.is_empty() {
        return fail("Missing required parameter 'profile_id_a'");
    }
    if profile_id_b.is_empty() {
        return fail("Missing required parameter 'profile_id_b'");
    }
    let raw_weight = args
        .get("weight_b")
        .and_then(|v| v.as_f64())
        .map(|v| v as f32)
        .unwrap_or(0.5);
    let w_b = if raw_weight.is_finite() {
        raw_weight.clamp(0.0, 1.0)
    } else {
        0.5
    };
    let w_a = 1.0 - w_b;
    let profile_a = match server.voice_profiles.get(&profile_id_a).await {
        Some(p) => p,
        None => return fail(format!("Voice profile '{}' not found", profile_id_a)),
    };
    let profile_b = match server.voice_profiles.get(&profile_id_b).await {
        Some(p) => p,
        None => return fail(format!("Voice profile '{}' not found", profile_id_b)),
    };
    let emb_a = profile_a.embedding.as_deref().unwrap_or(&[]);
    let emb_b = profile_b.embedding.as_deref().unwrap_or(&[]);
    if emb_a.is_empty() || emb_b.is_empty() || emb_a.len() != emb_b.len() {
        return fail(
            "Both profiles must contain non-empty, matching-dimension acoustic feature vectors",
        );
    }
    let mut blended_emb = Vec::with_capacity(emb_a.len());
    let mut sum_sq = 0.0f32;
    for i in 0..emb_a.len() {
        let val = w_a * emb_a[i] + w_b * emb_b[i];
        blended_emb.push(val);
        sum_sq += val * val;
    }
    let norm = sum_sq.sqrt().max(1e-12);
    for val in &mut blended_emb {
        *val /= norm;
    }
    let cosine_similarity_to_a =
        voxforge_engine::Qwen3TtsEngine::compute_cosine_similarity(&blended_emb, emb_a);
    let cosine_similarity_to_b =
        voxforge_engine::Qwen3TtsEngine::compute_cosine_similarity(&blended_emb, emb_b);
    let mut metadata = HashMap::new();
    metadata.insert("engine".to_string(), "qwen3-tts".to_string());
    let source_is_neural = |p: &VoiceProfile| {
        p.metadata.get("zero_shot").map(String::as_str) == Some("true")
            || p.metadata.get("cloning_mode").map(String::as_str) == Some("neural-sidecar")
    };
    if source_is_neural(&profile_a) || source_is_neural(&profile_b) {
        metadata.insert("zero_shot".to_string(), "true".to_string());
    } else {
        metadata.insert("zero_shot".to_string(), "false".to_string());
    }
    metadata.insert("blended".to_string(), "true".to_string());
    metadata.insert(
        "blended_from".to_string(),
        format!("{}:{:.2},{}:{:.2}", profile_a.id, w_a, profile_b.id, w_b),
    );
    let interp_num = |key: &str, def: f32, prec: usize| -> String {
        let va = profile_a
            .metadata
            .get(key)
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(def);
        let vb = profile_b
            .metadata
            .get(key)
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(def);
        format!("{:.*}", prec, w_a * va + w_b * vb)
    };
    metadata.insert("f0_mean_hz".to_string(), interp_num("f0_mean_hz", 150.0, 1));
    metadata.insert(
        "f0_std_semitones".to_string(),
        interp_num("f0_std_semitones", 2.5, 2),
    );
    metadata.insert(
        "formant_f1_hz".to_string(),
        interp_num("formant_f1_hz", 500.0, 1),
    );
    metadata.insert(
        "formant_f2_hz".to_string(),
        interp_num("formant_f2_hz", 1500.0, 1),
    );
    metadata.insert(
        "formant_f3_hz".to_string(),
        interp_num("formant_f3_hz", 2500.0, 1),
    );
    metadata.insert(
        "syllable_rate".to_string(),
        interp_num("syllable_rate", 4.2, 2),
    );
    metadata.insert(
        "spectral_tilt_db".to_string(),
        interp_num("spectral_tilt_db", -6.0, 2),
    );
    metadata.insert(
        "voicing_ratio".to_string(),
        interp_num("voicing_ratio", 0.85, 3),
    );
    metadata.insert("hnr_db".to_string(), interp_num("hnr_db", 18.0, 2));

    let blended_profile = VoiceProfile {
        id: format!("qwen3-blended-{}", uuid::Uuid::new_v4()),
        name: name.trim().to_string(),
        engine_id: "qwen3-tts".to_string(),
        language: if w_a >= 0.5 {
            profile_a.language.clone()
        } else {
            profile_b.language.clone()
        },
        gender: if w_a >= 0.5 {
            profile_a.gender
        } else {
            profile_b.gender
        },
        description: str_arg(args, "description")
            .map(str::to_string)
            .or_else(|| {
                Some(format!(
                    "Acoustic blend of '{}' ({:.0}%) and '{}' ({:.0}%)",
                    profile_a.name,
                    w_a * 100.0,
                    profile_b.name,
                    w_b * 100.0
                ))
            }),
        reference_audio_path: None,
        reference_audio_base64: profile_a.reference_audio_base64.clone(),
        reference_transcript: None,
        embedding: Some(blended_emb),
        clone_capabilities: Some(vec![
            "cross_lingual".to_string(),
            "reference-conditioned".to_string(),
            "blended".to_string(),
        ]),
        similarity_score: Some(cosine_similarity_to_a.min(cosine_similarity_to_b)),
        sample_count: (profile_a.sample_count + profile_b.sample_count).max(2),
        version: 1,
        metadata,
        created_at: chrono::Utc::now(),
        refined_at: None,
    };
    server.voice_profiles.insert(blended_profile.clone()).await;
    ToolCallResult::json(&json!({
        "blended_profile": blended_profile.without_reference_audio(),
        "interpolation_weight_b": w_b,
        "cosine_similarity_to_a": cosine_similarity_to_a,
        "cosine_similarity_to_b": cosine_similarity_to_b,
    }))
}

// ---------------------------------------------------------------------------
// Voice design / in-character composition
// ---------------------------------------------------------------------------

async fn design_voice(server: &McpServer, args: &Value) -> ToolCallResult {
    let payload: VoiceDesignRequest = match serde_json::from_value(args.clone()) {
        Ok(p) => p,
        Err(e) => return fail(format!("Invalid voice design request: {e}")),
    };
    if payload.prompt.trim().is_empty() {
        return fail("Design prompt cannot be empty");
    }
    let mut payload = payload;
    if let Some(dir) = payload.director {
        if !dir.is_finite_all() {
            return fail("Director controls must be finite numbers between -1.0 and 1.0");
        }
        payload.director = Some(dir.clamped());
    }
    let profile = ArchetypeBank::new().design_voice(&payload);
    server.voice_profiles.insert(profile.clone()).await;
    ToolCallResult::json(&profile)
}

async fn compose_in_character(server: &McpServer, args: &Value) -> ToolCallResult {
    let id = args
        .get("voice_id")
        .or_else(|| args.get("id"))
        .or_else(|| args.get("profile_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(id) = id else {
        return fail("Missing required parameter 'voice_id'");
    };
    let profile = match server.voice_profiles.get(id).await {
        Some(p) => p,
        None => return fail(format!("Voice profile '{id}' not found")),
    };
    let persona = args
        .get("persona")
        .and_then(|v| v.as_str())
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .or_else(|| profile.description.clone())
        .unwrap_or_else(|| {
            "Articulate, expressive studio narrator speaking with natural emotional inflection."
                .to_string()
        });
    let prompt = args.get("prompt").and_then(|v| v.as_str()).unwrap_or("");
    let composed_text = if prompt.trim().is_empty() {
        format!("Studio check for {id}: Trajectory verified, acoustic parameters normalized.")
    } else {
        prompt.trim().to_string()
    };
    ToolCallResult::json(&json!({
        "voice_id": id,
        "composed_text": composed_text,
        "persona_used": persona,
    }))
}

// ---------------------------------------------------------------------------
// Shared script-line synthesis (dubbing + batch)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct DubScriptLine {
    speaker: String,
    text: String,
    #[serde(default)]
    start_seconds: Option<f64>,
    #[serde(default)]
    speed: Option<f32>,
    #[serde(default)]
    pitch: Option<f32>,
    #[serde(default)]
    language: Option<String>,
    #[serde(default)]
    instruct: Option<String>,
    #[serde(default)]
    seed: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct DubRequest {
    script: Vec<DubScriptLine>,
    #[serde(default)]
    gap_ms: Option<u32>,
    #[serde(default)]
    response_format: Option<AudioContainerFormat>,
    #[serde(default)]
    precision: Option<u16>,
    #[serde(default)]
    mastering: Option<bool>,
    #[serde(default)]
    allow_tone_match: bool,
}

#[derive(Debug, Serialize)]
struct DubLineResult {
    speaker: String,
    start_seconds: f64,
    duration_seconds: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
struct DubResponse {
    audio_base64: String,
    total_duration_seconds: f64,
    lines: Vec<DubLineResult>,
    sample_rate: u32,
    response_format: AudioContainerFormat,
    content_type: String,
}

struct ScriptLineSpec<'a> {
    speaker: &'a str,
    text: &'a str,
    language: Option<&'a str>,
    instruct: Option<&'a str>,
    speed: f32,
    pitch: f32,
    seed: Option<u64>,
    precision: Option<u16>,
    format: AudioContainerFormat,
    allow_tone_match: bool,
}

const MAX_CUE_START_SECONDS: f64 = 3600.0;
const MAX_GAP_MS: u32 = 60_000;

async fn synthesize_script_line(
    server: &McpServer,
    line: &ScriptLineSpec<'_>,
) -> Result<(Vec<i16>, u32, ClonedSynthesisMeta), String> {
    if let Some(profile) = server.voice_profiles.find(line.speaker).await {
        let target_engine = match server.engine_registry.get(&profile.engine_id).await {
            Some(e) if e.supports_cloning() => Some(e),
            Some(_) | None => server
                .engine_registry
                .get("qwen3-tts")
                .await
                .filter(|e| e.supports_cloning()),
        };
        if let Some(eng) = target_engine {
            let eff_lang = line
                .language
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                .map(voxforge_engine::qwen3::normalize_cloned_target_language);
            let profile_lang = profile.language.trim();
            let profile_lang_opt = (!profile_lang.is_empty()
                && !profile_lang.eq_ignore_ascii_case("AUTO"))
            .then_some(profile_lang);
            let pron_lang = eff_lang
                .as_deref()
                .or(profile_lang_opt)
                .map(str::to_string)
                .or_else(|| {
                    voxforge_engine::qwen3::resolve_pronunciation_language(None, line.text)
                });
            let req = ClonedSynthesisRequest {
                text: server
                    .pronunciation
                    .process_with_language(line.text, pron_lang.as_deref()),
                profile: profile.clone(),
                speed: line.speed,
                pitch: line.pitch,
                format: line.format,
                language: eff_lang,
                instruct: line.instruct.map(str::to_string),
                num_step: None,
                seed: line.seed,
                precision: line.precision,
                preprocess_prompt: None,
                split_sentences: None,
                sentence_pause_ms: None,
                isolate_vocals: None,
                mastering: None,
                mastering_profile: None,
                allow_tone_match: line.allow_tone_match,
            };
            return eng
                .synthesize_cloned_hq_with_meta(&req)
                .await
                .map(|(c, _, meta)| (c.pcm_data, c.sample_rate, meta))
                .map_err(|e| e.to_string());
        }
    }

    let (engine, voice) = server
        .engine_registry
        .resolve_voice(line.speaker)
        .await
        .map_err(|_| {
            format!(
                "Speaker '{}' not found in the engine registry or voice profiles",
                line.speaker
            )
        })?;
    let eff_lang = line
        .language
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
        .map(str::to_string)
        .or_else(|| {
            let voice_lang = voice.language.trim();
            (!voice_lang.is_empty() && !voice_lang.eq_ignore_ascii_case("AUTO"))
                .then(|| voice_lang.to_string())
        })
        .or_else(|| voxforge_engine::qwen3::resolve_pronunciation_language(None, line.text));
    let stripped = strip_paralinguistic_tags(line.text);
    let spoken_text = stripped.as_str();
    let rate_scale = line
        .instruct
        .map(|ins| InstructModulation::from_str_opt(Some(ins)).rate_scale)
        .unwrap_or(1.0);
    let mut chunk = if spoken_text.is_empty() {
        AudioChunk {
            pcm_data: Vec::new(),
            sample_rate: voice.sample_rate_hz.max(8_000),
            channels: 1,
            is_final: true,
        }
    } else {
        let req = SynthesisRequest {
            text: server
                .pronunciation
                .process_with_language(spoken_text, eff_lang.as_deref()),
            voice_id: voice.id,
            speed: (line.speed.clamp(0.25, 4.0) * rate_scale).clamp(0.25, 4.0),
            pitch: line.pitch,
            format: line.format,
        };
        server
            .engine_registry
            .synthesize_cached(engine, &req)
            .await
            .map_err(|e| e.to_string())?
    };
    if let Some(ins) = line.instruct.map(str::trim).filter(|s| !s.is_empty()) {
        if !chunk.pcm_data.is_empty() {
            apply_instruct_style(&mut chunk.pcm_data, chunk.sample_rate, ins);
        }
    }
    apply_paralinguistic_effects(&mut chunk.pcm_data, chunk.sample_rate, line.text);
    Ok((
        chunk.pcm_data,
        chunk.sample_rate,
        ClonedSynthesisMeta::default(),
    ))
}

fn resample_line(pcm: Vec<i16>, src_rate: u32, mix_rate: u32) -> Vec<i16> {
    if src_rate == mix_rate || src_rate == 0 {
        pcm
    } else {
        Resampler::resample(&pcm, src_rate, mix_rate)
    }
}

async fn dub_script(server: &McpServer, args: &Value) -> ToolCallResult {
    let body: DubRequest = match serde_json::from_value(args.clone()) {
        Ok(b) => b,
        Err(e) => return fail(format!("Invalid dubbing request: {e}")),
    };
    if body.script.is_empty() {
        return fail("The 'script' array must contain at least one line");
    }
    if body.script.len() > 500 {
        return fail("The 'script' array cannot exceed 500 lines per request");
    }
    for (i, line) in body.script.iter().enumerate() {
        if line.text.trim().is_empty() {
            return fail(format!("Script line {i} has empty 'text'"));
        }
        if line.text.len() > 10_000 {
            return fail(format!("Script line {i} exceeds 10,000 character limit"));
        }
        if line.speaker.trim().is_empty() {
            return fail(format!("Script line {i} has empty 'speaker'"));
        }
        if let Some(ref lang) = line.language {
            if !voxforge_engine::qwen3::is_valid_language_code(lang) {
                return fail(format!(
                    "Script line {i} has invalid 'language' '{}' (expected BCP-47 e.g. en-US, ml-IN, or AUTO)",
                    lang.trim()
                ));
            }
        }
        if let Some(secs) = line.start_seconds {
            if !secs.is_finite() || secs < 0.0 || secs > MAX_CUE_START_SECONDS {
                return fail(format!(
                    "Script line {i} has 'start_seconds' out of range (0..={MAX_CUE_START_SECONDS})"
                ));
            }
        }
    }
    if let Some(p) = body.precision {
        if !matches!(p, 16 | 24 | 32) {
            return fail(format!("'precision' must be 16, 24, or 32 (got {p})"));
        }
    }
    let format = body.response_format.unwrap_or(AudioContainerFormat::Wav);
    if !matches!(
        format,
        AudioContainerFormat::Wav | AudioContainerFormat::Pcm
    ) {
        return fail(format!(
            "Response format '{format:?}' is not supported for dubbing. Use 'wav' or 'pcm'."
        ));
    }

    let sample_rate: u32 = 24_000;
    let gap_samples = {
        let gap_ms = body.gap_ms.unwrap_or(0).min(MAX_GAP_MS) as usize;
        (gap_ms * sample_rate as usize) / 1000
    };
    struct Segment {
        start_sample: usize,
        pcm: Vec<i16>,
        speaker: String,
        meta: ClonedSynthesisMeta,
    }
    let mut segments: Vec<Segment> = Vec::with_capacity(body.script.len());
    let mut sequential_cursor: usize = 0;

    for line in &body.script {
        let speed = line.speed.unwrap_or(1.0).clamp(0.25, 4.0);
        let pitch = line.pitch.unwrap_or(0.0).clamp(-50.0, 50.0);
        let (pcm_raw, src_rate, meta) = match synthesize_script_line(
            server,
            &ScriptLineSpec {
                speaker: &line.speaker,
                text: &line.text,
                language: line.language.as_deref(),
                instruct: line.instruct.as_deref(),
                speed,
                pitch,
                seed: line.seed,
                precision: body.precision,
                format,
                allow_tone_match: body.allow_tone_match,
            },
        )
        .await
        {
            Ok(v) => v,
            Err(e) => return fail(e),
        };
        let pcm = resample_line(pcm_raw, src_rate, sample_rate);
        let start_sample = if let Some(secs) = line.start_seconds {
            (secs * sample_rate as f64).round() as usize
        } else {
            sequential_cursor
        };
        sequential_cursor = start_sample + pcm.len() + gap_samples;
        segments.push(Segment {
            start_sample,
            pcm,
            speaker: line.speaker.clone(),
            meta,
        });
    }

    let max_total_samples = (MAX_CUE_START_SECONDS as usize + 60) * sample_rate as usize;
    if let Some(over) = segments
        .iter()
        .find(|s| s.start_sample.saturating_add(s.pcm.len()) > max_total_samples)
    {
        return fail(format!(
            "Line for speaker '{}' ends past the maximum mixed length of {} seconds",
            over.speaker,
            (MAX_CUE_START_SECONDS + 60.0) as u64
        ));
    }
    let total_samples = segments
        .iter()
        .map(|s| s.start_sample + s.pcm.len())
        .max()
        .unwrap_or(0)
        .min(max_total_samples);
    let mut mixed_f32: Vec<f32> = vec![0.0f32; total_samples];
    for seg in &segments {
        for (i, &sample) in seg.pcm.iter().enumerate() {
            let idx = seg.start_sample + i;
            if idx < mixed_f32.len() {
                mixed_f32[idx] += sample as f32;
            }
        }
    }
    let max_amp = mixed_f32.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
    let scale = if max_amp > 32000.0 {
        32000.0 / max_amp
    } else {
        1.0
    };
    let mut mixed: Vec<i16> = mixed_f32
        .iter()
        .map(|&s| (s * scale).clamp(-32767.0, 32767.0) as i16)
        .collect();
    BrickwallLimiter::process_sr(&mut mixed, -0.5, sample_rate);
    if body.mastering.unwrap_or(false) {
        MasteringProfile::Broadcast.apply(&mut mixed, sample_rate);
    }
    let lines: Vec<DubLineResult> = segments
        .iter()
        .map(|s| DubLineResult {
            speaker: s.speaker.clone(),
            start_seconds: s.start_sample as f64 / sample_rate as f64,
            duration_seconds: s.pcm.len() as f64 / sample_rate as f64,
            backend: s.meta.backend.clone(),
            device: s.meta.device.clone(),
            warnings: s.meta.warnings.clone(),
        })
        .collect();
    let total_duration_seconds = total_samples as f64 / sample_rate as f64;
    let precision = body.precision.unwrap_or(16);
    let audio_bytes = match format {
        AudioContainerFormat::Pcm => mixed
            .iter()
            .flat_map(|s| s.to_le_bytes())
            .collect::<Vec<u8>>(),
        AudioContainerFormat::Wav => {
            match WavEncoder::encode_pcm_to_wav_with_precision(&mixed, sample_rate, 1, precision) {
                Ok(b) => b,
                Err(e) => return fail(e.to_string()),
            }
        }
        _ => return fail("Response format is not supported for dubbing. Use 'wav' or 'pcm'."),
    };
    let response = DubResponse {
        audio_base64: base64_encode(&audio_bytes),
        total_duration_seconds,
        lines,
        sample_rate,
        response_format: format,
        content_type: format.mime_type().to_string(),
    };
    ToolCallResult::json(&response)
}

// ---------------------------------------------------------------------------
// Batch renderer (stored ZIP + SRT + manifest)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct BatchRenderRequest {
    lines: Vec<BatchRenderLine>,
    #[serde(default)]
    default_voice: Option<String>,
    #[serde(default)]
    gap_ms: Option<u32>,
    #[serde(default)]
    include_srt: Option<bool>,
    #[serde(default)]
    zip_name: Option<String>,
    #[serde(default)]
    allow_tone_match: bool,
    #[serde(default)]
    output_path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct BatchRenderLine {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    voice: Option<String>,
    #[serde(default)]
    speaker: Option<String>,
    text: String,
    #[serde(default)]
    speed: Option<f32>,
    #[serde(default)]
    pitch: Option<f32>,
    #[serde(default)]
    language: Option<String>,
    #[serde(default)]
    instruct: Option<String>,
    #[serde(default)]
    seed: Option<u64>,
}

#[derive(Debug, Serialize)]
struct BatchManifestLine {
    index: usize,
    id: String,
    voice: String,
    filename: String,
    text_chars: usize,
    speed: f32,
    pitch: f32,
    language: Option<String>,
    duration_seconds: f64,
    start_seconds: f64,
    end_seconds: f64,
    bytes: usize,
    sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
struct BatchManifest {
    generated_at: String,
    sample_rate: u32,
    gap_ms: u32,
    line_count: usize,
    total_duration_seconds: f64,
    srt_included: bool,
    lines: Vec<BatchManifestLine>,
}

const MAX_BATCH_LINES: usize = 200;
const MAX_LINE_CHARS: usize = 10_000;
const MAX_TOTAL_CHARS: usize = 200_000;
const BATCH_SAMPLE_RATE: u32 = 24_000;
const MAX_TOTAL_SAMPLES: usize = 20 * 60 * BATCH_SAMPLE_RATE as usize;

fn filename_slug(input: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "line".to_string()
    } else {
        trimmed
    }
}

fn sanitize_zip_name(input: Option<&str>) -> String {
    let raw = input.unwrap_or("voxforge-batch");
    let stem_raw = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("voxforge-batch")
        .trim();
    let stem = stem_raw
        .strip_suffix(".zip")
        .or_else(|| stem_raw.strip_suffix(".ZIP"))
        .unwrap_or(stem_raw);
    let mut clean: String = stem
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ' ' | '.'))
        .collect();
    clean = clean.trim_matches(['.', ' ']).to_string();
    if clean.is_empty() {
        clean = "voxforge-batch".to_string();
    }
    if clean.len() > 80 {
        clean.truncate(80);
    }
    format!("{clean}.zip")
}

fn format_srt_time(seconds: f64) -> String {
    let total_ms = (seconds.max(0.0) * 1000.0).round() as u64;
    let ms = total_ms % 1000;
    let total_s = total_ms / 1000;
    let s = total_s % 60;
    let total_m = total_s / 60;
    let m = total_m % 60;
    let h = total_m / 60;
    format!("{h:02}:{m:02}:{s:02},{ms:03}")
}

fn build_srt(cues: &[(f64, f64, String)]) -> String {
    let mut out = String::new();
    for (i, (start, end, text)) in cues.iter().enumerate() {
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            i + 1,
            format_srt_time(*start),
            format_srt_time(*end),
            text.trim()
        ));
    }
    out
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn build_stored_zip(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    const DOS_TIME: u16 = 0;
    const DOS_DATE: u16 = 0x0021;
    const FLAGS_UTF8: u16 = 0x0800;
    for (name, data) in entries {
        let offset = out.len() as u32;
        let name_bytes = name.as_bytes();
        let crc = crc32(data);
        let size = data.len() as u32;
        let _ = out.write_all(&0x0403_4b50u32.to_le_bytes());
        let _ = out.write_all(&20u16.to_le_bytes());
        let _ = out.write_all(&FLAGS_UTF8.to_le_bytes());
        let _ = out.write_all(&0u16.to_le_bytes());
        let _ = out.write_all(&DOS_TIME.to_le_bytes());
        let _ = out.write_all(&DOS_DATE.to_le_bytes());
        let _ = out.write_all(&crc.to_le_bytes());
        let _ = out.write_all(&size.to_le_bytes());
        let _ = out.write_all(&size.to_le_bytes());
        let _ = out.write_all(&(name_bytes.len() as u16).to_le_bytes());
        let _ = out.write_all(&0u16.to_le_bytes());
        let _ = out.write_all(name_bytes);
        let _ = out.write_all(data);

        let _ = central.write_all(&0x0201_4b50u32.to_le_bytes());
        let _ = central.write_all(&20u16.to_le_bytes());
        let _ = central.write_all(&20u16.to_le_bytes());
        let _ = central.write_all(&FLAGS_UTF8.to_le_bytes());
        let _ = central.write_all(&0u16.to_le_bytes());
        let _ = central.write_all(&DOS_TIME.to_le_bytes());
        let _ = central.write_all(&DOS_DATE.to_le_bytes());
        let _ = central.write_all(&crc.to_le_bytes());
        let _ = central.write_all(&size.to_le_bytes());
        let _ = central.write_all(&size.to_le_bytes());
        let _ = central.write_all(&(name_bytes.len() as u16).to_le_bytes());
        let _ = central.write_all(&0u16.to_le_bytes());
        let _ = central.write_all(&0u16.to_le_bytes());
        let _ = central.write_all(&0u16.to_le_bytes());
        let _ = central.write_all(&0u16.to_le_bytes());
        let _ = central.write_all(&0u32.to_le_bytes());
        let _ = central.write_all(&offset.to_le_bytes());
        let _ = central.write_all(name_bytes);
    }
    let central_offset = out.len() as u32;
    let central_size = central.len() as u32;
    out.extend_from_slice(&central);
    let count = entries.len() as u16;
    let _ = out.write_all(&0x0605_4b50u32.to_le_bytes());
    let _ = out.write_all(&0u16.to_le_bytes());
    let _ = out.write_all(&0u16.to_le_bytes());
    let _ = out.write_all(&count.to_le_bytes());
    let _ = out.write_all(&count.to_le_bytes());
    let _ = out.write_all(&central_size.to_le_bytes());
    let _ = out.write_all(&central_offset.to_le_bytes());
    let _ = out.write_all(&0u16.to_le_bytes());
    out
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn resolve_line_voice<'a>(
    line: &'a BatchRenderLine,
    default_voice: Option<&'a str>,
) -> Option<&'a str> {
    line.voice
        .as_deref()
        .or(line.speaker.as_deref())
        .or(default_voice)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

async fn batch_render(server: &McpServer, args: &Value) -> ToolCallResult {
    let body: BatchRenderRequest = match serde_json::from_value(args.clone()) {
        Ok(b) => b,
        Err(e) => return fail(format!("Invalid batch request: {e}")),
    };
    if body.lines.is_empty() {
        return fail("The 'lines' array must contain at least one line");
    }
    if body.lines.len() > MAX_BATCH_LINES {
        return fail(format!(
            "A batch can contain at most {MAX_BATCH_LINES} lines"
        ));
    }
    let gap_ms = body.gap_ms.unwrap_or(150).min(MAX_GAP_MS);
    let include_srt = body.include_srt.unwrap_or(true);
    let zip_name = sanitize_zip_name(body.zip_name.as_deref());

    let mut total_chars = 0usize;
    let mut voices: Vec<String> = Vec::with_capacity(body.lines.len());
    for (i, line) in body.lines.iter().enumerate() {
        let text = line.text.trim();
        if text.is_empty() {
            return fail(format!("Batch line {} has empty 'text'", i + 1));
        }
        let text_chars = line.text.chars().count();
        if line.text.len() > MAX_LINE_CHARS.saturating_mul(4) || text_chars > MAX_LINE_CHARS {
            return fail(format!(
                "Batch line {} exceeds the {MAX_LINE_CHARS} character limit",
                i + 1
            ));
        }
        total_chars += text_chars;
        if total_chars > MAX_TOTAL_CHARS {
            return fail(format!(
                "Batch text exceeds the {MAX_TOTAL_CHARS} character limit"
            ));
        }
        let Some(voice) = resolve_line_voice(line, body.default_voice.as_deref()) else {
            return fail(format!(
                "Batch line {} has no 'voice' and no 'default_voice' was provided",
                i + 1
            ));
        };
        if let Some(ref lang) = line.language {
            if !voxforge_engine::qwen3::is_valid_language_code(lang) {
                return fail(format!(
                    "Batch line {} has invalid 'language' '{}' (expected BCP-47 e.g. en-US, ml-IN, or AUTO)",
                    i + 1,
                    lang.trim()
                ));
            }
        }
        voices.push(voice.to_string());
    }

    let mut entries: Vec<(String, Vec<u8>)> = Vec::with_capacity(body.lines.len() + 2);
    let mut manifest_lines: Vec<BatchManifestLine> = Vec::with_capacity(body.lines.len());
    let mut cues: Vec<(f64, f64, String)> = Vec::with_capacity(body.lines.len());
    let mut cursor_seconds = 0.0f64;
    let mut total_samples = 0usize;
    let gap_seconds = gap_ms as f64 / 1000.0;

    for (i, line) in body.lines.iter().enumerate() {
        let voice = &voices[i];
        let speed = line.speed.unwrap_or(1.0).clamp(0.25, 4.0);
        let pitch = line.pitch.unwrap_or(0.0).clamp(-50.0, 50.0);
        let (pcm_raw, src_rate, meta) = match synthesize_script_line(
            server,
            &ScriptLineSpec {
                speaker: voice,
                text: line.text.trim(),
                language: line.language.as_deref(),
                instruct: line.instruct.as_deref(),
                speed,
                pitch,
                seed: line.seed,
                precision: Some(16),
                format: AudioContainerFormat::Wav,
                allow_tone_match: body.allow_tone_match,
            },
        )
        .await
        {
            Ok(v) => v,
            Err(e) => return fail(e),
        };
        let pcm = resample_line(pcm_raw, src_rate, BATCH_SAMPLE_RATE);
        if pcm.is_empty() {
            return fail(format!("Batch line {} produced no audio", i + 1));
        }
        total_samples = total_samples.saturating_add(pcm.len());
        if total_samples > MAX_TOTAL_SAMPLES {
            return fail(format!(
                "Rendered batch would exceed the {} minute safety cap; split it into smaller batches",
                MAX_TOTAL_SAMPLES / BATCH_SAMPLE_RATE as usize / 60
            ));
        }
        let wav = match WavEncoder::encode_pcm_to_wav_with_precision(&pcm, BATCH_SAMPLE_RATE, 1, 16)
        {
            Ok(w) => w,
            Err(e) => return fail(e.to_string()),
        };
        let duration = pcm.len() as f64 / BATCH_SAMPLE_RATE as f64;
        let id = line
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("line-{:03}", i + 1));
        let filename = format!("audio/{:03}-{}.wav", i + 1, filename_slug(&id));
        let bytes_len = wav.len();
        let sha256 = sha256_hex(&wav);
        manifest_lines.push(BatchManifestLine {
            index: i + 1,
            id,
            voice: voice.clone(),
            filename: filename.clone(),
            text_chars: line.text.chars().count(),
            speed,
            pitch,
            language: line.language.clone(),
            duration_seconds: duration,
            start_seconds: cursor_seconds,
            end_seconds: cursor_seconds + duration,
            bytes: bytes_len,
            sha256,
            backend: meta.backend,
            device: meta.device,
            warnings: meta.warnings,
        });
        cues.push((cursor_seconds, cursor_seconds + duration, line.text.clone()));
        cursor_seconds += duration + gap_seconds;
        entries.push((filename, wav));
    }
    if include_srt {
        entries.push(("captions.srt".to_string(), build_srt(&cues).into_bytes()));
    }
    let total_duration_seconds = manifest_lines
        .iter()
        .map(|l| l.duration_seconds)
        .sum::<f64>();
    let manifest = BatchManifest {
        generated_at: chrono::Utc::now().to_rfc3339(),
        sample_rate: BATCH_SAMPLE_RATE,
        gap_ms,
        line_count: manifest_lines.len(),
        total_duration_seconds,
        srt_included: include_srt,
        lines: manifest_lines,
    };
    let manifest_bytes = match serde_json::to_vec_pretty(&manifest) {
        Ok(b) => b,
        Err(e) => return fail(format!("Manifest Serialization Error: {e}")),
    };
    entries.push(("manifest.json".to_string(), manifest_bytes));
    let zip = build_stored_zip(&entries);
    let zip_sha = sha256_hex(&zip);

    let mut saved_path: Option<String> = None;
    if let Some(path_str) = body.output_path.as_deref() {
        let safe = match validate_safe_output_path(path_str) {
            Ok(p) => p,
            Err(e) => return fail(e),
        };
        let zip_clone = zip.clone();
        if let Err(e) = run_blocking(move || {
            std::fs::write(&safe, &zip_clone)
                .map_err(|e| format!("Failed saving batch archive to {safe:?}: {e}"))
        })
        .await
        {
            return fail(e);
        }
        saved_path = Some(path_str.trim().to_string());
    }

    let mut payload = json!({
        "zip_name": zip_name,
        "zip_sha256": zip_sha,
        "line_count": manifest.line_count,
        "srt_included": include_srt,
        "manifest": manifest,
        "zip_base64": base64_encode(&zip),
    });
    if let Some(path) = saved_path {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("saved_path".to_string(), json!(path));
        }
    }
    ToolCallResult::json(&payload)
}

// ---------------------------------------------------------------------------
// Longform job checkpoints
// ---------------------------------------------------------------------------

fn active_data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("VOXFORGE_DATA_DIR") {
        let p = PathBuf::from(dir);
        if !p.as_os_str().is_empty() {
            return p;
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("VoxForge");
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    home.join(".voxforge")
}

fn sanitize_job_id(id: &str) -> String {
    let safe: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if safe.is_empty() || safe == "." || safe == ".." {
        "unknown".to_string()
    } else {
        safe
    }
}

fn jobs_base_dir() -> PathBuf {
    let base = active_data_dir().join("jobs");
    if let Err(e) = std::fs::create_dir_all(&base) {
        eprintln!(
            "Failed creating jobs checkpoint dir {}: {e}",
            base.display()
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700)) {
            eprintln!(
                "Failed restricting jobs dir permissions {}: {e}",
                base.display()
            );
        }
    }
    base
}

fn job_work_dir(job_id: &str) -> PathBuf {
    jobs_base_dir().join(sanitize_job_id(job_id))
}

#[derive(Debug, Deserialize)]
struct CreateJobChapter {
    title: String,
    text: String,
    voice_id: String,
    #[serde(default)]
    speed: Option<f32>,
}

async fn manage_jobs(server: &McpServer, args: &Value) -> ToolCallResult {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "list" => {
            let base_dir = jobs_base_dir();
            let jobs = run_blocking(move || {
                let mut jobs = Vec::new();
                if let Ok(entries) = std::fs::read_dir(base_dir) {
                    for entry in entries.flatten() {
                        if entry.path().is_dir() {
                            if let Ok(Some(manifest)) =
                                JobCheckpointManifest::load_from_dir(&entry.path())
                            {
                                jobs.push(manifest);
                            }
                        }
                    }
                }
                Ok(jobs)
            })
            .await;
            match jobs {
                Ok(jobs) => ToolCallResult::json(&json!({ "jobs": jobs })),
                Err(e) => fail(e),
            }
        }
        "create" => {
            let chapters_val = args.get("chapters").cloned().unwrap_or_else(|| json!([]));
            let chapters: Vec<CreateJobChapter> = match serde_json::from_value(chapters_val) {
                Ok(c) => c,
                Err(e) => return fail(format!("Invalid chapters payload: {e}")),
            };
            if chapters.len() > 5000 {
                return fail("Exceeded maximum allowed chapters per job (5,000)");
            }
            let job_id = str_arg(args, "job_id").unwrap_or("").to_string();
            let job_type = str_arg(args, "job_type").unwrap_or("").to_string();
            let title = str_arg(args, "title").unwrap_or("").to_string();
            if job_id.trim().is_empty() {
                return fail("The 'job_id' field must not be empty");
            }
            if job_type.trim().is_empty() {
                return fail("The 'job_type' field must not be empty");
            }
            if title.trim().is_empty() {
                return fail("The 'title' field must not be empty");
            }
            const MAX_CHAPTER_TEXT_BYTES: usize = 5 * 1024 * 1024;
            for (i, ch) in chapters.iter().enumerate() {
                if ch.text.len() > MAX_CHAPTER_TEXT_BYTES {
                    return fail(format!("Chapter {i} exceeds the 5MB text limit"));
                }
                if ch.title.trim().is_empty() {
                    return fail(format!("Chapter {i} has an empty 'title'"));
                }
                if ch.voice_id.trim().is_empty() {
                    return fail(format!("Chapter {i} has an empty 'voice_id'"));
                }
            }
            let work_dir = job_work_dir(&job_id);
            let mut manifest = JobCheckpointManifest::new(job_id, job_type, title);
            for ch in chapters {
                let speed = ch
                    .speed
                    .map(|s| {
                        if s.is_finite() {
                            s.clamp(0.25, 4.0)
                        } else {
                            1.0
                        }
                    })
                    .unwrap_or(1.0);
                manifest.add_chapter(ch.title, ch.text, ch.voice_id, speed);
            }
            let saved = run_blocking(move || {
                manifest
                    .save_to_dir(&work_dir)
                    .map_err(|e| e.to_string())
                    .map(|_| manifest)
            })
            .await;
            match saved {
                Ok(manifest) => ToolCallResult::json(&manifest),
                Err(e) => fail(e),
            }
        }
        "resume" => {
            let job_id = str_arg(args, "job_id").unwrap_or("").to_string();
            if job_id.trim().is_empty() {
                return fail("Missing required parameter 'job_id'");
            }
            let work_dir = job_work_dir(&job_id);
            let loaded = run_blocking(move || {
                JobCheckpointManifest::load_from_dir(&work_dir).map_err(|e| e.to_string())
            })
            .await;
            match loaded {
                Ok(Some(manifest)) => {
                    let remaining_indices = manifest.get_remaining_indices();
                    let is_finished = manifest.is_finished();
                    ToolCallResult::json(&json!({
                        "manifest": manifest,
                        "remaining_indices": remaining_indices,
                        "is_finished": is_finished,
                    }))
                }
                Ok(None) => fail(format!("No resume manifest found for job ID '{job_id}'")),
                Err(e) => fail(e),
            }
        }
        "complete" => {
            let job_id = str_arg(args, "job_id").unwrap_or("").to_string();
            if job_id.trim().is_empty() {
                return fail("Missing required parameter 'job_id'");
            }
            let output_path = str_arg(args, "output_path")
                .unwrap_or("")
                .trim()
                .to_string();
            if output_path.is_empty() || output_path.len() > 512 {
                return fail("The 'output_path' field must be 1-512 characters");
            }
            let sha256 = str_arg(args, "sha256").unwrap_or("").trim().to_string();
            if sha256.is_empty() || sha256.len() > 128 {
                return fail("The 'sha256' field must be 1-128 characters");
            }
            let chapter_index = args
                .get("chapter_index")
                .and_then(|v| v.as_u64())
                .map(|v| v as usize);
            let Some(chapter_index) = chapter_index else {
                return fail("Missing required parameter 'chapter_index'");
            };
            let duration_ms = args
                .get("duration_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let work_dir = job_work_dir(&job_id);
            let completed = run_blocking(move || {
                let mut manifest = JobCheckpointManifest::load_from_dir(&work_dir)
                    .map_err(|e| e.to_string())?
                    .ok_or_else(|| format!("No resume manifest found for job ID '{job_id}'"))?;
                if chapter_index >= manifest.chapters.len() {
                    return Err(format!(
                        "Chapter index {} is out of range for a job with {} chapters",
                        chapter_index,
                        manifest.chapters.len()
                    ));
                }
                manifest.mark_completed(chapter_index, output_path, duration_ms, sha256);
                manifest.save_to_dir(&work_dir).map_err(|e| e.to_string())?;
                Ok(manifest)
            })
            .await;
            match completed {
                Ok(manifest) => ToolCallResult::json(&manifest),
                Err(e) => fail(e),
            }
        }
        "parse" | "parse_manuscript" => {
            let manuscript_text = str_arg(args, "manuscript_text").unwrap_or("");
            if manuscript_text.trim().is_empty() {
                return fail("The 'manuscript_text' field cannot be empty");
            }
            if manuscript_text.len() > 10 * 1024 * 1024 {
                return fail(
                    "Manuscript payload exceeds maximum permitted size of 10MB (~2,000,000 words)",
                );
            }
            let default_voice = args
                .get("default_voice")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("en-US-AriaNeural");
            let default_speed = args
                .get("default_speed")
                .and_then(|v| v.as_f64())
                .map(|v| v as f32)
                .filter(|s| s.is_finite())
                .unwrap_or(1.0)
                .clamp(0.5, 2.5);
            let title = args
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("Untitled Audiobook")
                .to_string();
            let chapters = JobCheckpointManifest::parse_manuscript(
                manuscript_text,
                default_voice,
                default_speed,
            );
            let total_words: usize = chapters
                .iter()
                .map(|c| c.text.split_whitespace().count())
                .sum();
            let estimated_duration_minutes = total_words as f32 / 150.0;
            let job_id = args
                .get("job_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let manifest = if let Some(job_id) = job_id.filter(|_| !chapters.is_empty()) {
                let work_dir = job_work_dir(&job_id);
                let mut m =
                    JobCheckpointManifest::new(job_id, "audiobook".to_string(), title.clone());
                for ch in &chapters {
                    m.add_chapter(
                        ch.title.clone(),
                        ch.text.clone(),
                        ch.voice_id.clone(),
                        ch.speed,
                    );
                }
                let saved = run_blocking(move || {
                    m.save_to_dir(&work_dir)
                        .map_err(|e| e.to_string())
                        .map(|_| m)
                })
                .await;
                match saved {
                    Ok(m) => Some(m),
                    Err(e) => return fail(e),
                }
            } else {
                None
            };
            let mut payload = json!({
                "title": title,
                "total_words": total_words,
                "total_chapters": chapters.len(),
                "estimated_duration_minutes": estimated_duration_minutes,
                "chapters": chapters,
            });
            if let Some(m) = manifest {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("manifest".to_string(), json!(m));
                }
            }
            let _ = server;
            ToolCallResult::json(&payload)
        }
        other => fail(format!("Unknown jobs action '{other}'")),
    }
}

// ---------------------------------------------------------------------------
// Cluster workers
// ---------------------------------------------------------------------------

async fn manage_workers(server: &McpServer, args: &Value) -> ToolCallResult {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "list" => {
            let workers = server.worker_pool.list().await;
            ToolCallResult::json(&json!({
                "count": workers.len(),
                "workers": workers,
            }))
        }
        "register" => {
            let body: WorkerRegistration = match serde_json::from_value(args.clone()) {
                Ok(b) => b,
                Err(e) => return fail(format!("Invalid worker registration: {e}")),
            };
            if body.address.trim().is_empty() {
                return fail("The worker 'address' field cannot be empty");
            }
            if body.capacity == 0 {
                return fail("Worker 'capacity' must be at least 1");
            }
            let node = server.worker_pool.register(body).await;
            ToolCallResult::json(&node)
        }
        "get" => {
            let Some(id_str) = args.get("worker_id").and_then(|v| v.as_str()) else {
                return fail("Missing required parameter 'worker_id'");
            };
            let id: uuid::Uuid = match id_str.parse() {
                Ok(id) => id,
                Err(_) => return fail(format!("Invalid worker ID '{id_str}'")),
            };
            match server.worker_pool.get(&id).await {
                Some(node) => ToolCallResult::json(&node),
                None => fail(format!("Worker '{id}' not found in cluster pool")),
            }
        }
        "delete" | "deregister" => {
            let Some(id_str) = args.get("worker_id").and_then(|v| v.as_str()) else {
                return fail("Missing required parameter 'worker_id'");
            };
            let id: uuid::Uuid = match id_str.parse() {
                Ok(id) => id,
                Err(_) => return fail(format!("Invalid worker ID '{id_str}'")),
            };
            match server.worker_pool.deregister(&id).await {
                Some(_) => ToolCallResult::json(&json!({
                    "deleted": true,
                    "worker_id": id.to_string(),
                })),
                None => fail(format!("Worker '{id}' not found in cluster pool")),
            }
        }
        "heartbeat" => {
            let Some(id_str) = args.get("worker_id").and_then(|v| v.as_str()) else {
                return fail("Missing required parameter 'worker_id'");
            };
            let id: uuid::Uuid = match id_str.parse() {
                Ok(id) => id,
                Err(_) => return fail(format!("Invalid worker ID '{id_str}'")),
            };
            match server.worker_pool.heartbeat(&id).await {
                Ok(node) => ToolCallResult::json(&node),
                Err(voxforge_core::error::VoxForgeError::Storage(_)) => {
                    fail(format!("Worker '{id}' not found in cluster pool"))
                }
                Err(e) => fail(e.to_string()),
            }
        }
        other => fail(format!("Unknown workers action '{other}'")),
    }
}

// ---------------------------------------------------------------------------
// Voice CI
// ---------------------------------------------------------------------------

fn voice_ci_error(err: VoiceCiError) -> String {
    err.to_string()
}

async fn voice_ci(server: &McpServer, args: &Value) -> ToolCallResult {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "list" => {
            let profiles = server.voice_ci_store.list().await;
            ToolCallResult::json(&profiles)
        }
        "create" | "capture" => {
            let body: CreateProfileRequest = match serde_json::from_value(args.clone()) {
                Ok(b) => b,
                Err(e) => return fail(format!("Invalid voice CI request: {e}")),
            };
            let profile = match capture_profile(
                &server.voice_ci_store,
                &server.engine_registry,
                &body.engine_id,
                &body.voice_id,
            )
            .await
            {
                Ok(p) => p,
                Err(e) => return fail(voice_ci_error(e)),
            };
            ToolCallResult::json(&profile)
        }
        "compare" => {
            let body: CompareRequest = match serde_json::from_value(args.clone()) {
                Ok(b) => b,
                Err(e) => return fail(format!("Invalid voice CI compare request: {e}")),
            };
            let report = match compare_profile(
                &server.voice_ci_store,
                &server.engine_registry,
                &body.profile_id,
                body.latency_threshold_pct,
                body.success_threshold,
            )
            .await
            {
                Ok(r) => r,
                Err(e) => return fail(voice_ci_error(e)),
            };
            ToolCallResult::json(&report)
        }
        other => fail(format!("Unknown voice_ci action '{other}'")),
    }
}

// ---------------------------------------------------------------------------
// A/B testing
// ---------------------------------------------------------------------------

async fn run_ab_test(server: &McpServer, args: &Value) -> ToolCallResult {
    let include_audio = args
        .get("include_audio")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let scenario_value = if let Some(scenario) = args.get("scenario") {
        scenario.clone()
    } else {
        let mut v = args.clone();
        if let Some(obj) = v.as_object_mut() {
            obj.remove("include_audio");
        }
        v
    };
    let scenario: AbTestScenario = match serde_json::from_value(scenario_value) {
        Ok(s) => s,
        Err(e) => return fail(format!("Invalid A/B test scenario: {e}")),
    };
    if scenario.text.trim().is_empty() {
        return fail("A/B test scenario requires non-empty test text");
    }
    if scenario.text.len() > 50_000 {
        return fail("The 'text' parameter cannot exceed 50,000 characters per scenario");
    }
    let runner = AbTestRunner::new(server.engine_registry.clone());
    if include_audio {
        match runner.run_comparison_with_audio(&scenario).await {
            Ok((comparison, wav_a, wav_b)) => {
                let mut payload = match serde_json::to_value(&comparison) {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("audio_a_base64".to_string(), json!(base64_encode(&wav_a)));
                    obj.insert("audio_b_base64".to_string(), json!(base64_encode(&wav_b)));
                }
                ToolCallResult::json(&payload)
            }
            Err(e) => fail(e.to_string()),
        }
    } else {
        match runner.run_comparison(&scenario).await {
            Ok(comparison) => ToolCallResult::json(&comparison),
            Err(e) => fail(e.to_string()),
        }
    }
}

// ---------------------------------------------------------------------------
// Voice identities
// ---------------------------------------------------------------------------

async fn manage_voice_identities(server: &McpServer, args: &Value) -> ToolCallResult {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "list" => {
            let identities = server.voice_identities.list().await;
            ToolCallResult::json(&json!({
                "count": identities.len(),
                "identities": identities,
            }))
        }
        "get" => {
            let Some(id) = args
                .get("id")
                .or_else(|| args.get("identity_id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return fail("Missing required parameter 'id'");
            };
            match server.voice_identities.get(id).await {
                Some(identity) => ToolCallResult::json(&identity),
                None => fail(format!("Voice identity '{id}' not found")),
            }
        }
        "register" | "upsert" => {
            let body: VoiceIdentity = match serde_json::from_value(args.clone()) {
                Ok(b) => b,
                Err(e) => return fail(format!("Invalid voice identity: {e}")),
            };
            if body.id.trim().is_empty() {
                return fail("The 'id' field cannot be empty");
            }
            if body.display_name.trim().is_empty() {
                return fail("The 'display_name' field cannot be empty");
            }
            server.voice_identities.register(body.clone()).await;
            ToolCallResult::json(&body)
        }
        "delete" | "remove" => {
            let Some(id) = args
                .get("id")
                .or_else(|| args.get("identity_id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return fail("Missing required parameter 'id'");
            };
            match server.voice_identities.remove(id).await {
                Some(_) => ToolCallResult::json(&json!({
                    "deleted": true,
                    "id": id,
                })),
                None => fail(format!("Voice identity '{id}' not found")),
            }
        }
        other => fail(format!("Unknown voice_identities action '{other}'")),
    }
}

// ---------------------------------------------------------------------------
// ASR engine listing
// ---------------------------------------------------------------------------

async fn list_asr_engines(server: &McpServer) -> ToolCallResult {
    let engines = server.asr_registry.list().await;
    ToolCallResult::json(&json!({
        "count": engines.len(),
        "engines": engines,
    }))
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

pub(crate) async fn execute_extra_tool(
    server: &McpServer,
    name: &str,
    args: &Value,
) -> Option<ToolCallResult> {
    let result = match name {
        "assess_reference_audio" => assess_reference_audio(args).await,
        "clean_reference_audio" => clean_reference_audio(args).await,
        "verify_voice" => verify_voice(server, args).await,
        "compare_voice_profiles" => compare_voice_profiles(server, args).await,
        "blend_voice_profiles" => blend_voice_profiles(server, args).await,
        "design_voice" => design_voice(server, args).await,
        "compose_in_character" => compose_in_character(server, args).await,
        "dub_script" => dub_script(server, args).await,
        "batch_render" => batch_render(server, args).await,
        "manage_jobs" => manage_jobs(server, args).await,
        "manage_workers" => manage_workers(server, args).await,
        "voice_ci" => voice_ci(server, args).await,
        "run_ab_test" => run_ab_test(server, args).await,
        "manage_voice_identities" => manage_voice_identities(server, args).await,
        "list_asr_engines" => list_asr_engines(server).await,
        _ => return None,
    };
    Some(result)
}
