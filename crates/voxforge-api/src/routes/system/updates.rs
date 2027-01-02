//! Release checks, SHA-256 verification, atomic binary self-update, and update endpoints.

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

use super::*;
use crate::routes::system::self_restart::schedule_self_restart;

pub(super) const DEFAULT_RELEASE_API_URL: &str =
    "https://api.github.com/repos/AMG555/VoxForge/releases/latest";
const DEFAULT_RELEASE_WEB_LATEST_URL: &str = "https://github.com/AMG555/VoxForge/releases/latest";
const UPDATE_CACHE_TTL: Duration = Duration::from_secs(900);
const MAX_UPDATE_BINARY_BYTES: usize = 128 * 1024 * 1024;

static UPDATE_CACHE: OnceLock<RwLock<Option<(Instant, String, UpdateCheckResponse)>>> =
    OnceLock::new();
static APPLIED_UPDATE: OnceLock<RwLock<Option<UpdateApplyResponse>>> = OnceLock::new();
static UPDATE_PROGRESS: OnceLock<RwLock<UpdateProgress>> = OnceLock::new();
static UPDATE_APPLY_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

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

pub(super) fn compute_update_percent(downloaded: u64, total_bytes: Option<u64>) -> Option<f64> {
    total_bytes
        .filter(|total| *total > 0)
        .map(|total| ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0))
}

pub(super) async fn set_update_progress<F>(mutate: F)
where
    F: FnOnce(&mut UpdateProgress),
{
    let mut guard = update_progress_store().write().await;
    mutate(&mut guard);
    guard.updated_at = Utc::now().to_rfc3339();
}

