//! Lifecycle supervisor for the local Python neural sidecar.
//!
//! The supervisor centralises start/stop decisions so concurrent API requests,
//! UI launch controls, and the idle reaper cannot race each other or spawn
//! duplicate sidecars. It keeps a tiny hot path for ready requests (one mutex
//! lock, no network probe) and only performs health checks/startup when the
//! supervisor is not already confident the sidecar is ready.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::sync::OwnedMutexGuard;

use crate::routes::system;

const DEFAULT_IDLE_TTL_SECS: u64 = 300;
const DEFAULT_START_TIMEOUT_SECS: u64 = 180;
const DEFAULT_BACKOFF_SECS: u64 = 5;
const MAX_BACKOFF_SECS: u64 = 60;
const READY_REVERIFY_AFTER: Duration = Duration::from_secs(2);
const PREWARM_REVALIDATE_AFTER: Duration = Duration::from_secs(45);
const ELIGIBILITY_CACHE_TTL: Duration = Duration::from_secs(60);
const ELIGIBILITY_POSITIVE_CACHE_TTL: Duration = Duration::from_secs(600);
const REAPER_TICK: Duration = Duration::from_secs(1);
const HEALTH_POLL_TIMEOUT: Duration = Duration::from_millis(800);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Stopped,
    Starting,
    Ready,
    Stopping,
}

#[derive(Debug)]
struct SupervisorState {
    phase: Phase,
    port: u16,
    url: Option<String>,
    backend: Option<String>,
    last_used: Instant,
    started_at: Option<Instant>,
    last_verified: Option<Instant>,
    in_flight: usize,
    consecutive_failures: u32,
    backoff_until: Option<Instant>,
    last_error: Option<String>,
    eligibility: Option<(Instant, bool)>,
    prewarm_pending: bool,
    shutting_down: bool,
}

impl Default for SupervisorState {
    fn default() -> Self {
        Self {
            phase: Phase::Stopped,
            port: 9000,
            url: None,
            backend: None,
            last_used: Instant::now(),
            started_at: None,
            last_verified: None,
            in_flight: 0,
            consecutive_failures: 0,
            backoff_until: None,
            last_error: None,
            eligibility: None,
            prewarm_pending: false,
            shutting_down: false,
        }
    }
}

/// Owns the sidecar lifecycle state for one VoxForge server process.
pub struct SidecarSupervisor {
    inner: Mutex<SupervisorState>,
    /// Serializes start/stop transitions and manual launch/restart controls.
    transition: Arc<tokio::sync::Mutex<()>>,
}

static SUPERVISOR: OnceLock<Arc<SidecarSupervisor>> = OnceLock::new();

/// Process-wide supervisor shared by API routes and server lifecycle hooks.
pub fn supervisor() -> Arc<SidecarSupervisor> {
    SUPERVISOR
        .get_or_init(|| {
            let sup = Arc::new(SidecarSupervisor {
                inner: Mutex::new(SupervisorState::default()),
                transition: Arc::new(tokio::sync::Mutex::new(())),
            });
            spawn_reaper(sup.clone());
            sup
        })
        .clone()
}

fn env_flag(name: &str, default: bool) -> bool {
    match std::env::var(name) {
        Ok(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => true,
            "0" | "false" | "no" | "off" => false,
            _ => default,
        },
        Err(_) => default,
    }
}

