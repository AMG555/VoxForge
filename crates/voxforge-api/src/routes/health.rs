use std::collections::HashMap;
use std::time::Duration;

use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

use crate::state::AppState;

pub async fn health_check() -> Json<Value> {
    // Probe candidate neural sidecar ports concurrently (250ms per-port timeout)
    let sidecar_info = probe_sidecar_backend().await;
    Json(json!({
        "status": "healthy",
        "service": "voxforge",
        "version": env!("CARGO_PKG_VERSION"),
        "neural_sidecar": sidecar_info,
    }))
}

/// Explicit disable sentinels (`off`, `none`, `disabled`) mean "never probe the
/// sidecar" for both the health endpoint and the cloning/ASR engines.
fn sidecar_probe_disabled(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "off" | "none" | "disabled"
    )
}

/// Probe the neural sidecar backend via its HTTP `/health` endpoint so callers
/// can tell "not running" apart from "process up but backend failed to load".
/// Uses the first configured/well-known reachable port with a short timeout.
async fn probe_sidecar_backend() -> Value {
    let explicit = std::env::var("VOXFORGE_SIDECAR_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("VOXFORGE_QWEN3_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });
    if let Some(raw) = explicit {
        if sidecar_probe_disabled(&raw) {
            return json!({ "running": false, "ready": false });
        }
    }
    let candidates = {
        let mut v = Vec::new();
        if let Ok(url) = std::env::var("VOXFORGE_SIDECAR_URL") {
            let trimmed = url.trim().trim_end_matches('/').to_string();
            if !trimmed.is_empty() {
                v.push(trimmed);
            }
        }
        // Well-known sidecar ports: OmniVoice=9000, Kokoro=8880, CosyVoice2=9880,
        // F5-TTS=8000, generic neural sidecar=5000
        for port in [9000u16, 8880, 9880, 8000, 5000] {
            let url = format!("http://127.0.0.1:{port}");
            if !v.contains(&url) {
                v.push(url);
            }
        }
        v
    };
    let timeout = Duration::from_millis(250);
    let statuses = futures::future::join_all(candidates.iter().map(|url| {
        let url = url.clone();
        async move {
            let status = crate::routes::system::probe_http_health_timeout(&url, timeout).await;
            (url, status)
        }
    }))
    .await;
    for (url, status) in statuses {
        // Ignore unrelated services on shared local ports (e.g. FastAPI on :8000)
        // that return HTTP 200 /health without VoxForge sidecar metadata.
        let identifies_as_sidecar = status.backend.is_some()
            || status.cloning_capable
            || !status.available_backends.is_empty()
            || status.error.is_some();
        if status.running && identifies_as_sidecar {
            return sidecar_health_json(&status, &url);
        }
    }

    json!({ "running": false, "ready": false })
}

fn sidecar_health_json(
    status: &crate::routes::system::RuntimeEndpointStatus,
    fallback_url: &str,
) -> Value {
    json!({
        "running": true,
        "url": status.url.clone().unwrap_or_else(|| fallback_url.to_string()),
        "ready": status.ready,
        "backend": status.backend,
        "device": status.device,
        "device_name": status.device_name,
        "torch_version": status.torch_version,
        "cuda_available": status.cuda_available,
        "python_executable": status.python_executable,
        "device_fallback": status.device_fallback,
        "device_fallback_reason": status.device_fallback_reason,
        "cloning_capable": status.cloning_capable,
        "error": status.error,
    })
}

