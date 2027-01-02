# VoxForge Architecture Specification

**Version:** 0.14.31  
**Status:** Stable / Active  
**Author:** VoxForge Core Engineering  

---

## 1. System Overview

VoxForge is an open-source, modular, hardware-adaptive speech synthesis server and visual workflow orchestration platform. The system operates in three deployment topologies:
1. **Single Binary Embedded**: Single executable with WAL-backed JSON pipeline/voice persistence, JSON voice-profile files under the data directory, and embedded static UI bundle.
2. **Containerized Cluster**: Multi-container Docker deployment (the optional Compose Postgres container is standalone and not wired to VoxForge storage yet; Redis task queue is not implemented).
3. **Native Desktop**: Cross-platform desktop runtime powered by Tauri v2 with OS native file system access and system audio sink.

---

## 2. C4 Architectural Views

### 2.1 C4 Level 1: System Context Diagram

```mermaid
C4Context
    title System Context Diagram for VoxForge

    Person(developer, "Developer / Creator", "Uses VoxForge for voiceover, podcasting, automated audio generation, and game dialogue.")
    Person(api_consumer, "External Service / Client", "Invokes VoxForge via OpenAI-compatible REST API or WebSocket stream.")

    System(voxforge, "VoxForge Workstation", "Orchestrates speech synthesis pipelines, hardware-accelerated inference, and audio mastering.")

    System_Ext(edge_tts, "Microsoft Edge TTS", "Upstream cloud relay for free high-fidelity speech synthesis.")
    System_Ext(huggingface, "Model Registries (HF / Local)", "Stores ONNX and safetensors weights for Piper, Kokoro, Whisper, and optional sidecar models.")

    Rel(developer, voxforge, "Designs audio DAG pipelines & manages models", "HTTPS / WebSocket")
    Rel(api_consumer, voxforge, "Calls /v1/audio/speech", "HTTPS / gRPC")
    Rel(voxforge, edge_tts, "Streams audio tokens via WSS", "TLS WSS")
    Rel(voxforge, huggingface, "Downloads model checkpoints", "HTTPS")
```

---

### 2.2 C4 Level 2: Container Architecture Diagram

```mermaid
C4Container
    title Container Diagram for VoxForge

    Container(web_ui, "Web UI / Desktop Frontend", "React 19, TypeScript, Tailwind CSS", "Visual node-based DAG builder, voice playground, and telemetry dashboard.")

    Container_Boundary(core_boundary, "VoxForge Core Daemon (Rust)")
        Container(api_server, "API Gateway", "Axum 0.8, Tower, Hyper", "Handles HTTP REST routes, OpenAI /v1/audio/speech compatibility, CORS, and auth.")
        Container(pipeline_runner, "Pipeline DAG Runner", "Rayon, Tokio", "Validates the Canvas DAG, executes nodes sequentially in topological order against one shared context, and returns per-stage latency and output summaries.")
        Container(engine_dispatcher, "Engine Scheduler", "Rust async trait", "Routes audio requests to appropriate TTS engine based on hardware tier.")
        Container(audio_processor, "Audio Engine", "Symphonia, Rubato, Hound", "Performs resample, normalization, stereo panning, and format encoding (WAV/MP3/Opus).")
        Container(hardware_probe, "Hardware Probe", "Sysinfo, Windows API / sysfs", "Detects CPU features (AVX2, NEON), RAM, and GPU accelerators (CUDA/MPS).")
        Container(data_layer, "Persistence Abstraction", "DataStore trait (MemoryStore)", "In-memory pipeline/voice map backed by an append-only journal (`store.json.wal`) and atomic JSON snapshots; voice profiles also persist as JSON files.")
    Container_Boundary_End()

    ContainerDb(profile_files, "JSON Profile Store", "Data directory files", "Persists cloned voice profiles and desktop configuration as JSON.")

    Rel(web_ui, api_server, "Interacts via REST & WS", "JSON / Binary stream")
    Rel(api_server, pipeline_runner, "Dispatches execution job", "In-memory channel")
    Rel(api_server, engine_dispatcher, "Direct speech synthesis", "Async method call")
    Rel(engine_dispatcher, hardware_probe, "Queries available hardware tier", "Atomic read")
    Rel(pipeline_runner, audio_processor, "Pipes raw audio buffers", "Ring buffer")
    Rel(api_server, data_layer, "Reads/writes entities", "DataStore trait")
    Rel(data_layer, profile_files, "Reads/writes voice profiles", "JSON files")
```

