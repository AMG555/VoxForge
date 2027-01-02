use std::collections::HashSet;

use std::path::Path;
use std::time::{Duration, SystemTime};

use axum::{
    body::{Body, Bytes},
    extract::{Path as AxumPath, State},
    http::{header, HeaderValue, StatusCode},
    response::Response,
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use voxforge_core::error::ProblemDetails;
use voxforge_core::models::PipelineDefinition;
use voxforge_pipeline::GraphValidator;

use crate::state::AppState;

const MAX_PIPELINE_NAME_CHARS: usize = 200;
const MAX_PIPELINE_DESCRIPTION_CHARS: usize = 4000;
const MAX_PIPELINE_CATEGORY_CHARS: usize = 40;
const MAX_PIPELINE_TAGS: usize = 20;
const MAX_PIPELINE_TAG_CHARS: usize = 40;
const MAX_STICKY_NOTES_BYTES: usize = 128 * 1024;
/// Maximum raw WAV/PCM bytes accepted by `POST /v1/pipeline/assets`,
/// matching the 20 MB browser upload limit on the Canvas.
pub(crate) const MAX_PIPELINE_ASSET_BYTES: usize = 20 * 1024 * 1024;
/// Temporary background-audio assets expire after one hour.
const PIPELINE_ASSET_TTL: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Deserialize)]
pub struct PipelineExecuteRequest {
    pub pipeline: PipelineDefinition,
    pub input_text: Option<String>,
    /// Optional base64-encoded WAV (or raw 16-bit PCM) used as the pipeline's
    /// input audio, enabling ASR / dubbing workflows from the canvas.
    #[serde(default)]
    pub input_audio_base64: Option<String>,
    /// Optional base64-encoded WAV (or raw 16-bit PCM) used by `AudioMux`
    /// nodes as a background bed, so browser uploads do not need a server path.
    #[serde(default)]
    pub background_audio_base64: Option<String>,
    /// Optional temporary asset ID from `POST /v1/pipeline/assets` for the
    /// same background bed, avoiding base64 inflation on large browser uploads.
    #[serde(default)]
    pub background_audio_asset_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PipelineAssetResponse {
    pub id: String,
    pub size_bytes: usize,
}

#[derive(Debug, Serialize)]
pub struct PipelineListResponse {
    pub count: usize,
    pub pipelines: Vec<PipelineDefinition>,
}

fn problem(
    status: StatusCode,
    slug: &str,
    title: &str,
    detail: impl Into<String>,
    instance: impl Into<String>,
) -> (StatusCode, Json<ProblemDetails>) {
    (
        status,
        Json(ProblemDetails {
            problem_type: format!("https://www.voxforge.run.place/errors/{slug}"),
            title: title.to_string(),
            status: status.as_u16(),
            detail: detail.into(),
            instance: instance.into(),
        }),
    )
}

fn storage_error(
    error: impl std::fmt::Display,
    instance: &str,
) -> (StatusCode, Json<ProblemDetails>) {
    tracing::error!(error = %error, instance, "Pipeline store operation failed");
    problem(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        "Internal Error",
        "Pipeline storage is temporarily unavailable",
        instance,
    )
}

fn validate_pipeline_for_save(
    pipeline: &PipelineDefinition,
    instance: &str,
) -> Result<(), (StatusCode, Json<ProblemDetails>)> {
    let instance = instance.to_string();
    let name = pipeline.name.trim();
    if name.is_empty() {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "invalid-parameter",
            "Empty Pipeline Name",
            "The 'name' field cannot be empty",
            instance,
        ));
    }
    if name.chars().count() > MAX_PIPELINE_NAME_CHARS {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "invalid-parameter",
            "Pipeline Name Too Long",
            format!("The 'name' field cannot exceed {MAX_PIPELINE_NAME_CHARS} characters"),
            instance,
        ));
    }
    if let Some(description) = pipeline.description.as_deref() {
        if description.chars().count() > MAX_PIPELINE_DESCRIPTION_CHARS {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "invalid-parameter",
                "Pipeline Description Too Long",
                format!(
                    "The 'description' field cannot exceed {MAX_PIPELINE_DESCRIPTION_CHARS} characters"
                ),
                instance,
            ));
        }
    }
    if let Some(category) = pipeline.category.as_deref() {
        if category.chars().count() > MAX_PIPELINE_CATEGORY_CHARS {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "invalid-parameter",
                "Pipeline Category Too Long",
                format!(
                    "The 'category' field cannot exceed {MAX_PIPELINE_CATEGORY_CHARS} characters"
                ),
                instance,
            ));
        }
    }
    if pipeline.tags.len() > MAX_PIPELINE_TAGS {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "invalid-parameter",
            "Too Many Pipeline Tags",
            format!("A pipeline can carry at most {MAX_PIPELINE_TAGS} tags"),
            instance,
        ));
    }
    for tag in &pipeline.tags {
        if tag.trim().chars().count() > MAX_PIPELINE_TAG_CHARS {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "invalid-parameter",
                "Pipeline Tag Too Long",
                format!("Each tag cannot exceed {MAX_PIPELINE_TAG_CHARS} characters"),
                instance,
            ));
        }
    }
    if let Some(notes) = &pipeline.sticky_notes {
        let bytes = serde_json::to_vec(notes)
            .map(|v| v.len())
            .unwrap_or(usize::MAX);
        if bytes > MAX_STICKY_NOTES_BYTES {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "invalid-parameter",
                "Sticky Notes Too Large",
                format!("The 'sticky_notes' payload cannot exceed {MAX_STICKY_NOTES_BYTES} bytes"),
                instance,
            ));
        }
    }
    if pipeline.nodes.is_empty() {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "invalid-pipeline",
            "Empty Pipeline",
            "A saved pipeline must contain at least one node",
            instance,
        ));
    }

    let mut node_ids = HashSet::with_capacity(pipeline.nodes.len());
    for node in &pipeline.nodes {
        if node.id.trim().is_empty() {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "invalid-pipeline",
                "Invalid Pipeline Node",
                "Every pipeline node must have a non-empty id",
                instance,
            ));
        }
        if !node_ids.insert(node.id.as_str()) {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "invalid-pipeline",
                "Duplicate Pipeline Node",
                format!("Pipeline contains duplicate node id '{}'", node.id),
                instance,
            ));
        }
    }

    GraphValidator::topological_sort(pipeline).map_err(|e| {
        let problem = e.to_problem_details(&instance);
        (
            StatusCode::from_u16(problem.status).unwrap_or(StatusCode::UNPROCESSABLE_ENTITY),
            Json(problem),
        )
    })?;

    Ok(())
}

