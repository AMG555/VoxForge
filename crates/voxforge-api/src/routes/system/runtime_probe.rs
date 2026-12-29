//! Embedded sidecar materialization, Python/package probing, HTTP health checks, and runtime allowlists.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::RwLock;

use super::*;

const RUNTIME_STATUS_CACHE_TTL: Duration = Duration::from_secs(20);
/// Host inspection spawns `python -c 'import torch'` (seconds on machines with
/// torch installed) and runs several CLI probes, so the result is cached briefly.
/// Install/start/stop handlers invalidate it so the setup UI still sees changes.
static RUNTIME_STATUS_CACHE: OnceLock<RwLock<Option<(Instant, RuntimeStatusResponse)>>> =
    OnceLock::new();
static RUNTIME_STATUS_PROBE_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
/// Failed managed-venv repairs are cached briefly so repeated status/health
/// polls neither re-run repair probes nor repeat the same warning log.
static VENV_REPAIR_FAILURES: OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, (Instant, String)>>,
> = OnceLock::new();
const VENV_REPAIR_RETRY_BACKOFF: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RuntimeEndpointStatus {
    pub running: bool,
    pub url: Option<String>,
    #[serde(default)]
    pub ready: bool,
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub torch_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cuda_available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub python_executable: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script_hash: Option<String>,
    #[serde(default)]
    pub device_fallback: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_fallback_reason: Option<String>,
    #[serde(default)]
    pub cloning_capable: bool,
    #[serde(default)]
    pub starting: bool,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub log_path: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub available_backends: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PythonPackagesStatus {
    pub torch: bool,
    pub whisper: bool,
    pub omnivoice: bool,
    pub kokoro: bool,
    pub piper: bool,
    pub edge_tts: bool,
    #[serde(default)]
    pub faster_whisper: bool,
    #[serde(default)]
    pub chatterbox: bool,
    #[serde(default)]
    pub kitten: bool,
    #[serde(default)]
    pub canto: bool,
    #[serde(default)]
    pub cuda_torch: bool,
    #[serde(default)]
    pub indicf5: bool,
    #[serde(default)]
    pub f5_tts: bool,
    #[serde(default)]
    pub demucs: bool,
    #[serde(default)]
    pub pocket: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeStatusResponse {
    pub rust_core_ready: bool,
    pub python_available: bool,
    pub python_executable: Option<String>,
    /// Actionable diagnostic when a managed runtime Python existed but could
    /// not be repaired/started and resolution fell back to another interpreter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub python_warning: Option<String>,
    pub sidecar_script_available: bool,
    pub sidecar_script_path: Option<String>,
    pub neural_sidecar: RuntimeEndpointStatus,
    pub kokoro_sidecar: RuntimeEndpointStatus,
    pub piper_cli_available: bool,
    pub piper_native_installed: bool,
    pub piper_binary_path: Option<String>,
    pub ffmpeg_available: bool,
    pub python_packages: PythonPackagesStatus,
    pub installed_model_files: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct StartSidecarRequest {
    pub backend: Option<String>,
    pub port: Option<u16>,
    #[serde(default, alias = "acknowledgeLicense")]
    pub acknowledge_license: Option<bool>,
    #[serde(default)]
    pub restart: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct InstallRuntimePackageRequest {
    pub package: String,
    #[serde(default, alias = "acknowledgeLicense")]
    pub acknowledge_license: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct InstallNativeRuntimeRequest {
    pub target: String,
}

pub(super) const EMBEDDED_NEURAL_SIDECAR_PY: &str =
    include_str!("../../../../../scripts/neural_sidecar.py");

pub(super) fn materialize_embedded_sidecar_to(data_dir: &Path) -> std::io::Result<PathBuf> {
    let target = data_dir.join("scripts").join("neural_sidecar.py");
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let needs_write = match std::fs::read_to_string(&target) {
        Ok(existing) => existing != EMBEDDED_NEURAL_SIDECAR_PY,
        Err(_) => true,
    };
    if needs_write {
        std::fs::write(&target, EMBEDDED_NEURAL_SIDECAR_PY)?;
    }
    Ok(target)
}

pub(crate) fn find_sidecar_script() -> Option<PathBuf> {
    // Always materialize the sidecar script embedded in this binary first so a
    // stale copy under cwd/exe ancestors or an older AppData runtime never wins
    // over the version that shipped with the running build.
    if let Ok(path) = materialize_embedded_sidecar_to(&crate::routes::setup::active_data_dir()) {
        return Some(path);
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent().map(|p| p.to_path_buf());
        for _ in 0..4 {
            if let Some(dir) = cur {
                roots.push(dir.clone());
                cur = dir.parent().map(|p| p.to_path_buf());
            }
        }
    }
    for root in roots {
        let candidate = root.join("scripts").join("neural_sidecar.py");
        if candidate.is_file() {
            return Some(candidate);
        }
        let sibling = root.join("neural_sidecar.py");
        if sibling.is_file() {
            return Some(sibling);
        }
    }
    None
}

pub(crate) fn suppress_console_window(cmd: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

pub(crate) async fn check_command_exists(cmd: &str, args: &[&str]) -> bool {
    let mut command = tokio::process::Command::new(cmd);
    suppress_console_window(&mut command);
    let future = command
        .args(args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    tokio::time::timeout(Duration::from_secs(2), future)
        .await
        .ok()
        .and_then(|r| r.ok())
        .map(|s| s.success())
        .unwrap_or(false)
}

#[derive(Debug, Clone, Default)]
pub(crate) struct PythonResolution {
    pub executable: Option<String>,
    /// Actionable diagnostic when a managed venv existed but could not be
    /// repaired/started and resolution fell back to another interpreter.
    pub warning: Option<String>,
    pub managed_venv_failed: bool,
}

pub(crate) async fn probe_python_executable_detailed() -> PythonResolution {
    let cfg = crate::routes::setup::load_desktop_config();
    let mut managed_candidates: Vec<String> = Vec::new();
    if let Ok(managed) = std::env::var("VOXFORGE_MANAGED_PYTHON") {
        let trimmed = managed.trim();
        if !trimmed.is_empty() {
            managed_candidates.push(trimmed.to_string());
        }
    }
    let cfg_venv = crate::routes::setup::venv_python_path(Path::new(&cfg.runtime_dir));
    managed_candidates.push(cfg_venv.to_string_lossy().to_string());
    let default_venv =
        crate::routes::setup::venv_python_path(&crate::routes::setup::default_runtime_dir());
    if default_venv != cfg_venv {
        managed_candidates.push(default_venv.to_string_lossy().to_string());
    }
    let mut seen = std::collections::HashSet::new();
    managed_candidates.retain(|p| seen.insert(p.to_ascii_lowercase()));

    let failures = VENV_REPAIR_FAILURES
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut managed_failure: Option<String> = None;
    for candidate in &managed_candidates {
        let path = Path::new(candidate);
        if !path.is_file() {
            continue;
        }
        if let Some(reason) = crate::routes::setup::detect_venv_repair_reason(path) {
            let key = candidate.to_ascii_lowercase();
            let mut skip_repair = false;
            if let Ok(guard) = failures.lock() {
                if let Some((at, message)) = guard.get(&key) {
                    if at.elapsed() < VENV_REPAIR_RETRY_BACKOFF {
                        managed_failure.get_or_insert_with(|| message.clone());
                        skip_repair = true;
                    }
                }
            }
            if skip_repair {
                // Avoid re-launching a broken interpreter on every status poll
                // while the repair-failure backoff is active.
                continue;
            }
            match crate::routes::setup::repair_venv_python_if_needed(path, None).await {
                Ok(Some(detail)) => {
                    if let Ok(mut guard) = failures.lock() {
                        guard.remove(&key);
                    }
                    tracing::info!(python = %candidate, detail = %detail, "Repaired managed venv Python launcher");
                }
                Ok(None) => {
                    if let Ok(mut guard) = failures.lock() {
                        guard.remove(&key);
                    }
                }
                Err(err) => {
                    tracing::warn!(python = %candidate, reason = %reason, error = %err, "Failed repairing managed venv Python");
                    let message = format!(
                        "Managed runtime Python '{candidate}' could not be repaired: {err}"
                    );
                    if let Ok(mut guard) = failures.lock() {
                        guard.insert(key, (Instant::now(), message.clone()));
                    }
                    managed_failure.get_or_insert(message);
                }
            }
        } else if let Ok(mut guard) = failures.lock() {
            guard.remove(&candidate.to_ascii_lowercase());
        }
        if check_command_exists(candidate, &["--version"]).await {
            return PythonResolution {
                executable: Some(candidate.clone()),
                warning: managed_failure,
                managed_venv_failed: false,
            };
        }
        if managed_failure.is_none() {
            let version_err = crate::routes::setup::read_python_version_detailed(candidate)
                .await
                .err()
                .unwrap_or_else(|| "interpreter did not answer --version".to_string());
            managed_failure = Some(format!(
                "Managed runtime Python '{candidate}' is present but failed to start: {version_err}. Re-run Runtime Setup to repair the managed environment."
            ));
        }
    }

    if let Some(ref custom) = cfg.custom_python {
        let trimmed = custom.trim();
        if !trimmed.is_empty()
            && Path::new(trimmed).exists()
            && check_command_exists(trimmed, &["--version"]).await
        {
            let failed = managed_failure.is_some();
            return PythonResolution {
                executable: Some(trimmed.to_string()),
                warning: managed_failure
                    .map(|w| format!("{w} Falling back to configured custom Python '{trimmed}'.")),
                managed_venv_failed: failed,
            };
        }
    }

    // The configured/default managed venv candidates were already checked (and
    // repaired when possible) above. Fall back to PATH interpreters only when
    // no managed venv exists; if one exists but is broken, surface why.
    let candidates = if cfg!(windows) {
        ["python", "py"]
    } else {
        ["python3", "python"]
    };
    for cand in candidates {
        if check_command_exists(cand, &["--version"]).await {
            let failed = managed_failure.is_some();
            let warning = managed_failure.map(|w| {
                format!(
                    "{w} Falling back to system Python '{cand}', which may be CPU-only or use different packages."
                )
            });
            return PythonResolution {
                executable: Some(cand.to_string()),
                warning,
                managed_venv_failed: failed,
            };
        }
    }
    let failed = managed_failure.is_some();
    PythonResolution {
        executable: None,
        warning: managed_failure,
        managed_venv_failed: failed,
    }
}

async fn run_python_json_probe(
    exe: &str,
    snippet: &str,
    timeout: Duration,
    label: &str,
) -> Option<Value> {
    let mut command = tokio::process::Command::new(exe);
    suppress_console_window(&mut command);
    let future = command.args(["-c", snippet]).output();
    match tokio::time::timeout(timeout, future).await {
        Ok(Ok(output)) if output.status.success() => {
            match serde_json::from_slice::<Value>(&output.stdout) {
                Ok(parsed) => Some(parsed),
                Err(err) => {
                    tracing::warn!(
                        probe = label,
                        error = %err,
                        stderr = %String::from_utf8_lossy(&output.stderr),
                        "Python runtime probe returned invalid JSON"
                    );
                    None
                }
            }
        }
        Ok(Ok(output)) => {
            tracing::warn!(
                probe = label,
                code = ?output.status.code(),
                stderr = %String::from_utf8_lossy(&output.stderr),
                "Python runtime probe exited with an error"
            );
            None
        }
        Ok(Err(err)) => {
            tracing::warn!(probe = label, error = %err, "Failed to spawn Python runtime probe");
            None
        }
        Err(_) => {
            tracing::warn!(
                probe = label,
                timeout_secs = timeout.as_secs(),
                "Python runtime probe timed out"
            );
            None
        }
    }
}

pub(crate) async fn probe_python_packages(python_exe: Option<&str>) -> PythonPackagesStatus {
    let mut status = PythonPackagesStatus {
        torch: false,
        whisper: false,
        omnivoice: false,
        kokoro: false,
        piper: false,
        edge_tts: false,
        faster_whisper: false,
        chatterbox: false,
        kitten: false,
        canto: false,
        cuda_torch: false,
        indicf5: false,
        f5_tts: false,
        demucs: false,
        pocket: false,
    };
    let Some(exe) = python_exe else {
        return status;
    };

    // Stage 1: importlib spec lookups only — fast and independent of the
    // several-second `import torch` needed to query CUDA support. Keeping the
    // two separate means a slow torch import can never report every package as
    // missing (which hid installed OmniVoice/Whisper from the UI).
    let spec_snippet = concat!(
        "import importlib.util, json; ",
        "res = {p: importlib.util.find_spec(p) is not None for p in ",
        "('torch','whisper','faster_whisper','omnivoice','kokoro','piper','edge_tts',",
        "'chatterbox','kittenml','canto_tts','transformers','f5_tts','demucs','pocket_tts',",
        "'numpy','torchaudio','soundfile','scipy','pydub','safetensors','huggingface_hub')}; ",
        "print(json.dumps(res))"
    );
    let Some(parsed) =
        run_python_json_probe(exe, spec_snippet, Duration::from_secs(8), "python_packages").await
    else {
        return status;
    };
    status.torch = parsed["torch"].as_bool().unwrap_or(false);
    status.whisper = parsed["whisper"].as_bool().unwrap_or(false);
    status.faster_whisper = parsed["faster_whisper"].as_bool().unwrap_or(false);
    status.omnivoice = parsed["omnivoice"].as_bool().unwrap_or(false);
    status.kokoro = parsed["kokoro"].as_bool().unwrap_or(false);
    status.piper = parsed["piper"].as_bool().unwrap_or(false);
    status.edge_tts = parsed["edge_tts"].as_bool().unwrap_or(false);
    status.chatterbox = parsed["chatterbox"].as_bool().unwrap_or(false);
    status.kitten = parsed["kittenml"].as_bool().unwrap_or(false);
    status.canto = parsed["canto_tts"].as_bool().unwrap_or(false);
    status.demucs = parsed["demucs"].as_bool().unwrap_or(false);
    status.pocket = parsed["pocket_tts"].as_bool().unwrap_or(false);
    status.f5_tts = parsed["f5_tts"].as_bool().unwrap_or(false);
    // IndicF5 runs the sidecar-owned inline F5/Vocos runtime over pinned data
    // files: it needs the lightweight inference stack, not transformers remote
    // code or the optional f5_tts package (which stays for legacy f5tts).
    status.indicf5 = status.torch
        && [
            "numpy",
            "torchaudio",
            "soundfile",
            "scipy",
            "pydub",
            "safetensors",
            "huggingface_hub",
        ]
        .iter()
        .all(|name| parsed[*name].as_bool().unwrap_or(false));

    // Stage 2: CUDA availability needs `import torch`, which takes seconds on
    // Windows. Give it its own generous timeout; a failure here leaves package
    // detection intact.
    if status.torch {
        let cuda_snippet =
            "import json, torch; print(json.dumps({'cuda': bool(torch.cuda.is_available())}))";
        if let Some(cuda) =
            run_python_json_probe(exe, cuda_snippet, Duration::from_secs(20), "torch_cuda").await
        {
            status.cuda_torch = cuda["cuda"].as_bool().unwrap_or(false);
        }
    }
    status
}

/// Fast package-spec probe for sidecar auto-start eligibility. Unlike
/// `probe_python_packages`, this skips the multi-second `import torch` CUDA
/// check; startup only needs to know whether OmniVoice can be imported.
pub(crate) async fn probe_python_has_omnivoice(python_exe: &str) -> bool {
    let snippet = concat!(
        "import importlib.util, json; ",
        "print(json.dumps({p: importlib.util.find_spec(p) is not None for p in ('torch','omnivoice')}))"
    );
    let Some(parsed) = run_python_json_probe(
        python_exe,
        snippet,
        Duration::from_secs(8),
        "omnivoice_spec",
    )
    .await
    else {
        return false;
    };
    parsed["torch"].as_bool().unwrap_or(false) && parsed["omnivoice"].as_bool().unwrap_or(false)
}

pub(crate) async fn probe_http_health(url: &str) -> RuntimeEndpointStatus {
    probe_http_health_timeout(url, Duration::from_millis(1500)).await
}

/// Probe a sidecar `/health` endpoint. Both 200 (ready) and 503 (process up,
/// backend failed to load) count as reachable; readiness and backend details
/// are parsed from the JSON body so the UI can tell "loading/failed" apart
/// from "not running".
pub(crate) async fn probe_http_health_timeout(
    url: &str,
    timeout: Duration,
) -> RuntimeEndpointStatus {
    let health = format!("{}/health", url.trim_end_matches('/'));
    let Ok(client) = reqwest::Client::builder().timeout(timeout).build() else {
        return RuntimeEndpointStatus::default();
    };
    let resp = match client
        .get(&health)
        .header(
            voxforge_core::sidecar_auth::SIDECAR_TOKEN_HEADER,
            voxforge_core::sidecar_auth::token(),
        )
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return RuntimeEndpointStatus::default(),
    };
    let status = resp.status();
    let ok = status.is_success();
    let unhealthy = status == reqwest::StatusCode::SERVICE_UNAVAILABLE;
    if !ok && !unhealthy {
        return RuntimeEndpointStatus::default();
    }
    let parsed = resp.json::<Value>().await.ok();
    let mut out = RuntimeEndpointStatus {
        running: true,
        url: Some(url.trim_end_matches('/').to_string()),
        ready: false,
        ..Default::default()
    };
    if let Some(v) = parsed {
        let backend = v
            .get("backend")
            .and_then(|b| b.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("none"));
        let explicit_ready = v.get("ready").and_then(|r| r.as_bool());
        out.ready = ok && explicit_ready.unwrap_or_else(|| backend.is_some()) && backend.is_some();
        out.backend = backend;
        out.device = v
            .get("device")
            .and_then(|d| d.as_str())
            .map(|s| s.to_string());
        out.device_name = v
            .get("device_name")
            .and_then(|d| d.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty());
        out.torch_version = v
            .get("torch_version")
            .and_then(|t| t.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        out.cuda_available = v.get("cuda_available").and_then(|c| c.as_bool());
        out.python_executable = v
            .get("python_executable")
            .and_then(|p| p.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        out.script_hash = v
            .get("script_hash")
            .and_then(|h| h.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        out.device_fallback_reason = v
            .get("device_fallback_reason")
            .and_then(|r| r.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        out.device_fallback = v
            .get("device_fallback")
            .and_then(|f| f.as_bool())
            .unwrap_or(false)
            || out.device_fallback_reason.is_some();
        out.cloning_capable = v
            .get("cloning_capable")
            .and_then(|c| c.as_bool())
            .unwrap_or(false);
        out.error = v
            .get("error")
            .and_then(|e| e.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(value) = v.get("available_backends") {
            if let Some(arr) = value.as_array() {
                out.available_backends = arr
                    .iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect();
            } else if let Some(map) = value.as_object() {
                out.available_backends = map
                    .iter()
                    .filter(|(_, enabled)| enabled.as_bool().unwrap_or(false))
                    .map(|(name, _)| name.clone())
                    .collect();
            }
        }
        if unhealthy && out.error.is_none() {
            out.error = Some(
                "Sidecar is running but no speech backend could be loaded. Check the sidecar log."
                    .to_string(),
            );
        }
    } else if ok {
        // Non-JSON 200 (e.g. a third-party Kokoro server) is reachable but we
        // have no backend details.
        out.ready = true;
    } else {
        out.error = Some("Sidecar reported unavailable (HTTP 503)".to_string());
    }
    out
}

pub fn resolve_sidecar_launch_args(
    backend: Option<&str>,
    port: Option<u16>,
) -> Result<(String, u16), String> {
    let chosen_backend = backend
        .map(|b| b.trim().to_ascii_lowercase())
        .filter(|b| !b.is_empty())
        .unwrap_or_else(|| "auto".to_string());
    if !matches!(
        chosen_backend.as_str(),
        "auto"
            | "omnivoice"
            | "indicf5"
            | "cosyvoice"
            | "f5tts"
            | "kokoro"
            | "chatterbox"
            | "kitten"
            | "canto"
            | "pocket"
            | "voxcpm"
            | "qwen3_tts"
    ) {
        return Err(format!(
            "Unsupported sidecar backend '{chosen_backend}'. Allowed: auto, omnivoice, indicf5, cosyvoice, f5tts, kokoro, chatterbox, kitten, canto, pocket, voxcpm, qwen3_tts."
        ));
    }

    let chosen_port = match port {
        Some(p @ (9000 | 8880 | 9880 | 8000)) => p,
        Some(other) => {
            return Err(format!(
                "Unsupported sidecar port {other}. Allowed ports: 9000, 8880, 9880, 8000."
            ))
        }
        None if chosen_backend == "kokoro" => 8880,
        None => 9000,
    };

    Ok((chosen_backend, chosen_port))
}

pub(super) fn parse_python_minor_version(text: &str) -> Option<(u32, u32)> {
    let trimmed = text.trim();
    let token = trimmed
        .split_whitespace()
        .find(|part| part.chars().next().is_some_and(|c| c.is_ascii_digit()))?;
    let mut parts = token.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next()?.parse().ok()?;
    Some((major, minor))
}

pub(super) fn check_package_python_compat(target: &str, version: (u32, u32)) -> Result<(), String> {
    let (major, minor) = version;
    if target.trim().eq_ignore_ascii_case("kokoro") && (major != 3 || !(10..=12).contains(&minor)) {
        return Err(format!(
            "Kokoro-82M requires Python 3.10–3.12, but your selected Python is {major}.{minor}. Open Runtime Setup → Offline Studio Voices to create an isolated Python 3.11 environment automatically (your system Python won't be changed)."
        ));
    }
    Ok(())
}

pub(super) fn format_runtime_install_error(
    package: &str,
    status_text: &str,
    stderr: &str,
) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .rev()
        .take(4)
        .collect();
    let summary = if lines.is_empty() {
        "No diagnostic output from pip.".to_string()
    } else {
        lines.into_iter().rev().collect::<Vec<_>>().join(" | ")
    };
    if summary.contains("Requires-Python") && package.trim().eq_ignore_ascii_case("kokoro") {
        return "Kokoro-82M requires Python 3.10–3.12. Open Runtime Setup → Offline Studio Voices to create an isolated Python 3.11 environment automatically.".to_string();
    }
    format!(
        "Could not install '{package}' ({status_text}): {summary}. Tip: Open Runtime Setup to install into an isolated Python 3.11 environment."
    )
}

pub(super) async fn probe_python_minor_version(python_exe: &str) -> Option<(u32, u32)> {
    let mut cmd = tokio::process::Command::new(python_exe);
    suppress_console_window(&mut cmd);
    let out = tokio::time::timeout(
        Duration::from_secs(5),
        cmd.args([
            "-c",
            "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}')",
        ])
        .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_python_minor_version(&String::from_utf8_lossy(&out.stdout))
}

pub fn resolve_runtime_install_packages(target: &str) -> Result<Vec<&'static str>, String> {
    match target.trim().to_ascii_lowercase().as_str() {
        "kokoro" => Ok(vec![
            "kokoro==0.9.4",
            "soundfile==0.14.0",
            "misaki[en]==0.9.4",
        ]),
        "piper" => Ok(vec!["piper-tts==1.9.2", "pathvalidate==3.3.1"]),
        "whisper" => Ok(vec!["openai-whisper==20250625", "faster-whisper==1.2.1"]),
        "chatterbox" => Ok(vec!["chatterbox-tts==0.1.7"]),
        "kitten" => Ok(vec!["kittenml==0.9.9"]),
        "canto" => Ok(vec!["canto-tts==0.1.4"]),
        "indicf5" => Ok(vec![
            "torch==2.6.0",
            "torchaudio==2.6.0",
            "soundfile==0.14.0",
            "scipy==1.15.3",
            "pydub==0.25.1",
            "safetensors==0.8.0",
            "huggingface-hub==2.7.0",
        ]),
        "demucs" => Ok(vec!["demucs==4.1.0"]),
        "pocket" => Ok(vec![
            "pocket-tts==4.0.1",
            "soundfile==0.14.0",
            "scipy==1.15.3",
        ]),
        other => Err(format!(
            "Unknown runtime package '{other}'. Allowed: kokoro, piper, whisper, chatterbox, kitten, canto, indicf5, demucs, pocket."
        )),
    }
}

/// Pinned Piper release tag. Using `releases/latest/download/...` meant the
/// installed binary could change (or be swapped) at any time with no version
/// control; a fixed tag makes the artifact stable and reviewable.
pub const PIPER_RELEASE_TAG: &str = "2023.11.14-2";

pub fn resolve_native_piper_archive_url(os: &str, arch: &str) -> Result<&'static str, String> {
    match (os, arch) {
        ("windows", "x86_64" | "aarch64") => Ok(
            "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip",
        ),
        ("linux", "x86_64") => Ok(
            "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz",
        ),
        ("linux", "aarch64") => Ok(
            "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_aarch64.tar.gz",
        ),
        ("macos", "aarch64") => Ok(
            "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_macos_aarch64.tar.gz",
        ),
        ("macos", "x86_64") => Ok(
            "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_macos_x64.tar.gz",
        ),
        _ => Err(format!(
            "No standalone native Piper archive for platform {os}/{arch}."
        )),
    }
}

/// Host allowlist for the standalone Piper binary download. Only the pinned
/// rhasspy/piper GitHub release (and GitHub's asset CDN) is trusted.
pub fn is_trusted_piper_download_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let host = parsed.host_str().unwrap_or("");
    let path = parsed.path();
    (host.eq_ignore_ascii_case("github.com")
        && path.starts_with("/rhasspy/piper/releases/download/"))
        || host.eq_ignore_ascii_case("objects.githubusercontent.com")
        || host.eq_ignore_ascii_case("release-assets.githubusercontent.com")
}

/// GET /v1/system/runtimes — inspect Python libraries, CLI tools, sidecar state, and local model files.
pub async fn get_runtime_status() -> Json<RuntimeStatusResponse> {
    let cache = RUNTIME_STATUS_CACHE.get_or_init(|| RwLock::new(None));
    if let Some(cached) = cache.read().await.as_ref() {
        if cached.0.elapsed() < RUNTIME_STATUS_CACHE_TTL {
            return Json(cached.1.clone());
        }
    }

    // Serialize cold probes so concurrent polls cannot spawn competing
    // `python -c` subprocesses; the loser re-checks the cache and returns it.
    let probe_lock = RUNTIME_STATUS_PROBE_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _probe_guard = probe_lock.lock().await;
    if let Some(cached) = cache.read().await.as_ref() {
        if cached.0.elapsed() < RUNTIME_STATUS_CACHE_TTL {
            return Json(cached.1.clone());
        }
    }

    let status = probe_runtime_status().await;
    *cache.write().await = Some((Instant::now(), status.clone()));
    Json(status)
}

/// Drop the cached host inspection so the next request re-probes. Called after
/// runtime installs and sidecar start/stop so the setup UI is never stale.
pub async fn invalidate_runtime_status_cache() {
    if let Some(cache) = RUNTIME_STATUS_CACHE.get() {
        *cache.write().await = None;
    }
}

async fn probe_runtime_status() -> RuntimeStatusResponse {
    let neural_url = std::env::var("VOXFORGE_SIDECAR_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:9000".to_string());
    let kokoro_url = std::env::var("VOXFORGE_KOKORO_URL")
        .or_else(|_| std::env::var("KOKORO_API_URL"))
        .unwrap_or_else(|_| "http://127.0.0.1:8880".to_string());

    let (python_resolution, piper_cli, ffmpeg_available, neural_sidecar, kokoro_sidecar) = tokio::join!(
        probe_python_executable_detailed(),
        check_command_exists("piper", &["--version"]),
        check_command_exists("ffmpeg", &["-version"]),
        probe_http_health(&neural_url),
        probe_http_health(&kokoro_url),
    );
    let python_executable = python_resolution.executable.clone();
    let python_warning = python_resolution.warning.clone();
    let mut neural_sidecar = neural_sidecar;
    let mut kokoro_sidecar = kokoro_sidecar;
    if !neural_sidecar.running || !neural_sidecar.ready {
        annotate_launch_state(&mut neural_sidecar, url_port(&neural_url, 9000));
    }
    if !kokoro_sidecar.running || !kokoro_sidecar.ready {
        annotate_launch_state(&mut kokoro_sidecar, url_port(&kokoro_url, 8880));
    }
    let python_packages = probe_python_packages(python_executable.as_deref()).await;
    // Honor the explicit override used by portable/isolated installs. The
    // synthesis engine already resolves VOXFORGE_PIPER_PATH; runtime telemetry
    // must report the same binary instead of claiming Piper is absent.
    let env_piper = std::env::var("VOXFORGE_PIPER_PATH")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && Path::new(s).is_file());
    let managed_piper = voxforge_engine::piper::managed_piper_binary_path();
    let piper_native_installed = managed_piper.is_some() || env_piper.is_some();
    let resolved_piper_bin = env_piper
        .or_else(|| managed_piper.map(|p| p.to_string_lossy().to_string()))
        .or_else(|| piper_cli.then(|| "piper".to_string()));
    let piper_cli_available = piper_native_installed || piper_cli || python_packages.piper;
    let script_path = find_sidecar_script();

    let models_dir = std::env::var("VOXFORGE_MODELS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("models"));
    let mut installed_model_files = Vec::new();
    if let Ok(mut entries) = tokio::fs::read_dir(&models_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            if let Ok(ft) = entry.file_type().await {
                if ft.is_file() {
                    if let Some(name) = entry.file_name().to_str() {
                        installed_model_files.push(name.to_string());
                    }
                }
            }
        }
    }
    installed_model_files.sort();

    RuntimeStatusResponse {
        rust_core_ready: true,
        python_available: python_executable.is_some(),
        python_executable,
        python_warning,
        sidecar_script_available: script_path.is_some(),
        sidecar_script_path: script_path.map(|p| p.to_string_lossy().to_string()),
        neural_sidecar,
        kokoro_sidecar,
        piper_cli_available,
        piper_native_installed,
        piper_binary_path: resolved_piper_bin,
        ffmpeg_available,
        python_packages,
        installed_model_files,
    }
}
