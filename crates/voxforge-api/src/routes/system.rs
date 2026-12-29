use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use axum::{extract::Query, http::StatusCode, Json};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;
use voxforge_core::error::ProblemDetails;

use crate::routes::license_gate::{
    runtime_install_target_license, runtime_license_acknowledgment_problem, sidecar_backend_license,
};

const DEFAULT_RELEASE_API_URL: &str =
    "https://api.github.com/repos/AMG555/VoxForge/releases/latest";
const UPDATE_CACHE_TTL: Duration = Duration::from_secs(900);
const MAX_UPDATE_BINARY_BYTES: usize = 128 * 1024 * 1024;

const RUNTIME_STATUS_CACHE_TTL: Duration = Duration::from_secs(20);

static UPDATE_CACHE: OnceLock<RwLock<Option<(Instant, String, UpdateCheckResponse)>>> =
    OnceLock::new();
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
static APPLIED_UPDATE: OnceLock<RwLock<Option<UpdateApplyResponse>>> = OnceLock::new();
static UPDATE_PROGRESS: OnceLock<RwLock<UpdateProgress>> = OnceLock::new();
static UPDATE_APPLY_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static RUNTIME_PACKAGE_INSTALL_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static NATIVE_PIPER_INSTALL_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
/// Upper bound for the standalone Piper archive. The pinned release is tens of
/// MB; anything past this is a bad mirror/error payload, not a real binary.
const MAX_PIPER_ARCHIVE_BYTES: usize = 128 * 1024 * 1024;
static GRACEFUL_EXIT_HANDLER: OnceLock<std::sync::Arc<dyn Fn() + Send + Sync>> = OnceLock::new();

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateCheckQuery {
    pub force: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct UpdateApplyRequest {
    pub auto_restart: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResponse {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub latest_tag: Option<String>,
    pub update_available: bool,
    pub check_status: String,
    pub release_name: Option<String>,
    pub release_url: String,
    pub release_notes: Option<String>,
    pub published_at: Option<String>,
    pub checked_at: String,
    pub platform: String,
    pub arch: String,
    pub asset_name: String,
    pub asset_url: Option<String>,
    pub asset_size_bytes: Option<u64>,
    pub checksum_sha256: Option<String>,
    pub checksums_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sibling_asset_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sibling_asset_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sibling_checksum_sha256: Option<String>,
    pub install_mode: String,
    pub executable_path: String,
    pub can_self_update: bool,
    pub update_hint: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateApplyResponse {
    pub status: String,
    pub previous_version: String,
    pub new_version: String,
    pub asset_name: String,
    pub sha256_verified: bool,
    pub sha256: String,
    pub executable_path: String,
    pub restart_required: bool,
    pub restarting: bool,
    pub message: String,
}

/// Live progress for the in-flight self-update request. Polled by the UI via
/// `GET /v1/system/update/progress` while `POST /v1/system/update/apply` is open.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateProgress {
    pub active: bool,
    /// One of: `idle`, `checking`, `downloading`, `verifying`, `installing`, `restarting`, `error`.
    pub phase: String,
    pub version: Option<String>,
    pub asset_name: String,
    pub bytes_downloaded: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<f64>,
    pub message: String,
    pub error: Option<String>,
    pub updated_at: String,
}

impl Default for UpdateProgress {
    fn default() -> Self {
        Self {
            active: false,
            phase: "idle".to_string(),
            version: None,
            asset_name: String::new(),
            bytes_downloaded: 0,
            total_bytes: None,
            percent: None,
            message: "No update in progress.".to_string(),
            error: None,
            updated_at: Utc::now().to_rfc3339(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleaseAsset {
    name: String,
    size: u64,
    browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleasePayload {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubReleaseAsset>,
}

fn cache_store() -> &'static RwLock<Option<(Instant, String, UpdateCheckResponse)>> {
    UPDATE_CACHE.get_or_init(|| RwLock::new(None))
}

fn update_progress_store() -> &'static RwLock<UpdateProgress> {
    UPDATE_PROGRESS.get_or_init(|| RwLock::new(UpdateProgress::default()))
}

fn compute_update_percent(downloaded: u64, total_bytes: Option<u64>) -> Option<f64> {
    total_bytes
        .filter(|total| *total > 0)
        .map(|total| ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0))
}

async fn set_update_progress<F>(mutate: F)
where
    F: FnOnce(&mut UpdateProgress),
{
    let mut guard = update_progress_store().write().await;
    mutate(&mut guard);
    guard.updated_at = Utc::now().to_rfc3339();
}

async fn begin_update_progress(phase: &str, message: impl Into<String>) {
    set_update_progress(|p| {
        *p = UpdateProgress {
            active: true,
            phase: phase.to_string(),
            message: message.into(),
            ..UpdateProgress::default()
        };
    })
    .await;
}

/// Parse semantic version into `(major, minor, patch, is_prerelease)`.
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64, bool)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty() {
        return None;
    }
    let (core, is_pre) = match trimmed.split_once('-') {
        Some((base, pre)) => (base, !pre.is_empty()),
        None => (trimmed, false),
    };
    let core = core.split('+').next().unwrap_or(core);
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch, is_pre))
}

/// Returns `true` strictly when `candidate` is newer than `current`.
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    match (parse_semver(current), parse_semver(candidate)) {
        (Some((cmaj, cmin, cpat, cpre)), Some((nmaj, nmin, npat, npre))) => {
            if (nmaj, nmin, npat) != (cmaj, cmin, cpat) {
                return (nmaj, nmin, npat) > (cmaj, cmin, cpat);
            }
            match (cpre, npre) {
                // A release supersedes a pre-release of the same core version.
                (true, false) => true,
                // A pre-release never supersedes a release.
                (false, true) => false,
                // Two releases of the same core version are equal.
                (false, false) => false,
                // Two pre-releases: compare identifiers per semver §11 so that
                // e.g. 1.0.0-rc.2 is offered over 1.0.0-rc.1.
                (true, true) => compare_prerelease(candidate, current),
            }
        }
        _ => false,
    }
}

/// Extract the dot-separated prerelease identifiers (without build metadata).
fn prerelease_identifiers(raw: &str) -> Vec<String> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let Some((_, pre)) = trimmed.split_once('-') else {
        return Vec::new();
    };
    let pre = pre.split('+').next().unwrap_or(pre);
    if pre.is_empty() {
        Vec::new()
    } else {
        pre.split('.').map(|s| s.to_string()).collect()
    }
}

/// Semver §11 prerelease precedence: `a` is newer than `b`.
fn compare_prerelease(a: &str, b: &str) -> bool {
    let a_ids = prerelease_identifiers(a);
    let b_ids = prerelease_identifiers(b);
    for (x, y) in a_ids.iter().zip(b_ids.iter()) {
        match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(xn), Ok(yn)) if xn != yn => return xn > yn,
            (Ok(_), Ok(_)) => {}
            // Numeric identifiers always have lower precedence than alphanumeric.
            (Ok(_), Err(_)) => return false,
            (Err(_), Ok(_)) => return true,
            (Err(_), Err(_)) if x != y => return x > y,
            (Err(_), Err(_)) => {}
        }
    }
    // The longer set of identifiers wins when all shared ones are equal.
    a_ids.len() > b_ids.len()
}

/// Extract expected lowercase SHA-256 hex digest for `asset_name` from `checksums.txt`.
pub fn parse_checksums_txt(content: &str, asset_name: &str) -> Option<String> {
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut split = trimmed.split_whitespace();
        let hash = match split.next() {
            Some(h) if h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit()) => {
                h.to_ascii_lowercase()
            }
            _ => continue,
        };
        let fname = match split.next() {
            Some(f) => f.trim_start_matches('*').trim_start_matches("./"),
            None => continue,
        };
        if fname == asset_name {
            return Some(hash);
        }
    }
    None
}

fn is_desktop_executable(exe_path: &Path) -> bool {
    exe_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.to_ascii_lowercase().contains("voxforge-desktop"))
        .unwrap_or(false)
}

/// Map runtime OS/CPU architecture to release asset preference list.
pub fn resolve_platform_asset_candidates(
    os: &str,
    arch: &str,
) -> (&'static str, &'static [&'static str]) {
    resolve_platform_asset_candidates_for_binary(os, arch, false)
}

pub fn resolve_platform_asset_candidates_for_binary(
    os: &str,
    arch: &str,
    is_desktop: bool,
) -> (&'static str, &'static [&'static str]) {
    if is_desktop {
        return match (os, arch) {
            ("windows", "x86_64" | "aarch64") => (
                "voxforge-desktop-windows-x86_64.exe",
                &[
                    "voxforge-desktop-windows-x86_64.exe",
                    "voxforge-desktop.exe",
                    "voxforge-windows-x86_64.exe",
                ],
            ),
            ("macos", "aarch64" | "x86_64") => (
                "voxforge-desktop-macos-universal",
                &[
                    "voxforge-desktop-macos-universal",
                    "voxforge-macos-universal",
                ],
            ),
            ("linux", "x86_64") => (
                "voxforge-desktop-linux-x86_64",
                &["voxforge-desktop-linux-x86_64", "voxforge-linux-x86_64"],
            ),
            _ => ("voxforge-desktop", &["voxforge-desktop", "voxforge"]),
        };
    }

    match (os, arch) {
        ("windows", "x86_64" | "aarch64") => (
            "voxforge-windows-x86_64.exe",
            &["voxforge-windows-x86_64.exe", "voxforge.exe"],
        ),
        ("macos", "aarch64") => (
            "voxforge-macos-universal",
            &[
                "voxforge-macos-universal",
                "voxforge-macos-aarch64",
                "voxforge-macos-arm64",
            ],
        ),
        ("macos", "x86_64") => (
            "voxforge-macos-universal",
            &["voxforge-macos-universal", "voxforge-macos-x86_64"],
        ),
        ("linux", "x86_64") => ("voxforge-linux-x86_64", &["voxforge-linux-x86_64"]),
        ("linux", "aarch64") => ("voxforge-linux-aarch64", &["voxforge-linux-aarch64"]),
        _ => ("voxforge", &["voxforge"]),
    }
}

/// Classify whether the current executable is a Cargo dev build, Windows installer, or standalone binary.
pub fn detect_install_mode(exe_path: &Path) -> (&'static str, bool) {
    let norm = exe_path.to_string_lossy().replace('\\', "/").to_lowercase();
    if norm.contains("/target/debug/")
        || norm.contains("/target/release/")
        || norm.contains("/target/release-small/")
    {
        return ("cargo_dev", false);
    }

    let parent_writable = exe_path.parent().map(is_dir_writable).unwrap_or(false);

    if cfg!(windows)
        && (norm.contains("/program files/")
            || norm.ends_with("/voxforge/voxforge.exe")
            || norm.ends_with("/voxforge/voxforge-desktop.exe"))
    {
        return ("windows_installer", parent_writable);
    }

    ("standalone_binary", parent_writable)
}

fn is_dir_writable(dir: &Path) -> bool {
    if !dir.exists() {
        return false;
    }
    let probe = dir.join(format!(
        ".voxforge_write_probe_{}",
        uuid::Uuid::new_v4().simple()
    ));
    match std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Enforce strict host allowlist on release binary downloads to prevent SSRF or redirect hijacking.
pub fn is_trusted_release_download_url(download_url: &str, api_url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(download_url) else {
        return false;
    };
    let host = parsed.host_str().unwrap_or("");
    let path = parsed.path();

    if parsed.scheme() == "https"
        && ((host.eq_ignore_ascii_case("github.com")
            && path.starts_with("/AMG555/VoxForge/releases/"))
            || host.eq_ignore_ascii_case("objects.githubusercontent.com")
            || host.eq_ignore_ascii_case("release-assets.githubusercontent.com"))
    {
        return true;
    }

    // Permit exact same origin as configured VOXFORGE_RELEASE_API_URL (enterprise mirrors / mock tests)
    if api_url != DEFAULT_RELEASE_API_URL {
        if let Ok(api_parsed) = reqwest::Url::parse(api_url) {
            return parsed.scheme() == api_parsed.scheme()
                && parsed.host_str() == api_parsed.host_str()
                && parsed.port_or_known_default() == api_parsed.port_or_known_default();
        }
    }

    false
}

fn applied_update_store() -> &'static RwLock<Option<UpdateApplyResponse>> {
    APPLIED_UPDATE.get_or_init(|| RwLock::new(None))
}

/// Remove `.old` backup left behind after a Windows self-update swap.
pub fn cleanup_stale_update_backups() {
    if let Ok(exe) = std::env::current_exe() {
        let backup = backup_path_for(&exe);
        if backup.exists() {
            let _ = std::fs::remove_file(&backup);
        }
        if let (Some(parent), Some(file_name)) =
            (exe.parent(), exe.file_name().and_then(|n| n.to_str()))
        {
            let prefix = format!("{file_name}.");
            if let Ok(entries) = std::fs::read_dir(parent) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let name_str = name.to_string_lossy();
                    if name_str.starts_with(&prefix) && name_str.ends_with(".old") {
                        let _ = std::fs::remove_file(entry.path());
                    }
                }
            }
        }
    }
}

fn backup_path_for(exe: &Path) -> PathBuf {
    let file_name = exe
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("voxforge");
    exe.with_file_name(format!("{file_name}.old"))
}

fn release_api_url() -> String {
    std::env::var("VOXFORGE_RELEASE_API_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_RELEASE_API_URL.to_string())
}

fn is_update_check_disabled() -> bool {
    matches!(
        std::env::var("VOXFORGE_DISABLE_UPDATE_CHECK")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "1" | "true" | "yes"
    )
}

fn build_update_client() -> Result<reqwest::Client, String> {
    // Follow redirects only while every hop stays on the release-download
    // allowlist. GitHub serves assets from objects.githubusercontent.com, so a
    // blanket "no redirects" would break legitimate downloads, but a blanket
    // "follow" lets a compromised or spoofed URL bounce the client to an
    // arbitrary host. Validate each hop instead.
    let api_url = release_api_url();
    let policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 8 {
            return attempt.error("Too many redirects while downloading release asset");
        }
        let url = attempt.url().to_string();
        if is_trusted_release_download_url(&url, &api_url) {
            attempt.follow()
        } else {
            attempt.error(format!("Blocked redirect to untrusted host: {url}"))
        }
    });
    reqwest::Client::builder()
        .user_agent(concat!("VoxForge/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(20))
        .redirect(policy)
        .build()
        .map_err(|e| format!("Failed initializing update HTTP client: {e}"))
}

fn build_base_response(check_status: &str, error: Option<String>) -> UpdateCheckResponse {
    let os = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();
    let exe_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("voxforge"));
    let is_desktop = is_desktop_executable(&exe_path);
    let (primary_asset, _) = resolve_platform_asset_candidates_for_binary(&os, &arch, is_desktop);
    let (install_mode, writable) = detect_install_mode(&exe_path);

    let update_hint = match install_mode {
        "cargo_dev" => {
            "Running from a local Cargo build. Rebuild with npm run ui:build and cargo build --release --bin voxforge, or install a release binary.".to_string()
        }
        mode if writable => format!("In-place SHA-256 verified update supported ({mode})."),
        _ => "Install directory requires elevated permissions; update using the installer package.".to_string(),
    };

    UpdateCheckResponse {
        current_version: env!("CARGO_PKG_VERSION").to_string(),
        latest_version: None,
        latest_tag: None,
        update_available: false,
        check_status: check_status.to_string(),
        release_name: None,
        release_url: "https://github.com/AMG555/VoxForge/releases/latest".to_string(),
        release_notes: None,
        published_at: None,
        checked_at: Utc::now().to_rfc3339(),
        platform: os,
        arch,
        asset_name: primary_asset.to_string(),
        asset_url: None,
        asset_size_bytes: None,
        checksum_sha256: None,
        checksums_url: None,
        sibling_asset_name: None,
        sibling_asset_url: None,
        sibling_checksum_sha256: None,
        install_mode: install_mode.to_string(),
        executable_path: exe_path.display().to_string(),
        can_self_update: writable && install_mode != "cargo_dev",
        update_hint,
        error,
    }
}

