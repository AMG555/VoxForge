use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::models::{AudioContainerFormat, Gender};

/// Persistent voice profile with reference audio and optional handcrafted acoustic feature vectors
/// used for reference-conditioned voice cloning across supported engines.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VoiceProfile {
    pub id: String,
    pub name: String,
    pub engine_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gender: Option<Gender>,
    /// Relative or absolute path to reference audio sample file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_audio_path: Option<String>,
    /// Base64-encoded reference audio bytes (for API transport).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_audio_base64: Option<String>,
    /// Exact text transcription of the reference audio clip (greatly improves cloning fidelity).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_transcript: Option<String>,
    /// Pre-extracted handcrafted acoustic feature vector (field name kept as `embedding` for compatibility).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding: Option<Vec<f32>>,
    /// Supported cloning capabilities for this profile (e.g. "cross-lingual", "emotion-transfer").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clone_capabilities: Option<Vec<String>>,
    /// Cosine similarity score (0.0–1.0) of this embedding against its own reference audio.
    /// Populated after multi-sample aggregation; higher scores indicate better cloning fidelity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub similarity_score: Option<f32>,
    /// Number of reference audio samples averaged into this embedding.
    #[serde(default)]
    pub sample_count: u32,
    /// Monotonically increasing version counter, incremented on each embedding refinement.
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub metadata: HashMap<String, String>,
    pub created_at: DateTime<Utc>,
    /// Timestamp of the most recent embedding refinement (None if never refined after creation).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refined_at: Option<DateTime<Utc>>,
}

fn default_language() -> String {
    "en-US".to_string()
}

impl VoiceProfile {
    /// This profile without the base64 reference audio payload.
    ///
    /// The bytes are kept on the stored profile (refinement and re-embedding need
    /// them) but must not ride along in list or mutation responses: one cloned
    /// voice carries ~300 KB of base64, so `/v1/voices` grew by a third of a
    /// megabyte per clone and the browser parsed all of it on every load. Use
    /// `GET /v1/voices/profiles/{id}/export` when the audio itself is wanted.
    pub fn without_reference_audio(&self) -> Self {
        let mut redacted = self.clone();
        redacted.reference_audio_base64 = None;
        redacted
    }
}

/// Request payload to clone a voice from reference audio.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloneVoiceRequest {
    pub name: String,
    pub engine_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_audio_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_audio_path: Option<String>,
    /// Optional HTTP(S) URL of reference audio to fetch (SSRF-validated).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_audio_url: Option<String>,
    /// Optional exact transcript of the reference audio for conditioning.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_transcript: Option<String>,
    /// Additional reference audio samples (base64-encoded). When provided, their
    /// acoustic embeddings are averaged with the primary reference to produce a
    /// more stable, noise-robust speaker identity vector.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_reference_audio_base64: Vec<String>,
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gender: Option<Gender>,
    #[serde(default)]
    pub metadata: HashMap<String, String>,
    /// Explicit opt-in to Tone Match (Edge-TTS + DSP) when no cloning-capable
    /// neural sidecar is ready. Without this flag clone creation fails closed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_tone_match: bool,
}

/// Request payload to synthesize speech using a cloned voice profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClonedSynthesisRequest {
    pub text: String,
    pub profile: VoiceProfile,
    #[serde(default = "default_speed")]
    pub speed: f32,
    #[serde(default)]
    pub pitch: f32,
    #[serde(default)]
    pub format: AudioContainerFormat,
    /// Optional target output language override (for cross-lingual synthesis).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// Optional emotion / acoustic delivery instruction.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruct: Option<String>,
    /// Diffusion / neural flow-matching sampling steps (8-64, default 32).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_step: Option<u32>,
    /// Deterministic RNG seed for reproducible takes and cross-chunk timbre consistency.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<u64>,
    /// Output bit depth precision (16, 24, or 32-bit float).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precision: Option<u16>,
    /// Whether OmniVoice should preprocess the reference prompt (silence trim + punctuation). Default true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preprocess_prompt: Option<bool>,
    /// Split long text into sentence chunks before neural inference. Default true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub split_sentences: Option<bool>,
    /// Silence (ms) inserted between sentence chunks. Default 180.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sentence_pause_ms: Option<u32>,
    /// Run optional Demucs vocal isolation on the reference audio before cloning.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolate_vocals: Option<bool>,
    /// Apply neural-side broadcast/intimate mastering. Default true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mastering: Option<bool>,
    /// Neural mastering profile ("broadcast" or "intimate"). Empty selects broadcast.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mastering_profile: Option<String>,
    /// Explicit opt-in to Tone Match (Edge-TTS + DSP) when no cloning-capable
    /// neural sidecar is ready. Without this flag cloned synthesis fails closed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_tone_match: bool,
}

fn default_speed() -> f32 {
    1.0
}