fn normalize_pipeline(pipeline: &mut PipelineDefinition) {
    pipeline.name = pipeline.name.trim().to_string();
    pipeline.description = pipeline
        .description
        .take()
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty());
    pipeline.category = pipeline
        .category
        .take()
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty());
    let mut seen_tags = HashSet::new();
    pipeline.tags = pipeline
        .tags
        .drain(..)
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty() && seen_tags.insert(t.to_ascii_lowercase()))
        .collect();
}

fn parse_pipeline_id(
    raw: &str,
    instance: &str,
) -> Result<Uuid, (StatusCode, Json<ProblemDetails>)> {
    Uuid::parse_str(raw).map_err(|_| {
        problem(
            StatusCode::BAD_REQUEST,
            "invalid-pipeline-id",
            "Invalid Pipeline ID",
            format!("'{raw}' is not a valid pipeline UUID"),
            instance,
        )
    })
}

fn pipeline_not_found(id: &str, instance: &str) -> (StatusCode, Json<ProblemDetails>) {
    problem(
        StatusCode::NOT_FOUND,
        "pipeline-not-found",
        "Pipeline Not Found",
        format!("Pipeline '{id}' not found"),
        instance,
    )
}

/// `GET /v1/pipelines` — list saved pipelines, newest update first.
pub async fn list_pipelines(
    State(state): State<AppState>,
) -> Result<Json<PipelineListResponse>, (StatusCode, Json<ProblemDetails>)> {
    let mut pipelines = state
        .data_store
        .list_pipelines()
        .await
        .map_err(|e| storage_error(e, "/v1/pipelines"))?;
    pipelines.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(Json(PipelineListResponse {
        count: pipelines.len(),
        pipelines,
    }))
}

