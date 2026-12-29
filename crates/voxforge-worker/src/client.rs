use std::time::Duration;
use voxforge_core::error::{Result, VoxForgeError};

use crate::types::{validate_worker_address, WorkerNode};

/// Maximum accepted worker response size (audio synthesis payloads).
const MAX_WORKER_RESPONSE_BYTES: u64 = 64 * 1024 * 1024;

/// Client used by coordinator to dispatch synthesis requests to remote worker nodes.
#[derive(Clone)]
pub struct WorkerClient {
    client: reqwest::Client,
}

impl Default for WorkerClient {
    fn default() -> Self {
        Self::new()
    }
}

impl WorkerClient {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|e| {
                tracing::warn!(
                    error = %e,
                    "Failed to build worker HTTP client with timeout; using default client"
                );
                reqwest::Client::default()
            });
        Self { client }
    }

    /// Dispatch a synthesis payload to the worker node at its registered address.
    pub async fn dispatch_raw(
        &self,
        worker: &WorkerNode,
        payload: &serde_json::Value,
    ) -> Result<Vec<u8>> {
        validate_worker_address(&worker.address).map_err(|e| {
            VoxForgeError::Engine(format!(
                "Worker {} has an unsafe address: {}",
                worker.worker_id, e
            ))
        })?;
        let url = format!("{}/v1/audio/speech", worker.address.trim_end_matches('/'));

        let response = self
            .client
            .post(&url)
            .json(payload)
            .send()
            .await
            .map_err(|e| {
                VoxForgeError::Engine(format!(
                    "Failed to connect to worker {} at {}: {}",
                    worker.worker_id, url, e
                ))
            })?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response
                .text()
                .await
                .unwrap_or_else(|_| "Unknown error".to_string());
            return Err(VoxForgeError::Engine(format!(
                "Worker {} returned error {}: {}",
                worker.worker_id, status, body
            )));
        }

        if let Some(len) = response.content_length() {
            if len > MAX_WORKER_RESPONSE_BYTES {
                return Err(VoxForgeError::Engine(format!(
                    "Worker {} response exceeds the 64MB limit ({} bytes)",
                    worker.worker_id, len
                )));
            }
        }

        let mut bytes = Vec::new();
        let mut response = response;
        while let Some(chunk) = response.chunk().await.map_err(|e| {
            VoxForgeError::Engine(format!(
                "Failed to read audio stream from worker {}: {}",
                worker.worker_id, e
            ))
        })? {
            if bytes.len() as u64 + chunk.len() as u64 > MAX_WORKER_RESPONSE_BYTES {
                return Err(VoxForgeError::Engine(format!(
                    "Worker {} response exceeds the 64MB limit",
                    worker.worker_id
                )));
            }
            bytes.extend_from_slice(&chunk);
        }

        Ok(bytes)
    }
}
