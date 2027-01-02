use chrono::Utc;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::RwLock;
use voxforge_core::error::{Result, VoxForgeError};
use voxforge_hardware::HardwareProfile;

use crate::installed::{self, DetectedInstall, InstallRoots};
use crate::max_setup::{build_max_setup_plan, MaxSetupPlan};
use crate::models::{
    assess_system_fit, CatalogItem, LicenseRisk, ModelFormat, ModelStatus, ModelType, QualityTier,
};

/// In-memory and disk-backed manager for model weights packages.
pub struct ModelCatalogStore {
    items: Arc<RwLock<HashMap<String, CatalogItem>>>,
    allow_simulated_fallback: bool,
    install_roots: InstallRoots,
    /// Per-model install locks so two direct callers (API, CLI, MCP) cannot
    /// download the same weights concurrently into the same `.part` files.
    install_locks: tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl Default for ModelCatalogStore {
    fn default() -> Self {
        Self::with_curated_models()
    }
}

impl ModelCatalogStore {
    /// Create an empty catalog store.
    pub fn new() -> Self {
        Self {
            items: Arc::new(RwLock::new(HashMap::new())),
            allow_simulated_fallback: false,
            install_roots: InstallRoots::isolated(Self::models_dir()),
            install_locks: tokio::sync::Mutex::new(HashMap::new()),
        }
    }

    /// Enable or disable simulated fallback when HTTP downloads are skipped (for offline unit tests).
    pub fn with_simulated_downloads(mut self, allow: bool) -> Self {
        self.allow_simulated_fallback = allow;
        self
    }

    /// Override the filesystem roots scanned for existing installations.
    pub fn with_install_roots(mut self, roots: InstallRoots) -> Self {
        self.install_roots = roots;
        self
    }

    /// Re-scan the configured roots and reconcile installed state for every item.
    ///
    /// Returns the number of items currently installed. External installations
    /// that disappeared are cleared; manually installed models stay marked with
    /// their detected source path.
    pub async fn refresh_installed(&self) -> usize {
        let mut map = self.items.write().await;
        let mut installed_count = 0;
        for item in map.values_mut() {
            reconcile_installed_item(item, &self.install_roots, self.allow_simulated_fallback);
            if item.status == ModelStatus::Installed {
                installed_count += 1;
            }
        }
        installed_count
    }

