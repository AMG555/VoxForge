use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use axum::{extract::State, http::StatusCode, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sysinfo::Disks;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::Mutex;
use voxforge_core::error::ProblemDetails;
use voxforge_hardware::HardwareProfile;

use crate::routes::license_gate::{
    runtime_license_acknowledgment_problem, runtime_profile_license,
};
use crate::routes::system::{
    check_command_exists, probe_python_executable_detailed, probe_python_packages,
    suppress_console_window, PythonPackagesStatus,
};
use crate::state::AppState;

const MAX_LOG_LINES: usize = 250;
static UV_PYTHON_DIR_CACHE: OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
    OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopConfig {
    pub setup_completed: bool,
    pub runtime_profile: String,
    pub runtime_dir: String,
    pub custom_python: Option<String>,
    pub remote_server_url: Option<String>,
    pub telemetry_opt_in: bool,
    /// True only when the user explicitly acknowledged OmniVoice's CC-BY-NC
    /// weights during `full_cloning` setup. Gates background auto-start.
    #[serde(default)]
    pub omnivoice_license_acknowledged: bool,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            setup_completed: false,
            runtime_profile: "rust_core".to_string(),
            runtime_dir: default_runtime_dir().to_string_lossy().to_string(),
            custom_python: None,
            remote_server_url: None,
            telemetry_opt_in: false,
            omnivoice_license_acknowledged: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredPython {
    pub path: String,
    pub version: String,
    pub label: String,
    pub is_managed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeProfileSpec {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub disk_estimate_gb: f32,
    pub requires_python: bool,
    pub packages: Vec<String>,
    pub recommended: bool,
    /// True when installing this profile downloads restricted-license weights
    /// that require explicit acknowledgment (`acknowledge_license=true`).
    pub requires_license_acknowledgment: bool,
    pub license_notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetupStatusResponse {
    pub config: DesktopConfig,
    pub default_runtime_dir: String,
    pub managed_venv_python: Option<String>,
    pub managed_venv_ready: bool,
    /// Actionable diagnostic when a managed runtime Python existed but could
    /// not be repaired/started and resolution fell back to another interpreter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub python_warning: Option<String>,
    pub uv_available: bool,
    pub uv_path: Option<String>,
    pub disk_available_bytes: u64,
    pub disk_total_bytes: u64,
    pub hardware: HardwareProfile,
    pub discovered_pythons: Vec<DiscoveredPython>,
    pub installed_packages: PythonPackagesStatus,
    /// Catalog models whose weights are on disk right now.
    ///
    /// Onboarding used to decide "nothing is installed" from the Python package
    /// probe alone, so installing a native Piper model (or anything through the
    /// catalog) left the setup wizard asking to install things that were already
    /// there.
    pub installed_model_files: Vec<String>,
    /// VoxForge's own managed Piper binary is present.
    pub piper_native_installed: bool,
    pub profiles: Vec<RuntimeProfileSpec>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveSetupConfigRequest {
    pub setup_completed: Option<bool>,
    pub runtime_profile: Option<String>,
    pub runtime_dir: Option<String>,
    pub custom_python: Option<String>,
    pub remote_server_url: Option<String>,
    pub telemetry_opt_in: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProbePythonRequest {
    pub path: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TestRemoteRequest {
    pub url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StartSetupInstallRequest {
    pub profile: Option<String>,
    pub runtime_dir: Option<String>,
    pub custom_python: Option<String>,
    pub telemetry_opt_in: Option<bool>,
    #[serde(default, alias = "acknowledgeLicense")]
    pub acknowledge_license: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetupStepProgress {
    pub id: String,
    pub label: String,
    pub status: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallJobSnapshot {
    pub job_id: Option<String>,
    pub status: String,
    pub profile: String,
    pub runtime_dir: String,
    pub current_step: String,
    pub percent: u8,
    pub elapsed_secs: u64,
    pub steps: Vec<SetupStepProgress>,
    pub logs: Vec<String>,
    pub error: Option<String>,
}

struct InstallJobManager {
    snapshot: InstallJobSnapshot,
    started_at: Option<Instant>,
    cancel_requested: bool,
    active_child_pid: Option<u32>,
}

impl Default for InstallJobManager {
    fn default() -> Self {
        Self {
            snapshot: InstallJobSnapshot {
                job_id: None,
                status: "idle".to_string(),
                profile: "core_neural".to_string(),
                runtime_dir: default_runtime_dir().to_string_lossy().to_string(),
                current_step: "checking_env".to_string(),
                percent: 0,
                elapsed_secs: 0,
                steps: initial_steps(),
                logs: Vec::new(),
                error: None,
            },
            started_at: None,
            cancel_requested: false,
            active_child_pid: None,
        }
    }
}

static JOB_MANAGER: OnceLock<Mutex<InstallJobManager>> = OnceLock::new();

fn job_manager() -> &'static Mutex<InstallJobManager> {
    JOB_MANAGER.get_or_init(|| Mutex::new(InstallJobManager::default()))
}

fn initial_steps() -> Vec<SetupStepProgress> {
    vec![
        SetupStepProgress {
            id: "checking_env".to_string(),
            label: "Checking environment...".to_string(),
            status: "pending".to_string(),
            detail: None,
        },
        SetupStepProgress {
            id: "preparing_uv".to_string(),
            label: "Preparing uv (Python package manager)".to_string(),
            status: "pending".to_string(),
            detail: None,
        },
        SetupStepProgress {
            id: "creating_venv".to_string(),
            label: "Provisioning isolated Python 3.11 runtime".to_string(),
            status: "pending".to_string(),
            detail: None,
        },
        SetupStepProgress {
            id: "installing_packages".to_string(),
            label: "Installing AI speech libraries".to_string(),
            status: "pending".to_string(),
            detail: None,
        },
        SetupStepProgress {
            id: "verifying_env".to_string(),
            label: "Verifying the environment".to_string(),
            status: "pending".to_string(),
            detail: None,
        },
    ]
}

pub(crate) fn active_data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("VOXFORGE_DATA_DIR") {
        let p = PathBuf::from(dir);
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

pub fn default_runtime_dir() -> PathBuf {
    active_data_dir().join("runtime")
}

pub fn load_desktop_config_from(data_dir: &Path) -> DesktopConfig {
    let path = data_dir.join("desktop-config.json");
    let mut cfg = match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<DesktopConfig>(&raw).unwrap_or_default(),
        Err(_) => DesktopConfig::default(),
    };
    if cfg.runtime_dir.trim().is_empty() {
        cfg.runtime_dir = data_dir.join("runtime").to_string_lossy().to_string();
    }
    cfg
}

pub fn load_desktop_config() -> DesktopConfig {
    load_desktop_config_from(&active_data_dir())
}

pub fn save_desktop_config_to(data_dir: &Path, cfg: &DesktopConfig) -> Result<(), String> {
    let path = data_dir.join("desktop-config.json");
    std::fs::create_dir_all(data_dir)
        .map_err(|e| format!("Failed creating config directory: {e}"))?;
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Failed serializing desktop config: {e}"))?;
    std::fs::write(&path, json).map_err(|e| format!("Failed saving desktop config: {e}"))
}

pub fn save_desktop_config(cfg: &DesktopConfig) -> Result<(), String> {
    save_desktop_config_to(&active_data_dir(), cfg)
}

pub fn venv_python_path(runtime_dir: &Path) -> PathBuf {
    if cfg!(windows) {
        runtime_dir.join(".venv").join("Scripts").join("python.exe")
    } else {
        runtime_dir.join(".venv").join("bin").join("python")
    }
}

pub fn resolve_managed_python(cfg: &DesktopConfig) -> Option<PathBuf> {
    let venv_py = venv_python_path(Path::new(&cfg.runtime_dir));
    if venv_py.is_file() {
        return Some(venv_py);
    }
    if let Some(ref custom) = cfg.custom_python {
        let p = Path::new(custom.trim());
        if !custom.trim().is_empty() && p.exists() {
            return Some(p.to_path_buf());
        }
    }
    None
}

fn find_version_in_text(text: &str) -> Option<(u32, u32, Option<u32>)> {
    let mut token = String::new();
    let mut tokens = Vec::new();
    for ch in text.chars() {
        if ch.is_ascii_digit() || ch == '.' {
            token.push(ch);
        } else if !token.is_empty() {
            tokens.push(std::mem::take(&mut token));
        }
    }
    if !token.is_empty() {
        tokens.push(token);
    }
    for token in tokens {
        let parts: Vec<&str> = token.trim_matches('.').split('.').collect();
        if parts.len() >= 2 {
            if let (Ok(major), Ok(minor)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>()) {
                let patch = parts.get(2).and_then(|p| p.parse::<u32>().ok());
                return Some((major, minor, patch));
            }
        }
    }
    None
}

fn normalize_path_for_compare(path: &Path) -> String {
    strip_windows_verbatim_prefix(&path.to_string_lossy())
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

#[cfg(windows)]
fn path_is_reparse_point(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    std::fs::symlink_metadata(path)
        .map(|meta| meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn path_is_reparse_point(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
}

/// True when `path` itself or one of its ancestors is a junction/symlink.
/// Under Windows RedirectionTrust, junctions such as uv's
/// `cpython-X.Y-windows-x86_64-none` aliases are untraversable. Short-name
/// (8.3) aliases can make `canonicalize()` differ without any reparse point,
/// so callers must not treat a canonical-path mismatch as a junction.
fn path_has_reparse_in_chain(path: &Path) -> bool {
    if path_is_reparse_point(path) {
        return true;
    }
    // Only Windows RedirectionTrust treats ancestor junctions/symlinks as a
    // trust boundary for the interpreter. On Unix the temp/workspace root
    // itself is often behind a symlink (e.g. macOS `/var` -> `/private/var`),
    // which says nothing about the scanned interpreter.
    if !cfg!(windows) {
        return false;
    }
    let mut current = path.parent();
    while let Some(candidate) = current {
        if path_is_reparse_point(candidate) {
            return true;
        }
        current = candidate.parent();
    }
    false
}

fn parse_pyvenv_cfg(raw: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = trimmed.split_once('=') {
            map.insert(key.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    map
}

fn venv_dir_for_python(py: &Path) -> Option<&Path> {
    let scripts = py.parent()?;
    scripts.parent()
}

/// Detect a venv that was created by uv and will fail inside a Windows
/// RedirectionTrust process. The uv `python.exe` is a small trampoline with a
/// junction path baked in; CPython's own venv launcher does not have this
/// problem.
pub fn detect_venv_repair_reason(py: &Path) -> Option<String> {
    if !cfg!(windows) {
        return None;
    }
    let venv_dir = venv_dir_for_python(py)?;
    let cfg_path = venv_dir.join("pyvenv.cfg");
    let raw = std::fs::read_to_string(&cfg_path).ok()?;
    let cfg = parse_pyvenv_cfg(&raw);
    let mut reasons = Vec::new();
    if let Some(uv) = cfg.get("uv").filter(|v| !v.is_empty()) {
        reasons.push(format!("uv-created venv (uv {uv})"));
    }
    if let Some(home) = cfg.get("home").filter(|v| !v.is_empty()) {
        if path_has_reparse_in_chain(Path::new(home)) {
            reasons.push(format!("base home '{home}' is a junction/reparse point"));
        }
    }
    if cfg.contains_key("version_info") && !cfg.contains_key("version") {
        reasons.push("uv-style pyvenv.cfg".to_string());
    }
    if let Ok(meta) = std::fs::metadata(py) {
        let home_has_uv = cfg
            .get("home")
            .map(|h| h.to_ascii_lowercase().contains("\\uv\\") || h.contains("/uv/"))
            .unwrap_or(false);
        if home_has_uv && meta.len() < 64 * 1024 {
            reasons.push(format!(
                "launcher {} is a {} byte uv trampoline",
                py.display(),
                meta.len()
            ));
        }
    }
    if reasons.is_empty() {
        None
    } else {
        Some(reasons.join("; "))
    }
}

async fn uv_python_install_dirs(uv_exe: Option<&str>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(v) = std::env::var("UV_PYTHON_INSTALL_DIR") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            dirs.push(PathBuf::from(trimmed));
        }
    }
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            if !appdata.trim().is_empty() {
                dirs.push(PathBuf::from(appdata).join("uv").join("python"));
            }
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            if !local.trim().is_empty() {
                dirs.push(PathBuf::from(local).join("uv").join("python"));
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            if !xdg.trim().is_empty() {
                dirs.push(PathBuf::from(xdg).join("uv").join("python"));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() {
                dirs.push(
                    PathBuf::from(home)
                        .join(".local")
                        .join("share")
                        .join("uv")
                        .join("python"),
                );
            }
        }
    }
    if let Some(uv) = uv_exe {
        let uv_cache = UV_PYTHON_DIR_CACHE
            .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
        let cached = uv_cache
            .lock()
            .ok()
            .and_then(|guard| guard.get(uv).cloned());
        if let Some(path) = cached {
            dirs.push(PathBuf::from(path));
        } else {
            let mut cmd = tokio::process::Command::new(uv);
            suppress_console_window(&mut cmd);
            if let Ok(Ok(out)) =
                tokio::time::timeout(Duration::from_secs(3), cmd.args(["python", "dir"]).output())
                    .await
            {
                if out.status.success() {
                    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !path.is_empty() {
                        if let Ok(mut guard) = uv_cache.lock() {
                            guard.insert(uv.to_string(), path.clone());
                        }
                        dirs.push(PathBuf::from(path));
                    }
                }
            }
        }
    }
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| seen.insert(normalize_path_for_compare(d)));
    dirs
}

fn canonical_python_in_dir(dir: &Path) -> Option<PathBuf> {
    if cfg!(windows) {
        let exe = dir.join("python.exe");
        exe.is_file().then_some(exe)
    } else {
        for name in ["bin/python3", "bin/python"] {
            let exe = dir.join(name);
            if exe.is_file() {
                return Some(exe);
            }
        }
        None
    }
}

/// `(python executable, (major, minor, patch))` for a canonical CPython base install.
type CanonicalPythonBase = (PathBuf, (u32, u32, Option<u32>));

fn scan_canonical_python_bases(
    dirs: &[PathBuf],
    wanted: Option<(u32, u32)>,
) -> Vec<CanonicalPythonBase> {
    let mut found: Vec<CanonicalPythonBase> = Vec::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() || path_is_reparse_point(&path) {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !name.starts_with("cpython-") {
                continue;
            }
            let Some(version) = find_version_in_text(name) else {
                continue;
            };
            if let Some((maj, min)) = wanted {
                if version.0 != maj || version.1 != min {
                    continue;
                }
            }
            let Some(exe) = canonical_python_in_dir(&path) else {
                continue;
            };
            if cfg!(windows)
                && !path
                    .join("Lib")
                    .join("venv")
                    .join("scripts")
                    .join("nt")
                    .join("python.exe")
                    .is_file()
            {
                continue;
            }
            if !path_has_reparse_in_chain(&exe) {
                found.push((exe, version));
            }
        }
    }
    // Prefer exact/highest patch versions.
    found.sort_by_key(|a| std::cmp::Reverse(a.1));
    found.dedup_by(|a, b| normalize_path_for_compare(&a.0) == normalize_path_for_compare(&b.0));
    found
}

async fn probe_base_python_candidate(exe: &str) -> Result<PathBuf, String> {
    let mut cmd = tokio::process::Command::new(exe);
    suppress_console_window(&mut cmd);
    let out = tokio::time::timeout(
        Duration::from_secs(5),
        cmd.args([
            "-c",
            "import sys; print(getattr(sys, '_base_executable', sys.executable))",
        ])
        .output(),
    )
    .await
    .map_err(|_| format!("Timed out querying base interpreter from '{exe}'"))?
    .map_err(|e| format!("Failed to launch '{exe}': {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "'{exe}' failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    let line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .ok_or_else(|| format!("'{exe}' did not report a base interpreter path"))?;
    let path = PathBuf::from(strip_windows_verbatim_prefix(line));
    if !path.is_file() {
        return Err(format!(
            "Reported base interpreter '{}' does not exist.",
            path.display()
        ));
    }
    let resolved = std::fs::canonicalize(&path).unwrap_or(path);
    Ok(PathBuf::from(strip_windows_verbatim_prefix(
        &resolved.to_string_lossy(),
    )))
}

pub(crate) async fn read_python_version_detailed(exe: &str) -> Result<String, String> {
    let mut cmd = tokio::process::Command::new(exe);
    suppress_console_window(&mut cmd);
    let out = tokio::time::timeout(Duration::from_secs(3), cmd.arg("--version").output())
        .await
        .map_err(|_| format!("Timed out waiting for '{exe} --version' to start"))?
        .map_err(|e| format!("Failed to launch '{exe}': {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() {
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(format!(
            "'{exe} --version' exited with {}{}",
            out.status,
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            }
        ));
    }
    let ver = if stdout.is_empty() { stderr } else { stdout };
    if ver.is_empty() {
        return Err(format!("'{exe} --version' produced no output"));
    }
    Ok(ver)
}

#[cfg(windows)]
async fn resolve_repair_base_python(
    py: &Path,
    hint: Option<&str>,
    uv_exe: Option<&str>,
) -> Result<PathBuf, String> {
    let wanted = hint.and_then(find_version_in_text);
    let major_minor = wanted.map(|(a, b, _)| (a, b));

    if let Some(cfg_home) = venv_dir_for_python(py)
        .and_then(|dir| std::fs::read_to_string(dir.join("pyvenv.cfg")).ok())
        .and_then(|raw| parse_pyvenv_cfg(&raw).get("home").cloned())
    {
        let home_path = PathBuf::from(strip_windows_verbatim_prefix(&cfg_home));
        if !path_has_reparse_in_chain(&home_path) {
            let Some(version) = find_version_in_text(&cfg_home) else {
                // fall through to directory scan
                return resolve_repair_base_from_scan(py, major_minor, uv_exe, wanted).await;
            };
            let matches = major_minor
                .map(|(a, b)| version.0 == a && version.1 == b)
                .unwrap_or(true);
            if matches {
                let Some(exe) = canonical_python_in_dir(&home_path) else {
                    return resolve_repair_base_from_scan(py, major_minor, uv_exe, wanted).await;
                };
                if cfg!(windows)
                    && !home_path
                        .join("Lib")
                        .join("venv")
                        .join("scripts")
                        .join("nt")
                        .join("python.exe")
                        .is_file()
                {
                    return resolve_repair_base_from_scan(py, major_minor, uv_exe, wanted).await;
                }
                return Ok(exe);
            }
        }
    }
    resolve_repair_base_from_scan(py, major_minor, uv_exe, wanted).await
}

#[cfg(windows)]
async fn resolve_repair_base_from_scan(
    py: &Path,
    major_minor: Option<(u32, u32)>,
    uv_exe: Option<&str>,
    exact_hint: Option<(u32, u32, Option<u32>)>,
) -> Result<PathBuf, String> {
    let mut dirs = uv_python_install_dirs(uv_exe).await;
    if let Some(parent) = venv_dir_for_python(py)
        .and_then(|dir| std::fs::read_to_string(dir.join("pyvenv.cfg")).ok())
        .and_then(|raw| parse_pyvenv_cfg(&raw).get("home").cloned())
        .and_then(|h| {
            PathBuf::from(strip_windows_verbatim_prefix(&h))
                .parent()
                .map(Path::to_path_buf)
        })
    {
        dirs.push(parent);
    }
    let candidates = scan_canonical_python_bases(&dirs, major_minor);
    if let Some((exe, _)) = candidates
        .iter()
        .find(|(_, version)| {
            exact_hint
                .map(|(a, b, c)| {
                    version.0 == a && version.1 == b && (c.is_none() || version.2 == c)
                })
                .unwrap_or(true)
        })
        .or_else(|| candidates.first())
    {
        return Ok(exe.clone());
    }
    Err(format!(
        "No canonical CPython {} base interpreter was found to repair {}; install Python 3.11 or run uv python install 3.11 outside VoxForge, then retry.",
        major_minor
            .map(|(a, b)| format!("{a}.{b}"))
            .unwrap_or_else(|| "3.11".to_string()),
        py.display()
    ))
}

#[cfg(windows)]
fn apply_windows_venv_repair_sync(
    py: &Path,
    base_py: &Path,
    hint: Option<&str>,
    cfg: &std::collections::HashMap<String, String>,
) -> Result<(PathBuf, String), String> {
    let venv_dir = venv_dir_for_python(py)
        .ok_or_else(|| format!("Cannot locate venv directory for {}", py.display()))?;
    let cfg_path = venv_dir.join("pyvenv.cfg");
    let base_dir = base_py
        .parent()
        .ok_or_else(|| format!("Base Python has no parent directory: {}", base_py.display()))?;
    let launcher_src = base_dir
        .join("Lib")
        .join("venv")
        .join("scripts")
        .join("nt")
        .join("python.exe");
    if !launcher_src.is_file() {
        return Err(format!(
            "CPython venv launcher template not found at {}; cannot repair {}.",
            launcher_src.display(),
            py.display()
        ));
    }
    let launcher_w_src = launcher_src.with_file_name("pythonw.exe");
    std::fs::copy(&launcher_src, py).map_err(|e| {
        format!(
            "Failed copying CPython venv launcher {} -> {}: {e}",
            launcher_src.display(),
            py.display()
        )
    })?;
    if launcher_w_src.is_file() {
        if let Some(parent) = py.parent() {
            let target_w = parent.join("pythonw.exe");
            if let Err(e) = std::fs::copy(&launcher_w_src, &target_w) {
                return Err(format!(
                    "Failed copying CPython venv launcher {} -> {}: {e}",
                    launcher_w_src.display(),
                    target_w.display()
                ));
            }
        }
    }
    let version_text = hint
        .map(str::to_string)
        .or_else(|| {
            find_version_in_text(&base_py.to_string_lossy()).map(|(a, b, c)| match c {
                Some(c) => format!("{a}.{b}.{c}"),
                None => format!("{a}.{b}"),
            })
        })
        .unwrap_or_else(|| "3.11".to_string());
    let include_site = cfg
        .get("include-system-site-packages")
        .cloned()
        .unwrap_or_else(|| "false".to_string());
    let base_text = strip_windows_verbatim_prefix(&base_dir.to_string_lossy());
    let cfg_text = format!(
        "home = {base_text}\r\nimplementation = CPython\r\nversion = {version_text}\r\ninclude-system-site-packages = {include_site}\r\n"
    );
    std::fs::write(&cfg_path, cfg_text)
        .map_err(|e| format!("Failed writing repaired {}: {e}", cfg_path.display()))?;
    Ok((base_dir.to_path_buf(), version_text))
}

/// Replace a uv-created Windows venv launcher with CPython's own launcher and
/// repoint `pyvenv.cfg` at the real (non-junction) base interpreter. Existing
/// installed packages under `.venv/Lib/site-packages` are preserved.
pub async fn repair_venv_python_if_needed(
    py: &Path,
    uv_exe: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(reason) = detect_venv_repair_reason(py) else {
        return Ok(None);
    };
    #[cfg(not(windows))]
    {
        let _ = uv_exe;
        Err(format!(
            "Venv repair requested on unsupported platform ({reason}) for {}",
            py.display()
        ))
    }
    #[cfg(windows)]
    {
        let venv_dir = venv_dir_for_python(py)
            .ok_or_else(|| format!("Cannot locate venv directory for {}", py.display()))?;
        let cfg_path = venv_dir.join("pyvenv.cfg");
        let raw = std::fs::read_to_string(&cfg_path)
            .map_err(|e| format!("Failed reading {}: {e}", cfg_path.display()))?;
        let cfg = parse_pyvenv_cfg(&raw);
        let hint = cfg
            .get("version_info")
            .or_else(|| cfg.get("version"))
            .cloned()
            .or_else(|| {
                find_version_in_text(&raw).map(|(a, b, c)| match c {
                    Some(c) => format!("{a}.{b}.{c}"),
                    None => format!("{a}.{b}"),
                })
            });
        let base_py = resolve_repair_base_python(py, hint.as_deref(), uv_exe).await?;
        let (base_dir, _) = apply_windows_venv_repair_sync(py, &base_py, hint.as_deref(), &cfg)?;
        let py_str = py.to_string_lossy().to_string();
        match read_python_version_detailed(&py_str).await {
            Ok(version) => Ok(Some(format!(
                "repaired {reason} using canonical CPython base {} ({version})",
                base_dir.display()
            ))),
            Err(err) => Err(format!(
                "Replaced {reason} with CPython launcher for {}, but '{}' still failed: {err}",
                base_dir.display(),
                py.display()
            )),
        }
    }
}

async fn resolve_provision_base_python(
    uv_exe: Option<&str>,
    custom_python: Option<&str>,
) -> Result<PathBuf, String> {
    if let Some(custom) = custom_python.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(base) = probe_base_python_candidate(custom).await {
            append_log(format!(
                "Using requested Python base interpreter: {}",
                base.display()
            ))
            .await;
            return Ok(base);
        }
    }
    let wanted = Some((3u32, 11u32));
    let dirs = uv_python_install_dirs(uv_exe).await;
    let candidates = scan_canonical_python_bases(&dirs, wanted);
    if let Some((exe, version)) = candidates.first() {
        append_log(format!(
            "Found real CPython {}.{}{} base interpreter at {}",
            version.0,
            version.1,
            version.2.map(|p| format!(".{p}")).unwrap_or_default(),
            exe.display()
        ))
        .await;
        return Ok(exe.clone());
    }
    if let Some(uv) = uv_exe {
        append_log("No real Python 3.11 base found; running 'uv python install 3.11'...").await;
        if let Err(err) = run_logged_command(uv, &["python", "install", "3.11"], &[]).await {
            append_log(format!(
                "uv python install reported an error ({err}); scanning for a downloaded real CPython directory anyway..."
            ))
            .await;
        }
        let dirs = uv_python_install_dirs(uv_exe).await;
        let candidates = scan_canonical_python_bases(&dirs, wanted);
        if let Some((exe, version)) = candidates.first() {
            append_log(format!(
                "Using downloaded real CPython {}.{}{} base interpreter at {}",
                version.0,
                version.1,
                version.2.map(|p| format!(".{p}")).unwrap_or_default(),
                exe.display()
            ))
            .await;
            return Ok(exe.clone());
        }
    }
    let fallback_candidates: &[&str] = if cfg!(windows) {
        &["python", "python3", "py"]
    } else {
        &["python3", "python"]
    };
    for cand in fallback_candidates {
        if let Ok(base) = probe_base_python_candidate(cand).await {
            append_log(format!(
                "Falling back to system Python base interpreter at {}",
                base.display()
            ))
            .await;
            return Ok(base);
        }
    }
    Err("No usable Python base interpreter found. Install Python 3.11 (or let uv download it) and retry setup.".to_string())
}

/// Apply persisted managed Python path so all Rust engines (`Piper`, sidecars, Whisper) pick it up automatically.
pub fn apply_desktop_config_env() {
    let cfg = load_desktop_config();
    std::env::set_var("VOXFORGE_RUNTIME_DIR", &cfg.runtime_dir);
    if let Some(py) = resolve_managed_python(&cfg) {
        std::env::set_var("VOXFORGE_MANAGED_PYTHON", py);
    } else {
        std::env::remove_var("VOXFORGE_MANAGED_PYTHON");
    }
}

pub fn resolve_profile_packages(profile: &str) -> Result<Vec<&'static str>, String> {
    match profile.trim().to_ascii_lowercase().as_str() {
        "rust_core" => Ok(Vec::new()),
        "core_neural" => Ok(vec![
            "kokoro==0.9.4",
            "soundfile==0.14.0",
            "misaki[en]==0.9.4",
            "piper-tts==1.9.2",
            "pathvalidate==3.3.1",
            "openai-whisper==20250625",
            "faster-whisper==1.2.1",
        ]),
        "full_cloning" => Ok(vec![
            "torch==2.6.0",
            "torchaudio==2.6.0",
            "omnivoice==0.2.1",
            "demucs==4.1.0",
            "kokoro==0.9.4",
            "soundfile==0.14.0",
            "misaki[en]==0.9.4",
            "piper-tts==1.9.2",
            "pathvalidate==3.3.1",
            "openai-whisper==20250625",
            "faster-whisper==1.2.1",
        ]),
        other => Err(format!(
            "Unknown runtime profile '{other}'. Allowed: rust_core, core_neural, full_cloning, remote."
        )),
    }
}

fn is_torch_package_spec(pkg: &str) -> bool {
    let name = pkg
        .split(['=', '<', '>', '!', '~', '[', ' '])
        .next()
        .unwrap_or(pkg);
    matches!(name, "torch" | "torchaudio" | "torchvision")
}

pub fn split_torch_and_standard_packages<'a>(packages: &[&'a str]) -> (Vec<&'a str>, Vec<&'a str>) {
    let mut torch_pkgs = Vec::new();
    let mut standard_pkgs = Vec::new();
    for &pkg in packages {
        if is_torch_package_spec(pkg) {
            torch_pkgs.push(pkg);
        } else {
            standard_pkgs.push(pkg);
        }
    }
    (torch_pkgs, standard_pkgs)
}

async fn detect_nvidia_cuda_driver() -> bool {
    if cfg!(target_os = "macos") {
        return false;
    }
    let mut probe_cmd = tokio::process::Command::new("nvidia-smi");
    suppress_console_window(&mut probe_cmd);
    let probe = probe_cmd
        .args(["--query-gpu=name", "--format=csv,noheader"])
        .output();
    match tokio::time::timeout(Duration::from_secs(2), probe).await {
        Ok(Ok(out)) if out.status.success() => {
            !String::from_utf8_lossy(&out.stdout).trim().is_empty()
        }
        _ => false,
    }
}

pub fn runtime_profile_specs() -> Vec<RuntimeProfileSpec> {
    vec![
        RuntimeProfileSpec {
            id: "rust_core".to_string(),
            title: "Quick Start (No Setup)".to_string(),
            subtitle: "Ready immediately with no Python or downloads. Online Edge-TTS (130+ languages), studio DSP mastering, and optional Tone Match.".to_string(),
            disk_estimate_gb: 0.0,
            requires_python: false,
            packages: Vec::new(),
            recommended: false,
            requires_license_acknowledgment: false,
            license_notice: None,
        },
        RuntimeProfileSpec {
            id: "core_neural".to_string(),
            title: "Offline Studio Voices".to_string(),
            subtitle: "Isolated Python 3.11 + Kokoro-82M + Piper ONNX + Whisper ASR for offline speech.".to_string(),
            disk_estimate_gb: 1.4,
            requires_python: true,
            packages: resolve_profile_packages("core_neural")
                .unwrap_or_default()
                .into_iter()
                .map(String::from)
                .collect(),
            recommended: true,
            requires_license_acknowledgment: false,
            license_notice: None,
        },
        RuntimeProfileSpec {
            id: "full_cloning".to_string(),
            title: "Full Voice Cloning".to_string(),
            subtitle: "Everything in Offline Studio Voices plus PyTorch and OmniVoice 600+ language neural cloning. OmniVoice weights are CC-BY-NC (non-commercial) and require acknowledgment.".to_string(),
            disk_estimate_gb: 4.5,
            requires_python: true,
            packages: resolve_profile_packages("full_cloning")
                .unwrap_or_default()
                .into_iter()
                .map(String::from)
                .collect(),
            recommended: false,
            requires_license_acknowledgment: true,
            license_notice: Some(
                "Full Cloning installs omnivoice==0.2.1. OmniVoice code is Apache-2.0 but its model weights are CC-BY-NC (non-commercial); VoxForge does not bundle them, and downloading/using them is governed by upstream terms. See https://huggingface.co/k2-fsa/OmniVoice".to_string(),
            ),
        },
    ]
}

fn strip_windows_verbatim_prefix(path: &str) -> String {
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

fn normalize_path_for_mount_match(target: &Path) -> String {
    let resolved = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    strip_windows_verbatim_prefix(&resolved.to_string_lossy())
}

fn query_disk_space_for_path(target: &Path) -> (u64, u64) {
    let disks = match Disks::new_with_refreshed_list() {
        Ok(d) => d,
        Err(e) => {
            tracing::warn!(error = %e, "Failed probing disk volumes via sysinfo");
            return (0, 0);
        }
    };
    let normalized = normalize_path_for_mount_match(target);

    let mut best_match_len = 0usize;
    let mut best_avail = 0u64;
    let mut best_total = 0u64;

    for disk in &disks {
        let mount = disk.mount_point().to_string_lossy();
        let norm_lower = normalized.to_ascii_lowercase();
        let mount_lower = mount.to_ascii_lowercase();
        if norm_lower.starts_with(&mount_lower) && mount.len() >= best_match_len {
            best_match_len = mount.len();
            best_avail = disk.available_space();
            best_total = disk.total_space();
        }
    }

    (best_avail, best_total)
}

async fn find_uv_executable() -> Option<String> {
    let local_bin = active_data_dir()
        .join("bin")
        .join(if cfg!(windows) { "uv.exe" } else { "uv" });
    if local_bin.is_file() {
        let s = local_bin.to_string_lossy().to_string();
        if check_command_exists(&s, &["--version"]).await {
            return Some(s);
        }
    }
    if check_command_exists("uv", &["--version"]).await {
        return Some("uv".to_string());
    }
    None
}

/// Only allow probing files that look like a Python interpreter. The probe runs
/// the named file, so without this check the endpoint could execute any binary.
fn looks_like_python_interpreter(path: &Path) -> bool {
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return false;
    };
    let stem = stem.to_lowercase();
    stem == "py" || stem.starts_with("python")
}

/// True when the runtime directory contains a `..` component, which would let the
/// install job create/write outside the chosen directory.
fn runtime_dir_has_traversal(dir: &str) -> bool {
    Path::new(dir)
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

/// Shared validation for the install-request paths. `POST /setup/config` already
/// validated these, but `POST /setup/install` accepts them again and spawns the
/// installer directly, so it must enforce the same boundaries itself.
fn validate_install_paths(
    runtime_dir: &str,
    custom_python: Option<&str>,
) -> Result<(), (String, String, String)> {
    if runtime_dir_has_traversal(runtime_dir) {
        return Err((
            "https://www.voxforge.run.place/errors/invalid-runtime-dir".to_string(),
            "Invalid Runtime Directory".to_string(),
            "The runtime directory must not contain '..' segments.".to_string(),
        ));
    }
    if let Some(py) = custom_python {
        if runtime_dir_has_traversal(py) || !looks_like_python_interpreter(Path::new(py)) {
            return Err((
                "https://www.voxforge.run.place/errors/invalid-python-path".to_string(),
                "Invalid Python Interpreter".to_string(),
                format!(
                    "'{py}' does not look like a Python interpreter \
                     (expected python, python3 or py)."
                ),
            ));
        }
    }
    Ok(())
}

async fn read_python_version(exe: &str) -> Option<String> {
    let mut cmd = tokio::process::Command::new(exe);
    suppress_console_window(&mut cmd);
    let out = tokio::time::timeout(Duration::from_secs(2), cmd.arg("--version").output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let err_text = String::from_utf8_lossy(&out.stderr);
    let ver = if text.trim().is_empty() {
        err_text.trim()
    } else {
        text.trim()
    };
    Some(ver.to_string())
}

async fn discover_python_interpreters(runtime_dir: &Path) -> Vec<DiscoveredPython> {
    let mut found = Vec::new();
    let mut seen = std::collections::HashSet::new();

    let venv_py = venv_python_path(runtime_dir);
    let mut candidates: Vec<(String, String, bool)> = Vec::new();
    if venv_py.is_file() {
        candidates.push((
            venv_py.to_string_lossy().to_string(),
            "Managed VoxForge Runtime".to_string(),
            true,
        ));
    }

    let where_cmd = if cfg!(windows) { "where" } else { "which" };
    for name in if cfg!(windows) {
        ["python", "python3"]
    } else {
        ["python3", "python"]
    } {
        let mut cmd = tokio::process::Command::new(where_cmd);
        suppress_console_window(&mut cmd);
        if let Ok(Ok(out)) =
            tokio::time::timeout(Duration::from_secs(2), cmd.arg(name).output()).await
        {
            if out.status.success() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() && !trimmed.contains("WindowsApps") {
                        candidates.push((trimmed.to_string(), "System PATH".to_string(), false));
                    }
                }
            }
        }
    }

    for (path, label, is_managed) in candidates {
        let key = path.to_ascii_lowercase();
        if !seen.insert(key) {
            continue;
        }
        if let Some(version) = read_python_version(&path).await {
            found.push(DiscoveredPython {
                path,
                version,
                label,
                is_managed,
            });
        }
        if found.len() >= 6 {
            break;
        }
    }

    found
}

/// GET /v1/system/setup-status — full onboarding & runtime status snapshot.
pub async fn get_setup_status(State(state): State<AppState>) -> Json<SetupStatusResponse> {
    let cfg = load_desktop_config();
    let rt_dir = PathBuf::from(&cfg.runtime_dir);
    let venv_py = venv_python_path(&rt_dir);

    // Resolve (and if needed repair) the active interpreter before probing
    // packages so a broken uv trampoline never makes setup look complete while
    // silently reporting packages from a CPU-only system Python.
    let python_resolution = probe_python_executable_detailed().await;
    let active_py = python_resolution.executable.clone();
    let python_warning = python_resolution.warning.clone();
    let managed_venv_ready = if venv_py.is_file() {
        read_python_version_detailed(&venv_py.to_string_lossy())
            .await
            .is_ok()
    } else {
        false
    };
    let (uv_path, discovered_pythons) =
        tokio::join!(find_uv_executable(), discover_python_interpreters(&rt_dir),);
    let installed_packages = probe_python_packages(active_py.as_deref()).await;
    let installed_model_files = state.model_catalog.list_installed_ids().await;
    let (disk_available_bytes, disk_total_bytes) = query_disk_space_for_path(&rt_dir);

    Json(SetupStatusResponse {
        config: cfg,
        default_runtime_dir: default_runtime_dir().to_string_lossy().to_string(),
        managed_venv_python: managed_venv_ready.then(|| venv_py.to_string_lossy().to_string()),
        managed_venv_ready,
        python_warning,
        uv_available: uv_path.is_some(),
        uv_path,
        disk_available_bytes,
        disk_total_bytes,
        hardware: state.hardware_profile.clone(),
        discovered_pythons,
        installed_packages,
        installed_model_files,
        piper_native_installed: voxforge_engine::piper::managed_piper_binary_path().is_some(),
        profiles: runtime_profile_specs(),
    })
}

/// POST /v1/system/setup/config — persist desktop setup configuration.
pub async fn save_setup_config_handler(
    Json(req): Json<SaveSetupConfigRequest>,
) -> Result<Json<DesktopConfig>, (StatusCode, Json<ProblemDetails>)> {
    let mut cfg = load_desktop_config();

    if let Some(profile) = req.runtime_profile {
        let trimmed = profile.trim().to_ascii_lowercase();
        if trimmed != "remote" {
            resolve_profile_packages(&trimmed).map_err(|detail| {
                (
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type:
                            "https://www.voxforge.run.place/errors/invalid-runtime-profile"
                                .to_string(),
                        title: "Invalid Runtime Profile".to_string(),
                        status: 400,
                        detail,
                        instance: "/v1/system/setup/config".to_string(),
                    }),
                )
            })?;
        }
        cfg.runtime_profile = trimmed;
    }

    if let Some(dir) = req.runtime_dir {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            // This path is later created and written into (venv, pip install), so
            // refuse a traversal component instead of persisting a config that
            // would let the install job write outside the chosen directory.
            if runtime_dir_has_traversal(trimmed) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/invalid-runtime-dir"
                            .to_string(),
                        title: "Invalid Runtime Directory".to_string(),
                        status: 400,
                        detail: "The runtime directory must not contain '..' segments.".to_string(),
                        instance: "/v1/system/setup/config".to_string(),
                    }),
                ));
            }
            cfg.runtime_dir = trimmed.to_string();
        }
    }

    if let Some(py) = req.custom_python {
        let trimmed = py.trim();
        cfg.custom_python = if trimmed.is_empty() {
            None
        } else {
            // This value is later executed as an interpreter, so refuse a path
            // that cannot be an interpreter instead of persisting a config that
            // will fail (or run something unintended) at install time.
            if !looks_like_python_interpreter(Path::new(trimmed)) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/invalid-python-path"
                            .to_string(),
                        title: "Invalid Python Interpreter".to_string(),
                        status: 400,
                        detail: format!(
                            "'{trimmed}' does not look like a Python interpreter \
                             (expected python, python3 or py)."
                        ),
                        instance: "/v1/system/setup/config".to_string(),
                    }),
                ));
            }
            Some(trimmed.to_string())
        };
    }

    if let Some(remote) = req.remote_server_url {
        let trimmed = remote.trim();
        cfg.remote_server_url = if trimmed.is_empty() {
            None
        } else {
            let parsed = reqwest::Url::parse(trimmed).ok();
            let valid = trimmed.len() <= 2048
                && !trimmed.chars().any(char::is_control)
                && parsed
                    .as_ref()
                    .is_some_and(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some());
            if !valid {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/invalid-url"
                            .to_string(),
                        title: "Invalid Remote Server URL".to_string(),
                        status: 400,
                        detail: "Enter a valid http:// or https:// VoxForge server URL."
                            .to_string(),
                        instance: "/v1/system/setup/config".to_string(),
                    }),
                ));
            }
            Some(trimmed.trim_end_matches('/').to_string())
        };
    }

    if let Some(done) = req.setup_completed {
        cfg.setup_completed = done;
    }

    if let Some(telemetry) = req.telemetry_opt_in {
        cfg.telemetry_opt_in = telemetry;
    }

    save_desktop_config(&cfg).map_err(|detail| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/config-save-failed"
                    .to_string(),
                title: "Failed Saving Config".to_string(),
                status: 500,
                detail,
                instance: "/v1/system/setup/config".to_string(),
            }),
        )
    })?;

    apply_desktop_config_env();
    Ok(Json(cfg))
}

