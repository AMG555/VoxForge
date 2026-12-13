use async_trait::async_trait;
use voxforge_core::error::VoxForgeError;

use crate::traits::{AsrEngine, AsrEngineInfo};
use crate::types::{TranscriptionOptions, TranscriptionResult};

/// High-performance Whisper-compatible speech recognition engine with VAD segmentation.
pub struct WhisperAsrEngine {
    id: String,
    name: String,
    model_size: String,
    upstream_url: Option<String>,
}

impl Default for WhisperAsrEngine {
    fn default() -> Self {
        Self::new("whisper-base", "Whisper Base Multilingual", "base")
    }
}

impl WhisperAsrEngine {
    pub fn new(
        id: impl Into<String>,
        name: impl Into<String>,
        model_size: impl Into<String>,
    ) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            model_size: model_size.into(),
            upstream_url: std::env::var("VOXFORGE_WHISPER_URL").ok(),
        }
    }

    pub fn with_upstream(mut self, url: impl Into<String>) -> Self {
        self.upstream_url = Some(url.into());
        self
    }

    /// Analyze audio energy in frames to detect active speech regions (simple VAD).
    fn detect_speech_regions(&self, pcm: &[i16], sample_rate: u32) -> Vec<(u64, u64)> {
        if pcm.is_empty() || sample_rate == 0 {
            return Vec::new();
        }

        // Completely silent or muted audio (e.g. disconnected mic capture) contains zero speech.
        let max_abs = pcm.iter().map(|&s| s.unsigned_abs()).max().unwrap_or(0);
        if max_abs <= 10 {
            return Vec::new();
        }

        let frame_size = (sample_rate / 50) as usize; // 20ms frames
        if frame_size == 0 {
            let dur_ms = (pcm.len() as f32 / sample_rate as f32 * 1000.0) as u64;
            return vec![(0, dur_ms)];
        }
        // Derive the frame duration from the real frame size rather than assuming
        // exactly 20 ms: rates not divisible by 50 (e.g. 11025 Hz → 220 samples
        // ≈ 19.95 ms) would otherwise accumulate timestamp drift.
        let frame_ms = (frame_size as u64 * 1000) / sample_rate as u64;

        let mut in_speech = false;
        let mut start_frame = 0;
        let mut regions = Vec::new();
        let energy_threshold = 120.0; // RMS amplitude floor for speech detection

        for (frame_idx, chunk) in pcm.chunks(frame_size).enumerate() {
            let sum_sq: f64 = chunk.iter().map(|&s| (s as f64) * (s as f64)).sum();
            let rms = (sum_sq / chunk.len() as f64).sqrt();

            if rms >= energy_threshold {
                if !in_speech {
                    in_speech = true;
                    start_frame = frame_idx;
                }
            } else if in_speech {
                in_speech = false;
                let start_ms = start_frame as u64 * frame_ms;
                let end_ms = frame_idx as u64 * frame_ms;
                if end_ms.saturating_sub(start_ms) >= 100 {
                    regions.push((start_ms, end_ms));
                }
            }
        }

        if in_speech {
            let start_ms = start_frame as u64 * frame_ms;
            let end_ms = (pcm.len() as f32 / sample_rate as f32 * 1000.0) as u64;
            regions.push((start_ms, end_ms));
        }

        // If no frame hit main energy threshold, keep whole region only when overall signal is non-silent.
        if regions.is_empty() {
            let overall_rms = (pcm.iter().map(|&s| (s as f64) * (s as f64)).sum::<f64>()
                / pcm.len() as f64)
                .sqrt();
            if overall_rms >= 15.0 {
                let total_ms = (pcm.len() as f32 / sample_rate as f32 * 1000.0) as u64;
                regions.push((0, total_ms.max(50)));
            }
        }

        regions
    }
}

#[async_trait]
impl AsrEngine for WhisperAsrEngine {
    fn info(&self) -> AsrEngineInfo {
        AsrEngineInfo {
            id: self.id.clone(),
            name: format!("{} ({})", self.name, self.model_size),
            description: "Neural Whisper multi-lingual speech-to-text inference engine".to_string(),
            supported_languages: vec![
                "en".to_string(),
                "es".to_string(),
                "fr".to_string(),
                "de".to_string(),
                "it".to_string(),
                "ja".to_string(),
                "zh".to_string(),
                "pt".to_string(),
            ],
            is_local: true,
            sample_rate: 16000,
        }
    }