/// Idle auto-stop delay. `VOXFORGE_SIDECAR_IDLE_TTL_SECS=0` disables idle stop.
fn idle_ttl() -> Option<Duration> {
    let secs = std::env::var("VOXFORGE_SIDECAR_IDLE_TTL_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(DEFAULT_IDLE_TTL_SECS);
    (secs > 0).then(|| Duration::from_secs(secs))
}

/// Optional keep-warm mode: preserve the sidecar between requests even when it
/// is idle. Useful for latency-sensitive deployments that prefer paying VRAM
/// residency over cold-start time.
fn keep_warm() -> bool {
    env_flag("VOXFORGE_SIDECAR_KEEP_WARM", false)
}

/// Automatic sidecar starts (boot prewarm and lazy request start) honor the
/// existing `VOXFORGE_AUTOSTART_SIDECAR=0` opt-out.
fn auto_start_enabled() -> bool {
    env_flag("VOXFORGE_AUTOSTART_SIDECAR", true)
}

fn start_timeout() -> Duration {
    let secs = std::env::var("VOXFORGE_SIDECAR_START_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|s| *s > 0)
        .unwrap_or(DEFAULT_START_TIMEOUT_SECS);
    Duration::from_secs(secs)
}

enum SidecarTarget {
    Disabled,
    Local { url: String, port: u16 },
    Remote(String),
}

fn parse_url_host_port(url: &str) -> Option<(String, u16)> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let host = parsed.host_str()?.trim().to_ascii_lowercase();
    let port = parsed.port_or_known_default()?;
    Some((host, port))
}

fn resolve_target() -> SidecarTarget {
    let raw = std::env::var("VOXFORGE_SIDECAR_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("VOXFORGE_QWEN3_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });
    let Some(raw) = raw else {
        return SidecarTarget::Local {
            url: "http://127.0.0.1:9000".to_string(),
            port: 9000,
        };
    };
    let trimmed = raw.trim().trim_end_matches('/');
    if matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "off" | "none" | "disabled"
    ) {
        return SidecarTarget::Disabled;
    }
    let Some((host, port)) = parse_url_host_port(trimmed) else {
        return SidecarTarget::Disabled;
    };
    if matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]") {
        SidecarTarget::Local {
            url: trimmed.to_string(),
            port,
        }
    } else {
        SidecarTarget::Remote(trimmed.to_string())
    }
}

fn invalidate_engine_detection_cache() {
    voxforge_engine::qwen3::invalidate_sidecar_detection_cache();
}

fn spawn_reaper(sup: Arc<SidecarSupervisor>) {
    if cfg!(test) {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async move {
        let mut tick = tokio::time::interval(REAPER_TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            sup.reap_tick().await;
        }
    });
}

/// RAII marker for an in-flight request that may touch the sidecar. While any
/// lease is alive the idle reaper will not stop the sidecar.
pub struct SidecarLease {
    sup: Arc<SidecarSupervisor>,
    active: bool,
}

impl SidecarLease {
    pub fn begin() -> Self {
        let sup = supervisor();
        sup.begin_request();
        Self { sup, active: true }
    }
}

impl Drop for SidecarLease {
    fn drop(&mut self) {
        if self.active {
            self.active = false;
            self.sup.finish_request();
        }
    }
}

impl SidecarSupervisor {
    fn begin_request(&self) {
        if let Ok(mut st) = self.inner.lock() {
            st.in_flight = st.in_flight.saturating_add(1);
            st.last_used = Instant::now();
        }
    }

    fn finish_request(&self) {
        if let Ok(mut st) = self.inner.lock() {
            st.in_flight = st.in_flight.saturating_sub(1);
            st.last_used = Instant::now();
        }
    }

    /// Acquire the transition lock without waiting. Used by the manual launch
    /// handler to keep its existing 409 "start already in progress" semantics.
    pub(crate) fn try_begin_control(self: &Arc<Self>) -> Option<OwnedMutexGuard<()>> {
        self.transition.clone().try_lock_owned().ok()
    }

    /// Record that a manually launched sidecar is loading.
    pub(crate) fn note_starting(
        &self,
        port: u16,
        url: &str,
        backend: Option<String>,
        _log_path: Option<String>,
    ) {
        if let Ok(mut st) = self.inner.lock() {
            st.phase = Phase::Starting;
            st.port = port;
            st.url = Some(url.to_string());
            st.backend = backend;
            st.last_used = Instant::now();
            st.started_at = Some(Instant::now());
            st.last_verified = None;
        }
    }

    /// Record the observed state of a sidecar that is already running (or was
    /// just launched by the manual start handler / boot prewarm).
    pub(crate) fn note_running(&self, port: u16, url: &str, backend: Option<String>, ready: bool) {
        if let Ok(mut st) = self.inner.lock() {
            st.port = port;
            st.url = Some(url.to_string());
            st.backend = backend;
            st.last_used = Instant::now();
            if ready {
                st.phase = Phase::Ready;
                st.started_at = None;
                st.last_verified = Some(Instant::now());
                st.consecutive_failures = 0;
                st.backoff_until = None;
                st.last_error = None;
                drop(st);
                invalidate_engine_detection_cache();
            } else {
                // A launch that has not bound its port yet is still loading;
                // keep it in Starting so the reaper can promote it later. A
                // live-but-unready process (503 from /health, failed load) must
                // not trigger a duplicate spawn attempt on the same port.
                let still_loading = st.phase == Phase::Starting
                    && st.port == port
                    && st.url.as_deref() == Some(url);
                st.phase = if still_loading {
                    Phase::Starting
                } else {
                    Phase::Stopped
                };
                if !still_loading {
                    st.started_at = None;
                }
                st.last_verified = None;
            }
        }
    }