/// POST /v1/system/setup/probe-python — inspect a user-chosen Python interpreter.
pub async fn probe_python_handler(Json(req): Json<ProbePythonRequest>) -> Json<Value> {
    let trimmed = req.path.trim();
    if trimmed.is_empty() || !Path::new(trimmed).exists() {
        return Json(json!({
            "valid": false,
            "path": trimmed,
            "error": "Python executable not found at specified path."
        }));
    }

    // The handler executes the chosen file (`<path> --version`), so refuse
    // anything that does not look like a Python interpreter. Without this the
    // endpoint would run any binary named by the caller.
    if !looks_like_python_interpreter(Path::new(trimmed)) {
        return Json(json!({
            "valid": false,
            "path": trimmed,
            "error": "Selected file does not look like a Python interpreter (expected a 'python' or 'py' executable)."
        }));
    }

    let repair_reason = detect_venv_repair_reason(Path::new(trimmed));
    let mut repaired: Option<String> = None;
    let mut version_result = read_python_version_detailed(trimmed).await;
    if version_result.is_err() || repair_reason.is_some() {
        match repair_venv_python_if_needed(Path::new(trimmed), None).await {
            Ok(Some(detail)) => {
                repaired = Some(detail);
                if version_result.is_err() {
                    version_result = read_python_version_detailed(trimmed).await;
                }
            }
            Ok(None) => {}
            Err(err) => {
                if let Err(base_error) = &version_result {
                    return Json(json!({
                        "valid": false,
                        "path": trimmed,
                        "error": format!(
                            "Selected Python could not run and automatic venv repair failed. {err} (probe error: {base_error})"
                        ),
                    }));
                }
                repaired = Some(format!(
                    "Interpreter works but automatic Windows venv hardening failed: {err}"
                ));
            }
        }
    }
    match version_result {
        Ok(version) => {
            let packages = probe_python_packages(Some(trimmed)).await;
            Json(json!({
                "valid": true,
                "path": trimmed,
                "version": version,
                "packages": packages,
                "repaired": repaired,
            }))
        }
        Err(probe_error) => Json(json!({
            "valid": false,
            "path": trimmed,
            "error": format!(
                "Selected file did not respond as a valid Python interpreter: {probe_error}"
            ),
        })),
    }
}

