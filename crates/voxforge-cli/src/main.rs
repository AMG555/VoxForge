// VoxForge Speech Workstation CLI & HTTP Server

use std::path::PathBuf;
use std::time::Instant;

use anyhow::Result;
use clap::{Args, Parser, Subcommand};
use tracing::{info, Level};
use tracing_subscriber::FmtSubscriber;

use voxforge_api::server::{
    configure_data_directories, initialize_engine_registry as initialize_registry,
    resolve_default_data_dir, start_embedded_server, EmbeddedServerConfig,
};
use voxforge_audio::WavEncoder;
use voxforge_core::models::AudioContainerFormat;
use voxforge_engine::{
    AbTestRunner, AbTestScenario, EngineRegistry, MockTtsEngine, Qwen3TtsEngine, SynthesisRequest,
    TtsEngine,
};
use voxforge_hardware::HardwareProbe;

#[derive(Parser)]
#[command(name = "voxforge")]
#[command(author = "VoxForge Core Contributors")]
#[command(version)]
#[command(about = "Unified Hardware-Adaptive Speech Synthesis Platform & Pipeline Engine", long_about = None)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the VoxForge HTTP/WS API server
    Serve(ServeArgs),

    /// Direct text-to-speech synthesis to audio file
    Synth(SynthArgs),

    /// Probe host hardware and display compute capabilities
    Hardware,

    /// List registered engines and available voices
    Engines,

    /// Run synthesis benchmark across available engines
    Bench(BenchArgs),

    /// Run automated A/B quality comparison between two voices/engines
    AbTest(AbTestArgs),

    /// Start Model Context Protocol (MCP) server over standard I/O
    Mcp,

    /// Transcribe speech audio/video to text or subtitles (SRT/VTT)
    Transcribe(TranscribeArgs),

    /// Clone a voice from reference audio and generate voice profile
    Clone(CloneArgs),

    /// Manage local neural model packages
    Models(ModelsArgs),

    /// Check GitHub releases and apply SHA-256 verified binary updates
    Update(UpdateArgs),
}

#[derive(Args)]
struct ServeArgs {
    /// Network port to bind
    #[arg(short, long, default_value_t = 8080)]
    port: u16,

    /// Network address to bind (default: loopback only). Pass 0.0.0.0 to expose
    /// the API on the network — do that only together with --api-key.
    #[arg(long, default_value = "127.0.0.1", env = "VOXFORGE_HOST")]
    host: String,

    /// Optional API key for authenticating incoming requests
    #[arg(long, env = "VOXFORGE_API_KEY")]
    api_key: Option<String>,

    /// Data directory for pipeline graphs, profiles, and models
    #[arg(long, env = "VOXFORGE_DATA_DIR")]
    data_dir: Option<PathBuf>,

    /// Optional upstream model router endpoint URL (e.g. https://api.openai.com/v1 or http://localhost:8000/v1)
    #[arg(long, env = "VOXFORGE_ROUTER_URL")]
    router_url: Option<String>,

    /// Optional upstream model router API key / Bearer token
    #[arg(long, env = "VOXFORGE_ROUTER_API_KEY")]
    router_api_key: Option<String>,

    /// Optional upstream model router default TTS model (e.g. tts-1, kokoro)
    #[arg(long, env = "VOXFORGE_ROUTER_MODEL")]
    router_model: Option<String>,

    /// Automatically open web browser to workstation interface on startup
    #[arg(long, default_value_t = false, env = "VOXFORGE_OPEN_BROWSER")]
    open: bool,
}

#[derive(Args)]
struct SynthArgs {
    /// Text to synthesize
    input: String,

    /// Target voice identifier (e.g. en-US-AriaNeural, mock-en-female, alloy, onyx)
    #[arg(short, long, default_value = "en-US-AriaNeural")]
    voice: String,

    /// Output audio file path (.wav)
    #[arg(short, long, default_value = "output.wav")]
    out: PathBuf,

    /// Speech rate multiplier (0.5 to 2.0)
    #[arg(short, long, default_value_t = 1.0)]
    speed: f32,

    /// Pitch adjustment in semitones (-12.0 to 12.0)
    #[arg(short, long, default_value_t = 0.0, allow_hyphen_values = true)]
    pitch: f32,

    /// Optional expressive delivery instruction (e.g. cheerful, whisper, storytelling)
    #[arg(long)]
    instruct: Option<String>,

    /// Optional upstream model router endpoint URL
    #[arg(long, env = "VOXFORGE_ROUTER_URL")]
    router_url: Option<String>,

    /// Optional upstream model router API key
    #[arg(long, env = "VOXFORGE_ROUTER_API_KEY")]
    router_api_key: Option<String>,

    /// Optional upstream model router default TTS model
    #[arg(long, env = "VOXFORGE_ROUTER_MODEL")]
    router_model: Option<String>,
}

#[derive(Args)]
struct BenchArgs {
    /// Number of iterations
    #[arg(short, long, default_value_t = 5)]
    iterations: usize,
}

#[derive(Args)]
struct AbTestArgs {
    /// Scenario name
    #[arg(short, long, default_value = "Automated CLI A/B Evaluation")]
    name: String,

