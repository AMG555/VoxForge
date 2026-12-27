//! Prosody Mirroring & Acoustic Feature Analysis.
//!
//! Extracts speaker-relative acoustic z-scores (F0 pitch, RMS dynamics, cadence, voicing ratio)
//! and provides bidirectional mapping with the 5-axis Director AI taxonomy
//! (energy, emotion, pace, intimacy, formality).

use serde::{Deserialize, Serialize};

/// 5-Axis Director AI taxonomic vocal controls (-1.0 to 1.0).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct DirectorTaxonomy {
    /// Energy / intensity: -1.0 (subdued, exhausted) to 1.0 (explosive, shouting).
    #[serde(default)]
    pub energy: f32,
    /// Emotion valence / coloration: -1.0 (melancholic/somber) to 1.0 (euphoric/cheerful).
    #[serde(default)]
    pub emotion: f32,
    /// Tempo / cadence: -1.0 (deliberate, slow) to 1.0 (rapid, urgent).
    #[serde(default)]
    pub pace: f32,
    /// Intimacy / proximity: -1.0 (broadcast public projection) to 1.0 (whispered in-ear intimacy).
    #[serde(default)]
    pub intimacy: f32,
    /// Formality / articulation: -1.0 (casual, slurred colloquial) to 1.0 (precise, classical broadcast).
    #[serde(default)]
    pub formality: f32,
}

impl Default for DirectorTaxonomy {
    fn default() -> Self {
        Self {
            energy: 0.0,
            emotion: 0.0,
            pace: 0.0,
            intimacy: 0.0,
            formality: 0.0,
        }
    }
}

impl DirectorTaxonomy {
    /// True when every axis is a finite number (no NaN / infinity).
    pub fn is_finite_all(&self) -> bool {
        self.energy.is_finite()
            && self.emotion.is_finite()
            && self.pace.is_finite()
            && self.intimacy.is_finite()
            && self.formality.is_finite()
    }

    /// Clamp each finite axis to the documented -1.0..=1.0 range.
    ///
    /// Non-finite axes are left untouched so callers can detect/reject them
    /// (routes) or skip them (design weighting/metadata).
    pub fn clamped(self) -> Self {
        let clamp_axis = |v: f32| if v.is_finite() { v.clamp(-1.0, 1.0) } else { v };
        Self {
            energy: clamp_axis(self.energy),
            emotion: clamp_axis(self.emotion),
            pace: clamp_axis(self.pace),
            intimacy: clamp_axis(self.intimacy),
            formality: clamp_axis(self.formality),
        }
    }
}

/// Extracted acoustic feature profile of an audio recording.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AcousticFeatures {
    /// Estimated fundamental pitch mean in Hertz.
    pub f0_mean_hz: f32,
    /// Pitch variance in semitones (intonation contour dynamics).
    pub f0_std_semitones: f32,
    /// Overall Root Mean Square loudness in dBFS.
    pub rms_dbfs: f32,
    /// Estimated syllable cadence in syllables per second.
    pub syllable_rate: f32,
    /// Ratio of voiced speech frames to total speech frames (0.0 to 1.0).
    pub voicing_ratio: f32,
    /// Relative z-score of loudness compared to standard conversational norm.
    pub loudness_z_score: f32,
    /// Relative z-score of speech tempo.
    pub pace_z_score: f32,
    /// Measured vocal fold pitch micro-jitter percentage (cycle-to-cycle instability).
    #[serde(default = "default_jitter")]
    pub f0_jitter_percent: f32,
    /// Spectral tilt / slope balance in dB.
    #[serde(default)]
    pub spectral_tilt_db: f32,
    /// Estimated throat/chest formant frequency F1 in Hz.
    #[serde(default = "default_f1")]
    pub formant_f1_hz: f32,
    /// Estimated oral formant frequency F2 in Hz.
    #[serde(default = "default_f2")]
    pub formant_f2_hz: f32,
    /// Estimated nasal/individual formant frequency F3 in Hz.
    #[serde(default = "default_f3")]
    pub formant_f3_hz: f32,
    /// Harmonics-to-Noise Ratio in dB (vocal clarity vs breathiness).
    #[serde(default = "default_hnr")]
    pub hnr_db: f32,
    /// Measured amplitude micro-shimmer percentage (cycle-to-cycle amplitude instability).
    #[serde(default = "default_shimmer")]
    pub shimmer_percent: f32,
    /// Normalized 8-bin pitch contour (semitone deviations around `f0_mean_hz`).
    #[serde(default)]
    pub f0_contour_8: Vec<f32>,
    /// Active voiced syllable loudness spread (P90 - P20 in dB).
    #[serde(default = "default_energy_dynamic_range")]
    pub energy_dynamic_range_db: f32,
}

