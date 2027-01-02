pub mod asr;
pub mod batch;
pub mod benchmark;
pub mod catalog;
pub mod cloning;
pub mod conversion;
pub mod docs;
pub mod dub;
pub mod embedded_ui;
pub mod health;
pub mod jobs;
pub mod license_gate;
pub mod mcp_http;
pub mod metrics;
pub mod models;
pub mod openapi;
pub mod pipeline;
pub mod pronunciation;
pub mod qa;
pub mod refine;
pub mod setup;
pub mod speech;
pub mod system;
pub mod telephony;
pub mod video;
pub mod voice_ci;
pub mod voice_identity;
pub mod voices;
pub mod watermark;
pub mod workers;

use crate::state::AppState;
use axum::{
    extract::DefaultBodyLimit,
    routing::{delete, get, post},
    Router,
};

pub fn build_api_router() -> Router<AppState> {
    Router::new()
        .route("/favicon.ico", get(docs::favicon_handler))
        .route("/docs", get(docs::scalar_docs_html))
        .route("/openapi.json", get(docs::openapi_spec))
        .route("/metrics", get(metrics::get_metrics))
        .route("/health", get(health::health_check))
        .route("/health/ready", get(health::readiness_check))
        .route("/v1/models", get(models::list_models))
        .route("/v1/voices", get(voices::list_voices))
        .route("/v1/voices/design", post(voices::design_voice))
        .route("/v1/voices/import", post(voices::import_persona))
        .route("/v1/voices/{id}/export", get(voices::export_persona))
        .route(
            "/v1/voices/{id}/compose",
            post(voices::compose_in_character),
        )
        .route("/v1/audio/speech", post(speech::synthesize_speech))
        .route(
            "/v1/audio/speech/stream",
            post(speech::synthesize_speech_stream),
        )
        .route("/v1/audio/speech/ws", get(speech::speech_websocket))
        // ASR Speech Recognition
        .route("/v1/audio/transcriptions", post(asr::transcribe_audio))
        .route("/v1/asr/engines", get(asr::list_asr_engines))
        .route(
            "/v1/pipeline/assets",
            post(pipeline::upload_pipeline_asset)
                .layer(DefaultBodyLimit::max(pipeline::MAX_PIPELINE_ASSET_BYTES)),
        )
        .route("/v1/pipeline/execute", post(pipeline::execute_pipeline))
        .route(
            "/v1/pipelines",
            get(pipeline::list_pipelines).post(pipeline::save_pipeline),
        )
        .route(
            "/v1/pipelines/{id}",
            get(pipeline::get_pipeline).delete(pipeline::delete_pipeline),
        )
        .route("/v1/qa/ab-test", post(qa::run_ab_test))
        // Pronunciation dictionary management
        .route(
            "/v1/pronunciation/dictionary",
            get(pronunciation::list_dictionary).post(pronunciation::upsert_entry),
        )
        .route(
            "/v1/pronunciation/dictionary/{term}",
            delete(pronunciation::delete_entry),
        )
        .route(
            "/v1/pronunciation/dictionary/import",
            post(pronunciation::import_lexicon),
        )
        .route(
            "/v1/pronunciation/dictionary/export",
            get(pronunciation::export_lexicon),
        )
        .route(
            "/v1/pronunciation/apply",
            post(pronunciation::apply_pronunciation),
        )
        // Audio Provenance Watermarking
        .route(
            "/v1/audio/watermark",
            post(watermark::embed_watermark_handler),
        )
        .route(
            "/v1/audio/verify-watermark",
            post(watermark::verify_watermark_handler),
        )
        // Longform & Audiobook Checkpointing & Resumption
        .route("/v1/jobs/checkpoints", get(jobs::list_checkpoints_handler))
        .route("/v1/jobs/checkpoint", post(jobs::create_checkpoint_handler))
        .route(
            "/v1/jobs/parse-manuscript",
            post(jobs::parse_manuscript_handler),
        )
        .route("/v1/jobs/{id}/resume", post(jobs::resume_job_handler))
        .route(
            "/v1/jobs/{id}/complete",
            post(jobs::complete_chapter_handler),
        )
        // Telephony Twilio Media Streams Gateway
        .route(
            "/v1/telephony/twilio/stream",
            get(telephony::twilio_media_stream_handler),
        )
        // Voice identities (portable voice abstraction)
        .route(
            "/v1/voice-identities",
            get(voice_identity::list_identities).post(voice_identity::register_identity),
        )
        .route(
            "/v1/voice-identities/{id}",
            get(voice_identity::get_identity).delete(voice_identity::delete_identity),
        )
        // Voice cloning and persistent profiles
        .route("/v1/voices/profiles", get(cloning::list_profiles))
        .route("/v1/voices/clone", post(cloning::clone_voice))
        .route("/v1/voices/fetch-url", post(cloning::fetch_reference_url))
        .route("/v1/voices/assess", post(cloning::assess_reference_audio))
        .route("/v1/voices/clean", post(cloning::clean_reference_audio))
        .route("/v1/audio/check", post(cloning::check_audio_signal))
        .route("/v1/voices/verify", post(cloning::verify_voice))
        .route(
            "/v1/voices/profiles/{id}",
            get(cloning::get_profile).delete(cloning::delete_profile),
        )
        .route(
            "/v1/voices/profiles/{id}/refine",
            post(cloning::refine_voice_profile),
        )
        .route(
            "/v1/voices/profiles/{id}/export",
            get(cloning::export_profile_as_bundle),
        )
        .route(
            "/v1/voices/profiles/{id}/voxpack",
            post(cloning::bake_profile_voxpack),
        )
        .route(
            "/v1/voices/profiles/compare",
            post(cloning::compare_profiles),
        )
        .route("/v1/voices/profiles/blend", post(cloning::blend_profiles))
        // Engine benchmarking
        .route("/v1/benchmark/results", get(benchmark::list_results))
        .route("/v1/benchmark/run", post(benchmark::trigger_run))
        // Voice CI/CD regression
        .route(
            "/v1/voice-ci/profiles",
            get(voice_ci::list_profiles).post(voice_ci::create_profile),
        )
        .route("/v1/voice-ci/compare", post(voice_ci::compare))
        // Distributed cluster workers
        .route("/v1/workers", get(workers::list_workers))
        .route("/v1/workers/register", post(workers::register_worker))
        .route(
            "/v1/workers/{id}",
            get(workers::get_worker).delete(workers::delete_worker),
        )
        .route(
            "/v1/workers/{id}/heartbeat",
            post(workers::worker_heartbeat),
        )
        // Model Catalog & local weights management
        .route("/v1/catalog/models", get(catalog::list_catalog_models))
        .route(
            "/v1/catalog/models/{id}",
            get(catalog::get_catalog_model).delete(catalog::uninstall_catalog_model),
        )
        .route(
            "/v1/catalog/models/{id}/install",
            post(catalog::install_catalog_model),
        )
        .route("/v1/catalog/max-setup", get(catalog::get_max_setup_plan))
        .route(
            "/v1/catalog/max-setup/install",
            post(catalog::install_max_setup),
        )
        .route("/v1/catalog/installs", get(catalog::list_catalog_installs))
        .route(
            "/v1/catalog/installs/{id}",
            get(catalog::get_catalog_install),
        )
        // Model Context Protocol (MCP) Streamable HTTP Server.
        // A server with no SSE stream answers GET with 405 (see the handler).
        .route(
            "/mcp",
            post(mcp_http::handle_mcp_post).get(mcp_http::handle_mcp_get),
        )
        // Verbal Filler & Hallucination Refinement Engine
        .route("/v1/audio/refine", post(refine::refine_text))
        // Multi-speaker script dubbing
        .route("/v1/audio/dub", post(dub::dub_script))
        .route("/v1/audio/dub/stream", post(dub::dub_script_stream))
        // Batch script/CSV rendering into a named WAV ZIP + SRT
        .route("/v1/audio/batch", post(batch::render_batch))
        // Voice-over MP4 muxing (multipart streaming, 512 MB cap on this route only)
        .route(
            "/v1/video/mux",
            post(video::mux_video_handler).layer(DefaultBodyLimit::max(512 * 1024 * 1024)),
        )
        // Speech-to-Speech (Neural Voice Conversion)
        .route(
            "/v1/audio/speech-to-speech",
            post(conversion::speech_to_speech),
        )
        .route(
            "/v1/audio/voice-conversion",
            post(conversion::speech_to_speech),
        )
        // Enterprise software update check, SHA-256 verified self-update, and controlled restart
        .route("/v1/system/update", get(system::get_update_status))
        .route(
            "/v1/system/update/progress",
            get(system::get_update_progress),
        )
        .route(
            "/v1/system/update/apply",
            post(system::apply_update_handler),
        )
        .route("/v1/system/restart", post(system::restart_server_handler))
        // Host runtime readiness diagnostics, sidecar launcher, and allowlisted runtime installs
        .route("/v1/system/runtimes", get(system::get_runtime_status))
        .route(
            "/v1/system/sidecar/start",
            post(system::start_sidecar_handler),
        )
        .route(
            "/v1/system/sidecar/prewarm",
            post(system::prewarm_sidecar_handler),
        )
        .route(
            "/v1/system/runtimes/install",
            post(system::install_runtime_package_handler),
        )
        .route(
            "/v1/system/runtimes/install-native",
            post(system::install_native_runtime_handler),
        )
        // First-run runtime setup wizard & managed uv/Python environment provisioning
        .route("/v1/system/setup-status", get(setup::get_setup_status))
        .route(
            "/v1/system/setup/config",
            post(setup::save_setup_config_handler),
        )
        .route(
            "/v1/system/setup/probe-python",
            post(setup::probe_python_handler),
        )
        .route(
            "/v1/system/setup/test-remote",
            post(setup::test_remote_handler),
        )
        .route(
            "/v1/system/setup/install",
            post(setup::start_setup_install_handler),
        )
        .route(
            "/v1/system/setup/progress",
            get(setup::get_setup_progress_handler),
        )
        .route(
            "/v1/system/setup/cancel",
            post(setup::cancel_setup_install_handler),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_router_builds_without_route_conflicts() {
        // `build_api_router` panics on duplicate or conflicting route patterns
        // (e.g. a static path overlapping a `{param}` sibling). Building it here
        // turns such a conflict into a test failure instead of a boot crash.
        let _router = build_api_router();
    }
}