    /// Benchmark test sentence
    #[arg(
        short,
        long,
        default_value = "The quick brown fox jumps over the lazy dog. Comparative synthesis benchmark."
    )]
    text: String,

    /// Voice for Variant A
    #[arg(long, default_value = "mock-en-female")]
    voice_a: String,

    /// Voice for Variant B
    #[arg(long, default_value = "en-US-AriaNeural")]
    voice_b: String,

    /// Speed for Variant A
    #[arg(long, default_value_t = 1.0)]
    speed_a: f32,

    /// Speed for Variant B
    #[arg(long, default_value_t = 1.0)]
    speed_b: f32,

    /// Pitch for Variant A
    #[arg(long, default_value_t = 0.0, allow_hyphen_values = true)]
    pitch_a: f32,

    /// Pitch for Variant B
    #[arg(long, default_value_t = 0.0, allow_hyphen_values = true)]
    pitch_b: f32,

    /// Number of evaluation iterations
    #[arg(short, long, default_value_t = 1)]
    iterations: usize,
}

#[derive(Args)]
struct TranscribeArgs {
    /// Path to input audio or video file (.wav, .mp3, .mp4, .mkv)
    input: PathBuf,

    /// Optional target ASR engine or model identifier (e.g. whisper-base, openai-asr)
    #[arg(short, long)]
    model: Option<String>,

    /// Language code (e.g. en, es, fr, auto)
    #[arg(short, long)]
    language: Option<String>,

    /// Output format: text, json, srt, vtt
    #[arg(short, long, default_value = "text")]
    format: String,

    /// Output file path (defaults to stdout)
    #[arg(short, long)]
    out: Option<PathBuf>,
}

#[derive(Args)]
struct CloneArgs {
    /// Human-readable display name for the cloned voice
    #[arg(short, long)]
    name: String,

    /// Path to reference audio clip (3-10 seconds recommended)
    #[arg(short, long)]
    audio: PathBuf,

    /// Optional ground-truth transcript spoken in reference audio
    #[arg(short, long)]
    transcript: Option<String>,

    /// Language code (e.g. en, ml-IN, AUTO)
    #[arg(short, long, default_value = "AUTO")]
    language: String,

    /// Speaker gender: male, female, neutral
    #[arg(short, long, default_value = "neutral")]
    gender: String,

    /// Output voice profile JSON file path
    #[arg(short, long, default_value = "voice_profile.json")]
    out: PathBuf,

    /// Explicitly allow non-neural Tone Match (Edge-TTS + DSP) when no
    /// cloning-capable neural sidecar is ready. Without this flag cloning fails closed.
    #[arg(long, default_value_t = false)]
    tone_match: bool,
}

#[derive(Args)]
struct UpdateArgs {
    /// Only check for newer GitHub releases without installing
    #[arg(long, default_value_t = false)]
    check: bool,

    /// Skip confirmation prompt when installing release binary
    #[arg(short, long, default_value_t = false)]
    yes: bool,
}

#[derive(Args)]
struct ModelsArgs {
    #[command(subcommand)]
    command: ModelsCommands,
}

#[derive(Subcommand)]
enum ModelsCommands {
    /// List models in local catalogue
    List {
        /// Filter by model type (tts, asr, vad, diarizer)
        #[arg(short, long)]
        filter: Option<String>,
        /// Show only installed models
        #[arg(short, long)]
        installed_only: bool,
    },
    /// Download and install model weights
    Install {
        /// Model identifier to install (e.g. kokoro-v0_19, piper-en-lessac-medium)
        id: String,
        /// Explicitly acknowledge restricted or unverified upstream model licence terms
        #[arg(long, default_value_t = false)]
        acknowledge_license: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let filtered_args = voxforge_api::routes::system::wait_for_parent_process_exit_if_requested();

    let subscriber = FmtSubscriber::builder()
        .with_max_level(Level::INFO)
        .with_target(false)
        .with_writer(std::io::stderr)
        .finish();
    tracing::subscriber::set_global_default(subscriber).ok();

    let cli = Cli::parse_from(filtered_args);

    // Remove leftover `.old` executable backups from previous Windows in-place updates
    voxforge_api::routes::system::cleanup_stale_update_backups();

    // Default data directory: %APPDATA%\VoxForge on Windows, ~/.voxforge elsewhere.
    // This ensures the installed app has a stable writable location regardless
    // of where the exe lives (e.g. Downloads folder).
    let default_data_dir = resolve_default_data_dir();

    let command = cli.command.unwrap_or_else(|| {
        Commands::Serve(ServeArgs {
            port: 8080,
            host: "127.0.0.1".to_string(),
            api_key: None,
            data_dir: Some(default_data_dir.clone()),
            router_url: None,
            router_api_key: None,
            router_model: None,
            open: true,
        })
    });

    // Configure the data directories from the command's own data dir, once.
    // `serve --data-dir <dir>` must relocate profiles and models too, not just
    // jobs/runtime; configuring twice latched profiles/models to the default
    // location because the second call honoured the env the first call set.
    let effective_data_dir = match &command {
        Commands::Serve(args) => args
            .data_dir
            .clone()
            .unwrap_or_else(|| default_data_dir.clone()),
        _ => default_data_dir.clone(),
    };
    let _ = configure_data_directories(&effective_data_dir);

    match command {
        Commands::Serve(args) => run_serve(args).await,
        Commands::Synth(args) => run_synth(args).await,
        Commands::Hardware => run_hardware(),
        Commands::Engines => run_engines().await,
        Commands::Bench(args) => run_bench(args).await,
        Commands::AbTest(args) => run_ab_test(args).await,
        Commands::Mcp => run_mcp().await,
        Commands::Transcribe(args) => run_transcribe(args).await,
        Commands::Clone(args) => run_clone(args).await,
        Commands::Models(args) => run_models(args).await,
        Commands::Update(args) => run_update(args).await,
    }
}

async fn run_serve(args: ServeArgs) -> Result<()> {
    // A non-loopback bind exposes the API to the network. Without an API key
    // every endpoint (including voice cloning and model install) is open, so
    // say so loudly rather than letting the operator assume it is private.
    let binds_all_interfaces = matches!(args.host.as_str(), "0.0.0.0" | "::" | "[::]" | "")
        || args
            .host
            .parse::<std::net::IpAddr>()
            .map(|ip| !ip.is_loopback())
            .unwrap_or(true);
    if binds_all_interfaces && args.api_key.as_deref().map(str::is_empty).unwrap_or(true) {
        tracing::warn!(
            host = %args.host,
            port = args.port,
            "Serving on a non-loopback address with no API key: every endpoint is reachable \
             from the network. Set --api-key (or VOXFORGE_API_KEY), or bind --host 127.0.0.1."
        );
    }

    let server = start_embedded_server(EmbeddedServerConfig {
        host: args.host,
        port: args.port,
        allow_port_fallback: true,
        api_key: args.api_key,
        data_dir: args.data_dir,
        router_url: args.router_url,
        router_api_key: args.router_api_key,
        router_model: args.router_model,
    })
    .await
    .map_err(|e| anyhow::anyhow!(e))?;

    if args.open {
        info!(
            "Opening visual workstation in default browser: {}",
            server.browser_url
        );
        open_browser(&server.browser_url);
    }

    shutdown_signal().await;
    server.shutdown().await.map_err(|e| anyhow::anyhow!(e))?;
    info!("VoxForge Server shut down cleanly.");
    Ok(())
}

fn open_browser(url: &str) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install signal handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {
            info!("Received Ctrl+C interrupt. Draining server connections gracefully...");
        },
        _ = terminate => {
            info!("Received SIGTERM termination signal. Draining server connections gracefully...");
        },
    }
}

