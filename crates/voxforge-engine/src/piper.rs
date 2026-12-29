use async_trait::async_trait;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc as std_mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};
use voxforge_audio::wav::WavEncoder;
use voxforge_core::error::{Result, VoxForgeError};
use voxforge_core::models::{AudioChunk, Gender, Voice};

use crate::traits::{EngineCapabilities, SynthesisRequest, TtsEngine};

static WORKER_REQ_SEQ: AtomicU64 = AtomicU64::new(1);
const PIPER_WORKER_POOL_CAP: usize = 2;
const PIPER_WORKER_READ_TIMEOUT: Duration = Duration::from_secs(60);
const PIPER_STDERR_TAIL_BYTES: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
struct PiperWorkerKey {
    binary: String,
    model_path: PathBuf,
    /// Quantized `length_scale * 1000` (1000 == default speed 1.0).
    length_scale_millis: u32,
}

impl PiperWorkerKey {
    fn new(binary: &str, model_path: &Path, speed: f32) -> Self {
        let length_scale_millis = if (speed - 1.0).abs() <= 1e-3 {
            1000
        } else {
            ((1.0 / speed.clamp(0.25, 4.0)) * 1000.0).round() as u32
        };
        Self {
            binary: binary.to_string(),
            model_path: model_path.to_path_buf(),
            length_scale_millis,
        }
    }
}

struct TempWavGuard(PathBuf);

impl Drop for TempWavGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

struct PiperWorker {
    key: PiperWorkerKey,
    child: Child,
    stdin: Option<ChildStdin>,
    stdout_rx: std_mpsc::Receiver<std::io::Result<String>>,
    stderr_tail: Arc<Mutex<String>>,
}

impl PiperWorker {
    fn spawn(key: &PiperWorkerKey) -> Result<Self> {
        let mut command = Command::new(&key.binary);
        command
            .arg("--model")
            .arg(&key.model_path)
            .arg("--json-input");
        if key.length_scale_millis != 1000 {
            let length_scale = (key.length_scale_millis as f32) / 1000.0;
            command
                .arg("--length_scale")
                .arg(format!("{length_scale:.3}"));
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        info!(
            binary = %key.binary,
            model = %key.model_path.display(),
            length_scale_millis = key.length_scale_millis,
            "Starting persistent Piper worker"
        );
        let mut child = command.spawn().map_err(|e| {
            VoxForgeError::Engine(format!(
                "Failed to spawn persistent piper worker '{}': {e}",
                key.binary
            ))
        })?;
        let stdin = child.stdin.take().ok_or_else(|| {
            let _ = child.kill();
            let _ = child.wait();
            VoxForgeError::Engine("Persistent piper worker missing stdin pipe".to_string())
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            let _ = child.kill();
            let _ = child.wait();
            VoxForgeError::Engine("Persistent piper worker missing stdout pipe".to_string())
        })?;
        let stderr = child.stderr.take().ok_or_else(|| {
            let _ = child.kill();
            let _ = child.wait();
            VoxForgeError::Engine("Persistent piper worker missing stderr pipe".to_string())
        })?;

        let (stdout_tx, stdout_rx) = std_mpsc::sync_channel::<std::io::Result<String>>(16);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if stdout_tx.send(Ok(line.clone())).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = stdout_tx.send(Err(e));
                        break;
                    }
                }
            }
        });

        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let stderr_slot = Arc::clone(&stderr_tail);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut buf = [0u8; 512];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let chunk = String::from_utf8_lossy(&buf[..n]);
                let mut tail = stderr_slot.lock().unwrap_or_else(|e| e.into_inner());
                append_stderr_tail(&mut tail, &chunk);
            }
        });

        Ok(Self {
            key: key.clone(),
            child,
            stdin: Some(stdin),
            stdout_rx,
            stderr_tail,
        })
    }

    fn stderr_summary(&self) -> String {
        let tail = self.stderr_tail.lock().unwrap_or_else(|e| e.into_inner());
        let trimmed = tail.trim();
        if trimmed.is_empty() {
            "none".to_string()
        } else {
            trimmed.to_string()
        }
    }

    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn synthesize(
        &mut self,
        text: &str,
        expected_sample_rate: u32,
        timeout: Duration,
    ) -> Result<AudioChunk> {
        let seq = WORKER_REQ_SEQ.fetch_add(1, Ordering::Relaxed);
        let out_path =
            std::env::temp_dir().join(format!("voxforge-piper-{}-{seq}.wav", std::process::id()));
        let _guard = TempWavGuard(out_path.clone());

        let payload = build_piper_worker_json_line(text, &out_path)?;
        let write_result = match self.stdin.as_mut() {
            Some(stdin) => stdin
                .write_all(payload.as_bytes())
                .and_then(|()| stdin.flush()),
            None => {
                return Err(VoxForgeError::Engine(
                    "Persistent piper worker stdin closed".to_string(),
                ));
            }
        };
        if let Err(e) = write_result {
            return Err(VoxForgeError::Engine(format!(
                "Failed writing to persistent piper worker: {e} (stderr: {})",
                self.stderr_summary()
            )));
        }

        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(VoxForgeError::Engine(format!(
                    "Persistent piper worker timed out after {}s (stderr: {})",
                    timeout.as_secs(),
                    self.stderr_summary()
                )));
            }
            match self.stdout_rx.recv_timeout(remaining) {
                Ok(Ok(line)) => {
                    if worker_line_matches_output(&line, &out_path) {
                        break;
                    }
                }
                Ok(Err(e)) => {
                    return Err(VoxForgeError::Engine(format!(
                        "Failed reading response from persistent piper worker: {e} (stderr: {})",
                        self.stderr_summary()
                    )));
                }
                Err(std_mpsc::RecvTimeoutError::Timeout) => {
                    return Err(VoxForgeError::Engine(format!(
                        "Persistent piper worker timed out after {}s (stderr: {})",
                        timeout.as_secs(),
                        self.stderr_summary()
                    )));
                }
                Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(VoxForgeError::Engine(format!(
                        "Persistent piper worker exited unexpectedly (stderr: {})",
                        self.stderr_summary()
                    )));
                }
            }
        }

        let wav_bytes = std::fs::read(&out_path).map_err(|e| {
            VoxForgeError::Engine(format!(
                "Persistent piper worker did not produce WAV output: {e} (stderr: {})",
                self.stderr_summary()
            ))
        })?;
        let (pcm_data, decoded_rate, channels) = WavEncoder::decode_wav_to_pcm16(&wav_bytes)?;
        if pcm_data.is_empty() {
            return Err(VoxForgeError::Engine(
                "Persistent piper worker produced empty audio output".to_string(),
            ));
        }
        Ok(AudioChunk {
            pcm_data,
            sample_rate: if decoded_rate > 0 {
                decoded_rate
            } else {
                expected_sample_rate
            },
            channels,
            is_final: true,
        })
    }
}

