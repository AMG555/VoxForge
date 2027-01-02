use std::sync::Arc;
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use voxforge_asr::{AsrRegistry, TranscriptionOptions};
use voxforge_audio::dsp::{AudioWatermark, DEFAULT_SIGNATURE_PAYLOAD};
use voxforge_audio::{MediaProcessor, WavEncoder};
use voxforge_benchmark::ProfileStore;
use voxforge_catalog::ModelCatalogStore;
use voxforge_core::models::{
    AudioContainerFormat, CloneVoiceRequest, ClonedSynthesisRequest, PipelineDefinition,
};
use voxforge_engine::{
    ClonedSynthesisMeta, EdgeTtsEngine, EngineRegistry, KokoroTtsEngine, MockTtsEngine,
    OpenAiRouterEngine, PiperTtsEngine, Qwen3TtsEngine, SynthesisRequest, VoiceIdentityResolver,
    VoiceProfileStore,
};
use voxforge_hardware::{HardwareProbe, HardwareProfile};
use voxforge_pipeline::{GraphValidator, PipelineExecutor, PipelineTemplates};
use voxforge_pronunciation::{
    DictionaryEntry, LexiconFormat, ProcessorConfig, PronunciationProcessor,
};
use voxforge_worker::WorkerPool;

use crate::protocol::{JsonRpcRequest, JsonRpcResponse, McpResourceContent, ToolCallResult};
use crate::security::{
    read_input_file_capped, read_validated_file_capped, safe_decode_audio_bytes,
    validate_safe_input_path, validate_safe_output_path, validate_text_length,
};
use crate::tools::{get_mcp_prompts, get_mcp_resources, get_mcp_tools};

/// Run a CPU/IO-bound closure on the Tokio blocking pool so a large file read,
/// WAV decode, or DSP pass cannot stall the async runtime. Maps a join failure
/// to a user-facing error string.
pub(crate) async fn run_blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    match tokio::task::spawn_blocking(f).await {
        Ok(result) => result,
        Err(join_err) => Err(format!("Background task failed to complete: {join_err}")),
    }
}

/// Attach non-audio render metadata (backend, device, transcript source,
/// warnings) to a JSON tool response when the engine reported any.
pub(crate) fn attach_synthesis_meta(payload: &mut serde_json::Value, meta: &ClonedSynthesisMeta) {
    let Some(obj) = payload.as_object_mut() else {
        return;
    };
    if let Some(backend) = meta.backend.as_deref() {
        obj.insert("backend".to_string(), serde_json::json!(backend));
    }
    if let Some(device) = meta.device.as_deref() {
        obj.insert("device".to_string(), serde_json::json!(device));
    }
    if let Some(source) = meta.transcript_source.as_deref() {
        obj.insert("transcript_source".to_string(), serde_json::json!(source));
    }
    if !meta.warnings.is_empty() {
        obj.insert("warnings".to_string(), serde_json::json!(meta.warnings));
    }
}

/// True when the byte stream begins with a RIFF/WAVE container header.
pub(crate) fn is_wav_container(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

/// Decode inlined audio bytes as a WAV container, or as headerless 16-bit
/// little-endian PCM at `raw_sample_rate` when no container is present.
///
/// A stream that *is* a WAV container but fails to decode (unsupported sample
/// format, truncated/corrupt chunks) is an error, not reinterpreted as raw PCM —
/// otherwise a malformed file would silently yield a fabricated transcript or
/// signal-anomaly report.
pub(crate) fn decode_wav_or_raw_pcm_mono(
    bytes: &[u8],
    raw_sample_rate: u32,
) -> Result<(Vec<i16>, u32), String> {
    match WavEncoder::decode_wav_to_mono_pcm16(bytes) {
        Ok((samples, sr)) => Ok((samples, sr)),
        Err(e) if is_wav_container(bytes) => Err(format!("WAV decode error: {e}")),
        Err(_) => raw_pcm16_mono(bytes, raw_sample_rate),
    }
}

/// Decode source audio for speech-to-speech conversion: RIFF WAV and the
/// compressed containers handled by symphonia (MP3/OGG/FLAC/M4A). Rejects
/// WebM/Opus and unknown bytes explicitly instead of treating them as raw PCM.
pub(crate) fn decode_source_audio_for_conversion(bytes: &[u8]) -> Result<(Vec<i16>, u32), String> {
    if bytes.is_empty() {
        return Err("Source audio payload is empty".to_string());
    }
    if is_wav_container(bytes) {
        return WavEncoder::decode_wav_to_mono_pcm16(bytes)
            .map_err(|e| format!("WAV decode error: {e}"));
    }
    if bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        return Err(
            "WebM/Opus source audio is not supported by the server decoder; send WAV, MP3, OGG, FLAC, or M4A audio"
                .to_string(),
        );
    }
    if voxforge_engine::qwen3::looks_like_compressed_audio(bytes) {
        let (samples, sr) = voxforge_engine::qwen3::decode_compressed_audio_to_pcm16(bytes)?;
        if samples.is_empty() {
            return Err("Source audio decoded to zero samples".to_string());
        }
        return Ok((samples, sr));
    }
    Err("Unsupported source audio format; send WAV, MP3, OGG, FLAC, or M4A audio".to_string())
}

/// Stereo/multi-channel variant of [`decode_wav_or_raw_pcm_mono`] used by
/// signal checks that need the frame count.
pub(crate) fn decode_wav_or_raw_pcm(
    bytes: &[u8],
    raw_sample_rate: u32,
) -> Result<(Vec<i16>, u32, u16), String> {
    match WavEncoder::decode_wav_to_pcm16(bytes) {
        Ok(decoded) => Ok(decoded),
        Err(e) if is_wav_container(bytes) => Err(format!("WAV decode error: {e}")),
        Err(_) => raw_pcm16_mono(bytes, raw_sample_rate).map(|(s, sr)| (s, sr, 1)),
    }
}

/// Interpret headerless bytes as mono 16-bit little-endian PCM.
pub(crate) fn raw_pcm16_mono(bytes: &[u8], sample_rate: u32) -> Result<(Vec<i16>, u32), String> {
    if !bytes.len().is_multiple_of(2) {
        return Err(
            "Raw PCM payload byte length must be even (16-bit little-endian samples)".to_string(),
        );
    }
    let samples: Vec<i16> = bytes
        .chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]))
        .collect();
    if samples.is_empty() {
        return Err("Audio payload decoded to zero samples".to_string());
    }
    Ok((samples, sample_rate))
}

/// Validate and read an input file on the blocking pool with a hard byte cap.
async fn read_input_file_blocking(path_str: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
    let path_owned = path_str.to_string();
    run_blocking(move || read_input_file_capped(&path_owned, max_bytes)).await
}

/// Write generated audio (or any bytes) to disk on the blocking pool so a file
/// write cannot stall the async runtime. Creates parent directories as needed.
pub(crate) async fn write_file_blocking(
    path: std::path::PathBuf,
    bytes: Vec<u8>,
) -> Result<(), String> {
    run_blocking(move || {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed creating output directory {parent:?}: {e}"))?;
            }
        }
        std::fs::write(&path, &bytes).map_err(|e| format!("Failed saving audio to {path:?}: {e}"))
    })
    .await
}

/// Serialize a JSON-RPC response.
///
/// Serialization of our own value types never fails in practice, but if it ever did
/// we must not silently drop the reply — the HTTP transport maps `None` to a `202`
/// with an empty body, which the client cannot distinguish from a notification.
/// Fall back to a static JSON-RPC internal-error object instead.
pub(crate) fn encode_response(resp: &JsonRpcResponse) -> Option<String> {
    match serde_json::to_string(resp) {
        Ok(s) => Some(s),
        Err(_) => Some(
            r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error: response serialization failed"}}"#
                .to_string(),
        ),
    }
}

/// Full in-process MCP server dispatching to VoxForge speech runtimes.
pub struct McpServer {
    pub engine_registry: Arc<EngineRegistry>,
    pub voice_profiles: Arc<VoiceProfileStore>,
    pub asr_registry: Arc<AsrRegistry>,
    pub model_catalog: Arc<ModelCatalogStore>,
    pub pipeline_executor: Arc<PipelineExecutor>,
    pub pronunciation: Arc<PronunciationProcessor>,
    pub hardware: HardwareProfile,
    pub worker_pool: Arc<WorkerPool>,
    pub voice_identities: Arc<VoiceIdentityResolver>,
    pub voice_ci_store: ProfileStore,
}

impl Default for McpServer {
    fn default() -> Self {
        Self::with_defaults()
    }
}

impl McpServer {
    /// Construct server with fully initialized standard speech engines, registries, and stores.
    pub fn with_defaults() -> Self {
        let engine_registry = Arc::new(EngineRegistry::new());
        let mock_engine = Arc::new(MockTtsEngine::new(24000));
        let edge_engine = Arc::new(EdgeTtsEngine::new());
        let qwen3_engine = Arc::new(Qwen3TtsEngine::default());
        let piper_engine = Arc::new(PiperTtsEngine::new());
        let kokoro_engine = Arc::new(KokoroTtsEngine::new());

        let router_engine = if let Ok(url) = std::env::var("VOXFORGE_ROUTER_URL") {
            let key = std::env::var("VOXFORGE_ROUTER_API_KEY").ok();
            let model = std::env::var("VOXFORGE_ROUTER_MODEL").ok();
            OpenAiRouterEngine::new(url, key, model)
        } else {
            let key = std::env::var("VOXFORGE_ROUTER_API_KEY").ok();
            OpenAiRouterEngine::default_openai(key)
        };

        // Register all production engines
        engine_registry.register_sync(mock_engine);
        engine_registry.register_sync(edge_engine);
        engine_registry.register_sync(qwen3_engine);
        engine_registry.register_sync(piper_engine);
        engine_registry.register_sync(kokoro_engine);
        engine_registry.register_sync(Arc::new(router_engine));

        let voice_profiles = Arc::new(VoiceProfileStore::with_defaults());
        let asr_registry = Arc::new(AsrRegistry::with_defaults());
        let model_catalog = Arc::new(ModelCatalogStore::with_curated_models());
        let pipeline_executor = Arc::new(
            PipelineExecutor::new(engine_registry.clone()).with_asr_registry(asr_registry.clone()),
        );
        let pronunciation = Arc::new(PronunciationProcessor::new(ProcessorConfig::default()));
        let hardware = HardwareProbe::probe();
        let worker_pool = Arc::new(WorkerPool::new());
        let voice_identities = Arc::new(VoiceIdentityResolver::with_defaults());
        let voice_ci_store = ProfileStore::new();

        Self {
            engine_registry,
            voice_profiles,
            asr_registry,
            model_catalog,
            pipeline_executor,
            pronunciation,
            hardware,
            worker_pool,
            voice_identities,
            voice_ci_store,
        }
    }

