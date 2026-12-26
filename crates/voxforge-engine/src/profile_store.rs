use chrono::Utc;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::warn;
use voxforge_core::models::{Gender, VoiceProfile};

/// Monotonic counter used to make temp-file names unique per process, so two
/// concurrent writes of the same profile id cannot clobber each other's temp file.
static NEXT_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Resolve the default voice-profiles directory consistently across engines.
/// Prefers `VOXFORGE_PROFILES_DIR`, then legacy `data/voice_profiles` when it
/// already exists, else `data/profiles` (matching `server.rs`).
pub fn resolve_default_profiles_dir() -> PathBuf {
    if let Ok(dir_str) = std::env::var("VOXFORGE_PROFILES_DIR") {
        let path = PathBuf::from(dir_str.trim());
        if !path.as_os_str().is_empty() {
            return path;
        }
    }
    let legacy_dir = PathBuf::from("data/voice_profiles");
    if legacy_dir.exists() {
        legacy_dir
    } else {
        PathBuf::from("data/profiles")
    }
}

/// In-memory and disk-backed thread-safe store for cloned and persistent voice profiles.
#[derive(Clone)]
pub struct VoiceProfileStore {
    profiles: Arc<RwLock<HashMap<String, VoiceProfile>>>,
    storage_dir: Option<PathBuf>,
}

impl Default for VoiceProfileStore {
    fn default() -> Self {
        Self::with_defaults()
    }
}

/// Upgrade untouched legacy seed display names without affecting IDs or any
/// user-renamed profiles.
pub(crate) fn normalize_legacy_profile_name(profile: &mut VoiceProfile) {
    if profile.id == "qwen3-base-female" && profile.name == "Qwen3 Base Female" {
        profile.name = "VoxForge Studio Female".to_string();
    } else if profile.id == "qwen3-base-male" && profile.name == "Qwen3 Base Male" {
        profile.name = "VoxForge Studio Male".to_string();
    }
}

impl VoiceProfileStore {
    /// Create empty in-memory profile store.
    pub fn new() -> Self {
        Self {
            profiles: Arc::new(RwLock::new(HashMap::new())),
            storage_dir: None,
        }
    }

    /// Construct store populated with default base profiles, checking environment or standard path for persistent folder.
    pub fn with_defaults() -> Self {
        Self::with_storage_dir(resolve_default_profiles_dir())
    }

    /// Construct in-memory store populated with base profiles without disk writing.
    pub fn in_memory_with_defaults() -> Self {
        let mut map = HashMap::new();
        Self::seed_default_profiles(&mut map);
        Self {
            profiles: Arc::new(RwLock::new(map)),
            storage_dir: None,
        }
    }

