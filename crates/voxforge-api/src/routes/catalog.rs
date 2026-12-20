//! REST endpoints for Model Catalog and Weights Management.
//!
//! | Method | Path                             | Description                                  |
//! |--------|----------------------------------|----------------------------------------------|
//! | GET    | `/v1/catalog/models`             | Browse curated model catalogue with filters  |
//! | GET    | `/v1/catalog/models/{id}`        | Get single model details and status          |
//! | POST   | `/v1/catalog/models/{id}/install`| Download & register model weights            |
//! | DELETE | `/v1/catalog/models/{id}`        | Remove installed weights from storage        |
//! | GET    | `/v1/catalog/max-setup`          | Tier-aware one-click max setup plan          |
//! | POST   | `/v1/catalog/max-setup/install`  | Install every missing model in that plan     |

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use voxforge_catalog::{
    installed_model_ids, missing_model_ids, CatalogItem, InstallPhase, InstallProgress,
    MaxSetupPlan, ModelType,
};
use voxforge_core::error::ProblemDetails;
use voxforge_hardware::HardwareProfile;

use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct CatalogQuery {
    #[serde(rename = "type", default)]
    pub model_type: Option<String>,
    #[serde(default)]
    pub installed_only: Option<bool>,
}

/// `?background=true` detaches the install from the HTTP request.
#[derive(Debug, Deserialize)]
pub struct InstallQuery {
    #[serde(default)]
    pub background: Option<bool>,
}

/// `202 Accepted` body for a background install.
#[derive(Debug, Serialize)]
pub struct InstallAcceptedResponse {
    pub model_id: String,
    pub status: &'static str,
    /// Present unless the job finished between accept and serialization.
    pub progress: Option<InstallProgress>,
}

#[derive(Debug, Serialize)]
pub struct InstallListResponse {
    pub count: usize,
    pub installs: Vec<InstallProgress>,
}

#[derive(Debug, Serialize)]
pub struct CatalogListResponse {
    pub count: usize,
    pub hardware: HardwareProfile,
    pub models: Vec<CatalogItem>,
}

/// Result of accepting (or completing) a max-setup install request.
#[derive(Debug, Serialize)]
pub struct MaxSetupInstallResponse {
    /// `accepted` (background job started), `completed`, or `partial`.
    pub status: &'static str,
    pub tier: voxforge_hardware::HardwareTier,
    pub queued_model_ids: Vec<String>,
    pub skipped_installed_ids: Vec<String>,
    pub skipped_in_flight_ids: Vec<String>,
    pub failed_model_ids: Vec<String>,
    pub progress: Vec<InstallProgress>,
}

/// `GET /v1/catalog/max-setup` — recommended one-click setup for host tier.
pub async fn get_max_setup_plan(State(state): State<AppState>) -> Json<MaxSetupPlan> {
    let plan = state
        .model_catalog
        .max_setup_plan(&state.hardware_profile)
        .await;
    Json(plan)
}

