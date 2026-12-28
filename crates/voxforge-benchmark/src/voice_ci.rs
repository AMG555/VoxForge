//! Voice CI regression profiles and comparison runner.
//!
//! Shared by the REST API (`/v1/voice-ci/*`) and the MCP `voice_ci` tool so
//! both surfaces validate, benchmark, and score identically.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::RwLock;

use crate::sentences::BENCHMARK_SENTENCES;
use voxforge_core::models::AudioContainerFormat;
use voxforge_engine::{EngineRegistry, SynthesisRequest};

/// A stored baseline voice quality profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoiceProfile {
    /// Unique profile identifier (typically `{engine_id}:{voice_id}`).
    pub id: String,
    /// Engine this profile was captured from.
    pub engine_id: String,
    /// Voice ID within that engine.
    pub voice_id: String,
    /// Mean latency when the profile was captured (ms).
    pub baseline_latency_ms: u64,
    /// Synthesis success rate at capture time (0.0–1.0).
    pub baseline_success_rate: f32,
    /// Number of sentences used to build baseline.
    pub sentence_count: usize,
    /// Timestamp of capture.
    pub captured_at: DateTime<Utc>,
}

/// Result of a single sentence regression check.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SentenceResult {
    pub sentence_id: String,
    pub latency_ms: u64,
    pub ok: bool,
}

/// Full regression report comparing current output against a stored profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoiceRegressionReport {
    pub profile_id: String,
    pub engine_id: String,
    pub voice_id: String,
    /// Whether the current run PASSED all regression thresholds.
    pub passed: bool,
    pub current_latency_ms: u64,
    pub baseline_latency_ms: u64,
    /// Relative latency change: positive = slower, negative = faster.
    pub latency_delta_pct: f32,
    pub current_success_rate: f32,
    pub baseline_success_rate: f32,
    pub sentences: Vec<SentenceResult>,
    pub run_at: DateTime<Utc>,
}

/// Very lightweight in-memory profile store.
#[derive(Default, Clone)]
pub struct ProfileStore(Arc<RwLock<HashMap<String, VoiceProfile>>>);

impl ProfileStore {
    pub fn new() -> Self {
        Self::default()
    }
    pub async fn upsert(&self, p: VoiceProfile) {
        self.0.write().await.insert(p.id.clone(), p);
    }
    pub async fn list(&self) -> Vec<VoiceProfile> {
        let lock = self.0.read().await;
        let mut v: Vec<_> = lock.values().cloned().collect();
        v.sort_by(|a, b| a.id.cmp(&b.id));
        v
    }
    pub async fn get(&self, id: &str) -> Option<VoiceProfile> {
        self.0.read().await.get(id).cloned()
    }
}

/// Request shape for capturing a baseline profile.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CreateProfileRequest {
    pub engine_id: String,
    pub voice_id: String,
}

/// Request shape for comparing against a stored profile.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CompareRequest {
    pub profile_id: String,
    /// Latency regression threshold (default 20%).
    #[serde(default = "default_latency_threshold")]
    pub latency_threshold_pct: f32,
    /// Minimum allowed success rate (default 1.0 = 100%).
    #[serde(default = "default_success_threshold")]
    pub success_threshold: f32,
}

pub fn default_latency_threshold() -> f32 {
    20.0
}

pub fn default_success_threshold() -> f32 {
    1.0
}

/// Failure modes shared by REST and MCP so both map to identical messages.
#[derive(Debug, Clone)]
pub enum VoiceCiError {
    EngineNotFound { engine_id: String },
    ProfileNotFound { profile_id: String },
    ReferencedEngineMissing { engine_id: String },
}

impl fmt::Display for VoiceCiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            VoiceCiError::EngineNotFound { engine_id } => {
                write!(f, "Engine '{engine_id}' is not registered")
            }
            VoiceCiError::ProfileNotFound { profile_id } => {
                write!(f, "Voice profile '{profile_id}' not found")
            }
            VoiceCiError::ReferencedEngineMissing { engine_id } => write!(
                f,
                "Engine '{engine_id}' referenced by profile is not registered"
            ),
        }
    }
}

