use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::Response,
};

use crate::state::AppState;

/// Streamable HTTP POST endpoint for Model Context Protocol (MCP) JSON-RPC 2.0 requests.
/// Allows Claude Desktop, Cursor, Antigravity, and Windsurf to connect over HTTP directly.
///
/// The [`McpServer`] is built once at startup and stored in [`AppState`] — reusing it here
/// avoids per-request engine re-registration and hardware re-probing (was ~6 Arc allocs +
/// multiple Mutex write-locks on every call).
pub async fn handle_mcp_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: String,
) -> Result<Response, StatusCode> {
    let client_id = headers
        .get("x-voxforge-client-id")
        .or_else(|| headers.get("x-client-id"))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("generic-agent");

    tracing::debug!(client_id, "Handling incoming MCP request over HTTP");

    // MCP tools run in-process against the same engines as the REST API. Hold
    // an idle-stop lease for the call and lazily start the sidecar only when
    // the specific tool call actually needs it, so an idle-stopped sidecar
    // never breaks MCP clients and Edge/CSS-only calls never wait for a cold
    // neural start.
    let _sidecar_lease = if mcp_tool_needs_sidecar(&state, &body).await {
        let lease = crate::sidecar_supervisor::begin_request_lease();
        let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
        Some(lease)
    } else {
        None
    };

    if let Some(res_str) = state.mcp_server.handle_message(&body).await {
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-voxforge-client-id", client_id)
            .body(Body::from(res_str))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
    } else {
        // Notification (e.g. notifications/initialized): the streamable-HTTP
        // transport expects 202 Accepted with an empty body for a message that
        // contains only notifications/responses.
        Response::builder()
            .status(StatusCode::ACCEPTED)
            .header("x-voxforge-client-id", client_id)
            .body(Body::empty())
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
    }
}

/// `GET /mcp` — no server-initiated stream is offered.
///
/// The streamable-HTTP transport returns every JSON-RPC response inline on
/// `POST /mcp`, so there are no server-to-client messages to push. Per the MCP
/// streamable-HTTP spec, a server that offers no SSE stream MUST answer `GET`
/// with `405 Method Not Allowed` rather than open a stream that never carries a
/// message (the legacy HTTP+SSE handshake this replaced was effectively dead).
pub async fn handle_mcp_get() -> Response {
    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
    // RFC 9110 §15.5.6: a 405 response MUST list the supported methods.
    res.headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("POST"));
    res
}

fn arg_str<'a>(args: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn text_needs_sidecar(text: &str) -> bool {
    matches!(
        voxforge_engine::qwen3::detect_script_lang(text),
        "pa" | "or"
    )
}

async fn voice_needs_sidecar(state: &AppState, voice: &str) -> bool {
    crate::sidecar_supervisor::voice_name_needs_sidecar(&state.voice_profiles, voice).await
}

/// True when executing a Canvas DAG will touch the neural sidecar: an ASR
/// node, a cloned/neural voice, or Punjabi/Odia script in text inputs.
async fn pipeline_needs_sidecar(
    state: &AppState,
    pipeline: &voxforge_core::models::PipelineDefinition,
    input_text: &str,
) -> bool {
    if text_needs_sidecar(input_text) {
        return true;
    }
    for node in &pipeline.nodes {
        use voxforge_core::models::NodeType;
        match node.node_type {
            NodeType::AsrTranscriber => return true,
            NodeType::Synthesizer | NodeType::CharacterVoice => {
                for key in ["voice", "voice_id"] {
                    if let Some(voice) = arg_str(&node.params, key) {
                        if voice_needs_sidecar(state, voice).await {
                            return true;
                        }
                    }
                }
            }
            NodeType::VoiceAssigner => {
                if let Some(voice) = arg_str(&node.params, "default_voice") {
                    if voice_needs_sidecar(state, voice).await {
                        return true;
                    }
                }
                if let Some(map) = node.params.get("speaker_map").and_then(|v| v.as_object()) {
                    for voice in map.values().filter_map(|v| v.as_str()) {
                        if voice_needs_sidecar(state, voice).await {
                            return true;
                        }
                    }
                }
            }
            _ => {}
        }
        for key in ["text", "input_text", "script"] {
            if let Some(text) = arg_str(&node.params, key) {
                if text_needs_sidecar(text) {
                    return true;
                }
            }
        }
    }
    false
}

