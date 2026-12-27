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
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};

/// How far back the throughput estimate looks. Short enough to react to a
/// stall or a burst, long enough that HTTP chunk jitter does not swing the ETA.
const RATE_WINDOW_MS: i64 = 6_000;

/// A download with no newly written bytes for this long is reported as stalled.
/// Short enough to surface a dead connection, long enough that a slow CDN
/// response or TLS renegotiation is not mislabelled.
const STALL_AFTER_SECS: i64 = 15;

/// Coarse lifecycle of one install, in the order it moves through them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallPhase {
    /// Accepted but not started yet.
    Queued,
    /// Moving bytes.
    Downloading,
    /// Every range is on disk and the pieces are being stitched together.
    Assembling,
    /// Bytes are on disk and the digest is being checked.
    Verifying,
    /// Weights are in place and registered.
    Installed,
    /// Terminal failure; `message` says why.
    Failed,
}

impl InstallPhase {
    /// Phases in which an install still owns the model and must not be restarted.
    pub fn is_active(self) -> bool {
        matches!(
            self,
            InstallPhase::Queued
                | InstallPhase::Downloading
                | InstallPhase::Assembling
                | InstallPhase::Verifying
        )
    }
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
    /// Mean throughput over the last few seconds, in bytes/second.
    pub bytes_per_sec: f64,
    /// Seconds remaining at the current rate, `None` when unknown.
    pub eta_secs: Option<f64>,
    /// True only while downloading with no new bytes for [`STALL_AFTER_SECS`].
    /// Phases that are not moving bytes (queued, assembling, verifying) are
    /// never reported as stalled.
    pub stalled: bool,
    pub message: String,
    pub started_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
    /// `(sampled_at, bytes_downloaded)` pairs backing the rate estimate.
    #[serde(skip)]
    samples: VecDeque<(DateTime<Utc>, u64)>,
    /// When the byte counter last advanced (or the phase last started).
    #[serde(skip)]
    last_progress_at: DateTime<Utc>,
}

impl InstallProgress {
    fn new(model_id: &str, now: DateTime<Utc>) -> Self {
        Self {
            model_id: model_id.to_string(),
            phase: InstallPhase::Queued,
            bytes_downloaded: 0,
            total_bytes: None,
            percent: Some(0.0),
            bytes_per_sec: 0.0,
            eta_secs: None,
            stalled: false,
            message: String::new(),
            started_at: now,
            updated_at: now,
            finished_at: None,
            samples: VecDeque::from([(now, 0)]),
            last_progress_at: now,
        }
    }