/// Build the CLI engine registry, including the deterministic mock engine used
/// by `bench`, the default `ab-test` voices, and offline `synth` examples.
async fn initialize_cli_registry(
    router_url: Option<String>,
    router_api_key: Option<String>,
    router_model: Option<String>,
) -> std::sync::Arc<EngineRegistry> {
    let registry = initialize_registry(router_url, router_api_key, router_model).await;
    registry
        .register(std::sync::Arc::new(MockTtsEngine::new(24000)))
        .await;
    registry
}

async fn run_synth(args: SynthArgs) -> Result<()> {
    let registry =
        initialize_cli_registry(args.router_url, args.router_api_key, args.router_model).await;
    let (engine, voice) = registry.resolve_voice(&args.voice).await?;

    info!(
        "Synthesizing using engine: '{}' (Voice: '{}')",
        engine.name(),
        voice.name
    );
    let instruct = args
        .instruct
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let rate_scale = instruct
        .map(|ins| voxforge_audio::InstructModulation::from_str_opt(Some(ins)).rate_scale)
        .unwrap_or(1.0);
    let stripped = voxforge_audio::strip_paralinguistic_tags(&args.input);
    let tag_only = stripped.is_empty() && voxforge_audio::has_paralinguistic_tags(&args.input);
    let spoken_text = if stripped.is_empty() && !tag_only {
        args.input.as_str()
    } else {
        stripped.as_str()
    };
    let start = Instant::now();
    let mut chunk = if tag_only {
        voxforge_core::models::AudioChunk {
            pcm_data: Vec::new(),
            sample_rate: 24_000,
            channels: 1,
            is_final: true,
        }
    } else {
        let req = SynthesisRequest {
            text: spoken_text.to_string(),
            voice_id: voice.id,
            speed: (args.speed.clamp(0.25, 4.0) * rate_scale).clamp(0.25, 4.0),
            pitch: args.pitch,
            format: AudioContainerFormat::Wav,
        };
        engine.synthesize(&req).await?
    };
    if let Some(ins) = instruct {
        if !chunk.pcm_data.is_empty() {
            voxforge_audio::apply_instruct_style(&mut chunk.pcm_data, chunk.sample_rate, ins);
        }
    }
    voxforge_audio::apply_paralinguistic_effects(
        &mut chunk.pcm_data,
        chunk.sample_rate,
        &args.input,
    );
    let duration = start.elapsed();

    let wav_bytes =
        WavEncoder::encode_pcm16_to_wav(&chunk.pcm_data, chunk.sample_rate, chunk.channels)?;

    if let Some(parent) = args.out.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    std::fs::write(&args.out, wav_bytes)?;

    info!(
        "Successfully wrote audio to {:?} (Generated {} samples in {:.2?})",
        args.out,
        chunk.pcm_data.len(),
        duration
    );
    Ok(())
}

fn run_hardware() -> Result<()> {
    let hw = HardwareProbe::probe();
    println!("=== VoxForge Hardware Analysis ===");
    println!("OS:                  {}", hw.os);
    println!("Architecture:        {}", hw.arch);
    println!("CPU:                 {}", hw.cpu_brand);
    println!("Physical Cores:      {}", hw.cpu_physical_cores);
    println!("Logical Threads:     {}", hw.cpu_logical_threads);
    println!("Total System RAM:    {} MB", hw.total_memory_mb);
    println!("Available RAM:       {} MB", hw.available_memory_mb);
    println!(
        "SIMD Capabilities:   AVX: {}, AVX2: {}, AVX-512: {}, NEON: {}",
        hw.simd.avx, hw.simd.avx2, hw.simd.avx512, hw.simd.neon
    );
    println!("GPU Adapters:        {}", hw.gpus.len());
    for (i, gpu) in hw.gpus.iter().enumerate() {
        println!(
            "  [{}] {} (VRAM: {} MB) [CUDA: {}, MPS: {}, DirectML: {}]",
            i, gpu.name, gpu.vram_mb, gpu.has_cuda, gpu.has_mps, gpu.has_directml
        );
    }
    println!("---------------------------------");
    println!("Assigned Tier:       {}", hw.assigned_tier);
    println!("Recommended Engines: {}", hw.recommended_engines.join(", "));
    Ok(())
}

