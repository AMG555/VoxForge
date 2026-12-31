use std::path::PathBuf;
use std::sync::Arc;
use voxforge_asr::AsrRegistry;
use voxforge_benchmark::store::BenchmarkStore;
use voxforge_catalog::ModelCatalogStore;
use voxforge_core::store::DataStore;
use voxforge_engine::{EngineRegistry, VoiceIdentityResolver, VoiceProfileStore};
use voxforge_hardware::HardwareProfile;
use voxforge_mcp::McpServer;
use voxforge_pipeline::PipelineExecutor;
use voxforge_pronunciation::{ProcessorConfig, PronunciationProcessor};
use voxforge_router::VoiceRouter;
use voxforge_worker::{WorkerClient, WorkerPool};

use crate::metrics::MetricsCollector;
use crate::middleware::RateLimiter;
use crate::routes::voice_ci::ProfileStore;

#[derive(Clone)]
pub struct AppState {
    pub engine_registry: Arc<EngineRegistry>,
    pub voice_router: Arc<VoiceRouter>,
    pub voice_identities: Arc<VoiceIdentityResolver>,
    pub voice_profiles: Arc<VoiceProfileStore>,
    pub asr_registry: Arc<AsrRegistry>,
    pub model_catalog: Arc<ModelCatalogStore>,
    pub pronunciation: Arc<PronunciationProcessor>,
    pub benchmark_store: Arc<BenchmarkStore>,
    pub voice_ci_store: ProfileStore,
    pub worker_pool: Arc<WorkerPool>,
    pub worker_client: Arc<WorkerClient>,
    pub data_store: Arc<dyn DataStore>,
    pub hardware_profile: HardwareProfile,
    pub pipeline_executor: Arc<PipelineExecutor>,
    pub api_key: Option<String>,
    pub metrics: Arc<MetricsCollector>,
    pub rate_limiter: RateLimiter,
    /// When true, rate limiting trusts `X-Forwarded-For`/`X-Real-IP` (set
    /// `VOXFORGE_TRUST_PROXY=1` only when a trusted proxy rewrites them).
    pub trust_proxy: bool,
    /// When true, transcription may auto-discover a local neural sidecar on
    /// well-known ports. Disabled in API unit tests so a developer's live
    /// sidecar cannot leak into test runs; explicit env URLs still apply.
    pub sidecar_autodetect: bool,
    /// Pre-built MCP server — shared across all requests to avoid per-request engine re-registration.
    pub mcp_server: Arc<McpServer>,
    /// Temporary background-audio asset store used by `/v1/pipeline/assets`.
    pub pipeline_asset_dir: Arc<PathBuf>,
}

impl AppState {
    pub fn new(
        engine_registry: Arc<EngineRegistry>,
        data_store: Arc<dyn DataStore>,
        hardware_profile: HardwareProfile,
        api_key: Option<String>,
    ) -> Self {
        let asr_registry = Arc::new(AsrRegistry::with_defaults());
        let pipeline_executor = Arc::new(
            PipelineExecutor::new(engine_registry.clone()).with_asr_registry(asr_registry.clone()),
        );
        let metrics = Arc::new(MetricsCollector::new());
        let voice_router = Arc::new(VoiceRouter::new((*engine_registry).clone()));
        let voice_identities = Arc::new(VoiceIdentityResolver::with_defaults());
        let voice_profiles = Arc::new(VoiceProfileStore::with_defaults());
        let model_catalog = Arc::new(ModelCatalogStore::with_curated_models());
        let pronunciation = Arc::new(PronunciationProcessor::new(ProcessorConfig::default()));
        let benchmark_store = Arc::new(BenchmarkStore::new());
        let voice_ci_store = ProfileStore::new();
        let worker_pool = Arc::new(WorkerPool::new());
        let worker_client = Arc::new(WorkerClient::new());
        let rate_limiter = RateLimiter::from_env();
        let trust_proxy = std::env::var("VOXFORGE_TRUST_PROXY")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
        let sidecar_autodetect = !cfg!(test);
        let pipeline_asset_dir =
            Arc::new(crate::routes::setup::active_data_dir().join("pipeline-assets"));

        // Build the MCP server once and share it across all HTTP requests via Arc.
        // Previously, mcp_http.rs constructed a new McpServer on EVERY request, which
        // re-registered all engines, re-probed hardware, and re-initialized all stores
        // (6 Arc allocations + multiple Mutex write-locks) for each MCP call.
        let mcp_server = Arc::new(McpServer {
            engine_registry: engine_registry.clone(),
            voice_profiles: voice_profiles.clone(),
            asr_registry: asr_registry.clone(),
            model_catalog: model_catalog.clone(),
            pipeline_executor: pipeline_executor.clone(),
            pronunciation: pronunciation.clone(),
            hardware: hardware_profile.clone(),
            worker_pool: worker_pool.clone(),
            voice_identities: voice_identities.clone(),
            voice_ci_store: voice_ci_store.clone(),
        });

        Self {
            engine_registry,
            voice_router,
            voice_identities,
            voice_profiles,
            asr_registry,
            model_catalog,
            pronunciation,
            benchmark_store,
            voice_ci_store,
            worker_pool,
            worker_client,
            data_store,
            hardware_profile,
            pipeline_executor,
            api_key,
            metrics,
            rate_limiter,
            trust_proxy,
            sidecar_autodetect,
            mcp_server,
            pipeline_asset_dir,
        }
    }

    /// Override whether transcription may auto-discover a local neural sidecar.
    pub fn with_sidecar_autodetect(mut self, enabled: bool) -> Self {
        self.sidecar_autodetect = enabled;
        self
    }

    /// Override the rate limiter threshold (e.g. for deterministic testing).
    pub fn with_rate_limiter(mut self, rate_limiter: RateLimiter) -> Self {
        self.rate_limiter = rate_limiter;
        self
    }

    /// Override the model catalog store (e.g. simulated offline mode in tests).
    pub fn with_model_catalog(mut self, catalog: Arc<ModelCatalogStore>) -> Self {
        self.model_catalog = catalog;
        self
    }

    /// Override the temporary pipeline asset directory (e.g. isolated tests).
    pub fn with_pipeline_asset_dir(mut self, dir: PathBuf) -> Self {
        self.pipeline_asset_dir = Arc::new(dir);
        self
    }
}