/// Query GitHub Releases for newer versions, using a 15-minute in-memory TTL cache unless `force` is true.
pub async fn check_for_updates(force: bool) -> UpdateCheckResponse {
    if is_update_check_disabled() {
        return build_base_response(
            "disabled",
            Some("Release update checks disabled via VOXFORGE_DISABLE_UPDATE_CHECK".to_string()),
        );
    }

    let api_url = release_api_url();
    if !force {
        let guard = cache_store().read().await;
        if let Some((cached_at, ref cached_api, ref cached_resp)) = *guard {
            if cached_api == &api_url && cached_at.elapsed() < UPDATE_CACHE_TTL {
                return cached_resp.clone();
            }
        }
    }

    let fresh = check_for_updates_from_url(&api_url).await;
    if fresh.check_status == "ok" {
        let mut guard = cache_store().write().await;
        *guard = Some((Instant::now(), api_url, fresh.clone()));
    }
    fresh
}

pub async fn check_for_updates_from_url(api_url: &str) -> UpdateCheckResponse {
    let mut resp = build_base_response("ok", None);
    let client = match build_update_client() {
        Ok(c) => c,
        Err(e) => {
            resp.check_status = "offline".to_string();
            resp.error = Some(e);
            return resp;
        }
    };

    let mut req = client
        .get(api_url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json");
    if let Ok(token) = std::env::var("GITHUB_TOKEN").or_else(|_| std::env::var("GH_TOKEN")) {
        let t = token.trim();
        if !t.is_empty() {
            req = req.bearer_auth(t);
        }
    }

    let http_res = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            tracing::debug!("Update check failed ({api_url}): {e}");
            resp.check_status = "offline".to_string();
            resp.error = Some(format!("Unable to reach release endpoint: {e}"));
            return resp;
        }
    };

    if http_res.status() == StatusCode::FORBIDDEN
        || http_res.status() == StatusCode::TOO_MANY_REQUESTS
    {
        resp.check_status = "rate_limited".to_string();
        resp.error =
            Some("Update service rate limit reached. Please try again shortly.".to_string());
        return resp;
    }

    if !http_res.status().is_success() {
        resp.check_status = "offline".to_string();
        resp.error = Some(format!(
            "Release server returned HTTP {}",
            http_res.status()
        ));
        return resp;
    }

    let release: GitHubReleasePayload = match http_res.json().await {
        Ok(p) => p,
        Err(e) => {
            resp.check_status = "offline".to_string();
            resp.error = Some(format!("Malformed release metadata: {e}"));
            return resp;
        }
    };

    let clean_latest = release.tag_name.trim_start_matches(['v', 'V']).to_string();
    resp.latest_tag = Some(release.tag_name.clone());
    resp.latest_version = Some(clean_latest.clone());
    resp.update_available = is_newer_version(&resp.current_version, &clean_latest);
    resp.release_name = release
        .name
        .clone()
        .or_else(|| Some(release.tag_name.clone()));
    if let Some(url) = release.html_url {
        resp.release_url = url;
    }
    resp.release_notes = release.body.map(|b| b.chars().take(1600).collect());
    resp.published_at = release.published_at;

    let exe_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("voxforge"));
    let is_desktop = is_desktop_executable(&exe_path);
    let (_, candidates) =
        resolve_platform_asset_candidates_for_binary(&resp.platform, &resp.arch, is_desktop);
    let selected_asset = candidates
        .iter()
        .find_map(|name| release.assets.iter().find(|a| a.name == *name));

    if let Some(asset) = selected_asset {
        resp.asset_name = asset.name.clone();
        resp.asset_url = Some(asset.browser_download_url.clone());
        resp.asset_size_bytes = Some(asset.size);
    }

    let (_, sibling_candidates) =
        resolve_platform_asset_candidates_for_binary(&resp.platform, &resp.arch, !is_desktop);
    if let Some(sib_asset) = sibling_candidates
        .iter()
        .find_map(|name| release.assets.iter().find(|a| a.name == *name))
    {
        resp.sibling_asset_name = Some(sib_asset.name.clone());
        resp.sibling_asset_url = Some(sib_asset.browser_download_url.clone());
    }

    if let Some(sums_asset) = release.assets.iter().find(|a| a.name == "checksums.txt") {
        resp.checksums_url = Some(sums_asset.browser_download_url.clone());
        if is_trusted_release_download_url(&sums_asset.browser_download_url, api_url) {
            if let Ok(sums_txt) = client.get(&sums_asset.browser_download_url).send().await {
                if sums_txt.status().is_success() {
                    if let Ok(sums_body) = sums_txt.text().await {
                        resp.checksum_sha256 = parse_checksums_txt(&sums_body, &resp.asset_name);
                        if let Some(ref sib_name) = resp.sibling_asset_name {
                            resp.sibling_checksum_sha256 =
                                parse_checksums_txt(&sums_body, sib_name);
                        }
                    }
                }
            }
        }
    }

    resp
}

async fn download_and_verify_release_bytes(
    client: &reqwest::Client,
    asset_url: &str,
    api_url: &str,
    asset_name: &str,
    expected_sha: &str,
    track_progress: bool,
) -> Result<(Vec<u8>, String), (StatusCode, String)> {
    if !is_trusted_release_download_url(asset_url, api_url) {
        return Err((
            StatusCode::FORBIDDEN,
            format!("Blocked untrusted download host: {asset_url}"),
        ));
    }

    let mut resp = client.get(asset_url).send().await.map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            format!("Failed downloading release binary: {e}"),
        )
    })?;

    if !resp.status().is_success() {
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("Binary download returned HTTP {}", resp.status()),
        ));
    }

    let total_bytes = resp.content_length();
    if track_progress {
        set_update_progress(|p| {
            p.asset_name = asset_name.to_string();
            p.bytes_downloaded = 0;
            p.total_bytes = total_bytes;
            p.percent = compute_update_percent(0, total_bytes);
            p.message = match total_bytes {
                Some(total) => format!(
                    "Downloading update package — {:.2} MB",
                    total as f64 / (1024.0 * 1024.0)
                ),
                None => "Downloading update package…".to_string(),
            };
        })
        .await;
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            format!("Stream download failed: {e}"),
        )
    })? {
        if bytes.len() + chunk.len() > MAX_UPDATE_BINARY_BYTES {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "Release binary exceeded 128 MB safety cap".to_string(),
            ));
        }
        bytes.extend_from_slice(&chunk);
        if track_progress {
            let downloaded = bytes.len() as u64;
            let percent = compute_update_percent(downloaded, total_bytes);
            set_update_progress(|p| {
                p.bytes_downloaded = downloaded;
                p.total_bytes = total_bytes;
                p.percent = percent;
                p.message = match total_bytes {
                    Some(total) => format!(
                        "Downloading update package — {:.1} / {:.1} MB",
                        downloaded as f64 / (1024.0 * 1024.0),
                        total as f64 / (1024.0 * 1024.0)
                    ),
                    None => format!(
                        "Downloading update package — {:.1} MB",
                        downloaded as f64 / (1024.0 * 1024.0)
                    ),
                };
            })
            .await;
        }
    }

    if track_progress {
        set_update_progress(|p| {
            p.phase = "verifying".to_string();
            p.percent = None;
            p.message = "Verifying SHA-256 checksum…".to_string();
        })
        .await;
    }

    let actual_sha = hex::encode(Sha256::digest(&bytes));
    if actual_sha != expected_sha {
        return Err((
            StatusCode::BAD_GATEWAY,
            format!(
                "SHA-256 integrity mismatch for '{asset_name}': expected {expected_sha}, got {actual_sha}"
            ),
        ));
    }

    Ok((bytes, actual_sha))
}

fn resolve_sibling_executable_path(exe_path: &Path) -> Option<PathBuf> {
    let parent = exe_path.parent()?;
    let sib_name = if is_desktop_executable(exe_path) {
        if cfg!(windows) {
            "voxforge.exe"
        } else {
            "voxforge"
        }
    } else if cfg!(windows) {
        "voxforge-desktop.exe"
    } else {
        "voxforge-desktop"
    };
    let candidate = parent.join(sib_name);
    if candidate.exists() && candidate != exe_path {
        Some(candidate)
    } else {
        None
    }
}

/// Download the latest verified release binary, verify SHA-256 and execute health check, then swap atomically.
pub async fn download_verify_and_install_update(
) -> Result<UpdateApplyResponse, (StatusCode, String)> {
    // Only one apply may run at a time: concurrent requests would otherwise
    // race on the same executable swap and update-progress record.
    let apply_lock = UPDATE_APPLY_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _apply_guard = match apply_lock.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return Err((
                StatusCode::CONFLICT,
                "An update is already being downloaded or installed.".to_string(),
            ))
        }
    };
    begin_update_progress("checking", "Checking release metadata…").await;
    match download_verify_and_install_update_inner().await {
        Ok(res) => {
            if res.status == "applied" {
                let new_version = res.new_version.clone();
                let asset_name = res.asset_name.clone();
                set_update_progress(|p| {
                    p.active = false;
                    p.phase = "installed".to_string();
                    p.version = Some(new_version.clone());
                    p.asset_name = asset_name;
                    p.percent = Some(100.0);
                    p.message = format!("Verified SHA-256 and installed VoxForge v{new_version}.");
                    p.error = None;
                })
                .await;
            } else {
                let message = res.message.clone();
                set_update_progress(|p| {
                    p.active = false;
                    p.phase = "idle".to_string();
                    p.message = message;
                    p.error = None;
                })
                .await;
            }
            Ok(res)
        }
        Err((status, detail)) => {
            let detail_for_progress = detail.clone();
            set_update_progress(|p| {
                p.active = false;
                p.phase = "error".to_string();
                p.message = "Update failed.".to_string();
                p.error = Some(detail_for_progress);
            })
            .await;
            Err((status, detail))
        }
    }
}

async fn download_verify_and_install_update_inner(
) -> Result<UpdateApplyResponse, (StatusCode, String)> {
    if let Some(existing) = applied_update_store().read().await.clone() {
        return Ok(existing);
    }

    let api_url = release_api_url();
    let check = check_for_updates(true).await;
    if check.check_status != "ok" {
        return Err((
            StatusCode::BAD_GATEWAY,
            check
                .error
                .unwrap_or_else(|| "Release lookup failed".to_string()),
        ));
    }

    let latest_version = check
        .latest_version
        .clone()
        .unwrap_or_else(|| check.current_version.clone());

    if check.install_mode == "cargo_dev" {
        return Ok(UpdateApplyResponse {
            status: "dev_build".to_string(),
            previous_version: check.current_version.clone(),
            new_version: latest_version,
            asset_name: check.asset_name,
            sha256_verified: false,
            sha256: check.checksum_sha256.unwrap_or_default(),
            executable_path: check.executable_path,
            restart_required: false,
            restarting: false,
            message: check.update_hint,
        });
    }

    if !check.update_available {
        return Ok(UpdateApplyResponse {
            status: "up_to_date".to_string(),
            previous_version: check.current_version.clone(),
            new_version: check.current_version,
            asset_name: check.asset_name,
            sha256_verified: false,
            sha256: check.checksum_sha256.unwrap_or_default(),
            executable_path: check.executable_path,
            restart_required: false,
            restarting: false,
            message: "VoxForge is already running the latest release.".to_string(),
        });
    }

    if !check.can_self_update {
        return Err((StatusCode::FORBIDDEN, check.update_hint));
    }

    let asset_url = check.asset_url.clone().ok_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            format!(
                "No pre-built asset '{}' found in release {}",
                check.asset_name,
                check.latest_tag.as_deref().unwrap_or("latest")
            ),
        )
    })?;

    let expected_sha = check.checksum_sha256.clone().ok_or_else(|| {
        (
            StatusCode::BAD_GATEWAY,
            format!(
                "Release checksums.txt missing SHA-256 entry for '{}'; aborting unverified update.",
                check.asset_name
            ),
        )
    })?;

    let redirect_api_url = api_url.clone();
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 8 {
            return attempt.error("Too many redirects while downloading release asset");
        }
        let url = attempt.url().to_string();
        if is_trusted_release_download_url(&url, &redirect_api_url) {
            attempt.follow()
        } else {
            attempt.error(format!("Blocked redirect to untrusted host: {url}"))
        }
    });
    let client = reqwest::Client::builder()
        .user_agent(concat!("VoxForge/", env!("CARGO_PKG_VERSION")))
        // Bulk downloads (release binaries, native runtimes) may take minutes on
        // slow links. A total request timeout would abort a transfer that is
        // still making progress, so bound only connection setup and per-read
        // inactivity instead.
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(120))
        .redirect(redirect_policy)
        .build()
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("HTTP client error: {e}"),
            )
        })?;

    set_update_progress(|p| {
        p.version = Some(latest_version.clone());
        p.asset_name = check.asset_name.clone();
        p.message = format!("Preparing update package for v{latest_version}…");
    })
    .await;

    let (bytes, actual_sha) = download_and_verify_release_bytes(
        &client,
        &asset_url,
        &api_url,
        &check.asset_name,
        &expected_sha,
        true,
    )
    .await?;

    set_update_progress(|p| {
        p.phase = "installing".to_string();
        p.percent = Some(100.0);
        p.message = format!("Installing VoxForge v{latest_version}…");
    })
    .await;

    let exe_path = std::env::current_exe().map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Cannot locate executable: {e}"),
        )
    })?;

    apply_binary_bytes_atomically(&exe_path, &bytes)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;

    let mut sibling_updated = false;
    if let (Some(sib_path), Some(sib_name), Some(sib_url), Some(sib_sha)) = (
        resolve_sibling_executable_path(&exe_path),
        check.sibling_asset_name.as_deref(),
        check.sibling_asset_url.as_deref(),
        check.sibling_checksum_sha256.as_deref(),
    ) {
        match download_and_verify_release_bytes(
            &client, sib_url, &api_url, sib_name, sib_sha, false,
        )
        .await
        {
            Ok((sib_bytes, _)) => {
                match apply_binary_bytes_atomically(&sib_path, &sib_bytes).await {
                    Ok(()) => sibling_updated = true,
                    Err(e) => {
                        tracing::warn!(path = %sib_path.display(), error = %e, "Failed syncing sibling binary during update")
                    }
                }
            }
            Err((_, e)) => {
                tracing::warn!(asset = sib_name, error = %e, "Failed downloading sibling binary during update")
            }
        }
    }

    let message = if sibling_updated {
        format!(
            "Verified SHA-256 and installed VoxForge v{latest_version} (including companion binary). Restart VoxForge to activate."
        )
    } else {
        format!(
            "Verified SHA-256 and installed VoxForge v{latest_version}. Restart VoxForge to activate."
        )
    };

    let response = UpdateApplyResponse {
        status: "applied".to_string(),
        previous_version: check.current_version,
        new_version: latest_version,
        asset_name: check.asset_name,
        sha256_verified: true,
        sha256: actual_sha,
        executable_path: exe_path.display().to_string(),
        restart_required: true,
        restarting: false,
        message,
    };
    *applied_update_store().write().await = Some(response.clone());
    Ok(response)
}