    pub fn models_dir() -> std::path::PathBuf {
        std::env::var("VOXFORGE_MODELS_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::path::PathBuf::from("models"))
    }

    /// Resolve the pinned `pocket-tts-multilingual` asset triplet from the
    /// configured install roots (managed dir, system model dirs, HF cache).
    pub fn pocket_multilingual_assets(&self) -> Option<installed::PocketMultilingualAssets> {
        installed::find_pocket_multilingual_assets(&self.install_roots)
    }

    fn target_filename_for_model(id: &str, format: ModelFormat) -> String {
        if id == "silero-vad" {
            return "silero_vad.onnx".to_string();
        }
        let ext = match format {
            ModelFormat::Onnx => "onnx",
            ModelFormat::Safetensors => "safetensors",
            ModelFormat::PyTorch => "pt",
            ModelFormat::Ggml => "bin",
        };
        format!("{id}.{ext}")
    }

    /// Create store seeded with standard open-weights speech models.
    pub fn with_curated_models() -> Self {
        let models_dir = Self::models_dir();

        let piper_voice_entry = |id: &str,
                                 name: &str,
                                 desc: &str,
                                 lang: &str,
                                 repo_path: &str,
                                 size_mb: u64,
                                 sha256: &str| {
            let (quality_tier, quality_rank) = if id.contains("x_low") {
                (QualityTier::CompactEdge, 35)
            } else if id.ends_with("-low") {
                (QualityTier::CompactEdge, 45)
            } else {
                (QualityTier::Standard, 74)
            };
            let mut cons = vec![
                "Single-speaker preset (no reference voice cloning)".to_string(),
                "Fixed intonation with limited emotional steering".to_string(),
            ];
            if quality_tier == QualityTier::CompactEdge {
                cons.insert(
                        0,
                        "Compact edge checkpoint (lower acoustic naturalness than Medium+ or OmniVoice/Kokoro)".to_string(),
                    );
            }
            CatalogItem {
                id: id.to_string(),
                name: name.to_string(),
                description: desc.to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Onnx,
                size_bytes: size_mb * 1024 * 1024,
                sha256: sha256.to_string(),
                download_url: format!(
                    "https://huggingface.co/rhasspy/piper-voices/resolve/main/{repo_path}"
                ),
                docs_url: "https://huggingface.co/rhasspy/piper-voices".to_string(),
                license: "MIT repository / per-voice terms".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/rhasspy/piper-voices".to_string(),
                pros: vec![
                    "No Python required via native Piper C++ CLI".to_string(),
                    "100% offline ONNX inference faster than real-time on CPU".to_string(),
                    "Tiny disk & RAM footprint (~60 MB)".to_string(),
                ],
                cons,
                best_for: vec![
                    "Low-latency offline CPU voice agents".to_string(),
                    "Privacy-strict air-gapped narration".to_string(),
                ],
                min_ram_mb: 512,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "native_piper_cli".to_string(),
                supported_languages: vec![lang.to_string()],
                quality_tier,
                quality_rank,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            }
        };

        let mut models = vec![
            piper_voice_entry(
                "piper-en-lessac-medium",
                "Piper Lessac Medium (en-US)",
                "Balanced studio-grade offline English (US) neural voice trained on VITS ONNX with crisp articulation and zero cloud dependency.",
                "en-US",
                "en/en_US/lessac/medium/en_US-lessac-medium.onnx",
                60,
                "5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f",
            ),
            piper_voice_entry(
                "en_US-amy-medium",
                "Piper Amy Medium (en-US)",
                "Warm, conversational English (US) female Piper ONNX voice ideal for assistants and UI feedback; no Python required for core synthesis.",
                "en-US",
                "en/en_US/amy/medium/en_US-amy-medium.onnx",
                60,
                "cf9ccdec59f05adee47173f6fb4d89e8b0c5f30c178748d2572fe4efd1d2724c",
            ),
            piper_voice_entry(
                "en_US-danny-low",
                "Piper Danny Low (en-US)",
                "Ultra-low-latency compact English (US) male Piper ONNX voice tuned for Raspberry Pi and constrained CPU hardware.",
                "en-US",
                "en/en_US/danny/low/en_US-danny-low.onnx",
                60,
                "56a9ae9499e961514f060aac2866cb323a21e5989592fc4f208e56fdc323ab64",
            ),
            piper_voice_entry(
                "en_GB-alan-medium",
                "Piper Alan Medium (en-GB)",
                "Articulate British English male Piper ONNX voice delivering clean documentary and technical narration fully offline.",
                "en-GB",
                "en/en_GB/alan/medium/en_GB-alan-medium.onnx",
                60,
                "149984ff0aedb53d9d5a0051f5ce5d0532bca5237d7a8f16ec624d4d98904dd1",
            ),
            piper_voice_entry(
                "es_ES-carlfm-x_low",
                "Piper Carlfm X-Low (es-ES)",
                "Ultra-compact 27 MB European Spanish male Piper ONNX voice built for instant offline edge responses.",
                "es-ES",
                "es/es_ES/carlfm/x_low/es_ES-carlfm-x_low.onnx",
                27,
                "d69677323a907cd4963f42b29c20a98b5d6bfa7f3e64df339915e4650c00d125",
            ),
            piper_voice_entry(
                "fr_FR-siwis-medium",
                "Piper Siwis Medium (fr-FR)",
                "Expressive French female Piper VITS ONNX voice trained on native conversational corpora for natural French cadence.",
                "fr-FR",
                "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx",
                60,
                "b1d946fd68d0347155fa59bce0a018924abbef3c1561181db45ca463d83963ef",
            ),
            piper_voice_entry(
                "de_DE-thorsten-medium",
                "Piper Thorsten Medium (de-DE)",
                "Clean German male Piper ONNX voice from the Thorsten-Voice open dataset, strong consonant clarity on CPU.",
                "de-DE",
                "de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx",
                60,
                "fd270eb3d1ebf91d763f8a0f949b1b1bebdfefaea18c3aaf8577dd34536e064f",
            ),
            CatalogItem {
                id: "kokoro-v0_19".to_string(),
                name: "Kokoro 82M Multilingual (v1.0 ONNX)".to_string(),
                description: "82M-parameter open-weights StyleTTS2-inspired synthesis engine delivering studio-grade prosody across English, Japanese, Mandarin, French, and Spanish at tiny footprint (onnx-community/Kokoro-82M-v1.0-ONNX).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Onnx,
                size_bytes: 310 * 1024 * 1024,
                sha256: "8fbea51ea711f2af382e88c833d9e288c6dc82ce5e98421ea61c058ce21a34cb".to_string(),
                download_url: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model.onnx".to_string(),
                docs_url: "https://huggingface.co/hexgrad/Kokoro-82M".to_string(),
                license: "Apache-2.0".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX".to_string(),
                pros: vec![
                    "Exceptional naturalness for an 82M parameter Apache-2.0 model".to_string(),
                    "Fast on both CPU and modest GPUs (~310 MB download)".to_string(),
                    "Rich built-in multi-voice style blending".to_string(),
                ],
                cons: vec![
                    "No arbitrary reference cloning (uses curated voicepacks)".to_string(),
                    "Requires optional Python Kokoro sidecar runtime".to_string(),
                ],
                best_for: vec![
                    "Long-form audiobooks & podcasts on CPU/mid-range GPUs".to_string(),
                    "Commercial projects needing Apache-2.0 quality".to_string(),
                ],
                min_ram_mb: 2048,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "python_kokoro".to_string(),
                supported_languages: vec!["en".to_string(), "es".to_string(), "fr".to_string(), "ja".to_string(), "zh".to_string()],
                quality_tier: QualityTier::HighQuality,
                quality_rank: 86,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "whisper-base".to_string(),
                name: "Whisper Base Encoder (ONNX)".to_string(),
                description: "Balanced 79 MB ONNX multilingual automatic speech recognition encoder ideal for fast Auto-Transcribe reference clip captioning (onnx-community/whisper-base).".to_string(),
                model_type: ModelType::Asr,
                format: ModelFormat::Onnx,
                size_bytes: 79 * 1024 * 1024,
                sha256: "a9f3b752833b49e880dec91ee5b6d936112be7c3ea07c221024ba493439f46fe".to_string(),
                download_url: "https://huggingface.co/onnx-community/whisper-base/resolve/main/onnx/encoder_model.onnx".to_string(),
                docs_url: "https://huggingface.co/onnx-community/whisper-base".to_string(),
                license: "MIT (upstream Whisper)".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/onnx-community/whisper-base".to_string(),
                pros: vec![
                    "Compact 79 MB ONNX weights running fast on CPU".to_string(),
                    "Solid multilingual accuracy for short voice-clone clips".to_string(),
                ],
                cons: vec![
                    "Lower accuracy than Whisper Small/Medium on heavy accents or noisy rooms".to_string(),
                ],
                best_for: vec![
                    "Fast voice-clone clip auto-transcription on laptops".to_string(),
                    "Real-time dictation drafts".to_string(),
                ],
                min_ram_mb: 1024,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["en".to_string(), "es".to_string(), "fr".to_string(), "de".to_string(), "zh".to_string()],
                quality_tier: QualityTier::Standard,
                quality_rank: 72,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "whisper-small".to_string(),
                name: "Whisper Small Encoder (ONNX)".to_string(),
                description: "Higher-accuracy 336 MB ONNX multilingual transcription encoder for noisy audio, punctuation stability, and studio dubbing scripts (onnx-community/whisper-small).".to_string(),
                model_type: ModelType::Asr,
                format: ModelFormat::Onnx,
                size_bytes: 336 * 1024 * 1024,
                sha256: "b37cd6625dc36f9178ec7539a1876b9680ea26a910097e092be39dc766320c7b".to_string(),
                download_url: "https://huggingface.co/onnx-community/whisper-small/resolve/main/onnx/encoder_model.onnx".to_string(),
                docs_url: "https://huggingface.co/onnx-community/whisper-small".to_string(),
                license: "MIT (upstream Whisper)".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/onnx-community/whisper-small".to_string(),
                pros: vec![
                    "Significantly fewer word errors than Base on accented speech".to_string(),
                    "Clean punctuation for multi-speaker script alignment".to_string(),
                ],
                cons: vec![
                    "~4x larger download and slower on low-power CPUs than Base".to_string(),
                ],
                best_for: vec![
                    "Accurate dubbing & reference voice transcript prep".to_string(),
                    "Longer podcast/interview ingestion".to_string(),
                ],
                min_ram_mb: 2048,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["en".to_string(), "es".to_string(), "fr".to_string(), "de".to_string()],
                quality_tier: QualityTier::HighQuality,
                quality_rank: 88,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "silero-vad".to_string(),
                name: "Silero Voice Activity Detector".to_string(),
                description: "Ultra-light 2 MB enterprise ONNX speech-presence and pause detector filtering silence, breaths, and background noise before cloning or ASR (snakers4/silero-vad).".to_string(),
                model_type: ModelType::Vad,
                format: ModelFormat::Onnx,
                size_bytes: 2 * 1024 * 1024,
                sha256: "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31".to_string(),
                download_url: "https://github.com/snakers4/silero-vad/raw/446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4/src/silero_vad/data/silero_vad.onnx".to_string(),
                docs_url: "https://github.com/snakers4/silero-vad".to_string(),
                license: "MIT".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://github.com/snakers4/silero-vad/blob/master/LICENSE".to_string(),
                pros: vec![
                    "2 MB footprint processes 30ms audio chunks in <1ms on CPU".to_string(),
                    "Dramatically improves cloning reference cleanup".to_string(),
                ],
                cons: vec![
                    "Utility detector only (does not synthesize speech)".to_string(),
                ],
                best_for: vec![
                    "Trimming silence from mic recordings & telephony streams".to_string(),
                    "Pre-filtering noisy voice cloning references".to_string(),
                ],
                min_ram_mb: 256,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "onnx_runtime".to_string(),
                supported_languages: vec!["*".to_string()],
                quality_tier: QualityTier::HighQuality,
                quality_rank: 90,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "omnivoice-base".to_string(),
                name: "OmniVoice 600+ Multilingual Zero-Shot".to_string(),
                description: "Massively multilingual 600+ language zero-shot voice cloning diffusion/LM architecture supporting cross-lingual cloning across Indic, CJK, Arabic, and European languages (k2-fsa/OmniVoice).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 2337 * 1024 * 1024,
                sha256: "730839316de585f4c8298ec0e1712efc10fb19c6fa4e36eb741cb8d51ebcf6aa".to_string(),
                download_url: "https://huggingface.co/k2-fsa/OmniVoice/resolve/main/model.safetensors".to_string(),
                docs_url: "https://huggingface.co/k2-fsa/OmniVoice".to_string(),
                license: "CC-BY-NC (weights) / Apache-2.0 (code)".to_string(),
                license_risk: LicenseRisk::Restricted,
                license_url: "https://huggingface.co/k2-fsa/OmniVoice#license".to_string(),
                pros: vec![
                    "Covers 600+ languages & cross-lingual voice preservation".to_string(),
                    "High similarity cloning from short 3–10s samples".to_string(),
                ],
                cons: vec![
                    "Large 2.3 GB weights; slow without >=4 GB CUDA/MPS GPU".to_string(),
                    "Requires Python Neural Sidecar running on port 9000".to_string(),
                ],
                best_for: vec![
                    "Multilingual & Indic voice cloning (Malayalam, Hindi, Tamil, Arabic)".to_string(),
                    "Cross-lingual dubbing keeping original speaker identity".to_string(),
                ],
                min_ram_mb: 4096,
                min_vram_mb: 4096,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["*".to_string()],
                quality_tier: QualityTier::StudioFlagship,
                quality_rank: 98,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "indicf5-indic".to_string(),
                name: "IndicF5 11-Language Indic Voice Clone (Community Mirror)".to_string(),
                description: "Community mirror of AI4Bharat IndicF5 for cross-lingual Indian voice cloning (Malayalam, Hindi, Tamil, Telugu, Kannada, Bengali, Marathi, Gujarati, Punjabi, Odia, Assamese); upstream weights are NOT bundled and the mirror's licence/redistribution terms are unverified (Aditya02/IndicF5).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 1180 * 1024 * 1024,
                sha256: "ba7f3671180fb7784e24bd1dafc96e729a38ce02e7f6d3877cdef32525a1865c".to_string(),
                download_url: "https://huggingface.co/Aditya02/IndicF5/resolve/main/model.safetensors".to_string(),
                docs_url: "https://huggingface.co/Aditya02/IndicF5".to_string(),
                license: "Unverified community mirror (upstream AI4Bharat IndicF5 terms)".to_string(),
                license_risk: LicenseRisk::Unknown,
                license_url: "https://huggingface.co/Aditya02/IndicF5".to_string(),
                pros: vec![
                    "Top Indic articulation & cross-lingual cloning (Hindi ref -> Malayalam script) on CPU or GPU".to_string(),
                    "No HuggingFace token/gating required for the community mirror".to_string(),
                    "Pairs cleanly with per-sentence silence splitting and close-mic mastering".to_string(),
                ],
                cons: vec![
                    "Licence and redistribution terms are unverified — explicit acknowledgment required; not bundled or in default max setup".to_string(),
                    "Specialized for 11 Indian languages (use OmniVoice or Chatterbox for European/CJK)".to_string(),
                    "Requires optional Python transformers runtime (`transformers`, `accelerate`, `soundfile`)".to_string(),
                ],
                best_for: vec![
                    "Malayalam, Hindi, Tamil, Telugu & Kannada zero-shot narration".to_string(),
                    "CPU-only laptops wanting authentic Indian speech without gated tokens".to_string(),
                ],
                min_ram_mb: 2048,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec![
                    "ml".to_string(),
                    "hi".to_string(),
                    "ta".to_string(),
                    "te".to_string(),
                    "kn".to_string(),
                    "bn".to_string(),
                    "mr".to_string(),
                    "gu".to_string(),
                    "pa".to_string(),
                    "or".to_string(),
                    "as".to_string(),
                ],
                quality_tier: QualityTier::StudioFlagship,
                quality_rank: 95,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: voxforge_core::voxpack::POCKET_MULTILINGUAL_ENGINE_ID.to_string(),
                name: "Pocket TTS Multilingual".to_string(),
                description: "Pinned Thanushttk/pocket-tts-multilingual release with streaming CPU synthesis and reference-conditioned voice cloning; exports portable .voxpack voice states for one-bake CPU reuse.".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 438_344_763,
                sha256: voxforge_core::voxpack::POCKET_MULTILINGUAL_WEIGHTS_SHA256.to_string(),
                download_url: voxforge_core::voxpack::POCKET_MULTILINGUAL_ASSETS[1].url.to_string(),
                docs_url: "https://huggingface.co/Thanushttk/pocket-tts-multilingual".to_string(),
                license: "CC-BY-4.0 (weights); package license varies".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/Thanushttk/pocket-tts-multilingual".to_string(),
                pros: vec![
                    "CPU-first multilingual Pocket TTS (en-US, hi-IN, mr-IN, kn-IN, ta-IN, te-IN, ml-IN)".to_string(),
                    "One baked .voxpack can be reused on CPU without re-encoding the reference".to_string(),
                    "Streaming synthesis on CPU with pinned model hashes".to_string(),
                ],
                cons: vec![
                    "Pocket clone quality only; not OmniVoice parity".to_string(),
                    "Malayalam pronunciation is weaker than the other supported languages".to_string(),
                    "GPU baking and cross-host behavior are not verified until measured".to_string(),
                ],
                best_for: vec![
                    "Portable voice cloning packages reused on CPU hosts".to_string(),
                    "Offline multilingual narration with baked voice states".to_string(),
                ],
                min_ram_mb: 2048,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec![
                    "en-US".to_string(),
                    "hi-IN".to_string(),
                    "mr-IN".to_string(),
                    "kn-IN".to_string(),
                    "ta-IN".to_string(),
                    "te-IN".to_string(),
                    "ml-IN".to_string(),
                ],
                quality_tier: QualityTier::Standard,
                quality_rank: 74,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "pocket-tts".to_string(),
                name: "PocketTTS Real-Time CPU Voice".to_string(),
                description: "Kyutai Labs compact ~100M parameter continuous audio LM engine engineered specifically to stream natural speech faster than real-time on standard laptop CPUs (kyutai/pocket-tts-without-voice-cloning, 219 MB English weights).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 219_029_196,
                sha256: "4c56cbd171c63e8a26ea61f5d48b8a0cd8f3c51f4652c0ab9a19bfcced8c931d".to_string(),
                download_url: "https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/main/languages/english/model.safetensors".to_string(),
                docs_url: "https://huggingface.co/kyutai/pocket-tts-without-voice-cloning".to_string(),
                license: "CC-BY-4.0".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/kyutai/pocket-tts-without-voice-cloning".to_string(),
                pros: vec![
                    "Tiny 219 MB safetensors package runs smoothly on CPU-only hosts".to_string(),
                    "Pocket TTS v4.0.1 synthesizes preset voices faster than real-time on laptop CPUs".to_string(),
                    "Optional int8 quantization and per-language model selection reduce memory further".to_string(),
                ],
                cons: vec![
                    "Non-gated weights exclude voice cloning; only preset voices (alba, cosette, marius, ...)".to_string(),
                    "Voice cloning requires gated kyutai/pocket-tts weights plus Hugging Face authentication".to_string(),
                    "Limited to core European languages (en/fr/de/es/it/pt/nl); requires Python + torch".to_string(),
                ],
                best_for: vec![
                    "CPU-only laptops needing fast conversational speech".to_string(),
                    "Live voice assistants and screen readers".to_string(),
                ],
                min_ram_mb: 1024,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["en".to_string(), "fr".to_string(), "de".to_string(), "es".to_string(), "it".to_string(), "pt".to_string(), "nl".to_string()],
                quality_tier: QualityTier::Standard,
                quality_rank: 72,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "qwen3-tts-0_6b-base".to_string(),
                name: "Qwen3-TTS 12Hz 0.6B Base (Commercial OK)".to_string(),
                description: "Apache-2.0 Alibaba Qwen3-TTS 0.6B zero-shot voice cloning model covering 10 major languages; fits 4 GB GPUs in an isolated Python environment (Qwen/Qwen3-TTS-12Hz-0.6B-Base).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 1745 * 1024 * 1024,
                sha256: "180b3b10eb1c9f1b4db7806d5475bae3071c0243c299d49926bab1da3b6946f6".to_string(),
                download_url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-Base/resolve/main/model.safetensors".to_string(),
                docs_url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-Base".to_string(),
                license: "Apache-2.0".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-Base".to_string(),
                pros: vec![
                    "Commercial-safe Apache-2.0 weights and code".to_string(),
                    "Fits ~4 GB VRAM GPUs cleanly with zero-shot cloning across 10 core languages".to_string(),
                ],
                cons: vec![
                    "Requires isolated Python env (`qwen-tts==0.1.1` pins `transformers==4.57.3`, conflicting with OmniVoice `>=5.3.0`)".to_string(),
                    "No native Malayalam/Indic support — use OmniVoice for Indic & 600+ languages".to_string(),
                ],
                best_for: vec![
                    "Commercial-safe voice cloning on 4 GB+ GPUs (en/zh/ja/ko/de/fr/ru/pt/es/it)".to_string(),
                    "Teams wanting Apache-2.0 alternative to CC-BY-NC OmniVoice".to_string(),
                ],
                min_ram_mb: 4096,
                min_vram_mb: 4096,
                requires_gpu: false,
                runtime_requirement: "isolated_python_sidecar".to_string(),
                supported_languages: vec![
                    "zh".to_string(), "en".to_string(), "ja".to_string(), "ko".to_string(), "de".to_string(),
                    "fr".to_string(), "ru".to_string(), "pt".to_string(), "es".to_string(), "it".to_string(),
                ],
                quality_tier: QualityTier::HighQuality,
                quality_rank: 89,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "qwen3-tts-1_7b-base".to_string(),
                name: "Qwen3-TTS 12Hz 1.7B Base (Commercial OK)".to_string(),
                description: "Apache-2.0 Alibaba Qwen3-TTS 1.7B flagship zero-shot voice cloning model covering 10 major languages; recommended for 6–8 GB+ GPUs in an isolated Python environment (Qwen/Qwen3-TTS-12Hz-1.7B-Base).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 3679 * 1024 * 1024,
                sha256: "38fc7fc51c5e776e840414b6fd443962e9411b9654888fd7913e4da643cb857c".to_string(),
                download_url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base/resolve/main/model.safetensors".to_string(),
                docs_url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base".to_string(),
                license: "Apache-2.0".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base".to_string(),
                pros: vec![
                    "Commercial-safe Apache-2.0 weights and code".to_string(),
                    "Higher cloning fidelity and prosody stability across 10 core languages".to_string(),
                ],
                cons: vec![
                    "Heavy 3.7 GB weights; prefers 6–8 GB+ CUDA/MPS VRAM".to_string(),
                    "Requires isolated Python env (`qwen-tts==0.1.1` pins `transformers==4.57.3`, conflicting with OmniVoice `>=5.3.0`)".to_string(),
                    "No native Malayalam/Indic support — use OmniVoice for Indic & 600+ languages".to_string(),
                ],
                best_for: vec![
                    "Commercial client voice cloning on workstation GPUs (en/zh/ja/ko/de/fr/ru/pt/es/it)".to_string(),
                    "High-similarity English, European, and CJK narration".to_string(),
                ],
                min_ram_mb: 8192,
                min_vram_mb: 6144,
                requires_gpu: true,
                runtime_requirement: "isolated_python_sidecar".to_string(),
                supported_languages: vec![
                    "zh".to_string(), "en".to_string(), "ja".to_string(), "ko".to_string(), "de".to_string(),
                    "fr".to_string(), "ru".to_string(), "pt".to_string(), "es".to_string(), "it".to_string(),
                ],
                quality_tier: QualityTier::StudioFlagship,
                quality_rank: 93,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "voxcpm2".to_string(),
                name: "VoxCPM2 Tokenizer-Free Multilingual TTS".to_string(),
                description: "OpenBMB VoxCPM2 end-to-end tokenizer-free speech synthesis and zero-shot voice cloning model with 44.1 kHz output (openbmb/VoxCPM2, Apache-2.0).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 4_580_080_592,
                sha256: "f7f964cfa9da23653baec6e6f7750719977ad944ed9f95fe52fe3a620506891d".to_string(),
                download_url: "https://huggingface.co/openbmb/VoxCPM2/resolve/main/model.safetensors".to_string(),
                docs_url: "https://huggingface.co/openbmb/VoxCPM2".to_string(),
                license: "Apache-2.0".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/openbmb/VoxCPM2".to_string(),
                pros: vec![
                    "Apache-2.0 weights with high-fidelity multilingual zero-shot cloning".to_string(),
                    "Tokenizer-free architecture produces natural prosody at 44.1 kHz".to_string(),
                ],
                cons: vec![
                    "Heavy ~4.6 GB safetensors weights plus ~377 MB audiovae checkpoint".to_string(),
                    "Upstream requires Python >=3.10,<3.13, PyTorch >=2.5, and CUDA >=12.0".to_string(),
                    "Optional isolated environment only; not part of default pinned sidecar installs".to_string(),
                ],
                best_for: vec![
                    "High-fidelity Chinese/English cloning on 8 GB+ CUDA GPUs".to_string(),
                    "Users comfortable isolating Python 3.11/3.12 environments".to_string(),
                ],
                min_ram_mb: 8192,
                min_vram_mb: 8192,
                requires_gpu: true,
                runtime_requirement: "isolated_python_sidecar".to_string(),
                supported_languages: vec!["zh".to_string(), "en".to_string()],
                quality_tier: QualityTier::StudioFlagship,
                quality_rank: 90,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "supertonic-3".to_string(),
                name: "Supertonic High-Fidelity Predictor (ONNX)".to_string(),
                description: "Supertone ultra-fast flow-matching ONNX speech predictor designed for crisp 44.1 kHz studio cadence across English, Spanish, French, German, Japanese, Korean, and Chinese (Supertone/supertonic).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Onnx,
                size_bytes: 2 * 1024 * 1024,
                sha256: "b861580c56a0cba2a2b82aa697ecb3c5a163c3240c60a0ddfac369d21d054092".to_string(),
                download_url: "https://huggingface.co/Supertone/supertonic/resolve/main/onnx/duration_predictor.onnx".to_string(),
                docs_url: "https://huggingface.co/Supertone/supertonic".to_string(),
                license: "OpenRAIL-M (weights) / MIT (sample code)".to_string(),
                license_risk: LicenseRisk::Restricted,
                license_url: "https://huggingface.co/Supertone/supertonic/blob/main/LICENSE".to_string(),
                pros: vec![
                    "Extremely fast ONNX duration prediction suitable for low-end CPUs".to_string(),
                    "Supports East Asian + European languages cleanly".to_string(),
                ],
                cons: vec![
                    "Component ONNX file only; pairs with Supertone full ONNX runtime stack".to_string(),
                    "Check OpenRail-M license terms before commercial deployment".to_string(),
                ],
                best_for: vec![
                    "Fast CPU duration modeling experiments".to_string(),
                    "Low-overhead ONNX timing pipelines".to_string(),
                ],
                min_ram_mb: 1024,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "onnx_runtime".to_string(),
                supported_languages: vec!["en".to_string(), "es".to_string(), "fr".to_string(), "de".to_string(), "ja".to_string(), "ko".to_string(), "zh".to_string()],
                quality_tier: QualityTier::CompactEdge,
                quality_rank: 60,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "indextts-2_5".to_string(),
                name: "IndexTTS 2 Expressive Emotion Voice".to_string(),
                description: "Bilibili IndexTeam autoregressive + flow-matching expressive TTS model separating timbre cloning from explicit emotion & duration control (IndexTeam/IndexTTS-2).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::PyTorch,
                size_bytes: 3323 * 1024 * 1024,
                sha256: "baaaeb8b56328da81731dc540a85a7dee32eca9da28f174b05757cb651c602a4".to_string(),
                download_url: "https://huggingface.co/IndexTeam/IndexTTS-2/resolve/main/gpt.pth".to_string(),
                docs_url: "https://huggingface.co/IndexTeam/IndexTTS-2".to_string(),
                license: "Upstream terms (no licence declared)".to_string(),
                license_risk: LicenseRisk::Unknown,
                license_url: "https://huggingface.co/IndexTeam/IndexTTS-2".to_string(),
                pros: vec![
                    "Top-tier emotional expressiveness and disentangled emotion vectors".to_string(),
                    "Precise duration alignment for video dubbing".to_string(),
                ],
                cons: vec![
                    "Heaviest download (3.3 GB GPT weights) and VRAM-hungry (~6 GB recommended)".to_string(),
                    "Slow on CPU-only or 4 GB VRAM GPUs".to_string(),
                ],
                best_for: vec![
                    "Dramatic game character dialogue & emotional acting".to_string(),
                    "Synced multi-emotion film/video dubbing on workstation GPUs".to_string(),
                ],
                min_ram_mb: 4096,
                min_vram_mb: 6144,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["en".to_string(), "zh".to_string(), "ja".to_string(), "es".to_string(), "ar".to_string()],
                quality_tier: QualityTier::StudioFlagship,
                quality_rank: 94,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "sherpa-onnx-asr".to_string(),
                name: "Sherpa-ONNX Whisper Tiny Encoder (Int8)".to_string(),
                description: "Next-gen Kaldi / Sherpa int8 quantized Whisper Tiny ONNX encoder (13 MB) built for instant offline English ASR on minimal RAM devices (csukuangfj/sherpa-onnx-whisper-tiny.en).".to_string(),
                model_type: ModelType::Asr,
                format: ModelFormat::Onnx,
                size_bytes: 13 * 1024 * 1024,
                sha256: "0ce578b827c94a961aacb8fa14b02f096504b337e5c94be37c36238cbe3e8bc6".to_string(),
                download_url: "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny.en/resolve/main/tiny.en-encoder.int8.onnx".to_string(),
                docs_url: "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny.en".to_string(),
                license: "Apache-2.0 (sherpa-onnx) / MIT (upstream Whisper)".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny.en".to_string(),
                pros: vec![
                    "Microscopic 13 MB download runs effortlessly on any CPU".to_string(),
                    "Int8 quantization cuts RAM below 512 MB".to_string(),
                ],
                cons: vec![
                    "English-only and lower robustness on background noise than Whisper Small".to_string(),
                ],
                best_for: vec![
                    "Low-RAM laptops & quick English reference clip captioning".to_string(),
                    "Embedded push-to-talk commands".to_string(),
                ],
                min_ram_mb: 512,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "onnx_runtime".to_string(),
                supported_languages: vec!["en".to_string()],
                quality_tier: QualityTier::CompactEdge,
                quality_rank: 52,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "chatterbox-turbo".to_string(),
                name: "Chatterbox-Turbo 350M (Sub-150ms Cloning)".to_string(),
                description: "Resemble AI distilled MIT-licensed 350M GPT-2/GPT mel-decoder engineered for <150ms streaming latency, 5-second zero-shot cloning, and inline tags like [laugh], [chuckle], and [sigh] (ResembleAI/chatterbox-turbo).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 1827 * 1024 * 1024,
                sha256: "fcf1f8c1d651bb7e3acd69ee5be269b4ac10c02980b7708213d598bc9f7cdf87".to_string(),
                download_url: "https://huggingface.co/ResembleAI/chatterbox-turbo/resolve/main/t3_turbo_v1.safetensors".to_string(),
                docs_url: "https://huggingface.co/ResembleAI/chatterbox-turbo".to_string(),
                license: "MIT".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/ResembleAI/chatterbox-turbo".to_string(),
                pros: vec![
                    "Sub-150ms time-to-first-audio on CUDA GPUs with 1-step mel decoder".to_string(),
                    "Native 5-second zero-shot cloning + realistic [laugh]/[chuckle]/[cough] tags".to_string(),
                    "Permissive MIT license".to_string(),
                ],
                cons: vec![
                    "English-only (use Chatterbox 500M Multilingual for other languages)".to_string(),
                    "1.8 GB checkpoint + requires PyTorch sidecar & ~4 GB VRAM for real-time speed".to_string(),
                ],
                best_for: vec![
                    "Real-time expressive English AI voice agents".to_string(),
                    "Natural storytelling with paralinguistic reactions".to_string(),
                ],
                min_ram_mb: 4096,
                min_vram_mb: 4096,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["en".to_string()],
                quality_tier: QualityTier::HighQuality,
                quality_rank: 91,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "chatterbox-multilingual".to_string(),
                name: "Chatterbox 500M Multilingual (23 Langs)".to_string(),
                description: "Resemble AI flagship 500M zero-shot voice cloning foundation model covering 23 major languages with exaggerated emotion controls and PerTh neural watermarking (ResembleAI/chatterbox).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 2044 * 1024 * 1024,
                sha256: "5b2194350053f9fc01544e614d923f1e5c8cd785ba596acc142d3d1d8614908c".to_string(),
                download_url: "https://huggingface.co/ResembleAI/chatterbox/resolve/main/t3_23lang.safetensors".to_string(),
                docs_url: "https://huggingface.co/ResembleAI/chatterbox".to_string(),
                license: "MIT".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/ResembleAI/chatterbox".to_string(),
                pros: vec![
                    "Covers 23 languages with strong zero-shot speaker similarity".to_string(),
                    "Exaggeration/CFG steering from calm narration to dramatic acting".to_string(),
                ],
                cons: vec![
                    "Larger 2.0 GB footprint & slower than Turbo (prefers >=4–6 GB VRAM)".to_string(),
                    "Requires Python sidecar environment".to_string(),
                ],
                best_for: vec![
                    "Expressive Hindi, Spanish, French, German, Arabic, Japanese & Chinese cloning".to_string(),
                    "Studio-grade audiobook & dubbing rendering".to_string(),
                ],
                min_ram_mb: 4096,
                min_vram_mb: 4096,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["en".to_string(), "es".to_string(), "fr".to_string(), "de".to_string(), "hi".to_string(), "ja".to_string(), "zh".to_string(), "ar".to_string()],
                quality_tier: QualityTier::StudioFlagship,
                quality_rank: 93,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "kitten-tts-2".to_string(),
                name: "KittenTTS 2 Lightweight CPU Engine".to_string(),
                description: "KittenML ultra-compact CPU-friendly expressive synthesis & short-sample cloning checkpoint (~510 MB) built for private laptops without heavyweight GPUs (KittenML/kitten-tts-2).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::PyTorch,
                size_bytes: 510 * 1024 * 1024,
                sha256: "c67c1a700358695c780c64417328b74f4d6a71f7363df7cdbbcda6133d6096ae".to_string(),
                download_url: "https://huggingface.co/KittenML/kitten-tts-2/resolve/main/cpp/default/decoder.pt".to_string(),
                docs_url: "https://huggingface.co/KittenML/kitten-tts-2".to_string(),
                license: "Stellon Labs Community License".to_string(),
                license_risk: LicenseRisk::Restricted,
                license_url: "https://huggingface.co/KittenML/kitten-tts-2/blob/main/LICENSE.md".to_string(),
                pros: vec![
                    "~510 MB total footprint runs smoothly on 1 GB RAM CPU hosts".to_string(),
                    "Supports in-context voice cloning and expression tags without CUDA".to_string(),
                ],
                cons: vec![
                    "English-focused voice coverage".to_string(),
                    "Lower speaker cloning nuance than 500M+ GPU foundation models".to_string(),
                ],
                best_for: vec![
                    "Private CPU-only English synthesis & lightweight cloning".to_string(),
                    "Developer workstations conserving VRAM".to_string(),
                ],
                min_ram_mb: 1024,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["en".to_string()],
                quality_tier: QualityTier::CompactEdge,
                quality_rank: 56,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "canto-tts-nano".to_string(),
                name: "Canto-TTS Nano (HK Cantonese ONNX)".to_string(),
                description: "0.1B parameter MOSS-TTS-Nano ONNX model fine-tuned specifically for natural Hong Kong Cantonese tone accuracy and clean inline Cantonese-English code-switching on CPU (typangaa/canto-tts-nano).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Onnx,
                size_bytes: 421 * 1024 * 1024,
                sha256: "6cf65e309adf12f837af995a7f81f6b13ded287af21763df9f9421c1c96c5137".to_string(),
                download_url: "https://huggingface.co/typangaa/canto-tts-nano/resolve/main/MOSS-TTS-Nano-cantophon-ONNX/moss_tts_global_shared.data".to_string(),
                docs_url: "https://huggingface.co/typangaa/canto-tts-nano".to_string(),
                license: "Apache-2.0".to_string(),
                license_risk: LicenseRisk::Permissive,
                license_url: "https://huggingface.co/typangaa/canto-tts-nano".to_string(),
                pros: vec![
                    "CPU-first ONNX (~421 MB) with ~84% Cantonese tone accuracy".to_string(),
                    "Handles mixed Hong Kong Cantonese + English sentences cleanly offline".to_string(),
                ],
                cons: vec![
                    "Specialized purely for Cantonese/English — use Edge-TTS or OmniVoice for other languages".to_string(),
                    "Requires optional Python ONNX runner package for local execution".to_string(),
                ],
                best_for: vec![
                    "Offline Hong Kong Cantonese voiceovers & bilingual Cantonese-English UI".to_string(),
                    "CPU-only machines needing local Cantonese speech".to_string(),
                ],
                min_ram_mb: 1024,
                min_vram_mb: 0,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["zh-HK".to_string(), "en".to_string()],
                quality_tier: QualityTier::Standard,
                quality_rank: 68,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
            CatalogItem {
                id: "f5-tts-v1".to_string(),
                name: "F5-TTS v1 Base Flow-Matching".to_string(),
                description: "Non-autoregressive flow-matching diffusion transformer (DiT + ConvNeXt V2) known for smooth natural prosody and zero-shot English/Chinese cloning (SWivid/F5-TTS).".to_string(),
                model_type: ModelType::Tts,
                format: ModelFormat::Safetensors,
                size_bytes: 1286 * 1024 * 1024,
                sha256: "670900fd14e6c458b95da6e9ed317cdb20dbaf7a1c02ac06a05475a9d32b6a38".to_string(),
                download_url: "https://huggingface.co/SWivid/F5-TTS/resolve/main/F5TTS_v1_Base/model_1250000.safetensors".to_string(),
                docs_url: "https://huggingface.co/SWivid/F5-TTS".to_string(),
                license: "CC-BY-NC-4.0".to_string(),
                license_risk: LicenseRisk::Restricted,
                license_url: "https://huggingface.co/SWivid/F5-TTS".to_string(),
                pros: vec![
                    "Very natural non-robotic cadence via continuous flow-matching".to_string(),
                    "Strong speaker cloning consistency across medium/long paragraphs".to_string(),
                ],
                cons: vec![
                    "Non-commercial CC-BY-NC weight license restrictions may apply".to_string(),
                    "Iterative NFE diffusion steps need CUDA GPU for real-time speed".to_string(),
                ],
                best_for: vec![
                    "High-naturalness research, personal narration & podcast prototyping".to_string(),
                    "English & Mandarin cloning with clean reference audio".to_string(),
                ],
                min_ram_mb: 4096,
                min_vram_mb: 4096,
                requires_gpu: false,
                runtime_requirement: "python_sidecar".to_string(),
                supported_languages: vec!["en".to_string(), "zh".to_string()],
                quality_tier: QualityTier::HighQuality,
                quality_rank: 90,
                status: ModelStatus::Available,
                installed_at: None,
                local_path: None,
                system_fit: None,
                installed_source: None,
            },
        ];

        let install_roots = if cfg!(test) {
            // Unit tests must never pick up the developer's real model caches.
            InstallRoots::isolated(models_dir.clone())
        } else {
            InstallRoots::from_env()
        };

        for item in &mut models {
            if let Some(found) = installed::detect_install(item, &install_roots) {
                apply_detected_install(item, found);
            }
        }

        let mut map = HashMap::new();
        for m in models {
            map.insert(m.id.clone(), m);
        }

        Self {
            items: Arc::new(RwLock::new(map)),
            allow_simulated_fallback: cfg!(test) || skip_download_env(),
            install_roots,
            install_locks: tokio::sync::Mutex::new(HashMap::new()),
        }
    }

    /// List all catalog items with optional filtering by type or installation state.
    pub async fn list(
        &self,
        model_type: Option<ModelType>,
        installed_only: bool,
    ) -> Vec<CatalogItem> {
        let mut map = self.items.write().await;
        for item in map.values_mut() {
            reconcile_installed_item(item, &self.install_roots, self.allow_simulated_fallback);
        }
        map.values()
            .filter(|item| {
                model_type.is_none_or(|t| item.model_type == t)
                    && (!installed_only || item.status == ModelStatus::Installed)
            })
            .cloned()
            .collect()
    }

    /// List all catalog items enriched with live host compatibility scoring.
    pub async fn list_for_hardware(
        &self,
        model_type: Option<ModelType>,
        installed_only: bool,
        hardware: &HardwareProfile,
    ) -> Vec<CatalogItem> {
        let mut items: Vec<CatalogItem> = self
            .list(model_type, installed_only)
            .await
            .into_iter()
            .map(|mut item| {
                item.system_fit = Some(assess_system_fit(&item, hardware));
                item
            })
            .collect();
        items.sort_by(|a, b| {
            let score_a = a.system_fit.as_ref().map_or(0, |s| s.score) as u16;
            let score_b = b.system_fit.as_ref().map_or(0, |s| s.score) as u16;
            let q_a = a.quality_rank as u16;
            let q_b = b.quality_rank as u16;
            let composite_a = score_a + q_a;
            let composite_b = score_b + q_b;
            composite_b
                .cmp(&composite_a)
                .then_with(|| q_b.cmp(&q_a))
                .then_with(|| a.name.cmp(&b.name))
        });
        items
    }

    /// Normalize engine-facing voice IDs (e.g. `en_US-lessac-medium`) to catalog IDs.
    pub fn canonical_model_id(id: &str) -> &str {
        match id {
            "en_US-lessac-medium" => "piper-en-lessac-medium",
            other => other,
        }
    }

    /// Look up a single catalog item by ID.
    pub async fn get(&self, id: &str) -> Option<CatalogItem> {
        let canonical = Self::canonical_model_id(id);
        let mut map = self.items.write().await;
        let item = map.get_mut(canonical)?;
        reconcile_installed_item(item, &self.install_roots, self.allow_simulated_fallback);
        Some(item.clone())
    }

    /// Look up a single catalog item with live host system-fit assessment.
    pub async fn get_for_hardware(
        &self,
        id: &str,
        hardware: &HardwareProfile,
    ) -> Option<CatalogItem> {
        self.get(id).await.map(|mut item| {
            item.system_fit = Some(assess_system_fit(&item, hardware));
            item
        })
    }

    /// Build the one-click max-setup plan for the detected host hardware tier.
    ///
    /// Restricted/unknown-licence models are excluded unless the caller passes
    /// `include_restricted = true` after explicit user acknowledgment.
    pub async fn max_setup_plan(&self, hardware: &HardwareProfile) -> MaxSetupPlan {
        self.max_setup_plan_with_restricted(hardware, false).await
    }

    /// Build the max-setup plan, optionally including restricted-licence models.
    pub async fn max_setup_plan_with_restricted(
        &self,
        hardware: &HardwareProfile,
        include_restricted: bool,
    ) -> MaxSetupPlan {
        let items = self.list_for_hardware(None, false, hardware).await;
        build_max_setup_plan(items, hardware, include_restricted)
    }

    /// Install/download a catalog model, validating host hardware constraints first.
    ///
    /// The whole lifecycle is published through [`crate::progress`] so the API can
    /// report bytes, throughput and an ETA while the download runs.
    pub async fn install(&self, id: &str, hardware: &HardwareProfile) -> Result<CatalogItem> {
        let canonical = Self::canonical_model_id(id).to_string();

        // Serialize installs per model. A second caller waits, then sees the
        // installed item instead of restarting progress and re-downloading into
        // the same `.part` / chunk paths.
        let model_lock = {
            let mut locks = self.install_locks.lock().await;
            locks
                .entry(canonical.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        let _install_guard = model_lock.lock().await;
        // Drop lock-map entries for idle models occasionally so the map does not
        // grow without bound if many models are installed over a long session.
        {
            let mut locks = self.install_locks.lock().await;
            if locks.len() > 64 {
                locks.retain(|_, lock| Arc::strong_count(lock) > 1);
            }
        }

        // Already present anywhere on the system: return the detected entry
        // without restarting a terminal progress record or touching disk.
        let already_installed = {
            let map = self.items.read().await;
            map.get(&canonical)
                .map(|item| item.status == ModelStatus::Installed)
                .unwrap_or(false)
        };
        if already_installed {
            // Claimed by a route (or a stale record) must not stay queued forever.
            crate::progress::ensure_active(&canonical);
            crate::progress::set_phase(
                &canonical,
                crate::progress::InstallPhase::Installed,
                "Installed",
            );
            if let Some(item) = self.get(id).await {
                return Ok(item);
            }
        }

        // Claim the progress record without resetting one already queued by the
        // API layer (e.g. max setup) so byte counters stay continuous.
        crate::progress::ensure_active(&canonical);
        crate::progress::set_phase(
            &canonical,
            crate::progress::InstallPhase::Downloading,
            "Preparing download",
        );
        let result = self.install_tracked(id, hardware, &canonical).await;
        match &result {
            Ok(_) => crate::progress::set_phase(
                &canonical,
                crate::progress::InstallPhase::Installed,
                "Installed",
            ),
            Err(e) => crate::progress::set_phase(
                &canonical,
                crate::progress::InstallPhase::Failed,
                &e.to_string(),
            ),
        }
        result
    }

    async fn install_tracked(
        &self,
        id: &str,
        hardware: &HardwareProfile,
        canonical: &str,
    ) -> Result<CatalogItem> {
        // Snapshot the entry and validate constraints while holding only a read
        // lock: the download below can take minutes for multi-GB weights and must
        // not block catalog listings or lookups for the whole workspace.
        let snapshot = {
            let map = self.items.read().await;
            map.get(canonical).cloned().ok_or_else(|| {
                VoxForgeError::Engine(format!("Model '{id}' not found in catalog"))
            })?
        };

        // Already present anywhere on the system: return the detected entry
        // instead of downloading the same weights a second time.
        if snapshot.status == ModelStatus::Installed {
            return Ok(snapshot);
        }

        // Validate hardware RAM
        if hardware.total_memory_mb > 0 && hardware.total_memory_mb < snapshot.min_ram_mb {
            return Err(VoxForgeError::HardwareUnsupported(format!(
                "Insufficient host RAM: model '{}' requires at least {}MB, but system only has {}MB",
                id, snapshot.min_ram_mb, hardware.total_memory_mb
            )));
        }

        // Validate GPU requirement
        if snapshot.requires_gpu && hardware.gpus.is_empty() {
            return Err(VoxForgeError::HardwareUnsupported(format!(
                "Dedicated GPU required: model '{}' requires a GPU accelerator, but none was detected",
                id
            )));
        }

        let models_dir = Self::models_dir();
        let is_pocket_multilingual =
            canonical == voxforge_core::voxpack::POCKET_MULTILINGUAL_ENGINE_ID;
        let filename = Self::target_filename_for_model(canonical, snapshot.format);
        let target_path = if is_pocket_multilingual {
            installed::pocket_multilingual_install_dir(&models_dir)
        } else {
            models_dir.join(&filename)
        };

        // Attempt live download if URL is HTTP/HTTPS unless explicitly disabled (or test simulated mode)
        let skip_download = self.allow_simulated_fallback || skip_download_env();

        if !skip_download && is_pocket_multilingual {
            for asset in voxforge_core::voxpack::POCKET_MULTILINGUAL_ASSETS {
                let dest = target_path.join(asset.filename);
                Self::download_file_with_progress(asset.url, &dest, asset.sha256, Some(canonical))
                    .await
                    .map_err(|e| {
                        VoxForgeError::Engine(format!(
                        "Failed to download pinned Pocket TTS Multilingual asset '{}' from {}: {}",
                        asset.filename, asset.url, e
                    ))
                    })?;
            }
        } else if !skip_download
            && (snapshot.download_url.starts_with("http://")
                || snapshot.download_url.starts_with("https://"))
        {
            Self::download_file_with_progress(
                &snapshot.download_url,
                &target_path,
                &snapshot.sha256,
                Some(canonical),
            )
            .await
            .map_err(|e| {
                VoxForgeError::Engine(format!(
                    "Failed to download model '{}' weights from {}: {}",
                    id, snapshot.download_url, e
                ))
            })?;

            // Companion `.onnx.json` config required by Piper ONNX runtime
            if snapshot.download_url.contains("piper-voices")
                && snapshot.download_url.ends_with(".onnx")
            {
                let json_url = format!("{}.json", snapshot.download_url);
                let json_dest = models_dir.join(format!("{filename}.json"));
                Self::download_file(&json_url, &json_dest, "")
                    .await
                    .map_err(|e| {
                        VoxForgeError::Engine(format!(
                            "Failed to download Piper companion config '{json_url}': {e}"
                        ))
                    })?;
                // Validate the config parses as JSON before it is ever handed to
                // the ONNX runtime; a corrupt/HTML error page must not be kept.
                let raw = tokio::fs::read_to_string(&json_dest).await.map_err(|e| {
                    VoxForgeError::AudioProcessing(format!("Failed to read Piper config: {e}"))
                })?;
                if serde_json::from_str::<serde_json::Value>(&raw).is_err() {
                    let _ = tokio::fs::remove_file(&json_dest).await;
                    return Err(VoxForgeError::Engine(
                        "Downloaded Piper companion config is not valid JSON".to_string(),
                    ));
                }
            }
        }

        // Never report Installed for a model whose weights are not actually on
        // disk. Simulated/test installs are exempt (they intentionally skip the
        // download), but a real install that produced no file must fail.
        let installed_on_disk = if is_pocket_multilingual {
            voxforge_core::voxpack::POCKET_MULTILINGUAL_ASSETS
                .iter()
                .all(|asset| target_path.join(asset.filename).is_file())
        } else {
            target_path.exists()
        };
        if !skip_download && !installed_on_disk {
            return Err(VoxForgeError::Engine(format!(
                "Model '{}' has no downloadable weights (url: '{}') and no local file at {}",
                id,
                snapshot.download_url,
                target_path.display()
            )));
        }

        let mut map = self.items.write().await;
        let item = map.get_mut(canonical).ok_or_else(|| {
            VoxForgeError::Engine(format!(
                "Model '{id}' was removed from the catalog during install"
            ))
        })?;
        item.status = ModelStatus::Installed;
        item.installed_at = Some(Utc::now());
        item.local_path = Some(target_path.to_string_lossy().to_string());
        item.installed_source = Some(installed::SOURCE_CATALOG.to_string());

        Ok(item.clone())
    }

    /// Stream download weights from remote URL, computing SHA-256 and saving to disk.
    ///
    /// Bytes land in a sibling `.part` file and are renamed into place only after
    /// the digest check, so a failed transfer never leaves a truncated file that
    /// later looks like installed weights.
    pub async fn download_file(
        url: &str,
        dest: &std::path::Path,
        expected_sha256: &str,
    ) -> Result<()> {
        Self::download_file_with_progress(url, dest, expected_sha256, None).await
    }

    /// [`Self::download_file`] plus live progress published under `progress_id`.
    ///
    /// Two things keep this at line speed: an interrupted transfer resumes from
    /// the bytes already on disk, and a large file is pulled as several byte
    /// ranges in parallel so a single capped connection does not become the
    /// ceiling for the whole install.
    pub async fn download_file_with_progress(
        url: &str,
        dest: &std::path::Path,
        expected_sha256: &str,
        progress_id: Option<&str>,
    ) -> Result<()> {
        use crate::progress;
        use tokio::io::AsyncWriteExt;

        if !Self::is_allowed_model_host(url) {
            return Err(VoxForgeError::Engine(format!(
                "Refusing download from untrusted host: {url}"
            )));
        }

        if let Some(parent) = dest.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| {
                VoxForgeError::AudioProcessing(format!("Failed to create models dir: {e}"))
            })?;
        }

        // Model weights can reach the GBs; bound connect setup and per-read
        // inactivity rather than total transfer time so a slow-but-progressing
        // download is not aborted mid-stream. Validate every redirect hop too:
        // the curated URL allowlist must not be bypassable by a 302.
        let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 8 {
                return attempt.error("Too many redirects while downloading model weights");
            }
            let url = attempt.url().as_str().to_string();
            if ModelCatalogStore::is_allowed_model_host(&url) {
                attempt.follow()
            } else {
                attempt.error(format!("Blocked redirect to untrusted model host: {url}"))
            }
        });
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(30))
            .read_timeout(std::time::Duration::from_secs(120))
            .redirect(redirect_policy)
            .build()
            .map_err(|e| VoxForgeError::Engine(format!("Failed to build HTTP client: {e}")))?;