async fn run_engines() -> Result<()> {
    let registry = initialize_cli_registry(None, None, None).await;
    let voices = registry.list_all_voices().await?;

    println!("=== Registered Speech Engines ===");
    for engine_id in registry.list_engines().await {
        println!("- Engine ID: {}", engine_id);
    }

    println!("\n=== Available Voices (Total: {}) ===", voices.len());
    println!(
        "{:<25} {:<20} {:<10} {:<10} {:<10}",
        "Voice ID", "Name", "Engine", "Language", "Rate"
    );
    println!("{:-<75}", "");
    for v in voices {
        println!(
            "{:<25} {:<20} {:<10} {:<10} {}Hz",
            v.id, v.name, v.engine_id, v.language, v.sample_rate_hz
        );
    }
    Ok(())
}

async fn run_bench(args: BenchArgs) -> Result<()> {
    let registry = initialize_cli_registry(None, None, None).await;
    let (engine, voice) = registry.resolve_voice("mock-en-female").await?;

    println!(
        "=== Benchmark: {} (Voice: {}) ===",
        engine.name(),
        voice.name
    );
    let test_text =
        "The quick brown fox jumps over the lazy dog. Speech synthesis benchmark test sentence.";

    let mut total_duration = std::time::Duration::ZERO;
    let iters = args.iterations.max(1);

    for i in 1..=iters {
        let req = SynthesisRequest {
            text: test_text.to_string(),
            voice_id: voice.id.clone(),
            speed: 1.0,
            pitch: 0.0,
            format: AudioContainerFormat::Wav,
        };

        let start = Instant::now();
        let chunk = engine.synthesize(&req).await?;
        let elapsed = start.elapsed();
        total_duration += elapsed;

        let audio_duration_sec = chunk.pcm_data.len() as f64 / chunk.sample_rate as f64;
        let rtf = elapsed.as_secs_f64() / audio_duration_sec;

        println!(
            "Iteration #{}: Elapsed: {:.2?}, Audio Duration: {:.2}s, RTF: {:.4}",
            i, elapsed, audio_duration_sec, rtf
        );
    }

    let avg = total_duration / (iters as u32);
    println!("---------------------------------");
    println!("Average Latency: {:.2?}", avg);
    Ok(())
}

async fn run_ab_test(args: AbTestArgs) -> Result<()> {
    let registry = initialize_cli_registry(None, None, None).await;
    let runner = AbTestRunner::new(registry);

    let scenario = AbTestScenario {
        name: args.name,
        text: args.text,
        variant_a: SynthesisRequest {
            text: String::new(),
            voice_id: args.voice_a,
            speed: args.speed_a,
            pitch: args.pitch_a,
            format: AudioContainerFormat::Wav,
        },
        variant_b: SynthesisRequest {
            text: String::new(),
            voice_id: args.voice_b,
            speed: args.speed_b,
            pitch: args.pitch_b,
            format: AudioContainerFormat::Wav,
        },
    };

    println!("=== Running Automated A/B Evaluation ===");
    println!("Scenario: {}", scenario.name);
    println!("Test Text: \"{}\"", scenario.text);
    println!("Iterations: {}", args.iterations);
    println!("----------------------------------------");

    let iters = args.iterations.max(1);
    let mut last_comp = None;

    for i in 1..=iters {
        let comp = runner.run_comparison(&scenario).await?;
        if iters > 1 {
            println!(
                "[Run {}/{}] Latency A: {:.2}ms | Latency B: {:.2}ms | Faster: Variant {}",
                i, iters, comp.variant_a.latency_ms, comp.variant_b.latency_ms, comp.faster_variant
            );
        }
        last_comp = Some(comp);
    }

    let comp = last_comp.unwrap();

    println!(
        "Metric                  | Variant A ({:<18}) | Variant B ({:<18})",
        comp.variant_a.voice_id, comp.variant_b.voice_id
    );
    println!("{:-<75}", "");
    println!(
        "Engine                  | {:<30} | {:<30}",
        comp.variant_a.engine_id, comp.variant_b.engine_id
    );
    println!(
        "Latency                 | {:<28.2}ms | {:<28.2}ms",
        comp.variant_a.latency_ms, comp.variant_b.latency_ms
    );
    println!(
        "Audio Duration          | {:<29.2}s | {:<29.2}s",
        comp.variant_a.audio_duration_seconds, comp.variant_b.audio_duration_seconds
    );
    println!(
        "Real-Time Factor (RTF)  | {:<30.4} | {:<30.4}",
        comp.variant_a.realtime_factor, comp.variant_b.realtime_factor
    );
    println!(
        "Peak Amplitude (dBFS)   | {:<28.1}dB | {:<28.1}dB",
        comp.variant_a.metrics.peak_dbfs, comp.variant_b.metrics.peak_dbfs
    );
    println!(
        "RMS Loudness (dBFS)     | {:<28.1}dB | {:<28.1}dB",
        comp.variant_a.metrics.rms_dbfs, comp.variant_b.metrics.rms_dbfs
    );
    println!(
        "Clipping Samples Count  | {:<30} | {:<30}",
        comp.variant_a.metrics.clipping_samples_count,
        comp.variant_b.metrics.clipping_samples_count
    );
    println!("----------------------------------------");
    println!("Faster Variant:         Variant {}", comp.faster_variant);
    println!(
        "Recommended Variant:    Variant {}",
        comp.recommended_variant
    );
    println!("Summary:                {}", comp.summary);

    Ok(())
}