async fn apply_binary_bytes_atomically(exe_path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = exe_path
        .parent()
        .ok_or_else(|| "Executable has no parent directory".to_string())?;
    let staged = parent.join(format!(
        ".voxforge_update_{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));

    tokio::fs::write(&staged, bytes)
        .await
        .map_err(|e| format!("Failed writing staged binary: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755)).map_err(|e| {
            let _ = std::fs::remove_file(&staged);
            format!("Failed setting executable permissions: {e}")
        })?;
    }

    // Verify downloaded binary executes cleanly before replacing active binary.
    let mut probe_cmd = tokio::process::Command::new(&staged);
    suppress_console_window(&mut probe_cmd);
    let probe = probe_cmd.arg("--version").output().await;
    match probe {
        Ok(out) if out.status.success() => {}
        Ok(out) => {
            let _ = std::fs::remove_file(&staged);
            return Err(format!(
                "Staged binary verification exited with status {}",
                out.status
            ));
        }
        Err(e) => {
            let _ = std::fs::remove_file(&staged);
            return Err(format!("Failed executing staged binary health check: {e}"));
        }
    }

    #[cfg(windows)]
    {
        let mut backup = backup_path_for(exe_path);
        if backup.exists() && std::fs::remove_file(&backup).is_err() {
            let file_name = exe_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("voxforge.exe");
            let tag = &uuid::Uuid::new_v4().simple().to_string()[..8];
            backup = exe_path.with_file_name(format!("{file_name}.{tag}.old"));
        }
        std::fs::rename(exe_path, &backup).map_err(|e| {
            let _ = std::fs::remove_file(&staged);
            if e.kind() == std::io::ErrorKind::PermissionDenied {
                format!(
                    "Failed moving active executable to backup: {e}. Close any other running VoxForge instances or run the one-line installer as Administrator."
                )
            } else {
                format!("Failed moving active executable to backup: {e}")
            }
        })?;
        if let Err(e) = std::fs::rename(&staged, exe_path) {
            // Restoring the original binary is the only way to avoid leaving the
            // install with no executable at all, so a failed restore must be
            // reported loudly rather than discarded.
            let restore_note = match std::fs::rename(&backup, exe_path) {
                Ok(()) => String::new(),
                Err(re) => format!(
                    " The original binary could not be restored from {} ({re}); recover it manually.",
                    backup.display()
                ),
            };
            let _ = std::fs::remove_file(&staged);
            return Err(format!(
                "Failed activating updated executable: {e}.{restore_note}"
            ));
        }
    }

    #[cfg(not(windows))]
    {
        std::fs::rename(&staged, exe_path).map_err(|e| {
            let _ = std::fs::remove_file(&staged);
            format!("Failed replacing executable atomically: {e}")
        })?;
    }

    Ok(())
}

/// GET /v1/system/update
pub async fn get_update_status(Query(query): Query<UpdateCheckQuery>) -> Json<UpdateCheckResponse> {
    Json(check_for_updates(query.force.unwrap_or(false)).await)
}

/// GET /v1/system/update/progress
pub async fn get_update_progress() -> Json<UpdateProgress> {
    Json(update_progress_store().read().await.clone())
}

/// POST /v1/system/update/apply
pub async fn apply_update_handler(
    body: axum::body::Bytes,
) -> Result<Json<UpdateApplyResponse>, (StatusCode, Json<ProblemDetails>)> {
    let req: UpdateApplyRequest = if body.is_empty() {
        UpdateApplyRequest::default()
    } else {
        serde_json::from_slice(&body).map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/malformed-body".to_string(),
                    title: "Malformed Request Body".to_string(),
                    status: 400,
                    detail: format!("Request body is not valid JSON: {e}"),
                    instance: "/v1/system/update/apply".to_string(),
                }),
            )
        })?
    };
    let auto_restart = req.auto_restart.unwrap_or(false);
    let mut res = download_verify_and_install_update()
        .await
        .map_err(|(status, detail)| {
            (
                status,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/update-failed".to_string(),
                    title: "Self-Update Failed".to_string(),
                    status: status.as_u16(),
                    detail,
                    instance: "/v1/system/update/apply".to_string(),
                }),
            )
        })?;

    if auto_restart
        && res.status == "applied"
        && schedule_self_restart(Some(PathBuf::from(&res.executable_path)))
            .await
            .is_ok()
    {
        res.restarting = true;
        res.message = format!(
            "Updated to VoxForge v{}. Restarting automatically…",
            res.new_version
        );
        let new_version = res.new_version.clone();
        set_update_progress(|p| {
            p.active = true;
            p.phase = "restarting".to_string();
            p.version = Some(new_version.clone());
            p.percent = Some(100.0);
            p.message = format!("Restarting VoxForge v{new_version}…");
            p.error = None;
        })
        .await;
    }

    Ok(Json(res))
}

/// POST /v1/system/restart
pub async fn restart_server_handler() -> Result<Json<Value>, (StatusCode, Json<ProblemDetails>)> {
    let exe_path = std::env::current_exe().map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/restart-failed".to_string(),
                title: "Restart Failed".to_string(),
                status: 500,
                detail: format!("Cannot resolve current executable: {e}"),
                instance: "/v1/system/restart".to_string(),
            }),
        )
    })?;

    let (mode, _) = detect_install_mode(&exe_path);
    if mode == "cargo_dev" {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/restart-unsupported".to_string(),
                title: "Restart Skipped in Cargo Dev Mode".to_string(),
                status: 400,
                detail: "Self-restart is disabled while running inside a Cargo build directory."
                    .to_string(),
                instance: "/v1/system/restart".to_string(),
            }),
        ));
    }

    let target_exe = applied_update_store()
        .read()
        .await
        .as_ref()
        .map(|u| PathBuf::from(&u.executable_path))
        .filter(|p| p.exists());

    schedule_self_restart(target_exe).await.map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/restart-failed".to_string(),
                title: "Restart Failed".to_string(),
                status: 500,
                detail: e,
                instance: "/v1/system/restart".to_string(),
            }),
        )
    })?;
    set_update_progress(|p| {
        p.active = true;
        p.phase = "restarting".to_string();
        p.percent = Some(100.0);
        p.message = "Restarting VoxForge…".to_string();
        p.error = None;
    })
    .await;

    Ok(Json(json!({
        "status": "restarting",
        "message": "Spawned updated VoxForge process; current server exiting cleanly."
    })))
}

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

const EMBEDDED_NEURAL_SIDECAR_PY: &str = include_str!("../../../../scripts/neural_sidecar.py");

fn materialize_embedded_sidecar_to(data_dir: &Path) -> std::io::Result<PathBuf> {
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

fn parse_python_minor_version(text: &str) -> Option<(u32, u32)> {
    let trimmed = text.trim();
    let token = trimmed
        .split_whitespace()
        .find(|part| part.chars().next().is_some_and(|c| c.is_ascii_digit()))?;
    let mut parts = token.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next()?.parse().ok()?;
    Some((major, minor))
}

fn check_package_python_compat(target: &str, version: (u32, u32)) -> Result<(), String> {
    let (major, minor) = version;
    if target.trim().eq_ignore_ascii_case("kokoro") && (major != 3 || !(10..=12).contains(&minor)) {
        return Err(format!(
            "Kokoro-82M requires Python 3.10–3.12, but your selected Python is {major}.{minor}. Open Runtime Setup → Offline Studio Voices to create an isolated Python 3.11 environment automatically (your system Python won't be changed)."
        ));
    }
    Ok(())
}

fn format_runtime_install_error(package: &str, status_text: &str, stderr: &str) -> String {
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

async fn probe_python_minor_version(python_exe: &str) -> Option<(u32, u32)> {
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

pub(crate) fn embedded_sidecar_hash() -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in EMBEDDED_NEURAL_SIDECAR_PY.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn matches_managed_sidecar_cmd(args: &[String]) -> bool {
    args.iter()
        .any(|arg| arg.to_ascii_lowercase().contains("neural_sidecar.py"))
}

fn matches_managed_sidecar_cmd_for_port(args: &[String], port: u16) -> bool {
    if !matches_managed_sidecar_cmd(args) {
        return false;
    }
    let port_str = port.to_string();
    let eq_flag = format!("--port={port_str}");
    for idx in 0..args.len() {
        let low = args[idx].to_ascii_lowercase();
        if low == eq_flag {
            return true;
        }
        if low == "--port" && args.get(idx + 1).is_some_and(|next| next == &port_str) {
            return true;
        }
    }
    false
}

fn find_managed_sidecar_pids_on_port(port: u16) -> Vec<u32> {
    let Ok(mut sys) = sysinfo::System::new() else {
        return Vec::new();
    };
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    sys.processes()
        .iter()
        .filter_map(|(pid, proc_info)| {
            if !process_status_is_live(proc_info.status()) {
                return None;
            }
            let args: Vec<String> = proc_info
                .cmd()
                .iter()
                .map(|s| s.to_string_lossy().to_string())
                .collect();
            matches_managed_sidecar_cmd_for_port(&args, port).then(|| pid.as_u32())
        })
        .collect()
}

pub(crate) fn has_managed_sidecar_on_port(port: u16) -> bool {
    launch_job_process(port).is_some() || !find_managed_sidecar_pids_on_port(port).is_empty()
}

fn sidecar_job_script_hash(port: u16) -> Option<String> {
    let raw = std::fs::read_to_string(sidecar_job_state_path(port)).ok()?;
    let v = serde_json::from_str::<Value>(&raw).ok()?;
    v.get("script_hash")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
}

fn sidecar_job_is_stale(port: u16) -> bool {
    match sidecar_job_script_hash(port) {
        Some(recorded) => recorded != embedded_sidecar_hash(),
        None => std::fs::metadata(sidecar_job_state_path(port)).is_ok(),
    }
}

pub(crate) fn sidecar_probe_is_stale(probe: &RuntimeEndpointStatus, port: u16) -> bool {
    let expected = embedded_sidecar_hash();
    match probe.script_hash.as_deref() {
        Some(live_hash) if live_hash != expected => true,
        // Pre-v0.14.14 sidecars do not emit script_hash in /health; treat them
        // as stale so upgrades automatically recycle orphaned processes.
        None if probe.running => true,
        _ => sidecar_job_is_stale(port),
    }
}

/// Ask a managed sidecar to drain and exit through its local `/shutdown`
/// endpoint. Used before force-killing so in-memory models/VRAM are released
/// through Python's orderly shutdown path instead of abrupt termination.
fn request_graceful_sidecar_shutdown(port: u16) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(150)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    let token = voxforge_core::sidecar_auth::token();
    let request = format!(
        "POST /shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-VoxForge-Shutdown: 1\r\n{}: {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        voxforge_core::sidecar_auth::SIDECAR_TOKEN_HEADER,
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let _ = stream.read(&mut buf);
    true
}

/// Terminate a VoxForge-managed sidecar process recorded for `port` AND any
/// orphaned `neural_sidecar.py --port <port>` processes (e.g. from pre-v0.14.10
/// builds missing `job.json`, or Windows `uv` trampoline children).
pub fn stop_managed_sidecar_on_port(port: u16) -> bool {
    let mut stopped_any = false;
    let path = sidecar_job_state_path(port);

    // Graceful drain first: the sidecar handles `/shutdown` in a worker thread
    // and exits `serve_forever` cleanly. If it does not exit promptly (older
    // build, hung request, or killed endpoint) fall through to verified kill.
    let managed_present =
        launch_job_process(port).is_some() || !find_managed_sidecar_pids_on_port(port).is_empty();
    if managed_present {
        let _ = request_graceful_sidecar_shutdown(port);
        let deadline = Instant::now() + Duration::from_millis(2500);
        while Instant::now() < deadline {
            if launch_job_process(port).is_none() {
                // Give any wrapper/orphan process a brief moment to exit, then
                // verify below; most launches are a single Python process.
                std::thread::sleep(Duration::from_millis(100));
                if find_managed_sidecar_pids_on_port(port).is_empty() {
                    let _ = std::fs::remove_file(&path);
                    tracing::info!(port, "Stopped managed neural sidecar gracefully");
                    return true;
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(pid) = v.get("pid").and_then(|x| x.as_u64()).map(|p| p as u32) {
                if let Ok(mut sys) = sysinfo::System::new() {
                    let target = sysinfo::Pid::from_u32(pid);
                    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[target]), false);
                    if let Some(proc_info) = sys.process(target) {
                        let recorded_started_at = v.get("started_at").and_then(|x| x.as_u64());
                        let args: Vec<String> = proc_info
                            .cmd()
                            .iter()
                            .map(|s| s.to_string_lossy().to_string())
                            .collect();
                        let live = process_status_is_live(proc_info.status());
                        if live
                            && !args.is_empty()
                            && matches_managed_sidecar_cmd(&args)
                            && process_start_time_matches(
                                recorded_started_at,
                                proc_info.start_time(),
                            )
                        {
                            if proc_info.kill() {
                                stopped_any = true;
                                for _ in 0..15 {
                                    std::thread::sleep(Duration::from_millis(100));
                                    sys.refresh_processes(
                                        sysinfo::ProcessesToUpdate::Some(&[target]),
                                        false,
                                    );
                                    if sys.process(target).is_none() {
                                        break;
                                    }
                                }
                                tracing::info!(port, pid, "Stopped managed neural sidecar");
                            }
                        } else if live && !args.is_empty() {
                            tracing::warn!(
                                port,
                                pid,
                                "Refusing to kill PID from stale sidecar job file; process identity no longer matches"
                            );
                        } else {
                            tracing::debug!(
                                port,
                                pid,
                                "Sidecar job PID already exited; clearing stale job file"
                            );
                        }
                    }
                }
            }
        }
        let _ = std::fs::remove_file(&path);
    }

    let orphan_pids = find_managed_sidecar_pids_on_port(port);
    if !orphan_pids.is_empty() {
        if let Ok(mut sys) = sysinfo::System::new() {
            let targets: Vec<sysinfo::Pid> = orphan_pids
                .iter()
                .map(|p| sysinfo::Pid::from_u32(*p))
                .collect();
            sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&targets), false);
            for target in &targets {
                if let Some(proc_info) = sys.process(*target) {
                    if proc_info.kill() {
                        stopped_any = true;
                        tracing::info!(
                            port,
                            pid = target.as_u32(),
                            "Stopped orphaned managed neural sidecar"
                        );
                    }
                }
            }
            for _ in 0..15 {
                std::thread::sleep(Duration::from_millis(100));
                sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&targets), false);
                if targets.iter().all(|t| sys.process(*t).is_none()) {
                    break;
                }
            }
        }
    }
    stopped_any
}

/// Stop all known VoxForge-managed sidecars during desktop exit or self-restart
/// so updated builds never inherit a stale or broken orphaned sidecar.
pub fn stop_managed_sidecars() {
    for port in [9000u16, 8880u16, 9880u16, 8000u16] {
        let _ = stop_managed_sidecar_on_port(port);
    }
}

pub(crate) fn sidecar_job_state_path(port: u16) -> PathBuf {
    crate::routes::setup::active_data_dir()
        .join("logs")
        .join(format!("neural_sidecar_{port}.job.json"))
}

fn url_port(url: &str, default: u16) -> u16 {
    url.rsplit(':')
        .next()
        .and_then(|p| p.trim_end_matches('/').parse::<u16>().ok())
        .unwrap_or(default)
}

/// Tolerance between the persisted job timestamp and the OS process start
/// time (both whole seconds from epoch) to absorb spawn/write/clock skew.
const SIDECAR_JOB_START_TIME_TOLERANCE_SECS: u64 = 5;

fn process_status_is_live(status: sysinfo::ProcessStatus) -> bool {
    !matches!(
        status,
        sysinfo::ProcessStatus::Zombie | sysinfo::ProcessStatus::Dead
    )
}

fn process_start_time_matches(recorded_started_at: Option<u64>, actual_start_time: u64) -> bool {
    match recorded_started_at {
        Some(expected) if expected > 0 && actual_start_time > 0 => {
            expected.abs_diff(actual_start_time) <= SIDECAR_JOB_START_TIME_TOLERANCE_SECS
        }
        // Older job files may lack started_at, and some hosts cannot report a
        // process start time; do not reject a live process in those cases.
        _ => true,
    }
}