        let part_path = {
            let mut p = dest.as_os_str().to_owned();
            p.push(".part");
            std::path::PathBuf::from(p)
        };

        let resume_from = tokio::fs::metadata(&part_path)
            .await
            .map(|meta| meta.len())
            .unwrap_or(0);
        if resume_from > 0 {
            // Ranges from an interrupted parallel attempt do not line up with a
            // contiguous resume; drop them so they cannot be stitched into the
            // wrong offsets.
            for index in 0..8u64 {
                let _ = tokio::fs::remove_file(Self::chunk_path(&part_path, index)).await;
                let _ = tokio::fs::remove_file(Self::chunk_meta_path(&part_path, index)).await;
            }
            if let Some(id) = progress_id {
                progress::set_phase(
                    id,
                    progress::InstallPhase::Downloading,
                    "Resuming partial download",
                );
            }
        }

        let mut complete = false;

        // Parallel ranged transfer only from a clean slate: resuming several
        // ranges at once would need per-chunk bookkeeping that a single resumed
        // stream already handles correctly.
        let connections = std::env::var("VOXFORGE_DOWNLOAD_CONNECTIONS")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .map(|n| n.clamp(1, 8))
            .unwrap_or(4);
        let parallel_min_bytes = std::env::var("VOXFORGE_PARALLEL_MIN_BYTES")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(32 * 1024 * 1024);
        if resume_from == 0 && connections > 1 {
            match Self::probe_total_size(&client, url).await {
                Some(total) if total >= parallel_min_bytes => {
                    if let Some(id) = progress_id {
                        progress::set_total(id, total, 0);
                        progress::set_phase(
                            id,
                            progress::InstallPhase::Downloading,
                            &format!("Downloading weights over {connections} connections"),
                        );
                    }
                    Self::download_in_parallel(
                        &client,
                        url,
                        &part_path,
                        total,
                        connections,
                        progress_id,
                    )
                    .await?;
                    complete = true;
                }
                Some(total) => tracing::debug!(
                    total,
                    parallel_min_bytes,
                    "Model is smaller than the parallel download threshold"
                ),
                None => tracing::info!(
                    %url,
                    "Model host offered no ranged length; downloading as a single stream"
                ),
            }
        }