/// POST /v1/system/setup/test-remote — verify connectivity to another VoxForge workstation.
pub async fn test_remote_handler(
    Json(req): Json<TestRemoteRequest>,
) -> Result<Json<Value>, (StatusCode, Json<ProblemDetails>)> {
    let raw = req.url.trim().trim_end_matches('/');
    let parsed = reqwest::Url::parse(raw).map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-url".to_string(),
                title: "Invalid Remote Server URL".to_string(),
                status: 400,
                detail: "Enter a valid http:// or https:// VoxForge server URL.".to_string(),
                instance: "/v1/system/setup/test-remote".to_string(),
            }),
        )
    })?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-url".to_string(),
                title: "Unsupported URL Scheme".to_string(),
                status: 400,
                detail: "Only http:// and https:// URLs are supported.".to_string(),
                instance: "/v1/system/setup/test-remote".to_string(),
            }),
        ));
    }

    // This handler issues a server-side request to a caller-supplied URL, so
    // refuse loopback, link-local (incl. cloud metadata 169.254.169.254) and
    // internal-name targets. RFC1918 LAN hosts are still allowed: probing a
    // remote VoxForge workstation on the local network is the point of the tool.
    let validated_addrs = match validate_remote_target(&parsed).await {
        Ok(addrs) => addrs,
        Err(detail) => {
            return Err((
                StatusCode::FORBIDDEN,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/blocked-target"
                        .to_string(),
                    title: "Blocked Remote Target".to_string(),
                    status: 403,
                    detail,
                    instance: "/v1/system/setup/test-remote".to_string(),
                }),
            ));
        }
    };

    let host = parsed.host_str().unwrap_or_default().to_string();
    // Build the health URL through the parsed URL rather than string
    // concatenation so a receiver URL with a path/query/fragment (or an IPv6
    // literal) still probes `<base>/health` on the validated host.
    let mut health_url = parsed.clone();
    health_url.set_path("/health");
    health_url.set_query(None);
    health_url.set_fragment(None);
    let health_url = health_url.to_string();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(4))
        // Pin the connection to the addresses we just validated, and refuse
        // redirects, so a rebinding name cannot swap in an internal address and
        // a public host cannot 30x us toward a loopback/metadata target.
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(&host, &validated_addrs)
        .build()
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/http-client".to_string(),
                    title: "HTTP Client Error".to_string(),
                    status: 500,
                    detail: e.to_string(),
                    instance: "/v1/system/setup/test-remote".to_string(),
                }),
            )
        })?;

    match client.get(&health_url).send().await {
        Ok(resp) if resp.status().is_success() => {
            let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
            Ok(Json(json!({
                "reachable": true,
                "url": raw,
                "status": body["status"].as_str().unwrap_or("ok"),
                "version": body["version"].as_str().unwrap_or("unknown"),
            })))
        }
        Ok(resp) => Ok(Json(json!({
            "reachable": false,
            "url": raw,
            "error": format!("Remote server returned HTTP {}", resp.status()),
        }))),
        Err(e) => Ok(Json(json!({
            "reachable": false,
            "url": raw,
            "error": format!("Connection failed: {e}"),
        }))),
    }
}