    /// Record that the managed sidecar on `port` has been stopped externally.
    pub(crate) fn note_stopped(&self, port: u16) {
        if let Ok(mut st) = self.inner.lock() {
            if st.port == port || st.url.is_none() {
                st.phase = Phase::Stopped;
                st.url = None;
                st.started_at = None;
                st.last_verified = None;
            }
        }
        invalidate_engine_detection_cache();
    }

    /// Stop every managed sidecar during process shutdown. Safe to call when
    /// no sidecar was ever started; never targets unmanaged processes.
    pub async fn shutdown(&self) {
        if cfg!(test) {
            return;
        }
        if let Ok(mut st) = self.inner.lock() {
            st.shutting_down = true;
        }
        let _guard = self.transition.lock().await;
        // Let in-flight sidecar requests finish before releasing model memory.
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let in_flight = self.inner.lock().map(|st| st.in_flight).unwrap_or(0);
            if in_flight == 0 || Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        self.stop_all_locked().await;
    }

    /// Synchronous shutdown path for desktop exit callbacks.
    pub fn shutdown_blocking(&self) {
        if cfg!(test) {
            return;
        }
        if let Ok(mut st) = self.inner.lock() {
            st.shutting_down = true;
            st.phase = Phase::Stopping;
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let in_flight = self.inner.lock().map(|st| st.in_flight).unwrap_or(0);
            if in_flight == 0 || Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        system::stop_managed_sidecars();
        if let Ok(mut st) = self.inner.lock() {
            st.phase = Phase::Stopped;
            st.url = None;
            st.backend = None;
            st.started_at = None;
            st.last_verified = None;
            st.backoff_until = None;
        }
        invalidate_engine_detection_cache();
    }

    async fn stop_all_locked(&self) {
        if let Ok(mut st) = self.inner.lock() {
            st.phase = Phase::Stopping;
        }
        if tokio::task::spawn_blocking(system::stop_managed_sidecars)
            .await
            .is_err()
        {
            tracing::warn!("Sidecar stop task failed to join");
        }
        if let Ok(mut st) = self.inner.lock() {
            st.phase = Phase::Stopped;
            st.url = None;
            st.backend = None;
            st.started_at = None;
            st.last_verified = None;
            st.backoff_until = None;
        }
        invalidate_engine_detection_cache();
        system::invalidate_runtime_status_cache().await;
    }

    /// Stop only the sidecar on `port` (idle auto-stop). Other managed ports
    /// are left untouched.
    async fn stop_port_locked(&self, port: u16) {
        if let Ok(mut st) = self.inner.lock() {
            st.phase = Phase::Stopping;
        }
        if tokio::task::spawn_blocking(move || system::stop_managed_sidecar_on_port(port))
            .await
            .is_err()
        {
            tracing::warn!(port, "Sidecar stop task failed to join");
        }
        if let Ok(mut st) = self.inner.lock() {
            if st.port == port {
                st.phase = Phase::Stopped;
                st.url = None;
                st.backend = None;
                st.started_at = None;
                st.last_verified = None;
                st.backoff_until = None;
            }
        }
        invalidate_engine_detection_cache();
        system::invalidate_runtime_status_cache().await;
    }

    fn is_shutting_down(&self) -> bool {
        self.inner
            .lock()
            .map(|st| st.shutting_down)
            .unwrap_or(false)
    }

    fn fast_ready(&self, url: &str) -> bool {
        if let Ok(mut st) = self.inner.lock() {
            if st.phase == Phase::Ready && st.url.as_deref() == Some(url) {
                st.last_used = Instant::now();
                return st
                    .last_verified
                    .map(|at| at.elapsed() < READY_REVERIFY_AFTER)
                    .unwrap_or(false);
            }
            if st.url.as_deref() == Some(url) {
                st.last_used = Instant::now();
            }
        }
        false
    }

    fn mark_ready(&self, port: u16, url: &str, backend: Option<String>) {
        if let Ok(mut st) = self.inner.lock() {
            st.phase = Phase::Ready;
            st.port = port;
            st.url = Some(url.to_string());
            if backend.is_some() {
                st.backend = backend;
            }
            st.last_used = Instant::now();
            st.started_at = None;
            st.last_verified = Some(Instant::now());
            st.consecutive_failures = 0;
            st.backoff_until = None;
            st.last_error = None;
        }
        invalidate_engine_detection_cache();
    }

    fn mark_failure(&self, message: String) {
        if let Ok(mut st) = self.inner.lock() {
            st.phase = Phase::Stopped;
            st.started_at = None;
            st.last_verified = None;
            st.last_error = Some(message);
            st.consecutive_failures = st.consecutive_failures.saturating_add(1);
            let shift = st.consecutive_failures.saturating_sub(1).min(4);
            let backoff_secs = DEFAULT_BACKOFF_SECS
                .saturating_mul(1u64 << shift)
                .min(MAX_BACKOFF_SECS);
            st.backoff_until = Some(Instant::now() + Duration::from_secs(backoff_secs));
        }
        invalidate_engine_detection_cache();
    }

    /// Ensure the sidecar is ready for an upcoming request. Returns the ready
    /// base URL when a sidecar is available, or `None` when none is configured,
    /// disabled, not eligible for automatic launch, or failed to start.
    pub async fn ensure_ready(&self) -> Option<String> {
        if cfg!(test) {
            return None;
        }
        if self.is_shutting_down() {
            return None;
        }
        let (url, port, allow_spawn) = match resolve_target() {
            SidecarTarget::Disabled => return None,
            SidecarTarget::Remote(url) => (url, 0u16, false),
            SidecarTarget::Local { url, port } => (url, port, true),
        };
        if self.fast_ready(&url) {
            return Some(url);
        }

        let _guard = self.transition.lock().await;
        if self.is_shutting_down() {
            return None;
        }
        if self.fast_ready(&url) {
            return Some(url);
        }

        let probe = system::probe_http_health(&url).await;
        if probe.running && probe.ready {
            let stale_managed = allow_spawn
                && system::sidecar_probe_is_stale(&probe, port)
                && system::has_managed_sidecar_on_port(port);
            if !stale_managed {
                self.mark_ready(port, &url, probe.backend.clone());
                system::invalidate_runtime_status_cache().await;
                return Some(url);
            }
            tracing::info!(
                port,
                "Replacing stale managed neural sidecar before request"
            );
            let stop_port = port;
            let _ = tokio::task::spawn_blocking(move || {
                system::stop_managed_sidecar_on_port(stop_port)
            })
            .await;
        } else if probe.running {
            // A process owns the port but cannot serve requests. Wait if it is
            // a managed launch in progress; otherwise fail fast without
            // spawning a duplicate on the same port.
            if allow_spawn && system::launch_job_process(port).is_some() {
                let ready = self.wait_for_ready(&url, port, start_timeout()).await;
                match ready {
                    Ok(health) => {
                        self.mark_ready(port, &url, health.backend.clone());
                        system::invalidate_runtime_status_cache().await;
                        return Some(url);
                    }
                    Err(message) => {
                        tracing::warn!(error = %message, "Managed sidecar did not become ready");
                        let stop_port = port;
                        let _ = tokio::task::spawn_blocking(move || {
                            system::stop_managed_sidecar_on_port(stop_port)
                        })
                        .await;
                        self.mark_failure(message);
                        system::invalidate_runtime_status_cache().await;
                        return None;
                    }
                }
            }
            let detail = probe
                .error
                .unwrap_or_else(|| "sidecar is running but not ready".to_string());
            if let Ok(mut st) = self.inner.lock() {
                st.last_error = Some(detail);
            }
            return None;
        }

        if !allow_spawn || !auto_start_enabled() || self.is_shutting_down() {
            return None;
        }

        // If an earlier launch is still loading weights, wait for it instead
        // of spawning a second process.
        if system::launch_job_process(port).is_some() {
            let ready = self.wait_for_ready(&url, port, start_timeout()).await;
            return match ready {
                Ok(health) => {
                    self.mark_ready(port, &url, health.backend.clone());
                    system::invalidate_runtime_status_cache().await;
                    Some(url)
                }
                Err(message) => {
                    tracing::warn!(error = %message, "In-flight sidecar launch failed");
                    let stop_port = port;
                    let _ = tokio::task::spawn_blocking(move || {
                        system::stop_managed_sidecar_on_port(stop_port)
                    })
                    .await;
                    self.mark_failure(message);
                    None
                }
            };
        }

        if let Some(until) = self.inner.lock().ok().and_then(|st| st.backoff_until) {
            if Instant::now() < until {
                return None;
            }
        }

        if !self.eligible_for_auto_start().await {
            return None;
        }

        if let Ok(mut st) = self.inner.lock() {
            st.phase = Phase::Starting;
            st.port = port;
            st.url = Some(url.clone());
            st.backend = Some("omnivoice".to_string());
            st.last_used = Instant::now();
            st.started_at = Some(Instant::now());
            st.last_verified = None;
        }
        let started_at = Instant::now();
        tracing::info!(port, url = %url, "Lazily starting neural sidecar for request");
        if let Err(message) = self.spawn_managed(port, "omnivoice").await {
            tracing::warn!(error = %message, "Neural sidecar lazy start failed");
            self.mark_failure(message);
            return None;
        }
        let ready = self.wait_for_ready(&url, port, start_timeout()).await;
        match ready {
            Ok(health) => {
                tracing::info!(
                    port,
                    elapsed_ms = started_at.elapsed().as_millis() as u64,
                    "Neural sidecar lazily started and ready"
                );
                self.mark_ready(port, &url, health.backend.clone());
                system::invalidate_runtime_status_cache().await;
                Some(url)
            }
            Err(message) => {
                tracing::warn!(error = %message, "Neural sidecar failed to become ready");
                let stop_port = port;
                let _ = tokio::task::spawn_blocking(move || {
                    system::stop_managed_sidecar_on_port(stop_port)
                })
                .await;
                self.mark_failure(message);
                system::invalidate_runtime_status_cache().await;
                None
            }
        }
    }

    /// Start warming an idle-stopped sidecar in the background so UI
    /// focus/interaction hides the next request's cold start. Honors the same
    /// consent/license/auto-start gates as lazy request start and never blocks
    /// the caller.
    pub fn prewarm_async(self: &Arc<Self>) -> &'static str {
        if cfg!(test) {
            return "skipped";
        }
        let SidecarTarget::Local { url, port: _ } = resolve_target() else {
            return "skipped";
        };
        if !auto_start_enabled() {
            return "disabled";
        }
        let cfg = crate::routes::setup::load_desktop_config();
        if !cfg
            .runtime_profile
            .trim()
            .eq_ignore_ascii_case("full_cloning")
            || !cfg.omnivoice_license_acknowledged
        {
            return "ineligible";
        }
        let was_ready;
        {
            let Ok(mut st) = self.inner.lock() else {
                return "skipped";
            };
            if st.shutting_down {
                return "skipped";
            }
            if st.phase == Phase::Ready && st.url.as_deref() == Some(url.as_str()) {
                // A visible UI checks in periodically: refresh last_used so an
                // interactive session never hits the idle TTL, and revalidate
                // the live process occasionally so a crashed sidecar is
                // repaired before the next user request.
                st.last_used = Instant::now();
                let needs_revalidate = st
                    .last_verified
                    .map(|at| at.elapsed() >= PREWARM_REVALIDATE_AFTER)
                    .unwrap_or(true);
                if !needs_revalidate || st.prewarm_pending {
                    return "ready";
                }
                st.prewarm_pending = true;
                was_ready = true;
            } else if st.phase == Phase::Starting && st.url.as_deref() == Some(url.as_str()) {
                return "starting";
            } else if st.phase == Phase::Stopping {
                return "busy";
            } else {
                if let Some(until) = st.backoff_until {
                    if Instant::now() < until {
                        return "backoff";
                    }
                }
                if st.prewarm_pending {
                    return "warming";
                }
                st.prewarm_pending = true;
                was_ready = false;
            }
        }
        let sup = self.clone();
        tokio::spawn(async move {
            let _ = sup.ensure_ready().await;
            if let Ok(mut st) = sup.inner.lock() {
                st.prewarm_pending = false;
            }
        });
        if was_ready {
            "ready"
        } else {
            "warming"
        }
    }