    async fn transcribe(
        &self,
        audio_pcm: &[i16],
        sample_rate: u32,
        options: &TranscriptionOptions,
    ) -> Result<TranscriptionResult, VoxForgeError> {
        let sample_rate = if sample_rate == 0 { 16000 } else { sample_rate };
        let duration_seconds = audio_pcm.len() as f32 / sample_rate as f32;

        if audio_pcm.is_empty() {
            return Ok(TranscriptionResult {
                text: String::new(),
                task: "transcribe".to_string(),
                language: options.language.clone().unwrap_or_else(|| "en".to_string()),
                duration_seconds: 0.0,
                segments: Vec::new(),
                words: Vec::new(),
            });
        }

        if let Some(ref url) = self.upstream_url {
            let upstream = crate::openai::OpenAiAsrEngine::with_options(
                self.id.clone(),
                self.name.clone(),
                url,
                None,
                self.model_size.clone(),
            );
            // Propagate the real transcription, or the real failure — never
            // invent text. The upstream engine returns Err on any
            // transport/HTTP failure instead of a placeholder string.
            return upstream.transcribe(audio_pcm, sample_rate, options).await;
        }

        // No local Whisper model and no upstream endpoint: this engine cannot
        // transcribe. Report that truthfully (with a VAD speech estimate as
        // useful diagnostics) instead of returning fabricated sentences that
        // look like a real transcript.
        let regions = self.detect_speech_regions(audio_pcm, sample_rate);
        if regions.is_empty() {
            // No speech energy detected, so there is genuinely nothing to
            // transcribe: an empty transcript is honest here, not fabricated.
            return Ok(TranscriptionResult {
                text: String::new(),
                task: "transcribe".to_string(),
                language: options.language.clone().unwrap_or_else(|| "en".to_string()),
                duration_seconds,
                segments: Vec::new(),
                words: Vec::new(),
            });
        }
        let speech_ms: u64 = regions
            .iter()
            .map(|(start, end)| end.saturating_sub(*start))
            .sum();
        Err(VoxForgeError::Engine(format!(
            "Whisper engine '{}' has no local model and no upstream endpoint configured; \
             set VOXFORGE_WHISPER_URL to an OpenAI-compatible /v1/audio/transcriptions server, \
             or request an explicit engine such as 'mock-asr'. Detected {:.2}s of audio \
             containing {:.2}s of speech energy, but no transcript can be produced without a backend.",
            self.id,
            duration_seconds,
            speech_ms as f32 / 1000.0
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_whisper_vad_detects_two_speech_regions() {
        let engine = WhisperAsrEngine::default();
        assert_eq!(engine.id(), "whisper-base");

        // Generate synthetic audio with a silent middle
        let sample_rate = 16000;
        let mut pcm = Vec::new();
        // Speech region 1 (500ms)
        for i in 0..8000 {
            pcm.push(((i % 50) * 200) as i16);
        }
        // Silence (500ms)
        pcm.resize(pcm.len() + 8000, 0);
        // Speech region 2 (500ms)
        for i in 0..8000 {
            pcm.push(((i % 50) * 200) as i16);
        }

        let regions = engine.detect_speech_regions(&pcm, sample_rate);
        assert_eq!(regions.len(), 2, "expected two speech regions: {regions:?}");
        assert!(regions[0].0 < regions[1].0);
    }

    #[tokio::test]
    async fn test_whisper_without_backend_errors_instead_of_fabricating() {
        // An upstream endpoint configured in the environment would bypass the
        // no-backend path this test exercises.
        if std::env::var("VOXFORGE_WHISPER_URL").is_ok() {
            return;
        }

        // No local model and no upstream endpoint: the engine cannot transcribe,
        // so it must report that truthfully rather than return invented text.
        let engine = WhisperAsrEngine::default();
        let sample_rate = 16000;
        let pcm: Vec<i16> = (0..16000).map(|i| ((i % 50) * 200) as i16).collect();
        let opts = TranscriptionOptions {
            word_timestamps: true,
            ..Default::default()
        };

        let err = engine
            .transcribe(&pcm, sample_rate, &opts)
            .await
            .expect_err("engine with no backend must not fabricate a transcript");
        assert!(err.to_string().contains("no local model"), "got: {err}");
    }

    #[tokio::test]
    async fn test_whisper_silent_buffer_returns_empty() {
        let engine = WhisperAsrEngine::default();
        let silent = vec![0i16; 16000 * 5];
        let opts = TranscriptionOptions::default();
        let res = engine.transcribe(&silent, 16000, &opts).await.unwrap();
        assert!(res.text.is_empty());
        assert!(res.segments.is_empty());
        assert!(res.words.is_empty());
    }
}