/// Validate a server-side request target and return the resolved addresses.
///
/// Loopback, link-local (including the cloud metadata address 169.254.169.254),
/// unspecified and internal-only hostnames are refused. RFC1918 LAN addresses are
/// deliberately allowed — probing another workstation on the same network is the
/// purpose of this tool.
///
/// The resolved addresses are returned so the caller can *pin* the connection to
/// them (`Client::resolve_to_addrs`). Validating a name and then letting reqwest
/// resolve it again is a TOCTOU gap: a DNS-rebinding name can answer with a public
/// address for the check and a loopback/metadata address for the real connection.
async fn validate_remote_target(url: &reqwest::Url) -> Result<Vec<std::net::SocketAddr>, String> {
    let host = url
        .host_str()
        .ok_or_else(|| "The URL has no host component".to_string())?;

    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") || lower.ends_with(".local") {
        return Err("Refusing to probe 'localhost' or a .local name".to_string());
    }

    let port = url.port_or_known_default().unwrap_or(80);
    let addrs: Vec<std::net::SocketAddr> = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| format!("Timed out resolving '{host}'"))?
    .map_err(|e| format!("Cannot resolve '{host}': {e}"))?
    .collect();

    if addrs.is_empty() {
        return Err(format!("'{host}' did not resolve to any address"));
    }

    for addr in &addrs {
        let ip = addr.ip();
        let blocked = match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                    || v4.is_multicast()
            }
            std::net::IpAddr::V6(v6) => {
                if let Some(mapped) = v6.to_ipv4_mapped() {
                    mapped.is_loopback()
                        || mapped.is_link_local()
                        || mapped.is_unspecified()
                        || mapped.is_broadcast()
                        || mapped.is_multicast()
                } else {
                    let seg0 = v6.segments()[0];
                    let is_ula = (seg0 & 0xFE00) == 0xFC00;
                    let is_link_local = (seg0 & 0xFFC0) == 0xFE80;
                    let is_site_local = (seg0 & 0xFFC0) == 0xFEC0;
                    let is_doc = seg0 == 0x2001 && v6.segments()[1] == 0x0DB8;
                    v6.is_loopback()
                        || v6.is_unspecified()
                        || v6.is_multicast()
                        || is_ula
                        || is_link_local
                        || is_site_local
                        || is_doc
                }
            }
        };
        if blocked {
            return Err(format!("Refusing to probe internal address {ip}"));
        }
    }

    Ok(addrs)
}

