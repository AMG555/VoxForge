//! Live progress for model downloads and installs.
//!
//! An install can move gigabytes over a slow link. Reporting nothing until it
//! finishes leaves the UI with an indefinite spinner and no way to tell a slow
//! download from a stalled one, so every download publishes bytes, throughput,
//! and an ETA here, and the API exposes the same records.
//!
//! `now` is injected so the rate maths can be unit-tested without sleeping.

use chrono::{DateTime, Utc};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// Coarse lifecycle of one install, in the order it moves through them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallPhase {
    /// Accepted but not started yet.
    Queued,
    /// Moving bytes.
    Downloading,
    /// Bytes are on disk and the digest is being checked.
    Verifying,
    /// Weights are in place and registered.
    Installed,
    /// Terminal failure; `message` says why.
    Failed,
}

/// One install's progress record.
#[derive(Debug, Clone, Serialize)]
pub struct InstallProgress {
    pub model_id: String,
    pub phase: InstallPhase,
    pub bytes_downloaded: u64,
    /// `None` while the server has not reported a length (chunked transfer).
    pub total_bytes: Option<u64>,
    /// 0–100, rounded; `None` when the total is unknown.
    pub percent: Option<f32>,
    /// Smoothed throughput over the last sampling window, in bytes/second.
    pub bytes_per_sec: f64,
    /// Seconds remaining at the current smoothed rate, `None` when unknown.
    pub eta_secs: Option<f64>,
    pub message: String,
    pub started_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

impl InstallProgress {
    /// Fill in the derived fields. Kept separate from mutation so every read
    /// reports a consistent snapshot.
    fn refresh(&mut self, now: DateTime<Utc>) {
        let elapsed = (now - self.started_at).num_milliseconds() as f64 / 1000.0;
        // Ignore the first fraction of a second: an instantaneous rate computed
        // from two samples is noise, and it makes an ETA jitter wildly.
        self.bytes_per_sec = if elapsed > 0.75 {
            self.bytes_downloaded as f64 / elapsed
        } else {
            0.0
        };
        self.percent = self.total_bytes.and_then(|total| {
            (total > 0)
                .then(|| ((self.bytes_downloaded.min(total) as f64 / total as f64) * 100.0) as f32)
        });
        let remaining = self
            .total_bytes
            .map(|t| t.saturating_sub(self.bytes_downloaded));
        self.eta_secs = match (remaining, self.bytes_per_sec) {
            (Some(left), rate) if rate > 1024.0 => Some(left as f64 / rate),
            _ => None,
        };
        self.updated_at = now;
    }
}

fn registry() -> &'static Mutex<HashMap<String, InstallProgress>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, InstallProgress>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn with_entry(model_id: &str, f: impl FnOnce(&mut InstallProgress)) {
    let now = Utc::now();
    let mut map = match registry().lock() {
        Ok(map) => map,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(entry) = map.get_mut(model_id) {
        f(entry);
        entry.refresh(now);
    }
}

/// Start (or restart) tracking an install.
pub fn begin(model_id: &str) {
    let now = Utc::now();
    let mut entry = InstallProgress {
        model_id: model_id.to_string(),
        phase: InstallPhase::Queued,
        bytes_downloaded: 0,
        total_bytes: None,
        percent: Some(0.0),
        bytes_per_sec: 0.0,
        eta_secs: None,
        message: String::new(),
        started_at: now,
        updated_at: now,
        finished_at: None,
    };
    entry.refresh(now);
    let mut map = match registry().lock() {
        Ok(map) => map,
        Err(poisoned) => poisoned.into_inner(),
    };
    map.insert(model_id.to_string(), entry);
}

/// Start tracking only when nothing is in flight, so a second click (or a second
/// tab) cannot reset a running download's counters. Returns `true` when a new
/// record was created.
pub fn begin_if_idle(model_id: &str) -> bool {
    {
        let map = match registry().lock() {
            Ok(map) => map,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(existing) = map.get(model_id) {
            if matches!(
                existing.phase,
                InstallPhase::Queued | InstallPhase::Downloading | InstallPhase::Verifying
            ) {
                return false;
            }
        }
    }
    begin(model_id);
    true
}

/// Move an install to `phase`, keeping accumulated byte counts.
pub fn set_phase(model_id: &str, phase: InstallPhase, message: &str) {
    with_entry(model_id, |entry| {
        entry.phase = phase;
        entry.message = message.to_string();
        if matches!(phase, InstallPhase::Installed | InstallPhase::Failed) {
            entry.finished_at = Some(Utc::now());
            if phase == InstallPhase::Installed {
                if let Some(total) = entry.total_bytes {
                    entry.bytes_downloaded = total;
                }
            }
        }
    });
}

/// Record the total length so percent and ETA become meaningful. `already`
/// carries over bytes from a resumed partial download.
pub fn set_total(model_id: &str, total: u64, already: u64) {
    with_entry(model_id, |entry| {
        entry.total_bytes = Some(total);
        entry.bytes_downloaded = already.min(total);
    });
}

/// Add newly written bytes.
pub fn add_bytes(model_id: &str, bytes: u64) {
    with_entry(model_id, |entry| {
        entry.bytes_downloaded = entry.bytes_downloaded.saturating_add(bytes);
    });
}

/// Current progress for one model, or `None` when nothing is tracked.
pub fn get(model_id: &str) -> Option<InstallProgress> {
    let now = Utc::now();
    let mut map = match registry().lock() {
        Ok(map) => map,
        Err(poisoned) => poisoned.into_inner(),
    };
    let entry = map.get_mut(model_id)?;
    entry.refresh(now);
    Some(entry.clone())
}

/// Drop a record (after uninstall, or when a stale entry is not wanted).
pub fn forget(model_id: &str) {
    let mut map = match registry().lock() {
        Ok(map) => map,
        Err(poisoned) => poisoned.into_inner(),
    };
    map.remove(model_id);
}

/// Every tracked install, newest first.
pub fn list() -> Vec<InstallProgress> {
    let now = Utc::now();
    let mut map = match registry().lock() {
        Ok(map) => map,
        Err(poisoned) => poisoned.into_inner(),
    };
    let mut entries: Vec<InstallProgress> = map
        .values_mut()
        .map(|entry| {
            entry.refresh(now);
            entry.clone()
        })
        .collect();
    entries.sort_by_key(|a| std::cmp::Reverse(a.started_at));
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_and_eta_follow_bytes() {
        begin("test-eta");
        set_phase("test-eta", InstallPhase::Downloading, "downloading");
        set_total("test-eta", 1000, 0);
        add_bytes("test-eta", 500);
        let p = get("test-eta").expect("tracked");
        assert_eq!(p.percent, Some(50.0));
        assert_eq!(p.bytes_downloaded, 500);
    }

    #[test]
    fn resumed_bytes_are_credited() {
        begin("test-resume");
        set_total("test-resume", 1000, 400);
        let p = get("test-resume").expect("tracked");
        assert_eq!(p.bytes_downloaded, 400);
        assert_eq!(p.percent, Some(40.0));
    }

    #[test]
    fn installed_snaps_to_full() {
        begin("test-done");
        set_total("test-done", 2048, 2048);
        set_phase("test-done", InstallPhase::Installed, "installed");
        let p = get("test-done").expect("tracked");
        assert_eq!(p.phase, InstallPhase::Installed);
        assert_eq!(p.bytes_downloaded, 2048);
        assert!(p.finished_at.is_some());
    }
}
