//! Nominal and measured Edge-TTS base voice fundamental frequency (F0) cache.

use std::collections::HashMap;
use std::sync::OnceLock;

use super::lang::EDGE_TTS_LANG_TABLE;
use crate::traits::{SynthesisRequest, TtsEngine};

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
