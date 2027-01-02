//! Managed sidecar PID/job ownership, graceful shutdown, autostart, prewarm, and start endpoint.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use axum::{http::StatusCode, Json};
use serde_json::{json, Value};
use voxforge_core::error::ProblemDetails;

use super::*;
use crate::routes::license_gate::{
    runtime_license_acknowledgment_problem, sidecar_backend_license,
};

pub(crate) fn embedded_sidecar_hash() -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in EMBEDDED_NEURAL_SIDECAR_PY.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

pub(super) fn matches_managed_sidecar_cmd(args: &[String]) -> bool {
    args.iter()
        .any(|arg| arg.to_ascii_lowercase().contains("neural_sidecar.py"))
}

pub(super) fn matches_managed_sidecar_cmd_for_port(args: &[String], port: u16) -> bool {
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

pub(super) fn url_port(url: &str, default: u16) -> u16 {
    url.rsplit(':')
        .next()
        .and_then(|p| p.trim_end_matches('/').parse::<u16>().ok())
        .unwrap_or(default)
}

/// Tolerance between the persisted job timestamp and the OS process start
/// time (both whole seconds from epoch) to absorb spawn/write/clock skew.
const SIDECAR_JOB_START_TIME_TOLERANCE_SECS: u64 = 5;

pub(super) fn process_status_is_live(status: sysinfo::ProcessStatus) -> bool {
    !matches!(
        status,
        sysinfo::ProcessStatus::Zombie | sysinfo::ProcessStatus::Dead
    )
}

pub(super) fn process_start_time_matches(
    recorded_started_at: Option<u64>,
    actual_start_time: u64,
) -> bool {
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

pub(super) fn launch_job_process_at(path: &std::path::Path) -> Option<(u32, Option<String>)> {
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
pub(super) fn annotate_launch_state(status: &mut RuntimeEndpointStatus, port: u16) {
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

pub(super) fn managed_python_unusable_problem(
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
            problem_type: "https://www.voxforge.run.place/errors/managed-python-unusable"
                .to_string(),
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
pub(super) fn record_omnivoice_license_acknowledgment_in(data_dir: &Path) -> Result<bool, String> {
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
                    problem_type: "https://www.voxforge.run.place/errors/invalid-json".to_string(),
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
                    problem_type: "https://www.voxforge.run.place/errors/invalid-sidecar-config"
                        .to_string(),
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
                    problem_type: "https://www.voxforge.run.place/errors/sidecar-start-in-progress"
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
                problem_type: "https://www.voxforge.run.place/errors/python-not-found".to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/sidecar-script-missing"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/sidecar-log-failed"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/sidecar-log-failed"
                    .to_string(),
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
                problem_type: "https://www.voxforge.run.place/errors/sidecar-log-failed"
                    .to_string(),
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
    let models_dir = voxforge_catalog::ModelCatalogStore::models_dir();
    if !models_dir.as_os_str().is_empty() {
        cmd.env("VOXFORGE_MODELS_DIR", models_dir);
    }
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
                problem_type: "https://www.voxforge.run.place/errors/sidecar-spawn-failed"
                    .to_string(),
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
                    problem_type: "https://www.voxforge.run.place/errors/sidecar-exited-early".to_string(),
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