async fn run_mcp() -> Result<()> {
    let server = voxforge_mcp::McpServer::with_defaults();
    server.run_stdio().await?;
    Ok(())
}

/// Convert a detailed neural-sidecar transcript into the CLI/ASR result shape.
/// Invalid sidecar transcripts never leak partial segments or text.
fn sidecar_transcription_to_result(
    neural: &voxforge_engine::qwen3::SidecarTranscription,
    requested_language: Option<&str>,
    fallback_duration_seconds: f32,
) -> voxforge_asr::TranscriptionResult {
    let text = if neural.valid {
        neural.text.trim().to_string()
    } else {
        String::new()
    };
    let language = neural
        .detected_language
        .as_deref()
        .map(voxforge_engine::qwen3::normalize_detected_language_code)
        .or_else(|| {
            requested_language
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                .map(ToString::to_string)
        })
        .unwrap_or_else(|| "und".to_string());
    let duration_seconds = neural.duration_seconds.unwrap_or(fallback_duration_seconds);
    let mut segments = Vec::new();
    if !text.is_empty() {
        for (i, seg) in neural.segments.iter().enumerate() {
            let start_ms = (seg.start_seconds.max(0.0) * 1000.0).round() as u64;
            let end_ms = (seg.end_seconds.max(seg.start_seconds) * 1000.0).round() as u64;
            segments.push(voxforge_asr::TranscriptionSegment {
                id: i as u32,
                seek: start_ms as u32,
                start_ms,
                end_ms,
                text: seg.text.clone(),
                tokens: Vec::new(),
                temperature: 0.0,
                avg_logprob: 0.0,
                compression_ratio: 1.0,
                no_speech_prob: 0.0,
                speaker: None,
                words: Vec::new(),
            });
        }
        if segments.is_empty() {
            segments.push(voxforge_asr::TranscriptionSegment {
                id: 0,
                seek: 0,
                start_ms: 0,
                end_ms: (duration_seconds.max(0.0) * 1000.0).round().max(50.0) as u64,
                text: text.clone(),
                tokens: Vec::new(),
                temperature: 0.0,
                avg_logprob: 0.0,
                compression_ratio: 1.0,
                no_speech_prob: 0.0,
                speaker: None,
                words: Vec::new(),
            });
        }
    }
    voxforge_asr::TranscriptionResult {
        text,
        task: "transcribe".to_string(),
        language,
        duration_seconds,
        segments,
        words: Vec::new(),
    }
}

async fn run_transcribe(args: TranscribeArgs) -> Result<()> {
    if !args.input.exists() {
        anyhow::bail!("Input file '{}' does not exist", args.input.display());
    }

    let requested_language = args
        .language
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("AUTO");
    if !voxforge_engine::qwen3::is_valid_language_code(requested_language) {
        anyhow::bail!(
            "Invalid language '{}': expected a BCP-47 code (e.g. en-US, ml-IN) or AUTO",
            requested_language
        );
    }
    let language_opt = (!requested_language.is_empty()
        && !requested_language.eq_ignore_ascii_case("AUTO"))
    .then(|| requested_language.to_string());

    let raw_bytes = std::fs::read(&args.input)?;
    let (pcm, sample_rate) = if let Some(ext) = args.input.extension().and_then(|s| s.to_str()) {
        let ext_lower = ext.to_lowercase();
        if ext_lower == "mp4" || ext_lower == "mkv" || ext_lower == "mov" || ext_lower == "webm" {
            let (pcm, _, _) =
                voxforge_audio::MediaProcessor::extract_audio_to_pcm(&args.input, 16000)
                    .map_err(|e| anyhow::anyhow!("Failed extracting audio from video: {e}"))?;
            (pcm, 16000u32)
        } else {
            let (pcm, sr, _) = WavEncoder::decode_wav_to_pcm16(&raw_bytes)?;
            (pcm, sr)
        }
    } else {
        let (pcm, sr, _) = WavEncoder::decode_wav_to_pcm16(&raw_bytes)?;
        (pcm, sr)
    };

    let start = Instant::now();
    let format_lower = args.format.to_lowercase();
    let sidecar_eligible = match args.model.as_deref() {
        None => true,
        Some(m) => matches!(
            m.to_ascii_lowercase().as_str(),
            "whisper-base" | "whisper-small" | "neural-sidecar"
        ),
    };
    let mut result: Option<voxforge_asr::TranscriptionResult> = None;
    if sidecar_eligible {
        let encoded = voxforge_engine::base64::encode(&raw_bytes);
        if let Some(neural) = voxforge_engine::qwen3::transcribe_via_sidecar_detailed(
            &encoded,
            language_opt.as_deref(),
        )
        .await
        {
            let fallback_duration = pcm.len() as f32 / sample_rate.max(1) as f32;
            result = Some(sidecar_transcription_to_result(
                &neural,
                language_opt.as_deref(),
                fallback_duration,
            ));
            info!(
                "Transcribing '{}' using neural sidecar",
                args.input.display()
            );
        }
    }

    let result = if let Some(r) = result {
        r
    } else {
        let registry = voxforge_asr::AsrRegistry::with_defaults();
        let engine = if let Some(ref m) = args.model {
            registry
                .get(m)
                .await
                .ok_or_else(|| anyhow::anyhow!("ASR engine '{m}' not found in registry"))?
        } else {
            registry
                .default_engine()
                .await
                .ok_or_else(|| anyhow::anyhow!("No default ASR engine available"))?
        };

        info!(
            "Transcribing '{}' using engine '{}'",
            args.input.display(),
            engine.info().name
        );
        let opts = voxforge_asr::TranscriptionOptions {
            language: language_opt,
            word_timestamps: format_lower == "srt"
                || format_lower == "vtt"
                || format_lower == "json",
            response_format: format_lower.clone(),
            ..Default::default()
        };
        engine
            .transcribe(&pcm, sample_rate, &opts)
            .await
            .map_err(|e| anyhow::anyhow!("Transcription failed: {e}"))?
    };
    let elapsed = start.elapsed();

    let output_str = match args.format.to_lowercase().as_str() {
        "srt" => result.to_srt(),
        "vtt" => result.to_vtt(),
        "json" => serde_json::to_string_pretty(&result)?,
        _ => result.text.clone(),
    };

    if let Some(ref out_path) = args.out {
        if let Some(parent) = out_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    anyhow::anyhow!(
                        "could not create output directory '{}': {e}",
                        parent.display()
                    )
                })?;
            }
        }
        std::fs::write(out_path, &output_str)?;
        info!(
            "Transcription saved to {:?} in {:.2?} (Audio duration: {:.2}s)",
            out_path, elapsed, result.duration_seconds
        );
    } else {
        println!("{output_str}");
    }

    Ok(())
}

