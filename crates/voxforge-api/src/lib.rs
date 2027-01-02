#![recursion_limit = "256"]
// `chunks_exact_to_as_chunks` was added in Rust 1.99 clippy; older stable versions don't know
// this lint. `unknown_lints` silences the "unknown lint" warning on older compilers so the lint
// allow doesn't itself become a `-D warnings` failure.
#![allow(unknown_lints, clippy::chunks_exact_to_as_chunks)]

pub mod metrics;
pub mod middleware;
pub mod routes;
pub mod server;
pub mod sidecar_supervisor;
pub mod state;

use axum::http::{header, HeaderName, HeaderValue, Method};
use axum::{
    extract::DefaultBodyLimit, middleware::from_fn, middleware::from_fn_with_state, Router,
};
use tower_http::compression::CompressionLayer;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::trace::TraceLayer;

pub use state::AppState;

/// True when a browser `Origin` header value is permitted to call the API.
fn is_allowed_origin(origin_str: &str) -> bool {
    middleware::is_allowed_origin(origin_str)
}

pub fn create_app(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(
            |origin: &HeaderValue, _parts: &axum::http::request::Parts| {
                if let Ok(origin_str) = origin.to_str() {
                    if is_allowed_origin(origin_str) {
                        return true;
                    }
                    if let Ok(allowed) = std::env::var("VOXFORGE_ALLOWED_ORIGINS") {
                        for item in allowed.split(',') {
                            if item.trim().eq_ignore_ascii_case(origin_str) {
                                return true;
                            }
                        }
                    }
                }
                false
            },
        ))
        // Enumerate methods/headers rather than `Any` so a page served from any
        // other localhost port cannot drive arbitrary verbs/headers against the
        // API (auth still requires a valid key, but this narrows the surface).
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            header::ORIGIN,
            HeaderName::from_static("x-api-key"),
            HeaderName::from_static("x-voxforge-api-key"),
            HeaderName::from_static("x-request-id"),
        ]);

    routes::build_api_router()
        .layer(from_fn(middleware::host_validation))
        .layer(from_fn_with_state(
            state.clone(),
            middleware::auth_middleware,
        ))
        .layer(from_fn_with_state(
            state.clone(),
            middleware::rate_limit_middleware,
        ))
        .layer(from_fn_with_state(
            state.clone(),
            middleware::request_id_and_metrics,
        ))
        // Allow 36 MB so base64-encoded 25 MB audio (~33.3 MB) reaches handler validation.
        .layer(DefaultBodyLimit::max(36 * 1024 * 1024))
        .layer(from_fn(middleware::problem_details_for_rejections))
        .fallback(routes::embedded_ui::static_handler)
        .layer(from_fn(middleware::security_headers))
        .layer(cors)
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use std::sync::Arc;
    use tower::ServiceExt;
    use uuid::Uuid;
    use voxforge_core::models::{NodeType, PipelineDefinition, PipelineNode};
    use voxforge_core::store::memory::MemoryStore;
    use voxforge_engine::{EngineRegistry, MockTtsEngine};
    use voxforge_hardware::HardwareProbe;

    async fn setup_test_state_with_hardware(
        api_key: Option<String>,
        hardware: voxforge_hardware::HardwareProfile,
    ) -> AppState {
        let registry = Arc::new(EngineRegistry::new());
        let mock_engine = Arc::new(MockTtsEngine::new(24000));
        registry.register(mock_engine).await;

        let store = Arc::new(MemoryStore::new());
        let catalog = Arc::new(
            voxforge_catalog::ModelCatalogStore::with_curated_models()
                .with_simulated_downloads(true)
                .with_install_roots(voxforge_catalog::InstallRoots::isolated(
                    std::path::PathBuf::from("models"),
                )),
        );
        let asset_dir =
            std::env::temp_dir().join(format!("voxforge-test-pipeline-assets-{}", Uuid::new_v4()));
        AppState::new(registry, store, hardware, api_key)
            .with_model_catalog(catalog)
            .with_pipeline_asset_dir(asset_dir)
    }

    async fn setup_test_state(api_key: Option<String>) -> AppState {
        setup_test_state_with_hardware(api_key, HardwareProbe::probe()).await
    }

    #[tokio::test]
    async fn test_health_route() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let req = Request::builder()
            .uri("/health")
            .body(Body::empty())
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        assert_eq!(res.headers().get("x-frame-options").unwrap(), "DENY");
    }

    #[tokio::test]
    async fn test_host_header_validation_blocks_rebinding() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let evil_req = Request::builder()
            .uri("/health")
            .header("host", "evil-attacker-site.com")
            .body(Body::empty())
            .unwrap();

        let evil_res = app.oneshot(evil_req).await.unwrap();
        assert_eq!(evil_res.status(), StatusCode::FORBIDDEN);

        let state2 = setup_test_state(None).await;
        let app2 = create_app(state2);
        let valid_req = Request::builder()
            .uri("/health")
            .header("host", "localhost:8080")
            .body(Body::empty())
            .unwrap();

        let valid_res = app2.oneshot(valid_req).await.unwrap();
        assert_eq!(valid_res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_readiness_route() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let req = Request::builder()
            .uri("/health/ready")
            .body(Body::empty())
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], "ready");
        assert!(json["registered_engines"].is_array());
    }

    #[tokio::test]
    async fn test_models_list_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let req = Request::builder()
            .uri("/v1/models")
            .body(Body::empty())
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["object"], "list");
        assert!(!json["data"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_voices_list_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let req = Request::builder()
            .uri("/v1/voices")
            .body(Body::empty())
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(json["total"].as_u64().unwrap() >= 2);
    }

    #[tokio::test]
    async fn test_openai_speech_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let payload = serde_json::json!({
            "model": "mock-tts",
            "input": "Testing OpenAI speech route",
            "voice": "mock-en-female",
            "response_format": "wav",
            "speed": 1.0
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("Content-Type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/wav");
    }

    #[tokio::test]
    async fn test_openai_speech_with_paralinguistic_emotion_tags() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let payload = serde_json::json!({
            "model": "mock-tts",
            "input": "That is incredible! [laugh] I really love it. [sigh] Goodbye.",
            "voice": "mock-en-female",
            "response_format": "wav",
            "speed": 1.0,
            "crossfade_ms": 25
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("Content-Type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/wav");

        let body = res.into_body().collect().await.unwrap().to_bytes();
        assert!(body.len() > 100);
        assert_eq!(&body[0..4], b"RIFF");
    }

    #[tokio::test]
    async fn test_assess_reference_audio_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let pcm: Vec<i16> = (0..24000)
            .map(|i| ((i as f32 * 0.05).sin() * 12000.0) as i16)
            .collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
        let hex_audio = hex::encode(&wav);

        let req = Request::builder()
            .method("POST")
            .uri("/v1/voices/assess")
            .header("Content-Type", "application/json")
            .body(Body::from(
                serde_json::json!({
                    "audio_base64": hex_audio
                })
                .to_string(),
            ))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["sample_rate"], 24000);
        assert!(!json["is_silent"].as_bool().unwrap());
        assert!(json["clarity_rating"].is_string());
    }

    #[tokio::test]
    async fn test_verify_voice_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let pcm: Vec<i16> = (0..9600)
            .map(|i| ((i as f32 * 0.05).sin() * 12000.0) as i16)
            .collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
        let hex_audio = hex::encode(&wav);

        let req = Request::builder()
            .method("POST")
            .uri("/v1/voices/verify")
            .header("Content-Type", "application/json")
            .body(Body::from(
                serde_json::json!({
                    "reference_audio_base64": hex_audio,
                    "test_audio_base64": hex_audio
                })
                .to_string(),
            ))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(json["is_match"].as_bool().unwrap());
        let sim = json["similarity_score"].as_f64().unwrap();
        assert!(sim > 0.95);
        assert_eq!(json["confidence_rating"], "high");
    }

    /// Build a JSON POST request for the router under test.
    fn json_post(uri: &str, body: serde_json::Value) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri(uri)
            .header("Content-Type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    #[tokio::test]
    async fn test_unknown_voice_is_not_silently_substituted() {
        // A concrete-but-unknown voice must be a 404, never the engine's first
        // voice returned with a 200 (which is a different speaker).
        let app = create_app(setup_test_state(None).await);
        let res = app
            .oneshot(json_post(
                "/v1/audio/speech",
                serde_json::json!({ "model": "mock-tts", "input": "hello", "voice": "totally-not-a-voice" }),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn test_blank_voice_uses_engine_default() {
        // Omitting / blanking the voice is the intended "use this engine" case.
        let app = create_app(setup_test_state(None).await);
        let res = app
            .oneshot(json_post(
                "/v1/audio/speech",
                serde_json::json!({ "model": "mock-tts", "input": "hello", "voice": "" }),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_dub_unknown_speaker_returns_404() {
        let app = create_app(setup_test_state(None).await);
        let res = app
            .oneshot(json_post(
                "/v1/audio/dub",
                serde_json::json!({ "script": [ { "speaker": "no-such-speaker", "text": "hello" } ] }),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn test_dub_invalid_precision_returns_400() {
        let app = create_app(setup_test_state(None).await);
        let res = app
            .oneshot(json_post(
                "/v1/audio/dub",
                serde_json::json!({
                    "script": [ { "speaker": "mock-en-female", "text": "hello" } ],
                    "precision": 20
                }),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn test_conversion_invalid_precision_returns_400() {
        let app = create_app(setup_test_state(None).await);
        let res = app
            .oneshot(json_post(
                "/v1/audio/speech-to-speech",
                serde_json::json!({ "audio_base64": "AAAA", "target_voice": "mock-en-female", "precision": 20 }),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn test_jobs_checkpoint_empty_job_id_rejected() {
        // An empty id would sanitize to the shared "unknown" dir and collide
        // with other jobs; it must be rejected instead.
        let app = create_app(setup_test_state(None).await);
        let res = app
            .oneshot(json_post(
                "/v1/jobs/checkpoint",
                serde_json::json!({ "job_id": "", "job_type": "audiobook", "title": "T", "chapters": [] }),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn test_verify_voice_unknown_profile_returns_404() {
        let app = create_app(setup_test_state(None).await);
        let pcm: Vec<i16> = (0..9600)
            .map(|i| ((i as f32 * 0.05).sin() * 12000.0) as i16)
            .collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
        let audio = hex::encode(&wav);
        let res = app
            .oneshot(json_post(
                "/v1/voices/verify",
                serde_json::json!({ "test_audio_base64": audio, "voice_profile_id": "no-such-profile" }),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn test_compose_in_character_unknown_profile_returns_404() {
        let app = create_app(setup_test_state(None).await);
        let res = app
            .oneshot(json_post(
                "/v1/voices/no-such-profile/compose",
                serde_json::json!({ "prompt": "hello" }),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn test_openai_speech_empty_input_fails() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let payload = serde_json::json!({
            "model": "mock-tts",
            "input": "   ",
            "voice": "mock-en-female"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("Content-Type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn test_openai_speech_missing_voice_fails() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let payload = serde_json::json!({
            "model": "non-existent-engine",
            "input": "Valid text input",
            "voice": "non-existent-voice"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("Content-Type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn test_qa_ab_test_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let payload = serde_json::json!({
            "name": "API QA Evaluation",
            "text": "Automated evaluation comparison.",
            "variant_a": {
                "text": "",
                "voice_id": "mock-en-female",
                "speed": 1.0,
                "pitch": 0.0,
                "format": "wav"
            },
            "variant_b": {
                "text": "",
                "voice_id": "mock-en-male",
                "speed": 1.2,
                "pitch": 2.0,
                "format": "wav"
            }
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/qa/ab-test")
            .header("Content-Type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["scenario_name"], "API QA Evaluation");
        assert!(json["variant_a"]["latency_ms"].is_f64());
        assert!(json["variant_b"]["latency_ms"].is_f64());
        assert!(!json["recommended_variant"].as_str().unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_qa_ab_test_include_audio_returns_wav() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let payload = serde_json::json!({
            "name": "Audio Return Test",
            "text": "Return synthesized audio with the comparison.",
            "variant_a": { "text": "", "voice_id": "mock-en-female" },
            "variant_b": { "text": "", "voice_id": "mock-en-male" }
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/qa/ab-test?include_audio=true")
            .header("Content-Type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["scenario_name"], "Audio Return Test");
        // Both WAV payloads must be present and base64-encoded RIFF headers.
        for key in ["audio_a_base64", "audio_b_base64"] {
            let encoded = json[key].as_str().expect("audio field should be a string");
            assert!(
                encoded.starts_with("UklGR"),
                "{key} should start with RIFF base64"
            );
            assert!(encoded.len() > 64, "{key} should contain audio payload");
        }
    }

    #[tokio::test]
    async fn test_qa_ab_test_empty_text_rejected() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let payload = serde_json::json!({
            "name": "Empty Test",
            "text": "  ",
            "variant_a": { "text": "", "voice_id": "mock-en-female" },
            "variant_b": { "text": "", "voice_id": "mock-en-male" }
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/qa/ab-test")
            .header("Content-Type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn test_pipeline_execute_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let pipeline = PipelineDefinition {
            id: Uuid::new_v4(),
            category: None,
            tags: Vec::new(),
            sticky_notes: None,
            name: "API Pipeline Test".to_string(),
            description: None,
            nodes: vec![
                PipelineNode {
                    id: "p1".to_string(),
                    name: "In".to_string(),
                    node_type: NodeType::TextInput,
                    params: serde_json::json!({ "text": "Testing pipeline execution via API" }),
                    position: None,
                },
                PipelineNode {
                    id: "p2".to_string(),
                    name: "Synth".to_string(),
                    node_type: NodeType::Synthesizer,
                    params: serde_json::json!({}),
                    position: None,
                },
                PipelineNode {
                    id: "p3".to_string(),
                    name: "Out".to_string(),
                    node_type: NodeType::OutputSink,
                    params: serde_json::json!({}),
                    position: None,
                },
            ],
            edges: vec![
                voxforge_core::models::PipelineEdge {
                    id: "e1".to_string(),
                    from_node: "p1".to_string(),
                    to_node: "p2".to_string(),
                    from_port: None,
                    to_port: None,
                },
                voxforge_core::models::PipelineEdge {
                    id: "e2".to_string(),
                    from_node: "p2".to_string(),
                    to_node: "p3".to_string(),
                    from_port: None,
                    to_port: None,
                },
            ],
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };

        let req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/execute")
            .header("Content-Type", "application/json")
            .body(Body::from(
                serde_json::to_string(&serde_json::json!({
                    "pipeline": pipeline,
                    "input_text": null
                }))
                .unwrap(),
            ))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/wav");
    }

    #[tokio::test]
    async fn test_pipeline_execute_rejects_cyclic_graph_before_decoding_audio() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let body = serde_json::json!({
            "pipeline": {
                "name": "Cyclic execute",
                "nodes": [
                    { "id": "a", "name": "A", "node_type": "text_input", "params": { "text": "hi" } },
                    { "id": "b", "name": "B", "node_type": "output_sink", "params": {} }
                ],
                "edges": [
                    { "id": "e1", "from_node": "a", "to_node": "b" },
                    { "id": "e2", "from_node": "b", "to_node": "a" }
                ]
            },
            "input_audio_base64": "!!!not-valid-base64!!!",
            "background_audio_base64": "!!!not-valid-base64!!!"
        });
        let req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/execute")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let problem: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            problem["type"],
            "https://www.voxforge.run.place/errors/pipeline-validation-error"
        );
    }

    #[tokio::test]
    async fn test_pipeline_library_crud_and_validation() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let pipeline_id = Uuid::new_v4();
        let make_payload = |name: &str, nodes: serde_json::Value, edges: serde_json::Value| {
            serde_json::json!({
                "id": pipeline_id,
                "name": name,
                "description": "  created via canvas  ",
                "category": " Podcast ",
                "tags": [" Dialogue ", "dialogue", "Fiction", ""],
                "sticky_notes": [{
                    "id": "sticky-1",
                    "title": "Note",
                    "content": "Keep me",
                    "color": "amber",
                    "position": { "x": 10, "y": 20 }
                }],
                "nodes": nodes,
                "edges": edges,
                "created_at": "2020-01-01T00:00:00Z",
                "updated_at": "2020-01-01T00:00:00Z"
            })
        };
        let nodes = serde_json::json!([
            { "id": "n1", "name": "Text", "node_type": "text_input", "params": { "text": "Hello world" } },
            { "id": "n2", "name": "Synth", "node_type": "synthesizer", "params": {} },
            { "id": "n3", "name": "Out", "node_type": "output_sink", "params": {} }
        ]);
        let edges = serde_json::json!([
            { "id": "e1", "from_node": "n1", "to_node": "n2" },
            { "id": "e2", "from_node": "n2", "to_node": "n3" }
        ]);
        let post = |body: serde_json::Value| {
            Request::builder()
                .method("POST")
                .uri("/v1/pipelines")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap()
        };

        // Create -> 201 with normalized metadata and server-owned timestamps.
        let res = app
            .clone()
            .oneshot(post(make_payload(
                "  Canvas CRUD Test  ",
                nodes.clone(),
                edges.clone(),
            )))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let created: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(created["name"], "Canvas CRUD Test");
        assert_eq!(created["description"], "created via canvas");
        assert_eq!(created["category"], "Podcast");
        assert_eq!(created["tags"], serde_json::json!(["Dialogue", "Fiction"]));
        assert_eq!(created["sticky_notes"][0]["content"], "Keep me");
        assert_ne!(created["created_at"], "2020-01-01T00:00:00Z");
        assert_ne!(created["updated_at"], "2020-01-01T00:00:00Z");
        let created_at = created["created_at"].clone();

        // List returns newest-first envelope with count.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/pipelines")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let list: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(list["count"], 1);
        assert_eq!(list["pipelines"][0]["id"], pipeline_id.to_string());

        // Get by id.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/pipelines/{pipeline_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let fetched: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(fetched["name"], "Canvas CRUD Test");

        // Update (upsert of existing UUID) -> 200, preserves created_at.
        let res = app
            .clone()
            .oneshot(post(make_payload(
                "Updated Name",
                nodes.clone(),
                edges.clone(),
            )))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let updated: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(updated["name"], "Updated Name");
        assert_eq!(updated["created_at"], created_at);

        // Validation failures.
        let res = app
            .clone()
            .oneshot(post(make_payload("", nodes.clone(), edges.clone())))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);

        let duplicate_nodes = serde_json::json!([
            { "id": "dup", "name": "A", "node_type": "text_input", "params": {} },
            { "id": "dup", "name": "B", "node_type": "output_sink", "params": {} }
        ]);
        let res = app
            .clone()
            .oneshot(post(make_payload(
                "Duplicates",
                duplicate_nodes,
                serde_json::json!([]),
            )))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);

        let cyclic_nodes = serde_json::json!([
            { "id": "a", "name": "A", "node_type": "text_input", "params": {} },
            { "id": "b", "name": "B", "node_type": "output_sink", "params": {} }
        ]);
        let cyclic_edges = serde_json::json!([
            { "id": "e1", "from_node": "a", "to_node": "b" },
            { "id": "e2", "from_node": "b", "to_node": "a" }
        ]);
        let res = app
            .clone()
            .oneshot(post(make_payload("Cyclic", cyclic_nodes, cyclic_edges)))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNPROCESSABLE_ENTITY);

        // Malformed UUID in path is rejected as 400, not 404.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/pipelines/not-a-uuid")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);

        // Delete -> 204, then missing -> 404 on both get and delete.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/v1/pipelines/{pipeline_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        for method in ["GET", "DELETE"] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(format!("/v1/pipelines/{pipeline_id}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND);
        }
    }

    #[tokio::test]
    async fn test_pipeline_execute_telemetry_background_and_side_effect_save() {
        let state = setup_test_state(None).await;
        let app = create_app(state.clone());
        let pipeline_id = Uuid::new_v4();

        let bg_pcm: Vec<i16> = (0..24_000)
            .map(|i| (((i % 200) as i16) - 100).saturating_mul(20))
            .collect();
        let bg_wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&bg_pcm, 24_000, 1).unwrap();
        let bg_b64 = voxforge_engine::base64::encode(&bg_wav);

        let body = serde_json::json!({
            "pipeline": {
                "id": pipeline_id,
                "name": "Telemetry Pipeline",
                "nodes": [
                    { "id": "in", "name": "In", "node_type": "text_input", "params": { "text": "Telemetry check from the canvas." } },
                    { "id": "synth", "name": "Synth", "node_type": "synthesizer", "params": {} },
                    { "id": "mux", "name": "Mux", "node_type": "audio_mux", "params": { "background_volume": 0.2, "ducking": true } },
                    { "id": "out", "name": "Out", "node_type": "output_sink", "params": {} }
                ],
                "edges": [
                    { "id": "e1", "from_node": "in", "to_node": "synth" },
                    { "id": "e2", "from_node": "synth", "to_node": "mux" },
                    { "id": "e3", "from_node": "mux", "to_node": "out" }
                ]
            },
            "background_audio_base64": bg_b64
        });
        let req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/execute")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/wav");
        let telemetry_header = res
            .headers()
            .get("x-voxforge-pipeline-telemetry")
            .expect("telemetry header must be present")
            .to_str()
            .unwrap()
            .to_string();
        let telemetry_bytes = voxforge_engine::base64::decode(&telemetry_header)
            .expect("telemetry header must decode as base64");
        let telemetry: serde_json::Value = serde_json::from_slice(&telemetry_bytes).unwrap();
        assert!(telemetry["total_ms"].is_u64());
        let stages = telemetry["stages"].as_array().unwrap();
        assert_eq!(stages.len(), 4);
        assert_eq!(stages[0]["node_id"], "in");
        assert_eq!(
            stages[0]["output"]["text_chars"],
            "Telemetry check from the canvas.".chars().count()
        );
        assert!(stages[1]["output"]["audio_segments"].as_u64().unwrap() > 0);
        assert!(stages[1]["output"]["audio_ms"].as_u64().unwrap() > 0);
        assert!(
            (stages[2]["output"]["background_ms"].as_u64().unwrap() as i64 - 1000).abs() <= 5,
            "expected ~1000ms background, got {}",
            stages[2]["output"]["background_ms"]
        );
        assert!(stages[2]["output"]["master_ms"].as_u64().unwrap() > 0);

        let wav_body = res.into_body().collect().await.unwrap().to_bytes();
        assert!(wav_body.starts_with(b"RIFF"));

        // Running a pipeline persists its definition as a convenience side effect.
        let saved = state
            .data_store
            .get_pipeline(&pipeline_id)
            .await
            .unwrap()
            .expect("executed pipeline should be saved");
        assert_eq!(saved.name, "Telemetry Pipeline");

        // Execution must not overwrite an existing library entry (Canvas runs
        // only enabled nodes and Save owns definition updates).
        let mut edited = saved.clone();
        edited.name = "Saved Workflow Name".to_string();
        state.data_store.save_pipeline(&edited).await.unwrap();
        let second_req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/execute")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let second_res = app.oneshot(second_req).await.unwrap();
        assert_eq!(second_res.status(), StatusCode::OK);
        let after_second_run = state
            .data_store
            .get_pipeline(&pipeline_id)
            .await
            .unwrap()
            .expect("pipeline should still be saved");
        assert_eq!(
            after_second_run.name, "Saved Workflow Name",
            "execution must not overwrite an existing saved pipeline"
        );
    }

    #[tokio::test]
    async fn test_pipeline_asset_upload_execute_and_rejections() {
        let state = setup_test_state(None).await;
        let asset_dir = (*state.pipeline_asset_dir).clone();
        let app = create_app(state);

        let bg_pcm: Vec<i16> = (0..24_000)
            .map(|i| (((i % 200) as i16) - 100).saturating_mul(20))
            .collect();
        let bg_wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&bg_pcm, 24_000, 1).unwrap();

        let upload_req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/assets")
            .header("content-type", "application/octet-stream")
            .body(Body::from(bg_wav))
            .unwrap();
        let upload_res = app.clone().oneshot(upload_req).await.unwrap();
        assert_eq!(upload_res.status(), StatusCode::CREATED);
        let upload_bytes = upload_res.into_body().collect().await.unwrap().to_bytes();
        let upload_json: serde_json::Value = serde_json::from_slice(&upload_bytes).unwrap();
        let asset_id = upload_json["id"].as_str().expect("asset id").to_string();
        assert_eq!(upload_json["size_bytes"].as_u64().unwrap(), 48_044);

        let asset_path = asset_dir.join(format!("{asset_id}.bin"));
        assert!(asset_path.exists(), "uploaded asset should be stored");

        // Invalid bytes must fail early with a clear 400 and leave no asset.
        let bad_upload = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/assets")
            .header("content-type", "application/octet-stream")
            .body(Body::from(&b"not-audio"[..]))
            .unwrap();
        let bad_res = app.clone().oneshot(bad_upload).await.unwrap();
        assert_eq!(bad_res.status(), StatusCode::BAD_REQUEST);

        let pipeline_id = Uuid::new_v4();
        let pipeline = serde_json::json!({
            "id": pipeline_id,
            "name": "Asset Background Pipeline",
            "nodes": [
                { "id": "in", "name": "In", "node_type": "text_input", "params": { "text": "Asset background check." } },
                { "id": "synth", "name": "Synth", "node_type": "synthesizer", "params": {} },
                { "id": "mux", "name": "Mux", "node_type": "audio_mux", "params": { "background_volume": 0.2, "ducking": true } },
                { "id": "out", "name": "Out", "node_type": "output_sink", "params": {} }
            ],
            "edges": [
                { "id": "e1", "from_node": "in", "to_node": "synth" },
                { "id": "e2", "from_node": "synth", "to_node": "mux" },
                { "id": "e3", "from_node": "mux", "to_node": "out" }
            ]
        });

        let exec_req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/execute")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({
                    "pipeline": pipeline,
                    "background_audio_asset_id": asset_id
                })
                .to_string(),
            ))
            .unwrap();
        let exec_res = app.clone().oneshot(exec_req).await.unwrap();
        assert_eq!(exec_res.status(), StatusCode::OK);
        assert_eq!(exec_res.headers().get("content-type").unwrap(), "audio/wav");
        let telemetry_header = exec_res
            .headers()
            .get("x-voxforge-pipeline-telemetry")
            .expect("telemetry header")
            .to_str()
            .unwrap()
            .to_string();
        let telemetry_bytes = voxforge_engine::base64::decode(&telemetry_header).unwrap();
        let telemetry: serde_json::Value = serde_json::from_slice(&telemetry_bytes).unwrap();
        let background_ms = telemetry["stages"][2]["output"]["background_ms"]
            .as_u64()
            .expect("background_ms");
        assert!((background_ms as i64 - 1000).abs() <= 5);

        // Both inline base64 and an asset ID is ambiguous.
        let conflict_req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/execute")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({
                    "pipeline": pipeline,
                    "background_audio_asset_id": asset_id,
                    "background_audio_base64": "AAAA"
                })
                .to_string(),
            ))
            .unwrap();
        let conflict_res = app.clone().oneshot(conflict_req).await.unwrap();
        assert_eq!(conflict_res.status(), StatusCode::BAD_REQUEST);

        let missing_req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/execute")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({
                    "pipeline": pipeline,
                    "background_audio_asset_id": Uuid::new_v4().to_string()
                })
                .to_string(),
            ))
            .unwrap();
        let missing_res = app.clone().oneshot(missing_req).await.unwrap();
        assert_eq!(missing_res.status(), StatusCode::NOT_FOUND);

        let invalid_req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/execute")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({
                    "pipeline": pipeline,
                    "background_audio_asset_id": "../store.json"
                })
                .to_string(),
            ))
            .unwrap();
        let invalid_res = app.clone().oneshot(invalid_req).await.unwrap();
        assert_eq!(invalid_res.status(), StatusCode::BAD_REQUEST);

        let oversized = vec![0u8; crate::routes::pipeline::MAX_PIPELINE_ASSET_BYTES + 1];
        let oversized_req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/assets")
            .header("content-type", "application/octet-stream")
            .body(Body::from(oversized))
            .unwrap();
        let oversized_res = app.oneshot(oversized_req).await.unwrap();
        assert_eq!(oversized_res.status(), StatusCode::PAYLOAD_TOO_LARGE);

        let _ = std::fs::remove_dir_all(&asset_dir);

        let secured_state = setup_test_state(Some("test-secret".to_string())).await;
        let secured_asset_dir = (*secured_state.pipeline_asset_dir).clone();
        let secured_app = create_app(secured_state);
        let unauthenticated_req = Request::builder()
            .method("POST")
            .uri("/v1/pipeline/assets")
            .header("content-type", "application/octet-stream")
            .body(Body::from(vec![0u8; 4]))
            .unwrap();
        let unauthenticated_res = secured_app.oneshot(unauthenticated_req).await.unwrap();
        assert_eq!(unauthenticated_res.status(), StatusCode::UNAUTHORIZED);
        let _ = std::fs::remove_dir_all(&secured_asset_dir);
    }

    #[tokio::test]
    async fn test_auth_middleware_flow() {
        let state = setup_test_state(Some("secret-token-123".to_string())).await;
        let app = create_app(state);

        // 1. Missing auth header -> 401 Unauthorized
        let unauth_req = Request::builder()
            .uri("/v1/models")
            .body(Body::empty())
            .unwrap();
        let res1 = app.clone().oneshot(unauth_req).await.unwrap();
        assert_eq!(res1.status(), StatusCode::UNAUTHORIZED);

        // 2. Invalid auth token -> 401 Unauthorized
        let bad_token_req = Request::builder()
            .uri("/v1/models")
            .header("Authorization", "Bearer wrong-token")
            .body(Body::empty())
            .unwrap();
        let res2 = app.clone().oneshot(bad_token_req).await.unwrap();
        assert_eq!(res2.status(), StatusCode::UNAUTHORIZED);

        // 2b. Partial prefix match (timing attack simulation) -> 401 Unauthorized
        let near_token_req = Request::builder()
            .uri("/v1/models")
            .header("Authorization", "Bearer secret-token-124")
            .body(Body::empty())
            .unwrap();
        let res2b = app.clone().oneshot(near_token_req).await.unwrap();
        assert_eq!(res2b.status(), StatusCode::UNAUTHORIZED);

        // 2c. Substring match (shorter length) -> 401 Unauthorized
        let short_token_req = Request::builder()
            .uri("/v1/models")
            .header("Authorization", "Bearer secret-token")
            .body(Body::empty())
            .unwrap();
        let res2c = app.clone().oneshot(short_token_req).await.unwrap();
        assert_eq!(res2c.status(), StatusCode::UNAUTHORIZED);

        // 2d. Superstring match (longer length) -> 401 Unauthorized
        let long_token_req = Request::builder()
            .uri("/v1/models")
            .header("Authorization", "Bearer secret-token-123-extended")
            .body(Body::empty())
            .unwrap();
        let res2d = app.clone().oneshot(long_token_req).await.unwrap();
        assert_eq!(res2d.status(), StatusCode::UNAUTHORIZED);

        // 3. Valid token -> 200 OK
        let valid_token_req = Request::builder()
            .uri("/v1/models")
            .header("Authorization", "Bearer secret-token-123")
            .body(Body::empty())
            .unwrap();
        let res3 = app.clone().oneshot(valid_token_req).await.unwrap();
        assert_eq!(res3.status(), StatusCode::OK);

        // 4. Public route (/health) bypasses auth -> 200 OK
        let health_req = Request::builder()
            .uri("/health")
            .body(Body::empty())
            .unwrap();
        let res4 = app.clone().oneshot(health_req).await.unwrap();
        assert_eq!(res4.status(), StatusCode::OK);

        // 5. Public routes (/docs and /openapi.json) bypass auth -> 200 OK
        let docs_req = Request::builder().uri("/docs").body(Body::empty()).unwrap();
        let res5 = app.clone().oneshot(docs_req).await.unwrap();
        assert_eq!(res5.status(), StatusCode::OK);

        let openapi_req = Request::builder()
            .uri("/openapi.json")
            .body(Body::empty())
            .unwrap();
        let res6 = app.oneshot(openapi_req).await.unwrap();
        assert_eq!(res6.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_scalar_docs_html_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let req = Request::builder().uri("/docs").body(Body::empty()).unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get("content-type").unwrap(),
            "text/html; charset=utf-8"
        );
        assert_eq!(res.headers().get("x-frame-options").unwrap(), "SAMEORIGIN");
        let csp = res
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("https://cdn.jsdelivr.net"));

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let html = String::from_utf8(body.to_vec()).unwrap();
        assert!(html.contains("VoxForge API Reference"));
        assert!(html.contains("@scalar/api-reference"));
    }

    #[tokio::test]
    async fn test_openapi_spec_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let req = Request::builder()
            .uri("/openapi.json")
            .body(Body::empty())
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get("content-type").unwrap(),
            "application/json"
        );

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["openapi"], "3.1.0");
        assert_eq!(json["info"]["title"], "VoxForge Neural Audio Engine API");
        assert!(json["paths"]["/v1/audio/speech"].is_object());
        assert!(json["paths"]["/v1/pipeline/execute"].is_object());
        assert!(json["paths"]["/v1/qa/ab-test"].is_object());
        assert!(json["components"]["schemas"]["PipelineDefinition"].is_object());
    }

    #[tokio::test]
    async fn test_metrics_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);
        let req = Request::builder()
            .uri("/metrics")
            .body(Body::empty())
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("text/plain"));

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains("voxforge_active_requests"));
        assert!(text.contains("voxforge_synthesis_total"));
        assert!(text.contains("voxforge_cache_hits_total"));
    }

    #[tokio::test]
    async fn test_speech_input_limit_and_request_id() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // Input exceeding 50,000 chars should return 422
        let huge_text = "a".repeat(50_001);
        let payload = serde_json::json!({
            "model": "mock-tts",
            "voice": "mock-en-female",
            "input": huge_text
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("content-type", "application/json")
            .header("x-request-id", "test-trace-12345")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            res.headers().get("x-request-id").unwrap(),
            "test-trace-12345"
        );
    }

    #[tokio::test]
    async fn test_raw_pcm_synthesis_format() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let payload = serde_json::json!({
            "model": "mock-tts",
            "voice": "mock-en-female",
            "input": "Testing raw PCM format delivery",
            "response_format": "pcm"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/pcm");

        let body = res.into_body().collect().await.unwrap().to_bytes();
        assert!(!body.is_empty());
        // Raw PCM has no "RIFF" WAV header
        assert!(!body.starts_with(b"RIFF"));
    }

    #[tokio::test]
    async fn test_readiness_deep_health_probing() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let req = Request::builder()
            .uri("/health/ready")
            .body(Body::empty())
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], "ready");
        assert_eq!(json["engine_health"]["mock-tts"], "healthy");
        assert_eq!(json["healthy_engines"], 1);
    }

    #[tokio::test]
    async fn test_streaming_speech_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let payload = serde_json::json!({
            "model": "mock-tts",
            "voice": "mock-en-female",
            "input": "Testing real-time chunked transfer encoding stream"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech/stream")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/pcm");

        let body = res.into_body().collect().await.unwrap().to_bytes();
        assert!(!body.is_empty());
    }

    #[tokio::test]
    async fn test_voice_identity_crud() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // 1. List initial identities (contains defaults)
        let req = Request::builder()
            .uri("/v1/voice-identities")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(json["count"].as_u64().unwrap() >= 2);

        // 2. Create custom voice identity
        let custom_identity = serde_json::json!({
            "id": "narrator-en",
            "display_name": "Studio Narrator",
            "quality": "high",
            "style": "narration",
            "accent": "en-US",
            "gender": "male",
            "engine_mappings": [
                { "engine_id": "mock-tts", "voice_id": "mock-en-male", "priority": 1 }
            ]
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/voice-identities")
            .header("content-type", "application/json")
            .body(Body::from(custom_identity.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);

        // 3. Fetch single identity
        let req = Request::builder()
            .uri("/v1/voice-identities/narrator-en")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["display_name"], "Studio Narrator");

        // 4. Delete identity
        let req = Request::builder()
            .method("DELETE")
            .uri("/v1/voice-identities/narrator-en")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn test_speech_with_voice_identity_resolution() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // "default-female" is registered by default with mock-tts fallback
        let payload = serde_json::json!({
            "model": "auto",
            "voice": "default-female",
            "input": "Portable voice identity test through speech endpoint"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/wav");
        let body = res.into_body().collect().await.unwrap().to_bytes();
        assert!(!body.is_empty());
    }

    #[tokio::test]
    async fn test_worker_registration_and_lifecycle() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let worker_id = Uuid::new_v4();
        let payload = serde_json::json!({
            "worker_id": worker_id,
            "hardware": HardwareProbe::probe(),
            "models": ["qwen3-tts", "piper"],
            "capacity": 4,
            "address": "http://127.0.0.1:9099"
        });

        // 1. Register worker
        let req = Request::builder()
            .method("POST")
            .uri("/v1/workers/register")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);

        // 2. List workers
        let req = Request::builder()
            .uri("/v1/workers")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["count"], 1);

        // 3. Get single worker
        let req = Request::builder()
            .uri(format!("/v1/workers/{worker_id}"))
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        // 4. Heartbeat
        let req = Request::builder()
            .method("POST")
            .uri(format!("/v1/workers/{worker_id}/heartbeat"))
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        // 5. Deregister worker
        let req = Request::builder()
            .method("DELETE")
            .uri(format!("/v1/workers/{worker_id}"))
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn test_speech_explicit_worker_missing() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let payload = serde_json::json!({
            "model": "worker:non-existent-cluster-engine",
            "voice": "mock-en-female",
            "input": "Testing explicit worker node routing"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["title"], "No Worker Available");
    }

    #[tokio::test]
    async fn test_voice_cloning_and_profile_crud() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // 1. List initial profiles (has seeded base profiles)
        let req = Request::builder()
            .uri("/v1/voices/profiles")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(json["count"].as_u64().unwrap() >= 2);

        // 2. Clone a new voice using mock-tts engine
        let fake_pcm: Vec<i16> = (0..1600).map(|i| ((i % 50) * 200) as i16).collect();
        let bytes: Vec<u8> = fake_pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        let b64 = hex::encode(bytes);

        let clone_payload = serde_json::json!({
            "name": "David Reporter",
            "engine_id": "mock-tts",
            "reference_audio_base64": b64,
            "language": "en-US",
            "description": "Studio investigative reporter voice",
            "gender": "male"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/voices/clone")
            .header("content-type", "application/json")
            .body(Body::from(clone_payload.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let created: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let profile_id = created["id"].as_str().unwrap();
        assert_eq!(created["name"], "David Reporter");

        // 3. Retrieve created profile
        let req = Request::builder()
            .uri(format!("/v1/voices/profiles/{profile_id}"))
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        // 4. Synthesize speech using the cloned profile ID
        let synth_payload = serde_json::json!({
            "model": "auto",
            "voice": profile_id,
            "input": "Synthesizing audio conditioned on cloned voice profile"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("content-type", "application/json")
            .body(Body::from(synth_payload.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/wav");
        let audio_bytes = res.into_body().collect().await.unwrap().to_bytes();
        assert!(!audio_bytes.is_empty());

        // 5. The public voice list must surface each voice once, even though the
        // engines and the profile store can both know about a cloned profile.
        let req = Request::builder()
            .uri("/v1/voices")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let listed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let ids: Vec<&str> = listed["voices"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["id"].as_str().unwrap())
            .collect();
        let unique: std::collections::HashSet<&str> = ids.iter().copied().collect();
        assert_eq!(
            ids.len(),
            unique.len(),
            "voice list contained duplicate ids: {ids:?}"
        );
        assert!(
            unique.contains(profile_id),
            "cloned profile '{profile_id}' missing from /v1/voices"
        );

        // 6. Delete profile
        let req = Request::builder()
            .method("DELETE")
            .uri(format!("/v1/voices/profiles/{profile_id}"))
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn test_asr_transcription_endpoints() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // 1. List registered ASR engines
        let req = Request::builder()
            .uri("/v1/asr/engines")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(json["count"].as_u64().unwrap() >= 2);

        // 2. Synthesize test PCM audio
        let fake_pcm: Vec<i16> = (0..16000).map(|i| ((i % 50) * 150) as i16).collect();
        let bytes: Vec<u8> = fake_pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        let hex_audio = hex::encode(bytes);

        // 3. Simple JSON transcription with an explicit mock engine
        let payload = serde_json::json!({
            "audio_base64": hex_audio,
            "model": "mock-asr",
            "prompt": "Testing speech recognition pipeline",
            "response_format": "json"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/transcriptions")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let res_json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(!res_json["text"].as_str().unwrap().is_empty());

        // 4. Verbose JSON with word and segment timestamps
        let payload = serde_json::json!({
            "audio_base64": hex_audio,
            "model": "mock-asr",
            "response_format": "verbose_json",
            "timestamp_granularities": ["word", "segment"]
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/transcriptions")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let verbose: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(verbose["task"], "transcribe");
        assert!(verbose["duration_seconds"].as_f64().unwrap() > 0.0);
        assert!(!verbose["segments"].as_array().unwrap().is_empty());
        assert!(!verbose["words"].as_array().unwrap().is_empty());

        // 5. SubRip (.srt) subtitle formatting
        let payload = serde_json::json!({
            "audio_base64": hex_audio,
            "model": "mock-asr",
            "response_format": "srt"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/transcriptions")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let srt_text = String::from_utf8(body.to_vec()).unwrap();
        assert!(srt_text.contains("-->"));

        // 6. Non-existent engine returns 404
        let payload = serde_json::json!({
            "audio_base64": hex_audio,
            "model": "non-existent-asr"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/transcriptions")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn test_asr_default_engine_without_backend_fails_loudly() {
        // `whisper-base` ships with no local weights and no upstream URL in a
        // stock environment. It used to return invented sentences as a 200; it
        // must now report a clear error instead of fabricating a transcript.
        if std::env::var("VOXFORGE_WHISPER_URL").is_ok()
            || std::env::var("VOXFORGE_ASR_URL").is_ok()
        {
            return;
        }

        let state = setup_test_state(None).await;
        let app = create_app(state);

        let fake_pcm: Vec<i16> = (0..16000).map(|i| ((i % 50) * 150) as i16).collect();
        let bytes: Vec<u8> = fake_pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        let payload = serde_json::json!({
            "audio_base64": hex::encode(bytes),
            "model": "whisper-base",
            "response_format": "json"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/transcriptions")
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            json["type"].as_str().unwrap_or("<none>"),
            "https://www.voxforge.run.place/errors/transcription-failed"
        );
    }

    #[tokio::test]
    async fn test_catalog_management_endpoints() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // 1. List all catalog models
        let req = Request::builder()
            .uri("/v1/catalog/models")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(json["count"].as_u64().unwrap() >= 6);

        // 2. Filter by type=tts
        let req = Request::builder()
            .uri("/v1/catalog/models?type=tts")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        for m in json["models"].as_array().unwrap() {
            assert_eq!(m["model_type"], "tts");
        }

        // 3. Install kokoro-v0_19
        let req = Request::builder()
            .method("POST")
            .uri("/v1/catalog/models/kokoro-v0_19/install")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], "installed");
        assert!(json["local_path"].as_str().is_some());

        // 4. Retrieve single model
        let req = Request::builder()
            .uri("/v1/catalog/models/kokoro-v0_19")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], "installed");

        // 5. Uninstall model
        let req = Request::builder()
            .method("DELETE")
            .uri("/v1/catalog/models/kokoro-v0_19")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], "available");

        // 6. Non-existent model returns 404
        let req = Request::builder()
            .uri("/v1/catalog/models/non-existent-model")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn test_catalog_max_setup_plan_and_install() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let req = Request::builder()
            .uri("/v1/catalog/max-setup")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let plan: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let items = plan["items"].as_array().unwrap();
        assert!(
            !items.is_empty(),
            "max setup must select at least one model"
        );
        assert!(items.len() <= plan["max_models"].as_u64().unwrap() as usize);
        assert!(plan["tier_label"].as_str().unwrap().starts_with("Tier "));
        assert_eq!(
            plan["missing_count"].as_u64().unwrap(),
            items
                .iter()
                .filter(|item| item["status"] != "installed")
                .count() as u64
        );
        for item in items {
            assert!(item["role"].is_string());
            assert!(item["reason"].is_string());
        }
        let initially_installed: Vec<String> = items
            .iter()
            .filter(|item| item["status"] == "installed")
            .map(|item| item["id"].as_str().unwrap().to_string())
            .collect();
        let expected_missing = plan["missing_count"].as_u64().unwrap() as usize;

        let req = Request::builder()
            .method("POST")
            .uri("/v1/catalog/max-setup/install")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let result: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(result["status"], "completed");
        assert_eq!(
            result["queued_model_ids"].as_array().unwrap().len(),
            expected_missing
        );
        assert_eq!(
            result["skipped_installed_ids"].as_array().unwrap().len(),
            initially_installed.len()
        );
        assert!(result["failed_model_ids"].as_array().unwrap().is_empty());
        assert!(result["skipped_restricted_ids"].is_array());

        let req = Request::builder()
            .uri("/v1/catalog/max-setup")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let after: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(after["missing_count"].as_u64().unwrap(), 0);
        assert_eq!(
            after["installed_count"],
            after["items"].as_array().unwrap().len()
        );
    }

    #[tokio::test]
    async fn test_restricted_model_install_requires_license_acknowledgment() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // Blocking and background installs must both reject without ack.
        for uri in [
            "/v1/catalog/models/supertonic-3/install",
            "/v1/catalog/models/supertonic-3/install?background=true",
            "/v1/catalog/models/supertonic-3/install?acknowledge_license=false",
        ] {
            let req = Request::builder()
                .method("POST")
                .uri(uri)
                .body(Body::empty())
                .unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::CONFLICT, "{uri}");
            let body = res.into_body().collect().await.unwrap().to_bytes();
            let problem: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                problem["type"],
                "https://www.voxforge.run.place/errors/license-acknowledgment-required"
            );
            assert!(problem["detail"]
                .as_str()
                .unwrap()
                .contains("acknowledge_license=true"));
        }

        let req = Request::builder()
            .uri("/v1/catalog/models/supertonic-3")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let item: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(item["status"], "available");
        assert_eq!(item["license_risk"], "restricted");

        // The camelCase alias with true unlocks the restricted install.
        let req = Request::builder()
            .method("POST")
            .uri("/v1/catalog/models/supertonic-3/install?acknowledgeLicense=true")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let installed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(installed["status"], "installed");
    }

    #[tokio::test]
    async fn test_max_setup_excludes_restricted_unless_acknowledged() {
        use voxforge_hardware::{GpuAccelerator, HardwareProfile, HardwareTier, SimdSupport};

        let tier3_gpu = HardwareProfile {
            os: "linux".to_string(),
            arch: "x86_64".to_string(),
            cpu_brand: "Test CPU".to_string(),
            cpu_physical_cores: 6,
            cpu_logical_threads: 12,
            total_memory_mb: 16384,
            available_memory_mb: 16384,
            simd: SimdSupport {
                avx: true,
                avx2: true,
                avx512: false,
                neon: false,
            },
            gpus: vec![GpuAccelerator {
                name: "Test GPU".to_string(),
                vram_mb: 4096,
                has_cuda: true,
                has_mps: false,
                has_directml: false,
            }],
            assigned_tier: HardwareTier::Tier3Pro,
            recommended_engines: Vec::new(),
        };
        let state = setup_test_state_with_hardware(None, tier3_gpu.clone()).await;
        let app = create_app(state);

        let req = Request::builder()
            .uri("/v1/catalog/max-setup")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let plan: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let skipped: Vec<String> = plan["skipped_restricted_ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert_eq!(skipped, vec!["omnivoice-base".to_string()]);
        for item in plan["items"].as_array().unwrap() {
            let risk = item["license_risk"].as_str().unwrap();
            assert_eq!(risk, "permissive", "default plan must stay permissive");
            assert!(!skipped.contains(&item["id"].as_str().unwrap().to_string()));
        }

        let req = Request::builder()
            .uri("/v1/catalog/max-setup?acknowledge_license=true")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let acked: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(acked["skipped_restricted_ids"]
            .as_array()
            .unwrap()
            .is_empty());
        assert_eq!(acked["items"][0]["id"], "omnivoice-base");
        assert!(acked["items"].as_array().unwrap().iter().any(|item| {
            item["license_risk"] == "restricted" || item["license_risk"] == "unknown"
        }));

        // CPU-only Tier 3 hosts (like CI runners): permissive kokoro-v0_19 wins
        // over restricted CPU-eligible models, so acknowledging licenses must
        // neither degrade slot 1 nor advertise unselectable skipped IDs.
        let tier3_cpu = HardwareProfile {
            gpus: Vec::new(),
            ..tier3_gpu
        };
        let cpu_app = create_app(setup_test_state_with_hardware(None, tier3_cpu).await);
        let cpu_default_res = cpu_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/catalog/max-setup")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cpu_default_res.status(), StatusCode::OK);
        let cpu_default: serde_json::Value = serde_json::from_slice(
            &cpu_default_res
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes(),
        )
        .unwrap();
        assert!(cpu_default["skipped_restricted_ids"]
            .as_array()
            .unwrap()
            .is_empty());
        assert_eq!(cpu_default["items"][0]["id"], "kokoro-v0_19");
        let cpu_acked_res = cpu_app
            .oneshot(
                Request::builder()
                    .uri("/v1/catalog/max-setup?acknowledge_license=true")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cpu_acked_res.status(), StatusCode::OK);
        let cpu_acked: serde_json::Value = serde_json::from_slice(
            &cpu_acked_res
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes(),
        )
        .unwrap();
        assert_eq!(cpu_acked["items"][0]["id"], "kokoro-v0_19");
        assert_eq!(cpu_acked["items"].as_array().unwrap().len(), 4);
    }

    #[tokio::test]
    async fn test_embedded_ui_serving_and_spa_fallback() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // 1. Root path serves HTML
        let req = Request::builder().uri("/").body(Body::empty()).unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let ct = res.headers().get("content-type").unwrap().to_str().unwrap();
        assert!(ct.contains("text/html"));
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let html_str = String::from_utf8_lossy(&body);
        assert!(
            html_str.contains("root") || html_str.contains("VoxForge") || html_str.contains("html")
        );

        // 2. SPA client route (/canvas) serves index.html via fallback
        let req = Request::builder()
            .uri("/canvas")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let ct = res.headers().get("content-type").unwrap().to_str().unwrap();
        assert!(ct.contains("text/html"));

        // 3. API route precedence (/v1/voices returns JSON, not SPA)
        let req = Request::builder()
            .uri("/v1/voices")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let ct = res.headers().get("content-type").unwrap().to_str().unwrap();
        assert!(ct.contains("application/json"));
    }

    #[tokio::test]
    async fn test_unknown_api_path_returns_json_404_not_spa() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // A mistyped API endpoint must be a JSON 404, never the SPA HTML shell
        // served with HTTP 200 (which makes a removed endpoint look alive).
        for uri in ["/v1/nope", "/v1/audio/does-not-exist", "/mcp/nope"] {
            let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "uri {uri}");
            let ct = res.headers().get("content-type").unwrap().to_str().unwrap();
            assert!(ct.contains("application/json"), "uri {uri} ct {ct}");
            let body = res.into_body().collect().await.unwrap().to_bytes();
            let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(parsed["status"], 404, "uri {uri}");
        }

        // Non-API paths still fall back to the SPA shell.
        let req = Request::builder()
            .uri("/canvas")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let ct = res.headers().get("content-type").unwrap().to_str().unwrap();
        assert!(ct.contains("text/html"));
    }

    #[tokio::test]
    async fn test_favicon_ico_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let req = Request::builder()
            .uri("/favicon.ico")
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let ct = res.headers().get("content-type").unwrap().to_str().unwrap();
        assert_eq!(ct, "image/x-icon");
    }

    #[tokio::test]
    async fn test_mcp_http_endpoints() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // 1. GET /mcp is not a route: there is no server-initiated SSE stream,
        //    so it answers 405 per the MCP streamable-HTTP spec.
        let req = Request::builder()
            .method("GET")
            .uri("/mcp")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::METHOD_NOT_ALLOWED);

        // 2. POST /mcp with JSON-RPC tools/list returns JSON response
        let mcp_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list",
            "params": {}
        });
        let req = Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("content-type", "application/json")
            .header("x-voxforge-client-id", "test-agent")
            .body(Body::from(mcp_req.to_string()))
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let ct = res.headers().get("content-type").unwrap().to_str().unwrap();
        assert_eq!(ct, "application/json");
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json_resp: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json_resp["jsonrpc"], "2.0");
        assert_eq!(json_resp["id"], 1);
        assert!(json_resp["result"]["tools"].is_array());
    }

    #[tokio::test]
    async fn test_refine_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let refine_body = serde_json::json!({
            "text": "Um, like, basically testing neural refinement.",
            "strip_fillers": true,
            "fix_punctuation": true,
            "strip_hallucinations": true
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/refine")
            .header("content-type", "application/json")
            .body(Body::from(refine_body.to_string()))
            .unwrap();

        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json_resp: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(json_resp["fillers_removed"].as_u64().unwrap() >= 2);
        assert!(!json_resp["refined_text"]
            .as_str()
            .unwrap()
            .contains("basically"));
    }

    #[tokio::test]
    async fn test_mcp_auth_hardening() {
        let state = setup_test_state(Some("secret-mcp-key".to_string())).await;
        let app = create_app(state);

        let mcp_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list",
            "params": {}
        });

        // 1. Unauthenticated request to /mcp must be rejected with 401
        let unauth_req = Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("content-type", "application/json")
            .body(Body::from(mcp_req.to_string()))
            .unwrap();
        let res = app.clone().oneshot(unauth_req).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

        // 2. Request with Bearer authorization must succeed
        let auth_req = Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("content-type", "application/json")
            .header("authorization", "Bearer secret-mcp-key")
            .body(Body::from(mcp_req.to_string()))
            .unwrap();
        let res = app.clone().oneshot(auth_req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        // 3. The query-string token exception is gone and GET /mcp is no longer
        //    a route: a GET carrying only ?api_key= is unauthenticated, and an
        //    authenticated GET /mcp is 405 (no server-initiated SSE stream).
        let sse_unauth = Request::builder()
            .method("GET")
            .uri("/mcp?api_key=secret-mcp-key")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(sse_unauth).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

        let sse_auth = Request::builder()
            .method("GET")
            .uri("/mcp")
            .header("authorization", "Bearer secret-mcp-key")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(sse_auth).await.unwrap();
        assert_eq!(res.status(), StatusCode::METHOD_NOT_ALLOWED);

        // 4. A query-string token is rejected for POST as well; the header is
        //    the only accepted source.
        let post_query_token = Request::builder()
            .method("POST")
            .uri("/mcp?api_key=secret-mcp-key")
            .header("content-type", "application/json")
            .body(Body::from(mcp_req.to_string()))
            .unwrap();
        let res = app.oneshot(post_query_token).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn test_csrf_blocks_cross_origin_mutations() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // Cross-site simple POST must be rejected before reaching the handler.
        let evil_req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("host", "127.0.0.1:8080")
            .header("origin", "https://malicious-attacker-site.com")
            .body(Body::empty())
            .unwrap();
        let evil_res = app.clone().oneshot(evil_req).await.unwrap();
        assert_eq!(evil_res.status(), StatusCode::FORBIDDEN);

        // Sec-Fetch-Site: cross-site is rejected even without an Origin header.
        let fetch_site_req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("host", "127.0.0.1:8080")
            .header("sec-fetch-site", "cross-site")
            .body(Body::empty())
            .unwrap();
        let fetch_site_res = app.clone().oneshot(fetch_site_req).await.unwrap();
        assert_eq!(fetch_site_res.status(), StatusCode::FORBIDDEN);

        // Same-origin browser mutation reaches the handler (fails validation, not CSRF).
        let same_origin_req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("host", "127.0.0.1:8080")
            .header("origin", "http://127.0.0.1:8080")
            .header("content-type", "application/json")
            .body(Body::empty())
            .unwrap();
        let same_origin_res = app.clone().oneshot(same_origin_req).await.unwrap();
        assert_ne!(same_origin_res.status(), StatusCode::FORBIDDEN);

        // Non-browser clients without Origin remain supported.
        let cli_req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("host", "127.0.0.1:8080")
            .header("content-type", "application/json")
            .body(Body::empty())
            .unwrap();
        let cli_res = app.oneshot(cli_req).await.unwrap();
        assert_ne!(cli_res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn test_csrf_allows_trusted_tauri_origin_with_cross_site_fetch_metadata() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // Tauri v2 desktop origins emit `Sec-Fetch-Site: cross-site` when calling 127.0.0.1:8080.
        for origin in [
            "http://tauri.localhost",
            "https://tauri.localhost",
            "tauri://localhost",
            "http://localhost:3000",
        ] {
            let req = Request::builder()
                .method("POST")
                .uri("/v1/system/update/apply")
                .header("host", "127.0.0.1:8080")
                .header("origin", origin)
                .header("sec-fetch-site", "cross-site")
                .header("content-type", "application/json")
                .body(Body::from("{invalid"))
                .unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_ne!(
                res.status(),
                StatusCode::FORBIDDEN,
                "Trusted origin {origin} must not be CSRF-blocked"
            );
        }

        // Spoofed prefix/subdomain origins must still be rejected with 403.
        for spoof in [
            "http://tauri.localhost.evil.com",
            "https://localhost.evil.com",
            "tauri://evil.com",
            "null",
        ] {
            let req = Request::builder()
                .method("POST")
                .uri("/v1/system/update/apply")
                .header("host", "127.0.0.1:8080")
                .header("origin", spoof)
                .header("sec-fetch-site", "cross-site")
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(
                res.status(),
                StatusCode::FORBIDDEN,
                "Untrusted spoofed origin {spoof} must be CSRF-blocked"
            );
        }
    }

    #[tokio::test]
    async fn test_cors_hardening_blocks_evil_origin() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // Evil website origin must not get Access-Control-Allow-Origin header
        let evil_req = Request::builder()
            .method("OPTIONS")
            .uri("/v1/models")
            .header("origin", "https://malicious-attacker-site.com")
            .header("access-control-request-method", "GET")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(evil_req).await.unwrap();
        assert!(res.headers().get("access-control-allow-origin").is_none());

        // A host that merely starts with "localhost" (prefix spoof) must not be
        // treated as the local workstation.
        let spoof_req = Request::builder()
            .method("OPTIONS")
            .uri("/v1/models")
            .header("origin", "http://localhost.evil.com")
            .header("access-control-request-method", "GET")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(spoof_req).await.unwrap();
        assert!(res.headers().get("access-control-allow-origin").is_none());

        // Loopback IP with a spoofing suffix must also be rejected.
        let spoof_ip_req = Request::builder()
            .method("OPTIONS")
            .uri("/v1/models")
            .header("origin", "http://127.0.0.1.evil.com")
            .header("access-control-request-method", "GET")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(spoof_ip_req).await.unwrap();
        assert!(res.headers().get("access-control-allow-origin").is_none());

        // Localhost origin must be permitted
        let local_req = Request::builder()
            .method("OPTIONS")
            .uri("/v1/models")
            .header("origin", "http://localhost:3000")
            .header("access-control-request-method", "GET")
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(local_req).await.unwrap();
        assert_eq!(
            res.headers().get("access-control-allow-origin").unwrap(),
            "http://localhost:3000"
        );
    }

    /// Integration test: path-only clone requests must read the validated file into
    /// the canonical base64 payload so auto-transcription, dedupe, and neural
    /// sidecar conditioning all see the reference audio.
    #[tokio::test]
    async fn test_clone_path_only_reads_reference_bytes_and_dedupes() {
        let state = setup_test_state(None).await;
        let temp_dir =
            std::env::temp_dir().join(format!("voxforge_api_path_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let wav_path = temp_dir.join("reference.wav");
        let pcm: Vec<i16> = (0..4800).map(|i| ((i % 90) * 120) as i16).collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
        std::fs::write(&wav_path, &wav).unwrap();

        let app = create_app(state.clone());
        let clone_body = serde_json::json!({
            "name": "Path Only Clone",
            "engine_id": "mock-tts",
            "reference_audio_path": wav_path.to_str().unwrap(),
            "reference_transcript": "Path only reference transcript.",
            "language": "en-US"
        });
        let make_req = |body: &serde_json::Value| {
            Request::builder()
                .method("POST")
                .uri("/v1/voices/clone")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap()
        };

        let res = app.clone().oneshot(make_req(&clone_body)).await.unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let profile_id = json["id"].as_str().unwrap().to_string();

        let stored = state
            .voice_profiles
            .get(&profile_id)
            .await
            .expect("Cloned profile must be persisted");
        let expected_b64 = routes::cloning::base64_encode(&wav);
        assert_eq!(
            stored.reference_audio_base64.as_deref(),
            Some(expected_b64.as_str()),
            "Path-only clone must canonicalize file bytes into reference_audio_base64"
        );

        // Retried identical path-only clone should dedupe to the same profile.
        let res = app.clone().oneshot(make_req(&clone_body)).await.unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["id"].as_str().unwrap(), profile_id);
        let matching = state
            .voice_profiles
            .list()
            .await
            .into_iter()
            .filter(|p| p.name == "Path Only Clone")
            .count();
        assert_eq!(matching, 1, "Retried path-only clone must not duplicate");

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    /// Integration test: full clone → verify → refine → delete lifecycle via HTTP.
    #[tokio::test]
    async fn test_clone_verify_refine_delete_lifecycle() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // Synthesize a consistent test PCM tone (140Hz, 0.4s at 24kHz).
        let pcm: Vec<i16> = (0..9600)
            .map(|i| {
                let t = i as f32 / 24000.0;
                ((2.0 * std::f32::consts::PI * 140.0 * t).sin() * 12000.0) as i16
            })
            .collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
        let audio_b64 = hex::encode(&wav);

        // Step 1 — Clone voice.
        let clone_body = serde_json::json!({
            "name": "Lifecycle Test Voice",
            "engine_id": "mock-tts",
            "reference_audio_base64": audio_b64,
            "language": "en-US",
            "gender": "neutral"
        });
        let req = Request::builder()
            .method("POST")
            .uri("/v1/voices/clone")
            .header("content-type", "application/json")
            .body(Body::from(clone_body.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let clone_resp: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let profile_id = clone_resp["id"].as_str().unwrap().to_string();
        assert_eq!(clone_resp["name"], "Lifecycle Test Voice");
        assert_eq!(clone_resp["version"], 1);

        // Step 2 — Retrieve profile.
        let req = Request::builder()
            .uri(format!("/v1/voices/profiles/{profile_id}"))
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let profile_json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(profile_json["id"], profile_id.as_str());

        // Step 3 — Verify voice (identical audio → high confidence match).
        let verify_body = serde_json::json!({
            "reference_audio_base64": audio_b64,
            "test_audio_base64": audio_b64
        });
        let req = Request::builder()
            .method("POST")
            .uri("/v1/voices/verify")
            .header("content-type", "application/json")
            .body(Body::from(verify_body.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let verify_json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(verify_json["is_match"].as_bool().unwrap());
        assert!(verify_json["similarity_score"].as_f64().unwrap() > 0.9);

        // Step 4 — Refine voice profile with an additional sample.
        let refine_pcm: Vec<i16> = (0..9600)
            .map(|i| {
                let t = i as f32 / 24000.0;
                ((2.0 * std::f32::consts::PI * 145.0 * t).sin() * 11000.0) as i16
            })
            .collect();
        let refine_wav =
            voxforge_audio::WavEncoder::encode_pcm16_to_wav(&refine_pcm, 24000, 1).unwrap();
        let refine_b64 = hex::encode(&refine_wav);

        let refine_body = serde_json::json!({
            "audio_base64": refine_b64,
            "transcript": "An additional reference sample for neural embedding refinement."
        });
        let req = Request::builder()
            .method("POST")
            .uri(format!("/v1/voices/profiles/{profile_id}/refine"))
            .header("content-type", "application/json")
            .body(Body::from(refine_body.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let refined_json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        // Version must increment after refinement.
        assert!(refined_json["version"].as_u64().unwrap() >= 2);
        assert!(refined_json["refined_at"].is_string());

        // Step 5 — Delete profile.
        let req = Request::builder()
            .method("DELETE")
            .uri(format!("/v1/voices/profiles/{profile_id}"))
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);

        // Step 6 — Confirm profile is gone (404).
        let req = Request::builder()
            .uri(format!("/v1/voices/profiles/{profile_id}"))
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    /// Integration test: unsupported output formats are rejected, not silently
    /// answered with WAV bytes.
    #[tokio::test]
    async fn test_unsupported_output_format_returns_406() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // /v1/audio/speech — mp3 has no local encoder.
        let speech = json_post(
            "/v1/audio/speech",
            serde_json::json!({
                "model": "mock-tts",
                "voice": "mock-en-female",
                "input": "hello",
                "response_format": "mp3"
            }),
        );
        let res = app.clone().oneshot(speech).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_ACCEPTABLE);

        // /v1/audio/speech-to-speech — always WAV; format check happens before decode.
        let sts = json_post(
            "/v1/audio/speech-to-speech",
            serde_json::json!({
                "audio_base64": "AAAA",
                "target_voice": "mock-en-female",
                "response_format": "opus"
            }),
        );
        let res = app.clone().oneshot(sts).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_ACCEPTABLE);

        // /v1/audio/dub — only wav/pcm.
        let dub = json_post(
            "/v1/audio/dub",
            serde_json::json!({
                "script": [ { "speaker": "mock-en-female", "text": "hi" } ],
                "response_format": "flac"
            }),
        );
        let res = app.oneshot(dub).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_ACCEPTABLE);
    }

    /// Integration test: POST /v1/audio/dub — multi-speaker script dubbing endpoint.
    #[tokio::test]
    async fn test_dub_script_endpoint() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let dub_body = serde_json::json!({
            "script": [
                { "speaker": "mock-en-female", "text": "Welcome to the studio.", "speed": 1.0 },
                { "speaker": "mock-en-male", "text": "Glad to be here.", "speed": 1.1 }
            ],
            "gap_ms": 200,
            "response_format": "wav"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/dub")
            .header("content-type", "application/json")
            .body(Body::from(dub_body.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(json["total_duration_seconds"].as_f64().unwrap() > 0.0);
        assert_eq!(json["lines"].as_array().unwrap().len(), 2);
        assert_eq!(json["sample_rate"], 24000);
        let b64 = json["audio_base64"].as_str().unwrap();
        assert!(!b64.is_empty());

        // Empty script must return 400.
        let bad_body = serde_json::json!({ "script": [] });
        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/dub")
            .header("content-type", "application/json")
            .body(Body::from(bad_body.to_string()))
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }

    /// Integration test: POST /v1/audio/dub/stream — NDJSON per-line progress
    /// followed by the complete DubResponse, with eager validation errors.
    #[tokio::test]
    async fn test_dub_script_stream_emits_progress_and_complete() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        let dub_body = serde_json::json!({
            "script": [
                { "speaker": "mock-en-female", "text": "First streamed line.", "speed": 1.0 },
                { "speaker": "mock-en-male", "text": "Second streamed line.", "speed": 1.0 }
            ],
            "gap_ms": 100,
            "mastering": true,
            "response_format": "wav"
        });

        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/dub/stream")
            .header("content-type", "application/json")
            .body(Body::from(dub_body.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let content_type = res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            content_type.starts_with("application/x-ndjson"),
            "unexpected stream content-type: {content_type}"
        );

        let body = res.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(body.to_vec()).expect("stream must be UTF-8");
        let events: Vec<serde_json::Value> = text
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).expect("each NDJSON line must be JSON"))
            .collect();

        let progress: Vec<&serde_json::Value> = events
            .iter()
            .filter(|event| event["type"] == "progress")
            .collect();
        let starts: Vec<&&serde_json::Value> = progress
            .iter()
            .filter(|event| event["stage"] == "line_start")
            .collect();
        let dones: Vec<&&serde_json::Value> = progress
            .iter()
            .filter(|event| event["stage"] == "line_done")
            .collect();
        assert_eq!(starts.len(), 2);
        assert_eq!(dones.len(), 2);
        assert_eq!(starts[0]["line_index"], 0);
        assert_eq!(starts[0]["completed_lines"], 0);
        assert_eq!(dones[0]["completed_lines"], 1);
        assert_eq!(dones[1]["completed_lines"], 2);
        assert!(progress.iter().any(|event| event["stage"] == "mixing"));
        assert!(progress.iter().any(|event| event["stage"] == "mastering"));
        assert!(progress.iter().any(|event| event["stage"] == "encoding"));

        let complete = events
            .iter()
            .find(|event| event["type"] == "complete")
            .expect("stream must finish with a complete event");
        assert_eq!(complete["response"]["lines"].as_array().unwrap().len(), 2);
        assert!(!complete["response"]["audio_base64"]
            .as_str()
            .unwrap()
            .is_empty());

        // Invalid scripts must fail before the stream starts (real 400 JSON).
        let bad_req = Request::builder()
            .method("POST")
            .uri("/v1/audio/dub/stream")
            .header("content-type", "application/json")
            .body(Body::from(serde_json::json!({ "script": [] }).to_string()))
            .unwrap();
        let bad_res = app.oneshot(bad_req).await.unwrap();
        assert_eq!(bad_res.status(), StatusCode::BAD_REQUEST);
        let bad_body = bad_res.into_body().collect().await.unwrap().to_bytes();
        let bad_json: serde_json::Value = serde_json::from_slice(&bad_body).unwrap();
        assert_eq!(
            bad_json["type"],
            "https://www.voxforge.run.place/errors/empty-script"
        );
    }

    /// Integration test: POST /v1/voices/assess payload size guard.
    #[tokio::test]
    async fn test_assess_reference_audio_size_guard() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // 35MB + 1 byte of base64 data should be rejected.
        let huge = "A".repeat(35 * 1024 * 1024 + 1);
        let body = serde_json::json!({ "audio_base64": huge });
        let req = Request::builder()
            .method("POST")
            .uri("/v1/voices/assess")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        // This will be rejected by Axum's DefaultBodyLimit (32MB) before reaching the handler,
        // so we accept either 413 (payload too large) or 400 (bad request from validation).
        let res = app.oneshot(req).await.unwrap();
        assert!(
            res.status() == StatusCode::PAYLOAD_TOO_LARGE
                || res.status() == StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn test_speech_with_explicit_language_and_voice_iso_filter() {
        let state = setup_test_state(None).await;
        state
            .voice_profiles
            .insert(voxforge_core::models::VoiceProfile {
                id: "cloned-iso-test".to_string(),
                name: "Malayalam Clone".to_string(),
                engine_id: "qwen3-tts".to_string(),
                description: None,
                language: "ml-IN".to_string(),
                gender: Some(voxforge_core::models::Gender::Female),
                reference_audio_path: None,
                reference_audio_base64: None,
                reference_transcript: None,
                embedding: None,
                clone_capabilities: None,
                similarity_score: None,
                sample_count: 1,
                version: 1,
                metadata: std::collections::HashMap::new(),
                created_at: chrono::Utc::now(),
                refined_at: None,
            })
            .await;

        let app = create_app(state);

        // ISO 639-3 `mal` must resolve to `ml` cloned profile
        let req = Request::builder()
            .uri("/v1/voices?language=mal")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(
            json["voices"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["id"] == "cloned-iso-test"),
            "ISO 639-3 'mal' query should match ml-IN voice: {json}"
        );

        // Explicit `language` field in OpenAiSpeechRequest must be accepted
        let speech_body = serde_json::json!({
            "model": "mock-tts",
            "voice": "mock-en-female",
            "input": "Testing 50% cross-lingual synthesis.",
            "language": "ml-IN",
            "response_format": "wav"
        });
        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("content-type", "application/json")
            .body(Body::from(speech_body.to_string()))
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_fetch_url_ssrf_block_and_cloned_sts() {
        let state = setup_test_state(None).await;
        let wav =
            voxforge_audio::WavEncoder::encode_pcm16_to_wav(&[300i16; 4800], 24000, 1).unwrap();
        let wav_b64 = routes::cloning::base64_encode(&wav);

        state
            .voice_profiles
            .insert(voxforge_core::models::VoiceProfile {
                id: "cloned-sts-target".to_string(),
                name: "STS Target Clone".to_string(),
                engine_id: "qwen3-tts".to_string(),
                description: None,
                language: "ml-IN".to_string(),
                gender: Some(voxforge_core::models::Gender::Female),
                reference_audio_path: None,
                reference_audio_base64: Some(wav_b64.clone()),
                reference_transcript: Some("Reference speech".to_string()),
                embedding: None,
                clone_capabilities: None,
                similarity_score: None,
                sample_count: 1,
                version: 1,
                metadata: std::collections::HashMap::new(),
                created_at: chrono::Utc::now(),
                refined_at: None,
            })
            .await;

        let app = create_app(state);

        // 1. POST /v1/voices/fetch-url must block loopback/private targets (403)
        let fetch_req = Request::builder()
            .method("POST")
            .uri("/v1/voices/fetch-url")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({ "url": "http://127.0.0.1:8080/health" }).to_string(),
            ))
            .unwrap();
        let fetch_res = app.clone().oneshot(fetch_req).await.unwrap();
        assert_eq!(fetch_res.status(), StatusCode::FORBIDDEN);

        // 2. POST /v1/audio/speech-to-speech must route cloned target profile directly
        let sts_req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech-to-speech")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({
                    "audio_base64": wav_b64,
                    "target_voice": "cloned-sts-target",
                    "asr_model": "mock-asr",
                    "language": "ml-IN",
                    "precision": 24,
                    "response_format": "wav"
                })
                .to_string(),
            ))
            .unwrap();
        let sts_res = app.clone().oneshot(sts_req).await.unwrap();
        assert_eq!(sts_res.status(), StatusCode::OK);
        assert_eq!(
            sts_res
                .headers()
                .get("x-voxforge-target-voice")
                .and_then(|v| v.to_str().ok()),
            Some("cloned-sts-target")
        );
        assert_eq!(
            sts_res
                .headers()
                .get("x-voxforge-backend")
                .and_then(|v| v.to_str().ok()),
            Some("mock-tts")
        );

        // 3. An unknown explicit ASR engine is a 404, not a silent default.
        let bad_asr = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech-to-speech")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({
                    "audio_base64": wav_b64,
                    "target_voice": "cloned-sts-target",
                    "asr_model": "nope-asr",
                    "response_format": "wav"
                })
                .to_string(),
            ))
            .unwrap();
        let bad_asr_res = app.oneshot(bad_asr).await.unwrap();
        assert_eq!(bad_asr_res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn test_system_update_routes_and_auth_enforcement() {
        let protected_state = setup_test_state(Some("secret-admin-key".to_string())).await;
        let protected_app = create_app(protected_state);

        // Unauthorized request to /v1/system/update/apply must be rejected (401)
        let unauth_req = Request::builder()
            .method("POST")
            .uri("/v1/system/update/apply")
            .body(Body::empty())
            .unwrap();
        let unauth_res = protected_app.oneshot(unauth_req).await.unwrap();
        assert_eq!(unauth_res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn test_rate_limiting_middleware_enforces_limit_and_exempts_health() {
        let state = setup_test_state(None)
            .await
            .with_rate_limiter(middleware::RateLimiter::new(2));
        let app = create_app(state);

        for _ in 0..2 {
            let req = Request::builder()
                .uri("/v1/models")
                .header("x-forwarded-for", "203.0.113.10")
                .body(Body::empty())
                .unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(res.headers().get("x-ratelimit-limit").unwrap(), "2");
        }

        // 3rd request in same window must return 429 Too Many Requests
        let limited_req = Request::builder()
            .uri("/v1/models")
            .header("x-forwarded-for", "203.0.113.10")
            .body(Body::empty())
            .unwrap();
        let limited_res = app.clone().oneshot(limited_req).await.unwrap();
        assert_eq!(limited_res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(limited_res.headers().get("retry-after").is_some());

        // Different IP gets its own fresh bucket
        let other_req = Request::builder()
            .uri("/v1/models")
            .header("x-forwarded-for", "203.0.113.11")
            .body(Body::empty())
            .unwrap();
        let other_res = app.clone().oneshot(other_req).await.unwrap();
        assert_eq!(other_res.status(), StatusCode::OK);

        // Health endpoint remains exempt even after IP exhausted /v1 bucket
        let health_req = Request::builder()
            .uri("/health")
            .header("x-forwarded-for", "203.0.113.10")
            .body(Body::empty())
            .unwrap();
        let health_res = app.oneshot(health_req).await.unwrap();
        assert_eq!(health_res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_malformed_body_returns_problem_details_not_plain_text() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // Invalid JSON syntax: the Json extractor rejects before the handler runs.
        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("content-type", "application/json")
            .header("host", "localhost")
            .body(Body::from(r#"{"model":"mock","input":"#))
            .unwrap();
        let res = app.oneshot(req).await.unwrap();

        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            res.headers().get("content-type").unwrap(),
            "application/json",
            "extractor rejections must not be text/plain"
        );
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).expect("problem-details JSON");
        assert_eq!(json["status"], 400);
        assert!(json["title"].is_string());
        assert!(json["instance"].is_string());
        assert_eq!(json["instance"], "/v1/audio/speech");
    }

    #[tokio::test]
    async fn test_missing_required_field_returns_problem_details() {
        let state = setup_test_state(None).await;
        let app = create_app(state);

        // Valid JSON but missing required `input`/`voice`: 422 from the extractor.
        let req = Request::builder()
            .method("POST")
            .uri("/v1/audio/speech")
            .header("content-type", "application/json")
            .header("host", "localhost")
            .body(Body::from(r#"{"model":"mock"}"#))
            .unwrap();
        let res = app.oneshot(req).await.unwrap();

        assert_eq!(res.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            res.headers().get("content-type").unwrap(),
            "application/json"
        );
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], 422);
    }
}
