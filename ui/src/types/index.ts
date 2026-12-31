export type NodeType =
  | 'text_input'
  | 'character_voice'
  | 'speaker_parser'
  | 'voice_assigner'
  | 'synthesizer'
  | 'audio_filter'
  | 'audio_merge'
  | 'output_sink'
  | 'asr_transcriber'
  | 'diarization'
  | 'document_chunker'
  | 'audio_time_stretch'
  | 'audio_mux'
  | 'watermark'
  | 'voice_conversion';

export type NodeExecutionStatus = 'idle' | 'waiting' | 'running' | 'success' | 'error' | 'bypassed';

export interface StageOutputSummary {
  text_chars: number;
  segments: number;
  speakers: string[];
  audio_segments: number;
  audio_ms: number;
  background_ms: number;
  master_ms: number;
  sample_rate: number;
}

export interface PipelineStageTiming {
  node_id: string;
  latency_ms: number;
  output?: StageOutputSummary;
}

export interface NodeExecutionState {
  status: NodeExecutionStatus;
  latencyMs?: number;
  message?: string;
  output?: StageOutputSummary;
}

export interface PipelineNode {
  id: string;
  name: string;
  node_type: NodeType;
  params: Record<string, any>;
  position?: { x: number; y: number };
  disabled?: boolean;
}


export interface PipelineEdge {
  id: string;
  from_node: string;
  to_node: string;
  from_port?: string;
  to_port?: string;
}

export interface PipelineDefinition {
  id: string;
  name: string;
  description?: string;
  /** Optional Canvas library metadata, round-tripped by the server library. */
  category?: string;
  tags?: string[];
  sticky_notes?: unknown[];
  nodes: PipelineNode[];
  edges: PipelineEdge[];
  created_at: string;
  updated_at: string;
}

export interface Voice {
  id: string;
  name: string;
  engine_id: string;
  language: string;
  gender: 'male' | 'female' | 'neutral';
  sample_rate_hz: number;
  tags: string[];
  description?: string;
  // Voice cloning quality and versioning fields
  similarity_score?: number;
  version?: number;
  sample_count?: number;
  refined_at?: string;
}

export interface SimdSupport {
  avx: boolean;
  avx2: boolean;
  avx512: boolean;
  neon: boolean;
}

export interface GpuAccelerator {
  name: string;
  vram_mb: number;
  has_cuda: boolean;
  has_mps: boolean;
  has_directml: boolean;
}

export interface HardwareProfile {
  os: string;
  arch: string;
  cpu_brand: string;
  cpu_physical_cores: number;
  cpu_logical_threads: number;
  total_memory_mb: number;
  available_memory_mb: number;
  simd: SimdSupport;
  gpus: GpuAccelerator[];
  assigned_tier: string;
  recommended_engines: string[];
}

export interface HardwareInfo {
  status: string;
  hardware_tier: string;
  registered_engines: string[];
  arch: string;
  os: string;
  hardware_profile?: HardwareProfile;
}

export interface AudioQualityMetrics {
  duration_seconds: number;
  sample_rate: number;
  channels: number;
  total_samples: number;
  peak_amplitude: number;
  peak_dbfs: number;
  rms_amplitude: number;
  rms_dbfs: number;
  clipping_samples_count: number;
  is_silent: boolean;
}

export interface VariantResult {
  engine_id: string;
  voice_id: string;
  latency_ms: number;
  audio_duration_seconds: number;
  realtime_factor: number;
  metrics: AudioQualityMetrics;
}

export interface AbTestComparison {
  scenario_name: string;
  variant_a: VariantResult;
  variant_b: VariantResult;
  latency_delta_ms: number;
  speedup_ratio: number;
  rms_delta_db: number;
  faster_variant: string;
  recommended_variant: string;
  summary: string;
  /** Present when the API is called with include_audio=true. */
  audio_a_base64?: string;
  audio_b_base64?: string;
}

export interface AbTestScenario {
  name: string;
  text: string;
  variant_a: {
    voice_id: string;
    speed?: number;
    pitch?: number;
  };
  variant_b: {
    voice_id: string;
    speed?: number;
    pitch?: number;
  };
}

export interface SystemFitAssessment {
  tier: 'optimal' | 'good' | 'cpu_slow' | 'insufficient';
  score: number;
  label: string;
  reason: string;
}

export type LicenseRisk = 'permissive' | 'restricted' | 'unknown';