---

### 2.3 C4 Level 3: Internal Component Architecture

The daemon is structured into clean, decoupled Rust crates inside a virtual workspace:

```
crates/
├── voxforge-core
│   ├── src/models/        # Domain entities: Voice, Engine, Pipeline, Node, Edge, VoiceProfile
│   ├── src/store/         # DataStore trait, MemoryStore
│   ├── src/error/         # Unified VoxForgeError with RFC 7807 problem details
│   └── src/auth/          # API key validation, token bucket rate limiter
├── voxforge-hardware
│   ├── src/probe.rs       # OS-level hardware detection (CPU features, RAM, GPU)
│   ├── src/profile.rs     # HardwareProfile and HardwareTier definitions
│   └── src/allocator.rs   # Engine recommendation matrix
├── voxforge-engine
│   ├── src/traits.rs      # TtsEngine trait (supports_cloning, clone_voice, synthesize_cloned)
│   ├── src/registry.rs    # Thread-safe EngineRegistry with LRU audio cache
│   ├── src/identity.rs    # [Phase 2B] VoiceIdentityResolver: portable voices across engines
│   ├── src/profile_store.rs # [Phase 5] VoiceProfileStore: persistent voice cloning profiles
│   ├── src/voice_design.rs  # VoiceDesign: text prompts to 512-D handcrafted acoustic feature profiles via 40+ archetypes
│   ├── src/persona.rs       # PersonaBundle: portable .voxpersona identity archive packaging
│   ├── src/pronunciation.rs # PronunciationLexicon & SsmlLite: ReDoS-safe dictionary & SSML pre-parser
│   ├── src/vram_budget.rs   # VramBudgetManager: hardware memory ceilings and LRU engine eviction
│   ├── src/qwen3/         # [Phase 5] Qwen3TtsEngine (display: VoxForge Studio Engine): fail-closed sidecar-gated cloning + lang/audio_io/sentence_split submodules
│   ├── src/piper.rs       # [Phase 10] PiperTtsEngine: offline Piper neural ONNX engine & sidecar
│   ├── src/edge_tts/      # Microsoft Edge TTS WebSocket client
│   ├── src/router.rs      # OpenAI-compatible pass-through engine
│   └── src/mock.rs        # Deterministic synthetic engine for tests
├── voxforge-router         # [Phase 2A] SLA-policy-based engine selection
│   ├── src/policy.rs      # SynthesisPolicy, VoiceStyle, RoutingDecision types
│   ├── src/scorer.rs      # Weighted multi-objective engine scoring algorithm
│   └── src/router.rs      # VoiceRouter: scores engines, health-checks, falls back
├── voxforge-pronunciation  # [Phase 2C] Pre-synthesis text normalization
│   ├── src/dictionary.rs  # Thread-safe runtime-editable custom pronunciation dict
│   ├── src/normalizer.rs  # Symbol/currency/scale-suffix/percent normalization
│   └── src/processor.rs   # PronunciationProcessor: chain entry point
├── voxforge-benchmark      # [Phase 3A] Engine benchmarking and scoring
│   ├── src/sentences.rs   # Canonical sentence suite (prose, numbers, acronyms, technical)
│   ├── src/runner.rs      # BenchmarkRunner: exercises all engines, computes scorecards
│   └── src/store.rs       # BenchmarkStore: thread-safe in-memory result persistence
├── voxforge-worker         # [Phase 4] Distributed worker nodes
│   ├── src/types.rs       # WorkerRegistration, WorkerNode, WorkerStatus
│   ├── src/pool.rs        # WorkerPool: load-balanced worker selection, leases, stale detection
│   └── src/client.rs      # WorkerClient: HTTP dispatch to remote worker cluster nodes
├── voxforge-asr            # [Phase 6] Automated Speech Recognition layer
│   ├── src/traits.rs      # AsrEngine trait and AsrEngineInfo metadata
│   ├── src/types.rs       # TranscriptionOptions, TranscriptionResult, WordTimestamp, SRT/VTT
│   ├── src/ass_export.rs  # AssSubtitleExporter: Timed karaoke .ass subtitles with centisecond tags
│   ├── src/openai.rs      # OpenAiAsrEngine: HTTP multipart bridge to OpenAI-compatible ASR (Faster-Whisper/WhisperX)
│   ├── src/whisper.rs     # WhisperAsrEngine with VAD energy segmentation & upstream delegation
│   ├── src/mock.rs        # MockAsrEngine for deterministic CI testing
│   └── src/registry.rs    # Thread-safe multi-engine AsrRegistry
├── voxforge-audio
│   ├── src/dsp/fit_planner.rs  # SmartFitPlanner: dubbing silence absorption & geometric 50/50 split
│   ├── src/dsp/time_stretch.rs # WsolaTimeStretch: pitch-preserving audio tempo scaling
│   ├── src/dsp/aec.rs          # AcousticEchoCanceller: adaptive NLMS filter with Double-Talk Detection
│   ├── src/dsp/prosody.rs      # ProsodyMirror & 5-axis Director AI taxonomic z-score analysis
│   ├── src/dsp/watermark.rs    # AudioWatermark: spread-spectrum provenance embedder & detector
│   ├── src/wav.rs         # Zero-allocation streaming WAV chunker
│   ├── src/resample.rs    # Sample rate conversion (e.g. 24kHz to 48kHz)
│   ├── src/normalizer.rs  # EBU R128 loudness normalization
│   ├── src/concat.rs      # Cross-fade and pause insertion
│   └── src/media.rs       # MediaProcessor: FFmpeg audio extraction & video container remuxing
├── voxforge-pipeline
│   ├── src/graph.rs       # Directed Acyclic Graph validator and topological sorter
│   ├── src/context.rs     # ExecutionContext with multi-track audio buffers & timing
│   ├── src/checkpoint.rs  # JobCheckpointManifest: content-addressable chapter caching & auto-resume
│   ├── src/templates.rs   # [Phase 7] Video dubbing and audiobook production DAG templates
│   └── src/executor.rs    # PipelineExecutor (ASR, Diarization, Chunker, TimeStretch, Mux, Watermark, VoiceConversion)
├── voxforge-catalog       # [Phase 8] Model weights catalogue & manager
│   ├── src/installed.rs   # System-wide installed detection (managed/AppData dirs, HF hub snapshots, Whisper & Silero caches)
│   ├── src/max_setup.rs   # Tier-aware one-click max setup planner (TTS/ASR/VAD coverage + extras)
│   ├── src/mirror_race.rs # MirrorRaceManager: concurrent latency racing across mirrors & CDNs
│   ├── src/models.rs      # CatalogItem, ModelType, ModelFormat, ModelStatus
│   └── src/store.rs       # ModelCatalogStore with hardware constraint validation & install reconciliation
├── voxforge-api
│   ├── src/routes/        # /v1/audio/speech, /v1/models, /v1/voices, /v1/pipeline,
│   │                      # /v1/pronunciation/dictionary, /v1/voice-identities,
│   │                      # /v1/benchmark, /v1/voice-ci, /v1/workers,
│   │                      # /v1/voices/profiles, /v1/voices/clone [Phase 5],
│   │                      # /v1/audio/transcriptions, /v1/asr/engines [Phase 6],
│   │                      # /v1/catalog/models, /v1/catalog/max-setup [Phase 8],
│   │                      # src/routes/embedded_ui.rs (RustEmbed SPA fallback router)
│   ├── src/middleware/    # Strict CORS, security headers, rate limiting
│   └── src/server.rs      # Axum HTTP/WS server bootstrap
├── voxforge-mcp            # [Phase 9] Model Context Protocol JSON-RPC 2.0 Server
│   ├── src/protocol.rs    # MCP JSON-RPC protocol types, request/response models
│   ├── src/tools.rs       # 35 MCP tools schema & definitions
│   └── src/server.rs      # McpServer: in-process tool dispatch and stdio stream loop
└── voxforge-cli
    └── src/main.rs        # CLI entry point (serve [--open], synth, hardware, engines, bench, ab-test, mcp, transcribe, clone, models)
```