async fn run_clone(args: CloneArgs) -> Result<()> {
    if !args.audio.exists() {
        anyhow::bail!(
            "Reference audio file '{}' does not exist",
            args.audio.display()
        );
    }

    let bytes = std::fs::read(&args.audio)?;
    let hex_encoded = hex::encode(&bytes);

    let requested_language = args.language.trim();
    let prep = voxforge_engine::qwen3::prepare_clone_reference(
        requested_language,
        args.transcript.as_deref(),
        Some(hex_encoded.as_str()),
    )
    .await;

    let gender = match args.gender.to_lowercase().as_str() {
        "male" => voxforge_core::models::Gender::Male,
        "female" => voxforge_core::models::Gender::Female,
        _ => voxforge_core::models::Gender::Neutral,
    };

    let mut metadata = std::collections::HashMap::new();
    metadata.insert("language_source".to_string(), prep.language_source);
    if let Some(transcript_source) = prep.transcript_source {
        metadata.insert("reference_transcript_source".to_string(), transcript_source);
    }
    if let Some(probability) = prep.language_probability {
        metadata.insert(
            "detected_language_probability".to_string(),
            format!("{probability:.3}"),
        );
    }
    let req = voxforge_core::models::CloneVoiceRequest {
        name: args.name.clone(),
        engine_id: "qwen3-tts".to_string(),
        reference_audio_base64: Some(hex_encoded),
        reference_audio_path: Some(args.audio.to_string_lossy().to_string()),
        reference_audio_url: None,
        reference_transcript: prep.transcript,
        additional_reference_audio_base64: vec![],
        language: prep.language,
        description: Some(format!("Cloned voice profile for {}", args.name)),
        gender: Some(gender),
        metadata,
        allow_tone_match: args.tone_match,
    };

    let engine = Qwen3TtsEngine::default();
    let profile = engine
        .clone_voice(&req)
        .await
        .map_err(|e| anyhow::anyhow!("Voice cloning failed: {e}"))?;

    let json = serde_json::to_string_pretty(&profile)?;
    if let Some(parent) = args.out.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| {
                anyhow::anyhow!(
                    "could not create output directory '{}': {e}",
                    parent.display()
                )
            })?;
        }
    }
    std::fs::write(&args.out, json)?;

    info!(
        "Voice profile '{}' created successfully with 512-dim embedding saved to {:?}",
        args.name, args.out
    );
    Ok(())
}

fn parse_model_type_filter(filter: Option<&str>) -> Result<Option<voxforge_catalog::ModelType>> {
    let Some(raw) = filter else {
        return Ok(None);
    };
    let model_type = match raw.trim().to_ascii_lowercase().as_str() {
        "tts" => voxforge_catalog::ModelType::Tts,
        "asr" => voxforge_catalog::ModelType::Asr,
        "vad" => voxforge_catalog::ModelType::Vad,
        "diarizer" | "diar" => voxforge_catalog::ModelType::Diarizer,
        other => anyhow::bail!(
            "Unknown model type filter '{other}'. Valid values: tts, asr, vad, diarizer"
        ),
    };
    Ok(Some(model_type))
}

