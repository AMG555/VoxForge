use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Instant;
use voxforge_audio::{AudioAnalyzer, AudioQualityMetrics, WavEncoder};
use voxforge_core::error::{Result, VoxForgeError};

use crate::registry::EngineRegistry;
use crate::traits::SynthesisRequest;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AbTestScenario {
    pub name: String,
    pub text: String,
    pub variant_a: SynthesisRequest,
    pub variant_b: SynthesisRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VariantResult {
    pub engine_id: String,
    pub voice_id: String,
    pub latency_ms: f64,
    pub audio_duration_seconds: f64,
    pub realtime_factor: f64,
    pub metrics: AudioQualityMetrics,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AbTestComparison {
    pub scenario_name: String,
    pub variant_a: VariantResult,
    pub variant_b: VariantResult,
    pub latency_delta_ms: f64,
    pub speedup_ratio: f64,
    pub rms_delta_db: f32,
    pub faster_variant: String,
    pub recommended_variant: String,
    pub summary: String,
}

fn choose_faster_variant(latency_a_ms: f64, latency_b_ms: f64) -> &'static str {
    if (latency_a_ms - latency_b_ms).abs() < 0.1 {
        "EQUAL"
    } else if latency_a_ms < latency_b_ms {
        "A"
    } else {
        "B"
    }
}

/// Pick the better variant: audible audio first, then fewer clipped samples,
/// then lower synthesis latency (A wins an exact tie).
fn choose_recommended_variant(
    metrics_a: &AudioQualityMetrics,
    metrics_b: &AudioQualityMetrics,
    latency_a_ms: f64,
    latency_b_ms: f64,
) -> (&'static str, &'static str) {
    if metrics_a.is_silent != metrics_b.is_silent {
        return if metrics_a.is_silent {
            ("B", "non-silent audio")
        } else {
            ("A", "non-silent audio")
        };
    }
    if metrics_a.clipping_samples_count != metrics_b.clipping_samples_count {
        return if metrics_a.clipping_samples_count < metrics_b.clipping_samples_count {
            ("A", "fewer clipped samples")
        } else {
            ("B", "fewer clipped samples")
        };
    }
    if (latency_a_ms - latency_b_ms).abs() < 0.1 {
        return ("A", "equal latency tiebreak");
    }
    if latency_a_ms < latency_b_ms {
        ("A", "lower latency")
    } else {
        ("B", "lower latency")
    }
}

pub struct AbTestRunner {
    engine_registry: Arc<EngineRegistry>,
}

impl AbTestRunner {
    pub fn new(engine_registry: Arc<EngineRegistry>) -> Self {
        Self { engine_registry }
    }

    pub async fn run_comparison(&self, scenario: &AbTestScenario) -> Result<AbTestComparison> {
        let (comparison, _, _) = self.run_comparison_inner(scenario, false).await?;
        Ok(comparison)
    }

    /// Run the comparison and also return the exact synthesized WAV bytes for
    /// both variants so callers do not have to synthesize the same text twice.
    pub async fn run_comparison_with_audio(
        &self,
        scenario: &AbTestScenario,
    ) -> Result<(AbTestComparison, Vec<u8>, Vec<u8>)> {
        let (comparison, wav_a, wav_b) = self.run_comparison_inner(scenario, true).await?;
        match (wav_a, wav_b) {
            (Some(a), Some(b)) => Ok((comparison, a, b)),
            _ => Err(VoxForgeError::Internal(
                "A/B test audio encoding did not produce both variants".to_string(),
            )),
        }
    }

    async fn run_comparison_inner(
        &self,
        scenario: &AbTestScenario,
        include_audio: bool,
    ) -> Result<(AbTestComparison, Option<Vec<u8>>, Option<Vec<u8>>)> {
        let (engine_a, _) = self
            .engine_registry
            .resolve_voice(&scenario.variant_a.voice_id)
            .await?;
        let (engine_b, _) = self
            .engine_registry
            .resolve_voice(&scenario.variant_b.voice_id)
            .await?;

        // Execute Variant A
        let mut req_a = scenario.variant_a.clone();
        req_a.text = scenario.text.clone();
        let start_a = Instant::now();
        let chunk_a = engine_a.synthesize(&req_a).await?;
        let elapsed_a = start_a.elapsed();
        let latency_a_ms = elapsed_a.as_secs_f64() * 1000.0;
        let metrics_a =
            AudioAnalyzer::analyze_pcm16(&chunk_a.pcm_data, chunk_a.sample_rate, chunk_a.channels);
        let rtf_a = if metrics_a.duration_seconds > 0.0 {
            elapsed_a.as_secs_f64() / metrics_a.duration_seconds
        } else {
            0.0
        };
        let wav_a = if include_audio {
            Some(WavEncoder::encode_pcm16_to_wav(
                &chunk_a.pcm_data,
                chunk_a.sample_rate,
                chunk_a.channels,
            )?)
        } else {
            None
        };

        // Execute Variant B
        let mut req_b = scenario.variant_b.clone();
        req_b.text = scenario.text.clone();
        let start_b = Instant::now();
        let chunk_b = engine_b.synthesize(&req_b).await?;
        let elapsed_b = start_b.elapsed();
        let latency_b_ms = elapsed_b.as_secs_f64() * 1000.0;
        let metrics_b =
            AudioAnalyzer::analyze_pcm16(&chunk_b.pcm_data, chunk_b.sample_rate, chunk_b.channels);
        let rtf_b = if metrics_b.duration_seconds > 0.0 {
            elapsed_b.as_secs_f64() / metrics_b.duration_seconds
        } else {
            0.0
        };
        let wav_b = if include_audio {
            Some(WavEncoder::encode_pcm16_to_wav(
                &chunk_b.pcm_data,
                chunk_b.sample_rate,
                chunk_b.channels,
            )?)
        } else {
            None
        };

        let latency_delta_ms = latency_b_ms - latency_a_ms;
        let speedup_ratio = if latency_b_ms > 0.0 {
            latency_a_ms / latency_b_ms
        } else {
            1.0
        };
        let rms_delta_db = metrics_b.rms_dbfs - metrics_a.rms_dbfs;

        let faster_variant = choose_faster_variant(latency_a_ms, latency_b_ms).to_string();
        let (recommended_variant, rationale) =
            choose_recommended_variant(&metrics_a, &metrics_b, latency_a_ms, latency_b_ms);

        let summary = format!(
            "Variant {} recommended ({}). Latency: A={:.2}ms, B={:.2}ms (B-A {:+.2}ms). RMS: A={:.1}dBFS, B={:.1}dBFS.",
            recommended_variant,
            rationale,
            latency_a_ms,
            latency_b_ms,
            latency_delta_ms,
            metrics_a.rms_dbfs,
            metrics_b.rms_dbfs
        );

        Ok((
            AbTestComparison {
                scenario_name: scenario.name.clone(),
                variant_a: VariantResult {
                    engine_id: engine_a.id().to_string(),
                    voice_id: scenario.variant_a.voice_id.clone(),
                    latency_ms: latency_a_ms,
                    audio_duration_seconds: metrics_a.duration_seconds,
                    realtime_factor: rtf_a,
                    metrics: metrics_a,
                },
                variant_b: VariantResult {
                    engine_id: engine_b.id().to_string(),
                    voice_id: scenario.variant_b.voice_id.clone(),
                    latency_ms: latency_b_ms,
                    audio_duration_seconds: metrics_b.duration_seconds,
                    realtime_factor: rtf_b,
                    metrics: metrics_b,
                },
                latency_delta_ms,
                speedup_ratio,
                rms_delta_db,
                faster_variant,
                recommended_variant: recommended_variant.to_string(),
                summary,
            },
            wav_a,
            wav_b,
        ))
    }

    pub async fn run_batch(&self, scenarios: &[AbTestScenario]) -> Result<Vec<AbTestComparison>> {
        let mut results = Vec::with_capacity(scenarios.len());
        for scenario in scenarios {
            let res = self.run_comparison(scenario).await?;
            results.push(res);
        }
        Ok(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn metrics(is_silent: bool, clipping_samples_count: usize) -> AudioQualityMetrics {
        AudioQualityMetrics {
            duration_seconds: 1.0,
            sample_rate: 24000,
            channels: 1,
            total_samples: 24000,
            peak_amplitude: 10000,
            peak_dbfs: -6.0,
            rms_amplitude: 0.2,
            rms_dbfs: -14.0,
            clipping_samples_count,
            is_silent,
            snr_estimate_db: 30.0,
        }
    }

    #[test]
    fn faster_variant_handles_equal_and_sides() {
        assert_eq!(choose_faster_variant(100.0, 100.04), "EQUAL");
        assert_eq!(choose_faster_variant(100.0, 200.0), "A");
        assert_eq!(choose_faster_variant(200.0, 100.0), "B");
    }

    #[test]
    fn recommendation_prefers_audible_audio() {
        let (winner, reason) =
            choose_recommended_variant(&metrics(true, 0), &metrics(false, 5), 10.0, 500.0);
        assert_eq!((winner, reason), ("B", "non-silent audio"));
        let (winner, reason) =
            choose_recommended_variant(&metrics(false, 3), &metrics(true, 0), 500.0, 10.0);
        assert_eq!((winner, reason), ("A", "non-silent audio"));
    }

    #[test]
    fn recommendation_prefers_fewer_clipped_samples() {
        let (winner, reason) =
            choose_recommended_variant(&metrics(false, 4), &metrics(false, 2), 100.0, 500.0);
        assert_eq!((winner, reason), ("B", "fewer clipped samples"));
        let (winner, reason) =
            choose_recommended_variant(&metrics(false, 0), &metrics(false, 2), 500.0, 100.0);
        assert_eq!((winner, reason), ("A", "fewer clipped samples"));
    }

    #[test]
    fn recommendation_uses_latency_when_quality_ties() {
        let (winner, reason) =
            choose_recommended_variant(&metrics(false, 0), &metrics(false, 0), 500.0, 100.0);
        assert_eq!((winner, reason), ("B", "lower latency"));
        let (winner, reason) =
            choose_recommended_variant(&metrics(false, 0), &metrics(false, 0), 100.0, 100.05);
        assert_eq!((winner, reason), ("A", "equal latency tiebreak"));
    }
}