---

## 3. Hardware Probing & Engine Dispatch Lifecycle

VoxForge inspects host hardware at boot and continuously balances synthesis workloads:

```mermaid
sequenceDiagram
    autonumber
    participant Boot as VoxForge Bootstrapper
    participant Probe as voxforge-hardware
    participant Registry as EngineRegistry
    participant Client as API Client
    participant API as voxforge-api
    participant Engine as Selected TTS Engine

    Boot->>Probe: probe_system_hardware()
    Probe->>Probe: Read CPU flags (AVX2, AVX512, NEON)
    Probe->>Probe: Inspect GPU VRAM & CUDA / DirectML / MPS
    Probe-->>Boot: HardwareProfile { tier: Tier3_Pro, cuda: true, vram_mb: 8192 }

    Boot->>Registry: initialize(HardwareProfile)
    Registry->>Registry: Register local engines (Kokoro, Piper) & cloud (EdgeTTS)

    Client->>API: POST /v1/audio/speech { model: "auto", voice: "en-US-AriaNeural" }
    API->>Registry: resolve_engine("auto", voice)
    Registry->>Registry: Evaluate target latency, hardware capability, model presence
    Registry-->>API: Return EngineInstance (Kokoro-82M GPU)

    API->>Engine: synthesize_stream(request)
    Engine-->>API: Stream<AudioChunk>
    API-->>Client: HTTP 200 chunked audio/wav stream
```

