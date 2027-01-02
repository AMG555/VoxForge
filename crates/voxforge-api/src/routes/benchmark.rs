//! REST endpoints for engine benchmarking.
//!
//! | Method | Path                    | Description                              |
//! |--------|-------------------------|------------------------------------------|
//! | GET    | `/v1/benchmark/results` | List latest benchmark results per engine |
//! | POST   | `/v1/benchmark/run`     | Trigger an async benchmark run           |

use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use voxforge_benchmark::{BenchmarkResult, BenchmarkRunner};
use voxforge_core::error::ProblemDetails;

use crate::state::AppState;

/// Build an RFC 9457 problem-details body (matches the API-wide error contract; the
/// endpoint previously returned a bare status with no body a client could read).
fn problem(status: StatusCode, title: &str, detail: String) -> Response {
    let body = ProblemDetails {
        problem_type: format!("https://www.voxforge.run.place/errors/{}", slugify(title)),
        title: title.to_string(),
        status: status.as_u16(),
        detail,
        instance: "/v1/benchmark/run".to_string(),
    };
    (status, Json(body)).into_response()
}

fn slugify(title: &str) -> String {
    title
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string()
}

/// Guards against overlapping benchmark runs: a full `run_all()` saturates CPU/GPU,
/// so concurrent POSTs must not stack unbounded workloads.
static BENCHMARK_RUNNING: AtomicBool = AtomicBool::new(false);

/// Clears [`BENCHMARK_RUNNING`] on drop, so a panic inside `run_all()` cannot leave
/// the endpoint permanently returning 409 until the server restarts.
struct BenchmarkRunGuard;

impl Drop for BenchmarkRunGuard {
    fn drop(&mut self) {
        BENCHMARK_RUNNING.store(false, Ordering::Release);
    }
}

#[derive(Serialize)]
pub struct BenchmarkListResponse {
    pub count: usize,
    pub results: Vec<BenchmarkResult>,
}

/// `GET /v1/benchmark/results` — return all stored benchmark scorecards.
pub async fn list_results(State(state): State<AppState>) -> Json<BenchmarkListResponse> {
    let results = state.benchmark_store.list().await;
    Json(BenchmarkListResponse {
        count: results.len(),
        results,
    })
}

/// `POST /v1/benchmark/run` — trigger a full benchmark run in the background.
///
/// Returns 202 Accepted immediately; results become available via GET after
/// the run completes (typically a few seconds for local engines). Returns 409
/// if a run is already in flight.
pub async fn trigger_run(State(state): State<AppState>) -> Response {
    if BENCHMARK_RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return problem(
            StatusCode::CONFLICT,
            "Benchmark Already Running",
            "A benchmark run is already in progress; wait for it to finish and retry.".to_string(),
        );
    }

    let registry = state.engine_registry.clone();
    let store = state.benchmark_store.clone();

    tokio::spawn(async move {
        let _guard = BenchmarkRunGuard;
        let runner = BenchmarkRunner::new(registry, store);
        runner.run_all().await;
    });

    (
        StatusCode::ACCEPTED,
        Json(serde_json::json!({
            "status": "accepted",
            "message": "Benchmark run started; poll GET /v1/benchmark/results for scorecards."
        })),
    )
        .into_response()
}