    /// Fill in the derived fields. Kept separate from mutation so every read
    /// reports a consistent snapshot.
    fn refresh(&mut self, now: DateTime<Utc>) {
        self.push_sample(now);

        let downloading = self.phase == InstallPhase::Downloading;
        // Throughput and ETA only exist while bytes are actually moving. In
        // queued/assembling/verifying phases a stale rate from the completed
        // download would otherwise keep describing work that is not happening.
        self.bytes_per_sec = if downloading {
            match (self.samples.front(), self.samples.back()) {
                (Some((first_at, first_bytes)), Some((last_at, last_bytes)))
                    if last_bytes > first_bytes =>
                {
                    let secs = (*last_at - *first_at).num_milliseconds() as f64 / 1000.0;
                    if secs >= 0.5 {
                        (*last_bytes - *first_bytes) as f64 / secs
                    } else {
                        0.0
                    }
                }
                _ => 0.0,
            }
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
        self.eta_secs = if downloading {
            match (remaining, self.bytes_per_sec) {
                (Some(left), rate) if rate > 1024.0 => Some(left as f64 / rate),
                _ => None,
            }
        } else {
            None
        };
        self.stalled =
            downloading && (now - self.last_progress_at).num_seconds() >= STALL_AFTER_SECS;
        self.updated_at = now;
    }

    /// Append the current byte count and drop samples older than the window.
    fn push_sample(&mut self, now: DateTime<Utc>) {
        // Bytes arrive as thousands of tiny reads. Sampling every one fills the
        // window with samples from the same few milliseconds, leaving the rate
        // either undefined or wildly noisy; one sample per 100 ms is plenty to
        // see a burst or a stall.
        if let Some((last_at, _)) = self.samples.back() {
            if (now - *last_at).num_milliseconds() < 100 {
                return;
            }
        }
        self.samples.push_back((now, self.bytes_downloaded));
        let cutoff = now - chrono::Duration::milliseconds(RATE_WINDOW_MS);
        while self.samples.len() > 2 {
            match self.samples.front() {
                Some((at, _)) if *at < cutoff => {
                    self.samples.pop_front();
                }
                _ => break,
            }
        }
        while self.samples.len() > 256 {
            self.samples.pop_front();
        }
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
    let mut entry = InstallProgress::new(model_id, now);
    entry.refresh(now);
    let mut map = match registry().lock() {
        Ok(map) => map,
        Err(poisoned) => poisoned.into_inner(),
    };
    map.insert(model_id.to_string(), entry);
}

/// Start tracking only when nothing is in flight, so a second click (or a second
/// tab) cannot reset a running download's counters. Returns `true` when a new
/// record was created. The check and insert happen under one lock so two
/// concurrent requests cannot both claim the same model.
pub fn begin_if_idle(model_id: &str) -> bool {
    let now = Utc::now();
    let mut map = match registry().lock() {
        Ok(map) => map,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(existing) = map.get(model_id) {
        if existing.phase.is_active() {
            return false;
        }
    }
    let mut entry = InstallProgress::new(model_id, now);
    entry.refresh(now);
    map.insert(model_id.to_string(), entry);
    true
}

/// Ensure a progress record exists without resetting an install that is already
/// in flight. Used by the install pipeline after the API layer (or `install`
/// itself) has claimed the model.
pub fn ensure_active(model_id: &str) -> bool {
    begin_if_idle(model_id)
}

/// Move an install to `phase`, keeping accumulated byte counts.
pub fn set_phase(model_id: &str, phase: InstallPhase, message: &str) {
    let now = Utc::now();
    with_entry(model_id, |entry| {
        entry.phase = phase;
        entry.message = message.to_string();
        // Starting a new phase resets the inactivity clock: time spent queued or
        // waiting for the next stage is not a stalled transfer.
        entry.last_progress_at = now;
        if phase.is_active() {
            entry.finished_at = None;
        }
        if matches!(phase, InstallPhase::Installed | InstallPhase::Failed) {
            entry.finished_at = Some(now);
            if phase == InstallPhase::Installed {
                if let Some(total) = entry.total_bytes {
                    entry.bytes_downloaded = total;
                }
            }
        }
    });
}

/// Record the total length so percent and ETA become meaningful. `already`
/// carries over bytes from a resumed partial download; those bytes are progress
/// but they are not throughput, so the rate window restarts here.
pub fn set_total(model_id: &str, total: u64, already: u64) {
    let now = Utc::now();
    with_entry(model_id, |entry| {
        entry.total_bytes = Some(total);
        entry.bytes_downloaded = already.min(total);
        entry.last_progress_at = now;
        let credited = entry.bytes_downloaded;
        entry.samples.clear();
        entry.samples.push_back((now, credited));
    });
}

/// Add newly written bytes.
pub fn add_bytes(model_id: &str, bytes: u64) {
    let now = Utc::now();
    with_entry(model_id, |entry| {
        if bytes > 0 {
            entry.bytes_downloaded = entry.bytes_downloaded.saturating_add(bytes);
            entry.last_progress_at = now;
        }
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

    #[test]
    fn rate_uses_the_recent_window_not_the_lifetime_average() {
        let start = Utc::now();
        let mut p = InstallProgress::new("test-window", start);
        p.phase = InstallPhase::Downloading;
        p.total_bytes = Some(2_000_000);
        p.bytes_downloaded = 1_800_000;
        // Lifetime average would be ~18 kB/s (1.8 MB over 100 s), but the last
        // 4 s moved 800 kB, so the live rate is ~200 kB/s.
        p.samples = VecDeque::from([
            (start + chrono::Duration::seconds(96), 1_000_000),
            (start + chrono::Duration::seconds(100), 1_800_000),
        ]);
        p.refresh(start + chrono::Duration::seconds(100));
        assert!(
            (190_000.0..=210_000.0).contains(&p.bytes_per_sec),
            "expected ~200 kB/s, got {}",
            p.bytes_per_sec
        );
        // 200 kB left at 200 kB/s is about one second, not the 11 s a lifetime
        // average would have predicted.
        let eta = p.eta_secs.expect("eta");
        assert!((0.9..=1.1).contains(&eta), "expected ~1 s, got {eta}");
    }

    #[test]
    fn resumed_bytes_are_progress_but_not_speed() {
        begin("test-resume-rate");
        set_total("test-resume-rate", 10_000_000, 5_000_000);
        let p = get("test-resume-rate").expect("tracked");
        assert_eq!(p.bytes_downloaded, 5_000_000);
        assert_eq!(p.percent, Some(50.0));
        assert_eq!(
            p.bytes_per_sec, 0.0,
            "cached bytes must not inflate the rate"
        );
        assert!(p.eta_secs.is_none());
    }

    #[test]
    fn dense_byte_updates_keep_a_usable_window() {
        let start = Utc::now();
        let mut p = InstallProgress::new("test-dense", start);
        p.phase = InstallPhase::Downloading;
        p.total_bytes = Some(3_000_000);
        // Three seconds of 1 kB reads arriving every millisecond, i.e. ~1 MB/s.
        let mut bytes = 0u64;
        for ms in 1..=3000 {
            bytes += 1_000;
            p.bytes_downloaded = bytes;
            p.refresh(start + chrono::Duration::milliseconds(ms));
        }
        assert!(
            (900_000.0..=1_100_000.0).contains(&p.bytes_per_sec),
            "dense updates collapsed the rate estimate to {}",
            p.bytes_per_sec
        );
    }

    #[test]
    fn a_stalled_download_stops_reporting_speed() {
        let start = Utc::now();
        let mut p = InstallProgress::new("test-stall", start);
        p.phase = InstallPhase::Downloading;
        p.total_bytes = Some(10_000_000);
        p.bytes_downloaded = 1_000_000;
        p.samples = VecDeque::from([
            (start + chrono::Duration::seconds(90), 900_000),
            (start + chrono::Duration::seconds(100), 1_000_000),
        ]);
        // Ten seconds of polling with no new bytes: the old samples age out and
        // the rate must fall to zero rather than coasting at the old number.
        p.refresh(start + chrono::Duration::seconds(110));
        assert_eq!(p.bytes_per_sec, 0.0);
        assert!(p.eta_secs.is_none());
    }

    #[test]
    fn only_a_real_idle_interval_is_stalled() {
        let start = Utc::now();
        let mut p = InstallProgress::new("test-stall-window", start);
        p.phase = InstallPhase::Downloading;
        p.total_bytes = Some(10_000_000);
        p.bytes_downloaded = 1_000_000;
        p.last_progress_at = start;
        // A few seconds with no bytes is normal connection/CDN jitter, not a stall.
        p.refresh(start + chrono::Duration::seconds(5));
        assert!(!p.stalled);
        // Past the threshold with no progress, report stalled.
        p.refresh(start + chrono::Duration::seconds(20));
        assert!(p.stalled);
    }

    #[test]
    fn assembling_and_verifying_are_not_downloading_or_stalled() {
        begin("test-assembling");
        set_phase("test-assembling", InstallPhase::Downloading, "downloading");
        set_phase(
            "test-assembling",
            InstallPhase::Assembling,
            "Assembling downloaded ranges",
        );
        let p = get("test-assembling").expect("tracked");
        assert_eq!(p.phase, InstallPhase::Assembling);
        assert_eq!(p.bytes_per_sec, 0.0);
        assert!(p.eta_secs.is_none());
        assert!(!p.stalled);

        set_phase(
            "test-assembling",
            InstallPhase::Verifying,
            "Verifying checksum",
        );
        let p = get("test-assembling").expect("tracked");
        assert_eq!(p.phase, InstallPhase::Verifying);
        assert_eq!(p.bytes_per_sec, 0.0);
        assert!(p.eta_secs.is_none());
        assert!(!p.stalled);
    }

    #[test]
    fn begin_if_idle_does_not_reset_an_in_flight_install() {
        begin("test-claim");
        set_phase("test-claim", InstallPhase::Downloading, "downloading");
        set_total("test-claim", 1000, 0);
        add_bytes("test-claim", 400);
        assert!(!begin_if_idle("test-claim"));
        let p = get("test-claim").expect("tracked");
        assert_eq!(p.bytes_downloaded, 400);
        assert_eq!(p.phase, InstallPhase::Downloading);
    }

    #[test]
    fn begin_if_idle_reclaims_terminal_records() {
        begin("test-reclaim");
        set_phase("test-reclaim", InstallPhase::Installed, "installed");
        assert!(begin_if_idle("test-reclaim"));
        assert_eq!(
            get("test-reclaim").expect("tracked").phase,
            InstallPhase::Queued
        );
    }
}