---

## 4. Pipeline Execution Graph (DAG)

Visual workflows in VoxForge are represented as Directed Acyclic Graphs:

```mermaid
flowchart LR
    subgraph Ingestion
        A[Text Document / Script] --> B[Text Chunker Node]
    end

    subgraph Analysis & Routing
        B --> C{Regex Speaker Parser}
        C -->|Speaker 1: Narrator| D[Voice Assigner: Kokoro / British Deep]
        C -->|Speaker 2: Dialog| E[Voice Assigner: Piper / Natural Female]
    end

    subgraph Synthesis Engine
        D --> F[Synthesis Node 1]
        E --> G[Synthesis Node 2]
    end

    subgraph Post Processing
        F --> H[Audio Normalizer -14 LUFS]
        G --> I[Pitch & Reverb Filter]
    end

    subgraph Assembly
        H --> J[Cross-Fade Audio Merge]
        I --> J
        K[Background Music MP3] -->|Ducking -18dB| J
        J --> L[Master Audio WAV / MP3]
    end
```

---

## 5. Storage Abstraction Layer

VoxForge currently implements `MemoryStore` behind the `DataStore` trait; pipeline and voice-store mutations append to `store.json.wal` (with periodic atomic compaction to `store.json`) and cloned voice profiles persist as JSON files under the data directory. SQLite, PostgreSQL, and Supabase backends are not implemented yet.