pub(crate) fn write_job_state_atomic(path: &std::path::Path, state: &Value) -> std::io::Result<()> {
    let payload = serde_json::to_string_pretty(state).map_err(std::io::Error::other)?;
    let tmp = path.with_extension(format!(
        "{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(&tmp, &payload)?;
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(rename_err) => {
            // Some Windows filesystems reject rename-over-existing; fall back to
            // an in-place write so a stale marker never blocks launch state.
            let _ = std::fs::remove_file(&tmp);
            std::fs::write(path, &payload).map_err(|_| rename_err)
        }
    }
}

fn launch_job_process_at(path: &std::path::Path) -> Option<(u32, Option<String>)> {
    let raw = std::fs::read_to_string(path).ok()?;
    let Ok(v) = serde_json::from_str::<Value>(&raw) else {
        // Job files are written atomically now; malformed content is stale.
        let _ = std::fs::remove_file(path);
        return None;
    };
    let Some(pid) = v.get("pid").and_then(|x| x.as_u64()).map(|p| p as u32) else {
        let _ = std::fs::remove_file(path);
        return None;
    };
    let Ok(mut sys) = sysinfo::System::new() else {
        return None;
    };
    let target = sysinfo::Pid::from_u32(pid);
    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[target]), false);
    let live = sys
        .process(target)
        .map(|proc| {
            process_status_is_live(proc.status())
                && process_start_time_matches(
                    v.get("started_at").and_then(|x| x.as_u64()),
                    proc.start_time(),
                )
        })
        .unwrap_or(false);
    if live {
        Some((
            pid,
            v.get("log_path")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
        ))
    } else {
        // Process is gone, a zombie, or the PID was reused by another program:
        // clear the stale marker so the UI does not report a phantom loader.
        let _ = std::fs::remove_file(path);
        None
    }
}

pub(crate) fn launch_job_process(port: u16) -> Option<(u32, Option<String>)> {
    launch_job_process_at(&sidecar_job_state_path(port))
}

pub(crate) fn remove_job_state_if_owned(path: &std::path::Path, pid: u32, started_at: Option<u64>) {
    let Some(v) = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    else {
        return;
    };
    if v.get("pid").and_then(|p| p.as_u64()) != Some(u64::from(pid)) {
        return;
    }
    if let (Some(expected), Some(recorded)) =
        (started_at, v.get("started_at").and_then(|s| s.as_u64()))
    {
        if expected != recorded {
            return;
        }
    }
    let _ = std::fs::remove_file(path);
}

/// Reap the launched sidecar when it exits so Unix never leaves a zombie and
/// the job marker is removed only if it still belongs to this launch.
pub(crate) fn reap_sidecar_child(
    mut child: std::process::Child,
    pid: u32,
    started_at: Option<u64>,
    job_path: std::path::PathBuf,
) {
    let _ = child.wait();
    remove_job_state_if_owned(&job_path, pid, started_at);
}

/// If a previously launched sidecar process is still alive but its port is not
/// yet serving `/health` (weights still loading), expose it as `starting` so
/// the UI does not misreport the load as "offline" and offer a duplicate launch.
fn annotate_launch_state(status: &mut RuntimeEndpointStatus, port: u16) {
    if let Some((pid, log_path)) = launch_job_process(port) {
        // Only call an alive-but-unreachable process "starting". A reachable
        // process that failed to load its backend is not "starting" — expose
        // its pid/log so the UI can show the failure detail instead.
        if !status.running && !status.ready {
            status.starting = true;
        }
        status.pid = Some(pid);
        status.log_path = log_path;
    }
}

fn managed_python_unusable_problem(
    warning: Option<&str>,
    instance: &str,
) -> (StatusCode, Json<ProblemDetails>) {
    let detail = warning
        .map(str::to_string)
        .unwrap_or_else(|| {
            "The managed Full Cloning Python environment could not be started. Re-run Runtime Setup to repair it."
                .to_string()
        });
    (
        StatusCode::FAILED_DEPENDENCY,
        Json(ProblemDetails {
            problem_type: "https://voxforge.org/errors/managed-python-unusable".to_string(),
            title: "Managed Python Runtime Unusable".to_string(),
            status: StatusCode::FAILED_DEPENDENCY.as_u16(),
            detail,
            instance: instance.to_string(),
        }),
    )
}

/// Auto-start the neural sidecar at server boot when the user completed setup
/// with the Full Cloning profile and OmniVoice is installed. Runs in the
/// background so server startup is never blocked by torch/weight loading.
pub async fn maybe_autostart_sidecar() {
    if std::env::var("VOXFORGE_AUTOSTART_SIDECAR")
        .map(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "off" | "no"
            )
        })
        .unwrap_or(false)
    {
        return;
    }
    let cfg = crate::routes::setup::load_desktop_config();
    if !cfg
        .runtime_profile
        .trim()
        .eq_ignore_ascii_case("full_cloning")
    {
        return;
    }
    if !cfg.omnivoice_license_acknowledged {
        tracing::info!(
            "Skipping sidecar auto-start: full_cloning was configured without an explicit OmniVoice CC-BY-NC acknowledgment"
        );
        return;
    }
    let url = std::env::var("VOXFORGE_SIDECAR_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:9000".to_string());
    let port = url_port(&url, 9000);
    let probe = probe_http_health(&url).await;
    let should_replace_managed = probe.running
        && (!probe.ready || sidecar_probe_is_stale(&probe, port))
        && has_managed_sidecar_on_port(port);
    if probe.running && !should_replace_managed {
        crate::sidecar_supervisor::supervisor().note_running(
            port,
            &url,
            probe.backend.clone(),
            probe.ready,
        );
        if probe.ready {
            tracing::info!(
                url = %url,
                backend = ?probe.backend,
                device = ?probe.device,
                "Neural sidecar already running"
            );
        }
        return;
    }
    if should_replace_managed {
        tracing::info!(
            url = %url,
            ready = probe.ready,
            "Replacing unhealthy or outdated managed neural sidecar"
        );
    }
    let resolution = probe_python_executable_detailed().await;
    if let Some(warning) = &resolution.warning {
        tracing::warn!(warning = %warning, "Neural sidecar auto-start runtime diagnostic");
    }
    let Some(py) = resolution.executable else {
        return;
    };
    if !probe_python_has_omnivoice(&py).await {
        tracing::info!(
            "Skipping sidecar auto-start: Full Cloning profile is selected but OmniVoice is not installed in the managed Python environment"
        );
        return;
    }
    let autostart_payload = serde_json::json!({
        "backend": "omnivoice",
        "port": port,
        "acknowledge_license": true,
        "restart": should_replace_managed
    })
    .to_string();
    match start_sidecar_handler(axum::body::Bytes::from(autostart_payload)).await {
        Ok(Json(v)) => tracing::info!(result = %v, "Auto-start requested for neural sidecar"),
        Err((_, Json(err))) => {
            tracing::warn!(detail = %err.detail, "Neural sidecar auto-start failed")
        }
    }
}

/// Remember the user's explicit OmniVoice license acknowledgment from the
/// runtime start confirmation so background auto-start remains allowed.
fn record_omnivoice_license_acknowledgment_in(data_dir: &Path) -> Result<bool, String> {
    let mut cfg = crate::routes::setup::load_desktop_config_from(data_dir);
    if cfg.omnivoice_license_acknowledged {
        return Ok(false);
    }
    if !cfg
        .runtime_profile
        .trim()
        .eq_ignore_ascii_case("full_cloning")
    {
        return Ok(false);
    }
    cfg.omnivoice_license_acknowledged = true;
    crate::routes::setup::save_desktop_config_to(data_dir, &cfg)?;
    Ok(true)
}

fn record_omnivoice_license_acknowledgment() {
    match record_omnivoice_license_acknowledgment_in(&crate::routes::setup::active_data_dir()) {
        Ok(true) => {
            tracing::info!("Recorded explicit OmniVoice license acknowledgment in desktop config")
        }
        Ok(false) => {}
        Err(err) => tracing::warn!(
            error = %err,
            "Failed saving OmniVoice license acknowledgment to desktop config"
        ),
    }
}

/// POST /v1/system/sidecar/prewarm — best-effort background warm-up for an
/// idle-stopped sidecar. Triggered by UI focus/interaction. Never blocks and
/// honors VOXFORGE_AUTOSTART_SIDECAR plus the saved runtime/consent config.
pub async fn prewarm_sidecar_handler() -> Json<Value> {
    let status = crate::sidecar_supervisor::supervisor().prewarm_async();
    if matches!(status, "warming" | "starting" | "ready") {
        // The background warm-up may have just spawned or stopped the process;
        // drop cached host telemetry so a page opened at the same moment sees
        // "starting"/live instead of a stale stopped snapshot.
        invalidate_runtime_status_cache().await;
    }
    tracing::debug!(status, "Neural sidecar prewarm request");
    Json(json!({
        "status": status,
        "accepted": matches!(status, "warming" | "starting" | "ready"),
    }))
}

/// POST /v1/system/sidecar/start — start the local Python neural sidecar in the background.
pub async fn start_sidecar_handler(
    body: axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<ProblemDetails>)> {
    let req: StartSidecarRequest = if body.is_empty() {
        StartSidecarRequest::default()
    } else {
        serde_json::from_slice(&body).map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/invalid-json".to_string(),
                    title: "Invalid Request Body".to_string(),
                    status: 400,
                    detail: format!(
                        "Sidecar launch options must be a JSON object; failed to parse body: {e}"
                    ),
                    instance: "/v1/system/sidecar/start".to_string(),
                }),
            )
        })?
    };

    let (backend, port) =
        resolve_sidecar_launch_args(req.backend.as_deref(), req.port).map_err(|detail| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/invalid-sidecar-config".to_string(),
                    title: "Invalid Sidecar Launch Config".to_string(),
                    status: 400,
                    detail,
                    instance: "/v1/system/sidecar/start".to_string(),
                }),
            )
        })?;

    if let Some(notice) = sidecar_backend_license(&backend) {
        if !req.acknowledge_license.unwrap_or(false) {
            return Err(runtime_license_acknowledgment_problem(
                &format!("Sidecar backend '{backend}'"),
                &notice,
                "/v1/system/sidecar/start",
            ));
        }
        // Persist an explicit OmniVoice acknowledgment made from the runtime
        // start dialog so background prewarm/lazy starts stay authorized after
        // the sidecar later idles out or the app restarts.
        if backend == "omnivoice" {
            record_omnivoice_license_acknowledgment();
        }
    }

    // Serialize launch/restart with the supervisor's transition lock: lazy
    // request starts and manual UI starts must never race on the same port.
    let supervisor = crate::sidecar_supervisor::supervisor();
    let _launch_guard = match supervisor.try_begin_control() {
        Some(guard) => guard,
        None => {
            return Err((
                StatusCode::CONFLICT,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/sidecar-start-in-progress"
                        .to_string(),
                    title: "Sidecar Start Already In Progress".to_string(),
                    status: 409,
                    detail: "A neural sidecar launch or restart is already in progress."
                        .to_string(),
                    instance: "/v1/system/sidecar/start".to_string(),
                }),
            ))
        }
    };

    let target_url = format!("http://127.0.0.1:{port}");
    if req.restart.unwrap_or(false) {
        let _ = stop_managed_sidecar_on_port(port);
        supervisor.note_stopped(port);
        invalidate_runtime_status_cache().await;
    }
    let existing = probe_http_health(&target_url).await;
    if existing.running {
        supervisor.note_running(
            port,
            &target_url,
            existing.backend.clone().or(Some(backend.clone())),
            existing.ready,
        );
        invalidate_runtime_status_cache().await;
        return Ok(Json(json!({
            "status": "already_running",
            "backend": existing.backend.clone().unwrap_or(backend.clone()),
            "requested_backend": backend,
            "port": port,
            "url": target_url,
            "running": true,
            "ready": existing.ready,
            "device": existing.device,
            "device_name": existing.device_name,
            "torch_version": existing.torch_version,
            "cuda_available": existing.cuda_available,
            "python_executable": existing.python_executable,
            "device_fallback": existing.device_fallback,
            "device_fallback_reason": existing.device_fallback_reason,
            "cloning_capable": existing.cloning_capable,
            "error": existing.error,
            "message": if existing.ready {
                format!(
                    "Neural sidecar ({}) is already active on {target_url}",
                    existing.backend.as_deref().unwrap_or(&backend)
                )
            } else {
                format!(
                    "Neural sidecar is running on {target_url} but not ready: {}",
                    existing.error.unwrap_or_else(|| "backend unavailable".to_string())
                )
            }
        })));
    }
    // A process launched earlier may still be loading weights before binding
    // its port. Never spawn a second copy on the same port.
    if let Some((pid, log_path)) = launch_job_process(port) {
        supervisor.note_starting(port, &target_url, Some(backend.clone()), log_path.clone());
        invalidate_runtime_status_cache().await;
        return Ok(Json(json!({
            "status": "already_starting",
            "backend": backend,
            "requested_backend": backend,
            "port": port,
            "pid": pid,
            "url": target_url,
            "log_path": log_path,
            "running": false,
            "ready": false,
            "starting": true,
            "cloning_capable": false,
            "message": format!(
                "Neural sidecar on {target_url} is already loading (pid {pid}); check readiness shortly."
            )
        })));
    }
    let python_resolution = probe_python_executable_detailed().await;
    let cfg = crate::routes::setup::load_desktop_config();
    let full_cloning_profile = cfg
        .runtime_profile
        .trim()
        .eq_ignore_ascii_case("full_cloning");
    if python_resolution.managed_venv_failed && full_cloning_profile {
        return Err(managed_python_unusable_problem(
            python_resolution.warning.as_deref(),
            "/v1/system/sidecar/start",
        ));
    }
    if let Some(warning) = &python_resolution.warning {
        tracing::warn!(warning = %warning, "Starting neural sidecar with fallback Python runtime");
    }
    let python_exe = python_resolution.executable.ok_or_else(|| {
        let detail = python_resolution.warning.clone().unwrap_or_else(|| {
            "Python executable was not found on PATH. Install Python 3.10+ to run the local neural sidecar."
                .to_string()
        });
        (
            StatusCode::FAILED_DEPENDENCY,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/python-not-found".to_string(),
                title: "Python Runtime Missing".to_string(),
                status: StatusCode::FAILED_DEPENDENCY.as_u16(),
                detail,
                instance: "/v1/system/sidecar/start".to_string(),
            }),
        )
    })?;

    let script_path = find_sidecar_script().ok_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/sidecar-script-missing".to_string(),
                title: "Sidecar Script Not Found".to_string(),
                status: 404,
                detail: "Could not locate or materialize scripts/neural_sidecar.py.".to_string(),
                instance: "/v1/system/sidecar/start".to_string(),
            }),
        )
    })?;

    let log_dir = crate::routes::setup::active_data_dir().join("logs");
    if let Err(e) = std::fs::create_dir_all(&log_dir) {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/sidecar-log-failed".to_string(),
                title: "Sidecar Launch Error".to_string(),
                status: 500,
                detail: format!(
                    "Failed to create sidecar log directory {}: {e}",
                    log_dir.display()
                ),
                instance: "/v1/system/sidecar/start".to_string(),
            }),
        ));
    }
    let log_path = log_dir.join(format!("neural_sidecar_{port}.log"));
    let log_file_out = std::fs::File::create(&log_path).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/sidecar-log-failed".to_string(),
                title: "Sidecar Launch Error".to_string(),
                status: 500,
                detail: format!(
                    "Failed to create sidecar log file {}: {e}",
                    log_path.display()
                ),
                instance: "/v1/system/sidecar/start".to_string(),
            }),
        )
    })?;
    let log_file_err = log_file_out.try_clone().map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/sidecar-log-failed".to_string(),
                title: "Sidecar Launch Error".to_string(),
                status: 500,
                detail: format!("Failed cloning sidecar log handle: {e}"),
                instance: "/v1/system/sidecar/start".to_string(),
            }),
        )
    })?;

    let mut cmd = std::process::Command::new(&python_exe);
    cmd.arg(&script_path).arg("--port").arg(port.to_string());
    if backend != "auto" {
        cmd.arg("--backend").arg(&backend);
    }
    cmd.arg("--parent-pid").arg(std::process::id().to_string());
    cmd.env(
        voxforge_core::sidecar_auth::SIDECAR_TOKEN_ENV,
        voxforge_core::sidecar_auth::token(),
    );
    cmd.stdout(std::process::Stdio::from(log_file_out))
        .stderr(std::process::Stdio::from(log_file_err));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = cmd.spawn().map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/sidecar-spawn-failed".to_string(),
                title: "Sidecar Spawn Failed".to_string(),
                status: 500,
                detail: format!("Failed spawning neural sidecar: {e}"),
                instance: "/v1/system/sidecar/start".to_string(),
            }),
        )
    })?;

    let pid = child.id();
    supervisor.note_starting(port, &target_url, Some(backend.clone()), None);
    let job_path = sidecar_job_state_path(port);
    if let Some(parent) = job_path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            tracing::warn!(error = %e, path = %parent.display(), "Failed to create sidecar state directory");
        }
    }
    let started_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let job_state = json!({
        "pid": pid,
        "port": port,
        "backend": backend,
        "url": target_url,
        "script_hash": embedded_sidecar_hash(),
        "log_path": log_path.to_string_lossy(),
        "started_at": started_at,
        "parent_pid": std::process::id()
    });
    if let Err(e) = write_job_state_atomic(&job_path, &job_state) {
        tracing::warn!(error = %e, path = %job_path.display(), "Failed to persist sidecar launch state");
    }

    // Poll briefly so fast backends report live immediately and early exits
    // surface the log tail instead of looking like a successful launch.
    let mut health = RuntimeEndpointStatus::default();
    for attempt in 0..20 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        if let Ok(Some(exit_status)) = child.try_wait() {
            let log_tail = tokio::fs::read_to_string(&log_path)
                .await
                .unwrap_or_default();
            remove_job_state_if_owned(&job_path, pid, Some(started_at));
            supervisor.note_stopped(port);
            return Err((
                StatusCode::FAILED_DEPENDENCY,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/sidecar-exited-early".to_string(),
                    title: "Neural Sidecar Exited Immediately".to_string(),
                    status: StatusCode::FAILED_DEPENDENCY.as_u16(),
                    detail: format!(
                        "Sidecar exited with status {exit_status}. Check dependencies or logs ({}): {}",
                        log_path.display(),
                        log_tail
                            .lines()
                            .rev()
                            .take(6)
                            .collect::<Vec<_>>()
                            .join(" | ")
                    ),
                    instance: "/v1/system/sidecar/start".to_string(),
                }),
            ));
        }
        health = probe_http_health(&target_url).await;
        if health.running {
            break;
        }
    }
    let is_up = health.running;
    supervisor.note_running(
        port,
        &target_url,
        if health.ready && health.backend.is_some() {
            health.backend.clone()
        } else {
            Some(backend.clone())
        },
        health.ready,
    );
    // The returned sidecar/health state feeds both probes, so drop the cached
    // host inspection; a fresh GET should reflect what was just started/stopped.
    invalidate_runtime_status_cache().await;

    // Hand the still-running child to a waiter so Unix reaps it on exit and the
    // job marker is cleared; without this the sidecar becomes a zombie child and
    // runtime status can stay stuck on "starting" until the server restarts.
    let reaper_job_path = job_path.clone();
    std::thread::spawn(move || reap_sidecar_child(child, pid, Some(started_at), reaper_job_path));

    Ok(Json(json!({
        "status": if is_up { "running" } else { "starting" },
        "backend": if health.ready && health.backend.is_some() { health.backend.clone().unwrap() } else { backend.clone() },
        "requested_backend": backend,
        "port": port,
        "pid": pid,
        "url": target_url,
        "log_path": log_path.to_string_lossy(),
        "running": is_up,
        "ready": health.ready,
        "device": health.device,
        "device_name": health.device_name,
        "torch_version": health.torch_version,
        "cuda_available": health.cuda_available,
        "python_executable": health.python_executable,
        "device_fallback": health.device_fallback,
        "device_fallback_reason": health.device_fallback_reason,
        "cloning_capable": health.cloning_capable,
        "error": health.error,
        "message": if is_up && health.ready {
            format!(
                "Neural sidecar ({}) is ready at {target_url}{}",
                health.backend.as_deref().unwrap_or(&backend),
                health
                    .device
                    .as_deref()
                    .map(|d| format!(" on {d}"))
                    .unwrap_or_default()
            )
        } else if is_up {
            format!("Neural sidecar is live at {target_url} but reported: {}", health.error.unwrap_or_else(|| "not ready".to_string()))
        } else {
            format!("Neural sidecar ({backend}) is loading weights on {target_url} (pid {pid}); check readiness shortly.")
        }
    })))
}