pub async fn readiness_check(State(state): State<AppState>) -> Response {
    let engine_ids = state.engine_registry.list_engines().await;
    let mut health_map = HashMap::new();
    let mut healthy_count = 0;
    let total_count = engine_ids.len();

    let check_futures = engine_ids.iter().map(|id| {
        let registry = state.engine_registry.clone();
        let id = id.clone();
        async move {
            if let Some(engine) = registry.get(&id).await {
                let status = match engine.health_check().await {
                    Ok(true) => "healthy",
                    Ok(false) => "unavailable",
                    Err(_) => "unreachable",
                };
                (id, Some(status))
            } else {
                (id, None)
            }
        }
    });

    let results = futures::future::join_all(check_futures).await;
    for (id, status) in results {
        if let Some(s) = status {
            if s == "healthy" {
                healthy_count += 1;
            }
            health_map.insert(id, s);
        }
    }

    let overall_status = if total_count == 0 || healthy_count == total_count {
        "ready"
    } else if healthy_count > 0 {
        "degraded"
    } else {
        "unhealthy"
    };

    let status_code = if overall_status == "unhealthy" && total_count > 0 {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    };

    let body = json!({
        "status": overall_status,
        "healthy_engines": healthy_count,
        "total_engines": total_count,
        "registered_engines": engine_ids,
        "engine_health": health_map,
        "hardware_tier": state.hardware_profile.assigned_tier.to_string(),
        "arch": state.hardware_profile.arch,
        "os": state.hardware_profile.os,
        "hardware_profile": &state.hardware_profile
    });

    (status_code, Json(body)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use voxforge_core::store::memory::MemoryStore;
    use voxforge_engine::{EngineRegistry, MockTtsEngine};
    use voxforge_hardware::HardwareProbe;

    #[tokio::test]
    async fn test_health_check_payload() {
        let start = std::time::Instant::now();
        let res = health_check().await;
        let elapsed = start.elapsed();
        assert_eq!(res.0["status"], "healthy");
        assert_eq!(res.0["service"], "voxforge");
        assert!(!res.0["version"].as_str().unwrap().is_empty());
        // neural_sidecar field must be present (running: true or false)
        assert!(res.0.get("neural_sidecar").is_some());
        // Concurrent probing must stay well under the old 6x600ms sequential bound.
        assert!(
            elapsed < Duration::from_millis(1500),
            "expected concurrent /health probe < 1.5s, got {elapsed:?}"
        );
    }

    #[test]
    fn test_sidecar_health_json_preserves_device_fallback_fields() {
        let status = crate::routes::system::RuntimeEndpointStatus {
            running: true,
            ready: true,
            backend: Some("omnivoice".to_string()),
            device: Some("cpu".to_string()),
            device_name: Some("CPU fallback (8 threads)".to_string()),
            torch_version: Some("2.6.0+cu124".to_string()),
            cuda_available: Some(true),
            python_executable: Some("/opt/venv/bin/python".to_string()),
            device_fallback: true,
            device_fallback_reason: Some("OmniVoice on cuda failed; using CPU".to_string()),
            cloning_capable: true,
            ..Default::default()
        };
        let body = sidecar_health_json(&status, "http://127.0.0.1:9000");
        assert_eq!(body["running"], true);
        assert_eq!(body["ready"], true);
        assert_eq!(body["backend"], "omnivoice");
        assert_eq!(body["device"], "cpu");
        assert_eq!(body["device_name"], "CPU fallback (8 threads)");
        assert_eq!(body["torch_version"], "2.6.0+cu124");
        assert_eq!(body["cuda_available"], true);
        assert_eq!(body["python_executable"], "/opt/venv/bin/python");
        assert_eq!(body["device_fallback"], true);
        assert_eq!(
            body["device_fallback_reason"],
            "OmniVoice on cuda failed; using CPU"
        );
        assert_eq!(body["url"], "http://127.0.0.1:9000");
    }

    #[test]
    fn test_sidecar_probe_disable_sentinels() {
        for raw in ["off", "none", "disabled", " OFF ", "Disabled"] {
            assert!(sidecar_probe_disabled(raw), "{raw}");
        }
        for raw in ["", "http://127.0.0.1:9000", "localhost:9000"] {
            assert!(!sidecar_probe_disabled(raw), "{raw}");
        }
    }

    #[tokio::test]
    async fn test_readiness_check_concurrent_evaluation() {
        let registry = Arc::new(EngineRegistry::new());
        let mock_engine = Arc::new(MockTtsEngine::new(24000));
        registry.register(mock_engine).await;

        let store = Arc::new(MemoryStore::new());
        let hardware = HardwareProbe::probe();
        let state = AppState::new(registry, store, hardware, None);

        let resp = readiness_check(State(state)).await;
        assert_eq!(resp.status(), StatusCode::OK);
    }
}