        if !complete {
            // A `Range` request on the partial file resumes it; a server that
            // answers 200 ignored the range, so the transfer restarts cleanly.
            let offset = resume_from;
            let mut request = client.get(url);
            if offset > 0 {
                request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
            }
            let mut res = request.send().await.map_err(|e| {
                VoxForgeError::Engine(format!("Failed to connect to model host: {e}"))
            })?;

            let mut status = res.status();
            if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && offset > 0 {
                // The partial file is not a valid prefix (stale or corrupt).
                let _ = tokio::fs::remove_file(&part_path).await;
                res = client.get(url).send().await.map_err(|e| {
                    VoxForgeError::Engine(format!("Failed to restart model download: {e}"))
                })?;
                status = res.status();
            }
            if !status.is_success() {
                return Err(VoxForgeError::Engine(format!(
                    "Model download HTTP error: status {status}"
                )));
            }

            let resuming = if status == reqwest::StatusCode::PARTIAL_CONTENT && offset > 0 {
                // A 206 must prove it starts exactly at our resume offset. A
                // proxy/CDN returning a different range would otherwise be
                // appended as if it were the next bytes of the file.
                match Self::parse_content_range(&res) {
                    Some((start, end, total)) if start == offset && end >= start && total > end => {
                        true
                    }
                    _ => {
                        drop(res);
                        let _ = tokio::fs::remove_file(&part_path).await;
                        res = client.get(url).send().await.map_err(|e| {
                            VoxForgeError::Engine(format!(
                                "Failed to restart model download after invalid Content-Range: {e}"
                            ))
                        })?;
                        status = res.status();
                        if !status.is_success() {
                            return Err(VoxForgeError::Engine(format!(
                                "Model download HTTP error: status {status}"
                            )));
                        }
                        false
                    }
                }
            } else {
                false
            };
            let total = if resuming {
                Self::total_from_content_range(&res)
                    .or_else(|| res.content_length().map(|len| len + offset))
            } else {
                res.content_length()
            };
            if let Some(id) = progress_id {
                if let Some(total) = total {
                    progress::set_total(id, total, if resuming { offset } else { 0 });
                }
            }

            let mut file = tokio::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .append(resuming)
                .truncate(!resuming)
                .open(&part_path)
                .await
                .map_err(|e| {
                    VoxForgeError::AudioProcessing(format!("Failed to create model file: {e}"))
                })?;

            while let Some(chunk) = res.chunk().await.map_err(|e| {
                // Keep the partial file: the next install attempt resumes from
                // the bytes already written instead of restarting from zero.
                VoxForgeError::Engine(format!("Error streaming model weights: {e}"))
            })? {
                if let Some(id) = progress_id {
                    progress::add_bytes(id, chunk.len() as u64);
                }
                if let Err(e) = file.write_all(&chunk).await {
                    let _ = std::fs::remove_file(&part_path);
                    return Err(VoxForgeError::AudioProcessing(format!(
                        "Failed writing model file: {e}"
                    )));
                }
            }

            if let Err(e) = file.flush().await {
                let _ = std::fs::remove_file(&part_path);
                return Err(VoxForgeError::AudioProcessing(format!(
                    "Failed to flush model file: {e}"
                )));
            }
            drop(file);
        }