impl Drop for PiperWorker {
    fn drop(&mut self) {
        // Close stdin first so Piper exits cleanly, then force-terminate if still running.
        drop(self.stdin.take());
        for _ in 0..5 {
            if matches!(self.child.try_wait(), Ok(Some(_)) | Err(_)) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn append_stderr_tail(tail: &mut String, chunk: &str) {
    tail.push_str(chunk);
    if tail.len() > PIPER_STDERR_TAIL_BYTES {
        let mut cut = tail.len() - PIPER_STDERR_TAIL_BYTES;
        while cut < tail.len() && !tail.is_char_boundary(cut) {
            cut += 1;
        }
        tail.drain(..cut);
    }
}

fn build_piper_worker_json_line(text: &str, out_path: &Path) -> Result<String> {
    let mut line = serde_json::to_string(&serde_json::json!({
        "text": text,
        "output_file": out_path.to_string_lossy(),
    }))
    .map_err(|e| VoxForgeError::Engine(format!("Failed serializing Piper JSON request: {e}")))?;
    line.push('\n');
    Ok(line)
}

fn worker_line_matches_output(line: &str, out_path: &Path) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    let expected = out_path.to_string_lossy();
    let norm_actual = trimmed.replace('\\', "/");
    let norm_expected = expected.replace('\\', "/");
    norm_actual == norm_expected
        || out_path
            .file_name()
            .and_then(|f| f.to_str())
            .is_some_and(|fname| norm_actual.ends_with(fname))
}

/// Piper local neural text-to-speech engine running ONNX models.
/// Supports a warm resident native `piper --json-input` worker, CLI fallback, and HTTP sidecars.
pub struct PiperTtsEngine {
    sample_rate: u32,
    piper_path: Option<String>,
    sidecar_url: Option<String>,
    models_dir: PathBuf,
    http_client: reqwest::Client,
    workers: Arc<Mutex<Vec<PiperWorker>>>,
}

impl Default for PiperTtsEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl PiperTtsEngine {
    pub fn new() -> Self {
        let piper_path = std::env::var("VOXFORGE_PIPER_PATH").ok().or_else(|| {
            // Check standalone native piper CLI first, then managed/system `python -m piper` module.
            if let Some(bin) = which_piper() {
                Some(bin)
            } else {
                which_python_piper().map(|py| format!("python-module:{py}"))
            }
        });

        let sidecar_url = std::env::var("VOXFORGE_PIPER_URL").ok();

        let models_dir = std::env::var("VOXFORGE_MODELS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("models"));

        Self {
            sample_rate: 22050,
            piper_path,
            sidecar_url,
            models_dir,
            http_client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .unwrap_or_else(|e| {
                    warn!(error = %e, "Failed building timed Piper HTTP client; using default");
                    reqwest::Client::default()
                }),
            workers: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn with_sidecar_url(mut self, url: impl Into<String>) -> Self {
        self.sidecar_url = Some(url.into());
        self
    }

    pub fn with_piper_path(mut self, path: impl Into<String>) -> Self {
        self.piper_path = Some(path.into());
        self
    }

    pub fn with_models_dir(mut self, dir: PathBuf) -> Self {
        self.models_dir = dir;
        self
    }

    /// Map engine voice IDs to exact Model Catalog IDs when naming differs.
    fn catalog_id_for_voice(voice_id: &str) -> &str {
        if voice_id == "en_US-lessac-medium" {
            "piper-en-lessac-medium"
        } else {
            voice_id
        }
    }

    /// Piper voices ship a companion `<model>.onnx.json` with the real output
    /// sample rate. Native Piper versions vary (16 kHz / 22.05 kHz), so reading
    /// the config avoids mislabeling audio and corrupting downstream mixing.
    fn resolve_model_sample_rate(model_path: &Path, default: u32) -> u32 {
        let mut config_os = model_path.as_os_str().to_os_string();
        config_os.push(".json");
        let config_path = PathBuf::from(config_os);
        std::fs::read_to_string(&config_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|json| {
                json.get("audio")
                    .and_then(|audio| audio.get("sample_rate"))
                    .and_then(|rate| rate.as_u64())
            })
            .filter(|rate| (8_000..=192_000).contains(rate))
            .map(|rate| rate as u32)
            .unwrap_or(default)
    }

    fn sample_rate_for_voice(&self, voice_id: &str) -> u32 {
        self.resolve_model_path(voice_id)
            .map(|path| Self::resolve_model_sample_rate(&path, self.sample_rate))
            .unwrap_or(self.sample_rate)
    }

    /// Resolve onnx model path for the given voice_id (strictly per-voice so German/French voices never silently speak English Lessac).
    fn resolve_model_path(&self, voice_id: &str) -> Option<PathBuf> {
        if !is_safe_voice_id(voice_id) {
            warn!(voice = %voice_id, "Rejecting unsafe Piper voice id");
            return None;
        }
        let mut candidates = vec![
            self.models_dir.join(format!("{voice_id}.onnx")),
            self.models_dir.join(format!("piper-{voice_id}.onnx")),
        ];
        if voice_id == "en_US-lessac-medium" || voice_id == "piper-en-lessac-medium" {
            candidates.push(self.models_dir.join("piper-en-lessac-medium.onnx"));
            candidates.push(self.models_dir.join("en_US-lessac-medium.onnx"));
        }

        for c in &candidates {
            if c.exists() {
                return Some(c.clone());
            }
        }

        None
    }

    /// Synthesize via remote HTTP sidecar (Piper or Kokoro FastAPI)
    async fn synthesize_via_http(&self, url: &str, req: &SynthesisRequest) -> Result<AudioChunk> {
        let endpoint = if url.ends_with("/v1/audio/speech") || url.ends_with("/speech") {
            url.to_string()
        } else {
            format!("{}/v1/audio/speech", url.trim_end_matches('/'))
        };

        let body = serde_json::json!({
            "model": "piper",
            "input": req.text,
            "voice": req.voice_id,
            "response_format": "wav",
            "speed": req.speed
        });

        debug!(endpoint = %endpoint, voice = %req.voice_id, "Dispatching Piper synthesis to HTTP sidecar");

        let res = self
            .http_client
            .post(&endpoint)
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                VoxForgeError::Engine(format!("Piper HTTP sidecar request failed: {e}"))
            })?;

        if !res.status().is_success() {
            let status = res.status();
            let err_text = res.text().await.unwrap_or_default();
            return Err(VoxForgeError::Engine(format!(
                "Piper HTTP sidecar returned status {status}: {err_text}"
            )));
        }

        let bytes = res.bytes().await.map_err(|e| {
            VoxForgeError::Engine(format!("Failed to read sidecar audio response: {e}"))
        })?;

        // Decode WAV response
        let (pcm_data, sample_rate, channels) = WavEncoder::decode_wav_to_pcm16(&bytes)?;

        Ok(AudioChunk {
            pcm_data,
            sample_rate,
            channels,
            is_final: true,
        })
    }

    /// Synthesize via the bounded 2-slot LRU native Piper worker pool (`--json-input`).
    fn synthesize_via_worker(
        pool: &Arc<Mutex<Vec<PiperWorker>>>,
        binary: &str,
        model_path: &Path,
        text: &str,
        sample_rate: u32,
        speed: f32,
    ) -> Result<AudioChunk> {
        let key = PiperWorkerKey::new(binary, model_path, speed);
        let mut worker = {
            let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
            let idx = guard.iter().position(|w| w.key == key);
            if let Some(i) = idx {
                let mut existing = guard.remove(i);
                if existing.is_alive() {
                    Some(existing)
                } else {
                    drop(existing);
                    None
                }
            } else {
                None
            }
        };

        let mut worker = match worker.take() {
            Some(w) => w,
            None => PiperWorker::spawn(&key)?,
        };

        let result = worker.synthesize(text, sample_rate, PIPER_WORKER_READ_TIMEOUT);
        if result.is_ok() {
            let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
            // Keep at most PIPER_WORKER_POOL_CAP warm workers (evict least-recently used at index 0).
            while guard.len() >= PIPER_WORKER_POOL_CAP {
                guard.remove(0);
            }
            guard.push(worker);
        } else {
            // Drop crashed/timed-out worker outside the lock so it terminates cleanly.
            drop(worker);
        }
        result
    }

    /// Synthesize via local CLI subprocess (`piper` binary or `python -m piper`).
    /// Synchronous Piper CLI invocation. Kept free of `&self` so callers can run
    /// it on the blocking pool (the subprocess wait blocks the calling thread).
    fn synthesize_via_cli(
        binary: &str,
        model_path: &Path,
        text: &str,
        sample_rate: u32,
        speed: f32,
    ) -> Result<AudioChunk> {
        info!(binary = %binary, model = %model_path.display(), "Executing local Piper subprocess");

        let mut cmd = if let Some(py_exe) = binary.strip_prefix("python-module:") {
            let py = if py_exe == "piper" || py_exe.is_empty() {
                "python"
            } else {
                py_exe
            };
            let mut c = Command::new(py);
            c.arg("-m").arg("piper");
            c
        } else {
            Command::new(binary)
        };
        suppress_console_window(&mut cmd);

        let mut command = cmd.arg("--model").arg(model_path).arg("--output-raw");
        if (speed - 1.0).abs() > 1e-3 {
            let length_scale = 1.0 / speed.clamp(0.25, 4.0);
            command = command
                .arg("--length_scale")
                .arg(format!("{length_scale:.3}"));
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                VoxForgeError::Engine(format!("Failed to spawn piper process '{binary}': {e}"))
            })?;

        if let Some(mut stdin) = child.stdin.take() {
            if let Err(e) = stdin.write_all(text.as_bytes()) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(VoxForgeError::Engine(format!(
                    "Failed to write text to piper stdin: {e}"
                )));
            }
            // Close stdin so Piper sees EOF and starts synthesis.
        }

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let stdout_reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut pipe) = stdout_pipe {
                let _ = std::io::Read::read_to_end(&mut pipe, &mut buf);
            }
            buf
        });
        let stderr_reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut pipe) = stderr_pipe {
                let _ = std::io::Read::read_to_end(&mut pipe, &mut buf);
            }
            buf
        });

        const PIPER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
        let deadline = std::time::Instant::now() + PIPER_TIMEOUT;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        let _ = stdout_reader.join();
                        let _ = stderr_reader.join();
                        return Err(VoxForgeError::Engine(format!(
                            "Piper process timed out after {} seconds",
                            PIPER_TIMEOUT.as_secs()
                        )));
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_reader.join();
                    let _ = stderr_reader.join();
                    return Err(VoxForgeError::Engine(format!(
                        "Failed waiting for Piper process: {e}"
                    )));
                }
            }
        };
        let raw_bytes = stdout_reader.join().unwrap_or_default();
        let stderr_bytes = stderr_reader.join().unwrap_or_default();

        if !status.success() {
            let stderr = String::from_utf8_lossy(&stderr_bytes);
            warn!(stderr = %stderr, "Piper execution exited with error");
            return Err(VoxForgeError::Engine(format!(
                "Piper execution failed: {stderr}"
            )));
        }

        if raw_bytes.len() < 2 {
            return Err(VoxForgeError::Engine(
                "Piper produced empty audio output".to_string(),
            ));
        }

        // Convert raw 16-bit little-endian bytes to Vec<i16>
        let pcm_data: Vec<i16> = raw_bytes
            .chunks_exact(2)
            .map(|chunk| i16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();

        Ok(AudioChunk {
            pcm_data,
            sample_rate,
            channels: 1,
            is_final: true,
        })
    }
}