async fn append_log(line: impl Into<String>) {
    let mut guard = job_manager().lock().await;
    let mut deque: VecDeque<String> = guard.snapshot.logs.iter().cloned().collect();
    deque.push_back(line.into());
    while deque.len() > MAX_LOG_LINES {
        deque.pop_front();
    }
    guard.snapshot.logs = deque.into_iter().collect();
}

async fn update_step(step_id: &str, status: &str, detail: Option<String>, percent: u8) {
    let mut guard = job_manager().lock().await;
    guard.snapshot.current_step = step_id.to_string();
    guard.snapshot.percent = percent;
    for step in &mut guard.snapshot.steps {
        if step.id == step_id {
            step.status = status.to_string();
            if detail.is_some() {
                step.detail = detail.clone();
            }
        }
    }
}

async fn is_cancelled() -> bool {
    job_manager().lock().await.cancel_requested
}

async fn run_logged_command(
    program: &str,
    args: &[&str],
    envs: &[(&str, &str)],
) -> Result<(), String> {
    let mut cmd = tokio::process::Command::new(program);
    suppress_console_window(&mut cmd);
    cmd.args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed starting '{program}': {e}"))?;

    if let Some(pid) = child.id() {
        job_manager().lock().await.active_child_pid = Some(pid);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let out_task = tokio::spawn(async move {
        if let Some(out) = stdout {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if !line.trim().is_empty() {
                    append_log(line).await;
                }
            }
        }
    });

    let err_task = tokio::spawn(async move {
        if let Some(err) = stderr {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if !line.trim().is_empty() {
                    append_log(line).await;
                }
            }
        }
    });

    let status = loop {
        if is_cancelled().await {
            let _ = child.kill().await;
            let _ = out_task.await;
            let _ = err_task.await;
            job_manager().lock().await.active_child_pid = None;
            return Err("Installation cancelled by user.".to_string());
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => tokio::time::sleep(Duration::from_millis(120)).await,
            Err(e) => {
                job_manager().lock().await.active_child_pid = None;
                return Err(format!("Failed polling '{program}': {e}"));
            }
        }
    };

    let _ = out_task.await;
    let _ = err_task.await;
    job_manager().lock().await.active_child_pid = None;

    if status.success() {
        Ok(())
    } else {
        Err(format!("Command '{program}' exited with {status}"))
    }
}

