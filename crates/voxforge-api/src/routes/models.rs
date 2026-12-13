use crate::state::AppState;
use axum::{extract::State, response::Json};
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// Unix timestamp (seconds) captured once at process start. Used as the `created`
/// field of every model card: the catalog has no real per-engine build time, so a
/// stable, honest server-start value replaces the previous hardcoded constant.
static SERVER_START_UNIX: LazyLock<u64> = LazyLock::new(|| {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
});

#[derive(Debug, Serialize, Deserialize)]
pub struct ModelCard {
    pub id: String,
    pub object: &'static str,
    pub created: u64,
    pub owned_by: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ModelListResponse {
    pub object: &'static str,
    pub data: Vec<ModelCard>,
}

pub async fn list_models(State(state): State<AppState>) -> Json<ModelListResponse> {
    let engines = state.engine_registry.list_engines().await;
    let data = engines
        .into_iter()
        .map(|eng| ModelCard {
            id: eng,
            object: "model",
            created: *SERVER_START_UNIX,
            owned_by: "voxforge".to_string(),
        })
        .collect();

    Json(ModelListResponse {
        object: "list",
        data,
    })
}