```mermaid
classDiagram
    class DataStore {
        <<interface>>
        +get_pipeline(id: Uuid) Result~Option~PipelineDefinition~~
        +save_pipeline(pipeline: &PipelineDefinition) Result~()~
        +list_pipelines() Result~Vec~PipelineDefinition~~
        +delete_pipeline(id: Uuid) Result~bool~
        +get_voice(id: &str) Result~Option~Voice~~
        +save_voice(voice: &Voice) Result~()~
        +list_voices(language: Option~&str~, engine: Option~&str~) Result~Vec~Voice~~
    }

    class MemoryStore {
        -pipelines: Arc~RwLock~HashMap~Uuid, PipelineDefinition~~~
        -voices: Arc~RwLock~HashMap~String, Voice~~~
    }

    DataStore <|.. MemoryStore : implements (current runtime)
```

---

## 6. Security & Hardening Architecture

1. **Zero Credential Exposure & Secret Scrubbing**:
   - Upstream API keys (OpenAI router, cloud providers) are never sent to or stored in client-side code.
   - Keys are masked in server-side logs and tracing spans (`sk-***1234`).
   - RFC 7807 `ProblemDetails` error payloads strictly redact authorization tokens and headers.

2. **Server-Side Request Forgery (SSRF) Defense**:
   - All router URLs are parsed and checked against cloud instance metadata endpoints (`169.254.169.254`, `metadata.google.internal`) and link-local IPv6 (`fe80::/10`).
   - Private subnets (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) are blocked by default unless explicit permission is granted via `--allow-private-ips`.

3. **Denial-of-Service & Input Boundary Caps**:
   - `DefaultBodyLimit::max(32 * 1024 * 1024)` limits incoming request sizes to 32MB.
   - Text synthesis length is capped at 50,000 characters per request with RFC 7807 (HTTP 422 Unprocessable Entity) rejection.
   - Speed (0.25 to 4.0) and pitch (-50.0 to 50.0 semitones) are clamped to prevent digital filter blowups.

4. **Circuit Breakers & Exponential Backoff**:
   - Upstream router connections implement a 5-failure threshold circuit breaker that trips for 30s to prevent request pileup.
   - Transient 5xx server errors trigger up to 2 retries with jittered exponential backoff.

5. **Defense-in-Depth HTTP Headers**:
   - `Content-Security-Policy: default-src 'self'` (scoped CDN allowlists for interactive Scalar docs)
   - `X-Content-Type-Options: nosniff`
   - `X-Frame-Options: DENY` (or `SAMEORIGIN` for `/docs`)
   - `Strict-Transport-Security: max-age=31536000; includeSubDomains`
   - `Referrer-Policy: strict-origin-when-cross-origin`

---

## 7. Audio Synthesis Caching & Observability Architecture

```mermaid
flowchart TD
    Client["Client / Web UI"] -->|"POST /v1/audio/speech"| Api["Axum API Gateway"]
    Api -->|"x-request-id & metrics"| Collector["MetricsCollector"]
    Collector -->|"Expose GET /metrics"| Prometheus["Prometheus / Grafana"]

    Api --> CacheCheck{"AudioCache Hit?"}
    CacheCheck -->|"Yes (< 1ms)"| ReturnCached["Return Cached WAV"]
    CacheCheck -->|"No"| Dispatch["EngineRegistry"]

    Dispatch --> EngineChoice{"Selected Engine"}
    EngineChoice -->|"Edge WebSocket"| EdgeTts["Edge TTS Client + Symphonia MP3 Decoder"]
    EngineChoice -->|"OpenAI Router"| Router["SSRF Filter + OpenAiRouterEngine"]
    EngineChoice -->|"Local Mock/ONNX"| Local["Local Mock TTS Engine"]

    EdgeTts --> Buffer["AudioChunk (24kHz/16-bit PCM)"]
    Router --> Buffer
    Local --> Buffer

    Buffer --> CacheInsert["Insert into AudioCache (LRU, Bounded RAM)"]
    CacheInsert --> DspFilter["Studio DSP Chain (EQ, Compressor, Limiter)"]
    DspFilter --> Encode["WavEncoder"]
    Encode --> Return["Return Audio Stream"]
```