/// Return true for `tools/call` requests whose handler will actually invoke
/// the local neural sidecar (cloning, transcription, neural synthesis, or a
/// pipeline with ASR/cloned voices) for the supplied arguments.
async fn mcp_tool_needs_sidecar(state: &AppState, body: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    if value.get("method").and_then(|m| m.as_str()) != Some("tools/call") {
        return false;
    }
    let Some(name) = value
        .get("params")
        .and_then(|p| p.get("name"))
        .and_then(|n| n.as_str())
    else {
        return false;
    };
    let args = value
        .get("params")
        .and_then(|p| p.get("arguments"))
        .unwrap_or(&serde_json::Value::Null);
    match name {
        "clone_voice" => {
            if arg_str(args, "name").is_none()
                || (arg_str(args, "reference_audio_base64").is_none()
                    && arg_str(args, "reference_audio_path").is_none())
            {
                return false;
            }
            let engine_id = arg_str(args, "engine_id").unwrap_or("qwen3-tts");
            state
                .engine_registry
                .get(engine_id)
                .await
                .is_some_and(|engine| engine.supports_cloning())
        }
        "refine_voice" => {
            let Some(profile_id) = arg_str(args, "profile_id") else {
                return false;
            };
            if arg_str(args, "audio_base64").is_none() {
                return false;
            }
            state.voice_profiles.get(profile_id).await.is_some()
        }
        "speech_to_speech" => {
            arg_str(args, "target_voice").is_some()
                && (arg_str(args, "source_audio_base64").is_some()
                    || arg_str(args, "source_audio_path").is_some())
        }
        "transcribe_audio" => {
            if arg_str(args, "audio_base64").is_none() && arg_str(args, "audio_path").is_none() {
                return false;
            }
            match arg_str(args, "model") {
                None => true,
                Some(model) => matches!(
                    model.to_ascii_lowercase().as_str(),
                    "whisper-base" | "whisper-small" | "neural-sidecar"
                ),
            }
        }
        "synthesize_speech" => {
            let voice = arg_str(args, "voice").unwrap_or("en-US-AriaNeural");
            let text = arg_str(args, "text").unwrap_or("");
            text_needs_sidecar(text) || voice_needs_sidecar(state, voice).await
        }
        "dub_script" => {
            let Some(lines) = args.get("script").and_then(|v| v.as_array()) else {
                return false;
            };
            for line in lines {
                let speaker = arg_str(line, "speaker").unwrap_or("");
                let text = arg_str(line, "text").unwrap_or("");
                if text_needs_sidecar(text) || voice_needs_sidecar(state, speaker).await {
                    return true;
                }
            }
            false
        }
        "batch_render" => {
            let default_voice = arg_str(args, "default_voice").unwrap_or("");
            if voice_needs_sidecar(state, default_voice).await {
                return true;
            }
            let Some(lines) = args.get("lines").and_then(|v| v.as_array()) else {
                return false;
            };
            for line in lines {
                let voice = arg_str(line, "voice")
                    .or_else(|| arg_str(line, "speaker"))
                    .or_else(|| arg_str(line, "voice_id"))
                    .unwrap_or(default_voice);
                let text = arg_str(line, "text").unwrap_or("");
                if text_needs_sidecar(text) || voice_needs_sidecar(state, voice).await {
                    return true;
                }
            }
            false
        }
        "execute_pipeline" => {
            let input_text = arg_str(args, "input_text").unwrap_or("");
            if text_needs_sidecar(input_text) {
                return true;
            }
            // Arbitrary Canvas DAG passed as an object (or JSON string).
            let custom_pipeline = match args.get("pipeline") {
                Some(serde_json::Value::String(raw)) => {
                    serde_json::from_str::<voxforge_core::models::PipelineDefinition>(raw).ok()
                }
                Some(value) if value.is_object() => {
                    <voxforge_core::models::PipelineDefinition as serde::Deserialize>::deserialize(
                        value,
                    )
                    .ok()
                }
                _ => None,
            };
            if let Some(pipeline) = custom_pipeline {
                // Only warm the sidecar for a graph that can actually execute;
                // malformed/cyclic DAGs fail fast inside the tool handler.
                if voxforge_pipeline::GraphValidator::topological_sort(&pipeline).is_err() {
                    return false;
                }
                return pipeline_needs_sidecar(state, &pipeline, input_text).await;
            }
            // Built-in template fallback. The default video_dubbing template
            // always includes an ASR node; audiobook is text-only.
            let template = arg_str(args, "template").unwrap_or("video_dubbing");
            if !template.eq_ignore_ascii_case("audiobook") {
                return true;
            }
            let voice = arg_str(args, "voice").unwrap_or("mock-en-male");
            voice_needs_sidecar(state, voice).await
        }
        "run_ab_test" => {
            let scenario = args.get("scenario").unwrap_or(args);
            let text = arg_str(scenario, "text").unwrap_or("");
            for key in ["variant_a", "variant_b"] {
                let variant = scenario.get(key).unwrap_or(&serde_json::Value::Null);
                let voice = arg_str(variant, "voice_id").or_else(|| arg_str(variant, "voice"));
                let Some(voice) = voice else {
                    continue;
                };
                let Ok((engine, _)) = state.engine_registry.resolve_voice(voice).await else {
                    continue;
                };
                if crate::sidecar_supervisor::engine_voice_needs_sidecar(
                    &state.engine_registry,
                    engine.id(),
                    voice,
                    text,
                )
                .await
                {
                    return true;
                }
            }
            false
        }
        "voice_ci" => {
            let action = arg_str(args, "action").unwrap_or("");
            if matches!(action, "create" | "capture") {
                let engine_id = arg_str(args, "engine_id").unwrap_or("");
                let voice_id = arg_str(args, "voice_id").unwrap_or("");
                return crate::sidecar_supervisor::engine_voice_needs_sidecar(
                    &state.engine_registry,
                    engine_id,
                    voice_id,
                    "",
                )
                .await;
            }
            if action == "compare" {
                let Some(profile_id) = arg_str(args, "profile_id") else {
                    return false;
                };
                let Some(profile) = state.voice_ci_store.get(profile_id).await else {
                    return false;
                };
                return crate::sidecar_supervisor::engine_voice_needs_sidecar(
                    &state.engine_registry,
                    &profile.engine_id,
                    &profile.voice_id,
                    "",
                )
                .await;
            }
            false
        }
        _ => false,
    }
}
