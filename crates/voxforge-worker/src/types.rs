use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use voxforge_hardware::HardwareProfile;

/// Status lifecycle of a registered worker node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WorkerStatus {
    #[default]
    Ready,
    Busy,
    Draining,
    Offline,
}

/// Self-registration payload submitted by an autonomous worker node.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerRegistration {
    #[serde(default = "Uuid::new_v4")]
    pub worker_id: Uuid,
    pub hardware: HardwareProfile,
    pub models: Vec<String>,
    #[serde(default = "default_capacity")]
    pub capacity: u32,
    pub address: String,
}

fn default_capacity() -> u32 {
    4
}

/// Tracked state of a cluster worker node inside the coordinator pool.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerNode {
    pub worker_id: Uuid,
    pub hardware: HardwareProfile,
    pub models: Vec<String>,
    pub capacity: u32,
    pub address: String,
    pub status: WorkerStatus,
    pub active_jobs: u32,
    pub total_jobs_processed: u64,
    pub registered_at: DateTime<Utc>,
    pub last_heartbeat: DateTime<Utc>,
}

fn is_blocked_worker_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || o[0] == 0
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_worker_ip(std::net::IpAddr::V4(mapped));
            }
            let s = v6.segments();
            v6.is_unspecified() || v6.is_multicast() || (s[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Validate a worker base address before registration or dispatch. Only HTTP(S)
/// URLs with a host are accepted, and link-local/metadata/unspecified targets
/// are rejected even for private cluster deployments.
pub fn validate_worker_address(address: &str) -> Result<(), String> {
    let trimmed = address.trim();
    if trimmed.is_empty() {
        return Err("worker address cannot be empty".to_string());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|e| format!("invalid worker URL: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(format!(
            "unsupported worker URL scheme '{}'; only http and https are allowed",
            parsed.scheme()
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "worker URL must include a host".to_string())?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let lowered = host.to_ascii_lowercase();
    if lowered == "metadata.google.internal" || lowered.ends_with(".metadata.google.internal") {
        return Err("cloud metadata hostnames are forbidden".to_string());
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if is_blocked_worker_ip(ip) {
            return Err(format!(
                "worker address targets a forbidden link-local, unspecified, or multicast address ({ip})"
            ));
        }
    }
    Ok(())
}

impl WorkerNode {
    pub fn from_registration(reg: WorkerRegistration) -> Self {
        let now = Utc::now();
        Self {
            worker_id: reg.worker_id,
            hardware: reg.hardware,
            models: reg.models,
            capacity: reg.capacity,
            address: reg.address,
            status: WorkerStatus::Ready,
            active_jobs: 0,
            total_jobs_processed: 0,
            registered_at: now,
            last_heartbeat: now,
        }
    }

    /// Check if this worker can accept a job for the given engine/model ID.
    pub fn can_accept(&self, model: &str) -> bool {
        (self.status == WorkerStatus::Ready || self.status == WorkerStatus::Busy)
            && self.active_jobs < self.capacity
            && (model == "auto" || self.models.iter().any(|m| m == model))
    }
}