pub(super) async fn begin_update_progress(phase: &str, message: impl Into<String>) {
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

pub(super) fn is_desktop_executable(exe_path: &Path) -> bool {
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
                    let is_current_backup =
                        name_str.starts_with(&prefix) && name_str.ends_with(".old");
                    let is_sibling_voxforge_backup = matches!(
                        name_str.as_ref(),
                        "voxforge.exe.old" | "voxforge.old" | "voxforge-desktop.exe.old"
                    ) || ((name_str
                        .starts_with("voxforge-desktop")
                        || name_str.starts_with("voxforge-windows-")
                        || name_str.starts_with("voxforge-linux-")
                        || name_str.starts_with("voxforge-macos-"))
                        && name_str.ends_with(".old"));
                    if is_current_backup || is_sibling_voxforge_backup {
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

fn resolve_fallback_release_latest_url(api_url: &str) -> Option<&'static str> {
    if api_url == DEFAULT_RELEASE_API_URL {
        Some(DEFAULT_RELEASE_WEB_LATEST_URL)
    } else {
        None
    }
}

pub(super) fn extract_release_tag_from_url(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let segments: Vec<&str> = parsed.path_segments()?.collect();
    for pair in segments.windows(3) {
        if pair[0] == "releases" && pair[1] == "tag" && !pair[2].is_empty() {
            let tag = pair[2].to_string();
            if parse_semver(&tag).is_some() {
                return Some(tag);
            }
        }
    }
    None
}

pub(super) fn release_download_base_from_tag_url(tag_url: &str, tag: &str) -> Option<String> {
    let mut parsed = reqwest::Url::parse(tag_url).ok()?;
    let segments: Vec<String> = parsed.path_segments()?.map(|s| s.to_string()).collect();
    let tag_idx = segments
        .windows(3)
        .position(|pair| pair[0] == "releases" && pair[1] == "tag" && pair[2] == tag)?;
    let mut new_path = String::new();
    for seg in &segments[..tag_idx] {
        new_path.push('/');
        new_path.push_str(seg);
    }
    new_path.push_str("/releases/download/");
    new_path.push_str(tag);
    parsed.set_path(&new_path);
    parsed.set_query(None);
    parsed.set_fragment(None);
    Some(parsed.to_string())
}

fn response_content_length(res: &reqwest::Response) -> Option<u64> {
    res.headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .or_else(|| res.content_length())
        .filter(|len| *len > 0)
}

async fn check_for_updates_via_web_redirect(
    client: &reqwest::Client,
    api_url: &str,
    web_latest_url: &str,
    mut resp: UpdateCheckResponse,
) -> Option<UpdateCheckResponse> {
    let no_redirect_client = reqwest::Client::builder()
        .user_agent(concat!("VoxForge/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| tracing::debug!("Failed building redirect probe client: {e}"))
        .ok()?;

    let redirect_res = no_redirect_client
        .get(web_latest_url)
        .send()
        .await
        .map_err(|e| tracing::debug!("Web release redirect probe failed ({web_latest_url}): {e}"))
        .ok()?;

    if !redirect_res.status().is_redirection() {
        tracing::debug!(
            "Web release redirect probe returned HTTP {} for {web_latest_url}",
            redirect_res.status()
        );
        return None;
    }

    let loc = redirect_res.headers().get(reqwest::header::LOCATION)?;
    let loc_str = loc.to_str().ok()?.trim();
    let base_url = reqwest::Url::parse(web_latest_url).ok()?;
    let resolved_tag_url = base_url.join(loc_str).ok()?.to_string();

    if !is_trusted_release_download_url(&resolved_tag_url, api_url) {
        tracing::debug!("Blocked untrusted release redirect target: {resolved_tag_url}");
        return None;
    }

    let tag = extract_release_tag_from_url(&resolved_tag_url)?;
    let download_base = release_download_base_from_tag_url(&resolved_tag_url, &tag)?;
    let clean_latest = tag.trim_start_matches(['v', 'V']).to_string();

    resp.check_status = "ok".to_string();
    resp.error = None;
    resp.latest_tag = Some(tag.clone());
    resp.latest_version = Some(clean_latest.clone());
    resp.update_available = is_newer_version(&resp.current_version, &clean_latest);
    resp.release_name = Some(tag);
    resp.release_url = resolved_tag_url;

    let sums_url = format!("{download_base}/checksums.txt");
    if is_trusted_release_download_url(&sums_url, api_url) {
        match client.get(&sums_url).send().await {
            Ok(sums_res) if sums_res.status().is_success() => {
                resp.checksums_url = Some(sums_url.clone());
                match sums_res.text().await {
                    Ok(sums_body) => {
                        let exe_path =
                            std::env::current_exe().unwrap_or_else(|_| PathBuf::from("voxforge"));
                        let is_desktop = is_desktop_executable(&exe_path);

                        let (_, candidates) = resolve_platform_asset_candidates_for_binary(
                            &resp.platform,
                            &resp.arch,
                            is_desktop,
                        );
                        for name in candidates {
                            let Some(sha) = parse_checksums_txt(&sums_body, name) else {
                                continue;
                            };
                            let candidate_url = format!("{download_base}/{name}");
                            if !is_trusted_release_download_url(&candidate_url, api_url) {
                                continue;
                            }
                            match client.head(&candidate_url).send().await {
                                Ok(head_res) if head_res.status().is_success() => {
                                    resp.asset_name = (*name).to_string();
                                    resp.asset_url = Some(candidate_url);
                                    resp.asset_size_bytes = response_content_length(&head_res);
                                    resp.checksum_sha256 = Some(sha);
                                    break;
                                }
                                Ok(head_res) => {
                                    tracing::debug!(
                                        "Fallback HEAD returned HTTP {} for {candidate_url}",
                                        head_res.status()
                                    );
                                }
                                Err(e) => {
                                    tracing::debug!(
                                        "Fallback HEAD failed for {candidate_url}: {e}"
                                    );
                                }
                            }
                        }

                        let (_, sibling_candidates) = resolve_platform_asset_candidates_for_binary(
                            &resp.platform,
                            &resp.arch,
                            !is_desktop,
                        );
                        for sib_name in sibling_candidates {
                            let Some(sib_sha) = parse_checksums_txt(&sums_body, sib_name) else {
                                continue;
                            };
                            let sib_url = format!("{download_base}/{sib_name}");
                            if !is_trusted_release_download_url(&sib_url, api_url) {
                                continue;
                            }
                            if let Ok(head_res) = client.head(&sib_url).send().await {
                                if head_res.status().is_success() {
                                    resp.sibling_asset_name = Some((*sib_name).to_string());
                                    resp.sibling_asset_url = Some(sib_url);
                                    resp.sibling_checksum_sha256 = Some(sib_sha);
                                    break;
                                }
                            }
                        }
                    }
                    Err(e) => {
                        tracing::debug!("Failed reading fallback checksums.txt body: {e}");
                    }
                }
            }
            Ok(sums_res) => {
                tracing::debug!(
                    "Fallback checksums.txt returned HTTP {} for {sums_url}",
                    sums_res.status()
                );
            }
            Err(e) => {
                tracing::debug!("Fallback checksums.txt request failed ({sums_url}): {e}");
            }
        }
    }

    Some(resp)
}

pub async fn check_for_updates_from_url(api_url: &str) -> UpdateCheckResponse {
    check_for_updates_from_url_with_fallback(api_url, resolve_fallback_release_latest_url(api_url))
        .await
}

pub(super) async fn check_for_updates_from_url_with_fallback(
    api_url: &str,
    fallback_web_latest_url: Option<&str>,
) -> UpdateCheckResponse {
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
        if let Some(web_latest_url) = fallback_web_latest_url {
            tracing::debug!(
                "Update API returned HTTP {} ({api_url}); falling back to web release redirect {web_latest_url}",
                http_res.status()
            );
            if let Some(fallback_resp) =
                check_for_updates_via_web_redirect(&client, api_url, web_latest_url, resp.clone())
                    .await
            {
                return fallback_resp;
            }
        }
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
                    problem_type: "https://www.voxforge.run.place/errors/malformed-body"
                        .to_string(),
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
                    problem_type: "https://www.voxforge.run.place/errors/update-failed".to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/restart-failed".to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/restart-unsupported"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/restart-failed".to_string(),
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