async fn run_models(args: ModelsArgs) -> Result<()> {
    let catalog = voxforge_catalog::ModelCatalogStore::with_curated_models();
    let hardware = HardwareProbe::probe();

    match args.command {
        ModelsCommands::List {
            filter,
            installed_only,
        } => {
            let filter_type = parse_model_type_filter(filter.as_deref())?;

            let items = catalog.list(filter_type, installed_only).await;
            println!(
                "=== VoxForge Model Catalogue (Host RAM: {}MB) ===",
                hardware.total_memory_mb
            );
            println!(
                "{:<24} | {:<8} | {:<12} | {:<10} | {:<8} | Name",
                "ID", "Type", "Status", "Size", "Min RAM"
            );
            println!("{:-<95}", "");
            for item in items {
                let status_str = match item.status {
                    voxforge_catalog::ModelStatus::Installed => "INSTALLED",
                    voxforge_catalog::ModelStatus::Downloading => "DOWNLOADING",
                    voxforge_catalog::ModelStatus::Available => "AVAILABLE",
                    voxforge_catalog::ModelStatus::Error => "ERROR",
                };
                let size_mb = item.size_bytes / (1024 * 1024);
                let type_str = match item.model_type {
                    voxforge_catalog::ModelType::Tts => "TTS",
                    voxforge_catalog::ModelType::Asr => "ASR",
                    voxforge_catalog::ModelType::Vad => "VAD",
                    voxforge_catalog::ModelType::Diarizer => "DIAR",
                };
                println!(
                    "{:<24} | {:<8} | {:<12} | {:>7}MB | {:>5}MB | {}",
                    item.id, type_str, status_str, size_mb, item.min_ram_mb, item.name
                );
            }
        }
        ModelsCommands::Install {
            id,
            acknowledge_license,
        } => {
            if !acknowledge_license {
                if let Some(item) = catalog.get(&id).await {
                    if item.requires_license_acknowledgment() {
                        let license_label = if item.license.trim().is_empty() {
                            "no license declared"
                        } else {
                            item.license.as_str()
                        };
                        let link = if item.license_url.trim().is_empty() {
                            String::new()
                        } else {
                            format!(" See {} for upstream terms.", item.license_url)
                        };
                        anyhow::bail!(
                            "License acknowledgment required for model '{}' (terms: {license_label}). Re-run with --acknowledge-license to confirm you will comply with the upstream license.{link}",
                            item.id
                        );
                    }
                }
            }
            info!(
                "Initiating download and installation for model package '{}'...",
                id
            );
            match catalog.install(&id, &hardware).await {
                Ok(installed) => {
                    info!(
                        "Successfully installed model '{}' at {:?}",
                        installed.id, installed.local_path
                    );
                }
                Err(e) => {
                    anyhow::bail!("Model installation failed: {e}");
                }
            }
        }
    }
    Ok(())
}