/// `POST /v1/catalog/max-setup/install` — queue every missing model in the
/// max-setup plan, skipping models already installed anywhere on the system.
///
/// With `?background=true` the installs run sequentially in a background task
/// and the call returns `202 Accepted`; otherwise it blocks and reports the
/// completed/partial result.
pub async fn install_max_setup(
    State(state): State<AppState>,
    Query(query): Query<InstallQuery>,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    let background = query.background.unwrap_or(false);
    let plan = state
        .model_catalog
        .max_setup_plan(&state.hardware_profile)
        .await;

    let skipped_installed_ids = installed_model_ids(&plan);
    let mut queued_model_ids = Vec::new();
    let mut skipped_in_flight_ids = Vec::new();
    for id in missing_model_ids(&plan) {
        if voxforge_catalog::progress::begin_if_idle(&id) {
            voxforge_catalog::progress::set_phase(
                &id,
                InstallPhase::Queued,
                "Queued for max setup",
            );
            queued_model_ids.push(id);
        } else {
            skipped_in_flight_ids.push(id);
        }
    }

    let tier = plan.tier;
    if background {
        if queued_model_ids.is_empty() {
            let progress = collect_max_setup_progress(&queued_model_ids, &skipped_in_flight_ids);
            return Ok((
                StatusCode::OK,
                Json(MaxSetupInstallResponse {
                    status: "completed",
                    tier,
                    queued_model_ids,
                    skipped_installed_ids,
                    skipped_in_flight_ids,
                    failed_model_ids: Vec::new(),
                    progress,
                }),
            )
                .into_response());
        }
        let catalog = state.model_catalog.clone();
        let hardware = state.hardware_profile.clone();
        let ids_for_task = queued_model_ids.clone();
        tokio::spawn(async move {
            for id in ids_for_task {
                if let Err(e) = catalog.install(&id, &hardware).await {
                    tracing::error!(model = %id, error = %e, "Max setup model install failed");
                }
            }
        });
        let progress = collect_max_setup_progress(&queued_model_ids, &skipped_in_flight_ids);
        return Ok((
            StatusCode::ACCEPTED,
            Json(MaxSetupInstallResponse {
                status: "accepted",
                tier,
                queued_model_ids,
                skipped_installed_ids,
                skipped_in_flight_ids,
                failed_model_ids: Vec::new(),
                progress,
            }),
        )
            .into_response());
    }

    let mut failed_model_ids = Vec::new();
    for id in &queued_model_ids {
        if let Err(e) = state
            .model_catalog
            .install(id, &state.hardware_profile)
            .await
        {
            tracing::error!(model = %id, error = %e, "Max setup model install failed");
            failed_model_ids.push(id.clone());
        }
    }
    let status = if failed_model_ids.is_empty() {
        "completed"
    } else {
        "partial"
    };
    let progress = collect_max_setup_progress(&queued_model_ids, &skipped_in_flight_ids);
    Ok((
        StatusCode::OK,
        Json(MaxSetupInstallResponse {
            status,
            tier,
            queued_model_ids,
            skipped_installed_ids,
            skipped_in_flight_ids,
            failed_model_ids,
            progress,
        }),
    )
        .into_response())
}

fn collect_max_setup_progress(
    queued_model_ids: &[String],
    skipped_in_flight_ids: &[String],
) -> Vec<InstallProgress> {
    queued_model_ids
        .iter()
        .chain(skipped_in_flight_ids.iter())
        .filter_map(|id| voxforge_catalog::progress::get(id))
        .collect()
}

/// `GET /v1/catalog/models` — browse model weights catalogue.
pub async fn list_catalog_models(
    State(state): State<AppState>,
    Query(query): Query<CatalogQuery>,
) -> Json<CatalogListResponse> {
    let filter_type = query
        .model_type
        .as_deref()
        .and_then(|t| match t.to_lowercase().as_str() {
            "tts" => Some(ModelType::Tts),
            "asr" => Some(ModelType::Asr),
            "vad" => Some(ModelType::Vad),
            "diarizer" => Some(ModelType::Diarizer),
            _ => None,
        });

    let installed_only = query.installed_only.unwrap_or(false);
    let models = state
        .model_catalog
        .list_for_hardware(filter_type, installed_only, &state.hardware_profile)
        .await;

    Json(CatalogListResponse {
        count: models.len(),
        hardware: state.hardware_profile.clone(),
        models,
    })
}

/// `GET /v1/catalog/models/{id}` — retrieve single model package information.
pub async fn get_catalog_model(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<CatalogItem>, (StatusCode, Json<ProblemDetails>)> {
    match state
        .model_catalog
        .get_for_hardware(&id, &state.hardware_profile)
        .await
    {
        Some(item) => Ok(Json(item)),
        None => Err((
            StatusCode::NOT_FOUND,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/model-not-found".to_string(),
                title: "Model Not Found".to_string(),
                status: 404,
                detail: format!("Model '{id}' not found in catalogue"),
                instance: format!("/v1/catalog/models/{id}"),
            }),
        )),
    }
}