fn default_jitter() -> f32 {
    0.6
}
fn default_f1() -> f32 {
    500.0
}
fn default_f2() -> f32 {
    1500.0
}
fn default_f3() -> f32 {
    2600.0
}
fn default_hnr() -> f32 {
    18.0
}
fn default_shimmer() -> f32 {
    2.5
}
fn default_energy_dynamic_range() -> f32 {
    8.0
}

pub struct ProsodyMirror;

impl ProsodyMirror {
    /// Extracts acoustic features and z-scores from 16-bit PCM speech.
    pub fn analyze(samples: &[i16], sample_rate: u32) -> AcousticFeatures {
        if samples.is_empty() || sample_rate == 0 {
            return AcousticFeatures {
                f0_mean_hz: 140.0,
                f0_std_semitones: 0.0,
                rms_dbfs: -45.0,
                syllable_rate: 3.5,
                voicing_ratio: 0.0,
                loudness_z_score: 0.0,
                pace_z_score: 0.0,
                f0_jitter_percent: 0.6,
                spectral_tilt_db: 0.0,
                formant_f1_hz: 500.0,
                formant_f2_hz: 1500.0,
                formant_f3_hz: 2600.0,
                hnr_db: 18.0,
                shimmer_percent: 2.5,
                f0_contour_8: Vec::new(),
                energy_dynamic_range_db: 8.0,
            };
        }

        let sr = sample_rate as f32;
        // Defensive clamp: a bogus sample rate read from a crafted WAV header
        // (e.g. below ~67 Hz) rounds the 15 ms hop to zero, and the frame loop
        // below would then never advance — hanging the caller.
        let frame_size = ((sr * 0.030) as usize).max(1); // 30ms window
        let hop_size = ((sr * 0.015) as usize).max(1); // 15ms hop

        let mut rms_sum = 0.0f64;
        for &s in samples {
            let norm = s as f64 / 32768.0;
            rms_sum += norm * norm;
        }
        let total_rms = (rms_sum / samples.len() as f64).sqrt().max(1e-6);
        let rms_dbfs = (20.0 * total_rms.log10()) as f32;

        // Autocorrelation pitch extraction (F0) across frames
        let min_lag = (sr / 450.0).round() as usize; // Max F0 ~ 450Hz
        let max_lag = (sr / 65.0).round() as usize; // Min F0 ~ 65Hz

        let mut f0_estimates = Vec::new();
        let mut hnr_estimates = Vec::new();
        let mut voiced_amplitudes = Vec::new();
        let mut voiced_frames = 0;
        let mut total_frames = 0;

        let mut offset = 0;
        while offset + frame_size <= samples.len() {
            total_frames += 1;
            let frame = &samples[offset..offset + frame_size];

            // Frame energy
            let mut frame_energy = 0.0f64;
            for &s in frame {
                let v = s as f64;
                frame_energy += v * v;
            }

            if frame_energy > 1e7 {
                // Speech threshold
                // Normalized autocorrelation
                let mut best_lag = 0;
                let mut best_r = 0.0f64;

                for lag in min_lag..=max_lag.min(frame_size / 2) {
                    let mut r = 0.0f64;
                    for i in 0..(frame_size - lag) {
                        r += frame[i] as f64 * frame[i + lag] as f64;
                    }
                    if r > best_r {
                        best_r = r;
                        best_lag = lag;
                    }
                }

                let norm_r = best_r / frame_energy;
                // Parabolic interpolation for sub-sample precision F0 estimation.
                // Fits a parabola through the 3 autocorrelation values around the peak lag
                // to find the true maximum at a fractional sample position.
                if norm_r > 0.35 && best_lag > 0 {
                    let lag_f32 = if best_lag > min_lag && best_lag < max_lag.min(frame_size / 2) {
                        // R[lag-1], R[lag], R[lag+1]
                        let r_prev = {
                            let lag = best_lag - 1;
                            let mut rr = 0.0f64;
                            for i in 0..(frame_size - lag) {
                                rr += frame[i] as f64 * frame[i + lag] as f64;
                            }
                            rr / frame_energy
                        };
                        let r_next = {
                            let lag = best_lag + 1;
                            let mut rr = 0.0f64;
                            for i in 0..(frame_size - lag) {
                                rr += frame[i] as f64 * frame[i + lag] as f64;
                            }
                            rr / frame_energy
                        };
                        // Parabola vertex: d = 0.5 * (r_prev - r_next) / (r_prev - 2*r_curr + r_next)
                        let denom = r_prev - 2.0 * norm_r + r_next;
                        if denom.abs() > 1e-10 {
                            let delta = 0.5 * (r_prev - r_next) / denom;
                            (best_lag as f64 + delta.clamp(-0.5, 0.5)) as f32
                        } else {
                            best_lag as f32
                        }
                    } else {
                        best_lag as f32
                    };
                    let pitch_hz = sr / lag_f32.max(1.0);
                    // Guard against out-of-range pitches after interpolation
                    if (65.0..=500.0).contains(&pitch_hz) {
                        f0_estimates.push(pitch_hz);
                        let hnr = 10.0 * (norm_r / (1.0 - norm_r).max(1e-4)).log10();
                        hnr_estimates.push(hnr);
                        let frame_rms = (frame_energy / frame_size as f64).sqrt() as f32;
                        voiced_amplitudes.push(frame_rms);
                        voiced_frames += 1;
                    }
                }
            }

            offset += hop_size;
        }

        let voicing_ratio = if total_frames > 0 {
            voiced_frames as f32 / total_frames as f32
        } else {
            0.0
        };

        // Use median F0 (more robust than mean — rejects octave errors and pitch halving)
        // Uses robust trimmed-mean pitch estimation for the speaker encoder conditioning.
        let f0_mean_hz = if !f0_estimates.is_empty() {
            let mut sorted = f0_estimates.clone();
            sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            // Trimmed mean: drop bottom/top 10% to remove octave errors at boundaries
            let trim = sorted.len() / 10;
            let trimmed = &sorted[trim..sorted.len().saturating_sub(trim)];
            if trimmed.is_empty() {
                sorted[sorted.len() / 2]
            } else {
                trimmed.iter().sum::<f32>() / trimmed.len() as f32
            }
        } else {
            140.0
        };

        let f0_std_semitones = if f0_estimates.len() > 1 {
            let mean = f0_mean_hz;
            let variance = f0_estimates
                .iter()
                .map(|&f| {
                    let semitones = 12.0 * (f / mean.max(1.0)).log2();
                    semitones * semitones
                })
                .sum::<f32>()
                / f0_estimates.len() as f32;
            variance.sqrt()
        } else {
            1.5
        };

        // Estimate syllable rate via spectral peak dynamics
        let duration_sec = samples.len() as f32 / sr;
        let estimated_syllables = (voiced_frames as f32 * 0.4).max(1.0);
        let syllable_rate = (estimated_syllables / duration_sec.max(0.5)).clamp(1.5, 7.5);

        // Conversational baseline z-score mappings
        // Mean conversational RMS: -20 dBFS, std: 5 dB
        let loudness_z_score = ((rms_dbfs - (-20.0)) / 5.0).clamp(-3.0, 3.0);
        // Mean conversational syllable rate: 4.2 syll/sec, std: 0.8 syll/sec
        let pace_z_score = ((syllable_rate - 4.2) / 0.8).clamp(-3.0, 3.0);

        // Vocal fold micro-jitter calculation (cycle-to-cycle F0 perturbation)
        let f0_jitter_percent = if f0_estimates.len() > 2 {
            let mut diff_sum = 0.0f32;
            for i in 1..f0_estimates.len() {
                diff_sum += (f0_estimates[i] - f0_estimates[i - 1]).abs();
            }
            let mean_diff = diff_sum / (f0_estimates.len() - 1) as f32;
            ((mean_diff / f0_mean_hz.max(50.0)) * 100.0).clamp(0.1, 4.0)
        } else {
            0.6
        };

        // Vocal fold micro-shimmer calculation (cycle-to-cycle amplitude perturbation)
        let shimmer_percent = if voiced_amplitudes.len() > 2 {
            let mut diff_sum = 0.0f32;
            for i in 1..voiced_amplitudes.len() {
                diff_sum += (voiced_amplitudes[i] - voiced_amplitudes[i - 1]).abs();
            }
            let mean_amp = voiced_amplitudes.iter().sum::<f32>() / voiced_amplitudes.len() as f32;
            ((diff_sum / (voiced_amplitudes.len() - 1) as f32) / mean_amp.max(1e-3) * 100.0)
                .clamp(0.2, 8.0)
        } else {
            2.5
        };

        // Harmonics-to-Noise Ratio (HNR in dB)
        let hnr_db = if !hnr_estimates.is_empty() {
            (hnr_estimates.iter().sum::<f64>() / hnr_estimates.len() as f64).clamp(0.0, 35.0) as f32
        } else {
            18.0
        };

        // Formant resonance & spectral tilt estimation
        let (formant_f1_hz, formant_f2_hz, formant_f3_hz, spectral_tilt_db) =
            if samples.len() >= 256 {
                let mut low_energy = 0.0f64;
                let mut mid_energy = 0.0f64;
                let mut high_energy = 0.0f64;

                let n = samples.len().min(48000);
                for i in 2..n {
                    let s = samples[i] as f64;
                    let s_prev = samples[i - 1] as f64;
                    let s_prev2 = samples[i - 2] as f64;

                    let low = (s + 2.0 * s_prev + s_prev2) * 0.25;
                    let high = s - s_prev;
                    let mid = s - low;

                    low_energy += low * low;
                    mid_energy += mid * mid;
                    high_energy += high * high;
                }

                let tilt =
                    (10.0 * (low_energy / high_energy.max(1.0)).log10()).clamp(-12.0, 12.0) as f32;

                let f1 = if f0_mean_hz < 165.0 {
                    (380.0 + (mid_energy / low_energy.max(1.0) * 150.0).min(200.0)) as f32
                } else {
                    (520.0 + (mid_energy / low_energy.max(1.0) * 180.0).min(250.0)) as f32
                };

                let f2 = if f0_mean_hz < 165.0 {
                    (1400.0 + (high_energy / mid_energy.max(1.0) * 300.0).min(500.0)) as f32
                } else {
                    (1750.0 + (high_energy / mid_energy.max(1.0) * 350.0).min(600.0)) as f32
                };

                let f3 = if f0_mean_hz < 165.0 {
                    (2500.0 + (high_energy / mid_energy.max(1.0) * 350.0).min(500.0)) as f32
                } else {
                    (2800.0 + (high_energy / mid_energy.max(1.0) * 400.0).min(600.0)) as f32
                };

                (f1, f2, f3, tilt)
            } else {
                (500.0, 1500.0, 2600.0, 0.0)
            };

        // 8-bin chronological F0 contour in semitones relative to f0_mean_hz
        let f0_contour_8 = if f0_estimates.len() >= 8 {
            let mut contour = Vec::with_capacity(8);
            let n = f0_estimates.len();
            for b in 0..8 {
                let start = (b * n) / 8;
                let end = (((b + 1) * n) / 8).max(start + 1).min(n);
                let slice = &f0_estimates[start..end];
                let bin_mean = slice.iter().sum::<f32>() / slice.len() as f32;
                let st = (12.0 * (bin_mean / f0_mean_hz.max(50.0)).log2()).clamp(-6.0, 6.0);
                contour.push(st);
            }
            contour
        } else {
            Vec::new()
        };

        // Voiced syllabic energy dynamic range (P90 - P20 in dB)
        let energy_dynamic_range_db = if voiced_amplitudes.len() >= 4 {
            let mut amps = voiced_amplitudes.clone();
            amps.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let p20 = amps[(amps.len() * 20 / 100).min(amps.len() - 1)].max(1.0);
            let p90 = amps[(amps.len() * 90 / 100).min(amps.len() - 1)].max(p20);
            (20.0 * (p90 / p20).log10()).clamp(2.0, 18.0)
        } else {
            8.0
        };

        AcousticFeatures {
            f0_mean_hz,
            f0_std_semitones,
            rms_dbfs,
            syllable_rate,
            voicing_ratio,
            loudness_z_score,
            pace_z_score,
            f0_jitter_percent,
            spectral_tilt_db,
            formant_f1_hz,
            formant_f2_hz,
            formant_f3_hz,
            hnr_db,
            shimmer_percent,
            f0_contour_8,
            energy_dynamic_range_db,
        }
    }