    async fn eligible_for_auto_start(&self) -> bool {
        let cfg = crate::routes::setup::load_desktop_config();
        if !cfg
            .runtime_profile
            .trim()
            .eq_ignore_ascii_case("full_cloning")
        {
            return false;
        }
        if !cfg.omnivoice_license_acknowledged {
            tracing::info!(
                "Skipping lazy sidecar start: full_cloning was configured without an explicit OmniVoice CC-BY-NC acknowledgment"
            );
            return false;
        }
        if let Ok(st) = self.inner.lock() {
            if let Some((checked_at, eligible)) = st.eligibility {
                let cache_ttl = if eligible {
                    ELIGIBILITY_POSITIVE_CACHE_TTL
                } else {
                    ELIGIBILITY_CACHE_TTL
                };
                if checked_at.elapsed() < cache_ttl {
                    return eligible;
                }
            }
        }
        let resolution = system::probe_python_executable_detailed().await;
        if let Some(warning) = &resolution.warning {
            tracing::warn!(warning = %warning, "Neural sidecar lazy-start runtime diagnostic");
        }
        let eligible = if resolution.managed_venv_failed {
            false
        } else if let Some(py) = resolution.executable.as_deref() {
            system::probe_python_has_omnivoice(py).await
        } else {
            false
        };
        if !eligible {
            tracing::info!(
                "Skipping lazy sidecar start: OmniVoice/runtime is not available in the managed Python environment"
            );
        }
        if let Ok(mut st) = self.inner.lock() {
            st.eligibility = Some((Instant::now(), eligible));
        }
        eligible
    }

