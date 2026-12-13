//! REST endpoints for engine benchmarking.
//!
//! | Method | Path                    | Description                              |
//! |--------|-------------------------|------------------------------------------|
//! | GET    | `/v1/benchmark/results` | List latest benchmark results per engine |
//! | POST   | `/v1/benchmark/run`     | Trigger an async benchmark run           |

use axum::{extract::State, http::StatusCode, Json};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use voxforge_benchmark::{BenchmarkResult, BenchmarkRunner};

use crate::state::AppState;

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
pub async fn trigger_run(State(state): State<AppState>) -> StatusCode {
    if BENCHMARK_RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return StatusCode::CONFLICT;
    }

    let registry = state.engine_registry.clone();
    let store = state.benchmark_store.clone();

    tokio::spawn(async move {
        let _guard = BenchmarkRunGuard;
        let runner = BenchmarkRunner::new(registry, store);
        runner.run_all().await;
    });

    StatusCode::ACCEPTED
}