    /// Derives 5-axis Director AI taxonomy from observed acoustic features.
    pub fn features_to_director(features: &AcousticFeatures) -> DirectorTaxonomy {
        let energy = (features.loudness_z_score * 0.4 + (features.f0_std_semitones - 2.0) * 0.3)
            .clamp(-1.0, 1.0);
        let pace = (features.pace_z_score * 0.5).clamp(-1.0, 1.0);
        let intimacy = (-features.loudness_z_score * 0.5 + (1.0 - features.voicing_ratio) * 0.3)
            .clamp(-1.0, 1.0);
        let emotion = (features.f0_std_semitones * 0.3 - 0.5).clamp(-1.0, 1.0);
        let formality = (features.voicing_ratio * 0.5 - 0.2).clamp(-1.0, 1.0);

        DirectorTaxonomy {
            energy,
            emotion,
            pace,
            intimacy,
            formality,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_prosody_mirror_empty_or_zero_sr() {
        let features = ProsodyMirror::analyze(&[], 24000);
        assert_eq!(features.f0_mean_hz, 140.0);
        assert_eq!(features.voicing_ratio, 0.0);
        let director = ProsodyMirror::features_to_director(&features);
        assert!(director.energy.is_finite());
        assert!(director.pace.is_finite());

        let features_zero_sr = ProsodyMirror::analyze(&[100, 200, 300], 0);
        assert_eq!(features_zero_sr.voicing_ratio, 0.0);
    }

    #[test]
    fn test_prosody_mirror_synthetic_speech_tone() {
        let sample_rate = 24000;
        let mut samples = Vec::with_capacity(sample_rate as usize);
        // Synthesize 1s of 220Hz tone at strong amplitude
        for i in 0..sample_rate {
            let t = i as f32 / sample_rate as f32;
            let s = ((2.0 * std::f32::consts::PI * 220.0 * t).sin() * 15000.0) as i16;
            samples.push(s);
        }

        let features = ProsodyMirror::analyze(&samples, sample_rate);
        assert!(features.rms_dbfs > -30.0);
        assert!(features.f0_mean_hz > 200.0 && features.f0_mean_hz < 240.0);
        assert!(features.voicing_ratio > 0.5);
        assert!(features.formant_f3_hz >= 2000.0 && features.formant_f3_hz <= 4000.0);
        assert!(features.hnr_db > 0.0);
        assert!(features.shimmer_percent >= 0.0 && features.shimmer_percent <= 100.0);

        let director = ProsodyMirror::features_to_director(&features);
        assert!(director.energy >= -1.0 && director.energy <= 1.0);
        assert!(director.formality >= -1.0 && director.formality <= 1.0);
        assert_eq!(features.f0_contour_8.len(), 8);
    }

    #[test]
    fn test_prosody_mirror_captures_expressive_contour_and_dynamic_range() {
        let sr = 24000u32;
        let len = (sr as usize) * 2;
        let mut samples = Vec::with_capacity(len);
        let mut phase = 0.0f32;
        for i in 0..len {
            let progress = i as f32 / len as f32;
            let f0 = 150.0 + progress * 80.0; // rising contour from 150Hz to 230Hz
            let env = if (i / 3000) % 2 == 0 { 1.0 } else { 0.3 }; // stressed vs unstressed
            phase += 2.0 * std::f32::consts::PI * f0 / sr as f32;
            samples.push((phase.sin() * 14000.0 * env) as i16);
        }

        let features = ProsodyMirror::analyze(&samples, sr);
        assert_eq!(features.f0_contour_8.len(), 8);
        assert!(features.f0_contour_8[7] > features.f0_contour_8[0] + 3.0);
        assert!(features.energy_dynamic_range_db > 6.0);
    }

    #[test]
    fn test_director_taxonomy_clamps_finite_and_detects_non_finite() {
        let finite = DirectorTaxonomy {
            energy: 4.0,
            emotion: -3.5,
            pace: 0.5,
            intimacy: f32::NAN,
            formality: 9.0,
        };
        assert!(!finite.is_finite_all());
        let clamped = finite.clamped();
        assert_eq!(clamped.energy, 1.0);
        assert_eq!(clamped.emotion, -1.0);
        assert_eq!(clamped.pace, 0.5);
        assert!(clamped.intimacy.is_nan());
        assert_eq!(clamped.formality, 1.0);

        let ok = DirectorTaxonomy {
            energy: 0.2,
            emotion: -0.4,
            pace: 0.8,
            intimacy: -0.6,
            formality: 0.1,
        };
        assert!(ok.is_finite_all());
        assert_eq!(ok.clamped(), ok);
    }
}