/// Whether a Piper voice id is a bare, safe model stem (no path separators or
/// traversal segments) so it cannot escape the configured models directory.
fn is_safe_voice_id(voice_id: &str) -> bool {
    let trimmed = voice_id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed != voice_id {
        return false;
    }
    if trimmed.starts_with('.') || trimmed.contains("..") {
        return false;
    }
    trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

/// Locate the standalone native `piper` binary that lives inside a specific
/// VoxForge data directory: `<data_dir>/bin/piper/piper` or `<data_dir>/bin/piper`.
pub fn managed_piper_binary_in(data_dir: &std::path::Path) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "piper.exe" } else { "piper" };
    [
        data_dir.join("bin").join("piper").join(exe_name),
        data_dir.join("bin").join(exe_name),
    ]
    .into_iter()
    .find(|cand| cand.is_file())
}

/// The data directory this process is using, resolved the same way the server
/// resolves it at startup.
fn active_data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("VOXFORGE_DATA_DIR") {
        let p = PathBuf::from(dir.trim());
        if !p.as_os_str().is_empty() {
            return p;
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("VoxForge");
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    home.join(".voxforge")
}

/// Locate the native `piper` binary for the *active* data directory.
///
/// Deliberately scoped to one directory: searching `%APPDATA%\VoxForge` and
/// `~/.voxforge` as well made an old install count as "already installed" for a
/// server running on a different `--data-dir`, which suppressed first-run setup
/// on a brand-new data directory.
pub fn managed_piper_binary_path() -> Option<PathBuf> {
    managed_piper_binary_in(&active_data_dir())
}

fn suppress_console_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

fn which_piper() -> Option<String> {
    if let Some(managed) = managed_piper_binary_path() {
        return Some(managed.to_string_lossy().to_string());
    }

    let mut piper_cmd = Command::new("piper");
    suppress_console_window(&mut piper_cmd);
    if piper_cmd
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
    {
        return Some("piper".to_string());
    }

    let cmd = if cfg!(windows) { "where" } else { "which" };
    let mut where_cmd = Command::new(cmd);
    suppress_console_window(&mut where_cmd);
    let ok = where_cmd
        .arg("piper")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if ok {
        Some("piper".to_string())
    } else {
        None
    }
}

fn resolve_python_executable() -> String {
    if let Ok(managed) = std::env::var("VOXFORGE_MANAGED_PYTHON") {
        let trimmed = managed.trim();
        if !trimmed.is_empty() && Path::new(trimmed).exists() {
            return trimmed.to_string();
        }
    }
    if cfg!(windows) {
        "python".to_string()
    } else {
        "python3".to_string()
    }
}

fn which_python_piper() -> Option<String> {
    let py = resolve_python_executable();
    let mut cmd = Command::new(&py);
    suppress_console_window(&mut cmd);
    let ok = cmd
        .args(["-m", "piper", "--help"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if ok {
        Some(py)
    } else {
        None
    }
}

pub fn resolve_runtime_piper_binary() -> Option<String> {
    if let Ok(path) = std::env::var("VOXFORGE_PIPER_PATH") {
        if !path.trim().is_empty() {
            return Some(path);
        }
    }
    if let Some(bin) = which_piper() {
        Some(bin)
    } else {
        which_python_piper().map(|py| format!("python-module:{py}"))
    }
}

/// Detect the legacy native Piper binary's error for newer voice configs whose
/// `phoneme_id_map` contains multi-codepoint entries (e.g. diphthongs like
/// `aɪ`). Legacy Piper cannot map those tokens to a single character.
fn piper_cli_error_is_legacy_phoneme_format(message: &str) -> bool {
    message.contains("is not a single codepoint")
}

#[async_trait]
impl TtsEngine for PiperTtsEngine {
    fn id(&self) -> &'static str {
        "piper-tts"
    }

    fn name(&self) -> &'static str {
        "Piper Neural TTS (ONNX)"
    }

    fn is_local(&self) -> bool {
        true
    }

    fn capabilities(&self) -> EngineCapabilities {
        EngineCapabilities {
            cost_per_1k_chars: 0.0,
            avg_latency_ms: 60,
            quality_score: 0.88,
            languages: vec![
                "en-US".to_string(),
                "en-GB".to_string(),
                "es-ES".to_string(),
                "fr-FR".to_string(),
                "de-DE".to_string(),
            ],
            is_local: true,
            supports_cloning: false,
            supports_streaming: true,
        }
    }

    async fn voices(&self) -> Result<Vec<Voice>> {
        Ok(vec![
            Voice {
                id: "en_US-lessac-medium".to_string(),
                name: "Lessac (US Medium Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-US".to_string(),
                gender: Gender::Female,
                sample_rate_hz: self.sample_rate_for_voice("en_US-lessac-medium"),
                tags: vec![
                    "neural".to_string(),
                    "onnx".to_string(),
                    "piper".to_string(),
                    "offline".to_string(),
                ],
                description: Some(
                    "Clear natural English narration voice powered by Piper ONNX".to_string(),
                ),
            },
            Voice {
                id: "en_US-amy-medium".to_string(),
                name: "Amy (US Medium Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-US".to_string(),
                gender: Gender::Female,
                sample_rate_hz: self.sample_rate_for_voice("en_US-amy-medium"),
                tags: vec![
                    "neural".to_string(),
                    "onnx".to_string(),
                    "piper".to_string(),
                ],
                description: Some("Warm conversational US female voice".to_string()),
            },
            Voice {
                id: "en_US-danny-low".to_string(),
                name: "Danny (US Low Latency)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-US".to_string(),
                gender: Gender::Male,
                sample_rate_hz: self.sample_rate_for_voice("en_US-danny-low"),
                tags: vec![
                    "neural".to_string(),
                    "onnx".to_string(),
                    "piper".to_string(),
                    "fast".to_string(),
                ],
                description: Some(
                    "Ultra-low latency male voice for real-time applications".to_string(),
                ),
            },
            Voice {
                id: "en_GB-alan-medium".to_string(),
                name: "Alan (British English Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-GB".to_string(),
                gender: Gender::Male,
                sample_rate_hz: self.sample_rate_for_voice("en_GB-alan-medium"),
                tags: vec![
                    "neural".to_string(),
                    "onnx".to_string(),
                    "piper".to_string(),
                ],
                description: Some("British English received pronunciation voice".to_string()),
            },
            Voice {
                id: "es_ES-carlfm-x_low".to_string(),
                name: "Carlfm (Spanish Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "es-ES".to_string(),
                gender: Gender::Male,
                sample_rate_hz: self.sample_rate_for_voice("es_ES-carlfm-x_low"),
                tags: vec![
                    "neural".to_string(),
                    "onnx".to_string(),
                    "piper".to_string(),
                ],
                description: Some("European Spanish natural voice".to_string()),
            },
            Voice {
                id: "fr_FR-siwis-medium".to_string(),
                name: "Siwis (French Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "fr-FR".to_string(),
                gender: Gender::Female,
                sample_rate_hz: self.sample_rate_for_voice("fr_FR-siwis-medium"),
                tags: vec![
                    "neural".to_string(),
                    "onnx".to_string(),
                    "piper".to_string(),
                ],
                description: Some("French expressive neural voice".to_string()),
            },
            Voice {
                id: "de_DE-thorsten-medium".to_string(),
                name: "Thorsten (German Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "de-DE".to_string(),
                gender: Gender::Male,
                sample_rate_hz: self.sample_rate_for_voice("de_DE-thorsten-medium"),
                tags: vec![
                    "neural".to_string(),
                    "onnx".to_string(),
                    "piper".to_string(),
                ],
                description: Some("German standard conversational voice".to_string()),
            },
        ])
    }

    async fn synthesize(&self, req: &SynthesisRequest) -> Result<AudioChunk> {
        let mut sidecar_error: Option<VoxForgeError> = None;
        if let Some(ref url) = self.sidecar_url {
            match self.synthesize_via_http(url, req).await {
                Ok(chunk) => return Ok(chunk),
                Err(e) => {
                    warn!(error = %e, "Piper HTTP sidecar failed, trying local CLI or fallback");
                    sidecar_error = Some(e);
                }
            }
        }

        let resolved_bin = self
            .piper_path
            .clone()
            .or_else(resolve_runtime_piper_binary);
        if let Some(ref bin) = resolved_bin {
            if let Some(model_path) = self.resolve_model_path(&req.voice_id) {
                let sample_rate = Self::resolve_model_sample_rate(&model_path, self.sample_rate);
                let workers = Arc::clone(&self.workers);
                // Keep blocking subprocess I/O off the Tokio runtime.
                let run_native_or_cli = |bin: String, model_path: PathBuf| {
                    let text = req.text.clone();
                    let speed = req.speed;
                    let workers = Arc::clone(&workers);
                    async move {
                        tokio::task::spawn_blocking(move || {
                            if !bin.starts_with("python-module:") {
                                match Self::synthesize_via_worker(
                                    &workers,
                                    &bin,
                                    &model_path,
                                    &text,
                                    sample_rate,
                                    speed,
                                ) {
                                    Ok(chunk) => return Ok(chunk),
                                    Err(worker_err) => {
                                        warn!(
                                            error = %worker_err,
                                            "Persistent Piper worker failed; falling back to one-shot CLI"
                                        );
                                    }
                                }
                            }
                            Self::synthesize_via_cli(&bin, &model_path, &text, sample_rate, speed)
                        })
                        .await
                    }
                };
                match run_native_or_cli(bin.clone(), model_path.clone()).await {
                    Ok(Ok(chunk)) => return Ok(chunk),
                    Ok(Err(native_err)) => {
                        // The pinned zero-Python native Piper binary (2023.11.14)
                        // cannot load voice configs generated by piper-tts >= 1.3
                        // (they use multi-codepoint phonemes like "aɪ"). When a
                        // Python piper-tts module is available in the managed
                        // runtime, retry with it instead of failing the request.
                        let python_bin = if bin.starts_with("python-module:") {
                            None
                        } else {
                            // Probing `python -m piper --help` spawns a process;
                            // keep it off the async runtime worker.
                            match tokio::task::spawn_blocking(which_python_piper).await {
                                Ok(Some(py)) => Some(format!("python-module:{py}")),
                                Ok(None) => None,
                                Err(join_err) => {
                                    warn!(
                                        error = %join_err,
                                        "Piper Python runtime probe task failed"
                                    );
                                    None
                                }
                            }
                        };
                        if let Some(python_bin) = python_bin {
                            warn!(
                                native_error = %native_err,
                                python_bin = %python_bin,
                                voice = %req.voice_id,
                                "Native Piper CLI failed; retrying with managed Python piper-tts"
                            );
                            match run_native_or_cli(python_bin, model_path).await {
                                Ok(Ok(chunk)) => return Ok(chunk),
                                Ok(Err(python_err)) => {
                                    warn!(error = %python_err, "Piper Python module invocation failed");
                                    return Err(VoxForgeError::Engine(format!(
                                        "Piper synthesis failed with both native CLI ({native_err}) and Python piper-tts ({python_err})"
                                    )));
                                }
                                Err(join_err) => {
                                    warn!(error = %join_err, "Piper Python synthesis task failed to complete");
                                    return Err(VoxForgeError::Engine(format!(
                                        "Piper Python synthesis task failed: {join_err}"
                                    )));
                                }
                            }
                        }
                        if piper_cli_error_is_legacy_phoneme_format(&native_err.to_string()) {
                            return Err(VoxForgeError::Engine(format!(
                                "Piper native runtime is too old for voice '{}' (its config uses multi-codepoint phonemes). Install the Piper Python runtime (piper-tts >= 1.3) via Runtime Setup, or pick a legacy voice. Native error: {native_err}",
                                req.voice_id
                            )));
                        }
                        warn!(error = %native_err, "Piper CLI invocation failed");
                        return Err(native_err);
                    }
                    Err(join_err) => {
                        warn!(error = %join_err, "Piper CLI task failed to complete");
                        return Err(VoxForgeError::Engine(format!(
                            "Piper synthesis task failed: {join_err}"
                        )));
                    }
                }
            }
            let catalog_id = Self::catalog_id_for_voice(&req.voice_id);
            if let Some(err) = sidecar_error {
                return Err(err);
            }
            return Err(VoxForgeError::Engine(format!(
                "Piper model weights for '{}' are not installed locally. Download '{}' in Model Catalog.",
                req.voice_id, catalog_id
            )));
        }

        if let Some(err) = sidecar_error {
            return Err(err);
        }
        let has_model = self.resolve_model_path(&req.voice_id).is_some();
        let catalog_id = Self::catalog_id_for_voice(&req.voice_id);
        if has_model {
            Err(VoxForgeError::Engine(format!(
                "Piper runtime ('piper' CLI) is not installed locally for '{}'. Install Native Piper from Model Catalog / Hardware & Engines or start VOXFORGE_PIPER_URL.",
                req.voice_id
            )))
        } else {
            Err(VoxForgeError::Engine(format!(
                "Piper runtime and model weights for '{}' are not installed locally. Install Native Piper and download '{}' in Model Catalog.",
                req.voice_id, catalog_id
            )))
        }
    }

    async fn synthesize_stream(
        &self,
        request: &SynthesisRequest,
    ) -> Result<mpsc::Receiver<Result<AudioChunk>>> {
        let (tx, rx) = mpsc::channel(4);
        let full_chunk = self.synthesize(request).await?;

        tokio::spawn(async move {
            // 100 ms chunks scaled to the voice's real output sample rate.
            let chunk_size = ((full_chunk.sample_rate as usize) / 10).max(1);
            let mut offset = 0;
            let total = full_chunk.pcm_data.len();

            while offset < total {
                let end = (offset + chunk_size).min(total);
                let is_final = end >= total;
                let slice = full_chunk.pcm_data[offset..end].to_vec();

                let chunk = AudioChunk {
                    sample_rate: full_chunk.sample_rate,
                    channels: full_chunk.channels,
                    pcm_data: slice,
                    is_final,
                };

                if tx.send(Ok(chunk)).await.is_err() {
                    break;
                }
                offset = end;
            }
        });

        Ok(rx)
    }

    async fn health_check(&self) -> Result<bool> {
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(label: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("vf-piper-{label}-{unique}"));
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    /// A managed binary is only recognised inside the data directory that holds
    /// it; an install elsewhere must not count for this process.
    #[test]
    fn test_managed_piper_binary_is_scoped_to_one_data_dir() {
        let exe_name = if cfg!(windows) { "piper.exe" } else { "piper" };
        let root = scratch_dir("scoped");
        let with_piper = root.join("installed");
        let empty = root.join("fresh");
        std::fs::create_dir_all(with_piper.join("bin").join("piper")).unwrap();
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::write(with_piper.join("bin").join("piper").join(exe_name), b"stub").unwrap();

        let found = managed_piper_binary_in(&with_piper);
        assert_eq!(
            found.as_deref(),
            Some(
                with_piper
                    .join("bin")
                    .join("piper")
                    .join(exe_name)
                    .as_path()
            ),
            "binary inside its own data dir must be found"
        );
        assert_eq!(
            managed_piper_binary_in(&empty),
            None,
            "a pristine data dir must not inherit another install"
        );

        // The flat `<data_dir>/bin/piper` layout is used by some archive builds.
        std::fs::create_dir_all(empty.join("bin")).unwrap();
        std::fs::write(empty.join("bin").join(exe_name), b"stub").unwrap();
        assert_eq!(
            managed_piper_binary_in(&empty).as_deref(),
            Some(empty.join("bin").join(exe_name).as_path())
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_piper_engine_voices_and_capabilities() {
        let engine = PiperTtsEngine::new();
        assert_eq!(engine.id(), "piper-tts");
        assert!(engine.is_local());

        let caps = engine.capabilities();
        assert_eq!(caps.cost_per_1k_chars, 0.0);
        assert!(caps.quality_score >= 0.8);
        assert!(!caps.languages.is_empty());

        let voices = engine.voices().await.unwrap();
        assert!(voices.len() >= 5);
        assert!(voices.iter().any(|v| v.id == "en_US-lessac-medium"));
    }

    #[tokio::test]
    async fn test_piper_missing_model_error() {
        let engine = PiperTtsEngine::new();
        let req = SynthesisRequest {
            text: "Hello world from Piper ONNX engine.".to_string(),
            voice_id: "en_US-lessac-medium".to_string(),
            speed: 1.0,
            pitch: 0.0,
            format: voxforge_core::models::AudioContainerFormat::Wav,
        };

        let res = engine.synthesize(&req).await;
        assert!(
            res.is_err(),
            "Must return error when model is not installed"
        );
        let err_msg = res.unwrap_err().to_string();
        assert!(err_msg.contains("not installed locally"));
        assert!(err_msg.contains("piper-en-lessac-medium"));
    }

    #[test]
    fn test_piper_legacy_phoneme_error_detection() {
        assert!(piper_cli_error_is_legacy_phoneme_format(
            "Engine error: Piper execution failed: [error] \"aɪ\" is not a single codepoint (ids=161,)"
        ));
        assert!(!piper_cli_error_is_legacy_phoneme_format(
            "Piper process failed: No such file"
        ));
    }

    #[test]
    fn test_piper_builder_methods() {
        let engine = PiperTtsEngine::new()
            .with_sidecar_url("http://127.0.0.1:8888")
            .with_piper_path("/usr/local/bin/piper")
            .with_models_dir(PathBuf::from("/opt/piper/models"));

        assert_eq!(engine.sidecar_url.as_deref(), Some("http://127.0.0.1:8888"));
        assert_eq!(engine.piper_path.as_deref(), Some("/usr/local/bin/piper"));
        assert_eq!(engine.models_dir, PathBuf::from("/opt/piper/models"));
    }

    #[test]
    fn test_piper_resolves_sample_rate_from_onnx_json() {
        let dir = scratch_dir("samplerate");
        let model = dir.join("voice.onnx");
        std::fs::write(&model, b"stub").unwrap();
        assert_eq!(
            PiperTtsEngine::resolve_model_sample_rate(&model, 22050),
            22050
        );
        std::fs::write(
            dir.join("voice.onnx.json"),
            br#"{"audio":{"sample_rate":16000}}"#,
        )
        .unwrap();
        assert_eq!(
            PiperTtsEngine::resolve_model_sample_rate(&model, 22050),
            16000
        );
        std::fs::write(
            dir.join("voice.onnx.json"),
            br#"{"audio":{"sample_rate":0}}"#,
        )
        .unwrap();
        assert_eq!(
            PiperTtsEngine::resolve_model_sample_rate(&model, 22050),
            22050
        );
        std::fs::write(dir.join("voice.onnx.json"), b"not json").unwrap();
        assert_eq!(
            PiperTtsEngine::resolve_model_sample_rate(&model, 22050),
            22050
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_piper_voices_report_installed_model_sample_rate() {
        let dir = scratch_dir("voice-rate");
        std::fs::write(dir.join("en_US-amy-medium.onnx"), b"stub").unwrap();
        std::fs::write(
            dir.join("en_US-amy-medium.onnx.json"),
            br#"{"audio":{"sample_rate":16000}}"#,
        )
        .unwrap();
        let engine = PiperTtsEngine::new().with_models_dir(dir.clone());
        let voices = engine.voices().await.unwrap();
        let amy = voices
            .iter()
            .find(|v| v.id == "en_US-amy-medium")
            .expect("amy voice present");
        assert_eq!(amy.sample_rate_hz, 16000);
        let danny = voices
            .iter()
            .find(|v| v.id == "en_US-danny-low")
            .expect("danny voice present");
        assert_eq!(danny.sample_rate_hz, 22050);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn mock_wav(sample_rate: u32, samples: &[i16]) -> Vec<u8> {
        let data_len = (samples.len() * 2) as u32;
        let mut wav = Vec::with_capacity(44 + data_len as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for s in samples {
            wav.extend_from_slice(&s.to_le_bytes());
        }
        wav
    }

    async fn spawn_mock_http(
        status_line: &'static str,
        content_type: &'static str,
        body: Vec<u8>,
    ) -> (String, tokio::sync::oneshot::Receiver<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let mut captured = String::new();
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = vec![0u8; 16 * 1024];
                let mut req = Vec::new();
                loop {
                    let n = match socket.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    req.extend_from_slice(&buf[..n]);
                    if let Some(pos) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers_end = pos + 4;
                        let headers = String::from_utf8_lossy(&req[..headers_end]);
                        let content_len = headers
                            .lines()
                            .find_map(|line| {
                                let lower = line.to_ascii_lowercase();
                                lower
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if req.len() >= headers_end + content_len {
                            captured = String::from_utf8_lossy(
                                &req[headers_end..headers_end + content_len],
                            )
                            .to_string();
                            break;
                        }
                    }
                }
                let header = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(&body).await;
                let _ = socket.shutdown().await;
            }
            let _ = tx.send(captured);
        });
        (format!("http://{addr}"), rx)
    }

    fn http_request(text: &str, voice_id: &str) -> SynthesisRequest {
        SynthesisRequest {
            text: text.to_string(),
            voice_id: voice_id.to_string(),
            speed: 1.0,
            pitch: 0.0,
            format: voxforge_core::models::AudioContainerFormat::Wav,
        }
    }

    #[tokio::test]
    async fn test_piper_http_sidecar_contract_and_wav_decoding() {
        let wav = mock_wav(16_000, &[120, -340, 560]);
        let (url, body_rx) = spawn_mock_http("200 OK", "audio/wav", wav).await;
        let dir = scratch_dir("http-empty");
        let engine = PiperTtsEngine::new()
            .with_sidecar_url(url)
            .with_models_dir(dir.clone());
        let chunk = engine
            .synthesize(&http_request("Sidecar check.", "en_US-amy-medium"))
            .await
            .expect("HTTP sidecar WAV must decode");
        assert_eq!(chunk.sample_rate, 16_000);
        assert_eq!(chunk.channels, 1);
        assert_eq!(chunk.pcm_data, vec![120, -340, 560]);
        let captured = body_rx.await.unwrap();
        assert!(captured.contains("\"model\":\"piper\""));
        assert!(captured.contains("\"input\":\"Sidecar check.\""));
        assert!(captured.contains("\"voice\":\"en_US-amy-medium\""));
        assert!(captured.contains("\"response_format\":\"wav\""));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_piper_http_sidecar_error_is_not_masked_when_no_local_fallback() {
        let (url, _body_rx) = spawn_mock_http(
            "503 Service Unavailable",
            "application/json",
            br#"{"error":"sidecar warming up"}"#.to_vec(),
        )
        .await;
        let dir = scratch_dir("http-error");
        let engine = PiperTtsEngine::new()
            .with_sidecar_url(url)
            .with_piper_path("/nonexistent/piper")
            .with_models_dir(dir.clone());
        let err = engine
            .synthesize(&http_request("Hello", "en_US-lessac-medium"))
            .await
            .expect_err("sidecar error must surface when no local fallback exists")
            .to_string();
        assert!(
            err.contains("Piper HTTP sidecar returned status 503"),
            "unexpected error: {err}"
        );
        assert!(err.contains("sidecar warming up"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_piper_worker_key_and_json_line_helpers() {
        let model = Path::new("models/en_US-lessac-medium.onnx");
        let default_key = PiperWorkerKey::new("piper", model, 1.0);
        let near_default_key = PiperWorkerKey::new("piper", model, 1.0005);
        let fast_key = PiperWorkerKey::new("piper", model, 1.25);
        assert_eq!(default_key, near_default_key);
        assert_eq!(default_key.length_scale_millis, 1000);
        assert_eq!(fast_key.length_scale_millis, 800);
        assert_ne!(default_key, fast_key);

        let out = Path::new(r"C:\tmp dir\voxforge-piper-42-1.wav");
        let line = build_piper_worker_json_line("Line 1 \"quoted\"\nനമസ്കാരം", out).unwrap();
        assert!(line.ends_with('\n'));
        let parsed: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(parsed["text"], "Line 1 \"quoted\"\nനമസ്കാരം");
        assert_eq!(parsed["output_file"], r"C:\tmp dir\voxforge-piper-42-1.wav");
        assert!(worker_line_matches_output(
            "C:/tmp dir/voxforge-piper-42-1.wav\r\n",
            out
        ));
        assert!(worker_line_matches_output(
            r"C:\tmp dir\voxforge-piper-42-1.wav",
            out
        ));
        assert!(!worker_line_matches_output("   ", out));
        assert!(!worker_line_matches_output("unrelated output", out));
    }

    #[test]
    fn test_temp_wav_guard_removes_file_on_drop() {
        let dir = scratch_dir("guard");
        let wav = dir.join("out.wav");
        std::fs::write(&wav, b"wav").unwrap();
        assert!(wav.exists());
        {
            let _guard = TempWavGuard(wav.clone());
        }
        assert!(!wav.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_piper_worker_stderr_tail_truncates_on_utf8_boundary() {
        let mut tail = String::new();
        let unit = "അ"; // 3 bytes in UTF-8
        for _ in 0..2000 {
            append_stderr_tail(&mut tail, unit);
        }
        assert!(tail.len() <= PIPER_STDERR_TAIL_BYTES);
        assert!(tail.chars().all(|c| c == 'അ'));
    }
}
