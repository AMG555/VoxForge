use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::Json,
};
use serde::{Deserialize, Serialize};
use voxforge_core::error::ProblemDetails;
use voxforge_engine::{AbTestComparison, AbTestRunner, AbTestScenario};

use crate::routes::watermark::base64_encode;
use crate::state::AppState;

#[derive(Debug, Deserialize, Default)]
pub struct AbTestQuery {
    /// When true, include the exact synthesized WAV audio (base64) for both variants.
    pub include_audio: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct AbTestResponse {
    #[serde(flatten)]
    comparison: AbTestComparison,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_a_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_b_base64: Option<String>,
}

pub async fn run_ab_test(
    State(state): State<AppState>,
    Query(query): Query<AbTestQuery>,
    Json(scenario): Json<AbTestScenario>,
) -> Result<Json<AbTestResponse>, (StatusCode, Json<ProblemDetails>)> {
    if scenario.text.trim().is_empty() {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/empty-scenario-text".to_string(),
            title: "Empty Scenario Text".to_string(),
            status: StatusCode::BAD_REQUEST.as_u16(),
            detail: "A/B test scenario requires non-empty test text".to_string(),
            instance: "/v1/qa/ab-test".to_string(),
        };
        return Err((StatusCode::BAD_REQUEST, Json(err)));
    }

    if scenario.text.len() > 50_000 {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/input-too-large".to_string(),
            title: "Scenario Text Exceeds Limit".to_string(),
            status: StatusCode::BAD_REQUEST.as_u16(),
            detail: "The 'text' parameter cannot exceed 50,000 characters per scenario".to_string(),
            instance: "/v1/qa/ab-test".to_string(),
        };
        return Err((StatusCode::BAD_REQUEST, Json(err)));
    }

    let _sidecar_lease = if scenario_needs_sidecar(&state, &scenario).await {
        let lease = crate::sidecar_supervisor::begin_request_lease();
        let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
        Some(lease)
    } else {
        None
    };

    let runner = AbTestRunner::new(state.engine_registry.clone());
    let include_audio = query.include_audio.unwrap_or(false);

    let response = if include_audio {
        let (comparison, wav_a, wav_b) = runner
            .run_comparison_with_audio(&scenario)
            .await
            .map_err(map_ab_test_error)?;
        AbTestResponse {
            comparison,
            audio_a_base64: Some(base64_encode(&wav_a)),
            audio_b_base64: Some(base64_encode(&wav_b)),
        }
    } else {
        let comparison = runner
            .run_comparison(&scenario)
            .await
            .map_err(map_ab_test_error)?;
        AbTestResponse {
            comparison,
            audio_a_base64: None,
            audio_b_base64: None,
        }
    };

    Ok(Json(response))
}

async fn scenario_needs_sidecar(state: &AppState, scenario: &AbTestScenario) -> bool {
    for voice in [&scenario.variant_a.voice_id, &scenario.variant_b.voice_id] {
        let Ok((engine, _)) = state.engine_registry.resolve_voice(voice).await else {
            continue;
        };
        if crate::sidecar_supervisor::engine_voice_needs_sidecar(
            &state.engine_registry,
            engine.id(),
            voice,
            &scenario.text,
        )
        .await
        {
            return true;
        }
    }
    false
}

fn map_ab_test_error(e: voxforge_core::error::VoxForgeError) -> (StatusCode, Json<ProblemDetails>) {
    let problem = e.to_problem_details("/v1/qa/ab-test");
    (
        StatusCode::from_u16(problem.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        Json(problem),
    )
}