export interface CatalogItem {
  id: string;
  name: string;
  description: string;
  model_type: 'tts' | 'asr' | 'vad' | 'diarizer';
  format: string;
  size_bytes: number;
  /** Pinned SHA-256 of the upstream weight file; empty when not yet pinned. */
  sha256?: string;
  docs_url?: string;
  license?: string;
  /** Upstream licence, terms, or model-card page for the weights. */
  license_url?: string;
  /** Risk classification driving the explicit licence acknowledgment gate. */
  license_risk?: LicenseRisk;
  pros?: string[];
  cons?: string[];
  best_for?: string[];
  min_ram_mb: number;
  min_vram_mb?: number;
  requires_gpu: boolean;
  runtime_requirement?: string;
  supported_languages: string[];
  quality_tier?: 'compact_edge' | 'standard' | 'high_quality' | 'studio_flagship';
  quality_rank?: number;
  status: 'available' | 'downloading' | 'installed' | 'error';
  installed_at?: string;
  local_path?: string;
  /** Where the installed weights were found on this system. */
  installed_source?: 'catalog' | 'system_models_dir' | 'huggingface_cache' | 'runtime_cache' | string;
  system_fit?: SystemFitAssessment;
}

export interface MaxSetupEntry extends CatalogItem {
  role: 'tts' | 'asr' | 'vad' | 'baseline' | 'extra' | string;
  reason: string;
}

export interface MaxSetupPlan {
  tier: string;
  tier_label: string;
  title: string;
  summary: string;
  max_models: number;
  total_bytes: number;
  missing_bytes: number;
  installed_count: number;
  missing_count: number;
  /** Restricted/unknown-licence models excluded unless acknowledged. */
  skipped_restricted_ids?: string[];
  items: MaxSetupEntry[];
}

export interface MaxSetupInstallResponse {
  status: 'accepted' | 'completed' | 'partial';
  tier: string;
  queued_model_ids: string[];
  skipped_installed_ids: string[];
  skipped_in_flight_ids: string[];
  skipped_restricted_ids?: string[];
  failed_model_ids: string[];
  progress: InstallProgress[];
}

export interface CatalogListPayload {
  count: number;
  hardware?: HardwareProfile;
  models: CatalogItem[];
}