        let total_bytes = tokio::fs::metadata(&part_path)
            .await
            .map(|meta| meta.len())
            .unwrap_or(0);
        // Weight downloads (tracked with a progress id) must be more than a
        // tiny error body; untracked companion files such as Piper configs may
        // legitimately be small.
        let min_bytes = if progress_id.is_some() { 1024 } else { 64 };
        if total_bytes < min_bytes {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(VoxForgeError::Engine(format!(
                "Downloaded file was unexpectedly small ({total_bytes} bytes)"
            )));
        }

        // Hash from disk once: a resumed or parallel transfer has no single
        // stream to digest on the way in.
        if let Some(id) = progress_id {
            progress::set_phase(id, progress::InstallPhase::Verifying, "Verifying checksum");
        }
        let hash = Self::sha256_of_file(&part_path).await?;

        let pinned = !expected_sha256.is_empty() && !expected_sha256.starts_with("placeholder");
        if pinned {
            if hash != expected_sha256 {
                // Remove corrupted/tampered file
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(VoxForgeError::Engine(format!(
                    "SHA-256 verification failed for downloaded model: expected {expected_sha256}, got {hash}"
                )));
            }
        } else {
            // No pinned digest. Setting `VOXFORGE_REQUIRE_MODEL_CHECKSUMS=1` makes
            // this fail closed (the secure default for shared/multi-tenant hosts);
            // otherwise the download proceeds but is logged so operators can pin
            // the reported digest.
            let strict = std::env::var("VOXFORGE_REQUIRE_MODEL_CHECKSUMS")
                .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
                .unwrap_or(false);
            if strict {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(VoxForgeError::Engine(format!(
                    "Refusing to install unverified model from {url}: no pinned SHA-256 \
                     (download digest was {hash}; pin it to enable this install)"
                )));
            }
            tracing::warn!(
                url = %url,
                sha256 = %hash,
                "Model installed without a pinned SHA-256 checksum; set \
                 VOXFORGE_REQUIRE_MODEL_CHECKSUMS=1 to enforce verification"
            );
        }