/// POST /v1/system/runtimes/install — install allowlisted Python speech runtime package via pip.
pub async fn install_runtime_package_handler(
    Json(payload): Json<InstallRuntimePackageRequest>,
) -> Result<Json<Value>, (StatusCode, Json<ProblemDetails>)> {
    let packages = resolve_runtime_install_packages(&payload.package).map_err(|detail| {
        (
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/invalid-runtime-package".to_string(),
                title: "Invalid Runtime Package".to_string(),
                status: 400,
                detail,
                instance: "/v1/system/runtimes/install".to_string(),
            }),
        )
    })?;

    if let Some(notice) = runtime_install_target_license(&payload.package) {
        if !payload.acknowledge_license.unwrap_or(false) {
            return Err(runtime_license_acknowledgment_problem(
                &format!("Runtime package '{}'", payload.package),
                &notice,
                "/v1/system/runtimes/install",
            ));
        }
    }

    let python_resolution = probe_python_executable_detailed().await;
    // Fail closed instead of silently pip-installing into a system fallback
    // Python when the managed venv exists but could not be repaired/started.
    if python_resolution.managed_venv_failed {
        return Err(managed_python_unusable_problem(
            python_resolution.warning.as_deref(),
            "/v1/system/runtimes/install",
        ));
    }
    let python_exe = python_resolution.executable.ok_or_else(|| {
        (
            StatusCode::FAILED_DEPENDENCY,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/python-not-found".to_string(),
                title: "Python Runtime Missing".to_string(),
                status: StatusCode::FAILED_DEPENDENCY.as_u16(),
                detail:
                    "Python executable not found on PATH; cannot install Python speech packages."
                        .to_string(),
                instance: "/v1/system/runtimes/install".to_string(),
            }),
        )
    })?;

    if let Some(py_ver) = probe_python_minor_version(&python_exe).await {
        if let Err(detail) = check_package_python_compat(&payload.package, py_ver) {
            return Err((
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/python-version-incompatible"
                        .to_string(),
                    title: "Incompatible Python Version".to_string(),
                    status: StatusCode::UNPROCESSABLE_ENTITY.as_u16(),
                    detail,
                    instance: "/v1/system/runtimes/install".to_string(),
                }),
            ));
        }
    }

    // Serialize package installs: concurrent pip runs into the same managed
    // venv can corrupt dist-info and race on the runtime status cache.
    let install_lock = RUNTIME_PACKAGE_INSTALL_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _install_guard = match install_lock.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return Err((
                StatusCode::CONFLICT,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/runtime-install-in-progress"
                        .to_string(),
                    title: "Runtime Installation Already Running".to_string(),
                    status: 409,
                    detail: "Another runtime package install is already in progress. Wait for it to finish first."
                        .to_string(),
                    instance: "/v1/system/runtimes/install".to_string(),
                }),
            ))
        }
    };

    let mut args = vec!["-m", "pip", "install", "--quiet"];
    args.extend(packages.iter().copied());

    // The PyTorch sidecar packages (torch, whisper, omnivoice) are multi-GB; a
    // 3-minute budget aborted legitimate installs on ordinary connections.
    let mut pip_cmd = tokio::process::Command::new(&python_exe);
    suppress_console_window(&mut pip_cmd);
    // Dropping the timed-out future must terminate the child, not leave pip
    // running in the background mutating the venv after we returned 504.
    pip_cmd.kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(1800), pip_cmd.args(&args).output())
        .await
        .map_err(|_| {
            (
                StatusCode::GATEWAY_TIMEOUT,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/runtime-install-timeout".to_string(),
                    title: "Runtime Installation Timed Out".to_string(),
                    status: StatusCode::GATEWAY_TIMEOUT.as_u16(),
                    detail: format!(
                        "pip install for '{}' exceeded 1800 seconds.",
                        payload.package
                    ),
                    instance: "/v1/system/runtimes/install".to_string(),
                }),
            )
        })?
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/runtime-install-error".to_string(),
                    title: "Runtime Installation Error".to_string(),
                    status: 500,
                    detail: format!("Failed invoking pip install: {e}"),
                    instance: "/v1/system/runtimes/install".to_string(),
                }),
            )
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err((
            StatusCode::BAD_GATEWAY,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/runtime-install-failed".to_string(),
                title: "Runtime Package Install Failed".to_string(),
                status: StatusCode::BAD_GATEWAY.as_u16(),
                detail: format_runtime_install_error(
                    &payload.package,
                    &output.status.to_string(),
                    &stderr,
                ),
                instance: "/v1/system/runtimes/install".to_string(),
            }),
        ));
    }

    invalidate_runtime_status_cache().await;

    Ok(Json(json!({
        "status": "installed",
        "package": payload.package,
        "installed_specs": packages,
        "message": format!("Successfully installed runtime package '{}'.", payload.package)
    })))
}

/// POST /v1/system/runtimes/install-native — install standalone native runtime binary (e.g. Piper C++ engine; no Python required).
pub async fn install_native_runtime_handler(
    Json(payload): Json<InstallNativeRuntimeRequest>,
) -> Result<Json<Value>, (StatusCode, Json<ProblemDetails>)> {
    let target = payload.target.trim().to_ascii_lowercase();
    if target != "piper" {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/invalid-native-runtime".to_string(),
                title: "Unsupported Native Runtime".to_string(),
                status: 400,
                detail: format!(
                    "Unknown native binary target '{target}'. Supported targets: piper."
                ),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        ));
    }

    // Serialize native runtime installs and re-check after acquiring the lock:
    // two requests could otherwise both pass the exists() check and extract over
    // each other via the shared archive path.
    let piper_lock = NATIVE_PIPER_INSTALL_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _piper_guard = match piper_lock.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return Err((
                StatusCode::CONFLICT,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/native-install-in-progress"
                        .to_string(),
                    title: "Native Runtime Install Already Running".to_string(),
                    status: 409,
                    detail: "A native Piper runtime install is already in progress.".to_string(),
                    instance: "/v1/system/runtimes/install-native".to_string(),
                }),
            ))
        }
    };

    if let Some(existing) = voxforge_engine::piper::managed_piper_binary_path() {
        return Ok(Json(json!({
            "status": "already_installed",
            "target": "piper",
            "python_required": false,
            "binary_path": existing.to_string_lossy(),
            "message": format!("Native Piper runtime already ready at {}", existing.display())
        })));
    }

    let archive_url = resolve_native_piper_archive_url(
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
    .map_err(|detail| {
        (
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/unsupported-platform".to_string(),
                title: "Unsupported Platform".to_string(),
                status: 400,
                detail,
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        )
    })?;

    if !is_trusted_piper_download_url(archive_url) {
        return Err((
            StatusCode::BAD_GATEWAY,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/untrusted-download".to_string(),
                title: "Untrusted Download Origin".to_string(),
                status: StatusCode::BAD_GATEWAY.as_u16(),
                detail: format!(
                    "Refusing to download Piper archive from untrusted URL: {archive_url}"
                ),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        ));
    }

    let bin_root = crate::routes::setup::active_data_dir().join("bin");
    tokio::fs::create_dir_all(&bin_root).await.map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/native-install-dir".to_string(),
                title: "Failed Creating Bin Directory".to_string(),
                status: 500,
                detail: format!("Failed creating {}: {e}", bin_root.display()),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        )
    })?;

    let piper_redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 8 {
            return attempt.error("Too many redirects while downloading Piper archive");
        }
        let url = attempt.url().to_string();
        if is_trusted_piper_download_url(&url) {
            attempt.follow()
        } else {
            attempt.error(format!("Blocked redirect to untrusted host: {url}"))
        }
    });
    let client = reqwest::Client::builder()
        .user_agent(concat!("VoxForge/", env!("CARGO_PKG_VERSION")))
        // Bulk downloads (release binaries, native runtimes) may take minutes on
        // slow links. A total request timeout would abort a transfer that is
        // still making progress, so bound only connection setup and per-read
        // inactivity instead.
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(120))
        .redirect(piper_redirect_policy)
        .build()
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/http-client".to_string(),
                    title: "HTTP Client Error".to_string(),
                    status: 500,
                    detail: e.to_string(),
                    instance: "/v1/system/runtimes/install-native".to_string(),
                }),
            )
        })?;

    let resp = client.get(archive_url).send().await.map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/native-download-failed".to_string(),
                title: "Native Binary Download Failed".to_string(),
                status: StatusCode::BAD_GATEWAY.as_u16(),
                detail: format!("Failed downloading Piper archive from {archive_url}: {e}"),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        )
    })?;

    if !resp.status().is_success() {
        return Err((
            StatusCode::BAD_GATEWAY,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/native-download-failed".to_string(),
                title: "Native Binary Download Failed".to_string(),
                status: StatusCode::BAD_GATEWAY.as_u16(),
                detail: format!("Piper release download returned HTTP {}", resp.status()),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        ));
    }

    if let Some(len) = resp.content_length() {
        if len as usize > MAX_PIPER_ARCHIVE_BYTES {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/native-download-too-large"
                        .to_string(),
                    title: "Piper Archive Too Large".to_string(),
                    status: StatusCode::PAYLOAD_TOO_LARGE.as_u16(),
                    detail: format!(
                        "Piper archive advertises {len} bytes, exceeding the {MAX_PIPER_ARCHIVE_BYTES}-byte safety cap."
                    ),
                    instance: "/v1/system/runtimes/install-native".to_string(),
                }),
            ));
        }
    }

    let mut bytes: Vec<u8> = Vec::new();
    let mut resp = resp;
    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/native-download-failed".to_string(),
                title: "Native Binary Read Failed".to_string(),
                status: StatusCode::BAD_GATEWAY.as_u16(),
                detail: format!("Failed reading Piper archive payload: {e}"),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        )
    })? {
        if bytes.len() + chunk.len() > MAX_PIPER_ARCHIVE_BYTES {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/native-download-too-large"
                        .to_string(),
                    title: "Piper Archive Too Large".to_string(),
                    status: StatusCode::PAYLOAD_TOO_LARGE.as_u16(),
                    detail: format!(
                        "Piper archive exceeded the {MAX_PIPER_ARCHIVE_BYTES}-byte safety cap."
                    ),
                    instance: "/v1/system/runtimes/install-native".to_string(),
                }),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }

    // Digest the downloaded archive. GitHub does not publish checksums for this
    // release, so by default the digest is logged for the operator to pin via
    // VOXFORGE_PIPER_SHA256; if that variable is set, verification is enforced.
    let archive_sha256 = hex::encode(Sha256::digest(&bytes));
    match std::env::var("VOXFORGE_PIPER_SHA256") {
        Ok(expected) if !expected.trim().is_empty() => {
            let expected = expected.trim().to_ascii_lowercase();
            if expected != archive_sha256 {
                return Err((
                    StatusCode::BAD_GATEWAY,
                    Json(ProblemDetails {
                        problem_type: "https://voxforge.org/errors/native-checksum-failed".to_string(),
                        title: "Piper Archive Checksum Failed".to_string(),
                        status: StatusCode::BAD_GATEWAY.as_u16(),
                        detail: format!(
                            "Piper archive SHA-256 mismatch: expected {expected}, got {archive_sha256}"
                        ),
                        instance: "/v1/system/runtimes/install-native".to_string(),
                    }),
                ));
            }
            tracing::info!(sha256 = %archive_sha256, "Verified Piper archive checksum");
        }
        _ => {
            tracing::info!(
                url = %archive_url,
                sha256 = %archive_sha256,
                "Downloaded Piper archive; set VOXFORGE_PIPER_SHA256 to pin this digest"
            );
        }
    }

    let ext = if archive_url.ends_with(".zip") {
        "zip"
    } else {
        "tar.gz"
    };
    let archive_path = bin_root.join(format!(
        "piper_download-{}.{ext}",
        uuid::Uuid::new_v4().simple()
    ));
    tokio::fs::write(&archive_path, &bytes).await.map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/native-extract-failed".to_string(),
                title: "Archive Write Failed".to_string(),
                status: 500,
                detail: format!("Failed writing {}: {e}", archive_path.display()),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        )
    })?;

    let extract_res = if archive_url.ends_with(".zip") {
        let script = format!(
            "Expand-Archive -Path '{}' -DestinationPath '{}' -Force",
            archive_path.display().to_string().replace('\'', "''"),
            bin_root.display().to_string().replace('\'', "''")
        );
        let mut cmd = tokio::process::Command::new("powershell");
        suppress_console_window(&mut cmd);
        cmd.args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &script,
        ])
        .output()
        .await
    } else {
        let mut cmd = tokio::process::Command::new("tar");
        suppress_console_window(&mut cmd);
        cmd.arg("-xzf")
            .arg(&archive_path)
            .arg("-C")
            .arg(&bin_root)
            .output()
            .await
    };

    let _ = tokio::fs::remove_file(&archive_path).await;

    let out = extract_res.map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/native-extract-failed".to_string(),
                title: "Archive Extract Failed".to_string(),
                status: 500,
                detail: format!("Failed extracting Piper archive: {e}"),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        )
    })?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/native-extract-failed".to_string(),
                title: "Archive Extract Failed".to_string(),
                status: 500,
                detail: format!("Extractor failed ({}): {stderr}", out.status),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        ));
    }

    let resolved = voxforge_engine::piper::managed_piper_binary_path().ok_or_else(|| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/native-binary-missing".to_string(),
                title: "Binary Missing After Extract".to_string(),
                status: 500,
                detail: format!(
                    "Extracted Piper archive into {}, but executable was not found.",
                    bin_root.display()
                ),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        )
    })?;

    // Health-probe the extracted binary so a corrupt/truncated archive is never
    // reported as a successful install. `--version` first, falling back to
    // `--help` (some Piper builds only implement the latter).
    let probe_ok = {
        let mut probe = tokio::process::Command::new(&resolved);
        suppress_console_window(&mut probe);
        let first =
            tokio::time::timeout(Duration::from_secs(20), probe.arg("--version").output()).await;
        match first {
            Ok(Ok(o)) if o.status.success() || !o.stdout.is_empty() || !o.stderr.is_empty() => true,
            _ => {
                let mut probe_help = tokio::process::Command::new(&resolved);
                suppress_console_window(&mut probe_help);
                matches!(
                    tokio::time::timeout(
                        Duration::from_secs(20),
                        probe_help.arg("--help").output()
                    )
                    .await,
                    Ok(Ok(o)) if o.status.success() || !o.stdout.is_empty() || !o.stderr.is_empty()
                )
            }
        }
    };
    if !probe_ok {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/native-binary-unhealthy".to_string(),
                title: "Installed Piper Binary Failed Health Check".to_string(),
                status: 500,
                detail: format!(
                    "Extracted Piper binary at {} could not be executed (corrupt or incomplete archive).",
                    resolved.display()
                ),
                instance: "/v1/system/runtimes/install-native".to_string(),
            }),
        ));
    }

    invalidate_runtime_status_cache().await;

    Ok(Json(json!({
        "status": "installed",
        "target": "piper",
        "python_required": false,
        "binary_path": resolved.to_string_lossy(),
        "message": format!("Installed standalone native Piper binary (no Python required) at {}", resolved.display())
    })))
}