1. **In-Memory Audio LRU Cache**:
   - Hash key: SHA-256 of `(engine_id, voice_id, speed, pitch, text)`.
   - Bounded memory footprint (default 500 items).
   - Serves repeated prompt requests in `< 1ms` with zero CPU/network cost.

2. **Zero-Dependency Prometheus Exporter (`GET /metrics`)**:
   - Reports `voxforge_requests_total{endpoint, status}`, `voxforge_synthesis_duration_seconds_total`, `voxforge_audio_samples_total`, `voxforge_cache_hits_total`, `voxforge_cache_misses_total`, and `voxforge_active_requests`.
   - Fully compatible with Prometheus, VictoriaMetrics, and Datadog agents.

---

## 8. Turnkey Distribution & Embedded Webstation Architecture

VoxForge provides a zero-friction distribution pipeline where the full React/TypeScript Webstation frontend is embedded directly inside the compiled Rust binary:

```mermaid
flowchart TD
    Build["UI Build Stage (ui/dist)"] --> Embed["rust-embed in voxforge-api"]
    Embed --> Binary["Single Executable (voxforge)"]
    
    Binary --> WebstationRouter{"HTTP Request Router"}
    WebstationRouter -->|"/v1/*, /health, /metrics, /docs"| ApiHandlers["Axum REST/WS Handlers"]
    WebstationRouter -->|"/assets/*"| AssetHandler["Static Asset Mime Streamer (Cached)"]
    WebstationRouter -->|"/"| IndexHandler["Embedded index.html Streamer"]
    WebstationRouter -->|"Other paths (*)"| FallbackHandler["SPA HTML5 History Fallback (index.html)"]

    Binary --> CLI["CLI Subcommands (10 Tools)"]
    CLI --> Serve["voxforge serve --open"]
    Serve --> WebBrowser["System Default Browser (http://localhost:8080)"]
```

1. **Compile-Time Asset Inlining (`rust-embed`)**:
   - The compiled SPA bundle checked into `crates/voxforge-api/ui_dist/` is embedded into the `voxforge-api` crate via `RustEmbed` (produced by `npm run ui:build`).
   - In single-binary release mode, zero external node dependencies or web servers (e.g. Nginx, Caddy) are required.

2. **SPA History Fallback Router**:
   - Routes not matching API prefixes (`/v1/`, `/health`, `/metrics`, `/docs`, `/openapi.json`, `/mcp`) return `index.html` with HTTP 200, enabling clean client-side routing across Webstation tabs (`/studio`, `/voices`, `/cloning`, `/transcribe`, `/pipeline`, `/catalog`, `/benchmarks`, `/settings`).

3. **Multi-Channel Distribution**:
   - **`npx github:AMG555/VoxForge`**: Zero-install runner downloading architecture-specific binaries directly to cache.
   - **`curl | sh` / `irm | iex`**: Automated shell installers detecting host OS and architecture.
   - **Single-Container Docker**: Multi-stage Docker image packaging native binary and embedded frontend in a self-contained container.

---

## 9. Multi-Voice Audio Studio DAG Pipeline Architecture

VoxForge includes a high-performance Directed Acyclic Graph (DAG) pipeline execution engine (`voxforge-pipeline`) optimized for multi-voice combining workflows (podcasts, tactical communications, radio broadcasting, narrative audiobooks, and video dubbing).