/// `GET /v1/pipelines/{id}` — fetch a single saved pipeline.
pub async fn get_pipeline(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<PipelineDefinition>, (StatusCode, Json<ProblemDetails>)> {
    let instance = format!("/v1/pipelines/{id}");
    let pipeline_id = parse_pipeline_id(&id, &instance)?;
    match state
        .data_store
        .get_pipeline(&pipeline_id)
        .await
        .map_err(|e| storage_error(e, &instance))?
    {
        Some(pipeline) => Ok(Json(pipeline)),
        None => Err(pipeline_not_found(&id, &instance)),
    }
}

/// `POST /v1/pipelines` — create or update a saved pipeline definition.
pub async fn save_pipeline(
    State(state): State<AppState>,
    Json(mut payload): Json<PipelineDefinition>,
) -> Result<(StatusCode, Json<PipelineDefinition>), (StatusCode, Json<ProblemDetails>)> {
    let instance = "/v1/pipelines";
    validate_pipeline_for_save(&payload, instance)?;

    // Avoid cloning the stored definition when only `created_at` is needed to
    // decide whether this is a create (201) or an update (200).
    let existed = state
        .data_store
        .has_pipeline(&payload.id)
        .await
        .map_err(|e| storage_error(e, instance))?;
    let existing_created_at = if existed {
        state
            .data_store
            .get_pipeline(&payload.id)
            .await
            .map_err(|e| storage_error(e, instance))?
            .map(|p| p.created_at)
    } else {
        None
    };

    normalize_pipeline(&mut payload);
    let now = Utc::now();
    payload.created_at = existing_created_at.unwrap_or(now);
    payload.updated_at = now;

    state
        .data_store
        .save_pipeline(&payload)
        .await
        .map_err(|e| storage_error(e, instance))?;

    let status = if existed {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok((status, Json(payload)))
}

/// `DELETE /v1/pipelines/{id}` — remove a saved pipeline.
pub async fn delete_pipeline(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<StatusCode, (StatusCode, Json<ProblemDetails>)> {
    let instance = format!("/v1/pipelines/{id}");
    let pipeline_id = parse_pipeline_id(&id, &instance)?;
    let deleted = state
        .data_store
        .delete_pipeline(&pipeline_id)
        .await
        .map_err(|e| storage_error(e, &instance))?;
    if deleted {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(pipeline_not_found(&id, &instance))
    }
}

enum PipelineAssetStoreError {
    InvalidAudio(String),
    Storage(String),
}

enum PipelineAssetLoadError {
    NotFound,
    InvalidAudio(String),
    Storage(String),
}

fn prune_expired_pipeline_assets_in(dir: &Path, now: SystemTime, ttl: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("bin") {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|m| m.modified()) else {
            continue;
        };
        if now.duration_since(modified).is_ok_and(|age| age > ttl) {
            if let Err(e) = std::fs::remove_file(&path) {
                tracing::warn!(error = %e, path = %path.display(), "Failed removing expired pipeline asset");
            }
        }
    }
}

fn store_pipeline_asset(dir: &Path, id: Uuid, bytes: &[u8]) -> Result<(), PipelineAssetStoreError> {
    // Validate with the exact same decoder used by execution so an asset
    // upload rejects malformed data early and never changes audio semantics.
    crate::routes::cloning::decode_audio_bytes(bytes)
        .map_err(PipelineAssetStoreError::InvalidAudio)?;

    std::fs::create_dir_all(dir).map_err(|e| {
        PipelineAssetStoreError::Storage(format!(
            "Failed creating pipeline asset directory '{}': {e}",
            dir.display()
        ))
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)) {
            tracing::warn!(error = %e, dir = %dir.display(), "Failed restricting pipeline asset dir permissions");
        }
    }
    prune_expired_pipeline_assets_in(dir, SystemTime::now(), PIPELINE_ASSET_TTL);
    let path = dir.join(format!("{id}.bin"));
    if let Err(e) = std::fs::write(&path, bytes) {
        let _ = std::fs::remove_file(&path);
        return Err(PipelineAssetStoreError::Storage(format!(
            "Failed writing pipeline asset '{}': {e}",
            path.display()
        )));
    }
    Ok(())
}

fn load_pipeline_asset(dir: &Path, id: Uuid) -> Result<(Vec<i16>, u32), PipelineAssetLoadError> {
    let path = dir.join(format!("{id}.bin"));
    let metadata = match std::fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(PipelineAssetLoadError::NotFound);
        }
        Err(e) => {
            return Err(PipelineAssetLoadError::Storage(format!(
                "Failed reading pipeline asset metadata '{}': {e}",
                path.display()
            )));
        }
    };
    if let Ok(modified) = metadata.modified() {
        if SystemTime::now()
            .duration_since(modified)
            .is_ok_and(|age| age > PIPELINE_ASSET_TTL)
        {
            let _ = std::fs::remove_file(&path);
            return Err(PipelineAssetLoadError::NotFound);
        }
    }
    if metadata.len() > MAX_PIPELINE_ASSET_BYTES as u64 {
        return Err(PipelineAssetLoadError::InvalidAudio(
            "'background_audio_asset_id': asset exceeds the 20MB limit".to_string(),
        ));
    }
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(PipelineAssetLoadError::NotFound);
        }
        Err(e) => {
            return Err(PipelineAssetLoadError::Storage(format!(
                "Failed reading pipeline asset '{}': {e}",
                path.display()
            )));
        }
    };
    let (samples, sample_rate, _channels) = crate::routes::cloning::decode_audio_bytes(&bytes)
        .map_err(|detail| {
            PipelineAssetLoadError::InvalidAudio(format!("'background_audio_asset_id': {detail}"))
        })?;
    Ok((samples, sample_rate))
}