async fn bootstrap_uv_if_missing() -> Result<String, String> {
    if let Some(uv) = find_uv_executable().await {
        append_log(format!("Found uv package manager: {uv}")).await;
        return Ok(uv);
    }

    append_log("uv not found on PATH; bootstrapping official Astral uv binary...").await;
    let bin_dir = active_data_dir().join("bin");
    std::fs::create_dir_all(&bin_dir).map_err(|e| format!("Failed creating bin directory: {e}"))?;

    // Fetch the official installer to a local file and only ever execute that
    // file — never pipe remote content straight into a shell (`irm | iex`,
    // `curl | sh`). The host is pinned and HTTPS-enforced, and the install
    // directory is passed as an environment variable instead of being
    // interpolated into a command string (which was injectable on Unix).
    let (script_url, script_name) = if cfg!(windows) {
        (
            "https://astral.sh/uv/install.ps1",
            "voxforge-uv-install.ps1",
        )
    } else {
        ("https://astral.sh/uv/install.sh", "voxforge-uv-install.sh")
    };
    let parsed = reqwest::Url::parse(script_url)
        .map_err(|e| format!("Invalid uv installer URL {script_url}: {e}"))?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("astral.sh") {
        return Err(format!(
            "Refusing to run uv installer from unexpected origin: {script_url}"
        ));
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| format!("Failed to build HTTP client for uv installer: {e}"))?;
    let resp = client
        .get(script_url)
        .send()
        .await
        .map_err(|e| format!("Failed to download uv installer: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "uv installer download failed with HTTP {}",
            resp.status()
        ));
    }
    let script_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read uv installer body: {e}"))?;

    // Integrity: this body is going to be executed. HTTPS plus the pinned origin
    // check above are the baseline; when the operator pins a digest we verify it
    // too. A hard-coded hash would be wrong (astral rotates the installer), so
    // pinning is opt-in via VOXFORGE_UV_INSTALLER_SHA256.
    let expected_sha = std::env::var("VOXFORGE_UV_INSTALLER_SHA256").unwrap_or_default();
    let expected_sha = expected_sha.trim().to_ascii_lowercase();
    if expected_sha.is_empty() {
        append_log(
            "uv installer integrity: origin verified over HTTPS; set \
             VOXFORGE_UV_INSTALLER_SHA256 to also verify its digest.",
        )
        .await;
    } else {
        use sha2::{Digest, Sha256};
        let actual_sha = hex::encode(Sha256::digest(&script_bytes));
        if actual_sha != expected_sha {
            return Err(format!(
                "uv installer checksum mismatch: expected {expected_sha}, got {actual_sha}"
            ));
        }
        append_log("uv installer checksum verified (VOXFORGE_UV_INSTALLER_SHA256).").await;
    }

    let script_path =
        std::env::temp_dir().join(format!("{}-{script_name}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&script_path, &script_bytes).map_err(|e| {
        format!(
            "Failed to write uv installer to {}: {e}",
            script_path.display()
        )
    })?;

    let bin_str = bin_dir.to_string_lossy().to_string();
    let envs: [(&str, &str); 2] = [("UV_INSTALL_DIR", &bin_str), ("UV_NO_MODIFY_PATH", "1")];
    let script_arg = script_path.to_string_lossy().to_string();
    let run_result = if cfg!(windows) {
        run_logged_command(
            "powershell",
            &[
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                &script_arg,
            ],
            &envs,
        )
        .await
    } else {
        run_logged_command("sh", &[&script_arg], &envs).await
    };
    let _ = std::fs::remove_file(&script_path);
    run_result?;

    find_uv_executable()
        .await
        .ok_or_else(|| "uv bootstrap completed but executable was not found.".to_string())
}

async fn execute_install_pipeline(
    profile: String,
    runtime_dir: PathBuf,
    custom_python: Option<String>,
    telemetry_opt_in: bool,
    omnivoice_license_acknowledged: bool,
) {
    let result: Result<(), String> = async {
        update_step("checking_env", "running", None, 8).await;
        append_log(format!("Target environment: {}", runtime_dir.display())).await;
        std::fs::create_dir_all(&runtime_dir).map_err(|e| {
            format!(
                "Cannot create runtime directory '{}': {e}",
                runtime_dir.display()
            )
        })?;

        let packages = resolve_profile_packages(&profile)?;
        if packages.is_empty() {
            update_step("checking_env", "done", None, 100).await;
            let mut cfg = load_desktop_config();
            cfg.setup_completed = true;
            cfg.runtime_profile = "rust_core".to_string();
            cfg.runtime_dir = runtime_dir.to_string_lossy().to_string();
            cfg.telemetry_opt_in = telemetry_opt_in;
            save_desktop_config(&cfg)?;
            apply_desktop_config_env();
            return Ok(());
        }
        update_step("checking_env", "done", None, 18).await;

        if is_cancelled().await {
            return Err("Installation cancelled by user.".to_string());
        }

        // Step 2: Prepare uv or fallback to custom python
        update_step("preparing_uv", "running", None, 25).await;
        let uv_res = bootstrap_uv_if_missing().await;
        let uv_exe = match uv_res {
            Ok(uv) => {
                update_step("preparing_uv", "done", Some(uv.clone()), 38).await;
                Some(uv)
            }
            Err(err) => {
                append_log(format!(
                    "uv unavailable ({err}); trying Python venv fallback..."
                ))
                .await;
                update_step(
                    "preparing_uv",
                    "done",
                    Some("Python venv fallback".to_string()),
                    38,
                )
                .await;
                None
            }
        };

        if is_cancelled().await {
            return Err("Installation cancelled by user.".to_string());
        }

        // Step 3: Create/repair isolated Python 3.11 virtual environment.
        // Always create new venvs with CPython's `-m venv` from a canonical
        // (non-junction) base interpreter. uv's Windows venv trampolines embed a
        // junction alias that Windows RedirectionTrust blocks in desktop apps.
        update_step("creating_venv", "running", None, 44).await;
        let venv_dir = runtime_dir.join(".venv");
        let venv_py = venv_python_path(&runtime_dir);
        if venv_py.is_file() {
            match repair_venv_python_if_needed(&venv_py, uv_exe.as_deref()).await {
                Ok(Some(detail)) => {
                    append_log(format!(
                        "Repaired existing managed venv Python ({}).",
                        detail
                    ))
                    .await;
                }
                Ok(None) => {}
                Err(err) => {
                    append_log(format!(
                        "Existing managed venv could not be repaired automatically: {err}"
                    ))
                    .await;
                    return Err(format!(
                        "Existing virtual environment at {} is not usable: {err}",
                        venv_py.display()
                    ));
                }
            }
        }
        if !venv_py.is_file() {
            let venv_str = venv_dir.to_string_lossy().to_string();
            let base_py = resolve_provision_base_python(uv_exe.as_deref(), custom_python.as_deref())
                .await
                .map_err(|err| {
                    format!("Failed locating canonical Python 3.11 base interpreter: {err}")
                })?;
            let base_py_str = base_py.to_string_lossy().to_string();
            append_log(format!(
                "Creating isolated CPython venv at {venv_str} using real base interpreter {}...",
                base_py.display()
            ))
            .await;
            run_logged_command(&base_py_str, &["-m", "venv", &venv_str], &[]).await?;
        } else {
            append_log(format!(
                "Reusing existing venv Python: {}",
                venv_py.display()
            ))
            .await;
        }
        if !venv_py.is_file() {
            return Err(format!(
                "Virtual environment Python missing after creation: {}",
                venv_py.display()
            ));
        }
        if let Err(err) = read_python_version_detailed(venv_py.to_string_lossy().as_ref()).await
        {
            return Err(format!(
                "Managed virtual environment Python at {} failed to launch after provisioning: {err}",
                venv_py.display()
            ));
        }
        update_step("creating_venv", "done", None, 58).await;

        if is_cancelled().await {
            return Err("Installation cancelled by user.".to_string());
        }

        // Step 4: Install packages
        update_step(
            "installing_packages",
            "running",
            Some(packages.join(", ")),
            64,
        )
        .await;
        let py_str = venv_py.to_string_lossy().to_string();
        let (torch_pkgs, standard_pkgs) = split_torch_and_standard_packages(&packages);
        let use_cuda_index = !torch_pkgs.is_empty() && detect_nvidia_cuda_driver().await;
        let mut remaining_packages = packages.clone();

        if use_cuda_index {
            let cuda_idx = "https://download.pytorch.org/whl/cu124";
            append_log(format!(
                "NVIDIA GPU detected — installing CUDA-accelerated PyTorch runtime ({cuda_idx})..."
            ))
            .await;
            let cuda_result = if let Some(ref uv) = uv_exe {
                let mut args = vec![
                    "pip",
                    "install",
                    "--python",
                    py_str.as_str(),
                    "--index-url",
                    cuda_idx,
                ];
                args.extend(torch_pkgs.iter().copied());
                run_logged_command(uv, &args, &[("UV_HTTP_TIMEOUT", "600")]).await
            } else {
                let mut args = vec!["-m", "pip", "install", "--index-url", cuda_idx];
                args.extend(torch_pkgs.iter().copied());
                run_logged_command(&py_str, &args, &[]).await
            };
            if cuda_result.is_ok() {
                remaining_packages = standard_pkgs;
            } else {
                append_log(
                    "CUDA PyTorch wheel install failed; falling back to default PyPI packages..."
                        .to_string(),
                )
                .await;
            }
        }

        if !remaining_packages.is_empty() {
            if let Some(ref uv) = uv_exe {
                let mut args = vec!["pip", "install", "--python", py_str.as_str()];
                args.extend(remaining_packages.iter().copied());
                append_log(format!(
                    "Running: uv pip install {}",
                    remaining_packages.join(" ")
                ))
                .await;
                run_logged_command(uv, &args, &[("UV_HTTP_TIMEOUT", "600")]).await?;
            } else {
                let mut args = vec!["-m", "pip", "install"];
                args.extend(remaining_packages.iter().copied());
                append_log(format!(
                    "Running: pip install {}",
                    remaining_packages.join(" ")
                ))
                .await;
                run_logged_command(&py_str, &args, &[]).await?;
            }
        }
        update_step("installing_packages", "done", None, 90).await;

        if is_cancelled().await {
            return Err("Installation cancelled by user.".to_string());
        }

        // Step 5: Verify imports and persist configuration
        update_step("verifying_env", "running", None, 95).await;
        append_log("Verifying installed neural libraries...").await;
        let pkgs = probe_python_packages(Some(&py_str)).await;
        append_log(format!(
            "Verification: kokoro={}, piper={}, whisper={}, faster_whisper={}, omnivoice={}, torch={}",
            pkgs.kokoro,
            pkgs.piper,
            pkgs.whisper,
            pkgs.faster_whisper,
            pkgs.omnivoice,
            pkgs.torch
        ))
        .await;

        let mut cfg = load_desktop_config();
        cfg.setup_completed = true;
        cfg.runtime_profile = profile.clone();
        cfg.runtime_dir = runtime_dir.to_string_lossy().to_string();
        cfg.custom_python = custom_python.filter(|s| !s.trim().is_empty());
        cfg.telemetry_opt_in = telemetry_opt_in;
        cfg.omnivoice_license_acknowledged =
            profile == "full_cloning" && omnivoice_license_acknowledged;
        save_desktop_config(&cfg)?;
        apply_desktop_config_env();

        update_step("verifying_env", "done", None, 100).await;
        append_log("VoxForge local neural runtime is ready.").await;
        Ok(())
    }
    .await;

    let mut guard = job_manager().lock().await;
    if let Some(started) = guard.started_at {
        guard.snapshot.elapsed_secs = started.elapsed().as_secs();
    }
    match result {
        Ok(()) => {
            guard.snapshot.status = "completed".to_string();
            guard.snapshot.percent = 100;
            guard.snapshot.error = None;
        }
        Err(msg) => {
            let cancelled = guard.cancel_requested;
            guard.snapshot.status = if cancelled {
                "cancelled".to_string()
            } else {
                "failed".to_string()
            };
            guard.snapshot.error = Some(msg.clone());
            let cur = guard.snapshot.current_step.clone();
            for s in &mut guard.snapshot.steps {
                if s.id == cur && s.status == "running" {
                    s.status = if cancelled {
                        "cancelled".to_string()
                    } else {
                        "failed".to_string()
                    };
                    s.detail = Some(msg.clone());
                }
            }
        }
    }
}

