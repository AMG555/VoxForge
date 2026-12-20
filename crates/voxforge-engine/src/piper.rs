use async_trait::async_trait;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};
use voxforge_audio::wav::WavEncoder;
use voxforge_core::error::{Result, VoxForgeError};
use voxforge_core::models::{AudioChunk, Gender, Voice};

use crate::traits::{EngineCapabilities, SynthesisRequest, TtsEngine};

/// Piper local neural text-to-speech engine running ONNX models.
/// Supports both local process invocation via `piper` binary and HTTP sidecars.
pub struct PiperTtsEngine {
    sample_rate: u32,
    piper_path: Option<String>,
    sidecar_url: Option<String>,
    models_dir: PathBuf,
    http_client: reqwest::Client,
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
                .unwrap_or_default(),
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
            stdin.write_all(text.as_bytes()).map_err(|e| {
                VoxForgeError::Engine(format!("Failed to write text to piper stdin: {e}"))
            })?;
        }

        let output = child
            .wait_with_output()
            .map_err(|e| VoxForgeError::Engine(format!("Piper process failed: {e}")))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            warn!(stderr = %stderr, "Piper execution exited with error");
            return Err(VoxForgeError::Engine(format!(
                "Piper execution failed: {stderr}"
            )));
        }

        let raw_bytes = output.stdout;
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

fn which_piper() -> Option<String> {
    if let Some(managed) = managed_piper_binary_path() {
        return Some(managed.to_string_lossy().to_string());
    }

    if Command::new("piper")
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
    let ok = Command::new(cmd)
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
    let ok = Command::new(&py)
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
                // The Piper CLI is a blocking subprocess; run it off the runtime.
                let run_cli = |bin: String, model_path: PathBuf| {
                    let text = req.text.clone();
                    let speed = req.speed;
                    async move {
                        tokio::task::spawn_blocking(move || {
                            Self::synthesize_via_cli(&bin, &model_path, &text, sample_rate, speed)
                        })
                        .await
                    }
                };
                match run_cli(bin.clone(), model_path.clone()).await {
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
                            match run_cli(python_bin, model_path).await {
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
}