/** Live progress for one model install, mirrored from the server. */
export interface InstallProgress {
  model_id: string;
  phase: 'queued' | 'downloading' | 'assembling' | 'verifying' | 'installed' | 'failed';
  bytes_downloaded: number;
  total_bytes: number | null;
  percent: number | null;
  bytes_per_sec: number;
  eta_secs: number | null;
  /** Server-side idle-window signal; only true for a genuinely stalled transfer. */
  stalled?: boolean;
  message: string;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface InstallAcceptedPayload {
  model_id: string;
  status: 'accepted';
  progress: InstallProgress | null;
}

export interface EngineHealthInfo {
  id: string;
  name: string;
  status: 'ready' | 'weights_required' | 'key_required' | 'mock' | 'error';
  status_label: string;
  description: string;
  action_type?: 'none' | 'install_model' | 'configure_key';
  action_target?: string;
}

/** Full voice profile returned by clone / refine / profile CRUD endpoints. */
export interface VoiceProfile {
  id: string;
  name: string;
  engine_id: string;
  description?: string;
  language: string;
  gender?: 'male' | 'female' | 'neutral';
  reference_audio_path?: string;
  reference_audio_base64?: string;
  reference_transcript?: string;
  embedding?: number[];
  clone_capabilities?: string[];
  similarity_score?: number;
  sample_count: number;
  version: number;
  metadata: Record<string, string>;
  created_at: string;
  refined_at?: string;
}

export interface CloneVoicePayload {
  name: string;
  engine_id?: string;
  reference_audio_base64?: string;
  reference_audio_url?: string;
  reference_transcript?: string;
  additional_reference_audio_base64?: string[];
  language?: string;
  gender?: 'male' | 'female' | 'neutral';
  description?: string;
  metadata?: Record<string, string>;
  /** Explicit opt-in to non-neural Tone Match (Edge-TTS + DSP) when no neural sidecar is ready. */
  allow_tone_match?: boolean;
}

export interface RefineVoicePayload {
  audio_base64: string;
  transcript?: string;
}

export interface DirectorTaxonomy {
  energy: number;
  emotion: number;
  pace: number;
  intimacy: number;
  formality: number;
}

export interface VoiceDesignPayload {
  prompt: string;
  name?: string;
  gender?: 'male' | 'female' | 'neutral';
  language?: string;
  director?: DirectorTaxonomy;
}

export interface PersonaBundle {
  format_version: number;
  profile: {
    id: string;
    name: string;
    engine_id: string;
    description?: string;
    language: string;
    gender?: 'male' | 'female' | 'neutral';
    embedding?: number[];
    metadata?: Record<string, string>;
  };
  prosody_defaults?: DirectorTaxonomy;
  avatar_base64?: string;
}

export interface BlendVoicesPayload {
  name: string;
  profile_id_a: string;
  profile_id_b: string;
  weight_b?: number;
  description?: string;
}

export interface BlendVoicesResponse {
  blended_profile: VoiceProfile;
  interpolation_weight_b: number;
  cosine_similarity_to_a: number;
  cosine_similarity_to_b: number;
}

export interface SystemUpdateInfo {
  current_version: string;
  latest_version?: string;
  latest_tag?: string;
  update_available: boolean;
  check_status: 'ok' | 'disabled' | 'rate_limited' | 'offline' | string;
  release_name?: string;
  release_url: string;
  release_notes?: string;
  published_at?: string;
  checked_at: string;
  platform: string;
  arch: string;
  asset_name: string;
  asset_url?: string;
  asset_size_bytes?: number;
  checksum_sha256?: string;
  checksums_url?: string;
  install_mode: 'cargo_dev' | 'windows_installer' | 'standalone_binary' | string;
  executable_path: string;
  can_self_update: boolean;
  update_hint: string;
  error?: string;
}

export interface SystemUpdateApplyResult {
  status: 'applied' | 'up_to_date' | 'dev_build' | string;
  previous_version: string;
  new_version: string;
  asset_name: string;
  sha256_verified: boolean;
  sha256: string;
  executable_path: string;
  restart_required: boolean;
  restarting: boolean;
  message: string;
}

export interface SystemUpdateProgress {
  active: boolean;
  phase: 'idle' | 'checking' | 'downloading' | 'verifying' | 'installing' | 'restarting' | 'error' | string;
  version?: string | null;
  asset_name: string;
  bytes_downloaded: number;
  total_bytes?: number | null;
  percent?: number | null;
  message: string;
  error?: string | null;
  updated_at: string;
}

export interface RuntimeEndpointStatus {
  running: boolean;
  url?: string;
  ready?: boolean;
  backend?: string;
  device?: string;
  device_name?: string;
  torch_version?: string;
  cuda_available?: boolean;
  python_executable?: string;
  device_fallback?: boolean;
  device_fallback_reason?: string | null;
  cloning_capable?: boolean;
  starting?: boolean;
  pid?: number;
  log_path?: string;
  error?: string;
  available_backends?: string[];
}

export interface PythonPackagesStatus {
  torch: boolean;
  whisper: boolean;
  faster_whisper?: boolean;
  omnivoice: boolean;
  kokoro: boolean;
  piper: boolean;
  edge_tts: boolean;
  chatterbox?: boolean;
  kitten?: boolean;
  canto?: boolean;
  cuda_torch?: boolean;
  indicf5?: boolean;
  f5_tts?: boolean;
  demucs?: boolean;
  pocket?: boolean;
}

export interface SynthesisMetadata {
  backend?: string;
  device?: string;
  transcriptSource?: string;
  warnings: string[];
}

export interface RuntimeStatusResponse {
  rust_core_ready?: boolean;
  python_available: boolean;
  python_executable?: string;
  python_warning?: string | null;
  sidecar_script_available: boolean;
  sidecar_script_path?: string;
  neural_sidecar: RuntimeEndpointStatus;
  kokoro_sidecar: RuntimeEndpointStatus;
  piper_cli_available: boolean;
  piper_native_installed?: boolean;
  piper_binary_path?: string;
  ffmpeg_available: boolean;
  python_packages: PythonPackagesStatus;
  installed_model_files: string[];
}

export interface DesktopConfig {
  setup_completed: boolean;
  runtime_profile: 'rust_core' | 'core_neural' | 'full_cloning' | 'remote' | string;
  runtime_dir: string;
  custom_python?: string | null;
  remote_server_url?: string | null;
  telemetry_opt_in: boolean;
}

export interface DiscoveredPython {
  path: string;
  version: string;
  label: string;
  is_managed: boolean;
}

export interface RuntimeProfileSpec {
  id: 'rust_core' | 'core_neural' | 'full_cloning' | string;
  title: string;
  subtitle: string;
  disk_estimate_gb: number;
  requires_python: boolean;
  packages: string[];
  recommended: boolean;
  requires_license_acknowledgment?: boolean;
  license_notice?: string | null;
}

export interface HardwareAccelerator {
  name: string;
  vram_mb: number;
  has_cuda: boolean;
  has_mps: boolean;
  has_directml: boolean;
}

export interface HardwareProfileFull {
  os: string;
  arch: string;
  cpu_brand: string;
  cpu_physical_cores: number;
  cpu_logical_threads: number;
  total_memory_mb: number;
  available_memory_mb: number;
  gpus: HardwareAccelerator[];
  assigned_tier: string;
  recommended_engines: string[];
}

export interface SetupStatusResponse {
  config: DesktopConfig;
  default_runtime_dir: string;
  managed_venv_python?: string | null;
  managed_venv_ready: boolean;
  python_warning?: string | null;
  uv_available: boolean;
  uv_path?: string | null;
  disk_available_bytes: number;
  disk_total_bytes: number;
  hardware: HardwareProfileFull;
  discovered_pythons: DiscoveredPython[];
  installed_packages: PythonPackagesStatus;
  installed_model_files: string[];
  piper_native_installed: boolean;
  profiles: RuntimeProfileSpec[];
}

export interface SetupStepProgress {
  id: string;
  label: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | string;
  detail?: string | null;
}

export interface InstallJobSnapshot {
  job_id?: string | null;
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  profile: string;
  runtime_dir: string;
  current_step: string;
  percent: number;
  elapsed_secs: number;
  steps: SetupStepProgress[];
  logs: string[];
  error?: string | null;
}

export interface DubScriptLinePayload {
  speaker: string;
  text: string;
  start_seconds?: number;
  speed?: number;
  pitch?: number;
  language?: string;
  instruct?: string;
  seed?: number;
}

export interface DubRequestPayload {
  script: DubScriptLinePayload[];
  gap_ms?: number;
  response_format?: 'wav' | 'pcm';
  precision?: number;
  mastering?: boolean;
  allow_tone_match?: boolean;
}

export interface DubLineResult {
  speaker: string;
  start_seconds: number;
  duration_seconds: number;
  backend?: string;
  device?: string;
  warnings?: string[];
}

export interface DubResponse {
  audio_base64: string;
  total_duration_seconds: number;
  lines: DubLineResult[];
  sample_rate: number;
  response_format: string;
  content_type: string;
}

export type DubStreamStage = 'line_start' | 'line_done' | 'mixing' | 'mastering' | 'encoding';

export interface DubStreamProgressEvent {
  type: 'progress';
  stage: DubStreamStage;
  line_count: number;
  completed_lines: number;
  line_index?: number;
  speaker?: string;
  duration_seconds?: number;
}

export interface DubStreamCompleteEvent {
  type: 'complete';
  response: DubResponse;
}

export interface DubStreamErrorEvent {
  type: 'error';
  status: number;
  error: Record<string, unknown>;
}

export type DubStreamEvent = DubStreamProgressEvent | DubStreamCompleteEvent | DubStreamErrorEvent;

export type JobTaskStatus =
  | 'pending'
  | 'rendering'
  | { completed: { output_path: string; duration_ms: number; sha256: string } }
  | { failed: { error: string } };

export interface ChapterTask {
  index: number;
  title: string;
  text: string;
  voice_id: string;
  speed: number;
  content_hash: string;
  status: JobTaskStatus;
}

export interface JobCheckpointManifest {
  version: number;
  job_id: string;
  job_type: string;
  title: string;
  total_chapters: number;
  completed_chapters: number;
  created_at: string;
  updated_at: string;
  chapters: ChapterTask[];
}

export interface ResumeJobResponse {
  manifest: JobCheckpointManifest;
  remaining_indices: number[];
  is_finished: boolean;
}

export interface ManuscriptChapter {
  index: number;
  title: string;
  text: string;
  voice_id?: string;
  speed?: number;
  content_hash?: string;
  sha256_hash?: string;
  word_count?: number;
  estimated_duration_minutes?: number;
  status?: JobTaskStatus;
}

export interface ParseManuscriptResult {
  title: string;
  total_words: number;
  total_chapters: number;
  estimated_duration_minutes: number;
  chapters: ManuscriptChapter[];
  manifest?: JobCheckpointManifest;
}