        tokio::fs::rename(&part_path, dest).await.map_err(|e| {
            let _ = std::fs::remove_file(&part_path);
            VoxForgeError::AudioProcessing(format!("Failed to finalize downloaded model file: {e}"))
        })?;

        Ok(())
    }

    /// Total size of a remote file, probed with a one-byte ranged `GET`.
    ///
    /// `HEAD` is the cheaper way to ask, but the CDN in front of the curated
    /// catalog does not answer it with `Accept-Ranges` (and can reject it), which
    /// silently disabled the parallel downloader. A one-byte `Range` probe uses
    /// exactly the request the downloader is about to make, and `Content-Range`
    /// carries both the size and the range support.
    async fn probe_total_size(client: &reqwest::Client, url: &str) -> Option<u64> {
        let res = client
            .get(url)
            .header(reqwest::header::RANGE, "bytes=0-0")
            .timeout(std::time::Duration::from_secs(30))
            .send()
            .await
            .ok()?;
        if res.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            return None;
        }
        let (start, end, total) = Self::parse_content_range(&res)?;
        (start == 0 && end == 0 && total > 1).then_some(total)
    }

    /// Parse `Content-Range: bytes <start>-<end>/<total>`.
    fn parse_content_range(res: &reqwest::Response) -> Option<(u64, u64, u64)> {
        let raw = res
            .headers()
            .get(reqwest::header::CONTENT_RANGE)?
            .to_str()
            .ok()?;
        let rest = raw.trim().strip_prefix("bytes ")?;
        let (range_part, total_part) = rest.split_once('/')?;
        let (start_part, end_part) = range_part.split_once('-')?;
        let start = start_part.trim().parse::<u64>().ok()?;
        let end = end_part.trim().parse::<u64>().ok()?;
        let total = total_part.trim().parse::<u64>().ok()?;
        if end < start || total <= end {
            return None;
        }
        Some((start, end, total))
    }

    /// Total size from a `Content-Range: bytes 0-0/1234` response header.
    fn total_from_content_range(res: &reqwest::Response) -> Option<u64> {
        Self::parse_content_range(res).map(|(_, _, total)| total)
    }

    /// Per-range scratch file used by the parallel downloader.
    fn chunk_path(part_path: &std::path::Path, index: u64) -> std::path::PathBuf {
        let mut p = part_path.as_os_str().to_owned();
        p.push(format!(".chunk{index}"));
        std::path::PathBuf::from(p)
    }

    /// Identity metadata for a ranged scratch file: URL, total size, and range
    /// boundaries. Without this a leftover chunk from a different model or a
    /// changed remote file could be stitched into the wrong offsets.
    fn chunk_meta_path(part_path: &std::path::Path, index: u64) -> std::path::PathBuf {
        let mut p = part_path.as_os_str().to_owned();
        p.push(format!(".chunk{index}.meta"));
        std::path::PathBuf::from(p)
    }

    /// Pull `total` bytes as `connections` byte ranges in parallel, resuming any
    /// range a previous attempt already left on disk, then stitch the pieces
    /// into `part_path` in order.
    async fn download_in_parallel(
        client: &reqwest::Client,
        url: &str,
        part_path: &std::path::Path,
        total: u64,
        connections: usize,
        progress_id: Option<&str>,
    ) -> Result<()> {
        use crate::progress;
        use tokio::io::AsyncWriteExt;

        let chunk_size = total.div_ceil(connections as u64);

        // Plan every range before starting any of them so the resume baseline is
        // published first: a resumed download that reports 0% while a third of the
        // file is already on disk looks stalled.
        let mut plan: Vec<(u64, u64, u64, std::path::PathBuf, u64)> = Vec::new();
        let mut already: u64 = 0;
        for index in 0..connections as u64 {
            let start = index * chunk_size;
            if start >= total {
                break;
            }
            let end = (start + chunk_size).min(total) - 1;
            let expected = end - start + 1;
            let chunk_path = Self::chunk_path(part_path, index);
            let meta_path = Self::chunk_meta_path(part_path, index);
            let identity = format!("{url}\n{total}\n{start}\n{end}\n");

            // A chunk file on disk is only a valid prefix when its sidecar
            // identity matches this exact URL/size/range. Otherwise it may be
            // stale bytes from another install sharing the scratch path.
            let meta_matches = tokio::fs::read_to_string(&meta_path)
                .await
                .map(|existing| existing == identity)
                .unwrap_or(false);
            let mut have = if meta_matches {
                tokio::fs::metadata(&chunk_path)
                    .await
                    .map(|meta| meta.len())
                    .unwrap_or(0)
            } else {
                let _ = tokio::fs::remove_file(&chunk_path).await;
                let _ = tokio::fs::remove_file(&meta_path).await;
                0
            };
            if have > expected {
                // Not a prefix of this range (different file or connection
                // plan); it cannot be trusted, so start this range over.
                let _ = tokio::fs::remove_file(&chunk_path).await;
                let _ = tokio::fs::remove_file(&meta_path).await;
                have = 0;
            }
            if !meta_matches || have == 0 {
                tokio::fs::write(&meta_path, &identity).await.map_err(|e| {
                    VoxForgeError::AudioProcessing(format!(
                        "Failed writing download chunk identity: {e}"
                    ))
                })?;
            }
            already += have;
            plan.push((index, start, end, chunk_path, have));
        }

        if let Some(id) = progress_id {
            progress::set_total(id, total, already);
        }
        if already > 0 {
            tracing::info!(
                cached_bytes = already,
                ranges = plan.len(),
                "Resuming parallel model download"
            );
        }

        let mut handles = Vec::new();
        for (index, start, end, chunk_path, have) in plan {
            if have == end - start + 1 {
                continue;
            }

            let client = client.clone();
            let url = url.to_string();
            let chunk_path_for_task = chunk_path.clone();
            let progress_id = progress_id.map(|id| id.to_string());
            handles.push((
                index,
                chunk_path,
                tokio::spawn(async move {
                    const MAX_ATTEMPTS: u32 = 6;
                    let expected = end - start + 1;
                    let mut last_error: Option<VoxForgeError> = None;
                    let mut attempt = 0u32;
                    while attempt < MAX_ATTEMPTS {
                        attempt += 1;
                        let have = tokio::fs::metadata(&chunk_path_for_task)
                            .await
                            .map(|meta| meta.len())
                            .unwrap_or(0)
                            .min(expected);
                        if have >= expected {
                            return Ok::<(), VoxForgeError>(());
                        }
                        let from = start + have;
                        let requested = format!("bytes={from}-{end}");
                        let res = match client
                            .get(&url)
                            .header(reqwest::header::RANGE, requested.clone())
                            .send()
                            .await
                        {
                            Ok(res) => res,
                            Err(e) => {
                                last_error = Some(VoxForgeError::Engine(format!(
                                    "Failed to open ranged download {requested}: {e}"
                                )));
                                if attempt < MAX_ATTEMPTS {
                                    tokio::time::sleep(std::time::Duration::from_secs(
                                        1u64 << attempt.min(3),
                                    ))
                                    .await;
                                }
                                continue;
                            }
                        };
                        if res.status() != reqwest::StatusCode::PARTIAL_CONTENT {
                            return Err(VoxForgeError::Engine(format!(
                                "Model host ignored the byte range {requested} (status {})",
                                res.status()
                            )));
                        }
                        match ModelCatalogStore::parse_content_range(&res) {
                            Some((cr_start, cr_end, cr_total))
                                if cr_start == from && cr_end == end && cr_total == total => {}
                            other => {
                                return Err(VoxForgeError::Engine(format!(
                                    "Model host returned an unexpected Content-Range for {requested}: {other:?}"
                                )));
                            }
                        }
                        let mut file = tokio::fs::OpenOptions::new()
                            .create(true)
                            .append(true)
                            .open(&chunk_path_for_task)
                            .await
                            .map_err(|e| {
                                VoxForgeError::AudioProcessing(format!(
                                    "Failed to open download chunk: {e}"
                                ))
                            })?;
                        let mut res = res;
                        let mut stream_error: Option<String> = None;
                        loop {
                            match res.chunk().await {
                                Ok(Some(bytes)) => {
                                    file.write_all(&bytes).await.map_err(|e| {
                                        VoxForgeError::AudioProcessing(format!(
                                            "Failed writing download chunk: {e}"
                                        ))
                                    })?;
                                    if let Some(id) = progress_id.as_deref() {
                                        progress::add_bytes(id, bytes.len() as u64);
                                    }
                                }
                                Ok(None) => break,
                                Err(e) => {
                                    // A long ranged transfer can be reset by the
                                    // CDN mid-stream. Keep the bytes already on
                                    // disk and resume this range on the next try.
                                    stream_error = Some(e.to_string());
                                    break;
                                }
                            }
                        }
                        file.flush().await.map_err(|e| {
                            VoxForgeError::AudioProcessing(format!(
                                "Failed to flush download chunk: {e}"
                            ))
                        })?;
                        drop(file);

                        let now = tokio::fs::metadata(&chunk_path_for_task)
                            .await
                            .map(|meta| meta.len())
                            .unwrap_or(0);
                        if now >= expected {
                            return Ok(());
                        }
                        let detail = stream_error.unwrap_or_else(|| {
                            format!(
                                "range {start}-{end} ended early at {} of {expected} bytes",
                                now.saturating_sub(start)
                            )
                        });
                        last_error = Some(VoxForgeError::Engine(format!(
                            "Error streaming download chunk: {detail}"
                        )));
                        if attempt < MAX_ATTEMPTS {
                            tokio::time::sleep(std::time::Duration::from_secs(
                                1u64 << attempt.min(3),
                            ))
                            .await;
                        }
                    }
                    Err(last_error.unwrap_or_else(|| {
                        VoxForgeError::Engine(format!(
                            "Download range {start}-{end} failed after {MAX_ATTEMPTS} attempts"
                        ))
                    }))
                }),
            ));
        }

        let mut failure: Option<VoxForgeError> = None;
        for (_, _, handle) in handles {
            match handle.await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    // Chunk files are valid prefixes; a retry resumes from their
                    // lengths, so they are deliberately left on disk.
                    failure.get_or_insert(e);
                }
                Err(e) => {
                    failure.get_or_insert(VoxForgeError::Engine(format!(
                        "Download worker panicked: {e}"
                    )));
                }
            }
        }

        if let Some(e) = failure {
            return Err(e);
        }

        // Every range is fully on disk; from here on the install is stitching
        // pieces together, not downloading, so report an honest phase instead of
        // a 100% "downloading" record that looks stalled.
        if let Some(id) = progress_id {
            progress::set_phase(
                id,
                progress::InstallPhase::Assembling,
                "Assembling downloaded ranges",
            );
            progress::set_total(id, total, total);
        }

        let mut file = tokio::fs::File::create(part_path).await.map_err(|e| {
            VoxForgeError::AudioProcessing(format!("Failed to assemble model file: {e}"))
        })?;
        for index in 0..connections as u64 {
            let start = index * chunk_size;
            if start >= total {
                break;
            }
            let end = (start + chunk_size).min(total) - 1;
            let expected = end - start + 1;
            let chunk_path = Self::chunk_path(part_path, index);
            let have = tokio::fs::metadata(&chunk_path)
                .await
                .map(|meta| meta.len())
                .unwrap_or(0);
            if have != expected {
                return Err(VoxForgeError::Engine(format!(
                    "Download range {start}-{end} is incomplete ({have} of {expected} bytes); \
                     keeping it for the next attempt"
                )));
            }
            let mut chunk = tokio::fs::File::open(&chunk_path).await.map_err(|e| {
                VoxForgeError::AudioProcessing(format!("Failed to read download chunk: {e}"))
            })?;
            tokio::io::copy(&mut chunk, &mut file).await.map_err(|e| {
                VoxForgeError::AudioProcessing(format!("Failed to assemble download chunks: {e}"))
            })?;
            let _ = tokio::fs::remove_file(&chunk_path).await;
            let _ = tokio::fs::remove_file(Self::chunk_meta_path(part_path, index)).await;
        }
        file.flush().await.map_err(|e| {
            VoxForgeError::AudioProcessing(format!("Failed to flush assembled model file: {e}"))
        })?;
        Ok(())
    }

    /// SHA-256 of a file on disk, streamed in bounded chunks.
    async fn sha256_of_file(path: &std::path::Path) -> Result<String> {
        use sha2::{Digest, Sha256};
        use tokio::io::AsyncReadExt;

        let mut file = tokio::fs::File::open(path).await.map_err(|e| {
            VoxForgeError::AudioProcessing(format!("Failed to open downloaded file: {e}"))
        })?;
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; 1024 * 1024];
        loop {
            let read = file.read(&mut buffer).await.map_err(|e| {
                VoxForgeError::AudioProcessing(format!("Failed to read downloaded file: {e}"))
            })?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
        }
        Ok(hex::encode(hasher.finalize()))
    }

    /// Hosts the curated catalog is permitted to fetch weights from.
    ///
    /// Rejects a tampered catalog entry or redirect pointing at an arbitrary
    /// origin (SSRF / supply-chain). All curated URLs are HuggingFace or GitHub.
    fn is_allowed_model_host(url: &str) -> bool {
        match reqwest::Url::parse(url) {
            Ok(u) if u.scheme() == "https" => matches!(
                u.host_str().unwrap_or("").to_ascii_lowercase().as_str(),
                "huggingface.co"
                    | "cdn-lfs.huggingface.co"
                    | "cdn-lfs-us-1.huggingface.co"
                    | "cdn-lfs-eu-1.huggingface.co"
                    | "github.com"
                    | "raw.githubusercontent.com"
                    | "objects.githubusercontent.com"
            ),
            _ => false,
        }
    }

    /// Ids of every model whose weights are installed right now.
    ///
    /// Sorted so the onboarding snapshot is stable between calls.
    pub async fn list_installed_ids(&self) -> Vec<String> {
        let map = self.items.read().await;
        let mut ids: Vec<String> = map
            .values()
            .filter(|item| item.status == ModelStatus::Installed)
            .map(|item| item.id.clone())
            .collect();
        ids.sort();
        ids
    }

    /// Uninstall/remove local model weights.
    pub async fn uninstall(&self, id: &str) -> Result<CatalogItem> {
        let canonical = Self::canonical_model_id(id);
        let mut map = self.items.write().await;
        let item = map
            .get_mut(canonical)
            .ok_or_else(|| VoxForgeError::Engine(format!("Model '{id}' not found in catalog")))?;

        if item.status != ModelStatus::Installed {
            return Err(VoxForgeError::Engine(format!(
                "Model '{}' is not currently installed",
                id
            )));
        }

        if let Some(source) = item.installed_source.as_deref() {
            if source != installed::SOURCE_CATALOG {
                return Err(VoxForgeError::Engine(format!(
                    "Model '{}' is externally managed ({source}) and cannot be removed from the catalog; remove it from its original cache instead",
                    id
                )));
            }
        }

        if let Some(ref path_str) = item.local_path {
            let path = std::path::Path::new(path_str);
            if path.exists() {
                if path.is_dir() {
                    tokio::fs::remove_dir_all(path).await.map_err(|e| {
                        VoxForgeError::AudioProcessing(format!(
                            "Failed to remove model directory at '{}': {e}",
                            path.display()
                        ))
                    })?;
                } else {
                    tokio::fs::remove_file(path).await.map_err(|e| {
                        VoxForgeError::AudioProcessing(format!(
                            "Failed to remove model weights at '{}': {e}",
                            path.display()
                        ))
                    })?;
                }
            }
            let json_sidecar = std::path::PathBuf::from(format!("{path_str}.json"));
            if json_sidecar.exists() {
                tokio::fs::remove_file(&json_sidecar).await.map_err(|e| {
                    VoxForgeError::AudioProcessing(format!(
                        "Failed to remove model config at '{}': {e}",
                        json_sidecar.display()
                    ))
                })?;
            }
        }

        item.status = ModelStatus::Available;
        item.installed_at = None;
        item.local_path = None;
        item.installed_source = None;
        crate::progress::forget(canonical);

        Ok(item.clone())
    }
}

