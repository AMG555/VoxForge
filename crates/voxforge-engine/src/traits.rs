use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use voxforge_core::error::{Result, VoxForgeError};
use voxforge_core::models::{
    AudioChunk, AudioContainerFormat, CloneVoiceRequest, ClonedSynthesisRequest, Voice,
    VoiceProfile,
};

fn default_speed() -> f32 {
    1.0
}

/// Advertised capabilities of a TTS engine.
/// Used by `VoiceRouter` to score engines against a `SynthesisPolicy`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineCapabilities {
    /// Estimated cost in USD per 1,000 characters (0.0 = free/local).
    pub cost_per_1k_chars: f32,
    /// Typical synthesis latency in milliseconds (P50).
    pub avg_latency_ms: u64,
    /// Subjective quality score: 0.0 (poor) – 1.0 (excellent).
    pub quality_score: f32,
    /// BCP-47 language codes supported, e.g. ["en-US", "hi-IN"].
    pub languages: Vec<String>,
    /// True when the engine runs locally (no upstream network needed).
    pub is_local: bool,
    /// True when the engine supports zero-shot voice cloning.
    #[serde(default)]
    pub supports_cloning: bool,
    /// True when the engine supports streaming output chunks.
    #[serde(default = "default_true")]
    pub supports_streaming: bool,
}

fn default_true() -> bool {
    true
}

impl Default for EngineCapabilities {
    fn default() -> Self {
        Self {
            cost_per_1k_chars: 0.0,
            avg_latency_ms: 500,
            quality_score: 0.7,
            languages: vec!["en-US".to_string()],
            is_local: true,
            supports_cloning: false,
            supports_streaming: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SynthesisRequest {
    #[serde(default)]
    pub text: String,
    pub voice_id: String,
    #[serde(default = "default_speed")]
    pub speed: f32,
    #[serde(default)]
    pub pitch: f32,
    #[serde(default)]
    pub format: AudioContainerFormat,
}

impl Default for SynthesisRequest {
    fn default() -> Self {
        Self {
            text: String::new(),
            voice_id: String::new(),
            speed: 1.0,
            pitch: 0.0,
            format: AudioContainerFormat::Wav,
        }
    }
}

/// Non-audio metadata returned alongside a cloned synthesis render.
///
/// Carries the neural sidecar backend/device, how the reference transcript was
/// obtained (`provided`, `auto`, `none`), and any user-facing warning emitted
/// by the sidecar (for example, a rejected auto-transcript or prompt-cache note).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClonedSynthesisMeta {
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub device: Option<String>,
    #[serde(default)]
    pub transcript_source: Option<String>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

impl ClonedSynthesisMeta {
    /// Join warnings into a single newline-free HTTP header value.
    pub fn warnings_header_value(&self) -> Option<String> {
        let joined = self
            .warnings
            .iter()
            .map(|w| w.trim())
            .filter(|w| !w.is_empty())
            .collect::<Vec<_>>()
            .join(" | ");
        if joined.is_empty() {
            None
        } else {
            Some(joined.replace(['\r', '\n'], " "))
        }
    }
}

#[async_trait]
pub trait TtsEngine: Send + Sync {
    fn id(&self) -> &'static str;
    fn name(&self) -> &'static str;
    fn is_local(&self) -> bool;
    /// Return engine capability metadata for routing decisions.
    fn capabilities(&self) -> EngineCapabilities;
    async fn voices(&self) -> Result<Vec<Voice>>;
    async fn synthesize(&self, request: &SynthesisRequest) -> Result<AudioChunk>;
    async fn synthesize_stream(
        &self,
        request: &SynthesisRequest,
    ) -> Result<mpsc::Receiver<Result<AudioChunk>>>;
    async fn health_check(&self) -> Result<bool>;

    /// Whether this engine supports reference-audio zero-shot voice cloning.
    fn supports_cloning(&self) -> bool {
        false
    }

    /// Extract an acoustic embedding and register a new cloned voice profile.
    async fn clone_voice(&self, _request: &CloneVoiceRequest) -> Result<VoiceProfile> {
        Err(VoxForgeError::Engine(format!(
            "Engine '{}' does not support voice cloning",
            self.id()
        )))
    }

    /// Synthesize speech conditioned on a cloned voice profile.
    async fn synthesize_cloned(&self, _request: &ClonedSynthesisRequest) -> Result<AudioChunk> {
        Err(VoxForgeError::Engine(format!(
            "Engine '{}' does not support cloned voice synthesis",
            self.id()
        )))
    }

    /// High-precision variant returning optional mono float32 samples alongside i16 PCM
    /// so 24-bit/32-bit float neural sidecar renders do not suffer 16-bit quantization loss.
    async fn synthesize_cloned_hq(
        &self,
        request: &ClonedSynthesisRequest,
    ) -> Result<(AudioChunk, Option<Vec<f32>>)> {
        let chunk = self.synthesize_cloned(request).await?;
        Ok((chunk, None))
    }

    /// High-precision variant that also returns sidecar/runtime metadata and warnings.
    async fn synthesize_cloned_hq_with_meta(
        &self,
        request: &ClonedSynthesisRequest,
    ) -> Result<(AudioChunk, Option<Vec<f32>>, ClonedSynthesisMeta)> {
        let (chunk, samples_f32) = self.synthesize_cloned_hq(request).await?;
        Ok((chunk, samples_f32, ClonedSynthesisMeta::default()))
    }

    /// Refine an existing cloned voice profile by folding in a new reference audio sample.
    /// The updated embedding is the weighted average of the current embedding and the new
    /// sample's embedding, incrementing the profile's version and sample_count.
    /// Returns the updated VoiceProfile with `version` and `refined_at` populated.
    /// `new_reference_transcript`, when supplied, describes the new sample so
    /// the engine can keep the merged reference audio aligned with a transcript.
    async fn refine_voice_embedding(
        &self,
        _profile: &VoiceProfile,
        _new_reference_audio_base64: &str,
        _new_reference_transcript: Option<&str>,
    ) -> Result<VoiceProfile> {
        Err(VoxForgeError::Engine(format!(
            "Engine '{}' does not support embedding refinement",
            self.id()
        )))
    }
}