async fn load_background_asset_audio(
    state: &AppState,
    raw_id: &str,
    instance: &str,
) -> Result<(Vec<i16>, u32), (StatusCode, Json<ProblemDetails>)> {
    let trimmed = raw_id.trim();
    let id = Uuid::parse_str(trimmed).map_err(|_| {
        problem(
            StatusCode::BAD_REQUEST,
            "invalid-asset-id",
            "Invalid Pipeline Asset ID",
            format!("'{trimmed}' is not a valid pipeline audio asset ID"),
            instance,
        )
    })?;
    let dir = (*state.pipeline_asset_dir).clone();
    let loaded = tokio::task::spawn_blocking(move || load_pipeline_asset(&dir, id))
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "Pipeline asset load task failed");
            problem(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "Internal Error",
                "Pipeline audio asset storage is temporarily unavailable",
                instance,
            )
        })?;
    match loaded {
        Ok(audio) => Ok(audio),
        Err(PipelineAssetLoadError::NotFound) => Err(problem(
            StatusCode::NOT_FOUND,
            "pipeline-asset-not-found",
            "Pipeline Audio Asset Not Found",
            format!("Background audio asset '{trimmed}' was not found or has expired"),
            instance,
        )),
        Err(PipelineAssetLoadError::InvalidAudio(detail)) => Err(problem(
            StatusCode::BAD_REQUEST,
            "invalid-audio",
            "Invalid Audio Payload",
            detail,
            instance,
        )),
        Err(PipelineAssetLoadError::Storage(detail)) => {
            tracing::error!(error = %detail, "Pipeline asset read failed");
            Err(problem(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "Internal Error",
                "Pipeline audio asset storage is temporarily unavailable",
                instance,
            ))
        }
    }
}