/// POST /v1/system/setup/install — start background uv/Python runtime provisioning.
pub async fn start_setup_install_handler(
    Json(req): Json<StartSetupInstallRequest>,
) -> Result<Json<InstallJobSnapshot>, (StatusCode, Json<ProblemDetails>)> {
    let profile = req
        .profile
        .unwrap_or_else(|| "core_neural".to_string())
        .trim()
        .to_ascii_lowercase();
    resolve_profile_packages(&profile).map_err(|detail| {
        (
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-runtime-profile"
                    .to_string(),
                title: "Invalid Runtime Profile".to_string(),
                status: 400,
                detail,
                instance: "/v1/system/setup/install".to_string(),
            }),
        )
    })?;

    let acknowledge_license = req.acknowledge_license.unwrap_or(false);
    if let Some(notice) = runtime_profile_license(&profile) {
        if !acknowledge_license {
            return Err(runtime_license_acknowledgment_problem(
                &format!("Runtime profile '{profile}' (includes omnivoice==0.2.1)"),
                &notice,
                "/v1/system/setup/install",
            ));
        }
    }

    let runtime_dir_arg = req
        .runtime_dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_runtime_dir().to_string_lossy().to_string());

    let custom_python = req
        .custom_python
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    validate_install_paths(&runtime_dir_arg, custom_python.as_deref()).map_err(
        |(problem_type, title, detail)| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type,
                    title,
                    status: 400,
                    detail,
                    instance: "/v1/system/setup/install".to_string(),
                }),
            )
        },
    )?;

    let runtime_dir = PathBuf::from(runtime_dir_arg);
    let telemetry_opt_in = req.telemetry_opt_in.unwrap_or(false);

    let snapshot = {
        let mut guard = job_manager().lock().await;
        if guard.snapshot.status == "running" {
            return Err((
                StatusCode::CONFLICT,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/install-in-progress"
                        .to_string(),
                    title: "Runtime Install Already Running".to_string(),
                    status: 409,
                    detail: "Wait for or cancel the active runtime setup job first.".to_string(),
                    instance: "/v1/system/setup/install".to_string(),
                }),
            ));
        }

        guard.cancel_requested = false;
        guard.active_child_pid = None;
        guard.started_at = Some(Instant::now());
        guard.snapshot = InstallJobSnapshot {
            job_id: Some(uuid::Uuid::new_v4().to_string()),
            status: "running".to_string(),
            profile: profile.clone(),
            runtime_dir: runtime_dir.to_string_lossy().to_string(),
            current_step: "checking_env".to_string(),
            percent: 5,
            elapsed_secs: 0,
            steps: initial_steps(),
            logs: vec![format!("Starting setup for profile '{profile}'...")],
            error: None,
        };
        guard.snapshot.clone()
    };

    tokio::spawn(execute_install_pipeline(
        profile,
        runtime_dir,
        custom_python,
        telemetry_opt_in,
        acknowledge_license,
    ));

    Ok(Json(snapshot))
}

/// GET /v1/system/setup/progress — poll active or last runtime install progress + streamed logs.
pub async fn get_setup_progress_handler() -> Json<InstallJobSnapshot> {
    let mut guard = job_manager().lock().await;
    if guard.snapshot.status == "running" {
        if let Some(started) = guard.started_at {
            guard.snapshot.elapsed_secs = started.elapsed().as_secs();
        }
    }
    Json(guard.snapshot.clone())
}

