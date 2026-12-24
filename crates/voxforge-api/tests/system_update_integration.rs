use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;
use voxforge_api::{create_app, AppState};
use voxforge_core::store::memory::MemoryStore;
use voxforge_engine::{EngineRegistry, MockTtsEngine};
use voxforge_hardware::HardwareProbe;

async fn test_app() -> axum::Router {
    let registry = Arc::new(EngineRegistry::new());
    registry
        .register(Arc::new(MockTtsEngine::new(24_000)))
        .await;

    let store = Arc::new(MemoryStore::new());
    let hardware = HardwareProbe::probe();
    let catalog = Arc::new(
        voxforge_catalog::ModelCatalogStore::with_curated_models()
            .with_simulated_downloads(true)
            .with_install_roots(voxforge_catalog::InstallRoots::isolated(PathBuf::from(
                "models",
            ))),
    );
    let state = AppState::new(registry, store, hardware, None)
        .with_model_catalog(catalog)
        .with_sidecar_autodetect(false);
    create_app(state)
}

async fn read_json(resp: axum::response::Response) -> Value {
    let bytes = resp
        .into_body()
        .collect()
        .await
        .expect("collect response body")
        .to_bytes();
    serde_json::from_slice(&bytes).expect("valid JSON response")
}

#[tokio::test]
async fn test_health_and_openapi_routes_wired() {
    let app = test_app().await;

    let health = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    let body = read_json(health).await;
    assert_eq!(body["status"], "healthy");

    let spec_resp = app
        .oneshot(
            Request::builder()
                .uri("/openapi.json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(spec_resp.status(), StatusCode::OK);
    let spec = read_json(spec_resp).await;
    assert!(spec["paths"].get("/v1/audio/speech").is_some());
    assert!(spec["paths"].get("/v1/system/update").is_some());
    assert!(spec["paths"].get("/v1/system/restart").is_some());
}

#[tokio::test]
async fn test_update_progress_and_apply_rejects_malformed_json() {
    let app = test_app().await;

    let progress = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/system/update/progress")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(progress.status(), StatusCode::OK);
    let p_json = read_json(progress).await;
    assert!(p_json.get("phase").is_some());
    assert!(p_json.get("active").is_some());

    let bad_apply = app
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/v1/system/update/apply")
                .header("content-type", "application/json")
                .body(Body::from("{not valid json"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_apply.status(), StatusCode::BAD_REQUEST);
    let err = read_json(bad_apply).await;
    assert_eq!(err["title"], "Malformed Request Body");
}

#[tokio::test]
async fn test_restart_disabled_in_cargo_dev_mode() {
    let app = test_app().await;

    let resp = app
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/v1/system/restart")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let err = read_json(resp).await;
    assert_eq!(err["title"], "Restart Skipped in Cargo Dev Mode");
}

#[tokio::test]
async fn test_twilio_stub_returns_501_not_implemented() {
    let app = test_app().await;

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/v1/telephony/twilio/stream")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_IMPLEMENTED);
    let err = read_json(resp).await;
    assert_eq!(err["title"], "Twilio Media Streams Not Implemented");
}