/// `POST /v1/catalog/models/{id}/install` — download and install model weights.
///
/// Without `?background=true` this blocks until the weights are on disk and
/// returns the installed entry, which is what scripts expect. With it, the
/// download is detached from the request so closing the tab cannot abort it, and
/// the call returns `202 Accepted` immediately; progress then comes from
/// `/v1/catalog/installs/{id}`.
pub async fn install_catalog_model(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<InstallQuery>,
) -> Result<axum::response::Response, (StatusCode, Json<ProblemDetails>)> {
    if query.background.unwrap_or(false) {
        let canonical = voxforge_catalog::ModelCatalogStore::canonical_model_id(&id).to_string();
        // Starting a second download for a model already in flight would reset the
        // byte counters and pull the same weights twice.
        if voxforge_catalog::progress::begin_if_idle(&canonical) {
            let catalog = state.model_catalog.clone();
            let hardware = state.hardware_profile.clone();
            let target = id.clone();
            tokio::spawn(async move {
                if let Err(e) = catalog.install(&target, &hardware).await {
                    tracing::error!(model = %target, error = %e, "Background model install failed");
                }
            });
        }
        let body = InstallAcceptedResponse {
            model_id: id,
            status: "accepted",
            progress: voxforge_catalog::progress::get(&canonical),
        };
        return Ok((StatusCode::ACCEPTED, Json(body)).into_response());
    }

    install_and_respond(&state, &id).await
}

async fn install_and_respond(
    state: &AppState,
    id: &str,
) -> Result<axum::response::Response, (StatusCode, Json<ProblemDetails>)> {
    match state
        .model_catalog
        .install(id, &state.hardware_profile)
        .await
    {
        Ok(item) => Ok(Json(item).into_response()),
        Err(e) => {
            let status = match e {
                voxforge_core::error::VoxForgeError::HardwareUnsupported(_) => {
                    StatusCode::BAD_REQUEST
                }
                voxforge_core::error::VoxForgeError::Engine(ref msg)
                    if msg.contains("not found") =>
                {
                    StatusCode::NOT_FOUND
                }
                voxforge_core::error::VoxForgeError::Engine(ref msg)
                    if msg.contains("Failed to download") =>
                {
                    StatusCode::BAD_GATEWAY
                }
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            Err((
                status,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/install-failed".to_string(),
                    title: "Model Installation Failed".to_string(),
                    status: status.as_u16(),
                    detail: e.to_string(),
                    instance: format!("/v1/catalog/models/{id}/install"),
                }),
            ))
        }
    }
}

/// `DELETE /v1/catalog/models/{id}` — remove local model weights.
pub async fn uninstall_catalog_model(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<CatalogItem>, (StatusCode, Json<ProblemDetails>)> {
    match state.model_catalog.uninstall(&id).await {
        Ok(item) => Ok(Json(item)),
        Err(e) => {
            let status = match e {
                voxforge_core::error::VoxForgeError::Engine(ref msg)
                    if msg.contains("not found") =>
                {
                    StatusCode::NOT_FOUND
                }
                voxforge_core::error::VoxForgeError::Engine(ref msg)
                    if msg.contains("not currently installed") =>
                {
                    StatusCode::BAD_REQUEST
                }
                voxforge_core::error::VoxForgeError::Engine(ref msg)
                    if msg.contains("externally managed") =>
                {
                    StatusCode::CONFLICT
                }
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            Err((
                status,
                Json(ProblemDetails {
                    problem_type: "https://voxforge.org/errors/uninstall-failed".to_string(),
                    title: "Model Uninstallation Failed".to_string(),
                    status: status.as_u16(),
                    detail: e.to_string(),
                    instance: format!("/v1/catalog/models/{id}"),
                }),
            ))
        }
    }
}

/// `GET /v1/catalog/installs` — live progress for tracked installs.
pub async fn list_catalog_installs() -> Json<InstallListResponse> {
    let installs = voxforge_catalog::progress::list();
    Json(InstallListResponse {
        count: installs.len(),
        installs,
    })
}

/// `GET /v1/catalog/installs/{id}` — live progress for one model download.
pub async fn get_catalog_install(
    Path(id): Path<String>,
) -> Result<Json<InstallProgress>, (StatusCode, Json<ProblemDetails>)> {
    let canonical = voxforge_catalog::ModelCatalogStore::canonical_model_id(&id);
    match voxforge_catalog::progress::get(canonical) {
        Some(progress) => Ok(Json(progress)),
        None => Err((
            StatusCode::NOT_FOUND,
            Json(ProblemDetails {
                problem_type: "https://voxforge.org/errors/install-not-tracked".to_string(),
                title: "Install Not Tracked".to_string(),
                status: 404,
                detail: format!("No install progress is being tracked for model '{id}'"),
                instance: format!("/v1/catalog/installs/{id}"),
            }),
        )),
    }
}