fn normalize_restart_exe_path(exe: &Path) -> String {
    let raw = exe.to_string_lossy();
    #[cfg(any(windows, test))]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    raw.into_owned()
}

#[cfg(any(target_os = "windows", test))]
fn escape_ps_single_quoted(input: &str) -> String {
    input.replace('\'', "''")
}

#[cfg(any(target_os = "windows", test))]
fn encode_base64_std(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(any(target_os = "windows", test))]
fn encode_powershell_encoded_command(script: &str) -> String {
    let mut utf16le = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16le.extend_from_slice(&unit.to_le_bytes());
    }
    encode_base64_std(&utf16le)
}

#[cfg(any(target_os = "windows", test))]
fn format_ps_start_process_arg(arg: &str) -> String {
    let needs_win32_quotes = arg.is_empty() || arg.chars().any(|c| c.is_whitespace() || c == '"');
    if !needs_win32_quotes {
        return format!("'{}'", escape_ps_single_quoted(arg));
    }

    let mut win32_quoted = String::with_capacity(arg.len() + 4);
    win32_quoted.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                win32_quoted.push('\\');
            }
            win32_quoted.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                win32_quoted.push('\\');
            }
            win32_quoted.push(ch);
            backslashes = 0;
        }
    }
    for _ in 0..(backslashes * 2) {
        win32_quoted.push('\\');
    }
    win32_quoted.push('"');
    format!("'{}'", escape_ps_single_quoted(&win32_quoted))
}

#[cfg(any(target_os = "windows", test))]
fn build_windows_restart_ps_script(
    pid: u32,
    exe_path: &str,
    work_dir: Option<&str>,
    args: &[String],
) -> String {
    let mut lines = vec![
        format!("Wait-Process -Id {pid} -Timeout 15 -ErrorAction SilentlyContinue"),
        "Start-Sleep -Milliseconds 700".to_string(),
    ];

    let mut start_cmd = format!(
        "Start-Process -FilePath '{}'",
        escape_ps_single_quoted(exe_path)
    );
    if let Some(wd) = work_dir.filter(|w| !w.trim().is_empty()) {
        start_cmd.push_str(&format!(
            " -WorkingDirectory '{}'",
            escape_ps_single_quoted(wd)
        ));
    }
    if !args.is_empty() {
        let quoted_args: Vec<String> = args
            .iter()
            .map(|a| format_ps_start_process_arg(a))
            .collect();
        start_cmd.push_str(&format!(" -ArgumentList @({})", quoted_args.join(", ")));
    }
    lines.push(start_cmd);
    lines.join("; ")
}

#[cfg(any(windows, test))]
fn build_windows_cmd_restart_raw_args(exe_path: &str, args: &[String]) -> String {
    let escaped_exe = exe_path.replace('"', "");
    let escaped_args = args
        .iter()
        .map(|a| format!("\"{}\"", a.replace('"', "")))
        .collect::<Vec<_>>()
        .join(" ");
    if escaped_args.is_empty() {
        format!(r#"/D /S /C "ping -n 3 127.0.0.1 > nul & "{escaped_exe}"""#)
    } else {
        format!(r#"/D /S /C "ping -n 3 127.0.0.1 > nul & "{escaped_exe}" {escaped_args}""#)
    }
}

const WAIT_EXIT_PID_FLAG: &str = "--wait-exit-pid";
const RESTART_PARENT_WAIT_MAX: Duration = Duration::from_secs(20);
const RESTART_SETTLE_DELAY: Duration = Duration::from_millis(650);

/// Register a UI/runtime shutdown hook (e.g. Tauri `AppHandle::exit(0)`) so self-restart tears
/// down windows, tray icons, and single-instance listeners cleanly before kernel process exit.
pub fn register_graceful_exit_handler(handler: std::sync::Arc<dyn Fn() + Send + Sync>) {
    let _ = GRACEFUL_EXIT_HANDLER.set(handler);
}

fn resolve_restart_log_path() -> PathBuf {
    let base = std::env::var_os("VOXFORGE_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(crate::server::resolve_default_data_dir);
    base.join("logs").join("restart.log")
}

fn append_restart_log(message: &str) {
    let log_path = resolve_restart_log_path();
    if let Some(parent) = log_path.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.len() > 256 * 1024 {
            let rotated = log_path.with_file_name("restart.log.1");
            let _ = std::fs::remove_file(&rotated);
            let _ = std::fs::rename(&log_path, &rotated);
        }
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        use std::io::Write;
        let _ = writeln!(
            file,
            "[{}] [pid={}] {}",
            Utc::now().to_rfc3339(),
            std::process::id(),
            message
        );
    }
}

/// Extract `--wait-exit-pid <pid>` (or `--wait-exit-pid=<pid>`) and return remaining arguments.
pub fn parse_wait_exit_pid_from_os_args<I>(args: I) -> (Option<u32>, Vec<std::ffi::OsString>)
where
    I: IntoIterator<Item = std::ffi::OsString>,
{
    let mut iter = args.into_iter();
    let mut wait_pid = None;
    let mut filtered = Vec::new();
    while let Some(arg) = iter.next() {
        if arg == WAIT_EXIT_PID_FLAG {
            if let Some(next_arg) = iter.next() {
                if let Some(pid) = next_arg.to_str().and_then(|s| s.trim().parse::<u32>().ok()) {
                    wait_pid = Some(pid);
                }
            }
            continue;
        }
        if let Some(raw) = arg.to_str() {
            if let Some(val) = raw.strip_prefix("--wait-exit-pid=") {
                if let Ok(pid) = val.trim().parse::<u32>() {
                    wait_pid = Some(pid);
                }
                continue;
            }
        }
        filtered.push(arg);
    }
    (wait_pid, filtered)
}

fn filter_restart_forward_args(args: &[String]) -> Vec<String> {
    let (_, filtered) = parse_wait_exit_pid_from_os_args(args.iter().map(std::ffi::OsString::from));
    filtered
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect()
}

#[cfg(windows)]
fn wait_for_pid_exit(pid: u32, max_wait: Duration) {
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handles: i32, process_id: u32) -> isize;
        fn WaitForSingleObject(handle: isize, milliseconds: u32) -> u32;
        fn CloseHandle(handle: isize) -> i32;
    }

    let timeout_ms = max_wait.as_millis().min(u32::MAX as u128) as u32;
    // SAFETY: OpenProcess, WaitForSingleObject, and CloseHandle operate on a plain PID value and
    // verify non-zero process handles before waiting or closing.
    unsafe {
        let handle = OpenProcess(SYNCHRONIZE, 0, pid);
        if handle != 0 {
            let wait_res = WaitForSingleObject(handle, timeout_ms);
            let _ = CloseHandle(handle);
            if wait_res == WAIT_TIMEOUT {
                append_restart_log(&format!(
                    "Timed out after {}ms waiting for parent pid={pid} to exit",
                    timeout_ms
                ));
            }
        }
    }
}

