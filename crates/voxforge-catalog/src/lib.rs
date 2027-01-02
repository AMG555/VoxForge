//! VoxForge Model Catalog and Weights Lifecycle Manager.
//!
//! Provides curated registries of open-source TTS, ASR, and VAD model weights,
//! hardware compatibility matching, SHA-256 integrity validation, and installation
//! tracking.

pub mod installed;
pub mod max_setup;
pub mod mirror_race;
pub mod models;
pub mod progress;
pub mod store;

pub use installed::{
    detect_install, find_pocket_multilingual_assets, pocket_multilingual_install_dir,
    DetectedInstall, InstallRoots, PocketMultilingualAssets, SOURCE_CATALOG, SOURCE_HF_CACHE,
    SOURCE_RUNTIME_CACHE, SOURCE_SYSTEM_MODELS,
};
pub use max_setup::{
    build_max_setup_plan, hardware_tier_label, installed_model_ids, max_models_for_tier,
    missing_model_ids, MaxSetupEntry, MaxSetupPlan,
};
pub use mirror_race::{MirrorCandidate, MirrorProbeResult, MirrorRaceManager, MirrorRaceResult};
pub use models::{
    assess_system_fit, CatalogItem, LicenseRisk, ModelFormat, ModelStatus, ModelType, QualityTier,
    SystemFitAssessment, SystemFitTier,
};
pub use progress::{InstallPhase, InstallProgress};
pub use store::ModelCatalogStore;