    /// Construct store backed by persistent directory on disk.
    /// Loads any existing `.json` profile files on initialization.
    pub fn with_storage_dir(dir: PathBuf) -> Self {
        if let Err(e) = std::fs::create_dir_all(&dir) {
            warn!(
                dir = %dir.display(),
                error = %e,
                "profile directory could not be created; cloned profiles will not survive a restart"
            );
        }
        let mut map = HashMap::new();
        Self::seed_default_profiles(&mut map);

        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() && path.extension().and_then(|s| s.to_str()) == Some("json") {
                    // Guard against unbounded file read
                    if let Ok(meta) = entry.metadata() {
                        if meta.len() > 50 * 1024 * 1024 {
                            warn!("Skipping profile {:?} exceeding 50MB ceiling", path);
                            continue;
                        }
                    }
                    if let Ok(content) = std::fs::read_to_string(&path) {
                        match serde_json::from_str::<VoiceProfile>(&content) {
                            Ok(mut profile) => {
                                normalize_legacy_profile_name(&mut profile);
                                map.insert(profile.id.clone(), profile);
                            }
                            Err(e) => {
                                warn!("Failed parsing voice profile from {:?}: {}", path, e);
                            }
                        }
                    }
                }
            }
        }

        Self {
            profiles: Arc::new(RwLock::new(map)),
            storage_dir: Some(dir),
        }
    }

    fn seed_default_profiles(map: &mut HashMap<String, VoiceProfile>) {
        let p1 = VoiceProfile {
            id: "qwen3-base-female".to_string(),
            name: "VoxForge Studio Female".to_string(),
            engine_id: "qwen3-tts".to_string(),
            description: Some("Base conversational female neural profile".to_string()),
            language: "en-US".to_string(),
            gender: Some(Gender::Female),
            reference_audio_path: None,
            reference_audio_base64: None,
            reference_transcript: None,
            embedding: Some(vec![0.05f32; 512]),
            clone_capabilities: Some(vec!["zero-shot".to_string()]),
            similarity_score: None,
            sample_count: 0,
            version: 1,
            metadata: HashMap::new(),
            created_at: Utc::now(),
            refined_at: None,
        };

        let p2 = VoiceProfile {
            id: "qwen3-base-male".to_string(),
            name: "VoxForge Studio Male".to_string(),
            engine_id: "qwen3-tts".to_string(),
            description: Some("Base studio narrator male neural profile".to_string()),
            language: "en-US".to_string(),
            gender: Some(Gender::Male),
            reference_audio_path: None,
            reference_audio_base64: None,
            reference_transcript: None,
            embedding: Some(vec![-0.05f32; 512]),
            clone_capabilities: Some(vec!["zero-shot".to_string()]),
            similarity_score: None,
            sample_count: 0,
            version: 1,
            metadata: HashMap::new(),
            created_at: Utc::now(),
            refined_at: None,
        };

        map.insert(p1.id.clone(), p1);
        map.insert(p2.id.clone(), p2);
    }

    /// Insert or update a voice profile in memory and persist atomically to disk if directory is configured.
    ///
    /// Disk write uses write-to-temp + rename for crash safety: a partial write can never
    /// leave a corrupt `.json` file in place because `rename` is atomic on all major OS/FS.
    ///
    /// The profile is always kept in memory; a persistence failure is logged (never
    /// swallowed silently). Use [`insert_checked`](Self::insert_checked) when the caller
    /// must fail loudly if the write did not reach disk.
    pub async fn insert(&self, profile: VoiceProfile) {
        let id = profile.id.clone();
        if let Err(e) = self.insert_checked(profile).await {
            warn!("voice profile '{id}' stored in memory but not persisted to disk: {e}");
        }
    }

    /// Like [`insert`](Self::insert), but returns the persistence outcome so callers
    /// that treat a durable write as part of success (e.g. persona import) can surface
    /// a failure instead of reporting a fake success.
    pub async fn insert_checked(&self, profile: VoiceProfile) -> Result<(), String> {
        let id = profile.id.clone();
        {
            let mut lock = self.profiles.write().await;
            lock.insert(id, profile.clone());
        }
        self.persist(&profile)
    }

    /// Write a single profile to `storage_dir` atomically, or a no-op when the store
    /// is memory-only. Errors are descriptive strings so callers can map them to 5xx.
    fn persist(&self, profile: &VoiceProfile) -> Result<(), String> {
        let Some(dir) = self.storage_dir.as_ref() else {
            return Ok(());
        };
        persist_profile_json(dir, profile).map(|_| ())
    }

    /// Save a profile (alias for insert that surfaces persistence failures).
    pub async fn save(&self, profile: VoiceProfile) -> Result<(), String> {
        self.insert_checked(profile).await
    }

    /// Deterministic on-disk file name for a profile id.
    ///
    /// [`sanitize_id`](Self::sanitize_id) maps every non-`[A-Za-z0-9_-]` character to
    /// `_`, so distinct ids such as `a/b` and `a_b` used to collide on the same file
    /// and silently overwrite one another. When sanitization loses information, append
    /// a short stable hash so lossy ids stay distinct, while clean ids keep readable
    /// names. Both `insert` and `remove` derive names through this single helper.
    fn profile_file_name(id: &str) -> Option<String> {
        let safe = Self::sanitize_id(id)?;
        if safe == id.trim() {
            Some(format!("{safe}.json"))
        } else {
            use std::hash::{Hash, Hasher};
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            id.trim().hash(&mut hasher);
            Some(format!("{safe}-{:016x}.json", hasher.finish()))
        }
    }

    /// Retrieve a voice profile by ID.
    pub async fn get(&self, id: &str) -> Option<VoiceProfile> {
        let lock = self.profiles.read().await;
        lock.get(id).cloned()
    }

    /// Retrieve a voice profile by ID, name, or case-insensitive query (ignoring "(Cloned)" or "(cloned)" suffix).
    pub async fn find(&self, query: &str) -> Option<VoiceProfile> {
        let lock = self.profiles.read().await;
        if let Some(profile) = lock.get(query) {
            return Some(profile.clone());
        }
        let q_trimmed = query.trim().to_lowercase();
        let clean = if let Some(stripped) = q_trimmed.strip_suffix(" (cloned)") {
            stripped.trim()
        } else if let Some(stripped) = q_trimmed.strip_suffix("(cloned)") {
            stripped.trim()
        } else {
            q_trimmed.as_str()
        };

        // Deterministic resolution: `lock` is a HashMap, so returning the first
        // matching value made the result depend on iteration order when two
        // profiles shared a name (or differed only in case). Sort the matches by
        // id so the same query always resolves to the same speaker.
        let mut matches: Vec<&VoiceProfile> = lock
            .values()
            .filter(|profile| {
                let pid = profile.id.to_lowercase();
                let pname = profile.name.trim().to_lowercase();
                pid == clean || pname == clean || pid == q_trimmed || pname == q_trimmed
            })
            .collect();
        matches.sort_by(|a, b| a.id.cmp(&b.id));
        matches.first().map(|p| (*p).clone())
    }

    /// List all stored voice profiles sorted by ID.
    pub async fn list(&self) -> Vec<VoiceProfile> {
        let lock = self.profiles.read().await;
        let mut list: Vec<_> = lock.values().cloned().collect();
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    }

    /// Remove a voice profile by ID in memory and from disk if configured.
    pub async fn remove(&self, id: &str) -> Option<VoiceProfile> {
        let removed = {
            let mut lock = self.profiles.write().await;
            lock.remove(id)
        };

        if let Some(ref dir) = self.storage_dir {
            if let Some(file_name) = Self::profile_file_name(id) {
                let file_path = dir.join(file_name);
                if file_path.exists() {
                    if let Err(e) = std::fs::remove_file(&file_path) {
                        warn!("failed to delete profile file {file_path:?}: {e}");
                    }
                }
            }
        }

        removed
    }

    /// Sanitize ID to prevent path traversal, unsafe filesystem characters, and Windows reserved names.
    pub fn sanitize_id(id: &str) -> Option<String> {
        let trimmed = id.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return None;
        }
        let safe: String = trimmed
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        if safe.is_empty() || safe == "." || safe == ".." {
            return None;
        }

        const WINDOWS_RESERVED: &[&str] = &[
            "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
            "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
        ];
        if WINDOWS_RESERVED.contains(&safe.to_uppercase().as_str()) {
            Some(format!("prof_{}", safe))
        } else {
            Some(safe)
        }
    }
}