```mermaid
flowchart TD
    Script["Script Input (Multi-Speaker Text)"] --> Parser["SpeakerParser Node"]
    Parser -->|"Discrete Utterances: [Speaker, Text]"| Assigner["VoiceAssigner Node"]
    Assigner -->|"Case-Insensitive Resolution / Auto-Detect"| Synthesizer["Synthesizer Node"]
    
    Synthesizer -->|"Branch 1: Host Audio (en-US-JennyNeural)"| Dsp["Studio DSP Filter Chain"]
    Synthesizer -->|"Branch 2: Guest Audio (en-US-GuyNeural)"| Dsp
    
    subgraph DSP ["Studio DSP Mastering Chain"]
        Dsp --> Silence["Silence Trimmer (-45 dBFS)"]
        Silence --> Eq["3-Band Parametric EQ (Low/Mid/High)"]
        Eq --> Comp["Dynamic Compressor (3:1, -16 dBFS)"]
        Comp --> Limiter["Brickwall Limiter (-0.5 dBFS)"]
        Limiter --> Norm["Peak Normalizer (95% / -0.5 dBFS)"]
    end
    
    Norm --> Merger["AudioMerge Node (Custom pause_ms / Crossfade)"]
    Merger --> Sink["OutputSink Node (Master RIFF WAV 16-bit PCM)"]
```

### 9.1 Topological Sort & Cycle Detection
- Validates graph structure using Kahn's algorithm (`GraphValidator::topological_sort`).
- Enforces strict upper bounds (500 nodes, 2000 edges) to protect against resource exhaustion.
- Rejects cyclic graphs with RFC 7807 (HTTP 422 Unprocessable Entity).

### 9.2 Flexible Script Speaker Parsing
- Ingests script text and splits lines into discrete `ScriptSegment` structures:
  - Colon syntax: `Speaker: utterance`
  - Bracketed callsigns: `[Callsign] utterance`
  - Parenthetical syntax: `(Speaker) utterance`
  - Fallback unlabelled lines: Assigned to `Narrator`.

### 9.3 Robust Voice Resolution
- `VoiceAssigner` maps speaker identities to voice identifiers with case-insensitive matching.
- **Explicit voices fail closed**: If a segment names a voice that is not registered on the host, synthesis returns a `VoiceNotFound` error instead of silently rendering a different speaker.
- **Bare nodes pick a fallback**: Only when no explicit voice was requested does the synthesizer choose the first registered voice so a minimal graph can still render.

### 9.4 Node Semantics & Honest Limits
- **Shared context, ordering-only ports**: Edges determine execution order; nodes exchange text/segments/audio through the shared pipeline context rather than typed per-port payloads. Topological order follows declaration order for deterministic roots.
- **Voice Conversion (`voice_conversion`)**: Local DSP only — WSOLA pitch shift plus harmonic warmth. It is **not** neural speaker-to-speaker conversion and does not require the Python sidecar.
- **Diarization (`diarization`)**: Heuristic round-robin placeholder labels for unlabeled lines, not acoustic speaker diarization.
- **Document Chunker (`document_chunker`)**: Line-based splitter that recognizes `Speaker:` prefixes, not an LLM or semantic chunker.
- **Audio Mux (`audio_mux`)**: Mixes voice with a browser-uploaded background bed — uploaded raw to `POST /v1/pipeline/assets` and passed as `background_audio_asset_id` (with inline `background_audio_base64` fallback for older servers) — or a server-local `background_audio_path`, with optional ducking.
- **Watermark (`watermark`)**: Embeds a u16 spread-spectrum payload (default `0x5658`).
- **Pipeline Library**: `GET/POST /v1/pipelines` and `GET/DELETE /v1/pipelines/{id}` upsert and serve definitions persisted by the WAL-backed `DataStore` (survive server restarts; browser localStorage keeps a synced copy).

### 9.5 Studio Audio Mastering DSP Chain
- **Silence Trimming**: Removes lead-in and lead-out dead air with customizable decay padding.
- **Robert Bristow-Johnson Biquad EQ**: Low-shelf (250Hz), mid-peaking (1kHz), high-shelf (4kHz).
- **Dynamic Compression**: Smooths level fluctuations across disparate voices and microphone distances.
- **Brickwall Limiter**: Prevents digital clipping with soft-knee cubic saturation.
- **Time-Aligned Multiplexing**: Merges processed branches chronologically with customizable inter-speaker pacing (`pause_ms`: 80ms Rapid Comms, 150ms Conversational, 220ms Podcast Studio, 450ms Dramatic).