#[cfg(not(windows))]
fn wait_for_pid_exit(pid: u32, max_wait: Duration) {
    #[cfg(unix)]
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let deadline = Instant::now() + max_wait;
    #[cfg(unix)]
    if let Ok(raw_pid) = i32::try_from(pid) {
        while Instant::now() < deadline {
            // SAFETY: signal 0 queries process existence without delivering any signal.
            let res = unsafe { kill(raw_pid, 0) };
            if res != 0 && std::io::Error::last_os_error().raw_os_error() != Some(1) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// Wait cleanly for a previous VoxForge instance passed via `--wait-exit-pid <pid>` to exit,
/// then return filtered process arguments with `--wait-exit-pid` removed.
pub fn wait_for_parent_process_exit_if_requested() -> Vec<std::ffi::OsString> {
    let (wait_pid, filtered) = parse_wait_exit_pid_from_os_args(std::env::args_os());
    if let Some(pid) = wait_pid {
        if pid != 0 && pid != std::process::id() {
            append_restart_log(&format!("Waiting for previous instance pid={pid} to exit"));
            wait_for_pid_exit(pid, RESTART_PARENT_WAIT_MAX);
            std::thread::sleep(RESTART_SETTLE_DELAY);
            append_restart_log(&format!(
                "Previous instance pid={pid} exited; continuing startup"
            ));
        }
    }
    filtered
}

/// Detect whether `--version` output belongs to a build (>= 0.9.6) that supports `--wait-exit-pid`.
pub fn parse_version_supports_wait_exit_pid(version_output: &str) -> bool {
    for token in version_output.split_whitespace() {
        if let Some((maj, min, patch, _)) = parse_semver(token) {
            return (maj, min, patch) >= (0, 9, 6);
        }
    }
    false
}

fn exe_supports_wait_exit_pid(exe_path: &str) -> bool {
    let mut cmd = std::process::Command::new(exe_path);
    cmd.arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.output() {
        Ok(out) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            parse_version_supports_wait_exit_pid(&stdout)
        }
        _ => false,
    }
}

#[cfg(windows)]
fn spawn_detached_windows_command<F>(
    build_cmd: F,
    extra_flags: u32,
) -> std::io::Result<(std::process::Child, &'static str)>
where
    F: Fn() -> std::process::Command,
{
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

    // Try escaping any Job Object with KILL_ON_JOB_CLOSE (e.g. Inno Setup, Explorer PCA),
    // falling back when parent sits inside a non-breakaway Job Object (ERROR_ACCESS_DENIED).
    let attempts: [(u32, &'static str); 2] = [
        (
            CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB | extra_flags,
            "breakaway+new_group",
        ),
        (CREATE_NEW_PROCESS_GROUP | extra_flags, "new_group_fallback"),
    ];

    let mut last_err = None;
    for (flags, label) in attempts {
        let mut cmd = build_cmd();
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(flags);
        match cmd.spawn() {
            Ok(child) => return Ok((child, label)),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("Windows restart spawn failed")))
}

fn trigger_graceful_exit() {
    if let Some(handler) = GRACEFUL_EXIT_HANDLER.get() {
        append_restart_log("Invoking registered graceful UI exit handler");
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(1500));
            append_restart_log("Graceful UI exit safety timeout reached; exiting process");
            std::process::exit(0);
        });
        handler();
    } else {
        append_restart_log("Exiting process cleanly via std::process::exit(0)");
        std::process::exit(0);
    }
}

async fn schedule_self_restart(preferred_exe: Option<PathBuf>) -> Result<(), String> {
    let current_exe = std::env::current_exe().map_err(|e| format!("Cannot locate exe: {e}"))?;
    let exe = match preferred_exe {
        Some(p) if p.exists() => p,
        _ => current_exe,
    };
    let normalized_exe = normalize_restart_exe_path(&exe);
    let work_dir = Path::new(&normalized_exe)
        .parent()
        .map(normalize_restart_exe_path);
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    let args = filter_restart_forward_args(&raw_args);
    let current_pid = std::process::id();
    let is_desktop = is_desktop_executable(Path::new(&normalized_exe));

    append_restart_log(&format!(
        "Scheduling self-restart target={} desktop={} args={:?}",
        normalized_exe, is_desktop, args
    ));

    let supports_direct_wait = exe_supports_wait_exit_pid(&normalized_exe);

    #[cfg(windows)]
    let (child_pid, strategy): (u32, String) = {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;

        if supports_direct_wait {
            let direct_extra = if is_desktop { 0 } else { DETACHED_PROCESS };
            let exe_ref = &normalized_exe;
            let wd_ref = work_dir.as_deref();
            let args_ref = &args;
            let pid_str = current_pid.to_string();
            match spawn_detached_windows_command(
                || {
                    let mut c = std::process::Command::new(exe_ref);
                    c.arg(WAIT_EXIT_PID_FLAG).arg(&pid_str).args(args_ref);
                    if let Some(wd) = wd_ref.filter(|w| !w.trim().is_empty()) {
                        c.current_dir(wd);
                    }
                    c
                },
                direct_extra,
            ) {
                Ok((child, label)) => (child.id(), format!("direct:{label}")),
                Err(direct_err) => {
                    append_restart_log(&format!(
                        "Direct spawn failed ({direct_err}); falling back to PowerShell launcher"
                    ));
                    spawn_windows_helper_fallback(
                        current_pid,
                        &normalized_exe,
                        work_dir.as_deref(),
                        &args,
                        CREATE_NO_WINDOW,
                    )?
                }
            }
        } else {
            append_restart_log("Target executable < v0.9.6; using PowerShell restart helper");
            spawn_windows_helper_fallback(
                current_pid,
                &normalized_exe,
                work_dir.as_deref(),
                &args,
                CREATE_NO_WINDOW,
            )?
        }
    };

    #[cfg(not(windows))]
    let (child_pid, strategy): (u32, String) = {
        let mut cmd = std::process::Command::new(&normalized_exe);
        if supports_direct_wait {
            cmd.arg(WAIT_EXIT_PID_FLAG).arg(current_pid.to_string());
        }
        cmd.args(&args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        if let Some(ref wd) = work_dir {
            if !wd.trim().is_empty() {
                cmd.current_dir(wd);
            }
        }
        let child = cmd.spawn().map_err(|err| {
            let msg = format!("Failed spawning restarted process '{normalized_exe}': {err}");
            append_restart_log(&msg);
            tracing::error!(error = %err, exe = %normalized_exe, "Failed spawning restarted process");
            msg
        })?;
        (
            child.id(),
            if supports_direct_wait {
                "unix:direct_wait_pid".to_string()
            } else {
                "unix:direct_legacy".to_string()
            },
        )
    };

    append_restart_log(&format!(
        "Spawned replacement pid={child_pid} via strategy={strategy}; exiting current process"
    ));

    tokio::spawn(async move {
        // Give Axum time to flush HTTP 200 OK back to localhost UI before closing server/window.
        tokio::time::sleep(Duration::from_millis(250)).await;
        trigger_graceful_exit();
    });
    Ok(())
}

#[cfg(windows)]
fn spawn_windows_helper_fallback(
    current_pid: u32,
    normalized_exe: &str,
    work_dir: Option<&str>,
    args: &[String],
    create_no_window: u32,
) -> Result<(u32, String), String> {
    use std::os::windows::process::CommandExt;

    let script = build_windows_restart_ps_script(current_pid, normalized_exe, work_dir, args);
    let encoded = encode_powershell_encoded_command(&script);
    let ps_args = [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        encoded.as_str(),
    ];
    let ps_sysroot = std::env::var("SystemRoot")
        .map(|r| {
            PathBuf::from(r)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
        })
        .ok();

    let ps_res = spawn_detached_windows_command(
        || {
            let mut c = std::process::Command::new("powershell.exe");
            c.args(ps_args);
            c
        },
        create_no_window,
    )
    .or_else(|e| {
        if let Some(ref abs_ps) = ps_sysroot {
            if abs_ps.exists() {
                return spawn_detached_windows_command(
                    || {
                        let mut c = std::process::Command::new(abs_ps);
                        c.args(ps_args);
                        c
                    },
                    create_no_window,
                );
            }
        }
        Err(e)
    });

    match ps_res {
        Ok((child, label)) => Ok((child.id(), format!("powershell:{label}"))),
        Err(ps_err) => {
            tracing::warn!(
                error = %ps_err,
                "PowerShell restart helper unavailable; falling back to cmd raw_arg launcher"
            );
            let raw_cmd = build_windows_cmd_restart_raw_args(normalized_exe, args);
            match spawn_detached_windows_command(
                || {
                    let mut c = std::process::Command::new("cmd.exe");
                    c.raw_arg(&raw_cmd);
                    c
                },
                create_no_window,
            ) {
                Ok((child, label)) => Ok((child.id(), format!("cmd:{label}"))),
                Err(cmd_err) => {
                    let msg = format!(
                        "All Windows restart helpers failed for '{normalized_exe}' (powershell={ps_err}; cmd={cmd_err})"
                    );
                    append_restart_log(&msg);
                    tracing::error!(error = %cmd_err, exe = %normalized_exe, "Failed spawning restart helper");
                    Err(msg)
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};

    #[test]
    fn test_semver_parsing_and_comparison() {
        assert_eq!(parse_semver("v0.6.0"), Some((0, 6, 0, false)));
        assert_eq!(parse_semver("0.5.0"), Some((0, 5, 0, false)));
        assert_eq!(parse_semver("1.2.3-rc.1"), Some((1, 2, 3, true)));
        assert_eq!(parse_semver(""), None);

        assert!(is_newer_version("0.5.0", "0.6.0"));
        assert!(is_newer_version("0.5.0", "v0.5.1"));
        assert!(is_newer_version("0.6.0-rc.1", "0.6.0"));
        assert!(!is_newer_version("0.6.0", "0.6.0"));
        assert!(!is_newer_version("0.6.0", "0.5.0"));
        assert!(!is_newer_version("0.6.0", "0.6.0-rc.1"));

        // Pre-release to pre-release precedence (semver §11): a later rc is
        // newer; numeric identifiers rank below alphanumeric ones.
        assert!(is_newer_version("1.0.0-rc.1", "1.0.0-rc.2"));
        assert!(!is_newer_version("1.0.0-rc.2", "1.0.0-rc.1"));
        assert!(is_newer_version("1.0.0-rc.9", "1.0.0-rc.10"));
        assert!(is_newer_version("1.0.0-alpha", "1.0.0-beta"));
        assert!(is_newer_version("1.0.0-alpha", "1.0.0-alpha.1"));
    }

    #[test]
    fn test_update_progress_percent_and_defaults() {
        assert_eq!(compute_update_percent(0, None), None);
        assert_eq!(compute_update_percent(10, Some(0)), None);
        assert_eq!(compute_update_percent(50, Some(100)), Some(50.0));
        assert_eq!(compute_update_percent(200, Some(100)), Some(100.0));

        let idle = UpdateProgress::default();
        assert!(!idle.active);
        assert_eq!(idle.phase, "idle");
        assert_eq!(idle.bytes_downloaded, 0);
        assert_eq!(idle.percent, None);
    }

    #[tokio::test]
    async fn test_update_progress_handler_returns_live_state() {
        begin_update_progress("downloading", "Downloading test.bin…").await;
        set_update_progress(|p| {
            p.asset_name = "test.bin".to_string();
            p.bytes_downloaded = 25;
            p.total_bytes = Some(100);
            p.percent = compute_update_percent(25, Some(100));
        })
        .await;

        let Json(snapshot) = get_update_progress().await;
        assert!(snapshot.active);
        assert_eq!(snapshot.phase, "downloading");
        assert_eq!(snapshot.bytes_downloaded, 25);
        assert_eq!(snapshot.total_bytes, Some(100));
        assert_eq!(snapshot.percent, Some(25.0));
        assert_eq!(snapshot.message, "Downloading test.bin…");
        assert!(!snapshot.updated_at.is_empty());

        set_update_progress(|p| {
            *p = UpdateProgress::default();
        })
        .await;
    }

    #[test]
    fn test_parse_checksums_txt_extracts_exact_asset_hash() {
        let content = "\
f82d8e7479d0c4d0a55eb522abc4eed38bdc926a6f56c1f46c37ae59e3f79f0f  voxforge-windows-x86_64.exe\n\
0AA4BD3F6243ECDF8F87520B1D06DCC049F1DBFAA1BA457C5AFD20345B5A778F *./VoxForge_Setup_x64.exe\n";

        assert_eq!(
            parse_checksums_txt(content, "voxforge-windows-x86_64.exe").as_deref(),
            Some("f82d8e7479d0c4d0a55eb522abc4eed38bdc926a6f56c1f46c37ae59e3f79f0f")
        );
        assert_eq!(
            parse_checksums_txt(content, "VoxForge_Setup_x64.exe").as_deref(),
            Some("0aa4bd3f6243ecdf8f87520b1d06dcc049f1dbfaa1ba457c5afd20345b5a778f")
        );
        assert_eq!(parse_checksums_txt(content, "missing.exe"), None);
    }

    #[test]
    fn test_trusted_download_url_allowlist() {
        assert!(is_trusted_release_download_url(
            "https://github.com/AMG555/VoxForge/releases/download/v0.6.0/voxforge.exe",
            DEFAULT_RELEASE_API_URL
        ));
        assert!(is_trusted_release_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset/12345",
            DEFAULT_RELEASE_API_URL
        ));
        assert!(!is_trusted_release_download_url(
            "https://evil.example.com/voxforge.exe",
            DEFAULT_RELEASE_API_URL
        ));
        assert!(!is_trusted_release_download_url(
            "http://github.com/AMG555/VoxForge/releases/download/v0.6.0/voxforge.exe",
            DEFAULT_RELEASE_API_URL
        ));
    }

    #[tokio::test]
    async fn test_check_for_updates_from_mock_github_release() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        let (primary, _) =
            resolve_platform_asset_candidates(std::env::consts::OS, std::env::consts::ARCH);
        let expected_hash = "a".repeat(64);
        let sums_body = format!("{expected_hash}  {primary}\n");

        let asset_url = format!("{base}/download/{primary}");
        let sums_url = format!("{base}/download/checksums.txt");
        let release_json = serde_json::json!({
            "tag_name": "v99.0.0",
            "name": "VoxForge v99.0.0",
            "body": "Enterprise self-update test release",
            "published_at": "2026-11-25T00:00:00Z",
            "html_url": format!("{base}/releases/tag/v99.0.0"),
            "assets": [
                {
                    "name": primary,
                    "size": 1234567,
                    "browser_download_url": asset_url
                },
                {
                    "name": "checksums.txt",
                    "size": sums_body.len(),
                    "browser_download_url": sums_url
                }
            ]
        });

        let router = Router::new()
            .route(
                "/releases/latest",
                get(move || {
                    let payload = release_json.clone();
                    async move { Json(payload) }
                }),
            )
            .route(
                "/download/checksums.txt",
                get(move || {
                    let text = sums_body.clone();
                    async move { text }
                }),
            );

        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let res = check_for_updates_from_url(&format!("{base}/releases/latest")).await;
        srv.abort();

        assert_eq!(res.check_status, "ok");
        assert_eq!(res.latest_version.as_deref(), Some("99.0.0"));
        assert!(res.update_available);
        assert_eq!(res.asset_name, primary);
        assert_eq!(res.checksum_sha256.as_deref(), Some(expected_hash.as_str()));
    }

    #[test]
    fn test_runtime_allowlists() {
        assert_eq!(
            resolve_runtime_install_packages("kokoro").unwrap(),
            vec!["kokoro==0.9.4", "soundfile==0.14.0", "misaki[en]==0.9.4"]
        );
        assert_eq!(
            resolve_runtime_install_packages("piper").unwrap(),
            vec!["piper-tts==1.9.2", "pathvalidate==3.3.1"]
        );
        assert_eq!(
            resolve_runtime_install_packages("whisper").unwrap(),
            vec!["openai-whisper==20250625", "faster-whisper==1.2.1"]
        );
        assert_eq!(
            resolve_runtime_install_packages("chatterbox").unwrap(),
            vec!["chatterbox-tts==0.1.7"]
        );
        assert_eq!(
            resolve_runtime_install_packages("kitten").unwrap(),
            vec!["kittenml==0.9.9"]
        );
        assert_eq!(
            resolve_runtime_install_packages("canto").unwrap(),
            vec!["canto-tts==0.1.4"]
        );
        assert_eq!(
            resolve_runtime_install_packages("indicf5").unwrap(),
            vec![
                "torch==2.6.0",
                "torchaudio==2.6.0",
                "soundfile==0.14.0",
                "scipy==1.15.3",
                "pydub==0.25.1",
                "safetensors==0.8.0",
                "huggingface-hub==2.7.0"
            ]
        );
        assert_eq!(
            resolve_runtime_install_packages("demucs").unwrap(),
            vec!["demucs==4.1.0"]
        );
        assert_eq!(
            resolve_runtime_install_packages("pocket").unwrap(),
            vec!["pocket-tts==4.0.1", "soundfile==0.14.0", "scipy==1.15.3"]
        );
        for target in [
            "kokoro",
            "piper",
            "whisper",
            "chatterbox",
            "kitten",
            "canto",
            "indicf5",
            "demucs",
            "pocket",
        ] {
            assert!(
                resolve_runtime_install_packages(target)
                    .unwrap()
                    .iter()
                    .all(|spec| spec.contains("==")),
                "runtime package list for '{target}' must be pinned with == versions"
            );
        }
        assert!(resolve_runtime_install_packages("arbitrary; rm -rf /").is_err());

        assert_eq!(
            resolve_sidecar_launch_args(Some("kokoro"), None).unwrap(),
            ("kokoro".to_string(), 8880)
        );
        assert_eq!(
            resolve_sidecar_launch_args(Some("omnivoice"), Some(9000)).unwrap(),
            ("omnivoice".to_string(), 9000)
        );
        assert_eq!(
            resolve_sidecar_launch_args(Some("indicf5"), Some(9000)).unwrap(),
            ("indicf5".to_string(), 9000)
        );
        assert_eq!(
            resolve_sidecar_launch_args(Some("chatterbox"), Some(9000)).unwrap(),
            ("chatterbox".to_string(), 9000)
        );
        assert_eq!(
            resolve_sidecar_launch_args(Some("kitten"), Some(9000)).unwrap(),
            ("kitten".to_string(), 9000)
        );
        assert_eq!(
            resolve_sidecar_launch_args(Some("canto"), Some(9000)).unwrap(),
            ("canto".to_string(), 9000)
        );
        assert_eq!(
            resolve_sidecar_launch_args(Some("pocket"), Some(9000)).unwrap(),
            ("pocket".to_string(), 9000)
        );
        assert_eq!(
            resolve_sidecar_launch_args(Some("voxcpm"), Some(9000)).unwrap(),
            ("voxcpm".to_string(), 9000)
        );
        assert!(resolve_sidecar_launch_args(Some("bash"), Some(9000)).is_err());
        assert!(resolve_sidecar_launch_args(Some("auto"), Some(22)).is_err());

        assert!(resolve_native_piper_archive_url("windows", "x86_64")
            .unwrap()
            .ends_with("piper_windows_amd64.zip"));
        assert!(resolve_native_piper_archive_url("macos", "aarch64")
            .unwrap()
            .ends_with("piper_macos_aarch64.tar.gz"));
        assert!(resolve_native_piper_archive_url("linux", "x86_64")
            .unwrap()
            .ends_with("piper_linux_x86_64.tar.gz"));
    }

    #[test]
    fn test_kokoro_python_version_compat_and_error_formatting() {
        assert_eq!(parse_python_minor_version("3.11.9\n"), Some((3, 11)));
        assert_eq!(parse_python_minor_version("Python 3.13.2"), Some((3, 13)));
        assert!(check_package_python_compat("kokoro", (3, 11)).is_ok());
        assert!(check_package_python_compat("kokoro", (3, 12)).is_ok());
        let err = check_package_python_compat("kokoro", (3, 13)).unwrap_err();
        assert!(err.contains("3.10–3.12"));
        assert!(err.contains("Offline Studio Voices"));
        let msg = format_runtime_install_error(
            "kokoro",
            "exit code: 1",
            "ERROR: Ignored versions Requires-Python >=3.10,<3.13",
        );
        assert!(msg.contains("Offline Studio Voices"));
        assert!(!msg.contains("ERROR:"));
    }

    #[tokio::test]
    async fn test_probe_http_health_reports_ready_backend_and_unhealthy_state() {
        let ready_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ready_addr = ready_listener.local_addr().unwrap();
        let ready_router = Router::new().route(
            "/health",
            get(|| async {
                Json(serde_json::json!({
                    "status": "ok",
                    "ready": true,
                    "backend": "omnivoice",
                    "device": "cpu",
                    "device_name": "Test CPU",
                    "torch_version": "2.6.0+cpu",
                    "cuda_available": false,
                    "python_executable": "C:\\Python313\\python.exe",
                    "device_fallback": true,
                    "device_fallback_reason": "OmniVoice on cuda failed (No module named 'triton'); using CPU fallback",
                    "cloning_capable": true,
                    "available_backends": {"omnivoice": true, "kokoro": false}
                }))
            }),
        );
        let ready_srv = tokio::spawn(async move {
            let _ = axum::serve(ready_listener, ready_router).await;
        });

        let ready =
            probe_http_health_timeout(&format!("http://{ready_addr}"), Duration::from_millis(800))
                .await;
        ready_srv.abort();
        assert!(ready.running);
        assert!(ready.ready);
        assert_eq!(ready.backend.as_deref(), Some("omnivoice"));
        assert_eq!(ready.device.as_deref(), Some("cpu"));
        assert_eq!(ready.device_name.as_deref(), Some("Test CPU"));
        assert_eq!(ready.torch_version.as_deref(), Some("2.6.0+cpu"));
        assert_eq!(ready.cuda_available, Some(false));
        assert_eq!(
            ready.python_executable.as_deref(),
            Some("C:\\Python313\\python.exe")
        );
        assert!(ready.device_fallback);
        assert_eq!(
            ready.device_fallback_reason.as_deref(),
            Some("OmniVoice on cuda failed (No module named 'triton'); using CPU fallback")
        );
        assert!(ready.cloning_capable);
        assert_eq!(ready.available_backends, vec!["omnivoice".to_string()]);
        assert!(ready.error.is_none());

        let failed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let failed_addr = failed_listener.local_addr().unwrap();
        let failed_router = Router::new().route(
            "/health",
            get(|| async {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(serde_json::json!({
                        "status": "unavailable",
                        "ready": false,
                        "backend": "none",
                        "cloning_capable": false,
                        "error": "CUDA load failed and CPU fallback failed"
                    })),
                )
            }),
        );
        let failed_srv = tokio::spawn(async move {
            let _ = axum::serve(failed_listener, failed_router).await;
        });

        let failed =
            probe_http_health_timeout(&format!("http://{failed_addr}"), Duration::from_millis(800))
                .await;
        failed_srv.abort();
        assert!(failed.running);
        assert!(!failed.ready);
        assert!(!failed.cloning_capable);
        assert_eq!(failed.backend, None);
        assert_eq!(failed.torch_version, None);
        assert_eq!(failed.cuda_available, None);
        assert_eq!(
            failed.error.as_deref(),
            Some("CUDA load failed and CPU fallback failed")
        );

        // CUDA-enabled sidecar probe carries torch/cuda details for the UI.
        let cuda_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cuda_addr = cuda_listener.local_addr().unwrap();
        let cuda_router = Router::new().route(
            "/health",
            get(|| async {
                Json(serde_json::json!({
                    "status": "ok",
                    "ready": true,
                    "backend": "omnivoice",
                    "device": "cuda:0",
                    "device_name": "NVIDIA GeForce GTX 1650",
                    "torch_version": "2.6.0+cu124",
                    "cuda_available": true,
                    "cloning_capable": true
                }))
            }),
        );
        let cuda_srv = tokio::spawn(async move {
            let _ = axum::serve(cuda_listener, cuda_router).await;
        });
        let cuda =
            probe_http_health_timeout(&format!("http://{cuda_addr}"), Duration::from_millis(800))
                .await;
        cuda_srv.abort();
        assert_eq!(cuda.device.as_deref(), Some("cuda:0"));
        assert_eq!(cuda.torch_version.as_deref(), Some("2.6.0+cu124"));
        assert_eq!(cuda.cuda_available, Some(true));
        assert!(!cuda.device_fallback);
        assert!(cuda.device_fallback_reason.is_none());
    }

    #[test]
    fn test_embedded_sidecar_script_materializes() {
        let dir =
            std::env::temp_dir().join(format!("voxforge_sidecar_test_{}", uuid::Uuid::new_v4()));
        let path = materialize_embedded_sidecar_to(&dir).unwrap();
        assert!(path.is_file());
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(content.contains("--backend"));
        assert!(content.contains("--port"));
        assert_eq!(content, EMBEDDED_NEURAL_SIDECAR_PY);
        // Re-running is idempotent
        let path2 = materialize_embedded_sidecar_to(&dir).unwrap();
        assert_eq!(path, path2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_windows_restart_path_and_script_avoid_cmd_quote_corruption() {
        assert_eq!(
            normalize_restart_exe_path(Path::new(
                r"\\?\C:\Program Files\VoxForge\voxforge-desktop.exe"
            )),
            r"C:\Program Files\VoxForge\voxforge-desktop.exe"
        );
        assert_eq!(
            normalize_restart_exe_path(Path::new(r"\\?\UNC\server\share\voxforge.exe")),
            r"\\server\share\voxforge.exe"
        );

        let script = build_windows_restart_ps_script(
            4242,
            r"C:\Users\O'Brien\AppData\Local\VoxForge\voxforge-desktop.exe",
            Some(r"C:\Users\O'Brien\AppData\Local\VoxForge"),
            &["--port".to_string(), "8080".to_string()],
        );
        assert!(script.contains("Wait-Process -Id 4242"));
        assert!(script.contains("Start-Process -FilePath 'C:\\Users\\O''Brien\\AppData\\Local\\VoxForge\\voxforge-desktop.exe'"));
        assert!(
            script.contains("-WorkingDirectory 'C:\\Users\\O''Brien\\AppData\\Local\\VoxForge'")
        );
        assert!(script.contains("-ArgumentList @('--port', '8080')"));
        assert!(!script.contains(r#"\""#));

        let spaced_script = build_windows_restart_ps_script(
            4242,
            r"C:\Users\AMAL GEORGE\VoxForge\voxforge.exe",
            Some(r"C:\Users\AMAL GEORGE\VoxForge"),
            &[
                "--data-dir".to_string(),
                r"C:\Users\O'Brien\My Data\".to_string(),
            ],
        );
        assert!(spaced_script
            .contains(r#"-ArgumentList @('--data-dir', '"C:\Users\O''Brien\My Data\\"')"#));

        let encoded = encode_powershell_encoded_command(&script);
        assert!(!encoded.is_empty());
        assert_eq!(encoded.len() % 4, 0);

        let cmd_raw = build_windows_cmd_restart_raw_args(
            r"C:\Program Files\VoxForge\voxforge-desktop.exe",
            &["--port".to_string(), "8080".to_string()],
        );
        assert!(!cmd_raw.contains("start "));
        assert!(cmd_raw.contains(r#""C:\Program Files\VoxForge\voxforge-desktop.exe""#));
    }

    #[test]
    fn test_parse_wait_exit_pid_and_version_detection() {
        let raw = vec![
            std::ffi::OsString::from("voxforge-desktop.exe"),
            std::ffi::OsString::from("--wait-exit-pid"),
            std::ffi::OsString::from("4242"),
            std::ffi::OsString::from("--port"),
            std::ffi::OsString::from("8080"),
            std::ffi::OsString::from("--wait-exit-pid=9999"),
        ];
        let (pid, filtered) = parse_wait_exit_pid_from_os_args(raw);
        assert_eq!(pid, Some(9999));
        let strings: Vec<String> = filtered
            .into_iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert_eq!(strings, vec!["voxforge-desktop.exe", "--port", "8080"]);

        assert!(!parse_version_supports_wait_exit_pid("voxforge 0.9.5"));
        assert!(!parse_version_supports_wait_exit_pid(
            "voxforge-desktop 0.9.5"
        ));
        assert!(parse_version_supports_wait_exit_pid("voxforge 0.9.6"));
        assert!(parse_version_supports_wait_exit_pid(
            "voxforge-desktop 0.9.6"
        ));
        assert!(parse_version_supports_wait_exit_pid("voxforge 0.10.0"));
        assert!(parse_version_supports_wait_exit_pid("voxforge 1.0.0"));
        assert!(!parse_version_supports_wait_exit_pid("invalid"));
    }

    #[test]
    fn test_wait_for_pid_exit_observes_child_termination() {
        let exe = std::env::current_exe().expect("resolve current_exe");
        let mut child = std::process::Command::new(exe)
            .arg("--help")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn short-lived process");
        let child_pid = child.id();
        wait_for_pid_exit(child_pid, Duration::from_secs(5));
        let status = child.wait().expect("reap short-lived process");
        assert!(status.success());
    }

    #[test]
    fn test_matches_managed_sidecar_cmd_guards_unrelated_pids() {
        assert!(matches_managed_sidecar_cmd(&[
            "python".to_string(),
            r"C:\Users\u\AppData\Roaming\VoxForge\scripts\neural_sidecar.py".to_string(),
            "--port".to_string(),
            "9000".to_string(),
        ]));
        assert!(matches_managed_sidecar_cmd(&[
            "python3".to_string(),
            "/opt/voxforge/NEURAL_SIDECAR.PY".to_string(),
        ]));
        assert!(!matches_managed_sidecar_cmd(&[
            "python".to_string(),
            "-m".to_string(),
            "uvicorn".to_string(),
            "app.main:app".to_string(),
        ]));
        assert!(matches_managed_sidecar_cmd_for_port(
            &[
                "python.exe".to_string(),
                r"C:\VoxForge\scripts\neural_sidecar.py".to_string(),
                "--port".to_string(),
                "9000".to_string(),
            ],
            9000
        ));
        assert!(matches_managed_sidecar_cmd_for_port(
            &[
                "python3".to_string(),
                "/opt/voxforge/neural_sidecar.py".to_string(),
                "--port=9000".to_string(),
            ],
            9000
        ));
        assert!(!matches_managed_sidecar_cmd_for_port(
            &[
                "python.exe".to_string(),
                r"C:\VoxForge\scripts\neural_sidecar.py".to_string(),
                "--port".to_string(),
                "8880".to_string(),
            ],
            9000
        ));
        assert_eq!(embedded_sidecar_hash().len(), 16);

        let expected = embedded_sidecar_hash();
        let fresh = RuntimeEndpointStatus {
            running: true,
            ready: true,
            script_hash: Some(expected.clone()),
            ..Default::default()
        };
        assert!(!sidecar_probe_is_stale(&fresh, 19999));

        let mismatched = RuntimeEndpointStatus {
            running: true,
            ready: true,
            script_hash: Some("0000000000000000".to_string()),
            ..Default::default()
        };
        assert!(sidecar_probe_is_stale(&mismatched, 19999));

        let missing_hash = RuntimeEndpointStatus {
            running: true,
            ready: true,
            script_hash: None,
            ..Default::default()
        };
        assert!(sidecar_probe_is_stale(&missing_hash, 19999));
    }

    #[test]
    fn test_sidecar_job_identity_rejects_reused_dead_and_malformed_pids() {
        let tmp = std::env::temp_dir().join(format!(
            "voxforge_job_state_{}.json",
            uuid::Uuid::new_v4().simple()
        ));
        let mut sys = sysinfo::System::new().expect("create sysinfo system");
        let current_pid = std::process::id();
        let target = sysinfo::Pid::from_u32(current_pid);
        sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[target]), false);
        let started_at = sys
            .process(target)
            .expect("current test process visible")
            .start_time();
        assert!(started_at > 0);

        // Live PID with a matching process start time is accepted.
        std::fs::write(
            &tmp,
            json!({
                "pid": current_pid,
                "started_at": started_at,
                "log_path": "sidecar.log"
            })
            .to_string(),
        )
        .unwrap();
        let (pid, log_path) = launch_job_process_at(&tmp).expect("matching live process accepted");
        assert_eq!(pid, current_pid);
        assert_eq!(log_path.as_deref(), Some("sidecar.log"));

        // Same PID with a wildly different start time means PID reuse.
        std::fs::write(
            &tmp,
            json!({
                "pid": current_pid,
                "started_at": started_at.saturating_add(3600)
            })
            .to_string(),
        )
        .unwrap();
        assert!(launch_job_process_at(&tmp).is_none());
        assert!(!tmp.exists(), "stale reused-PID marker must be removed");

        // Nonexistent process removes the marker.
        std::fs::write(
            &tmp,
            json!({
                "pid": 4_000_000_000u32,
                "started_at": started_at
            })
            .to_string(),
        )
        .unwrap();
        assert!(launch_job_process_at(&tmp).is_none());
        assert!(!tmp.exists(), "dead PID marker must be removed");

        // Older marker without started_at remains supported for a live PID.
        std::fs::write(&tmp, json!({ "pid": current_pid }).to_string()).unwrap();
        assert!(launch_job_process_at(&tmp).is_some());

        // Malformed atomic-write leftover is stale and cleaned up.
        std::fs::write(&tmp, "{not-json").unwrap();
        assert!(launch_job_process_at(&tmp).is_none());
        assert!(!tmp.exists(), "malformed job marker must be removed");

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn test_process_identity_helpers_and_job_state_ownership() {
        assert!(!process_status_is_live(sysinfo::ProcessStatus::Zombie));
        assert!(!process_status_is_live(sysinfo::ProcessStatus::Dead));
        assert!(process_status_is_live(sysinfo::ProcessStatus::Run));
        assert!(process_status_is_live(sysinfo::ProcessStatus::Sleep));

        assert!(process_start_time_matches(Some(1_000), 1_004));
        assert!(!process_start_time_matches(Some(1_000), 1_006));
        assert!(process_start_time_matches(None, 1_234));
        assert!(process_start_time_matches(Some(1_000), 0));

        let tmp = std::env::temp_dir().join(format!(
            "voxforge_job_owner_{}.json",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::write(
            &tmp,
            json!({ "pid": 4242u32, "started_at": 100u64 }).to_string(),
        )
        .unwrap();
        remove_job_state_if_owned(&tmp, 4243, Some(100));
        assert!(tmp.exists(), "must not remove another PID's marker");
        remove_job_state_if_owned(&tmp, 4242, Some(101));
        assert!(tmp.exists(), "must not remove a newer launch marker");
        remove_job_state_if_owned(&tmp, 4242, Some(100));
        assert!(!tmp.exists(), "owning launch removes its marker");
    }

    #[test]
    fn test_write_job_state_atomic_replaces_existing_file() {
        let tmp = std::env::temp_dir().join(format!(
            "voxforge_job_atomic_{}.json",
            uuid::Uuid::new_v4().simple()
        ));
        write_job_state_atomic(&tmp, &json!({ "pid": 1, "started_at": 10 })).unwrap();
        write_job_state_atomic(&tmp, &json!({ "pid": 2, "started_at": 20 })).unwrap();
        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&tmp).unwrap()).unwrap();
        assert_eq!(parsed["pid"], 2);
        assert_eq!(parsed["started_at"], 20);
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn test_record_omnivoice_license_acknowledgment_persists_for_full_cloning() {
        let tmp = std::env::temp_dir().join(format!(
            "voxforge_license_ack_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let mut cfg = crate::routes::setup::DesktopConfig {
            setup_completed: true,
            runtime_profile: "full_cloning".to_string(),
            runtime_dir: tmp.join("runtime").to_string_lossy().to_string(),
            custom_python: None,
            remote_server_url: None,
            telemetry_opt_in: false,
            omnivoice_license_acknowledged: false,
        };
        crate::routes::setup::save_desktop_config_to(&tmp, &cfg).unwrap();

        assert!(record_omnivoice_license_acknowledgment_in(&tmp).unwrap());
        let reloaded = crate::routes::setup::load_desktop_config_from(&tmp);
        assert!(reloaded.omnivoice_license_acknowledged);
        assert_eq!(reloaded.runtime_profile, "full_cloning");
        assert_eq!(reloaded.runtime_dir, cfg.runtime_dir);
        // A second call is idempotent and does not rewrite unnecessarily.
        assert!(!record_omnivoice_license_acknowledgment_in(&tmp).unwrap());

        // Non-full_cloning configs keep their flag untouched.
        cfg.runtime_profile = "rust_core".to_string();
        cfg.omnivoice_license_acknowledged = false;
        crate::routes::setup::save_desktop_config_to(&tmp, &cfg).unwrap();
        assert!(!record_omnivoice_license_acknowledgment_in(&tmp).unwrap());
        let reloaded = crate::routes::setup::load_desktop_config_from(&tmp);
        assert!(!reloaded.omnivoice_license_acknowledged);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_managed_python_unusable_problem_is_actionable_424() {
        let (status, Json(body)) = managed_python_unusable_problem(
            Some("Managed venv repair failed"),
            "/v1/system/runtimes/install",
        );
        assert_eq!(status, StatusCode::FAILED_DEPENDENCY);
        assert_eq!(body.status, 424);
        assert_eq!(
            body.problem_type,
            "https://voxforge.org/errors/managed-python-unusable"
        );
        assert_eq!(body.detail, "Managed venv repair failed");
        assert_eq!(body.instance, "/v1/system/runtimes/install");

        let (_, Json(default_body)) =
            managed_python_unusable_problem(None, "/v1/system/sidecar/start");
        assert!(default_body.detail.contains("Re-run Runtime Setup"));
    }
}
