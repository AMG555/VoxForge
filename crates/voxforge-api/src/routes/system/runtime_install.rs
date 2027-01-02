//! Allowlisted Python runtime package and standalone native Piper archive installers.

use std::sync::OnceLock;
use std::time::Duration;

use axum::{http::StatusCode, Json};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use voxforge_core::error::ProblemDetails;

use super::*;
use crate::routes::license_gate::{
    runtime_install_target_license, runtime_license_acknowledgment_problem,
};

static RUNTIME_PACKAGE_INSTALL_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static NATIVE_PIPER_INSTALL_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
/// Upper bound for the standalone Piper archive. The pinned release is tens of
/// MB; anything past this is a bad mirror/error payload, not a real binary.
const MAX_PIPER_ARCHIVE_BYTES: usize = 128 * 1024 * 1024;

/// POST /v1/system/runtimes/install — install allowlisted Python speech runtime package via pip.
pub async fn install_runtime_package_handler(
    Json(payload): Json<InstallRuntimePackageRequest>,
) -> Result<Json<Value>, (StatusCode, Json<ProblemDetails>)> {
    let packages = resolve_runtime_install_packages(&payload.package).map_err(|detail| {
        (
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-runtime-package"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/python-not-found".to_string(),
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
                    problem_type:
                        "https://www.voxforge.run.place/errors/python-version-incompatible"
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
                    problem_type: "https://www.voxforge.run.place/errors/runtime-install-in-progress"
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
                    problem_type: "https://www.voxforge.run.place/errors/runtime-install-timeout"
                        .to_string(),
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
                    problem_type: "https://www.voxforge.run.place/errors/runtime-install-error"
                        .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/runtime-install-failed"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/invalid-native-runtime"
                    .to_string(),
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
                    problem_type:
                        "https://www.voxforge.run.place/errors/native-install-in-progress"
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

    let archive_url =
        resolve_native_piper_archive_url(std::env::consts::OS, std::env::consts::ARCH).map_err(
            |detail| {
                (
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/unsupported-platform"
                            .to_string(),
                        title: "Unsupported Platform".to_string(),
                        status: 400,
                        detail,
                        instance: "/v1/system/runtimes/install-native".to_string(),
                    }),
                )
            },
        )?;

    if !is_trusted_piper_download_url(archive_url) {
        return Err((
            StatusCode::BAD_GATEWAY,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/untrusted-download"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/native-install-dir"
                    .to_string(),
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
                    problem_type: "https://www.voxforge.run.place/errors/http-client".to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/native-download-failed"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/native-download-failed"
                    .to_string(),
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
                    problem_type: "https://www.voxforge.run.place/errors/native-download-too-large"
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
                problem_type: "https://www.voxforge.run.place/errors/native-download-failed"
                    .to_string(),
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
                    problem_type: "https://www.voxforge.run.place/errors/native-download-too-large"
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
                        problem_type: "https://www.voxforge.run.place/errors/native-checksum-failed".to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/native-extract-failed"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/native-extract-failed"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/native-extract-failed"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/native-binary-missing"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/native-binary-unhealthy".to_string(),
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