    /// Process a raw single-line JSON-RPC request and return formatted response string.
    pub async fn handle_message(&self, raw: &str) -> Option<String> {
        let trimmed = raw.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() {
            return None;
        }

        // Distinguish malformed JSON (-32700 Parse error) from well-formed JSON
        // that is not a valid Request object (-32600 Invalid Request), and reject
        // batch arrays explicitly instead of mislabelling them as parse errors.
        let parsed: serde_json::Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err_res = JsonRpcResponse::error(None, -32700, format!("Parse error: {e}"));
                return encode_response(&err_res);
            }
        };

        if parsed.is_array() {
            let err_res = JsonRpcResponse::error(
                None,
                -32600,
                "Batch requests are not supported by this transport",
            );
            return encode_response(&err_res);
        }

        let req: JsonRpcRequest = match serde_json::from_value(parsed.clone()) {
            Ok(r) => r,
            Err(e) => {
                // Echo the id when one is present so the client can correlate
                // the error even though the request was malformed.
                let id = parsed.get("id").cloned().filter(|v| !v.is_null());
                let err_res = JsonRpcResponse::error(id, -32600, format!("Invalid Request: {e}"));
                return encode_response(&err_res);
            }
        };

        // JSON-RPC 2.0: a message with no `id` member is a notification and MUST
        // NOT receive a response (notifications/initialized, notifications/
        // cancelled, …). An explicit `"id": null` is still a request — null ids
        // are discouraged but allowed — so key off the member's presence, not
        // whether it deserialized to `Some`.
        let has_id = parsed
            .as_object()
            .map(|obj| obj.contains_key("id"))
            .unwrap_or(false);
        if !has_id {
            return None;
        }

        match req.method.as_str() {
            "initialize" => {
                let res_data = serde_json::json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {
                        "tools": {},
                        "resources": {},
                        "prompts": {}
                    },
                    "serverInfo": {
                        "name": "voxforge-mcp",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                });
                let resp = JsonRpcResponse::success(req.id, res_data);
                encode_response(&resp)
            }

            "notifications/initialized" => None,

            "ping" => {
                let resp = JsonRpcResponse::success(req.id, serde_json::json!({}));
                encode_response(&resp)
            }

            "tools/list" => {
                let tools = get_mcp_tools();
                let res_data = serde_json::json!({
                    "tools": tools
                });
                let resp = JsonRpcResponse::success(req.id, res_data);
                encode_response(&resp)
            }

            "tools/call" => {
                let params = req.params.unwrap_or(serde_json::Value::Null);
                // JSON-RPC 2.0: a call missing the required `name` parameter is an
                // invalid-params protocol error (-32602), not a success envelope.
                let tool_name = match params.get("name").and_then(|n| n.as_str()) {
                    Some(name) if !name.trim().is_empty() => name,
                    _ => {
                        let resp = JsonRpcResponse::error(
                            req.id,
                            -32602,
                            "Invalid params: 'name' is required and must be a non-empty string",
                        );
                        return encode_response(&resp);
                    }
                };
                let arguments = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or(serde_json::json!({}));

                let tool_result = self.execute_tool(tool_name, arguments).await;
                // A serialization failure must surface as a JSON-RPC error, not a
                // silent `null` "success" the client cannot distinguish from a
                // genuinely empty result.
                let resp = match serde_json::to_value(&tool_result) {
                    Ok(val) => JsonRpcResponse::success(req.id, val),
                    Err(e) => JsonRpcResponse::error(
                        req.id,
                        -32603,
                        format!("Failed to serialize tool result: {e}"),
                    ),
                };
                encode_response(&resp)
            }

            "resources/list" => {
                let resources = get_mcp_resources();
                let res_data = serde_json::json!({
                    "resources": resources
                });
                let resp = JsonRpcResponse::success(req.id, res_data);
                encode_response(&resp)
            }

            "resources/read" => {
                let params = req.params.unwrap_or(serde_json::Value::Null);
                let uri = params.get("uri").and_then(|u| u.as_str()).unwrap_or("");

                let content_opt = match uri {
                    "voxforge://voices" => {
                        // A failed engine enumeration must surface as an error, not
                        // as a success response that quietly omits every voice.
                        let voices = match self.engine_registry.list_all_voices().await {
                            Ok(v) => v,
                            Err(e) => {
                                let resp = JsonRpcResponse::error(
                                    req.id.clone(),
                                    -32603,
                                    format!("Failed to enumerate voices: {e}"),
                                );
                                return encode_response(&resp);
                            }
                        };
                        let mut all_voices = Vec::new();
                        let mut seen: std::collections::HashSet<String> =
                            std::collections::HashSet::new();
                        for v in voices {
                            let is_cloned = v.tags.iter().any(|t| t == "cloned" || t == "custom");
                            seen.insert(v.id.clone());
                            all_voices.push(serde_json::json!({
                                "id": v.id,
                                "name": v.name,
                                "engine": v.engine_id,
                                "language": v.language,
                                "gender": format!("{:?}", v.gender).to_lowercase(),
                                "is_cloned": is_cloned
                            }));
                        }
                        let profiles = self.voice_profiles.list().await;
                        for p in profiles {
                            // The engines already list the profiles they know about;
                            // appending them again would duplicate each clone.
                            if !seen.insert(p.id.clone()) {
                                continue;
                            }
                            all_voices.push(serde_json::json!({
                                "id": p.id,
                                "name": p.name,
                                "engine": p.engine_id,
                                "language": p.language,
                                "gender": p.gender.map(|g| format!("{:?}", g).to_lowercase()).unwrap_or_else(|| "unknown".to_string()),
                                "is_cloned": true
                            }));
                        }
                        let text = serde_json::to_string_pretty(&all_voices).unwrap_or_default();
                        Some(McpResourceContent {
                            uri: uri.to_string(),
                            mime_type: Some("application/json".to_string()),
                            text,
                        })
                    }
                    "voxforge://models" => {
                        let items = self.model_catalog.list(None, false).await;
                        let text = serde_json::to_string_pretty(&items).unwrap_or_default();
                        Some(McpResourceContent {
                            uri: uri.to_string(),
                            mime_type: Some("application/json".to_string()),
                            text,
                        })
                    }
                    "voxforge://hardware" => {
                        let text = serde_json::to_string_pretty(&self.hardware).unwrap_or_default();
                        Some(McpResourceContent {
                            uri: uri.to_string(),
                            mime_type: Some("application/json".to_string()),
                            text,
                        })
                    }
                    "voxforge://cluster" => {
                        let workers = self.worker_pool.list().await;
                        let text = serde_json::to_string_pretty(&workers).unwrap_or_default();
                        Some(McpResourceContent {
                            uri: uri.to_string(),
                            mime_type: Some("application/json".to_string()),
                            text,
                        })
                    }
                    _ => None,
                };

                match content_opt {
                    Some(content) => {
                        let resp = JsonRpcResponse::success(
                            req.id,
                            serde_json::json!({
                                "contents": [content]
                            }),
                        );
                        encode_response(&resp)
                    }
                    None => {
                        let resp = JsonRpcResponse::error(
                            req.id,
                            -32002,
                            format!("Resource not found: '{uri}'"),
                        );
                        encode_response(&resp)
                    }
                }
            }

            "prompts/list" => {
                let prompts = get_mcp_prompts();
                let res_data = serde_json::json!({
                    "prompts": prompts
                });
                let resp = JsonRpcResponse::success(req.id, res_data);
                encode_response(&resp)
            }

            "prompts/get" => {
                let params = req.params.unwrap_or(serde_json::Value::Null);
                let prompt_name = params.get("name").and_then(|n| n.as_str()).unwrap_or("");
                let prompts = get_mcp_prompts();
                if let Some(prompt) = prompts.iter().find(|p| p.name == prompt_name) {
                    let resp = JsonRpcResponse::success(
                        req.id,
                        serde_json::json!({
                            "description": prompt.description,
                            "messages": [
                                {
                                    "role": "user",
                                    "content": {
                                        "type": "text",
                                        "text": format!("Execute VoxForge workflow: {}", prompt.name)
                                    }
                                }
                            ]
                        }),
                    );
                    encode_response(&resp)
                } else {
                    let resp = JsonRpcResponse::error(
                        req.id,
                        -32002,
                        format!("Prompt not found: '{prompt_name}'"),
                    );
                    encode_response(&resp)
                }
            }

            other => {
                let resp =
                    JsonRpcResponse::error(req.id, -32601, format!("Method not found: '{other}'"));
                encode_response(&resp)
            }
        }
    }

    /// Dispatch to individual MCP tool logic.
    async fn execute_tool(&self, name: &str, args: serde_json::Value) -> ToolCallResult {
        match name {
            "synthesize_speech" => {
                let text = args.get("text").and_then(|t| t.as_str()).unwrap_or("");
                let voice = args
                    .get("voice")
                    .and_then(|v| v.as_str())
                    .unwrap_or("en-US-AriaNeural");
                let speed = args.get("speed").and_then(|s| s.as_f64()).unwrap_or(1.0) as f32;
                let pitch = args.get("pitch").and_then(|p| p.as_f64()).unwrap_or(0.0) as f32;
                if !pitch.is_finite() || !(-50.0..=50.0).contains(&pitch) {
                    return ToolCallResult::error(
                        "Parameter 'pitch' must be a finite number between -50.0 and 50.0",
                    );
                }
                if !speed.is_finite() || !(0.25..=4.0).contains(&speed) {
                    return ToolCallResult::error("Parameter 'speed' must be between 0.25 and 4.0");
                }
                let num_step = match args.get("num_step") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(v) => match v.as_u64() {
                        Some(steps) if (4..=64).contains(&steps) => Some(steps as u32),
                        _ => {
                            return ToolCallResult::error(
                                "Parameter 'num_step' must be an integer between 4 and 64",
                            );
                        }
                    },
                };
                let language = match args
                    .get("language")
                    .and_then(|l| l.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                {
                    Some(lang) => {
                        if !voxforge_engine::qwen3::is_valid_language_code(lang) {
                            return ToolCallResult::error(format!(
                                "Parameter 'language' ('{lang}') must be a valid BCP-47 code (e.g. en-US, ml-IN) or AUTO"
                            ));
                        }
                        Some(voxforge_engine::qwen3::normalize_cloned_target_language(
                            lang,
                        ))
                    }
                    None => None,
                };
                let instruct = args
                    .get("instruct")
                    .and_then(|i| i.as_str())
                    .map(|s| s.to_string());
                let seed = args.get("seed").and_then(|s| s.as_u64());
                let precision = match args.get("precision") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(v) => match v.as_u64() {
                        Some(depth @ (16 | 24 | 32)) => Some(depth as u16),
                        _ => {
                            return ToolCallResult::error(
                                "Parameter 'precision' must be 16, 24, or 32",
                            );
                        }
                    },
                };
                let output_file = args.get("output_file").and_then(|f| f.as_str());
                let output_mode = args.get("output_mode").and_then(|m| m.as_str());
                let preprocess_prompt = args.get("preprocess_prompt").and_then(|v| v.as_bool());
                let split_sentences = args.get("split_sentences").and_then(|v| v.as_bool());
                let sentence_pause_ms = match args.get("sentence_pause_ms") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(v) => match v.as_u64() {
                        Some(ms) if ms <= 5000 => Some(ms as u32),
                        _ => {
                            return ToolCallResult::error(
                                "Parameter 'sentence_pause_ms' must be an integer between 0 and 5000",
                            );
                        }
                    },
                };
                let isolate_vocals = args.get("isolate_vocals").and_then(|v| v.as_bool());
                let mastering = args.get("mastering").and_then(|v| v.as_bool());
                let mastering_profile = match args.get("mastering_profile").and_then(|v| v.as_str())
                {
                    Some(raw) => {
                        let normalized = raw.trim().to_ascii_lowercase();
                        if normalized.is_empty() {
                            None
                        } else if matches!(normalized.as_str(), "broadcast" | "intimate") {
                            Some(normalized)
                        } else {
                            return ToolCallResult::error(
                                "Parameter 'mastering_profile' must be 'broadcast' or 'intimate'",
                            );
                        }
                    }
                    None => None,
                };

                if text.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'text' cannot be empty");
                }
                if let Err(e) = validate_text_length(text, "text") {
                    return ToolCallResult::error(e);
                }

                let is_file_mode = output_mode == Some("file")
                    || std::env::var("VOXFORGE_MCP_OUTPUT_MODE")
                        .map(|v| v.eq_ignore_ascii_case("files") || v.eq_ignore_ascii_case("file"))
                        .unwrap_or(false);

                // If output file specified or file mode enabled, resolve target path
                let safe_out_path = if let Some(out_str) = output_file {
                    match validate_safe_output_path(out_str) {
                        Ok(p) => Some(p),
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else if is_file_mode {
                    let temp_dir = std::env::temp_dir().join("voxforge_takes");
                    let _ = std::fs::create_dir_all(&temp_dir);
                    Some(temp_dir.join(format!("synth_{}.wav", uuid::Uuid::new_v4().simple())))
                } else {
                    None
                };

                // Check cloned profiles first (only when the profile's engine can clone)
                if let Some(profile) = self.voice_profiles.get(voice).await {
                    if let Some(engine) = self
                        .engine_registry
                        .get(&profile.engine_id)
                        .await
                        .filter(|e| e.supports_cloning())
                    {
                        let profile_lang = profile.language.trim();
                        let profile_lang_opt = (!profile_lang.is_empty()
                            && !profile_lang.eq_ignore_ascii_case("AUTO"))
                        .then_some(profile_lang);
                        let norm_lang = voxforge_engine::qwen3::resolve_pronunciation_language(
                            language.as_deref().or(profile_lang_opt),
                            text,
                        );
                        let synth_req = ClonedSynthesisRequest {
                            text: self
                                .pronunciation
                                .process_with_language(text, norm_lang.as_deref()),
                            profile: profile.clone(),
                            speed,
                            pitch,
                            format: AudioContainerFormat::Wav,
                            language: language.clone(),
                            instruct: instruct.clone(),
                            num_step,
                            seed,
                            precision,
                            preprocess_prompt,
                            split_sentences,
                            sentence_pause_ms,
                            isolate_vocals,
                            mastering,
                            mastering_profile: mastering_profile.clone(),
                            allow_tone_match: args
                                .get("allow_tone_match")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false),
                        };
                        match engine.synthesize_cloned_hq_with_meta(&synth_req).await {
                            Ok((chunk, opt_f32, meta)) => {
                                let bits = precision.unwrap_or(16);
                                let wav_bytes =
                                    if let (Some(f32_buf), true) = (opt_f32.as_ref(), bits > 16) {
                                        WavEncoder::encode_f32_to_wav_with_precision(
                                            f32_buf,
                                            chunk.sample_rate,
                                            1,
                                            bits,
                                        )
                                    } else {
                                        WavEncoder::encode_pcm_to_wav_with_precision(
                                            &chunk.pcm_data,
                                            chunk.sample_rate,
                                            1,
                                            bits,
                                        )
                                    };
                                let wav_bytes = match wav_bytes {
                                    Ok(b) => b,
                                    Err(e) => return ToolCallResult::error(e.to_string()),
                                };
                                let duration =
                                    chunk.pcm_data.len() as f32 / chunk.sample_rate as f32;

                                if let Some(ref out_path) = safe_out_path {
                                    if let Err(e) =
                                        write_file_blocking(out_path.clone(), wav_bytes.clone())
                                            .await
                                    {
                                        return ToolCallResult::error(e);
                                    }
                                    let mut payload = serde_json::json!({
                                        "status": "success",
                                        "voice_profile": profile.name,
                                        "duration_seconds": duration,
                                        "output_file": out_path.to_string_lossy(),
                                        "size_bytes": wav_bytes.len(),
                                        "sample_rate": chunk.sample_rate
                                    });
                                    attach_synthesis_meta(&mut payload, &meta);
                                    return ToolCallResult::json(&payload);
                                }

                                let mut payload = serde_json::json!({
                                    "status": "success",
                                    "voice_profile": profile.name,
                                    "duration_seconds": duration,
                                    "audio_wav_hex": hex::encode(&wav_bytes),
                                    "sample_rate": chunk.sample_rate
                                });
                                attach_synthesis_meta(&mut payload, &meta);
                                return ToolCallResult::json(&payload);
                            }
                            Err(e) => return ToolCallResult::error(e.to_string()),
                        }
                    }
                }

                // Direct voice resolution
                match self.engine_registry.resolve_voice(voice).await {
                    Ok((engine, voice_info)) => {
                        let voice_lang = voice_info.language.trim();
                        let voice_lang_opt = (!voice_lang.is_empty()
                            && !voice_lang.eq_ignore_ascii_case("AUTO"))
                        .then_some(voice_lang);
                        let stripped = voxforge_audio::strip_paralinguistic_tags(text);
                        let tag_only =
                            stripped.is_empty() && voxforge_audio::has_paralinguistic_tags(text);
                        let spoken_text = if stripped.is_empty() && !tag_only {
                            text
                        } else {
                            stripped.as_str()
                        };
                        let eff_lang = voxforge_engine::qwen3::resolve_pronunciation_language(
                            language.as_deref().or(voice_lang_opt),
                            spoken_text,
                        );
                        let rate_scale = instruct
                            .as_deref()
                            .map(|ins| {
                                voxforge_audio::InstructModulation::from_str_opt(Some(ins))
                                    .rate_scale
                            })
                            .unwrap_or(1.0);
                        let mut chunk = if tag_only {
                            voxforge_core::models::AudioChunk {
                                pcm_data: Vec::new(),
                                sample_rate: voice_info.sample_rate_hz.max(8_000),
                                channels: 1,
                                is_final: true,
                            }
                        } else {
                            let req = SynthesisRequest {
                                text: self
                                    .pronunciation
                                    .process_with_language(spoken_text, eff_lang.as_deref()),
                                voice_id: voice_info.id.clone(),
                                speed: (speed * rate_scale).clamp(0.25, 4.0),
                                pitch,
                                format: AudioContainerFormat::Wav,
                            };
                            match engine.synthesize(&req).await {
                                Ok(c) => c,
                                Err(e) => {
                                    return ToolCallResult::error(format!("Synthesis failed: {e}"))
                                }
                            }
                        };
                        if let Some(ins) =
                            instruct.as_deref().map(str::trim).filter(|s| !s.is_empty())
                        {
                            if !chunk.pcm_data.is_empty() {
                                voxforge_audio::apply_instruct_style(
                                    &mut chunk.pcm_data,
                                    chunk.sample_rate,
                                    ins,
                                );
                            }
                        }
                        voxforge_audio::apply_paralinguistic_effects(
                            &mut chunk.pcm_data,
                            chunk.sample_rate,
                            text,
                        );
                        let wav_bytes = match WavEncoder::encode_pcm_to_wav_with_precision(
                            &chunk.pcm_data,
                            chunk.sample_rate,
                            1,
                            precision.unwrap_or(16),
                        ) {
                            Ok(b) => b,
                            Err(e) => return ToolCallResult::error(e.to_string()),
                        };
                        let duration = chunk.pcm_data.len() as f32 / chunk.sample_rate as f32;

                        if let Some(ref out_path) = safe_out_path {
                            if let Err(e) =
                                write_file_blocking(out_path.clone(), wav_bytes.clone()).await
                            {
                                return ToolCallResult::error(e);
                            }
                            return ToolCallResult::json(&serde_json::json!({
                                "status": "success",
                                "voice": voice_info.name,
                                "engine": voice_info.engine_id,
                                "duration_seconds": duration,
                                "output_file": out_path.to_string_lossy(),
                                "size_bytes": wav_bytes.len(),
                                "sample_rate": chunk.sample_rate
                            }));
                        }

                        ToolCallResult::json(&serde_json::json!({
                            "status": "success",
                            "voice": voice_info.name,
                            "engine": voice_info.engine_id,
                            "duration_seconds": duration,
                            "audio_wav_hex": hex::encode(&wav_bytes),
                            "sample_rate": chunk.sample_rate
                        }))
                    }
                    Err(e) => ToolCallResult::error(format!("Voice resolution error: {e}")),
                }
            }

            "clone_voice" => {
                let name = args.get("name").and_then(|n| n.as_str()).unwrap_or("");
                let ref_audio_b64 = args.get("reference_audio_base64").and_then(|a| a.as_str());
                let ref_audio_path = args.get("reference_audio_path").and_then(|p| p.as_str());
                let engine_id = args
                    .get("engine_id")
                    .and_then(|e| e.as_str())
                    .unwrap_or("qwen3-tts");
                let lang = args
                    .get("language")
                    .and_then(|l| l.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("AUTO");
                let desc = args.get("description").and_then(|d| d.as_str());

                if name.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'name' is required");
                }

                let audio_hex = if let Some(path_str) = ref_audio_path {
                    match read_input_file_blocking(path_str, 25 * 1024 * 1024).await {
                        Ok(bytes) => hex::encode(bytes),
                        Err(e) => {
                            return ToolCallResult::error(format!(
                                "Failed reading reference audio file: {e}"
                            ))
                        }
                    }
                } else if let Some(b64) = ref_audio_b64 {
                    match safe_decode_audio_bytes(b64) {
                        Ok(bytes) => hex::encode(bytes),
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else {
                    return ToolCallResult::error(
                        "Either 'reference_audio_path' or 'reference_audio_base64' is required",
                    );
                };

                let engine = match self.engine_registry.get(engine_id).await {
                    Some(e) => e,
                    None => {
                        return ToolCallResult::error(format!("Engine '{engine_id}' not found"))
                    }
                };

                let requested_language = lang.trim();
                if !voxforge_engine::qwen3::is_valid_language_code(requested_language) {
                    return ToolCallResult::error(format!(
                        "Parameter 'language' ('{requested_language}') must be a valid BCP-47 code (e.g. en-US, ml-IN) or AUTO"
                    ));
                }
                let prep = voxforge_engine::qwen3::prepare_clone_reference(
                    requested_language,
                    args.get("reference_transcript").and_then(|t| t.as_str()),
                    Some(audio_hex.as_str()),
                )
                .await;
                let reference_transcript = prep.transcript;
                let resolved_language = prep.language;

                // Dedupe retried clones with identical engine, name, audio, and transcript.
                let wanted_name = name.trim().to_ascii_lowercase();
                for existing in self.voice_profiles.list().await {
                    if existing.engine_id != engine_id
                        || existing.name.trim().to_ascii_lowercase() != wanted_name
                    {
                        continue;
                    }
                    if existing.reference_audio_base64.as_deref() != Some(audio_hex.as_str()) {
                        continue;
                    }
                    let existing_transcript = existing
                        .reference_transcript
                        .as_deref()
                        .map(str::trim)
                        .unwrap_or("");
                    let incoming_transcript = reference_transcript.as_deref().unwrap_or("");
                    if !existing_transcript.eq_ignore_ascii_case(incoming_transcript)
                        && !incoming_transcript.is_empty()
                    {
                        continue;
                    }
                    let existing_language = existing.language.trim();
                    if !existing_language.eq_ignore_ascii_case(resolved_language.trim()) {
                        continue;
                    }
                    return ToolCallResult::json(&serde_json::json!({
                        "status": "existing",
                        "profile_id": existing.id,
                        "name": existing.name,
                        "embedding_dim": existing.embedding.as_ref().map(|e| e.len()).unwrap_or(0),
                        "language": existing.language,
                        "reference_transcript": existing.reference_transcript
                    }));
                }

                let mut metadata = std::collections::HashMap::new();
                metadata.insert("language_source".to_string(), prep.language_source);
                if let Some(transcript_source) = prep.transcript_source {
                    metadata.insert("reference_transcript_source".to_string(), transcript_source);
                }
                if let Some(probability) = prep.language_probability {
                    metadata.insert(
                        "detected_language_probability".to_string(),
                        format!("{probability:.3}"),
                    );
                }
                let clone_req = CloneVoiceRequest {
                    name: name.to_string(),
                    engine_id: engine_id.to_string(),
                    reference_audio_base64: Some(audio_hex),
                    reference_audio_path: ref_audio_path.map(|s| s.to_string()),
                    reference_audio_url: None,
                    reference_transcript,
                    additional_reference_audio_base64: args
                        .get("additional_reference_audio_base64")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                                .collect()
                        })
                        .unwrap_or_default(),
                    language: resolved_language,
                    description: desc.map(|d| d.to_string()),
                    gender: None,
                    metadata,
                    allow_tone_match: args
                        .get("allow_tone_match")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                };

                match engine.clone_voice(&clone_req).await {
                    Ok(profile) => {
                        self.voice_profiles.insert(profile.clone()).await;
                        ToolCallResult::json(&serde_json::json!({
                            "status": "created",
                            "profile_id": profile.id,
                            "name": profile.name,
                            "embedding_dim": profile.embedding.as_ref().map(|e| e.len()).unwrap_or(0),
                            "language": profile.language,
                            "reference_transcript": profile.reference_transcript
                        }))
                    }
                    Err(e) => ToolCallResult::error(format!("Voice cloning failed: {e}")),
                }
            }

            "refine_voice" => {
                let profile_id = args
                    .get("profile_id")
                    .and_then(|p| p.as_str())
                    .unwrap_or("");
                let audio_b64 = args
                    .get("audio_base64")
                    .and_then(|a| a.as_str())
                    .unwrap_or("");

                if profile_id.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'profile_id' is required");
                }
                if audio_b64.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'audio_base64' is required");
                }

                let profile = match self.voice_profiles.get(profile_id).await {
                    Some(p) => p,
                    None => {
                        return ToolCallResult::error(format!(
                            "Voice profile '{profile_id}' not found"
                        ))
                    }
                };

                let engine = match self.engine_registry.get(&profile.engine_id).await {
                    Some(e) => e,
                    None => {
                        return ToolCallResult::error(format!(
                            "Engine '{}' not registered",
                            profile.engine_id
                        ))
                    }
                };

                let decoded_hex = match safe_decode_audio_bytes(audio_b64) {
                    Ok(bytes) => hex::encode(bytes),
                    Err(e) => return ToolCallResult::error(e),
                };

                let transcript = args
                    .get("transcript")
                    .and_then(|t| t.as_str())
                    .map(str::trim)
                    .filter(|t| !t.is_empty());

                match engine
                    .refine_voice_embedding(&profile, &decoded_hex, transcript)
                    .await
                {
                    Ok(refined) => {
                        self.voice_profiles.insert(refined.clone()).await;
                        self.engine_registry.cache().clear().await;
                        ToolCallResult::json(&serde_json::json!({
                            "status": "refined",
                            "profile_id": refined.id,
                            "name": refined.name,
                            "version": refined.version,
                            "sample_count": refined.sample_count,
                            "similarity_score": refined.similarity_score,
                            "embedding_dim": refined.embedding.as_ref().map(|e| e.len()).unwrap_or(0)
                        }))
                    }
                    Err(e) => ToolCallResult::error(format!("Voice refinement failed: {e}")),
                }
            }

            "export_voice_profile" => {
                let profile_id = args
                    .get("profile_id")
                    .and_then(|p| p.as_str())
                    .unwrap_or("");
                if profile_id.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'profile_id' is required");
                }

                let profile = match self.voice_profiles.get(profile_id).await {
                    Some(p) => p,
                    None => {
                        return ToolCallResult::error(format!(
                            "Voice profile '{profile_id}' not found"
                        ))
                    }
                };

                let bundle = match voxforge_engine::PersonaBundle::from_profile_embedded(profile) {
                    Ok(b) => b,
                    Err(e) => return ToolCallResult::error(format!("Export failed: {e}")),
                };
                let has_reference_audio = bundle.profile.reference_audio_base64.is_some();
                let bundle_json = match bundle.to_json() {
                    Ok(j) => j,
                    Err(e) => {
                        return ToolCallResult::error(format!("Bundle serialization failed: {e}"))
                    }
                };
                let bundle_value: serde_json::Value = match serde_json::from_str(&bundle_json) {
                    Ok(v) => v,
                    Err(e) => {
                        return ToolCallResult::error(format!("Bundle serialization failed: {e}"))
                    }
                };

                if let Some(out_str) = args.get("output_file").and_then(|f| f.as_str()) {
                    let out_path = match validate_safe_output_path(out_str) {
                        Ok(p) => p,
                        Err(e) => return ToolCallResult::error(e),
                    };
                    let bundle_bytes = bundle_json.len();
                    let write_path = out_path.clone();
                    if let Err(e) = run_blocking(move || {
                        std::fs::write(&write_path, bundle_json.as_bytes())
                            .map_err(|e| format!("Failed writing bundle to {write_path:?}: {e}"))
                    })
                    .await
                    {
                        return ToolCallResult::error(e);
                    }
                    ToolCallResult::json(&serde_json::json!({
                        "status": "exported",
                        "profile_id": bundle_value["profile"]["id"].clone(),
                        "name": bundle_value["profile"]["name"].clone(),
                        "format_version": bundle_value["format_version"].clone(),
                        "reference_audio_embedded": has_reference_audio,
                        "bundle_bytes": bundle_bytes,
                        "output_file": out_path.to_string_lossy(),
                    }))
                } else {
                    ToolCallResult::json(&serde_json::json!({
                        "status": "exported",
                        "profile_id": bundle_value["profile"]["id"].clone(),
                        "name": bundle_value["profile"]["name"].clone(),
                        "format_version": bundle_value["format_version"].clone(),
                        "reference_audio_embedded": has_reference_audio,
                        "bundle": bundle_value,
                    }))
                }
            }

            "import_voice_profile" => {
                let bundle = if let Some(value) = args.get("bundle") {
                    match serde_json::from_value::<voxforge_engine::PersonaBundle>(value.clone()) {
                        Ok(b) => b,
                        Err(e) => {
                            return ToolCallResult::error(format!("Invalid persona bundle: {e}"))
                        }
                    }
                } else if let Some(path_str) = args.get("bundle_path").and_then(|p| p.as_str()) {
                    const MAX_BUNDLE_BYTES: u64 = 10 * 1024 * 1024;
                    let bytes = match read_input_file_blocking(path_str, MAX_BUNDLE_BYTES).await {
                        Ok(b) => b,
                        Err(e) => {
                            return ToolCallResult::error(format!(
                                "Failed reading bundle file: {e}"
                            ))
                        }
                    };
                    let content = match String::from_utf8(bytes) {
                        Ok(c) => c,
                        Err(_) => {
                            return ToolCallResult::error("Bundle file is not valid UTF-8 text")
                        }
                    };
                    match voxforge_engine::PersonaBundle::from_json(&content) {
                        Ok(b) => b,
                        Err(e) => {
                            return ToolCallResult::error(format!(
                                "Invalid persona bundle file: {e}"
                            ))
                        }
                    }
                } else {
                    return ToolCallResult::error("Either 'bundle' or 'bundle_path' is required");
                };

                // Validate the untrusted bundle: reject blank ids/names, unsupported
                // versions, and path-only bundles that would read arbitrary local files
                // on the next export.
                let profile = match bundle.unpack_profile_for_import() {
                    Ok(p) => p,
                    Err(e) => return ToolCallResult::error(format!("Invalid persona bundle: {e}")),
                };
                if voxforge_engine::VoiceProfileStore::sanitize_id(&profile.id).is_none() {
                    return ToolCallResult::error(format!(
                        "Imported persona bundle id '{}' is not a valid, persistable profile id \
                         (must be 1-128 characters)",
                        profile.id
                    ));
                }

                let summary = serde_json::json!({
                    "status": "imported",
                    "profile_id": profile.id.clone(),
                    "name": profile.name.clone(),
                    "engine_id": profile.engine_id.clone(),
                    "language": profile.language.clone(),
                    "embedding_dim": profile.embedding.as_ref().map(|e| e.len()).unwrap_or(0),
                    "reference_audio_embedded": profile.reference_audio_base64.is_some(),
                });
                if let Err(e) = self.voice_profiles.insert_checked(profile).await {
                    return ToolCallResult::error(format!(
                        "Imported profile could not be persisted: {e}"
                    ));
                }
                ToolCallResult::json(&summary)
            }

            "bake_voice_pack" => {
                let profile_id = args
                    .get("profile_id")
                    .and_then(|p| p.as_str())
                    .unwrap_or("");
                if profile_id.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'profile_id' is required");
                }
                let profile = match self.voice_profiles.get(profile_id).await {
                    Some(p) => p,
                    None => {
                        return ToolCallResult::error(format!(
                            "Voice profile '{profile_id}' not found"
                        ))
                    }
                };
                let bundle = match voxforge_engine::PersonaBundle::from_profile_embedded(profile) {
                    Ok(b) => b,
                    Err(e) => {
                        return ToolCallResult::error(format!(
                            "Cannot bake profile '{profile_id}': {e}"
                        ))
                    }
                };
                let reference_audio = match bundle
                    .profile
                    .reference_audio_base64
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                {
                    Some(audio) => audio.to_string(),
                    None => {
                        return ToolCallResult::error(format!(
                            "Voice profile '{profile_id}' has no reference audio to bake"
                        ))
                    }
                };
                let assets = match self.model_catalog.pocket_multilingual_assets() {
                    Some(found) => voxforge_engine::PocketBakeAssets::new(
                        found.config_path,
                        found.weights_path,
                        found.tokenizer_path,
                    ),
                    None => {
                        return ToolCallResult::error(format!(
                            "Install the pinned '{}' model (config.yaml, model.safetensors, tokenizer.model) before baking a .voxpack",
                            voxforge_core::voxpack::POCKET_MULTILINGUAL_ENGINE_ID
                        ))
                    }
                };
                let created_by = Some("voxforge");
                let created_at = Some(chrono::Utc::now().to_rfc3339());
                let baked = match voxforge_engine::bake_pocket_voice_state(
                    &reference_audio,
                    &assets,
                    created_by,
                    created_at.as_deref(),
                    !cfg!(test),
                )
                .await
                {
                    Ok(baked) => baked,
                    Err(e) => return ToolCallResult::error(format!("Voice pack bake failed: {e}")),
                };
                let output_file = args
                    .get("output_file")
                    .and_then(|f| f.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty());
                if let Some(out_str) = output_file {
                    let out_path = match validate_safe_output_path(out_str) {
                        Ok(p) => p,
                        Err(e) => return ToolCallResult::error(e),
                    };
                    let state_bytes = baked.state_bytes.clone();
                    let reference_sha = baked.reference_sha256.clone();
                    let created_by_owned = created_by.map(ToString::to_string);
                    let created_at_owned = created_at.clone();
                    let write_path = out_path.clone();
                    let (manifest, pack) = match run_blocking(move || {
                        voxforge_core::voxpack::write_voice_pack_atomic(
                            &write_path,
                            &state_bytes,
                            &reference_sha,
                            created_by_owned.as_deref(),
                            created_at_owned.as_deref(),
                        )
                        .map_err(|e| format!("Failed writing .voxpack to {write_path:?}: {e}"))
                    })
                    .await
                    {
                        Ok(result) => result,
                        Err(e) => return ToolCallResult::error(e),
                    };
                    let manifest_value = serde_json::to_value(&manifest).unwrap_or_default();
                    ToolCallResult::json(&serde_json::json!({
                        "status": "baked",
                        "profile_id": profile_id,
                        "pack_sha256": voxforge_core::voxpack::sha256_hex(&pack),
                        "pack_bytes": pack.len(),
                        "reference_sha256": manifest.reference_sha256,
                        "state_sha256": manifest.state.sha256,
                        "state_size_bytes": manifest.state.size_bytes,
                        "tensor_count": manifest.state.tensor_count,
                        "sequence_length": baked.state_info.sequence_length,
                        "normalized_reference_bytes": baked.normalized_reference_wav.len(),
                        "manifest": manifest_value,
                        "output_file": out_path.to_string_lossy(),
                    }))
                } else {
                    let (manifest, pack) = match voxforge_core::voxpack::build_voice_pack(
                        &baked.state_bytes,
                        &baked.reference_sha256,
                        created_by,
                        created_at.as_deref(),
                    ) {
                        Ok(result) => result,
                        Err(e) => {
                            return ToolCallResult::error(format!(
                                "Voice pack validation failed: {e}"
                            ))
                        }
                    };
                    let manifest_value = serde_json::to_value(&manifest).unwrap_or_default();
                    ToolCallResult::json(&serde_json::json!({
                        "status": "baked",
                        "profile_id": profile_id,
                        "pack_sha256": voxforge_core::voxpack::sha256_hex(&pack),
                        "pack_bytes": pack.len(),
                        "reference_sha256": manifest.reference_sha256,
                        "state_sha256": manifest.state.sha256,
                        "state_size_bytes": manifest.state.size_bytes,
                        "tensor_count": manifest.state.tensor_count,
                        "sequence_length": baked.state_info.sequence_length,
                        "normalized_reference_bytes": baked.normalized_reference_wav.len(),
                        "manifest": manifest_value,
                        "pack_base64": voxforge_engine::base64::encode(&pack),
                    }))
                }
            }

            "transcribe_audio" => {
                let audio_raw = args.get("audio_base64").and_then(|a| a.as_str());
                let audio_path = args.get("audio_path").and_then(|p| p.as_str());
                let model = args.get("model").and_then(|m| m.as_str());
                let lang = args
                    .get("language")
                    .and_then(|l| l.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let prompt = args
                    .get("prompt")
                    .and_then(|p| p.as_str())
                    .map(|s| s.to_string());
                let temperature = args
                    .get("temperature")
                    .and_then(|t| t.as_f64())
                    .map(|t| t as f32);
                let resp_format = args
                    .get("response_format")
                    .and_then(|f| f.as_str())
                    .unwrap_or("json");

                if let Some(ref language) = lang {
                    if !voxforge_engine::qwen3::is_valid_language_code(language) {
                        return ToolCallResult::error(format!(
                            "Parameter 'language' ('{language}') must be a valid BCP-47 code (e.g. en-US, ml-IN) or AUTO"
                        ));
                    }
                }

                // Neural Whisper sidecar parity with the REST endpoint. Explicit
                // non-Whisper engine ids bypass the sidecar so `model` is honored.
                let sidecar_eligible = match model.map(str::trim).filter(|m| !m.is_empty()) {
                    None => true,
                    Some(m) => matches!(
                        m.to_ascii_lowercase().as_str(),
                        "whisper-base" | "whisper-small" | "neural-sidecar"
                    ),
                };
                if sidecar_eligible {
                    let sidecar_audio: Option<String> = if let Some(raw) = audio_raw {
                        (raw.len() <= 35 * 1024 * 1024).then(|| raw.to_string())
                    } else if let Some(path_str) = audio_path {
                        let path_owned = path_str.to_string();
                        run_blocking(move || {
                            let bytes = read_input_file_capped(&path_owned, 35 * 1024 * 1024)?;
                            Ok::<String, String>(voxforge_engine::base64::encode(&bytes))
                        })
                        .await
                        .ok()
                    } else {
                        None
                    };
                    if let Some(encoded) = sidecar_audio {
                        if let Some(neural) =
                            voxforge_engine::qwen3::transcribe_via_sidecar_detailed(
                                &encoded,
                                lang.as_deref(),
                            )
                            .await
                        {
                            let valid_text = if neural.valid {
                                neural.text.trim().to_string()
                            } else {
                                String::new()
                            };
                            let detected_language = neural
                                .detected_language
                                .as_deref()
                                .map(voxforge_engine::qwen3::normalize_detected_language_code);
                            if resp_format == "text" {
                                return ToolCallResult::text(valid_text);
                            }
                            if resp_format == "srt" || resp_format == "vtt" {
                                // Build timed segments so subtitle output from
                                // the sidecar carries real timestamps.
                                let mut result = voxforge_asr::TranscriptionResult {
                                    text: valid_text.clone(),
                                    task: "transcribe".to_string(),
                                    language: detected_language
                                        .clone()
                                        .unwrap_or_else(|| "und".to_string()),
                                    duration_seconds: neural.duration_seconds.unwrap_or(0.0),
                                    segments: Vec::new(),
                                    words: Vec::new(),
                                };
                                for (i, seg) in (if neural.valid {
                                    neural.segments.as_slice()
                                } else {
                                    &[]
                                })
                                .iter()
                                .enumerate()
                                {
                                    let start_ms =
                                        (seg.start_seconds.max(0.0) * 1000.0).round() as u64;
                                    let end_ms = (seg.end_seconds.max(seg.start_seconds) * 1000.0)
                                        .round()
                                        as u64;
                                    result.segments.push(voxforge_asr::TranscriptionSegment {
                                        id: i as u32,
                                        seek: start_ms as u32,
                                        start_ms,
                                        end_ms,
                                        text: seg.text.clone(),
                                        tokens: Vec::new(),
                                        temperature: 0.0,
                                        avg_logprob: 0.0,
                                        compression_ratio: 1.0,
                                        no_speech_prob: 0.0,
                                        speaker: None,
                                        words: Vec::new(),
                                    });
                                }
                                if result.segments.is_empty() && !result.text.is_empty() {
                                    result.segments.push(voxforge_asr::TranscriptionSegment {
                                        id: 0,
                                        seek: 0,
                                        start_ms: 0,
                                        end_ms: (result.duration_seconds.max(0.0) * 1000.0)
                                            .round()
                                            .max(50.0)
                                            as u64,
                                        text: result.text.clone(),
                                        tokens: Vec::new(),
                                        temperature: 0.0,
                                        avg_logprob: 0.0,
                                        compression_ratio: 1.0,
                                        no_speech_prob: 0.0,
                                        speaker: None,
                                        words: Vec::new(),
                                    });
                                }
                                let body = if resp_format == "srt" {
                                    result.to_srt()
                                } else {
                                    result.to_vtt()
                                };
                                return ToolCallResult::text(body);
                            }
                            if resp_format == "verbose_json" {
                                return ToolCallResult::json(&serde_json::json!({
                                    "text": valid_text,
                                    "task": "transcribe",
                                    "language": detected_language,
                                    "duration": neural.duration_seconds.unwrap_or(0.0),
                                    "segments": (if neural.valid { neural.segments.as_slice() } else { &[] }).iter().enumerate().map(|(i, s)| serde_json::json!({
                                        "id": i,
                                        "start": s.start_seconds,
                                        "end": s.end_seconds,
                                        "text": s.text,
                                    })).collect::<Vec<_>>(),
                                    "source": "neural-sidecar",
                                }));
                            }
                            return ToolCallResult::json(&serde_json::json!({
                                "text": valid_text,
                                "language": detected_language,
                                "language_probability": neural.language_probability,
                                "source": "neural-sidecar",
                            }));
                        }
                    }
                }

                let audio_raw_owned = audio_raw.map(|s| s.to_string());
                let audio_path_owned = audio_path.map(|s| s.to_string());
                // File IO, ffmpeg extraction and WAV decoding are all blocking; run
                // them on the blocking pool rather than stalling the async runtime.
                let decode_result =
                    tokio::task::spawn_blocking(move || -> Result<(Vec<i16>, u32), String> {
                        if let Some(path_str) = audio_path_owned {
                            let safe_path = validate_safe_input_path(&path_str)?;
                            if !safe_path.exists() {
                                return Err(format!("Audio file does not exist: {:?}", safe_path));
                            }
                            let ext = safe_path
                                .extension()
                                .and_then(|e| e.to_str())
                                .unwrap_or("")
                                .to_lowercase();
                            if ext == "mp4" || ext == "mkv" || ext == "mov" || ext == "webm" {
                                MediaProcessor::extract_audio_to_pcm(&safe_path, 16000)
                                    .map(|(samples, sr, _)| (samples, sr))
                                    .map_err(|e| {
                                        format!(
                                            "Failed extracting audio from video {:?}: {e}",
                                            safe_path
                                        )
                                    })
                            } else {
                                let bytes =
                                    read_validated_file_capped(&safe_path, 35 * 1024 * 1024)?;
                                WavEncoder::decode_wav_to_mono_pcm16(&bytes)
                                    .map_err(|e| format!("WAV decode error: {e}"))
                            }
                        } else if let Some(raw) = audio_raw_owned {
                            let bytes = safe_decode_audio_bytes(&raw)?;
                            decode_wav_or_raw_pcm_mono(&bytes, 16000)
                        } else {
                            Err("Either 'audio_path' or 'audio_base64' is required".to_string())
                        }
                    })
                    .await;

                let (pcm, sample_rate) = match decode_result {
                    Ok(Ok(pair)) => pair,
                    Ok(Err(msg)) => return ToolCallResult::error(msg),
                    Err(join_err) => {
                        return ToolCallResult::error(format!(
                            "Audio decode task failed: {join_err}"
                        ))
                    }
                };

                let engine = if let Some(m) = model {
                    self.asr_registry.get(m).await
                } else {
                    self.asr_registry.default_engine().await
                };

                let engine = match engine {
                    Some(e) => e,
                    None => return ToolCallResult::error("No ASR engine found"),
                };

                let opts = TranscriptionOptions {
                    language: lang,
                    temperature,
                    prompt,
                    word_timestamps: resp_format == "srt"
                        || resp_format == "vtt"
                        || resp_format == "json",
                    response_format: resp_format.to_string(),
                };

                match engine.transcribe(&pcm, sample_rate, &opts).await {
                    Ok(res) => {
                        if resp_format == "srt" {
                            ToolCallResult::text(res.to_srt())
                        } else if resp_format == "vtt" {
                            ToolCallResult::text(res.to_vtt())
                        } else if resp_format == "text" {
                            ToolCallResult::text(res.text)
                        } else {
                            ToolCallResult::json(&res)
                        }
                    }
                    Err(e) => ToolCallResult::error(format!("Transcription failed: {e}")),
                }
            }

            "speech_to_speech" => {
                let source_path = args.get("source_audio_path").and_then(|p| p.as_str());
                let source_b64 = args.get("source_audio_base64").and_then(|b| b.as_str());
                let target_voice = args
                    .get("target_voice")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let speed = args.get("speed").and_then(|s| s.as_f64()).unwrap_or(1.0) as f32;
                let s2s_instruct = args
                    .get("instruct")
                    .and_then(|i| i.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let output_file = args.get("output_file").and_then(|f| f.as_str());
                let output_mode = args.get("output_mode").and_then(|m| m.as_str());

                let requested_language = args
                    .get("language")
                    .and_then(|l| l.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                    .map(str::to_string);
                if let Some(ref lang) = requested_language {
                    if !voxforge_engine::qwen3::is_valid_language_code(lang) {
                        return ToolCallResult::error(format!(
                            "Parameter 'language' ('{lang}') must be a valid BCP-47 code (e.g. en-US, ml-IN) or AUTO"
                        ));
                    }
                }

                if target_voice.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'target_voice' is required");
                }

                // Prepare raw audio bytes for the neural sidecar before the
                // blocking WAV decode consumes the owned copies.
                let sidecar_audio: Option<String> = if let Some(raw) = source_b64 {
                    (raw.len() <= 35 * 1024 * 1024).then(|| raw.to_string())
                } else if let Some(path_str) = source_path {
                    let path_owned = path_str.to_string();
                    run_blocking(move || {
                        let bytes = read_input_file_capped(&path_owned, 35 * 1024 * 1024)?;
                        Ok::<String, String>(voxforge_engine::base64::encode(&bytes))
                    })
                    .await
                    .ok()
                } else {
                    None
                };

                let is_file_mode = output_mode == Some("file")
                    || std::env::var("VOXFORGE_MCP_OUTPUT_MODE")
                        .map(|v| v.eq_ignore_ascii_case("files") || v.eq_ignore_ascii_case("file"))
                        .unwrap_or(false);

                let safe_out_path = if let Some(out_str) = output_file {
                    match validate_safe_output_path(out_str) {
                        Ok(p) => Some(p),
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else if is_file_mode {
                    let temp_dir = std::env::temp_dir().join("voxforge_takes");
                    let _ = std::fs::create_dir_all(&temp_dir);
                    Some(temp_dir.join(format!("s2s_{}.wav", uuid::Uuid::new_v4().simple())))
                } else {
                    None
                };

                let (pcm, sample_rate) = if let Some(path_str) = source_path {
                    let safe_path = match validate_safe_input_path(path_str) {
                        Ok(p) => p,
                        Err(e) => return ToolCallResult::error(e),
                    };
                    match run_blocking(move || {
                        let bytes = read_validated_file_capped(&safe_path, 35 * 1024 * 1024)?;
                        decode_source_audio_for_conversion(&bytes)
                    })
                    .await
                    {
                        Ok(v) => v,
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else if let Some(b64) = source_b64 {
                    let bytes = match safe_decode_audio_bytes(b64) {
                        Ok(b) => b,
                        Err(e) => return ToolCallResult::error(e),
                    };
                    match run_blocking(move || decode_source_audio_for_conversion(&bytes)).await {
                        Ok(v) => v,
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else {
                    return ToolCallResult::error(
                        "Either 'source_audio_path' or 'source_audio_base64' is required",
                    );
                };

                // Step 1: Transcribe source audio (neural sidecar first, registry
                // fallback) and keep the language detected from the source.
                let asr_model = args.get("asr_model").and_then(|m| m.as_str());
                let sidecar_eligible = match asr_model.map(str::trim).filter(|m| !m.is_empty()) {
                    None => true,
                    Some(m) => matches!(
                        m.to_ascii_lowercase().as_str(),
                        "whisper-base" | "whisper-small" | "neural-sidecar"
                    ),
                };
                let mut text: Option<String> = None;
                let mut detected_language: Option<String> = None;
                if sidecar_eligible {
                    if let Some(ref encoded) = sidecar_audio {
                        if let Some(neural) =
                            voxforge_engine::qwen3::transcribe_via_sidecar_detailed(
                                encoded,
                                requested_language.as_deref(),
                            )
                            .await
                        {
                            detected_language = neural
                                .detected_language
                                .as_deref()
                                .map(voxforge_engine::qwen3::normalize_detected_language_code);
                            if neural.valid && !neural.text.trim().is_empty() {
                                text = Some(neural.text.trim().to_string());
                            }
                        }
                    }
                }
                if text.is_none() {
                    let asr_engine = if let Some(model_id) = asr_model {
                        match self.asr_registry.get(model_id).await {
                            Some(e) => e,
                            None => {
                                return ToolCallResult::error(format!(
                                    "ASR engine '{model_id}' not found in registry"
                                ))
                            }
                        }
                    } else {
                        match self.asr_registry.default_engine().await {
                            Some(e) => e,
                            None => {
                                return ToolCallResult::error("No default ASR engine available")
                            }
                        }
                    };
                    let asr_opts = TranscriptionOptions {
                        language: requested_language.clone(),
                        ..TranscriptionOptions::default()
                    };
                    let transcription = match asr_engine
                        .transcribe(&pcm, sample_rate, &asr_opts)
                        .await
                    {
                        Ok(t) => t,
                        Err(e) => {
                            return ToolCallResult::error(format!("ASR transcription failed: {e}"))
                        }
                    };
                    if detected_language.is_none() {
                        let engine_lang = transcription.language.trim();
                        if !engine_lang.is_empty() && !engine_lang.eq_ignore_ascii_case("und") {
                            detected_language =
                                Some(voxforge_engine::qwen3::normalize_detected_language_code(
                                    engine_lang,
                                ));
                        }
                    }
                    text = Some(transcription.text);
                }
                let source_text = text.unwrap_or_default();
                if source_text.trim().is_empty() {
                    return ToolCallResult::error(
                        "Source audio contains no discernible speech to convert",
                    );
                }

                // Step 2: Synthesize transcribed speech in target voice (cloned
                // profile first when its engine supports cloning, else registry).
                let mut target_name = String::new();
                let mut synth_pcm: Vec<i16> = Vec::new();
                let mut synth_rate = 24000u32;
                let mut synth_meta = ClonedSynthesisMeta::default();
                if let Some(profile) = self.voice_profiles.get(target_voice).await {
                    if let Some(engine) = self
                        .engine_registry
                        .get(&profile.engine_id)
                        .await
                        .filter(|e| e.supports_cloning())
                    {
                        let profile_lang = profile.language.trim();
                        let profile_lang_opt = (!profile_lang.is_empty()
                            && !profile_lang.eq_ignore_ascii_case("AUTO"))
                        .then_some(profile_lang);
                        let target_lang = requested_language
                            .as_deref()
                            .or(detected_language.as_deref())
                            .or(profile_lang_opt);
                        let pron_lang = voxforge_engine::qwen3::resolve_pronunciation_language(
                            target_lang,
                            &source_text,
                        );
                        let cloned_req = ClonedSynthesisRequest {
                            text: self
                                .pronunciation
                                .process_with_language(&source_text, pron_lang.as_deref()),
                            profile: profile.clone(),
                            speed,
                            pitch: 0.0,
                            format: AudioContainerFormat::Wav,
                            language: requested_language.clone().or(detected_language.clone()),
                            instruct: s2s_instruct.clone(),
                            num_step: None,
                            seed: None,
                            precision: None,
                            preprocess_prompt: None,
                            split_sentences: None,
                            sentence_pause_ms: None,
                            isolate_vocals: None,
                            mastering: None,
                            mastering_profile: None,
                            allow_tone_match: args
                                .get("allow_tone_match")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false),
                        };
                        match engine.synthesize_cloned_hq_with_meta(&cloned_req).await {
                            Ok((chunk, _, meta)) => {
                                target_name = profile.name.clone();
                                synth_pcm = chunk.pcm_data;
                                synth_rate = chunk.sample_rate;
                                synth_meta = meta;
                            }
                            Err(e) => {
                                return ToolCallResult::error(format!(
                                    "Target synthesis failed: {e}"
                                ))
                            }
                        }
                    }
                }
                if synth_pcm.is_empty() {
                    let (engine, voice_info) =
                        match self.engine_registry.resolve_voice(target_voice).await {
                            Ok(res) => res,
                            Err(e) => {
                                return ToolCallResult::error(format!("Target voice error: {e}"))
                            }
                        };
                    let voice_lang = voice_info.language.trim();
                    let voice_lang_opt = (!voice_lang.is_empty()
                        && !voice_lang.eq_ignore_ascii_case("AUTO"))
                    .then_some(voice_lang);
                    let stripped = voxforge_audio::strip_paralinguistic_tags(&source_text);
                    let tag_only = stripped.is_empty()
                        && voxforge_audio::has_paralinguistic_tags(&source_text);
                    let spoken_text = if stripped.is_empty() && !tag_only {
                        source_text.as_str()
                    } else {
                        stripped.as_str()
                    };
                    let eff_lang = voxforge_engine::qwen3::resolve_pronunciation_language(
                        requested_language
                            .as_deref()
                            .or(detected_language.as_deref())
                            .or(voice_lang_opt),
                        spoken_text,
                    );
                    let rate_scale = s2s_instruct
                        .as_deref()
                        .map(|ins| {
                            voxforge_audio::InstructModulation::from_str_opt(Some(ins)).rate_scale
                        })
                        .unwrap_or(1.0);
                    let mut chunk = if tag_only {
                        voxforge_core::models::AudioChunk {
                            pcm_data: Vec::new(),
                            sample_rate: voice_info.sample_rate_hz.max(8_000),
                            channels: 1,
                            is_final: true,
                        }
                    } else {
                        let synth_req = SynthesisRequest {
                            text: self
                                .pronunciation
                                .process_with_language(spoken_text, eff_lang.as_deref()),
                            voice_id: voice_info.id.clone(),
                            speed: (speed * rate_scale).clamp(0.25, 4.0),
                            pitch: 0.0,
                            format: AudioContainerFormat::Wav,
                        };
                        match engine.synthesize(&synth_req).await {
                            Ok(c) => c,
                            Err(e) => {
                                return ToolCallResult::error(format!(
                                    "Target synthesis failed: {e}"
                                ))
                            }
                        }
                    };
                    if let Some(ins) = s2s_instruct.as_deref() {
                        if !chunk.pcm_data.is_empty() {
                            voxforge_audio::apply_instruct_style(
                                &mut chunk.pcm_data,
                                chunk.sample_rate,
                                ins,
                            );
                        }
                    }
                    voxforge_audio::apply_paralinguistic_effects(
                        &mut chunk.pcm_data,
                        chunk.sample_rate,
                        &source_text,
                    );
                    target_name = voice_info.name.clone();
                    synth_pcm = chunk.pcm_data;
                    synth_rate = chunk.sample_rate;
                }

                let wav_bytes = match WavEncoder::encode_pcm16_to_wav(&synth_pcm, synth_rate, 1) {
                    Ok(b) => b,
                    Err(e) => return ToolCallResult::error(e.to_string()),
                };

                let duration = synth_pcm.len() as f32 / synth_rate.max(1) as f32;

                if let Some(ref out_path) = safe_out_path {
                    let write_path = out_path.clone();
                    let write_bytes = wav_bytes.clone();
                    if let Err(e) = run_blocking(move || {
                        std::fs::write(&write_path, &write_bytes)
                            .map_err(|e| format!("Failed saving audio: {e}"))
                    })
                    .await
                    {
                        return ToolCallResult::error(e);
                    }
                    let mut payload = serde_json::json!({
                        "status": "success",
                        "transcribed_text": source_text,
                        "detected_language": detected_language,
                        "target_voice": target_name,
                        "duration_seconds": duration,
                        "output_file": out_path.to_string_lossy(),
                        "size_bytes": wav_bytes.len()
                    });
                    attach_synthesis_meta(&mut payload, &synth_meta);
                    return ToolCallResult::json(&payload);
                }

                let mut payload = serde_json::json!({
                    "status": "success",
                    "transcribed_text": source_text,
                    "detected_language": detected_language,
                    "target_voice": target_name,
                    "duration_seconds": duration,
                    "audio_wav_hex": hex::encode(&wav_bytes)
                });
                attach_synthesis_meta(&mut payload, &synth_meta);
                ToolCallResult::json(&payload)
            }

            "execute_pipeline" => {
                let template_type = args
                    .get("template")
                    .and_then(|t| t.as_str())
                    .unwrap_or("video_dubbing");
                let title = args
                    .get("title")
                    .and_then(|t| t.as_str())
                    .unwrap_or("Production Pipeline");
                let voice = args
                    .get("voice")
                    .and_then(|v| v.as_str())
                    .unwrap_or("mock-en-male");
                let input_text = args
                    .get("input_text")
                    .and_then(|t| t.as_str())
                    .map(|s| s.to_string());
                if let Some(text) = input_text.as_deref() {
                    if text.len() > 50_000 {
                        return ToolCallResult::error(
                            "The 'input_text' parameter cannot exceed 50,000 characters",
                        );
                    }
                }
                let output_file = args.get("output_file").and_then(|f| f.as_str());
                let output_mode = args.get("output_mode").and_then(|m| m.as_str());

                let is_file_mode = output_mode == Some("file")
                    || std::env::var("VOXFORGE_MCP_OUTPUT_MODE")
                        .map(|v| v.eq_ignore_ascii_case("files") || v.eq_ignore_ascii_case("file"))
                        .unwrap_or(false);

                let safe_out_path = if let Some(out_str) = output_file {
                    match validate_safe_output_path(out_str) {
                        Ok(p) => Some(p),
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else if is_file_mode {
                    let temp_dir = std::env::temp_dir().join("voxforge_takes");
                    let _ = std::fs::create_dir_all(&temp_dir);
                    Some(temp_dir.join(format!("pipeline_{}.wav", uuid::Uuid::new_v4().simple())))
                } else {
                    None
                };

                // Accept an arbitrary Canvas DAG when `pipeline` is supplied;
                // otherwise fall back to a built-in template.
                let pipeline = match args.get("pipeline") {
                    Some(value) if !value.is_null() => {
                        let parsed = match value {
                            serde_json::Value::String(raw) => {
                                serde_json::from_str::<PipelineDefinition>(raw)
                            }
                            other => <PipelineDefinition as serde::Deserialize>::deserialize(other),
                        };
                        match parsed {
                            Ok(pipeline) => pipeline,
                            Err(e) => {
                                return ToolCallResult::error(format!(
                                    "Invalid 'pipeline' definition: {e}"
                                ))
                            }
                        }
                    }
                    _ => match template_type {
                        "audiobook" => PipelineTemplates::audiobook(title, voice),
                        _ => PipelineTemplates::video_dubbing(title, voice),
                    },
                };
                if let Err(e) = GraphValidator::topological_sort(&pipeline) {
                    return ToolCallResult::error(format!("Invalid pipeline: {e}"));
                }

                let decode_audio_arg = |key: &str| -> Result<Option<(Vec<i16>, u32)>, String> {
                    let Some(raw) = args
                        .get(key)
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        return Ok(None);
                    };
                    let bytes = safe_decode_audio_bytes(raw)?;
                    decode_wav_or_raw_pcm_mono(&bytes, 24000).map(Some)
                };
                let input_audio = match decode_audio_arg("input_audio_base64") {
                    Ok(v) => v,
                    Err(e) => {
                        return ToolCallResult::error(format!("Invalid 'input_audio_base64': {e}"))
                    }
                };
                let background_audio =
                    if pipeline.nodes.iter().any(|node| {
                        matches!(node.node_type, voxforge_core::models::NodeType::AudioMux)
                    }) {
                        match decode_audio_arg("background_audio_base64") {
                            Ok(v) => v,
                            Err(e) => {
                                return ToolCallResult::error(format!(
                                    "Invalid 'background_audio_base64': {e}"
                                ))
                            }
                        }
                    } else {
                        None
                    };

                let exec_started = std::time::Instant::now();
                match self
                    .pipeline_executor
                    .execute_detailed_with_audio(
                        &pipeline,
                        input_text,
                        input_audio,
                        background_audio,
                    )
                    .await
                {
                    Ok(output) => {
                        let total_ms = exec_started.elapsed().as_millis() as u64;
                        let wav_bytes = output.wav_bytes;
                        let stages: Vec<serde_json::Value> = output
                            .stages
                            .iter()
                            .map(|stage| {
                                serde_json::json!({
                                    "node_id": stage.node_id,
                                    "latency_ms": stage.latency_ms,
                                    "output": stage.output,
                                })
                            })
                            .collect();
                        if let Some(ref out_path) = safe_out_path {
                            if let Err(e) =
                                write_file_blocking(out_path.clone(), wav_bytes.clone()).await
                            {
                                return ToolCallResult::error(e);
                            }
                            return ToolCallResult::json(&serde_json::json!({
                                "status": "success",
                                "pipeline_id": pipeline.id,
                                "pipeline_name": pipeline.name,
                                "node_count": pipeline.nodes.len(),
                                "output_file": out_path.to_string_lossy(),
                                "output_size_bytes": wav_bytes.len(),
                                "total_ms": total_ms,
                                "stages": stages
                            }));
                        }
                        ToolCallResult::json(&serde_json::json!({
                            "status": "success",
                            "pipeline_id": pipeline.id,
                            "pipeline_name": pipeline.name,
                            "node_count": pipeline.nodes.len(),
                            "output_size_bytes": wav_bytes.len(),
                            "total_ms": total_ms,
                            "stages": stages,
                            "output_wav_hex": hex::encode(wav_bytes)
                        }))
                    }
                    Err(e) => ToolCallResult::error(format!("Pipeline execution error: {e}")),
                }
            }

            "manage_pronunciation" => {
                let action = args.get("action").and_then(|a| a.as_str()).unwrap_or("");
                let term = args.get("term").and_then(|t| t.as_str()).unwrap_or("");
                let replacement = args
                    .get("replacement")
                    .and_then(|r| r.as_str())
                    .unwrap_or("");
                let text = args.get("text").and_then(|t| t.as_str()).unwrap_or("");
                let note = args
                    .get("note")
                    .and_then(|n| n.as_str())
                    .map(|s| s.to_string());

                match action {
                    "list" => {
                        let entries = self.pronunciation.dictionary().list();
                        ToolCallResult::json(&serde_json::json!({
                            "count": entries.len(),
                            "entries": entries
                        }))
                    }
                    "add" => {
                        if term.trim().is_empty() {
                            return ToolCallResult::error("The 'term' field must not be empty");
                        }
                        if term.len() > 250 {
                            return ToolCallResult::error(
                                "The 'term' field cannot exceed 250 characters",
                            );
                        }
                        if replacement.trim().is_empty() {
                            return ToolCallResult::error(
                                "The 'replacement' field must not be empty",
                            );
                        }
                        if replacement.len() > 1000 {
                            return ToolCallResult::error(
                                "The 'replacement' field cannot exceed 1000 characters",
                            );
                        }
                        if let Some(ref n) = note {
                            if n.len() > 1000 {
                                return ToolCallResult::error(
                                    "The 'note' field cannot exceed 1000 characters",
                                );
                            }
                        }
                        let entry = DictionaryEntry {
                            term: term.to_string(),
                            replacement: replacement.to_string(),
                            note,
                        };
                        let previous = self.pronunciation.dictionary().upsert(entry.clone());
                        let status = if previous.is_some() {
                            "updated"
                        } else {
                            "added"
                        };
                        ToolCallResult::json(&serde_json::json!({
                            "status": status,
                            "term": entry.term,
                            "replacement": entry.replacement,
                            "note": entry.note
                        }))
                    }
                    "remove" => {
                        if term.trim().is_empty() {
                            return ToolCallResult::error("'term' is required for remove");
                        }
                        let deleted = self.pronunciation.dictionary().remove(term).is_some();
                        if !deleted {
                            return ToolCallResult::error(format!(
                                "Term '{term}' not found in pronunciation dictionary"
                            ));
                        }
                        ToolCallResult::json(&serde_json::json!({
                            "status": "removed",
                            "term": term
                        }))
                    }
                    "apply" => {
                        let original = if text.chars().count() > 50_000 {
                            text.chars().take(50_000).collect::<String>()
                        } else {
                            text.to_string()
                        };
                        let (processed, replacements_count) =
                            self.pronunciation.dictionary().apply_with_count(&original);
                        ToolCallResult::json(&serde_json::json!({
                            "original": original,
                            "processed": processed,
                            "normalized": processed,
                            "replacements_count": replacements_count
                        }))
                    }
                    "import" => {
                        let format_str =
                            args.get("format").and_then(|f| f.as_str()).unwrap_or("pls");
                        let format = match LexiconFormat::parse(format_str) {
                            Ok(f) => f,
                            Err(detail) => return ToolCallResult::error(detail),
                        };
                        let content = args.get("content").and_then(|c| c.as_str()).unwrap_or("");
                        let parsed = match format {
                            LexiconFormat::Pls => voxforge_pronunciation::parse_pls(content),
                            LexiconFormat::Json => voxforge_pronunciation::parse_json(content),
                        };
                        let entries = match parsed {
                            Ok(entries) => entries,
                            Err(detail) => return ToolCallResult::error(detail),
                        };
                        let replace = args
                            .get("replace")
                            .and_then(|r| r.as_bool())
                            .unwrap_or(false);
                        let imported = entries.len();
                        if replace {
                            self.pronunciation.dictionary().replace_all(entries);
                        } else {
                            for entry in entries {
                                self.pronunciation.dictionary().upsert(entry);
                            }
                        }
                        let total_entries = self.pronunciation.dictionary().list().len();
                        ToolCallResult::json(&serde_json::json!({
                            "imported": imported,
                            "total_entries": total_entries,
                            "format": format.as_str(),
                            "replaced": replace
                        }))
                    }
                    "export" => {
                        let format_str =
                            args.get("format").and_then(|f| f.as_str()).unwrap_or("pls");
                        let format = match LexiconFormat::parse(format_str) {
                            Ok(f) => f,
                            Err(detail) => return ToolCallResult::error(detail),
                        };
                        let entries = self.pronunciation.dictionary().list();
                        let lang = args.get("lang").and_then(|l| l.as_str()).unwrap_or("en-US");
                        let content = match format {
                            LexiconFormat::Pls => voxforge_pronunciation::to_pls(&entries, lang),
                            LexiconFormat::Json => match serde_json::to_string_pretty(&entries) {
                                Ok(json) => json,
                                Err(err) => return ToolCallResult::error(err.to_string()),
                            },
                        };
                        ToolCallResult::json(&serde_json::json!({
                            "format": format.as_str(),
                            "lang": if matches!(format, LexiconFormat::Pls) { Some(lang) } else { None },
                            "mime_type": format.mime_type(),
                            "content": content
                        }))
                    }
                    other => {
                        ToolCallResult::error(format!("Unknown pronunciation action '{other}'"))
                    }
                }
            }

            "refine_text" => {
                let text = args.get("text").and_then(|t| t.as_str()).unwrap_or("");
                let strip_fillers = args
                    .get("strip_fillers")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(true);
                let strip_hallucinations = args
                    .get("strip_hallucinations")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(true);
                let language = args
                    .get("language")
                    .and_then(|l| l.as_str())
                    .map(str::trim)
                    .filter(|l| !l.is_empty() && !l.eq_ignore_ascii_case("AUTO"));
                let english_or_unspecified = language
                    .map(|l| l.to_ascii_lowercase().starts_with("en"))
                    .unwrap_or(true);

                if text.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'text' cannot be empty");
                }

                let mut refined = text.to_string();
                let mut fillers_count = 0;
                let mut loops_count = 0;

                if strip_fillers && english_or_unspecified {
                    if let Ok(re) = regex::Regex::new(
                        r"(?i)\b(um|uh|er|ah|like|you know|sort of|kind of|i mean|basically|actually)\b[,.]?",
                    ) {
                        fillers_count = re.find_iter(&refined).count();
                        refined = re.replace_all(&refined, "").to_string();
                    }
                }

                if strip_hallucinations {
                    let words: Vec<&str> = refined.split_whitespace().collect();
                    let mut cleaned_words = Vec::new();
                    let mut i = 0;
                    while i < words.len() {
                        let mut run_len = 1;
                        while i + run_len < words.len()
                            && words[i].eq_ignore_ascii_case(words[i + run_len])
                        {
                            run_len += 1;
                        }
                        if run_len > 2 {
                            loops_count += run_len - 1;
                            cleaned_words.push(words[i]);
                            i += run_len;
                        } else {
                            cleaned_words.push(words[i]);
                            i += 1;
                        }
                    }
                    refined = cleaned_words.join(" ");
                }

                ToolCallResult::json(&serde_json::json!({
                    "original_text": text,
                    "refined_text": refined.trim(),
                    "fillers_removed": fillers_count,
                    "hallucination_loops_removed": loops_count
                }))
            }

            "embed_watermark" => {
                let audio_b64 = args.get("audio_base64").and_then(|b| b.as_str());
                let audio_path = args.get("audio_path").and_then(|p| p.as_str());
                let payload = match args.get("payload").and_then(|p| p.as_u64()) {
                    Some(v) if v <= u16::MAX as u64 => v as u16,
                    Some(v) => {
                        return ToolCallResult::error(format!(
                            "Parameter 'payload' must be between 0 and {} (received {v})",
                            u16::MAX
                        ))
                    }
                    None => DEFAULT_SIGNATURE_PAYLOAD,
                };
                let output_file = args.get("output_file").and_then(|f| f.as_str());
                let output_mode = args.get("output_mode").and_then(|m| m.as_str());

                let is_file_mode = output_mode == Some("file")
                    || std::env::var("VOXFORGE_MCP_OUTPUT_MODE")
                        .map(|v| v.eq_ignore_ascii_case("files") || v.eq_ignore_ascii_case("file"))
                        .unwrap_or(false);

                let safe_out_path = if let Some(out_str) = output_file {
                    match validate_safe_output_path(out_str) {
                        Ok(p) => Some(p),
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else if is_file_mode {
                    let temp_dir = std::env::temp_dir().join("voxforge_takes");
                    let _ = std::fs::create_dir_all(&temp_dir);
                    Some(temp_dir.join(format!("watermark_{}.wav", uuid::Uuid::new_v4().simple())))
                } else {
                    None
                };

                let wav_bytes = if let Some(path_str) = audio_path {
                    let safe_path = match validate_safe_input_path(path_str) {
                        Ok(p) => p,
                        Err(e) => return ToolCallResult::error(e),
                    };
                    match run_blocking(move || {
                        read_validated_file_capped(&safe_path, 35 * 1024 * 1024)
                    })
                    .await
                    {
                        Ok(b) => b,
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else if let Some(b64) = audio_b64 {
                    match safe_decode_audio_bytes(b64) {
                        Ok(b) => b,
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else {
                    return ToolCallResult::error(
                        "Either 'audio_path' or 'audio_base64' is required",
                    );
                };

                // WAV decode, watermark embedding, and re-encode are CPU-bound.
                let (watermarked_wav, sample_count, sample_rate, repetitions) =
                    match run_blocking(move || {
                        let (mut pcm16, sample_rate, channels) =
                            WavEncoder::decode_wav_to_pcm16(&wav_bytes)
                                .map_err(|e| format!("WAV decode error: {e}"))?;
                        let wm = AudioWatermark::new(sample_rate);
                        let mut f32_samples: Vec<f32> =
                            pcm16.iter().map(|&s| s as f32 / 32768.0).collect();
                        let repetitions = wm.embed(&mut f32_samples, payload);
                        for (dst, src) in pcm16.iter_mut().zip(f32_samples.iter()) {
                            *dst = (src.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                        }
                        let wav = WavEncoder::encode_pcm16_to_wav(&pcm16, sample_rate, channels)
                            .map_err(|e| format!("WAV encode error: {e}"))?;
                        Ok((wav, pcm16.len(), sample_rate, repetitions))
                    })
                    .await
                    {
                        Ok(v) => v,
                        Err(e) => return ToolCallResult::error(e),
                    };

                let duration = sample_count as f32 / sample_rate as f32;

                if let Some(ref out_path) = safe_out_path {
                    let write_path = out_path.clone();
                    let write_bytes = watermarked_wav.clone();
                    if let Err(e) = run_blocking(move || {
                        std::fs::write(&write_path, &write_bytes)
                            .map_err(|e| format!("Save error: {e}"))
                    })
                    .await
                    {
                        return ToolCallResult::error(e);
                    }
                    return ToolCallResult::json(&serde_json::json!({
                        "status": "watermarked",
                        "payload": payload,
                        "repetitions": repetitions,
                        "duration_seconds": duration,
                        "output_file": out_path.to_string_lossy(),
                        "size_bytes": watermarked_wav.len()
                    }));
                }

                ToolCallResult::json(&serde_json::json!({
                    "status": "watermarked",
                    "payload": payload,
                    "repetitions": repetitions,
                    "duration_seconds": duration,
                    "audio_wav_hex": hex::encode(&watermarked_wav)
                }))
            }

            "verify_watermark" => {
                let audio_b64 = args.get("audio_base64").and_then(|b| b.as_str());
                let audio_path = args.get("audio_path").and_then(|p| p.as_str());

                let wav_bytes = if let Some(path_str) = audio_path {
                    let safe_path = match validate_safe_input_path(path_str) {
                        Ok(p) => p,
                        Err(e) => return ToolCallResult::error(e),
                    };
                    match run_blocking(move || {
                        read_validated_file_capped(&safe_path, 35 * 1024 * 1024)
                    })
                    .await
                    {
                        Ok(b) => b,
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else if let Some(b64) = audio_b64 {
                    match safe_decode_audio_bytes(b64) {
                        Ok(b) => b,
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else {
                    return ToolCallResult::error(
                        "Either 'audio_path' or 'audio_base64' is required",
                    );
                };

                let detection = match run_blocking(move || {
                    let (pcm16, sample_rate, _) = WavEncoder::decode_wav_to_pcm16(&wav_bytes)
                        .map_err(|e| format!("WAV decode error: {e}"))?;
                    let f32_samples: Vec<f32> = pcm16.iter().map(|&s| s as f32 / 32768.0).collect();
                    let wm = AudioWatermark::new(sample_rate);
                    Ok(wm.detect(&f32_samples))
                })
                .await
                {
                    Ok(v) => v,
                    Err(e) => return ToolCallResult::error(e),
                };

                ToolCallResult::json(&serde_json::json!({
                    "is_detected": detection.is_detected,
                    "payload": detection.payload,
                    "payload_hex": detection.payload.map(|p| format!("0x{:04X}", p)),
                    "confidence": detection.confidence,
                    "signature_match": detection.signature_match
                }))
            }

            "list_voices" => {
                let language_filter = args
                    .get("language")
                    .and_then(|l| l.as_str())
                    .map(|l| l.trim().to_ascii_lowercase())
                    .filter(|l| !l.is_empty());

                let matches_language = |code: &str| -> bool {
                    match &language_filter {
                        None => true,
                        Some(filter) => {
                            let code = code.to_ascii_lowercase();
                            code == *filter || code.starts_with(&format!("{filter}-"))
                        }
                    }
                };

                let mut all_voices = Vec::new();
                let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

                let voices = match self.engine_registry.list_all_voices().await {
                    Ok(v) => v,
                    Err(e) => {
                        return ToolCallResult::error(format!(
                            "Failed to enumerate engine voices: {e}"
                        ))
                    }
                };
                for v in voices {
                    if !matches_language(&v.language) {
                        continue;
                    }
                    let is_cloned = v.tags.iter().any(|t| t == "cloned" || t == "custom");
                    seen.insert(v.id.clone());
                    all_voices.push(serde_json::json!({
                        "id": v.id,
                        "name": v.name,
                        "engine": v.engine_id,
                        "language": v.language,
                        "gender": format!("{:?}", v.gender).to_lowercase(),
                        "is_cloned": is_cloned
                    }));
                }

                let profiles = self.voice_profiles.list().await;
                for p in profiles {
                    if !matches_language(&p.language) {
                        continue;
                    }
                    // Skip profiles the engines already listed, so a clone is not
                    // returned twice.
                    if !seen.insert(p.id.clone()) {
                        continue;
                    }
                    all_voices.push(serde_json::json!({
                        "id": p.id,
                        "name": p.name,
                        "engine": p.engine_id,
                        "language": p.language,
                        "gender": p.gender.map(|g| format!("{:?}", g).to_lowercase()).unwrap_or_else(|| "unknown".to_string()),
                        "is_cloned": true
                    }));
                }

                ToolCallResult::json(&serde_json::json!({
                    "count": all_voices.len(),
                    "voices": all_voices
                }))
            }

            "list_models" => {
                let model_type = match args.get("type").and_then(|t| t.as_str()) {
                    Some(raw) => match serde_json::from_value::<voxforge_catalog::ModelType>(
                        serde_json::Value::String(raw.to_string()),
                    ) {
                        Ok(t) => Some(t),
                        Err(_) => {
                            return ToolCallResult::error(format!(
                                "Invalid 'type' filter '{raw}'; expected one of: tts, asr, vad, diarizer"
                            ))
                        }
                    },
                    None => None,
                };
                let installed_only = args
                    .get("installed_only")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let items = self.model_catalog.list(model_type, installed_only).await;
                ToolCallResult::json(&serde_json::json!({
                    "count": items.len(),
                    "models": items
                }))
            }

            "install_model" => {
                let model_id = args.get("model_id").and_then(|m| m.as_str()).unwrap_or("");
                if model_id.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'model_id' is required");
                }
                let acknowledge_license = args
                    .get("acknowledge_license")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if !acknowledge_license {
                    if let Some(item) = self.model_catalog.get(model_id).await {
                        if item.requires_license_acknowledgment() {
                            let link = if item.license_url.trim().is_empty() {
                                String::new()
                            } else {
                                format!(" See {} for upstream terms.", item.license_url)
                            };
                            return ToolCallResult::error(format!(
                                "License acknowledgment required for model '{}' (terms: {}). Pass acknowledge_license=true to confirm you will comply with the upstream license.{link}",
                                item.id, item.license
                            ));
                        }
                    }
                }
                match self.model_catalog.install(model_id, &self.hardware).await {
                    Ok(item) => ToolCallResult::json(&serde_json::json!({
                        "status": "installed",
                        "model_id": item.id,
                        "name": item.name,
                        "local_path": item.local_path
                    })),
                    Err(e) => ToolCallResult::error(format!("Installation failed: {e}")),
                }
            }

            "benchmark_engine" => {
                let engine_id = args
                    .get("engine_id")
                    .and_then(|e| e.as_str())
                    .unwrap_or("mock-tts");

                if self.engine_registry.get(engine_id).await.is_none() {
                    return ToolCallResult::error(format!(
                        "Unknown engine '{engine_id}': it is not registered in this server"
                    ));
                }

                // Run the real latency/throughput suite for the requested engine
                // instead of returning hardcoded numbers.
                let store = Arc::new(voxforge_benchmark::BenchmarkStore::new());
                let runner =
                    voxforge_benchmark::BenchmarkRunner::new(self.engine_registry.clone(), store);
                let result = runner.run_engine(engine_id).await;
                ToolCallResult::json(&result)
            }

            "get_cluster_status" => {
                let workers = self.worker_pool.list().await;
                ToolCallResult::json(&serde_json::json!({
                    "host_os": self.hardware.os,
                    "host_arch": self.hardware.arch,
                    "total_memory_mb": self.hardware.total_memory_mb,
                    "gpus": self.hardware.gpus,
                    "active_cluster_workers": workers.len(),
                    "workers": workers
                }))
            }

            "check_audio" => {
                let audio_b64 = args.get("audio_base64").and_then(|b| b.as_str());
                let audio_path = args.get("audio_path").and_then(|p| p.as_str());

                let (pcm, sample_rate, channels) = if let Some(path_str) = audio_path {
                    let safe_path = match validate_safe_input_path(path_str) {
                        Ok(p) => p,
                        Err(e) => return ToolCallResult::error(e),
                    };
                    match run_blocking(move || {
                        let bytes = read_validated_file_capped(&safe_path, 35 * 1024 * 1024)?;
                        WavEncoder::decode_wav_to_pcm16(&bytes)
                            .map_err(|e| format!("WAV decode error: {e}"))
                    })
                    .await
                    {
                        Ok(v) => v,
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else if let Some(b64) = audio_b64 {
                    let bytes = match safe_decode_audio_bytes(b64) {
                        Ok(b) => b,
                        Err(e) => return ToolCallResult::error(e),
                    };
                    match run_blocking(move || decode_wav_or_raw_pcm(&bytes, 24000)).await {
                        Ok(v) => v,
                        Err(e) => return ToolCallResult::error(e),
                    }
                } else {
                    return ToolCallResult::error(
                        "Either 'audio_path' or 'audio_base64' is required",
                    );
                };

                let report = match run_blocking(move || {
                    Ok(voxforge_audio::AudioAnalyzer::check_signal_anomalies(
                        &pcm,
                        sample_rate,
                        channels,
                    ))
                })
                .await
                {
                    Ok(report) => report,
                    Err(e) => return ToolCallResult::error(e),
                };
                ToolCallResult::json(&report)
            }

            "parse_manuscript" => {
                let text = args
                    .get("manuscript_text")
                    .and_then(|t| t.as_str())
                    .unwrap_or("");
                let title = args
                    .get("title")
                    .and_then(|t| t.as_str())
                    .unwrap_or("Audiobook Manuscript");
                let voice = args
                    .get("default_voice")
                    .and_then(|v| v.as_str())
                    .unwrap_or("en-US-AriaNeural");
                let speed = args
                    .get("default_speed")
                    .and_then(|s| s.as_f64())
                    .unwrap_or(1.0) as f32;

                if text.trim().is_empty() {
                    return ToolCallResult::error("Parameter 'manuscript_text' cannot be empty");
                }

                let chapters =
                    voxforge_pipeline::checkpoint::JobCheckpointManifest::parse_manuscript(
                        text, voice, speed,
                    );
                let total_words: usize = chapters
                    .iter()
                    .map(|c| c.text.split_whitespace().count())
                    .sum();
                let estimated_duration_minutes = total_words as f32 / 150.0;

                ToolCallResult::json(&serde_json::json!({
                    "title": title,
                    "total_words": total_words,
                    "total_chapters": chapters.len(),
                    "estimated_duration_minutes": estimated_duration_minutes,
                    "chapters": chapters
                }))
            }

            unknown => match crate::extra_tools::execute_extra_tool(self, unknown, &args).await {
                Some(result) => result,
                None => ToolCallResult::error(format!("Unknown tool: '{unknown}'")),
            },
        }
    }

    pub async fn run_stdio(&self) -> anyhow::Result<()> {
        let stdin = BufReader::new(tokio::io::stdin());
        let stdout = tokio::io::stdout();
        self.run_server_loop(stdin, stdout).await
    }

    /// Core async message loop for streaming JSON-RPC requests.
    pub async fn run_server_loop<R, W>(&self, reader: R, mut writer: W) -> anyhow::Result<()>
    where
        R: AsyncBufRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        // Cap the size of a single message. The HTTP transport is bounded by a
        // 32 MB body limit, but the stdio reader buffered a full line before any
        // validation, so a malformed giant line could exhaust memory. Read with a
        // hard byte limit and reject anything larger.
        const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
        let mut reader = reader;
        let mut buf: Vec<u8> = Vec::new();
        loop {
            buf.clear();
            let read = {
                let mut limited = (&mut reader).take(MAX_MESSAGE_BYTES as u64 + 1);
                limited.read_until(b'\n', &mut buf).await?
            };
            if read == 0 {
                break;
            }
            if buf.len() > MAX_MESSAGE_BYTES {
                let resp = JsonRpcResponse::error(
                    None,
                    -32600,
                    format!("Message exceeds maximum size of {MAX_MESSAGE_BYTES} bytes"),
                );
                if let Some(encoded) = encode_response(&resp) {
                    writer.write_all(encoded.as_bytes()).await?;
                    writer.write_all(b"\n").await?;
                    writer.flush().await?;
                }
                // The oversized line hit the reader's limit; the rest of that line is
                // still unread. Drain to the next newline so the session keeps working —
                // one bad line must not terminate the server. Bounded so a client that
                // never sends a newline cannot make us read forever.
                const DRAIN_CHUNK: u64 = 64 * 1024;
                const MAX_DRAIN: u64 = 64 * 1024 * 1024;
                let mut sink: Vec<u8> = Vec::new();
                let mut drained: u64 = 0;
                loop {
                    sink.clear();
                    let n = {
                        let mut limited = (&mut reader).take(DRAIN_CHUNK);
                        limited.read_until(b'\n', &mut sink).await?
                    };
                    if n == 0 {
                        return Ok(());
                    }
                    drained += n as u64;
                    if sink.last() == Some(&b'\n') || drained >= MAX_DRAIN {
                        break;
                    }
                }
                continue;
            }
            let line = String::from_utf8_lossy(&buf);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                continue;
            }
            if let Some(resp) = self.handle_message(line).await {
                writer.write_all(resp.as_bytes()).await?;
                writer.write_all(b"\n").await?;
                writer.flush().await?;
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_mcp_initialize_and_tools_list() {
        let server = McpServer::with_defaults();

        // 1. Initialize
        let init_req = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        let resp_str = server.handle_message(init_req).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 1);
        assert_eq!(resp["result"]["serverInfo"]["name"], "voxforge-mcp");

        // 2. Ping
        let ping_req = r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#;
        let resp_str = server.handle_message(ping_req).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 2);

        // 3. Tools list
        let tools_req = r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#;
        let resp_str = server.handle_message(tools_req).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        let tools = resp["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 35);
        let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(names.contains(&"export_voice_profile"));
        assert!(names.contains(&"import_voice_profile"));
        assert!(names.contains(&"bake_voice_pack"));
        for extended in [
            "assess_reference_audio",
            "clean_reference_audio",
            "verify_voice",
            "compare_voice_profiles",
            "blend_voice_profiles",
            "design_voice",
            "compose_in_character",
            "dub_script",
            "batch_render",
            "manage_jobs",
            "manage_workers",
            "voice_ci",
            "run_ab_test",
            "manage_voice_identities",
            "list_asr_engines",
        ] {
            assert!(
                names.contains(&extended),
                "tools/list is missing extended tool '{extended}'"
            );
        }
    }

    #[tokio::test]
    async fn test_mcp_protocol_shapes_notifications_batches_and_filter_args() {
        let server = McpServer::with_defaults();

        // A notification (no id) must not receive a response.
        assert!(server
            .handle_message(r#"{"jsonrpc":"2.0","method":"ping"}"#)
            .await
            .is_none());
        assert!(server
            .handle_message(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
            .await
            .is_none());

        // An explicit null id is still a request and gets a null-id response.
        let null_id = server
            .handle_message(r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#)
            .await
            .expect("a request with an explicit null id must receive a response");
        let null_id: serde_json::Value = serde_json::from_str(&null_id).unwrap();
        assert!(null_id["id"].is_null());
        assert!(null_id["result"].is_object());

        // Valid JSON that is not a Request object is -32600, echoing the id.
        let invalid = server
            .handle_message(r#"{"jsonrpc":"2.0","id":7}"#)
            .await
            .unwrap();
        let invalid: serde_json::Value = serde_json::from_str(&invalid).unwrap();
        assert_eq!(invalid["error"]["code"], -32600);
        assert_eq!(invalid["id"], 7);

        // Malformed JSON is still -32700 Parse error.
        let malformed = server.handle_message("{ not json").await.unwrap();
        let malformed: serde_json::Value = serde_json::from_str(&malformed).unwrap();
        assert_eq!(malformed["error"]["code"], -32700);

        // A batch array is an Invalid Request, not a parse error.
        let batch = server
            .handle_message(r#"[{"jsonrpc":"2.0","id":1,"method":"ping"}]"#)
            .await
            .unwrap();
        let batch: serde_json::Value = serde_json::from_str(&batch).unwrap();
        assert_eq!(batch["error"]["code"], -32600);

        // list_models honours the advertised 'type' filter and rejects unknown types.
        let filtered = server
            .handle_message(r#"{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"list_models","arguments":{"type":"tts"}}}"#)
            .await
            .unwrap();
        let filtered: serde_json::Value = serde_json::from_str(&filtered).unwrap();
        assert_eq!(filtered["result"]["isError"], false);

        let bad_type = server
            .handle_message(r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"list_models","arguments":{"type":"nonsense"}}}"#)
            .await
            .unwrap();
        let bad_type: serde_json::Value = serde_json::from_str(&bad_type).unwrap();
        assert_eq!(bad_type["result"]["isError"], true);

        // benchmark_engine reports an error for an unknown engine instead of fake numbers.
        let unknown_bench = server
            .handle_message(r#"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"benchmark_engine","arguments":{"engine_id":"does-not-exist"}}}"#)
            .await
            .unwrap();
        let unknown_bench: serde_json::Value = serde_json::from_str(&unknown_bench).unwrap();
        assert_eq!(unknown_bench["result"]["isError"], true);
    }

    #[tokio::test]
    async fn test_mcp_resources_and_prompts_list() {
        let server = McpServer::with_defaults();

        // Resources list
        let res_req = r#"{"jsonrpc":"2.0","id":4,"method":"resources/list"}"#;
        let resp_str = server.handle_message(res_req).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        let resources = resp["result"]["resources"].as_array().unwrap();
        assert_eq!(resources.len(), 4);

        // Resources read
        let read_req = r#"{"jsonrpc":"2.0","id":5,"method":"resources/read","params":{"uri":"voxforge://hardware"}}"#;
        let resp_str = server.handle_message(read_req).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 5);
        assert!(!resp["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .is_empty());

        // Prompts list
        let prompt_req = r#"{"jsonrpc":"2.0","id":6,"method":"prompts/list"}"#;
        let resp_str = server.handle_message(prompt_req).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        let prompts = resp["result"]["prompts"].as_array().unwrap();
        assert!(prompts.len() >= 2);
    }

    #[tokio::test]
    async fn test_mcp_tools_call_execution() {
        let server = McpServer::with_defaults();

        // Call list_models
        let call_req = r#"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"list_models","arguments":{}}}"#;
        let resp_str = server.handle_message(call_req).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 10);
        assert_eq!(resp["result"]["isError"], false);

        // Call manage_pronunciation
        let pron_req = r#"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"manage_pronunciation","arguments":{"action":"apply","text":"Run SQL on ₹500"}}}"#;
        let resp_str = server.handle_message(pron_req).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 11);
        assert_eq!(resp["result"]["isError"], false);

        // Call refine_text
        let refine_req = r#"{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"refine_text","arguments":{"text":"um hello like world world world"}}}"#;
        let resp_str = server.handle_message(refine_req).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 12);
        assert_eq!(resp["result"]["isError"], false);

        // Call parse_manuscript
        let manuscript_call = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": {
                "name": "parse_manuscript",
                "arguments": {
                    "manuscript_text": "# Chapter 1\nOnce upon a time.\n\n# Chapter 2\nThey lived happily."
                }
            }
        });
        let resp_str = server
            .handle_message(&manuscript_call.to_string())
            .await
            .unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 13);
        assert_eq!(resp["result"]["isError"], false);
        let parse_text = resp["result"]["content"][0]["text"].as_str().unwrap();
        let parse_result: serde_json::Value = serde_json::from_str(parse_text).unwrap();
        assert_eq!(parse_result["total_chapters"], 2);
    }

    #[tokio::test]
    async fn test_mcp_voice_clone_and_cloned_synthesis_e2e() {
        let mut server = McpServer::with_defaults();
        // Isolate from persistent profiles left behind by prior runs so clone
        // dedupe sees a clean store (repeat local runs stay deterministic).
        server.voice_profiles = Arc::new(VoiceProfileStore::in_memory_with_defaults());

        // 1. Generate fake reference audio WAV (140Hz tone, 1 sec)
        let sample_rate = 24000u32;
        let pcm: Vec<i16> = (0..24000)
            .map(|i| {
                let t = i as f32 / sample_rate as f32;
                let s = (2.0 * std::f32::consts::PI * 140.0 * t).sin() * 12000.0;
                s.round() as i16
            })
            .collect();
        let wav_bytes =
            voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, sample_rate, 1).unwrap();
        let audio_b64 = hex::encode(&wav_bytes);

        // 2. Call clone_voice via MCP tools/call
        let clone_call = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {
                "name": "clone_voice",
                "arguments": {
                    "name": "MCP Cloned Agent",
                    "engine_id": "mock-tts",
                    "reference_audio_base64": audio_b64,
                    "language": "en-US",
                    "description": "Reference-conditioned cloned voice via MCP"
                }
            }
        });

        let resp_str = server
            .handle_message(&clone_call.to_string())
            .await
            .unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 20);
        assert_eq!(resp["result"]["isError"], false);

        // Parse result content
        let content_text = resp["result"]["content"][0]["text"].as_str().unwrap();
        let clone_result: serde_json::Value = serde_json::from_str(content_text).unwrap();
        assert_eq!(clone_result["status"], "created");
        let profile_id = clone_result["profile_id"].as_str().unwrap();

        // 3. Verify cloned voice is listed in resources/read "voxforge://voices"
        let read_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "resources/read",
            "params": { "uri": "voxforge://voices" }
        });
        let resp_str = server.handle_message(&read_req.to_string()).await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        let voices_text = resp["result"]["contents"][0]["text"].as_str().unwrap();
        let voices: Vec<serde_json::Value> = serde_json::from_str(voices_text).unwrap();
        assert!(voices
            .iter()
            .any(|v| v["id"] == profile_id && v["is_cloned"] == true));

        // 4. Synthesize speech using the cloned voice via MCP tools/call
        let synth_call = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 22,
            "method": "tools/call",
            "params": {
                "name": "synthesize_speech",
                "arguments": {
                    "text": "Hello world from cloned neural voice agent.",
                    "voice": profile_id,
                    "speed": 1.0
                }
            }
        });
        let resp_str = server
            .handle_message(&synth_call.to_string())
            .await
            .unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 22);
        assert_eq!(resp["result"]["isError"], false);

        let synth_text = resp["result"]["content"][0]["text"].as_str().unwrap();
        let synth_result: serde_json::Value = serde_json::from_str(synth_text).unwrap();
        assert_eq!(synth_result["status"], "success");
        assert!(synth_result["duration_seconds"].as_f64().unwrap() > 0.0);
        let audio_hex = synth_result["audio_wav_hex"].as_str().unwrap();
        let audio_bytes = hex::decode(audio_hex).unwrap();
        assert!(audio_bytes.starts_with(b"RIFF"));

        // 5. Synthesize speech using output_mode: "file" to verify token-efficient file return
        let synth_file_call = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 23,
            "method": "tools/call",
            "params": {
                "name": "synthesize_speech",
                "arguments": {
                    "text": "File mode synthesis preserves agent context tokens.",
                    "voice": "mock-en-female",
                    "output_mode": "file"
                }
            }
        });
        let resp_str = server
            .handle_message(&synth_file_call.to_string())
            .await
            .unwrap();
        let resp: serde_json::Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp["id"], 23);
        assert_eq!(resp["result"]["isError"], false);
        let synth_text = resp["result"]["content"][0]["text"].as_str().unwrap();
        let synth_result: serde_json::Value = serde_json::from_str(synth_text).unwrap();
        assert_eq!(synth_result["status"], "success");
        let file_path = synth_result["output_file"].as_str().unwrap();
        assert!(std::path::Path::new(file_path).exists());
        let file_bytes = std::fs::read(file_path).unwrap();
        assert!(file_bytes.starts_with(b"RIFF"));
        let _ = std::fs::remove_file(file_path);
    }

    #[tokio::test]
    async fn test_mcp_voice_profile_export_import_round_trip_is_portable() {
        let server = McpServer::with_defaults();

        // A profile cloned from a local path stores only that path (as the qwen3
        // engine does). Simulate one, with a real file on disk.
        let dir = std::env::temp_dir().join(format!(
            "voxforge_mcp_persona_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let ref_path = dir.join("reference.wav");
        let payload = b"RIFF____WAVE__portable-reference";
        std::fs::write(&ref_path, payload).unwrap();

        let profile = voxforge_core::models::VoiceProfile {
            id: "qwen3-cloned-portable".to_string(),
            name: "Portable Clone".to_string(),
            engine_id: "qwen3-tts".to_string(),
            description: None,
            language: "en-US".to_string(),
            gender: None,
            reference_audio_path: Some(ref_path.to_string_lossy().into_owned()),
            reference_audio_base64: None,
            reference_transcript: None,
            embedding: Some(vec![0.01; 512]),
            clone_capabilities: None,
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata: std::collections::HashMap::new(),
            created_at: chrono::Utc::now(),
            refined_at: None,
        };
        server.voice_profiles.insert(profile).await;

        // 1. Export inline — the bundle must carry the audio, not the path.
        let export_call = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 30,
            "method": "tools/call",
            "params": {
                "name": "export_voice_profile",
                "arguments": { "profile_id": "qwen3-cloned-portable" }
            }
        });
        let resp: serde_json::Value = serde_json::from_str(
            &server
                .handle_message(&export_call.to_string())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(resp["result"]["isError"], false);
        let export_result: serde_json::Value =
            serde_json::from_str(resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(export_result["status"], "exported");
        assert_eq!(export_result["reference_audio_embedded"], true);
        assert!(export_result["bundle"]["profile"]["reference_audio_path"].is_null());
        let bundle = export_result["bundle"].clone();

        // 2. The original machine's file disappears.
        std::fs::remove_file(&ref_path).unwrap();
        server.voice_profiles.remove("qwen3-cloned-portable").await;

        // 3. Import the bundle on "another machine" and confirm the audio survived.
        let import_call = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 31,
            "method": "tools/call",
            "params": {
                "name": "import_voice_profile",
                "arguments": { "bundle": bundle }
            }
        });
        let resp: serde_json::Value = serde_json::from_str(
            &server
                .handle_message(&import_call.to_string())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(resp["result"]["isError"], false);
        let import_result: serde_json::Value =
            serde_json::from_str(resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(import_result["status"], "imported");
        assert_eq!(import_result["reference_audio_embedded"], true);

        let restored = server
            .voice_profiles
            .get("qwen3-cloned-portable")
            .await
            .expect("imported profile is registered");
        assert!(restored.reference_audio_path.is_none());
        assert_eq!(
            voxforge_engine::base64::decode(restored.reference_audio_base64.as_deref().unwrap())
                .unwrap(),
            payload
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn tools_call_without_name_is_invalid_params() {
        let server = McpServer::with_defaults();
        let resp: serde_json::Value = serde_json::from_str(
            &server
                .handle_message(r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{}}"#)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(resp["error"]["code"], -32602);
        assert!(resp["result"].is_null());
    }

    #[test]
    fn decode_wav_or_raw_pcm_rejects_malformed_wav_but_accepts_raw_pcm() {
        // A RIFF/WAVE header with an unsupported sample format must error rather
        // than be reinterpreted as PCM (which would fabricate a transcript).
        let mut fake_wav = b"RIFF".to_vec();
        fake_wav.extend_from_slice(&[0, 0, 0, 0]); // size
        fake_wav.extend_from_slice(b"WAVE");
        fake_wav.extend_from_slice(&[0u8; 32]); // junk body hound cannot parse
        let err = decode_wav_or_raw_pcm_mono(&fake_wav, 16000)
            .expect_err("malformed WAV container must error");
        assert!(err.contains("WAV decode error"), "unexpected error: {err}");

        // Headerless bytes are still accepted as raw 16-bit little-endian PCM.
        let raw = [0x10, 0x00, 0x20, 0x00]; // samples 16, 32
        let (samples, sr) = decode_wav_or_raw_pcm_mono(&raw, 16000).unwrap();
        assert_eq!(samples, vec![16, 32]);
        assert_eq!(sr, 16000);

        // Odd-length raw PCM is rejected instead of being silently truncated.
        assert!(decode_wav_or_raw_pcm_mono(&[0x10, 0x00, 0x20], 16000).is_err());
    }

    #[test]
    fn decode_source_audio_for_conversion_handles_compressed_and_rejects_webm() {
        let fixtures: [(&str, &[u8]); 4] = [
            (
                "mp3",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../voxforge-engine/tests/fixtures/ref_sample.mp3"
                )),
            ),
            (
                "ogg",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../voxforge-engine/tests/fixtures/ref_sample.ogg"
                )),
            ),
            (
                "flac",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../voxforge-engine/tests/fixtures/ref_sample.flac"
                )),
            ),
            (
                "m4a",
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../voxforge-engine/tests/fixtures/ref_sample.m4a"
                )),
            ),
        ];
        for (name, bytes) in fixtures {
            let (samples, sr) = decode_source_audio_for_conversion(bytes)
                .unwrap_or_else(|e| panic!("{name} failed to decode: {e}"));
            assert!(!samples.is_empty(), "{name} decoded to zero samples");
            assert!(sr > 0, "{name} returned zero sample rate");
            assert!(samples.iter().any(|&s| s != 0), "{name} decoded to silence");
        }
        let webm = [0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0];
        let err = decode_source_audio_for_conversion(&webm).unwrap_err();
        assert!(err.contains("WebM/Opus"), "unexpected error: {err}");
        assert!(decode_source_audio_for_conversion(&[]).is_err());
    }

    async fn call_extended_tool(
        server: &McpServer,
        name: &str,
        arguments: serde_json::Value,
    ) -> serde_json::Value {
        let req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 900,
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments }
        });
        let resp_str = server.handle_message(&req.to_string()).await.unwrap();
        serde_json::from_str(&resp_str).unwrap()
    }

    fn extended_json(resp: &serde_json::Value) -> serde_json::Value {
        assert_eq!(
            resp["result"]["isError"], false,
            "unexpected tool error: {resp}"
        );
        serde_json::from_str(resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
    }

    fn extended_error(resp: &serde_json::Value) -> String {
        assert_eq!(
            resp["result"]["isError"], true,
            "expected tool error, got: {resp}"
        );
        resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn tone_wav_hex(sample_rate: u32, seconds: usize, freq: f32) -> String {
        let pcm: Vec<i16> = (0..(sample_rate as usize * seconds))
            .map(|i| {
                let t = i as f32 / sample_rate as f32;
                ((2.0 * std::f32::consts::PI * freq * t).sin() * 12000.0).round() as i16
            })
            .collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, sample_rate, 1).unwrap();
        hex::encode(&wav)
    }

    #[tokio::test]
    async fn test_mcp_execute_pipeline_custom_dag_and_validation() {
        let server = McpServer::with_defaults();
        let pipeline = serde_json::json!({
            "name": "MCP Custom DAG",
            "nodes": [
                { "id": "t", "name": "Text", "node_type": "text_input", "params": { "text": "Hello from custom MCP DAG" } },
                { "id": "s", "name": "Synth", "node_type": "synthesizer", "params": {} },
                { "id": "w", "name": "Watermark", "node_type": "watermark", "params": { "payload": 1234 } },
                { "id": "o", "name": "Out", "node_type": "output_sink", "params": {} }
            ],
            "edges": [
                { "id": "e1", "from_node": "t", "to_node": "s" },
                { "id": "e2", "from_node": "s", "to_node": "w" },
                { "id": "e3", "from_node": "w", "to_node": "o" }
            ]
        });

        // Object form: arbitrary DAG executes without a built-in template.
        let result = extended_json(
            &call_extended_tool(
                &server,
                "execute_pipeline",
                serde_json::json!({ "pipeline": pipeline }),
            )
            .await,
        );
        assert_eq!(result["status"], "success");
        assert_eq!(result["pipeline_name"], "MCP Custom DAG");
        assert_eq!(result["node_count"], 4);
        let stages = result["stages"].as_array().unwrap();
        assert_eq!(stages.len(), 4);
        assert_eq!(stages[0]["node_id"], "t");
        assert_eq!(
            stages[0]["output"]["text_chars"],
            "Hello from custom MCP DAG".len()
        );
        assert!(stages[1]["output"]["audio_ms"].as_u64().unwrap() > 0);
        assert!(result["total_ms"].is_u64());
        assert!(result["output_wav_hex"]
            .as_str()
            .unwrap()
            .starts_with("52494646"));

        // JSON-string form is accepted too.
        let string_result = extended_json(
            &call_extended_tool(
                &server,
                "execute_pipeline",
                serde_json::json!({ "pipeline": pipeline.to_string() }),
            )
            .await,
        );
        assert_eq!(string_result["node_count"], 4);

        // Cyclic DAGs are rejected before execution.
        let cyclic = serde_json::json!({
            "name": "Cycle",
            "nodes": [
                { "id": "a", "name": "A", "node_type": "text_input", "params": {} },
                { "id": "b", "name": "B", "node_type": "output_sink", "params": {} }
            ],
            "edges": [
                { "id": "e1", "from_node": "a", "to_node": "b" },
                { "id": "e2", "from_node": "b", "to_node": "a" }
            ]
        });
        let err = extended_error(
            &call_extended_tool(
                &server,
                "execute_pipeline",
                serde_json::json!({ "pipeline": cyclic }),
            )
            .await,
        );
        assert!(err.contains("Invalid pipeline"), "unexpected error: {err}");

        // Malformed definitions surface as tool errors rather than panicking.
        let err = extended_error(
            &call_extended_tool(
                &server,
                "execute_pipeline",
                serde_json::json!({ "pipeline": { "name": "Missing nodes" } }),
            )
            .await,
        );
        assert!(
            err.contains("Invalid 'pipeline' definition"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn test_mcp_extended_rest_parity_tools_flow() {
        let mut server = McpServer::with_defaults();
        // Keep designed/blended profiles in memory: never touch real AppData profiles.
        server.voice_profiles = Arc::new(VoiceProfileStore::in_memory_with_defaults());
        let audio_hex = tone_wav_hex(24_000, 1, 140.0);

        // 1. ASR engine listing
        let asr = extended_json(
            &call_extended_tool(&server, "list_asr_engines", serde_json::json!({})).await,
        );
        assert!(asr["count"].as_u64().unwrap() >= 1);
        assert!(asr["engines"].is_array());

        // 2. Workers lifecycle
        let reg = extended_json(
            &call_extended_tool(
                &server,
                "manage_workers",
                serde_json::json!({
                    "action": "register",
                    "address": "127.0.0.1:9000",
                    "models": ["mock-en-female"],
                    "capacity": 2,
                    "hardware": server.hardware
                }),
            )
            .await,
        );
        let worker_id = reg["worker_id"].as_str().unwrap().to_string();
        let listed = extended_json(
            &call_extended_tool(
                &server,
                "manage_workers",
                serde_json::json!({ "action": "list" }),
            )
            .await,
        );
        assert!(listed["count"].as_u64().unwrap() >= 1);
        let got = extended_json(
            &call_extended_tool(
                &server,
                "manage_workers",
                serde_json::json!({ "action": "get", "worker_id": worker_id }),
            )
            .await,
        );
        assert_eq!(got["worker_id"], worker_id);
        let beat = extended_json(
            &call_extended_tool(
                &server,
                "manage_workers",
                serde_json::json!({ "action": "heartbeat", "worker_id": worker_id }),
            )
            .await,
        );
        assert_eq!(beat["worker_id"], worker_id);
        extended_json(
            &call_extended_tool(
                &server,
                "manage_workers",
                serde_json::json!({ "action": "delete", "worker_id": worker_id }),
            )
            .await,
        );
        let missing_worker = extended_error(
            &call_extended_tool(
                &server,
                "manage_workers",
                serde_json::json!({ "action": "get", "worker_id": worker_id }),
            )
            .await,
        );
        assert!(missing_worker.contains("not found in cluster pool"));

        // 3. Voice identities lifecycle
        let identity = extended_json(
            &call_extended_tool(
                &server,
                "manage_voice_identities",
                serde_json::json!({
                    "action": "register",
                    "id": "mcp-test-voice",
                    "display_name": "MCP Test Voice",
                    "engine_mappings": [
                        { "engine_id": "mock-tts", "voice_id": "mock-en-female", "priority": 1 }
                    ]
                }),
            )
            .await,
        );
        assert_eq!(identity["id"], "mcp-test-voice");
        let identities = extended_json(
            &call_extended_tool(
                &server,
                "manage_voice_identities",
                serde_json::json!({ "action": "list" }),
            )
            .await,
        );
        assert!(identities["count"].as_u64().unwrap() >= 1);
        extended_json(
            &call_extended_tool(
                &server,
                "manage_voice_identities",
                serde_json::json!({ "action": "delete", "id": "mcp-test-voice" }),
            )
            .await,
        );
        let missing_identity = extended_error(
            &call_extended_tool(
                &server,
                "manage_voice_identities",
                serde_json::json!({ "action": "get", "id": "mcp-test-voice" }),
            )
            .await,
        );
        assert!(missing_identity.contains("not found"));

        // 4. Reference assessment / cleaning / verification
        let assessed = extended_json(
            &call_extended_tool(
                &server,
                "assess_reference_audio",
                serde_json::json!({ "audio_base64": audio_hex }),
            )
            .await,
        );
        assert!(assessed["duration_seconds"].as_f64().unwrap() > 0.0);
        assert!(assessed["clarity_rating"].is_string());
        let recommendations = assessed["recommendations"].as_array().unwrap();
        assert!(recommendations
            .iter()
            .any(|r| r.as_str().unwrap_or("").contains("short")));

        let cleaned = extended_json(
            &call_extended_tool(
                &server,
                "clean_reference_audio",
                serde_json::json!({ "audio_base64": audio_hex }),
            )
            .await,
        );
        assert!(cleaned["audio_base64"]
            .as_str()
            .unwrap()
            .starts_with("UklGR"));
        assert!(!cleaned["changes"].as_array().unwrap().is_empty());

        let verified = extended_json(
            &call_extended_tool(
                &server,
                "verify_voice",
                serde_json::json!({
                    "reference_audio_base64": audio_hex,
                    "test_audio_base64": audio_hex
                }),
            )
            .await,
        );
        assert!(verified["similarity_score"].as_f64().unwrap() > 0.5);
        assert_eq!(verified["is_match"], true);

        // 5. Voice design, in-character composition, compare and blend
        let designed_a = extended_json(
            &call_extended_tool(
                &server,
                "design_voice",
                serde_json::json!({
                    "prompt": "warm deep baritone narrator for audiobooks",
                    "name": "MCP Designed A",
                    "gender": "male",
                    "language": "en-US",
                    "director": { "energy": 0.4, "pace": -0.2 }
                }),
            )
            .await,
        );
        let id_a = designed_a["id"].as_str().unwrap().to_string();
        assert!(id_a.starts_with("vdes_"));
        let designed_b = extended_json(
            &call_extended_tool(
                &server,
                "design_voice",
                serde_json::json!({
                    "prompt": "bright energetic soprano podcast host",
                    "name": "MCP Designed B",
                    "gender": "female"
                }),
            )
            .await,
        );
        let id_b = designed_b["id"].as_str().unwrap().to_string();

        let composed = extended_json(
            &call_extended_tool(
                &server,
                "compose_in_character",
                serde_json::json!({ "voice_id": id_a, "prompt": "Welcome to the show." }),
            )
            .await,
        );
        assert_eq!(composed["composed_text"], "Welcome to the show.");
        assert!(!composed["persona_used"].as_str().unwrap().is_empty());

        let compared = extended_json(
            &call_extended_tool(
                &server,
                "compare_voice_profiles",
                serde_json::json!({ "profile_id_a": id_a, "profile_id_b": id_b }),
            )
            .await,
        );
        assert!(compared["cosine_similarity"].is_number());
        assert!(compared["is_same_speaker"].is_boolean());

        let blended = extended_json(
            &call_extended_tool(
                &server,
                "blend_voice_profiles",
                serde_json::json!({
                    "name": "MCP Blend",
                    "profile_id_a": id_a,
                    "profile_id_b": id_b,
                    "weight_b": 0.3
                }),
            )
            .await,
        );
        assert!(blended["blended_profile"]["id"]
            .as_str()
            .unwrap()
            .starts_with("qwen3-blended-"));
        assert!(blended["cosine_similarity_to_a"].is_number());

        // 6. Dubbing script with 24 kHz mix
        let dubbed = extended_json(
            &call_extended_tool(
                &server,
                "dub_script",
                serde_json::json!({
                    "script": [
                        { "speaker": "mock-en-male", "text": "Hello from line one." },
                        { "speaker": "mock-en-female", "text": "And line two.", "start_seconds": 0.5 }
                    ],
                    "gap_ms": 100
                }),
            )
            .await,
        );
        assert!(dubbed["audio_base64"]
            .as_str()
            .unwrap()
            .starts_with("UklGR"));
        assert_eq!(dubbed["lines"].as_array().unwrap().len(), 2);
        assert_eq!(dubbed["sample_rate"], 24000);
        let dub_validation = extended_error(
            &call_extended_tool(&server, "dub_script", serde_json::json!({ "script": [] })).await,
        );
        assert!(dub_validation.contains("must contain at least one line"));

        // 7. Batch renderer with ZIP manifest and SRT
        let batch = extended_json(
            &call_extended_tool(
                &server,
                "batch_render",
                serde_json::json!({
                    "lines": [
                        { "id": "intro", "text": "First batch line." },
                        { "id": "outro", "text": "Second batch line." }
                    ],
                    "default_voice": "mock-en-female"
                }),
            )
            .await,
        );
        assert_eq!(batch["line_count"], 2);
        assert!(batch["zip_base64"].as_str().unwrap().starts_with("UEsDB"));
        assert!(batch["manifest"]["lines"][0]["sha256"].is_string());
        assert_eq!(batch["manifest"]["srt_included"], true);
        let batch_validation = extended_error(
            &call_extended_tool(
                &server,
                "batch_render",
                serde_json::json!({ "lines": [{ "text": "no voice here" }] }),
            )
            .await,
        );
        assert!(batch_validation.contains("no 'default_voice'"));

        // 8. Voice CI profile capture + compare against mock engine
        let ci_created = extended_json(
            &call_extended_tool(
                &server,
                "voice_ci",
                serde_json::json!({
                    "action": "create",
                    "engine_id": "mock-tts",
                    "voice_id": "mock-en-female"
                }),
            )
            .await,
        );
        let ci_profile_id = ci_created["id"].as_str().unwrap().to_string();
        assert_eq!(ci_profile_id, "mock-tts:mock-en-female");
        let ci_compared = extended_json(
            &call_extended_tool(
                &server,
                "voice_ci",
                serde_json::json!({
                    "action": "compare",
                    "profile_id": ci_profile_id,
                    "latency_threshold_pct": 10000.0,
                    "success_threshold": 0.0
                }),
            )
            .await,
        );
        assert!(ci_compared.is_object());

        // 9. A/B test with optional audio payloads
        let ab = extended_json(
            &call_extended_tool(
                &server,
                "run_ab_test",
                serde_json::json!({
                    "scenario": {
                        "name": "mock-vs-mock",
                        "text": "A B test comparison sentence.",
                        "variant_a": { "voice_id": "mock-en-male" },
                        "variant_b": { "voice_id": "mock-en-female" }
                    },
                    "include_audio": true
                }),
            )
            .await,
        );
        assert!(ab["audio_a_base64"].as_str().unwrap().starts_with("UklGR"));
        assert!(ab["audio_b_base64"].as_str().unwrap().starts_with("UklGR"));
        assert!(ab["faster_variant"].is_string());

        // 10. Pronunciation import/export round trip
        let exported = extended_json(
            &call_extended_tool(
                &server,
                "manage_pronunciation",
                serde_json::json!({ "action": "export", "format": "json" }),
            )
            .await,
        );
        let content = exported["content"].as_str().unwrap().to_string();
        let imported = extended_json(
            &call_extended_tool(
                &server,
                "manage_pronunciation",
                serde_json::json!({
                    "action": "import",
                    "format": "json",
                    "content": content,
                    "replace": true
                }),
            )
            .await,
        );
        assert_eq!(imported["format"], "json");
        assert!(imported["total_entries"].as_u64().is_some());

        // 11. Jobs checkpoint lifecycle in an isolated VOXFORGE_DATA_DIR
        let prev_data_dir = std::env::var_os("VOXFORGE_DATA_DIR");
        let jobs_dir = std::env::temp_dir().join(format!(
            "voxforge_mcp_jobs_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&jobs_dir).unwrap();
        std::env::set_var("VOXFORGE_DATA_DIR", &jobs_dir);

        let parsed = extended_json(
            &call_extended_tool(
                &server,
                "manage_jobs",
                serde_json::json!({
                    "action": "parse",
                    "manuscript_text": "# Chapter One\nFirst chapter text.\n\n# Chapter Two\nSecond chapter text."
                }),
            )
            .await,
        );
        assert_eq!(parsed["total_chapters"], 2);
        assert!(parsed["manifest"].is_null());

        let created = extended_json(
            &call_extended_tool(
                &server,
                "manage_jobs",
                serde_json::json!({
                    "action": "create",
                    "job_id": "mcp-job-1",
                    "job_type": "audiobook",
                    "title": "MCP Job",
                    "chapters": [
                        { "title": "Chapter One", "text": "Hello world.", "voice_id": "mock-en-female" }
                    ]
                }),
            )
            .await,
        );
        assert_eq!(created["total_chapters"], 1);

        let resumed = extended_json(
            &call_extended_tool(
                &server,
                "manage_jobs",
                serde_json::json!({ "action": "resume", "job_id": "mcp-job-1" }),
            )
            .await,
        );
        assert_eq!(resumed["is_finished"], false);
        assert_eq!(resumed["remaining_indices"], serde_json::json!([0]));

        let completed = extended_json(
            &call_extended_tool(
                &server,
                "manage_jobs",
                serde_json::json!({
                    "action": "complete",
                    "job_id": "mcp-job-1",
                    "chapter_index": 0,
                    "output_path": "chapter-1.wav",
                    "sha256": "deadbeef",
                    "duration_ms": 1234
                }),
            )
            .await,
        );
        assert_eq!(completed["completed_chapters"], 1);

        let finished = extended_json(
            &call_extended_tool(
                &server,
                "manage_jobs",
                serde_json::json!({ "action": "resume", "job_id": "mcp-job-1" }),
            )
            .await,
        );
        assert_eq!(finished["is_finished"], true);

        let listed_jobs = extended_json(
            &call_extended_tool(
                &server,
                "manage_jobs",
                serde_json::json!({ "action": "list" }),
            )
            .await,
        );
        assert_eq!(listed_jobs["jobs"].as_array().unwrap().len(), 1);

        let missing_job = extended_error(
            &call_extended_tool(
                &server,
                "manage_jobs",
                serde_json::json!({ "action": "resume", "job_id": "nope" }),
            )
            .await,
        );
        assert!(missing_job.contains("No resume manifest found"));

        match prev_data_dir {
            Some(v) => std::env::set_var("VOXFORGE_DATA_DIR", v),
            None => std::env::remove_var("VOXFORGE_DATA_DIR"),
        }
        std::fs::remove_dir_all(&jobs_dir).ok();

        // 12. Unknown extended action errors are explicit
        let unknown = extended_error(
            &call_extended_tool(
                &server,
                "manage_workers",
                serde_json::json!({ "action": "nonsense" }),
            )
            .await,
        );
        assert!(unknown.contains("Unknown workers action"));
    }
}