/// POST /v1/system/setup/cancel — request cancellation and terminate any active subprocess.
pub async fn cancel_setup_install_handler() -> Json<InstallJobSnapshot> {
    let mut guard = job_manager().lock().await;
    if guard.snapshot.status == "running" {
        guard.cancel_requested = true;
        guard
            .snapshot
            .logs
            .push("Cancellation requested by user...".to_string());
    }
    Json(guard.snapshot.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_profile_package_allowlists() {
        assert!(resolve_profile_packages("rust_core").unwrap().is_empty());
        let core = resolve_profile_packages("core_neural").unwrap();
        assert_eq!(
            core,
            vec![
                "kokoro==0.9.4",
                "soundfile==0.14.0",
                "misaki[en]==0.9.4",
                "piper-tts==1.9.2",
                "pathvalidate==3.3.1",
                "openai-whisper==20250625",
                "faster-whisper==1.2.1",
            ]
        );
        assert!(core.iter().all(|p| p.contains("==")));

        let full = resolve_profile_packages("full_cloning").unwrap();
        assert_eq!(
            full,
            vec![
                "torch==2.6.0",
                "torchaudio==2.6.0",
                "omnivoice==0.2.1",
                "demucs==4.1.0",
                "kokoro==0.9.4",
                "soundfile==0.14.0",
                "misaki[en]==0.9.4",
                "piper-tts==1.9.2",
                "pathvalidate==3.3.1",
                "openai-whisper==20250625",
                "faster-whisper==1.2.1",
            ]
        );
        assert!(full.contains(&"omnivoice==0.2.1"));
        assert!(full.contains(&"demucs==4.1.0"));
        let (torch_pkgs, std_pkgs) = split_torch_and_standard_packages(&full);
        assert_eq!(torch_pkgs, vec!["torch==2.6.0", "torchaudio==2.6.0"]);
        assert!(std_pkgs.contains(&"omnivoice==0.2.1"));
        assert!(std_pkgs.contains(&"demucs==4.1.0"));
        assert!(!std_pkgs.iter().any(|p| p.starts_with("torch")));
        assert!(resolve_profile_packages("rm -rf /").is_err());
    }

    #[test]
    fn test_desktop_config_persistence_and_env() {
        let tmp = std::env::temp_dir().join(format!(
            "voxforge_setup_cfg_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).unwrap();

        let rt = tmp.join("runtime");
        let cfg = DesktopConfig {
            setup_completed: true,
            runtime_profile: "core_neural".to_string(),
            runtime_dir: rt.to_string_lossy().to_string(),
            custom_python: None,
            remote_server_url: None,
            telemetry_opt_in: false,
            omnivoice_license_acknowledged: false,
        };
        save_desktop_config_to(&tmp, &cfg).expect("should write desktop-config.json");
        let reloaded = load_desktop_config_from(&tmp);
        assert!(reloaded.setup_completed);
        assert_eq!(reloaded.runtime_profile, "core_neural");
        assert_eq!(reloaded.runtime_dir, cfg.runtime_dir);
        assert!(resolve_managed_python(&reloaded).is_none());

        let fake_py = venv_python_path(&rt);
        std::fs::create_dir_all(fake_py.parent().unwrap()).unwrap();
        std::fs::write(&fake_py, b"stub").unwrap();
        assert_eq!(
            resolve_managed_python(&reloaded).as_deref(),
            Some(fake_py.as_path())
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_verbatim_windows_path_is_normalized_for_mount_matching() {
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\C:\Users\AMAL GEORGE\AppData\Roaming\VoxForge"),
            r"C:\Users\AMAL GEORGE\AppData\Roaming\VoxForge"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\runtime"),
            r"\\server\share\runtime"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"C:\Users\AMAL GEORGE"),
            r"C:\Users\AMAL GEORGE"
        );
    }

    #[test]
    fn test_query_disk_space_for_existing_dir_returns_space() {
        let tmp = std::env::temp_dir();
        let (available, total) = query_disk_space_for_path(&tmp);
        assert!(
            available > 0,
            "expected nonzero free space for {tmp:?}, got {available}"
        );
        assert!(total >= available);
    }

    #[test]
    fn test_python_interpreter_name_check() {
        assert!(looks_like_python_interpreter(Path::new("python")));
        assert!(looks_like_python_interpreter(Path::new("python3")));
        assert!(looks_like_python_interpreter(Path::new(
            "C:/Python311/python.exe"
        )));
        assert!(looks_like_python_interpreter(Path::new("py")));
        assert!(!looks_like_python_interpreter(Path::new("/bin/bash")));
        assert!(!looks_like_python_interpreter(Path::new("sh")));
    }

    #[tokio::test]
    async fn test_remote_probe_rejects_internal_targets() {
        let localhost = reqwest::Url::parse("http://localhost:8080").unwrap();
        assert!(validate_remote_target(&localhost).await.is_err());

        let loopback = reqwest::Url::parse("http://127.0.0.1:8080").unwrap();
        assert!(validate_remote_target(&loopback).await.is_err());

        let metadata = reqwest::Url::parse("http://169.254.169.254/latest/meta-data").unwrap();
        assert!(validate_remote_target(&metadata).await.is_err());
    }

    #[test]
    fn test_runtime_dir_traversal_rejected() {
        assert!(runtime_dir_has_traversal("../escape"));
        assert!(runtime_dir_has_traversal("C:/data/runtime/../../windows"));
        assert!(runtime_dir_has_traversal("a/.."));
        assert!(!runtime_dir_has_traversal("C:/data/voxforge/runtime"));
        assert!(!runtime_dir_has_traversal("./runtime"));
        assert!(!runtime_dir_has_traversal("runtime"));
    }

    #[test]
    fn test_install_path_validation_blocks_traversal_and_non_python() {
        assert!(validate_install_paths("C:/data/runtime", Some("C:/Python311/python.exe")).is_ok());
        assert!(validate_install_paths("../escape", None).is_err());
        assert!(validate_install_paths("C:/data/runtime", Some("/bin/bash")).is_err());
        assert!(validate_install_paths("C:/data/runtime", Some("../python.exe")).is_err());
        assert!(validate_install_paths("C:/data/runtime", Some("")).is_err());
    }

    #[test]
    fn test_find_version_and_pyvenv_cfg_parsing() {
        assert_eq!(find_version_in_text("3.11.15"), Some((3, 11, Some(15))));
        assert_eq!(
            find_version_in_text("Python 3.12.13\n"),
            Some((3, 12, Some(13)))
        );
        assert_eq!(
            find_version_in_text("cpython-3.11-windows-x86_64-none"),
            Some((3, 11, None))
        );
        assert_eq!(find_version_in_text("no digits here"), None);

        let cfg = parse_pyvenv_cfg(
            "home = C:\\Python311\r\nuv = 0.11.21\r\n# comment\r\nversion_info = 3.11.15\n",
        );
        assert_eq!(cfg.get("home").map(String::as_str), Some("C:\\Python311"));
        assert_eq!(cfg.get("uv").map(String::as_str), Some("0.11.21"));
        assert_eq!(cfg.get("version_info").map(String::as_str), Some("3.11.15"));
    }

    #[test]
    fn test_detect_venv_repair_reason_flags_uv_and_accepts_cpython_venv() {
        let tmp = std::env::temp_dir().join(format!(
            "voxforge_venv_reason_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let uv_venv = tmp.join("uv-venv");
        let uv_scripts = uv_venv.join("Scripts");
        std::fs::create_dir_all(&uv_scripts).unwrap();
        let uv_py = uv_scripts.join(if cfg!(windows) {
            "python.exe"
        } else {
            "python"
        });
        std::fs::write(&uv_py, b"stub").unwrap();
        let fake_home = tmp
            .join("uv")
            .join("python")
            .join("cpython-3.11-windows-x86_64-none");
        std::fs::write(
            uv_venv.join("pyvenv.cfg"),
            format!(
                "home = {}\r\nimplementation = CPython\r\nuv = 0.11.21\r\nversion_info = 3.11.15\r\n",
                fake_home.display()
            ),
        )
        .unwrap();

        let reason = detect_venv_repair_reason(&uv_py);
        if cfg!(windows) {
            let reason = reason.expect("uv venv must be flagged for repair");
            assert!(reason.contains("uv-created venv"), "{reason}");
            assert!(reason.contains("uv-style pyvenv.cfg"), "{reason}");
        } else {
            assert!(reason.is_none());
        }

        let cpython_venv = tmp.join("cpython-venv");
        let cpython_scripts = cpython_venv.join(if cfg!(windows) { "Scripts" } else { "bin" });
        std::fs::create_dir_all(&cpython_scripts).unwrap();
        let cpython_py = cpython_scripts.join(if cfg!(windows) {
            "python.exe"
        } else {
            "python"
        });
        std::fs::write(&cpython_py, b"stub").unwrap();
        let real_home = tmp.join("cpython-base");
        std::fs::create_dir_all(&real_home).unwrap();
        std::fs::write(
            cpython_venv.join("pyvenv.cfg"),
            format!(
                "home = {}\r\nimplementation = CPython\r\nversion = 3.11.15\r\ninclude-system-site-packages = false\r\n",
                real_home.display()
            ),
        )
        .unwrap();
        assert!(
            detect_venv_repair_reason(&cpython_py).is_none(),
            "standard CPython venv must not be rewritten"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_scan_canonical_python_bases_picks_real_requested_version() {
        let tmp = std::env::temp_dir().join(format!(
            "voxforge_pybase_scan_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let install_dir = tmp.join("python");
        let make_base = |dir_name: &str, exe_rel: &str| {
            let base = install_dir.join(dir_name);
            let exe = base.join(exe_rel);
            std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
            std::fs::write(&exe, b"stub").unwrap();
            if cfg!(windows) {
                let launcher = base
                    .join("Lib")
                    .join("venv")
                    .join("scripts")
                    .join("nt")
                    .join("python.exe");
                std::fs::create_dir_all(launcher.parent().unwrap()).unwrap();
                std::fs::write(&launcher, b"launcher").unwrap();
            }
        };
        let exe_rel = if cfg!(windows) {
            "python.exe"
        } else {
            "bin/python3"
        };
        make_base("cpython-3.11.15-windows-x86_64-none", exe_rel);
        make_base("cpython-3.12.13-windows-x86_64-none", exe_rel);
        if cfg!(windows) {
            let incomplete = install_dir.join("cpython-3.11.2-windows-x86_64-none");
            std::fs::create_dir_all(&incomplete).unwrap();
            std::fs::write(incomplete.join("python.exe"), b"stub").unwrap();
        }

        let found = scan_canonical_python_bases(std::slice::from_ref(&install_dir), Some((3, 11)));
        assert_eq!(
            found.len(),
            1,
            "expected only the complete 3.11 base: {found:?}"
        );
        assert_eq!(found[0].1, (3, 11, Some(15)));
        assert!(found[0].0.ends_with(exe_rel));

        let any = scan_canonical_python_bases(&[install_dir], None);
        assert_eq!(any.len(), 2);
        assert_eq!(any[0].1 .0, 3);
        assert!(any.iter().any(|(_, v)| (v.0, v.1) == (3, 12)));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(windows)]
    #[test]
    fn test_windows_venv_repair_rewrites_launchers_and_cfg_preserves_packages() {
        let tmp = std::env::temp_dir().join(format!(
            "voxforge_venv_repair_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let base = tmp.join("cpython-3.11.15-windows-x86_64-none");
        let base_launcher = base.join("Lib").join("venv").join("scripts").join("nt");
        std::fs::create_dir_all(&base_launcher).unwrap();
        std::fs::write(base.join("python.exe"), b"base-python").unwrap();
        std::fs::write(base_launcher.join("python.exe"), b"cpython-venv-launcher").unwrap();
        std::fs::write(base_launcher.join("pythonw.exe"), b"cpython-venv-launcherw").unwrap();

        let venv = tmp.join("runtime").join(".venv");
        let scripts = venv.join("Scripts");
        let site_packages = venv.join("Lib").join("site-packages");
        std::fs::create_dir_all(&scripts).unwrap();
        std::fs::create_dir_all(&site_packages).unwrap();
        let py = scripts.join("python.exe");
        std::fs::write(&py, b"uv-trampoline").unwrap();
        std::fs::write(scripts.join("pythonw.exe"), b"uv-trampolinew").unwrap();
        std::fs::write(site_packages.join("torch_marker.py"), b"# keep me").unwrap();
        let fake_home = tmp
            .join("uv")
            .join("python")
            .join("cpython-3.11-windows-x86_64-none");
        std::fs::create_dir_all(&fake_home).unwrap();
        std::fs::write(
            venv.join("pyvenv.cfg"),
            format!(
                "home = {}\r\nimplementation = CPython\r\nuv = 0.11.21\r\nversion_info = 3.11.15\r\ninclude-system-site-packages = false\r\nseed = true\r\n",
                fake_home.display()
            ),
        )
        .unwrap();

        let raw = std::fs::read_to_string(venv.join("pyvenv.cfg")).unwrap();
        let cfg = parse_pyvenv_cfg(&raw);
        let reason = detect_venv_repair_reason(&py).expect("uv venv flagged");
        assert!(reason.contains("uv-created venv"));
        let (base_dir, version) =
            apply_windows_venv_repair_sync(&py, &base.join("python.exe"), Some("3.11.15"), &cfg)
                .expect("repair should succeed with canonical base");
        assert_eq!(base_dir, base);
        assert_eq!(version, "3.11.15");
        assert_eq!(std::fs::read(&py).unwrap(), b"cpython-venv-launcher");
        assert_eq!(
            std::fs::read(scripts.join("pythonw.exe")).unwrap(),
            b"cpython-venv-launcherw"
        );
        let repaired = std::fs::read_to_string(venv.join("pyvenv.cfg")).unwrap();
        assert!(repaired.contains(&format!("home = {}", base.display())));
        assert!(repaired.contains("version = 3.11.15"));
        assert!(!repaired.contains("uv ="));
        assert!(!repaired.contains("version_info"));
        assert_eq!(
            std::fs::read_to_string(site_packages.join("torch_marker.py")).unwrap(),
            "# keep me"
        );
        assert!(detect_venv_repair_reason(&py).is_none());

        let missing_base = tmp.join("missing-base");
        std::fs::create_dir_all(&missing_base).unwrap();
        std::fs::write(missing_base.join("python.exe"), b"x").unwrap();
        let before = std::fs::read_to_string(venv.join("pyvenv.cfg")).unwrap();
        let err = apply_windows_venv_repair_sync(
            &py,
            &missing_base.join("python.exe"),
            Some("3.11.15"),
            &cfg,
        )
        .unwrap_err();
        assert!(err.contains("launcher template not found"), "{err}");
        assert_eq!(
            std::fs::read_to_string(venv.join("pyvenv.cfg")).unwrap(),
            before
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn test_setup_endpoints_and_validation() {
        use axum::{
            body::Body,
            http::{Request, StatusCode},
        };
        use std::sync::Arc;
        use tower::ServiceExt;
        use voxforge_core::store::memory::MemoryStore;
        use voxforge_engine::EngineRegistry;
        use voxforge_hardware::HardwareProbe;

        let state = AppState::new(
            Arc::new(EngineRegistry::new()),
            Arc::new(MemoryStore::new()),
            HardwareProbe::probe(),
            None,
        );
        let app = crate::create_app(state);

        let status_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/system/setup-status")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(status_res.status(), StatusCode::OK);

        let bad_remote = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/system/setup/test-remote")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"url":"ftp://invalid.local"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_remote.status(), StatusCode::BAD_REQUEST);

        let bad_profile = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/system/setup/install")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"profile":"malicious_pkg"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_profile.status(), StatusCode::BAD_REQUEST);
    }
}