/// `POST /v1/pipeline/assets` — store a temporary raw WAV/PCM background bed
/// and return an unguessable ID usable as `background_audio_asset_id`.
pub async fn upload_pipeline_asset(
    State(state): State<AppState>,
    body: Bytes,
) -> Result<(StatusCode, Json<PipelineAssetResponse>), (StatusCode, Json<ProblemDetails>)> {
    let instance = "/v1/pipeline/assets";
    if body.is_empty() {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "invalid-audio",
            "Empty Audio Upload",
            "The uploaded background audio payload is empty",
            instance,
        ));
    }
    if body.len() > MAX_PIPELINE_ASSET_BYTES {
        return Err(problem(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload-too-large",
            "Audio Asset Too Large",
            "The uploaded background audio exceeds the 20MB limit",
            instance,
        ));
    }
    let size_bytes = body.len();
    let id = Uuid::new_v4();
    let dir = (*state.pipeline_asset_dir).clone();
    let stored = tokio::task::spawn_blocking(move || store_pipeline_asset(&dir, id, &body))
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "Pipeline asset store task failed");
            problem(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "Internal Error",
                "Pipeline audio asset storage is temporarily unavailable",
                instance,
            )
        })?;
    match stored {
        Ok(()) => Ok((
            StatusCode::CREATED,
            Json(PipelineAssetResponse {
                id: id.to_string(),
                size_bytes,
            }),
        )),
        Err(PipelineAssetStoreError::InvalidAudio(detail)) => Err(problem(
            StatusCode::BAD_REQUEST,
            "invalid-audio",
            "Invalid Audio Payload",
            detail,
            instance,
        )),
        Err(PipelineAssetStoreError::Storage(detail)) => {
            tracing::error!(error = %detail, "Pipeline asset store failed");
            Err(problem(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "Internal Error",
                "Pipeline audio asset storage is temporarily unavailable",
                instance,
            ))
        }
    }
}

type DecodedAudioField = Option<(Vec<i16>, u32)>;

fn decode_audio_field(
    raw: Option<&str>,
    field: &str,
    instance: &str,
) -> Result<DecodedAudioField, (StatusCode, Json<ProblemDetails>)> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if raw.len() > crate::routes::conversion::MAX_AUDIO_PAYLOAD_CHARS {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "payload-too-large",
            "Audio Payload Too Large",
            format!("The '{field}' payload exceeds the 32MB limit"),
            instance,
        ));
    }
    let (samples, sample_rate, _channels) = crate::routes::cloning::decode_b64_to_pcm(raw)
        .map_err(|detail| {
            problem(
                StatusCode::BAD_REQUEST,
                "invalid-audio",
                "Invalid Audio Payload",
                format!("'{field}': {detail}"),
                instance,
            )
        })?;
    Ok(Some((samples, sample_rate)))
}