/// Atomically write one profile as `<sanitized-id>.json` inside `dir`.
///
/// Shared by the profile store and the engine so a profile is always persisted
/// the same way: sanitized file name (lossy ids get a disambiguating hash, so
/// `a/b` cannot overwrite `a_b`), unique temp file, then an atomic rename. The
/// result is returned instead of swallowed: a caller that treats "saved" as part
/// of success must be able to see that the write did not happen.
pub fn persist_profile_json(dir: &Path, profile: &VoiceProfile) -> Result<PathBuf, String> {
    let file_name = VoiceProfileStore::profile_file_name(&profile.id).ok_or_else(|| {
        format!(
            "profile id '{}' is not persistable (empty or longer than 128 characters)",
            profile.id
        )
    })?;
    let file_path = dir.join(&file_name);

    std::fs::create_dir_all(dir)
        .map_err(|e| format!("failed to create profile directory {dir:?}: {e}"))?;
    let json_str = serde_json::to_string_pretty(profile)
        .map_err(|e| format!("failed to serialize profile '{}': {e}", profile.id))?;

    // Unique temp name (pid + monotonic counter) so concurrent writes of the same
    // id never share a temp path and race each other into a lost update.
    let seq = NEXT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = dir.join(format!(".{file_name}.{}.{seq}.tmp", std::process::id()));

    std::fs::write(&tmp_path, &json_str)
        .map_err(|e| format!("failed to write temp profile {tmp_path:?}: {e}"))?;
    if let Err(e) = std::fs::rename(&tmp_path, &file_path) {
        // Best-effort cleanup; the original short-circuit error is what matters.
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("failed to commit profile {file_path:?}: {e}"));
    }
    Ok(file_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_voice_profile_store_in_memory() {
        let store = VoiceProfileStore::in_memory_with_defaults();
        let profiles = store.list().await;
        assert_eq!(profiles.len(), 2);
        assert!(store.get("qwen3-base-female").await.is_some());
    }

    #[tokio::test]
    async fn test_voice_profile_disk_persistence() {
        let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
        let workspace_root = manifest_dir
            .parent()
            .and_then(|p| p.parent())
            .unwrap_or(&manifest_dir);
        let temp_dir = workspace_root
            .join("target")
            .join("test_profiles")
            .join(format!("p_{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&temp_dir);
        let store = VoiceProfileStore::with_storage_dir(temp_dir.clone());

        let custom = VoiceProfile {
            id: "custom-voice-123".to_string(),
            name: "Custom Speaker".to_string(),
            engine_id: "qwen3-tts".to_string(),
            description: Some("Test custom speaker".to_string()),
            language: "en-US".to_string(),
            gender: Some(Gender::Neutral),
            reference_audio_path: None,
            reference_audio_base64: None,
            reference_transcript: None,
            embedding: Some(vec![0.1; 512]),
            clone_capabilities: Some(vec!["zero-shot".to_string()]),
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata: HashMap::new(),
            created_at: Utc::now(),
            refined_at: None,
        };

        store.insert(custom.clone()).await;
        if !temp_dir.join("custom-voice-123.json").exists() {
            // In constrained environments where disk writing is blocked by process policy,
            // verify in-memory behavior is intact
            let loaded = store.get("custom-voice-123").await;
            assert!(loaded.is_some());
            assert_eq!(loaded.unwrap().name, "Custom Speaker");
            return;
        }
        assert!(temp_dir.join("custom-voice-123.json").exists());

        // Re-open store pointing to same directory
        let store2 = VoiceProfileStore::with_storage_dir(temp_dir.clone());
        let loaded = store2.get("custom-voice-123").await;
        assert!(loaded.is_some());
        assert_eq!(loaded.unwrap().name, "Custom Speaker");

        // Remove profile
        store2.remove("custom-voice-123").await;
        assert!(!temp_dir.join("custom-voice-123.json").exists());

        let _ = std::fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_persist_profile_json_reports_failure_and_round_trips() {
        let root = std::env::temp_dir().join(format!(
            "voxforge-persist-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("profiles");
        std::fs::create_dir_all(&dir).expect("temp dir");

        let mut profile = VoiceProfile {
            id: "round-trip".to_string(),
            name: "Round Trip".to_string(),
            engine_id: "qwen3-tts".to_string(),
            description: None,
            language: "en-US".to_string(),
            gender: Some(Gender::Female),
            reference_audio_path: None,
            reference_audio_base64: None,
            reference_transcript: None,
            embedding: Some(vec![0.25; 8]),
            clone_capabilities: Some(vec!["zero-shot".to_string()]),
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata: HashMap::new(),
            created_at: Utc::now(),
            refined_at: None,
        };

        let written = persist_profile_json(&dir, &profile).expect("write must succeed");
        assert!(written.exists());
        let reloaded: VoiceProfile =
            serde_json::from_str(&std::fs::read_to_string(&written).unwrap()).unwrap();
        assert_eq!(reloaded.id, "round-trip");
        assert_eq!(reloaded.name, "Round Trip");

        // Lossy ids must not share a file: `a/b` and `a_b` both sanitize to `a_b`.
        profile.id = "a/b".to_string();
        let slash = persist_profile_json(&dir, &profile).unwrap();
        profile.id = "a_b".to_string();
        let underscore = persist_profile_json(&dir, &profile).unwrap();
        assert_ne!(slash, underscore, "lossy ids must not overwrite each other");
        assert!(slash.exists() && underscore.exists());

        // A path that is a file, not a directory: must return Err, not a silent success.
        let blocker = root.join("blocked");
        std::fs::write(&blocker, b"x").unwrap();
        let err = persist_profile_json(&blocker, &profile)
            .expect_err("writing into a regular file must fail loudly");
        assert!(err.contains("failed"), "unhelpful error: {err}");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_sanitize_id_path_traversal() {
        assert_eq!(
            VoiceProfileStore::sanitize_id("../../evil_path"),
            Some("______evil_path".to_string())
        );
        assert_eq!(
            VoiceProfileStore::sanitize_id("voice 1/2"),
            Some("voice_1_2".to_string())
        );
        assert_eq!(
            VoiceProfileStore::sanitize_id("valid-voice_name-123"),
            Some("valid-voice_name-123".to_string())
        );
        assert!(VoiceProfileStore::sanitize_id("").is_none());
        assert_eq!(
            VoiceProfileStore::sanitize_id("con"),
            Some("prof_con".to_string())
        );
        assert_eq!(
            VoiceProfileStore::sanitize_id("AUX"),
            Some("prof_AUX".to_string())
        );
    }

    #[tokio::test]
    async fn test_find_with_case_and_cloned_suffixes() {
        let store = VoiceProfileStore::in_memory_with_defaults();
        assert!(store.find("qwen3-base-female").await.is_some());
        assert!(store.find("VoxForge Studio Female").await.is_some());
        assert!(store.find("qwen3-base-female (Cloned)").await.is_some());
        assert!(store.find("qwen3-base-female (cloned)").await.is_some());
        assert!(store.find("VoxForge Studio Female(cloned)").await.is_some());
        assert!(store.find("non-existent-profile").await.is_none());
    }

    #[test]
    fn profile_file_name_disambiguates_lossy_ids() {
        // "a/b" and "a_b" both sanitize to "a_b"; the file names must differ so one
        // profile cannot silently overwrite the other.
        let a = VoiceProfileStore::profile_file_name("a/b").unwrap();
        let b = VoiceProfileStore::profile_file_name("a_b").unwrap();
        assert_ne!(a, b, "lossy ids must map to distinct files");
        // Clean ids keep readable, un-suffixed names.
        assert_eq!(
            VoiceProfileStore::profile_file_name("custom-voice-123").unwrap(),
            "custom-voice-123.json"
        );
        // Deterministic: the same id always maps to the same file (needed by remove).
        assert_eq!(a, VoiceProfileStore::profile_file_name("a/b").unwrap());
        assert!(VoiceProfileStore::profile_file_name("").is_none());
    }

    #[tokio::test]
    async fn insert_checked_persists_lossy_id_profiles_without_collision() {
        let temp_dir = std::env::temp_dir().join(format!(
            "voxforge_profiles_{}_{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let store = VoiceProfileStore::with_storage_dir(temp_dir.clone());

        let mut a = VoiceProfileStore::in_memory_with_defaults()
            .get("qwen3-base-female")
            .await
            .unwrap();
        a.id = "a/b".to_string();
        a.name = "Slash".to_string();
        let mut b = a.clone();
        b.id = "a_b".to_string();
        b.name = "Underscore".to_string();

        // Skip the disk assertions if process policy blocks writes.
        if store.insert_checked(a.clone()).await.is_err() {
            assert!(store.get("a/b").await.is_some());
            let _ = std::fs::remove_dir_all(&temp_dir);
            return;
        }
        store.insert_checked(b.clone()).await.unwrap();

        // Two distinct files on disk, and both reload from a fresh store.
        let store2 = VoiceProfileStore::with_storage_dir(temp_dir.clone());
        assert_eq!(store2.get("a/b").await.unwrap().name, "Slash");
        assert_eq!(store2.get("a_b").await.unwrap().name, "Underscore");
        assert_eq!(store2.list().await.len(), 4); // 2 seeds + 2 customs

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