fn skip_download_env() -> bool {
    std::env::var("VOXFORGE_SKIP_DOWNLOAD")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false)
}

fn apply_detected_install(item: &mut CatalogItem, found: DetectedInstall) {
    item.status = ModelStatus::Installed;
    item.local_path = Some(found.path.to_string_lossy().to_string());
    item.installed_source = Some(found.source.to_string());
    if item.installed_at.is_none() {
        item.installed_at = Some(found.installed_at.unwrap_or_else(Utc::now));
    }
}

fn reconcile_installed_item(
    item: &mut CatalogItem,
    roots: &InstallRoots,
    allow_simulated_fallback: bool,
) {
    if item.status == ModelStatus::Downloading {
        return;
    }
    if let Some(found) = installed::detect_install(item, roots) {
        apply_detected_install(item, found);
        return;
    }
    if item.status != ModelStatus::Installed {
        return;
    }
    let source = item.installed_source.as_deref();
    let external_gone = source.is_some() && source != Some(installed::SOURCE_CATALOG);
    let managed_missing = source == Some(installed::SOURCE_CATALOG)
        && !allow_simulated_fallback
        && item
            .local_path
            .as_deref()
            .is_some_and(|path| !std::path::Path::new(path).exists());
    if external_gone || managed_missing {
        item.status = ModelStatus::Available;
        item.installed_at = None;
        item.local_path = None;
        item.installed_source = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use voxforge_hardware::{GpuAccelerator, HardwareTier, SimdSupport};

    fn make_test_hardware(memory_mb: u64, has_gpu: bool) -> HardwareProfile {
        HardwareProfile {
            os: "windows".to_string(),
            arch: "x86_64".to_string(),
            cpu_brand: "Test CPU".to_string(),
            cpu_physical_cores: 8,
            cpu_logical_threads: 16,
            total_memory_mb: memory_mb,
            available_memory_mb: memory_mb,
            simd: SimdSupport {
                avx: true,
                avx2: true,
                avx512: false,
                neon: false,
            },
            gpus: if has_gpu {
                vec![GpuAccelerator {
                    name: "Test GPU".to_string(),
                    vram_mb: 8192,
                    has_cuda: true,
                    has_mps: false,
                    has_directml: true,
                }]
            } else {
                Vec::new()
            },
            assigned_tier: HardwareTier::Tier3Pro,
            recommended_engines: vec!["mock-tts".to_string()],
        }
    }

    #[tokio::test]
    async fn test_catalog_listing_and_filtering() {
        let store = ModelCatalogStore::with_curated_models();

        let all = store.list(None, false).await;
        assert!(all.len() >= 6);

        let tts_only = store.list(Some(ModelType::Tts), false).await;
        assert!(tts_only.iter().all(|m| m.model_type == ModelType::Tts));

        let installed = store.list(None, true).await;
        assert!(installed.iter().all(|m| m.status == ModelStatus::Installed));
    }

    #[tokio::test]
    async fn test_catalog_install_and_uninstall() {
        let store = ModelCatalogStore::with_curated_models();
        let hw = make_test_hardware(16384, false);

        // Install kokoro-v0_19
        let installed = store.install("kokoro-v0_19", &hw).await.unwrap();
        assert_eq!(installed.status, ModelStatus::Installed);
        assert!(installed.local_path.is_some());

        // Re-read
        let item = store.get("kokoro-v0_19").await.unwrap();
        assert_eq!(item.status, ModelStatus::Installed);

        // Uninstall
        let uninstalled = store.uninstall("kokoro-v0_19").await.unwrap();
        assert_eq!(uninstalled.status, ModelStatus::Available);
        assert!(uninstalled.local_path.is_none());
    }

    #[tokio::test]
    async fn test_curated_catalog_checksums_and_licences_are_pinned() {
        let store = ModelCatalogStore::with_curated_models();
        let items = store.list(None, false).await;
        assert!(!items.is_empty());

        for item in &items {
            assert_eq!(
                item.sha256.len(),
                64,
                "model '{}' must pin a full SHA-256 digest (got '{}')",
                item.id,
                item.sha256
            );
            assert!(
                item.sha256
                    .chars()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
                "model '{}' SHA-256 must be lowercase hex: {}",
                item.id,
                item.sha256
            );
            assert!(
                item.sha256 != "0".repeat(64),
                "model '{}' still has a placeholder checksum",
                item.id
            );
            assert!(
                item.license_url.starts_with("https://"),
                "model '{}' needs an https licence/model-card URL",
                item.id
            );
            assert!(
                ModelCatalogStore::is_allowed_model_host(&item.download_url),
                "model '{}' download URL is outside the curated allow-list: {}",
                item.id,
                item.download_url
            );
        }
    }

    #[tokio::test]
    async fn test_curated_catalog_license_risk_classification() {
        let store = ModelCatalogStore::with_curated_models();

        for id in [
            "omnivoice-base",
            "supertonic-3",
            "kitten-tts-2",
            "f5-tts-v1",
        ] {
            let item = store.get(id).await.unwrap();
            assert_eq!(item.license_risk, LicenseRisk::Restricted, "{id}");
            assert!(item.requires_license_acknowledgment(), "{id}");
        }

        let indextts = store.get("indextts-2_5").await.unwrap();
        assert_eq!(indextts.license_risk, LicenseRisk::Unknown);
        assert!(indextts.requires_license_acknowledgment());

        let indicf5 = store.get("indicf5-indic").await.unwrap();
        assert_eq!(indicf5.license_risk, LicenseRisk::Unknown);
        assert!(indicf5.requires_license_acknowledgment());

        for id in [
            "piper-en-lessac-medium",
            "kokoro-v0_19",
            "whisper-base",
            "whisper-small",
            "silero-vad",
            "pocket-tts",
            "sherpa-onnx-asr",
            "chatterbox-turbo",
            "chatterbox-multilingual",
            "canto-tts-nano",
        ] {
            let item = store.get(id).await.unwrap();
            assert_eq!(item.license_risk, LicenseRisk::Permissive, "{id}");
            assert!(!item.requires_license_acknowledgment(), "{id}");
        }

        // Older metadata without the field must default to unknown and be gated.
        let mut value = serde_json::to_value(store.get("kokoro-v0_19").await.unwrap()).unwrap();
        value.as_object_mut().unwrap().remove("license_risk");
        let parsed: CatalogItem = serde_json::from_value(value).unwrap();
        assert_eq!(parsed.license_risk, LicenseRisk::Unknown);
        assert!(parsed.requires_license_acknowledgment());
    }

    #[tokio::test]
    async fn test_hardware_constraint_rejection() {
        let store = ModelCatalogStore::with_curated_models();
        let hw = make_test_hardware(256, false); // Only 256MB RAM

        // Try installing chatterbox-turbo which needs 4096MB
        let res = store.install("chatterbox-turbo", &hw).await;
        assert!(res.is_err());
    }

    #[tokio::test]
    async fn test_strict_install_fails_on_download_error() {
        let store = ModelCatalogStore::with_curated_models().with_simulated_downloads(false);
        {
            let mut map = store.items.write().await;
            if let Some(item) = map.get_mut("kokoro-v0_19") {
                item.download_url = "http://127.0.0.1:1/nonexistent.onnx".to_string();
            }
        }
        let hw = make_test_hardware(16384, false);
        let res = store.install("kokoro-v0_19", &hw).await;
        assert!(res.is_err());
        let after = store.get("kokoro-v0_19").await.unwrap();
        assert_eq!(after.status, ModelStatus::Available);
    }

    #[tokio::test]
    async fn test_catalog_metadata_docs_and_system_fit() {
        let store = ModelCatalogStore::with_curated_models();
        let cpu_only = make_test_hardware(8192, false);
        let items = store.list_for_hardware(None, false, &cpu_only).await;
        assert!(!items.is_empty());

        for item in &items {
            assert!(
                item.docs_url.starts_with("https://"),
                "missing docs_url for {}",
                item.id
            );
            assert!(!item.license.is_empty(), "missing license for {}", item.id);
            assert!(!item.pros.is_empty(), "missing pros for {}", item.id);
            assert!(!item.cons.is_empty(), "missing cons for {}", item.id);
            assert!(
                !item.best_for.is_empty(),
                "missing best_for for {}",
                item.id
            );
            assert!(
                !item.runtime_requirement.is_empty(),
                "missing runtime_requirement for {}",
                item.id
            );
            assert!(
                item.system_fit.is_some(),
                "missing system_fit for {}",
                item.id
            );
        }

        let piper = store
            .get_for_hardware("piper-en-lessac-medium", &cpu_only)
            .await
            .unwrap();
        assert_eq!(
            piper.system_fit.unwrap().tier,
            crate::models::SystemFitTier::Optimal
        );

        let indextts = store
            .get_for_hardware("indextts-2_5", &cpu_only)
            .await
            .unwrap();
        assert_eq!(
            indextts.system_fit.unwrap().tier,
            crate::models::SystemFitTier::CpuSlow
        );

        let workstation_gpu = make_test_hardware(32768, true);
        let chatterbox = store
            .get_for_hardware("chatterbox-turbo", &workstation_gpu)
            .await
            .unwrap();
        assert_eq!(
            chatterbox.system_fit.unwrap().tier,
            crate::models::SystemFitTier::Optimal
        );

        let indicf5 = store
            .get_for_hardware("indicf5-indic", &cpu_only)
            .await
            .unwrap();
        assert_eq!(indicf5.quality_tier, QualityTier::StudioFlagship);
        assert!(indicf5.supported_languages.contains(&"ml".to_string()));
        assert_eq!(
            store.get("es_ES-carlfm-x_low").await.unwrap().quality_tier,
            QualityTier::CompactEdge
        );
    }

    /// Minimal local HTTP server that honours `Range` requests and drops the
    /// very first ranged response mid-body, simulating a CDN reset. Returns the
    /// base URL plus a log of every `Range` header received.
    async fn spawn_flaky_range_server(
        body: Vec<u8>,
        expected_requests: usize,
    ) -> (String, std::sync::Arc<tokio::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ranges = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let ranges_for_task = ranges.clone();
        tokio::spawn(async move {
            let mut served = 0usize;
            while served < expected_requests {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 4096];
                let mut req = Vec::new();
                loop {
                    match socket.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            req.extend_from_slice(&buf[..n]);
                            if req.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                let text = String::from_utf8_lossy(&req);
                let range = text
                    .lines()
                    .find_map(|line| {
                        let lower = line.to_ascii_lowercase();
                        lower.strip_prefix("range:").map(|v| v.trim().to_string())
                    })
                    .unwrap_or_default();
                ranges_for_task.lock().await.push(range.clone());
                served += 1;

                let spec = range.strip_prefix("bytes=").unwrap_or("");
                let (start, end) = spec
                    .split_once('-')
                    .and_then(|(a, b)| Some((a.parse::<usize>().ok()?, b.parse::<usize>().ok()?)))
                    .unwrap_or((0, body.len().saturating_sub(1)));
                let end = end.min(body.len().saturating_sub(1));
                let slice = &body[start..=end];
                let full_len = slice.len();
                let header = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: application/octet-stream\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Length: {full_len}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                if served == 1 {
                    // Deliver a partial prefix then reset the connection.
                    let _ = socket.write_all(&slice[..slice.len().min(3)]).await;
                    let _ = socket.flush().await;
                    drop(socket);
                } else {
                    let _ = socket.write_all(slice).await;
                    let _ = socket.shutdown().await;
                }
            }
        });
        (format!("http://{addr}"), ranges)
    }

    #[tokio::test]
    async fn test_parallel_download_resumes_chunk_after_midstream_reset() {
        let payload: Vec<u8> = (0u8..24).collect();
        let (url, ranges) = spawn_flaky_range_server(payload.clone(), 4).await;
        let dir = std::env::temp_dir().join(format!(
            "vf-catalog-resume-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let part_path = dir.join("model.onnx.part");
        let client = reqwest::Client::new();

        ModelCatalogStore::download_in_parallel(&client, &url, &part_path, 24, 3, None)
            .await
            .expect("download must transparently retry and resume the reset chunk");

        let assembled = tokio::fs::read(&part_path).await.unwrap();
        assert_eq!(assembled, payload);
        for index in 0..3 {
            let chunk = ModelCatalogStore::chunk_path(&part_path, index);
            assert!(
                !chunk.exists(),
                "assembled chunk {index} must be cleaned up"
            );
        }
        let seen = ranges.lock().await.clone();
        assert_eq!(seen.len(), 4, "three chunks plus one resumed retry");
        let dropped = seen[0]
            .strip_prefix("bytes=")
            .and_then(|s| s.split_once('-'))
            .and_then(|(a, b)| Some((a.parse::<usize>().ok()?, b.parse::<usize>().ok()?)))
            .expect("first request carries a byte range");
        let expected_resume = format!("bytes={}-{}", dropped.0 + 3, dropped.1);
        assert!(
            seen.iter().any(|r| r == &expected_resume),
            "retry must resume from the bytes already on disk ({expected_resume}), saw {seen:?}"
        );
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn test_piper_lessac_alias_resolution() {
        let store = ModelCatalogStore::with_curated_models();
        let via_engine_id = store.get("en_US-lessac-medium").await.unwrap();
        let via_catalog_id = store.get("piper-en-lessac-medium").await.unwrap();
        assert_eq!(via_engine_id.id, "piper-en-lessac-medium");
        assert_eq!(via_engine_id.id, via_catalog_id.id);
    }

    #[tokio::test]
    async fn test_system_installed_model_reconciles_and_blocks_external_uninstall() {
        let tmp = std::env::temp_dir().join(format!(
            "vf-catalog-system-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let managed = tmp.join("managed");
        let system = tmp.join("appdata-models");
        std::fs::create_dir_all(&managed).unwrap();
        std::fs::create_dir_all(&system).unwrap();
        let voice = system.join("en_US-lessac-medium.onnx");
        std::fs::write(&voice, b"onnx-weights").unwrap();

        let roots = InstallRoots {
            managed_models_dir: managed.clone(),
            scan_model_dirs: vec![managed, system],
            hf_hub_dirs: Vec::new(),
            whisper_cache_dirs: Vec::new(),
            silero_vad_paths: Vec::new(),
        };
        let store = ModelCatalogStore::with_curated_models().with_install_roots(roots);

        let item = store.get("piper-en-lessac-medium").await.unwrap();
        assert_eq!(item.status, ModelStatus::Installed);
        assert_eq!(
            item.installed_source.as_deref(),
            Some(installed::SOURCE_SYSTEM_MODELS)
        );
        assert_eq!(
            item.local_path.as_deref(),
            Some(voice.to_string_lossy().as_ref())
        );

        let err = store.uninstall("piper-en-lessac-medium").await.unwrap_err();
        assert!(
            err.to_string().contains("externally managed"),
            "external install must not be deletable from the catalog: {err}"
        );
        assert!(voice.exists(), "external model file must remain untouched");

        let hw = make_test_hardware(16384, false);
        let plan = store.max_setup_plan(&hw).await;
        let baseline = plan
            .items
            .iter()
            .find(|entry| entry.model.id == "piper-en-lessac-medium")
            .expect("piper baseline must be part of a Tier 3 plan");
        assert_eq!(baseline.model.status, ModelStatus::Installed);
        assert!(plan.installed_count >= 1);
        assert!(!missing_model_ids_for_test(&plan).contains(&"piper-en-lessac-medium".to_string()));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn test_isolated_runtime_model_excluded_from_max_setup() {
        let store = ModelCatalogStore::with_curated_models();
        let mut hw = make_test_hardware(32768, true);
        hw.assigned_tier = HardwareTier::Tier4Enterprise;
        let plan = store.max_setup_plan(&hw).await;
        let ids: Vec<&str> = plan
            .items
            .iter()
            .map(|entry| entry.model.id.as_str())
            .collect();
        assert!(
            !ids.contains(&"voxcpm2"),
            "isolated-runtime models must stay explicit installs, got plan: {ids:?}"
        );
        assert!(!ids.contains(&"qwen3-tts-0_6b-base"));
        assert!(!ids.contains(&"qwen3-tts-1_7b-base"));
        let voxcpm = store.get("voxcpm2").await.unwrap();
        assert_eq!(voxcpm.runtime_requirement, "isolated_python_sidecar");
        for qid in ["qwen3-tts-0_6b-base", "qwen3-tts-1_7b-base"] {
            let item = store.get(qid).await.unwrap();
            assert_eq!(item.runtime_requirement, "isolated_python_sidecar");
            assert_eq!(item.license_risk, LicenseRisk::Permissive);
            assert_eq!(item.license, "Apache-2.0");
            assert_eq!(item.sha256.len(), 64);
        }
    }

    fn missing_model_ids_for_test(plan: &crate::max_setup::MaxSetupPlan) -> Vec<String> {
        crate::max_setup::missing_model_ids(plan)
    }
}