    async fn wait_for_ready(
        &self,
        url: &str,
        port: u16,
        timeout: Duration,
    ) -> Result<system::RuntimeEndpointStatus, String> {
        let deadline = Instant::now() + timeout;
        loop {
            if self.is_shutting_down() {
                return Err("server is shutting down".to_string());
            }
            let health = system::probe_http_health_timeout(url, HEALTH_POLL_TIMEOUT).await;
            if health.running {
                if health.ready {
                    return Ok(health);
                }
                // The sidecar only binds its port after load_backend() finishes,
                // so a live-but-not-ready response is a permanent load failure,
                // not an in-progress start.
                return Err(health
                    .error
                    .unwrap_or_else(|| "sidecar reported not ready".to_string()));
            }
            if system::launch_job_process(port).is_none() {
                return Err("sidecar exited before becoming ready".to_string());
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "sidecar did not become ready within {}s",
                    timeout.as_secs()
                ));
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    async fn spawn_managed(&self, port: u16, backend: &str) -> Result<(), String> {
        let resolution = system::probe_python_executable_detailed().await;
        if resolution.managed_venv_failed {
            return Err(resolution.warning.unwrap_or_else(|| {
                "managed Full Cloning Python environment is unusable".to_string()
            }));
        }
        let python_exe = resolution
            .executable
            .ok_or_else(|| "Python executable was not found on PATH".to_string())?;
        let script_path = system::find_sidecar_script()
            .ok_or_else(|| "Could not locate scripts/neural_sidecar.py".to_string())?;
        let log_dir = crate::routes::setup::active_data_dir().join("logs");
        std::fs::create_dir_all(&log_dir)
            .map_err(|e| format!("Failed to create sidecar log directory: {e}"))?;
        let log_path = log_dir.join(format!("neural_sidecar_{port}.log"));
        let log_out = std::fs::File::create(&log_path)
            .map_err(|e| format!("Failed to create sidecar log file: {e}"))?;
        let log_err = log_out
            .try_clone()
            .map_err(|e| format!("Failed cloning sidecar log handle: {e}"))?;

        let mut cmd = std::process::Command::new(&python_exe);
        cmd.arg(&script_path).arg("--port").arg(port.to_string());
        if backend != "auto" {
            cmd.arg("--backend").arg(backend);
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
        cmd.stdout(std::process::Stdio::from(log_out))
            .stderr(std::process::Stdio::from(log_err));
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed spawning neural sidecar: {e}"))?;
        let pid = child.id();
        let job_path = system::sidecar_job_state_path(port);
        if let Some(parent) = job_path.parent() {
            if let Err(e) = std::fs::create_dir_all(parent) {
                tracing::warn!(error = %e, path = %parent.display(), "Failed to create sidecar state directory");
            }
        }
        let started_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let target_url = format!("http://127.0.0.1:{port}");
        let job_state = json!({
            "pid": pid,
            "port": port,
            "backend": backend,
            "url": target_url,
            "script_hash": system::embedded_sidecar_hash(),
            "log_path": log_path.to_string_lossy(),
            "started_at": started_at,
            "parent_pid": std::process::id()
        });
        if let Err(e) = system::write_job_state_atomic(&job_path, &job_state) {
            tracing::warn!(error = %e, path = %job_path.display(), "Failed to persist sidecar launch state");
        }
        let reaper_job_path = job_path.clone();
        std::thread::spawn(move || {
            system::reap_sidecar_child(child, pid, Some(started_at), reaper_job_path)
        });
        Ok(())
    }

    async fn reap_tick(&self) {
        let Ok(_guard) = self.transition.try_lock() else {
            return;
        };
        let (phase, port, starting_for, in_flight, shutting_down) = {
            let Ok(st) = self.inner.lock() else {
                return;
            };
            (
                st.phase,
                st.port,
                st.started_at.map(|at| at.elapsed()),
                st.in_flight,
                st.shutting_down,
            )
        };
        if shutting_down {
            return;
        }

        if phase == Phase::Starting {
            let url = format!("http://127.0.0.1:{port}");
            let health = system::probe_http_health_timeout(&url, HEALTH_POLL_TIMEOUT).await;
            if health.running && health.ready {
                self.mark_ready(port, &url, health.backend.clone());
                system::invalidate_runtime_status_cache().await;
            } else if health.running {
                // Server bound the port but reports not ready (backend load
                // error). Tear down the failed process so it does not linger
                // holding the port/VRAM, and apply failure backoff.
                let message = health
                    .error
                    .clone()
                    .unwrap_or_else(|| "sidecar reported not ready".to_string());
                tracing::warn!(port, error = %message, "Stopping neural sidecar that failed to become ready");
                if tokio::task::spawn_blocking(move || system::stop_managed_sidecar_on_port(port))
                    .await
                    .is_err()
                {
                    tracing::warn!(port, "Sidecar failed-start stop task failed to join");
                }
                self.mark_failure(message);
                system::invalidate_runtime_status_cache().await;
            } else if system::launch_job_process(port).is_none() {
                self.mark_failure("sidecar exited before becoming ready".to_string());
                system::invalidate_runtime_status_cache().await;
            } else if starting_for.unwrap_or_default() >= start_timeout() {
                let message = format!(
                    "sidecar did not become ready within {}s",
                    start_timeout().as_secs()
                );
                tracing::warn!(port, error = %message, "Stopping timed-out neural sidecar launch");
                if tokio::task::spawn_blocking(move || system::stop_managed_sidecar_on_port(port))
                    .await
                    .is_err()
                {
                    tracing::warn!(port, "Sidecar timeout stop task failed to join");
                }
                self.mark_failure(message);
                system::invalidate_runtime_status_cache().await;
            }
            // Never apply idle TTL while a launch is still in flight; the next
            // tick will evaluate the ready/stopped state with fresh timestamps.
            return;
        }

        let Some(ttl) = idle_ttl() else {
            return;
        };
        if phase != Phase::Ready {
            return;
        }
        if keep_warm() || in_flight > 0 {
            return;
        }
        // Re-read after the snapshot in case a lease/use arrived just now.
        let (phase, in_flight, port, idle_for) = {
            let Ok(st) = self.inner.lock() else {
                return;
            };
            (st.phase, st.in_flight, st.port, st.last_used.elapsed())
        };
        if phase != Phase::Ready || in_flight > 0 || idle_for < ttl {
            return;
        }
        tracing::info!(
            port,
            idle_secs = ttl.as_secs(),
            "Stopping idle neural sidecar"
        );
        self.stop_port_locked(port).await;
    }
}

/// True when a voice id carries a custom/cloned profile prefix that can route
/// through the neural cloning sidecar. Built-in qwen3 base voices
/// (`qwen3-female-conversational`, `qwen3-male-narrator`) are intentionally
/// excluded: their non-cloned synthesis path only uses the sidecar for
/// Punjabi/Odia scripts, so English base synthesis must never wait for a cold
/// sidecar start.
pub fn voice_id_may_clone(voice: &str) -> bool {
    let lower = voice.trim().to_ascii_lowercase();
    [
        "cloned-",
        "studio-cloned-",
        "studio-blended-",
        "qwen3-cloned-",
        "designed-",
        "persona-",
        "custom-",
        "qwen3-blended-",
        "blended-",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix))
}

/// True when `voice` either resolves to a stored voice profile or carries a
/// cloning profile prefix. Shared by MCP and pipeline lazy-start gates.
pub async fn voice_name_needs_sidecar(
    profiles: &voxforge_engine::VoiceProfileStore,
    voice: &str,
) -> bool {
    let trimmed = voice.trim();
    if trimmed.is_empty() {
        return false;
    }
    voice_id_may_clone(trimmed) || profiles.find(trimmed).await.is_some()
}

/// True when `engine_id`'s direct `TtsEngine::synthesize` path for `voice_id`
/// and `text` will touch the neural sidecar. This follows engine behaviour for
/// A/B, Voice CI, and benchmark-style calls (which invoke the engine directly),
/// unlike [`voice_name_needs_sidecar`] which gates store-backed cloning routes.
/// Built-in qwen3 voices and seeded base profiles synthesize through Edge, so
/// English requests for them must never cold-start the sidecar.
pub async fn engine_voice_needs_sidecar(
    registry: &voxforge_engine::EngineRegistry,
    engine_id: &str,
    voice_id: &str,
    text: &str,
) -> bool {
    if !engine_id.eq_ignore_ascii_case("qwen3-tts") {
        return false;
    }
    let script_fallback = matches!(
        voxforge_engine::qwen3::detect_script_lang(text),
        "pa" | "or"
    );
    let Some(engine) = registry.get("qwen3-tts").await else {
        return false;
    };
    let Ok(voices) = engine.voices().await else {
        return script_fallback;
    };
    let voice = voice_id.trim();
    let builtin = matches!(voice, "qwen3-female-conversational" | "qwen3-male-narrator");
    match voices.iter().find(|v| v.id == voice) {
        Some(v) if !builtin => !v
            .tags
            .iter()
            .any(|tag| tag.eq_ignore_ascii_case("tone-match")),
        _ => script_fallback,
    }
}

/// Convenience helper for request handlers: acquire a lease so the idle reaper
/// cannot stop the sidecar mid-request.
pub fn begin_request_lease() -> SidecarLease {
    SidecarLease::begin()
}

/// Convenience helper for request handlers that need the sidecar ready.
pub async fn ensure_ready_for_request() -> Option<String> {
    supervisor().ensure_ready().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_ttl_defaults_to_five_minutes_and_zero_disables() {
        let key = "VOXFORGE_SIDECAR_IDLE_TTL_SECS";
        let previous = std::env::var(key).ok();
        std::env::remove_var(key);
        assert_eq!(idle_ttl(), Some(Duration::from_secs(300)));
        std::env::set_var(key, "0");
        assert_eq!(idle_ttl(), None);
        std::env::set_var(key, "7");
        assert_eq!(idle_ttl(), Some(Duration::from_secs(7)));
        match previous {
            Some(v) => std::env::set_var(key, v),
            None => std::env::remove_var(key),
        }
    }

    #[test]
    fn keep_warm_and_autostart_flags_parse() {
        let kw = "VOXFORGE_SIDECAR_KEEP_WARM";
        let auto = "VOXFORGE_AUTOSTART_SIDECAR";
        let prev_kw = std::env::var(kw).ok();
        let prev_auto = std::env::var(auto).ok();
        std::env::remove_var(kw);
        std::env::remove_var(auto);
        assert!(!keep_warm());
        assert!(auto_start_enabled());
        std::env::set_var(kw, "yes");
        std::env::set_var(auto, "0");
        assert!(keep_warm());
        assert!(!auto_start_enabled());
        match prev_kw {
            Some(v) => std::env::set_var(kw, v),
            None => std::env::remove_var(kw),
        }
        match prev_auto {
            Some(v) => std::env::set_var(auto, v),
            None => std::env::remove_var(auto),
        }
    }

    #[test]
    fn leases_track_in_flight_count() {
        let sup = Arc::new(SidecarSupervisor {
            inner: Mutex::new(SupervisorState::default()),
            transition: Arc::new(tokio::sync::Mutex::new(())),
        });
        sup.begin_request();
        assert_eq!(sup.inner.lock().unwrap().in_flight, 1);
        sup.finish_request();
        assert_eq!(sup.inner.lock().unwrap().in_flight, 0);
    }
}
