/// REST endpoints for voice CI/CD regression testing.
///
/// | Method | Path                           | Description                              |
/// |--------|--------------------------------|------------------------------------------|
/// | GET    | `/v1/voice-ci/profiles`        | List all stored voice quality profiles   |
/// | POST   | `/v1/voice-ci/profiles`        | Create / update a voice quality profile  |
/// | POST   | `/v1/voice-ci/compare`         | Compare current engine output vs profile |
use axum::{extract::State, http::StatusCode, Json};
use voxforge_core::error::ProblemDetails;

use crate::state::AppState;

pub use voxforge_benchmark::{
    capture_profile, compare_profile, CompareRequest, CreateProfileRequest, ProfileStore,
    SentenceResult, VoiceCiError, VoiceProfile, VoiceRegressionReport,
};

fn voice_ci_error(err: VoiceCiError, instance: &str) -> (StatusCode, Json<ProblemDetails>) {
    let (status, problem_type, title) = match &err {
        VoiceCiError::EngineNotFound { .. } => (
            StatusCode::NOT_FOUND,
            "https://www.voxforge.run.place/errors/engine-not-found",
            "Engine Not Found",
        ),
        VoiceCiError::ProfileNotFound { .. } => (
            StatusCode::NOT_FOUND,
            "https://www.voxforge.run.place/errors/profile-not-found",
            "Profile Not Found",
        ),
        VoiceCiError::ReferencedEngineMissing { .. } => (
            StatusCode::UNPROCESSABLE_ENTITY,
            "https://www.voxforge.run.place/errors/engine-not-found",
            "Engine Not Registered",
        ),
    };
    (
        status,
        Json(ProblemDetails {
            problem_type: problem_type.to_string(),
            title: title.to_string(),
            status: status.as_u16(),
            detail: err.to_string(),
            instance: instance.to_string(),
        }),
    )
}

/// `GET /v1/voice-ci/profiles`
pub async fn list_profiles(State(state): State<AppState>) -> Json<Vec<VoiceProfile>> {
    Json(state.voice_ci_store.list().await)
}

/// `POST /v1/voice-ci/profiles` — run benchmark sentences and capture baseline.
pub async fn create_profile(
    State(state): State<AppState>,
    Json(body): Json<CreateProfileRequest>,
) -> Result<(StatusCode, Json<VoiceProfile>), (StatusCode, Json<ProblemDetails>)> {
    let profile_id = format!("{}:{}", body.engine_id, body.voice_id);
    let created = state.voice_ci_store.get(&profile_id).await.is_none();
    let _sidecar_lease = if crate::sidecar_supervisor::engine_voice_needs_sidecar(
        &state.engine_registry,
        &body.engine_id,
        &body.voice_id,
        "",
    )
    .await
    {
        let lease = crate::sidecar_supervisor::begin_request_lease();
        let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
        Some(lease)
    } else {
        None
    };

    let profile = capture_profile(
        &state.voice_ci_store,
        &state.engine_registry,
        &body.engine_id,
        &body.voice_id,
    )
    .await
    .map_err(|err| voice_ci_error(err, "/v1/voice-ci/profiles"))?;

    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(profile)))
}

/// `POST /v1/voice-ci/compare` — compare current engine output against a stored profile.
pub async fn compare(
    State(state): State<AppState>,
    Json(body): Json<CompareRequest>,
) -> Result<Json<VoiceRegressionReport>, (StatusCode, Json<ProblemDetails>)> {
    let needs_sidecar = match state.voice_ci_store.get(&body.profile_id).await {
        Some(profile) => {
            crate::sidecar_supervisor::engine_voice_needs_sidecar(
                &state.engine_registry,
                &profile.engine_id,
                &profile.voice_id,
                "",
            )
            .await
        }
        None => false,
    };
    let _sidecar_lease = if needs_sidecar {
        let lease = crate::sidecar_supervisor::begin_request_lease();
        let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
        Some(lease)
    } else {
        None
    };
    let report = compare_profile(
        &state.voice_ci_store,
        &state.engine_registry,
        &body.profile_id,
        body.latency_threshold_pct,
        body.success_threshold,
    )
    .await
    .map_err(|err| voice_ci_error(err, "/v1/voice-ci/compare"))?;

    Ok(Json(report))
}
