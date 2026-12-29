use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderValue, StatusCode},
    response::Response,
    Json,
};
use serde::Deserialize;
use voxforge_core::error::ProblemDetails;
use voxforge_core::models::PipelineDefinition;

use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct PipelineExecuteRequest {
    pub pipeline: PipelineDefinition,
    pub input_text: Option<String>,
    /// Optional base64-encoded WAV (or raw 16-bit PCM) used as the pipeline's
    /// input audio, enabling ASR / dubbing workflows from the canvas.
    #[serde(default)]
    pub input_audio_base64: Option<String>,
}

pub async fn execute_pipeline(
    State(state): State<AppState>,
    Json(payload): Json<PipelineExecuteRequest>,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    if payload.pipeline.nodes.len() > 500 {
        let err = ProblemDetails {
            problem_type: "https://voxforge.org/errors/invalid-pipeline".to_string(),
            title: "Pipeline Node Limit Exceeded".to_string(),
            status: StatusCode::BAD_REQUEST.as_u16(),
            detail: "Pipeline exceeds maximum permitted node count of 500 nodes".to_string(),
            instance: "/v1/pipeline/execute".to_string(),
        };
        return Err((StatusCode::BAD_REQUEST, Json(err)));
    }

    if payload.pipeline.edges.len() > 2000 {
        let err = ProblemDetails {
            problem_type: "https://voxforge.org/errors/invalid-pipeline".to_string(),
            title: "Pipeline Edge Limit Exceeded".to_string(),
            status: StatusCode::BAD_REQUEST.as_u16(),
            detail: "Pipeline exceeds maximum permitted edge count of 2000 edges".to_string(),
            instance: "/v1/pipeline/execute".to_string(),
        };
        return Err((StatusCode::BAD_REQUEST, Json(err)));
    }

    if let Some(text) = &payload.input_text {
        if text.len() > 50_000 {
            let err = ProblemDetails {
                problem_type: "https://voxforge.org/errors/input-too-large".to_string(),
                title: "Input Text Exceeds Limit".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: "The 'input_text' parameter cannot exceed 50,000 characters".to_string(),
                instance: "/v1/pipeline/execute".to_string(),
            };
            return Err((StatusCode::BAD_REQUEST, Json(err)));
        }
    }
    let input_audio = match payload.input_audio_base64.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => {
            if raw.len() > crate::routes::conversion::MAX_AUDIO_PAYLOAD_CHARS {
                let err = ProblemDetails {
                    problem_type: "https://voxforge.org/errors/payload-too-large".to_string(),
                    title: "Input Audio Too Large".to_string(),
                    status: StatusCode::BAD_REQUEST.as_u16(),
                    detail: "The 'input_audio_base64' payload exceeds the 32MB limit".to_string(),
                    instance: "/v1/pipeline/execute".to_string(),
                };
                return Err((StatusCode::BAD_REQUEST, Json(err)));
            }
            let (samples, sample_rate, _channels) = crate::routes::cloning::decode_b64_to_pcm(raw)
                .map_err(|detail| {
                    let err = ProblemDetails {
                        problem_type: "https://voxforge.org/errors/invalid-audio".to_string(),
                        title: "Invalid Input Audio".to_string(),
                        status: StatusCode::BAD_REQUEST.as_u16(),
                        detail,
                        instance: "/v1/pipeline/execute".to_string(),
                    };
                    (StatusCode::BAD_REQUEST, Json(err))
                })?;
            Some((samples, sample_rate))
        }
        _ => None,
    };

    // ASR/cloning nodes and neural TTS voices need the sidecar; hold a lease
    // for the whole execution so the idle reaper cannot stop it mid-pipeline,
    // and lazily start it first if it was stopped while idle.
    let mut voice_candidates: Vec<String> = Vec::new();
    for node in &payload.pipeline.nodes {
        if matches!(
            node.node_type,
            voxforge_core::models::NodeType::Synthesizer
                | voxforge_core::models::NodeType::CharacterVoice
        ) {
            for key in ["voice", "voice_id"] {
                if let Some(voice) = node.params.get(key).and_then(|v| v.as_str()) {
                    voice_candidates.push(voice.to_string());
                }
            }
        }
        if matches!(
            node.node_type,
            voxforge_core::models::NodeType::VoiceAssigner
        ) {
            if let Some(voice) = node.params.get("default_voice").and_then(|v| v.as_str()) {
                voice_candidates.push(voice.to_string());
            }
            if let Some(map) = node.params.get("speaker_map").and_then(|v| v.as_object()) {
                for voice in map.values().filter_map(|v| v.as_str()) {
                    voice_candidates.push(voice.to_string());
                }
            }
        }
    }
    let mut cloned_voice = false;
    for voice in &voice_candidates {
        if crate::sidecar_supervisor::voice_name_needs_sidecar(&state.voice_profiles, voice).await {
            cloned_voice = true;
            break;
        }
    }
    let needs_sidecar = cloned_voice
        || payload.pipeline.nodes.iter().any(|node| {
            matches!(
                node.node_type,
                voxforge_core::models::NodeType::AsrTranscriber
                    | voxforge_core::models::NodeType::VoiceConversion
            )
        });
    let _sidecar_lease = if needs_sidecar {
        let lease = crate::sidecar_supervisor::begin_request_lease();
        let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
        Some(lease)
    } else {
        None
    };

    let exec_started = std::time::Instant::now();
    let output = state
        .pipeline_executor
        .execute_detailed(&payload.pipeline, payload.input_text, input_audio)
        .await
        .map_err(|e| {
            let problem = e.to_problem_details("/v1/pipeline/execute");
            (
                StatusCode::from_u16(problem.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                Json(problem),
            )
        })?;
    let total_ms = exec_started.elapsed().as_millis() as u64;
    let wav_bytes = output.wav_bytes;

    // Persisting the definition is a convenience side effect of running it, so a
    // failure must not fail an already-rendered response — but it must not be
    // silent either, or the pipeline silently never appears in the library.
    if let Err(e) = state.data_store.save_pipeline(&payload.pipeline).await {
        tracing::warn!(
            error = %e,
            pipeline_id = %payload.pipeline.id,
            "Pipeline rendered successfully but could not be saved to the data store"
        );
    }

    let telemetry = serde_json::json!({
        "total_ms": total_ms,
        "stages": output
            .stages
            .iter()
            .map(|stage| serde_json::json!({
                "node_id": stage.node_id,
                "latency_ms": stage.latency_ms,
            }))
            .collect::<Vec<_>>(),
    });
    let telemetry_b64 = voxforge_engine::base64::encode(telemetry.to_string().as_bytes());

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, HeaderValue::from_static("audio/wav"));
    // Base64 keeps the header ASCII-safe for arbitrary node IDs; clients decode
    // it to obtain measured per-stage timings rather than guessed values.
    if let Ok(value) = HeaderValue::from_str(&telemetry_b64) {
        builder = builder.header("x-voxforge-pipeline-telemetry", value);
    }
    let response = builder.body(Body::from(wav_bytes)).map_err(|e| {
        let err = ProblemDetails {
            problem_type: "https://voxforge.org/errors/internal".to_string(),
            title: "Internal Error".to_string(),
            status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
            detail: e.to_string(),
            instance: "/v1/pipeline/execute".to_string(),
        };
        (StatusCode::INTERNAL_SERVER_ERROR, Json(err))
    })?;

    Ok(response)
}