pub async fn execute_pipeline(
    State(state): State<AppState>,
    Json(payload): Json<PipelineExecuteRequest>,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    if payload.pipeline.nodes.len() > 500 {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "invalid-pipeline",
            "Pipeline Node Limit Exceeded",
            "Pipeline exceeds maximum permitted node count of 500 nodes",
            "/v1/pipeline/execute",
        ));
    }

    if payload.pipeline.edges.len() > 2000 {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "invalid-pipeline",
            "Pipeline Edge Limit Exceeded",
            "Pipeline exceeds maximum permitted edge count of 2000 edges",
            "/v1/pipeline/execute",
        ));
    }

    if let Some(text) = &payload.input_text {
        if text.len() > 50_000 {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "input-too-large",
                "Input Text Exceeds Limit",
                "The 'input_text' parameter cannot exceed 50,000 characters",
                "/v1/pipeline/execute",
            ));
        }
    }

    // Validate the DAG before decoding audio payloads or touching the neural
    // sidecar: malformed graphs should fail fast without expensive work.
    GraphValidator::topological_sort(&payload.pipeline).map_err(|e| {
        let problem = e.to_problem_details("/v1/pipeline/execute");
        (
            StatusCode::from_u16(problem.status).unwrap_or(StatusCode::UNPROCESSABLE_ENTITY),
            Json(problem),
        )
    })?;

    let input_audio = decode_audio_field(
        payload.input_audio_base64.as_deref(),
        "input_audio_base64",
        "/v1/pipeline/execute",
    )?;
    // Background beds are only consumed by AudioMux nodes; skip base64 decode
    // (and the 32 MB string) when the graph has no mixer.
    let has_background_consumer = payload
        .pipeline
        .nodes
        .iter()
        .any(|node| matches!(node.node_type, voxforge_core::models::NodeType::AudioMux));
    let background_audio = if has_background_consumer {
        let instance = "/v1/pipeline/execute";
        let base64_present = payload
            .background_audio_base64
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| !value.is_empty());
        let asset_present = payload
            .background_audio_asset_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| !value.is_empty());
        if base64_present && asset_present {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "invalid-parameter",
                "Conflicting Background Audio",
                "Provide either 'background_audio_base64' or 'background_audio_asset_id', not both",
                instance,
            ));
        }
        if asset_present {
            let raw_id = payload
                .background_audio_asset_id
                .as_deref()
                .map(str::trim)
                .unwrap_or_default();
            let (samples, sample_rate) =
                load_background_asset_audio(&state, raw_id, instance).await?;
            Some((samples, sample_rate))
        } else {
            decode_audio_field(
                payload.background_audio_base64.as_deref(),
                "background_audio_base64",
                instance,
            )?
        }
    } else {
        None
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
    // VoiceConversion is implemented with local DSP (HarmonicWarmth + WSOLA);
    // only ASR, cloned/neural voices, and Punjabi/Odia script fallback need the
    // Python sidecar.
    let script_needs_sidecar = payload.input_text.as_deref().is_some_and(|text| {
        matches!(
            voxforge_engine::qwen3::detect_script_lang(text),
            "pa" | "or"
        )
    }) || payload.pipeline.nodes.iter().any(|node| {
        ["text", "input_text", "script"].iter().any(|key| {
            node.params
                .get(*key)
                .and_then(|v| v.as_str())
                .is_some_and(|text| {
                    matches!(
                        voxforge_engine::qwen3::detect_script_lang(text),
                        "pa" | "or"
                    )
                })
        })
    });
    let needs_sidecar = cloned_voice
        || script_needs_sidecar
        || payload.pipeline.nodes.iter().any(|node| {
            matches!(
                node.node_type,
                voxforge_core::models::NodeType::AsrTranscriber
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
        .execute_detailed_with_audio(
            &payload.pipeline,
            payload.input_text,
            input_audio,
            background_audio,
        )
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
    // Never overwrite an existing library entry from execution: the Canvas
    // executes only enabled nodes (a subset of the saved workflow), and an
    // explicit Save/POST /v1/pipelines is the source of truth for edits.
    // Check existence without cloning the definition on every run.
    match state.data_store.has_pipeline(&payload.pipeline.id).await {
        Ok(true) => {}
        Ok(false) => {
            let mut saved_pipeline = payload.pipeline.clone();
            normalize_pipeline(&mut saved_pipeline);
            let now = Utc::now();
            saved_pipeline.created_at = now;
            saved_pipeline.updated_at = now;
            if let Err(e) = state.data_store.save_pipeline(&saved_pipeline).await {
                tracing::warn!(
                    error = %e,
                    pipeline_id = %saved_pipeline.id,
                    "Pipeline rendered successfully but could not be saved to the data store"
                );
            }
        }
        Err(e) => {
            tracing::warn!(
                error = %e,
                pipeline_id = %payload.pipeline.id,
                "Pipeline rendered successfully but could not check whether it was already saved"
            );
        }
    }

    let telemetry = serde_json::json!({
        "total_ms": total_ms,
        "stages": output
            .stages
            .iter()
            .map(|stage| serde_json::json!({
                "node_id": stage.node_id,
                "latency_ms": stage.latency_ms,
                "output": stage.output,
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
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "Internal Error",
            e.to_string(),
            "/v1/pipeline/execute",
        )
    })?;

    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prune_expired_pipeline_assets_removes_only_old_bin_files() {
        let unique = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("vf-pipeline-assets-{unique}"));
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("old.bin");
        let fresh = dir.join("fresh.bin");
        let other = dir.join("keep.txt");
        std::fs::write(&old, b"old").unwrap();
        std::fs::write(&fresh, b"fresh").unwrap();
        std::fs::write(&other, b"other").unwrap();
        let past = SystemTime::now() - Duration::from_secs(2 * 60 * 60);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(past)
            .unwrap();

        prune_expired_pipeline_assets_in(&dir, SystemTime::now(), Duration::from_secs(60 * 60));
        assert!(!old.exists(), "expired asset should be pruned");
        assert!(fresh.exists(), "fresh asset should remain");
        assert!(other.exists(), "non-asset files should remain untouched");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