async fn run_update(args: UpdateArgs) -> Result<()> {
    let status = voxforge_api::routes::system::check_for_updates(true).await;
    println!("VoxForge Software Updater");
    println!("  Installed:  v{}", status.current_version);
    println!(
        "  Latest:     v{} ({})",
        status.latest_version.as_deref().unwrap_or("unknown"),
        status.check_status
    );
    println!(
        "  Platform:   {}/{} ({})",
        status.platform, status.arch, status.install_mode
    );

    if let Some(ref err) = status.error {
        anyhow::bail!("Update check failed: {err}");
    }

    if !status.update_available {
        println!("  Result:     Up to date.");
        return Ok(());
    }

    println!("  Asset:      {}", status.asset_name);
    if let Some(ref sha) = status.checksum_sha256 {
        println!("  SHA-256:    {sha}");
    }
    println!("  Release:    {}", status.release_url);

    if args.check {
        println!("  Status:     Update available. Run `voxforge update --yes` to install.");
        return Ok(());
    }

    if !status.can_self_update {
        println!("  Notice:     {}", status.update_hint);
        return Ok(());
    }

    if !args.yes {
        use std::io::{self, Write};
        print!(
            "Download, verify SHA-256, and install VoxForge v{}? [y/N]: ",
            status.latest_version.as_deref().unwrap_or("latest")
        );
        io::stdout().flush()?;
        let mut line = String::new();
        io::stdin().read_line(&mut line)?;
        if !matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
            println!("Update cancelled.");
            return Ok(());
        }
    }

    match voxforge_api::routes::system::download_verify_and_install_update().await {
        Ok(res) => {
            println!("{} (SHA-256: {})", res.message, res.sha256);
            Ok(())
        }
        Err((_, msg)) => anyhow::bail!("Self-update failed: {msg}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_cli_parse_serve_defaults() {
        let cli =
            Cli::try_parse_from(["voxforge", "serve"]).expect("Failed to parse serve command");
        match cli.command {
            Some(Commands::Serve(args)) => {
                assert_eq!(args.port, 8080);
                // `serve` now defaults to loopback: a bare non-loopback bind with
                // no API key exposed every endpoint to the network.
                assert_eq!(args.host, "127.0.0.1");
                assert!(!args.open);
                assert!(args.data_dir.is_none());
            }
            _ => panic!("Expected Serve command"),
        }
    }

    #[test]
    fn test_cli_parse_serve_data_dir_flag() {
        let cli = Cli::try_parse_from(["voxforge", "serve", "--data-dir", "/tmp/vf-custom"])
            .expect("Failed to parse serve --data-dir");
        match cli.command {
            Some(Commands::Serve(args)) => {
                assert_eq!(args.data_dir, Some(PathBuf::from("/tmp/vf-custom")));
            }
            _ => panic!("Expected Serve command"),
        }
    }

    #[test]
    fn test_cli_parse_serve_custom_flags() {
        let cli = Cli::try_parse_from([
            "voxforge",
            "serve",
            "--port",
            "3333",
            "--host",
            "127.0.0.1",
            "--open",
            "--api-key",
            "secret123",
        ])
        .expect("Failed to parse custom serve flags");

        match cli.command {
            Some(Commands::Serve(args)) => {
                assert_eq!(args.port, 3333);
                assert_eq!(args.host, "127.0.0.1");
                assert!(args.open);
                assert_eq!(args.api_key, Some("secret123".to_string()));
            }
            _ => panic!("Expected Serve command"),
        }
    }

    #[test]
    fn test_cli_parse_synth_command() {
        let cli = Cli::try_parse_from([
            "voxforge",
            "synth",
            "Greetings from test suite",
            "-v",
            "mock-voice",
            "-o",
            "custom.wav",
            "--speed",
            "1.25",
            "--pitch",
            "-2.0",
        ])
        .expect("Failed to parse synth command");

        match cli.command {
            Some(Commands::Synth(args)) => {
                assert_eq!(args.input, "Greetings from test suite");
                assert_eq!(args.voice, "mock-voice");
                assert_eq!(args.out.to_str().unwrap(), "custom.wav");
                assert_eq!(args.speed, 1.25);
                assert_eq!(args.pitch, -2.0);
            }
            _ => panic!("Expected Synth command"),
        }
    }

    #[test]
    fn test_cli_parse_hardware_and_mcp_commands() {
        let hw = Cli::try_parse_from(["voxforge", "hardware"]).unwrap();
        assert!(matches!(hw.command, Some(Commands::Hardware)));

        let mcp = Cli::try_parse_from(["voxforge", "mcp"]).unwrap();
        assert!(matches!(mcp.command, Some(Commands::Mcp)));

        let engines = Cli::try_parse_from(["voxforge", "engines"]).unwrap();
        assert!(matches!(engines.command, Some(Commands::Engines)));
    }

    #[test]
    fn test_cli_parse_ab_test_command() {
        let cli = Cli::try_parse_from([
            "voxforge",
            "ab-test",
            "--voice-a",
            "v1",
            "--voice-b",
            "v2",
            "-i",
            "3",
        ])
        .expect("Failed to parse ab-test");

        match cli.command {
            Some(Commands::AbTest(args)) => {
                assert_eq!(args.voice_a, "v1");
                assert_eq!(args.voice_b, "v2");
                assert_eq!(args.iterations, 3);
            }
            _ => panic!("Expected AbTest command"),
        }
    }

    #[test]
    fn test_cli_parse_update_command() {
        let cli = Cli::try_parse_from(["voxforge", "update", "--check", "--yes"])
            .expect("Failed to parse update command");
        match cli.command {
            Some(Commands::Update(args)) => {
                assert!(args.check);
                assert!(args.yes);
            }
            _ => panic!("Expected Update command"),
        }
    }

    #[test]
    fn test_cli_parse_invalid_flag_fails() {
        let res = Cli::try_parse_from(["voxforge", "--non-existent-flag"]);
        assert!(res.is_err());
    }

    #[tokio::test]
    async fn test_cli_registry_resolves_documented_mock_voice() {
        let registry = initialize_cli_registry(None, None, None).await;
        let (engine, voice) = registry
            .resolve_voice("mock-en-female")
            .await
            .expect("mock voice must resolve in CLI registry");
        assert_eq!(engine.id(), "mock-tts");
        assert_eq!(voice.id, "mock-en-female");
    }

    #[test]
    fn test_model_type_filter_accepts_valid_and_rejects_unknown() {
        assert!(matches!(
            parse_model_type_filter(Some("TTS")).unwrap(),
            Some(voxforge_catalog::ModelType::Tts)
        ));
        assert!(matches!(
            parse_model_type_filter(Some("asr")).unwrap(),
            Some(voxforge_catalog::ModelType::Asr)
        ));
        assert!(parse_model_type_filter(None).unwrap().is_none());
        let err = parse_model_type_filter(Some("bogus")).unwrap_err();
        assert!(err
            .to_string()
            .contains("Unknown model type filter 'bogus'"));
    }

    #[test]
    fn test_sidecar_transcription_to_result_valid_preserves_segments_and_language() {
        let neural = voxforge_engine::qwen3::SidecarTranscription {
            text: "  നമസ്കാരം  ".to_string(),
            valid: true,
            warning: None,
            detected_language: Some("ml".to_string()),
            language_probability: Some(0.93),
            duration_seconds: Some(2.5),
            segments: vec![voxforge_engine::qwen3::SidecarSegment {
                start_seconds: 0.25,
                end_seconds: 1.5,
                text: "നമസ്കാരം".to_string(),
            }],
        };
        let result = sidecar_transcription_to_result(&neural, None, 9.0);
        assert_eq!(result.text, "നമസ്കാരം");
        assert_eq!(result.language, "ml-IN");
        assert!((result.duration_seconds - 2.5).abs() < 1e-6);
        assert_eq!(result.segments.len(), 1);
        assert_eq!(result.segments[0].start_ms, 250);
        assert_eq!(result.segments[0].end_ms, 1500);
    }

    #[test]
    fn test_sidecar_transcription_to_result_invalid_drops_text_and_segments() {
        let neural = voxforge_engine::qwen3::SidecarTranscription {
            text: "bogus loop".to_string(),
            valid: false,
            warning: Some("transcript was overly repetitive".to_string()),
            detected_language: Some("en".to_string()),
            language_probability: Some(0.4),
            duration_seconds: None,
            segments: vec![voxforge_engine::qwen3::SidecarSegment {
                start_seconds: 0.0,
                end_seconds: 1.0,
                text: "bogus loop".to_string(),
            }],
        };
        let result = sidecar_transcription_to_result(&neural, Some("ml-IN"), 3.0);
        assert!(result.text.is_empty());
        assert!(result.segments.is_empty());
        assert_eq!(result.language, "en-US");
        assert!((result.duration_seconds - 3.0).abs() < 1e-6);
    }

    #[test]
    fn test_sidecar_transcription_to_result_falls_back_to_requested_language() {
        let neural = voxforge_engine::qwen3::SidecarTranscription {
            text: "hello".to_string(),
            valid: true,
            warning: None,
            detected_language: None,
            language_probability: None,
            duration_seconds: Some(1.0),
            segments: Vec::new(),
        };
        let result = sidecar_transcription_to_result(&neural, Some("en-GB"), 2.0);
        assert_eq!(result.language, "en-GB");
        assert_eq!(result.segments.len(), 1);
        assert_eq!(result.segments[0].end_ms, 1000);

        let auto_result = sidecar_transcription_to_result(&neural, Some("AUTO"), 2.0);
        assert_eq!(auto_result.language, "und");
    }
}