/// Run the benchmark sentence suite and return the stored baseline profile.
pub async fn capture_profile(
    store: &ProfileStore,
    registry: &EngineRegistry,
    engine_id: &str,
    voice_id: &str,
) -> Result<VoiceProfile, VoiceCiError> {
    let engine = registry
        .get(engine_id)
        .await
        .ok_or_else(|| VoiceCiError::EngineNotFound {
            engine_id: engine_id.to_string(),
        })?;

    let mut latencies: Vec<u64> = Vec::new();
    let mut ok_count = 0usize;

    for (_id, text) in BENCHMARK_SENTENCES {
        let req = SynthesisRequest {
            text: text.to_string(),
            voice_id: voice_id.to_string(),
            speed: 1.0,
            pitch: 0.0,
            format: AudioContainerFormat::Wav,
        };
        let t0 = Instant::now();
        if engine.synthesize(&req).await.is_ok() {
            latencies.push(t0.elapsed().as_millis() as u64);
            ok_count += 1;
        }
    }

    let total = BENCHMARK_SENTENCES.len();
    let mean_latency = if latencies.is_empty() {
        0
    } else {
        latencies.iter().sum::<u64>() / latencies.len() as u64
    };
    let success_rate = if total == 0 {
        0.0
    } else {
        ok_count as f32 / total as f32
    };

    let profile_id = format!("{engine_id}:{voice_id}");
    let profile = VoiceProfile {
        id: profile_id,
        engine_id: engine_id.to_string(),
        voice_id: voice_id.to_string(),
        baseline_latency_ms: mean_latency,
        baseline_success_rate: success_rate,
        sentence_count: total,
        captured_at: Utc::now(),
    };

    store.upsert(profile.clone()).await;
    Ok(profile)
}

/// Compare current engine output against a stored profile.
pub async fn compare_profile(
    store: &ProfileStore,
    registry: &EngineRegistry,
    profile_id: &str,
    latency_threshold_pct: f32,
    success_threshold: f32,
) -> Result<VoiceRegressionReport, VoiceCiError> {
    let profile = store
        .get(profile_id)
        .await
        .ok_or_else(|| VoiceCiError::ProfileNotFound {
            profile_id: profile_id.to_string(),
        })?;

    let engine = registry.get(&profile.engine_id).await.ok_or_else(|| {
        VoiceCiError::ReferencedEngineMissing {
            engine_id: profile.engine_id.clone(),
        }
    })?;

    let mut sentences = Vec::new();
    let mut latencies: Vec<u64> = Vec::new();

    for (sid, text) in BENCHMARK_SENTENCES {
        let req = SynthesisRequest {
            text: text.to_string(),
            voice_id: profile.voice_id.clone(),
            speed: 1.0,
            pitch: 0.0,
            format: AudioContainerFormat::Wav,
        };
        let t0 = Instant::now();
        let ok = engine.synthesize(&req).await.is_ok();
        let latency_ms = t0.elapsed().as_millis() as u64;
        if ok {
            latencies.push(latency_ms);
        }
        sentences.push(SentenceResult {
            sentence_id: sid.to_string(),
            latency_ms,
            ok,
        });
    }

    let ok_count = latencies.len();
    let total = BENCHMARK_SENTENCES.len();
    let current_latency_ms = if latencies.is_empty() {
        0
    } else {
        latencies.iter().sum::<u64>() / latencies.len() as u64
    };
    let current_success_rate = if total == 0 {
        0.0
    } else {
        ok_count as f32 / total as f32
    };

    let latency_delta_pct = if profile.baseline_latency_ms == 0 {
        0.0
    } else {
        (current_latency_ms as f32 - profile.baseline_latency_ms as f32)
            / profile.baseline_latency_ms as f32
            * 100.0
    };

    let passed =
        latency_delta_pct <= latency_threshold_pct && current_success_rate >= success_threshold;

    Ok(VoiceRegressionReport {
        profile_id: profile.id,
        engine_id: profile.engine_id,
        voice_id: profile.voice_id,
        passed,
        current_latency_ms,
        baseline_latency_ms: profile.baseline_latency_ms,
        latency_delta_pct,
        current_success_rate,
        baseline_success_rate: profile.baseline_success_rate,
        sentences,
        run_at: Utc::now(),
    })
}
