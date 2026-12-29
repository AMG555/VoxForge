//! System routes split by responsibility:
//! - [`updates`]: GitHub release checks, SHA-256 verification, atomic binary updates
//! - [`runtime_probe`]: embedded sidecar script, Python/package/HTTP health probing
//! - [`sidecar_lifecycle`]: PID ownership, job state, graceful stop, autostart, start handler
//! - [`runtime_install`]: pip runtime & standalone native Piper installers
//! - [`self_restart`]: cross-platform detached self-restart helpers

pub mod runtime_install;
pub mod runtime_probe;
pub mod self_restart;
pub mod sidecar_lifecycle;
pub mod updates;

pub use self::runtime_install::{install_native_runtime_handler, install_runtime_package_handler};
pub use self::runtime_probe::{
    get_runtime_status, invalidate_runtime_status_cache, is_trusted_piper_download_url,
    resolve_native_piper_archive_url, resolve_runtime_install_packages,
    resolve_sidecar_launch_args, InstallNativeRuntimeRequest, InstallRuntimePackageRequest,
    PythonPackagesStatus, RuntimeEndpointStatus, RuntimeStatusResponse, StartSidecarRequest,
};
pub use self::self_restart::{
    parse_version_supports_wait_exit_pid, parse_wait_exit_pid_from_os_args,
    register_graceful_exit_handler, wait_for_parent_process_exit_if_requested,
};
pub use self::sidecar_lifecycle::{
    maybe_autostart_sidecar, prewarm_sidecar_handler, start_sidecar_handler,
    stop_managed_sidecar_on_port, stop_managed_sidecars,
};
pub use self::updates::{
    apply_update_handler, check_for_updates, check_for_updates_from_url,
    cleanup_stale_update_backups, detect_install_mode, download_verify_and_install_update,
    get_update_progress, get_update_status, is_newer_version, is_trusted_release_download_url,
    parse_checksums_txt, parse_semver, resolve_platform_asset_candidates,
    resolve_platform_asset_candidates_for_binary, restart_server_handler, UpdateApplyRequest,
    UpdateApplyResponse, UpdateCheckQuery, UpdateCheckResponse, UpdateProgress,
};

// Re-export crate-internal helpers so sibling modules (`routes::health`,
// `routes::cloning`, `sidecar_supervisor`, etc.) keep their exact paths.
pub(crate) use self::runtime_probe::{
    check_command_exists, find_sidecar_script, probe_http_health, probe_http_health_timeout,
    probe_python_executable_detailed, probe_python_has_omnivoice, probe_python_packages,
    suppress_console_window,
};
pub(crate) use self::sidecar_lifecycle::{
    embedded_sidecar_hash, has_managed_sidecar_on_port, launch_job_process, reap_sidecar_child,
    sidecar_job_state_path, sidecar_probe_is_stale, write_job_state_atomic,
};

// Module-private cross-submodule helpers (never exposed outside `routes::system`).
use self::runtime_probe::{
    check_package_python_compat, format_runtime_install_error, probe_python_minor_version,
    EMBEDDED_NEURAL_SIDECAR_PY,
};
use self::sidecar_lifecycle::{annotate_launch_state, managed_python_unusable_problem, url_port};
use self::updates::is_desktop_executable;

#[cfg(test)]
mod tests;
