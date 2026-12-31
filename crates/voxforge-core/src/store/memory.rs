use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::RwLock;
use uuid::Uuid;

use async_trait::async_trait;

use super::DataStore;
use crate::error::{Result, VoxForgeError};
use crate::models::{PipelineDefinition, Voice};

static NEXT_STORE_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Number of journal records appended before the WAL is folded into an atomic
/// snapshot. Keeps every mutation O(record size) instead of rewriting the whole
/// library while bounding how much history a crash can replay.
const WAL_COMPACT_THRESHOLD: usize = 128;
/// Maximum pipelines retained in the library before the oldest is evicted.
const MAX_PERSISTED_PIPELINES: usize = 1000;

#[derive(Debug, Default, Serialize, Deserialize)]
struct StoreSnapshot {
    #[serde(default)]
    pipelines: Vec<PipelineDefinition>,
    #[serde(default)]
    voices: Vec<Voice>,
    /// Identifies which journal generation this snapshot already contains.
    /// Serialized only once a compaction has happened so older snapshot files
    /// remain byte-compatible, and ignored by older readers.
    #[serde(default, skip_serializing_if = "is_zero")]
    journal_generation: u64,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum StoreJournalEntry {
    PutPipeline {
        generation: u64,
        pipeline: PipelineDefinition,
        /// Pipeline evicted to enforce the library size cap, applied before the
        /// new pipeline on replay so the journal matches the snapshot policy.
        #[serde(default)]
        evicted: Option<Uuid>,
    },
    DeletePipeline {
        generation: u64,
        id: Uuid,
    },
    PutVoice {
        generation: u64,
        voice: Voice,
    },
}

impl StoreJournalEntry {
    fn generation(&self) -> u64 {
        match self {
            Self::PutPipeline { generation, .. }
            | Self::DeletePipeline { generation, .. }
            | Self::PutVoice { generation, .. } => *generation,
        }
    }

    fn apply(
        self,
        pipelines: &mut HashMap<Uuid, PipelineDefinition>,
        voices: &mut HashMap<String, Voice>,
    ) {
        match self {
            Self::PutPipeline {
                pipeline, evicted, ..
            } => {
                if let Some(evicted_id) = evicted {
                    pipelines.remove(&evicted_id);
                }
                pipelines.insert(pipeline.id, pipeline);
            }
            Self::DeletePipeline { id, .. } => {
                pipelines.remove(&id);
            }
            Self::PutVoice { voice, .. } => {
                voices.insert(voice.id.clone(), voice);
            }
        }
    }
}

#[derive(Clone)]
pub struct MemoryStore {
    pipelines: Arc<RwLock<HashMap<Uuid, PipelineDefinition>>>,
    voices: Arc<RwLock<HashMap<String, Voice>>>,
    persistence_path: Option<PathBuf>,
    /// Serializes mutations with their journal appends / compactions so the WAL
    /// order matches the order applied to the in-memory maps.
    persistence_lock: Arc<tokio::sync::Mutex<()>>,
    journal_generation: Arc<AtomicU64>,
    journal_records: Arc<AtomicUsize>,
}

impl Default for MemoryStore {
    fn default() -> Self {
        Self {
            pipelines: Arc::new(RwLock::new(HashMap::new())),
            voices: Arc::new(RwLock::new(HashMap::new())),
            persistence_path: None,
            persistence_lock: Arc::new(tokio::sync::Mutex::new(())),
            journal_generation: Arc::new(AtomicU64::new(0)),
            journal_records: Arc::new(AtomicUsize::new(0)),
        }
    }
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Create a store backed by an atomic JSON snapshot file plus an
    /// append-only journal (`store.json.wal`) so pipelines and saved voices
    /// survive daemon restarts without rewriting the full library on every
    /// mutation.
    pub fn with_persistence(path: PathBuf) -> Result<Self> {
        let mut pipelines = HashMap::new();
        let mut voices = HashMap::new();
        let mut journal_generation = 0u64;

        if path.exists() {
            let raw = std::fs::read_to_string(&path).map_err(|e| {
                VoxForgeError::Storage(format!(
                    "Failed reading store snapshot '{}': {e}",
                    path.display()
                ))
            })?;
            let snap: StoreSnapshot = serde_json::from_str(&raw).map_err(|e| {
                VoxForgeError::Storage(format!(
                    "Failed parsing store snapshot '{}': {e}",
                    path.display()
                ))
            })?;
            journal_generation = snap.journal_generation;
            for p in snap.pipelines {
                pipelines.insert(p.id, p);
            }
            for v in snap.voices {
                voices.insert(v.id.clone(), v);
            }
        }

        let wal_path = wal_path_for(&path);
        let mut journal_records = 0usize;
        if wal_path.exists() {
            let raw = std::fs::read(&wal_path).map_err(|e| {
                VoxForgeError::Storage(format!(
                    "Failed reading store journal '{}': {e}",
                    wal_path.display()
                ))
            })?;
            // Journal records are newline-delimited JSON. A crash can leave a
            // truncated final line; replay every valid record at the snapshot's
            // generation and ignore unreadable tail bytes.
            for (index, line) in raw.split(|b| *b == b'\n').enumerate() {
                if line.iter().all(|b| b.is_ascii_whitespace()) {
                    continue;
                }
                let Ok(text) = std::str::from_utf8(line) else {
                    eprintln!(
                        "Ignoring non-UTF-8 store journal record {index} in '{}'",
                        wal_path.display()
                    );
                    continue;
                };
                match serde_json::from_str::<StoreJournalEntry>(text.trim()) {
                    Ok(entry) => {
                        if entry.generation() == journal_generation {
                            entry.apply(&mut pipelines, &mut voices);
                            journal_records += 1;
                        }
                    }
                    Err(e) => {
                        eprintln!(
                            "Ignoring unreadable store journal record {index} in '{}': {e}",
                            wal_path.display()
                        );
                    }
                }
            }
        }

        Ok(Self {
            pipelines: Arc::new(RwLock::new(pipelines)),
            voices: Arc::new(RwLock::new(voices)),
            persistence_path: Some(path),
            persistence_lock: Arc::new(tokio::sync::Mutex::new(())),
            journal_generation: Arc::new(AtomicU64::new(journal_generation)),
            journal_records: Arc::new(AtomicUsize::new(journal_records)),
        })
    }

    async fn persist_entry_locked(&self, entry: StoreJournalEntry) -> Result<()> {
        let Some(ref path) = self.persistence_path else {
            return Ok(());
        };
        let wal_path = wal_path_for(path);
        let wal_path_buf = wal_path.clone();
        tokio::task::spawn_blocking(move || append_journal_entry(&wal_path_buf, &entry))
            .await
            .map_err(|e| VoxForgeError::Storage(format!("Store journal task failed: {e}")))??;

        let records = self.journal_records.fetch_add(1, Ordering::SeqCst) + 1;
        if records >= WAL_COMPACT_THRESHOLD {
            self.compact_locked().await?;
        }
        Ok(())
    }

    /// Fold the current maps into an atomic snapshot, advance the journal
    /// generation, and clear the WAL. The caller must hold `persistence_lock`.
    async fn compact_locked(&self) -> Result<()> {
        let Some(ref path) = self.persistence_path else {
            return Ok(());
        };
        let pipelines: Vec<PipelineDefinition> =
            self.pipelines.read().await.values().cloned().collect();
        let voices: Vec<Voice> = self.voices.read().await.values().cloned().collect();
        let current_generation = self.journal_generation.load(Ordering::SeqCst);
        let next_generation = current_generation.wrapping_add(1).max(1);
        let path_buf = path.clone();
        let snap = StoreSnapshot {
            pipelines,
            voices,
            journal_generation: next_generation,
        };
        // The snapshot rename is the commit point: it already contains every
        // journaled mutation, and its new generation makes any leftover old WAL
        // entries unreadable on replay if we crash before truncation.
        let write_result =
            tokio::task::spawn_blocking(move || write_snapshot_atomic(&path_buf, &snap))
                .await
                .map_err(|e| {
                    VoxForgeError::Storage(format!("Store compaction task failed: {e}"))
                })?;
        write_result?;

        self.journal_generation
            .store(next_generation, Ordering::SeqCst);
        self.journal_records.store(0, Ordering::SeqCst);

        let wal_path = wal_path_for(path);
        let truncate_result = tokio::task::spawn_blocking(move || truncate_journal(&wal_path))
            .await
            .map_err(|e| {
                VoxForgeError::Storage(format!("Store journal truncate task failed: {e}"))
            })?;
        if let Err(e) = truncate_result {
            // The snapshot already committed, so persistence is correct; only
            // the stale journal file remains and is ignored by generation.
            eprintln!("Warning: failed to truncate store journal after compaction: {e}");
        }
        Ok(())
    }
}

fn eviction_candidate(
    pipelines: &HashMap<Uuid, PipelineDefinition>,
    incoming_id: &Uuid,
) -> Option<Uuid> {
    if pipelines.len() < MAX_PERSISTED_PIPELINES || pipelines.contains_key(incoming_id) {
        return None;
    }
    // Evict the least recently updated entry rather than an arbitrary
    // HashMap key so recently used workflows survive.
    pipelines
        .iter()
        .min_by_key(|(_, p)| p.updated_at)
        .map(|(id, _)| *id)
}

fn wal_path_for(path: &Path) -> PathBuf {
    let mut raw = path.as_os_str().to_os_string();
    raw.push(".wal");
    PathBuf::from(raw)
}

fn append_journal_entry(path: &Path, entry: &StoreJournalEntry) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| {
                VoxForgeError::Storage(format!(
                    "Failed creating store directory '{}': {e}",
                    parent.display()
                ))
            })?;
        }
    }
    let mut line = serde_json::to_vec(entry)
        .map_err(|e| VoxForgeError::Storage(format!("Failed serializing store journal: {e}")))?;
    line.push(b'\n');
    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(path)
        .map_err(|e| {
            VoxForgeError::Storage(format!(
                "Failed opening store journal '{}': {e}",
                path.display()
            ))
        })?;
    // A crash can leave a partial final line without a newline. Terminate it
    // before appending so the next valid record parses as its own line.
    let needs_separator = file
        .metadata()
        .map_err(|e| {
            VoxForgeError::Storage(format!(
                "Failed inspecting store journal '{}': {e}",
                path.display()
            ))
        })?
        .len()
        > 0;
    if needs_separator {
        file.seek(SeekFrom::End(-1)).map_err(|e| {
            VoxForgeError::Storage(format!(
                "Failed seeking store journal '{}': {e}",
                path.display()
            ))
        })?;
        let mut last = [0u8; 1];
        file.read_exact(&mut last).map_err(|e| {
            VoxForgeError::Storage(format!(
                "Failed reading store journal '{}': {e}",
                path.display()
            ))
        })?;
        if last[0] != b'\n' {
            line.insert(0, b'\n');
        }
    }
    file.write_all(&line).map_err(|e| {
        VoxForgeError::Storage(format!(
            "Failed appending store journal '{}': {e}",
            path.display()
        ))
    })
}

fn truncate_journal(path: &Path) -> Result<()> {
    OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)
        .map_err(|e| {
            VoxForgeError::Storage(format!(
                "Failed truncating store journal '{}': {e}",
                path.display()
            ))
        })?;
    Ok(())
}

fn write_snapshot_atomic(path: &Path, snap: &StoreSnapshot) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| {
                VoxForgeError::Storage(format!(
                    "Failed creating store directory '{}': {e}",
                    parent.display()
                ))
            })?;
        }
    }
    let json = serde_json::to_string(snap)
        .map_err(|e| VoxForgeError::Storage(format!("Failed serializing store snapshot: {e}")))?;
    let seq = NEXT_STORE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = path.with_file_name(format!(
        "{}.{}.{seq}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("store.json"),
        std::process::id()
    ));
    std::fs::write(&tmp_path, json).map_err(|e| {
        VoxForgeError::Storage(format!(
            "Failed writing temp store snapshot '{}': {e}",
            tmp_path.display()
        ))
    })?;
    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(VoxForgeError::Storage(format!(
            "Failed replacing store snapshot '{}': {e}",
            path.display()
        )));
    }
    Ok(())
}

#[async_trait]
impl DataStore for MemoryStore {
    async fn get_pipeline(&self, id: &Uuid) -> Result<Option<PipelineDefinition>> {
        let lock = self.pipelines.read().await;
        Ok(lock.get(id).cloned())
    }

    async fn has_pipeline(&self, id: &Uuid) -> Result<bool> {
        let lock = self.pipelines.read().await;
        Ok(lock.contains_key(id))
    }

    async fn save_pipeline(&self, pipeline: &PipelineDefinition) -> Result<()> {
        let _persist_guard = if self.persistence_path.is_some() {
            Some(self.persistence_lock.lock().await)
        } else {
            None
        };
        let evicted = {
            let mut lock = self.pipelines.write().await;
            let evicted = eviction_candidate(&lock, &pipeline.id);
            if let Some(oldest_key) = evicted {
                lock.remove(&oldest_key);
            }
            lock.insert(pipeline.id, pipeline.clone());
            evicted
        };
        if self.persistence_path.is_none() {
            return Ok(());
        }
        let generation = self.journal_generation.load(Ordering::SeqCst);
        self.persist_entry_locked(StoreJournalEntry::PutPipeline {
            generation,
            pipeline: pipeline.clone(),
            evicted,
        })
        .await
    }

    async fn list_pipelines(&self) -> Result<Vec<PipelineDefinition>> {
        let lock = self.pipelines.read().await;
        Ok(lock.values().cloned().collect())
    }

    async fn delete_pipeline(&self, id: &Uuid) -> Result<bool> {
        let _persist_guard = if self.persistence_path.is_some() {
            Some(self.persistence_lock.lock().await)
        } else {
            None
        };
        let removed = {
            let mut lock = self.pipelines.write().await;
            lock.remove(id).is_some()
        };
        if removed && self.persistence_path.is_some() {
            let generation = self.journal_generation.load(Ordering::SeqCst);
            self.persist_entry_locked(StoreJournalEntry::DeletePipeline {
                generation,
                id: *id,
            })
            .await?;
        }
        Ok(removed)
    }

    async fn get_voice(&self, id: &str) -> Result<Option<Voice>> {
        let lock = self.voices.read().await;
        Ok(lock.get(id).cloned())
    }

    async fn save_voice(&self, voice: &Voice) -> Result<()> {
        let _persist_guard = if self.persistence_path.is_some() {
            Some(self.persistence_lock.lock().await)
        } else {
            None
        };
        {
            let mut lock = self.voices.write().await;
            lock.insert(voice.id.clone(), voice.clone());
        }
        if self.persistence_path.is_none() {
            return Ok(());
        }
        let generation = self.journal_generation.load(Ordering::SeqCst);
        self.persist_entry_locked(StoreJournalEntry::PutVoice {
            generation,
            voice: voice.clone(),
        })
        .await
    }

    async fn list_voices(
        &self,
        language: Option<&str>,
        engine: Option<&str>,
    ) -> Result<Vec<Voice>> {
        let lock = self.voices.read().await;
        let filtered = lock
            .values()
            .filter(|v| {
                language.is_none_or(|lang| v.language.starts_with(lang))
                    && engine.is_none_or(|eng| v.engine_id == eng)
            })
            .cloned()
            .collect();
        Ok(filtered)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{NodeType, PipelineNode};

    fn test_pipeline(name: &str, now: chrono::DateTime<chrono::Utc>) -> PipelineDefinition {
        PipelineDefinition {
            id: Uuid::new_v4(),
            category: None,
            tags: Vec::new(),
            sticky_notes: None,
            name: name.to_string(),
            description: Some("Survives restart".to_string()),
            nodes: vec![PipelineNode {
                id: "n1".to_string(),
                name: "Input".to_string(),
                node_type: NodeType::TextInput,
                params: serde_json::json!({}),
                position: None,
            }],
            edges: vec![],
            created_at: now,
            updated_at: now,
        }
    }

    fn temp_store_path(label: &str) -> (PathBuf, PathBuf) {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("vf-store-{label}-{unique}"));
        let path = dir.join("store.json");
        (dir, path)
    }

    #[tokio::test]
    async fn test_memory_store_persists_pipelines_across_restart() {
        let (dir, path) = temp_store_path("restart");
        let now = chrono::Utc::now();
        let pipeline = test_pipeline("Persisted Test", now);

        let store = MemoryStore::with_persistence(path.clone()).expect("open store");
        store.save_pipeline(&pipeline).await.expect("save pipeline");
        drop(store);

        let reloaded = MemoryStore::with_persistence(path.clone()).expect("reload store");
        let got = reloaded
            .get_pipeline(&pipeline.id)
            .await
            .expect("get pipeline")
            .expect("pipeline present after reload");
        assert_eq!(got.name, "Persisted Test");
        assert!(reloaded
            .delete_pipeline(&pipeline.id)
            .await
            .expect("delete"));
        drop(reloaded);

        let after_delete = MemoryStore::with_persistence(path).expect("reload after delete");
        assert!(after_delete
            .get_pipeline(&pipeline.id)
            .await
            .expect("get after delete")
            .is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_memory_store_journal_recovers_truncated_tail() {
        let (dir, path) = temp_store_path("tail");
        let now = chrono::Utc::now();
        let first = test_pipeline("First", now);
        let second = test_pipeline("Second", now);

        let store = MemoryStore::with_persistence(path.clone()).expect("open store");
        store.save_pipeline(&first).await.expect("save first");
        store.save_pipeline(&second).await.expect("save second");
        drop(store);

        let wal = wal_path_for(&path);
        let mut raw = std::fs::read(&wal).expect("read journal");
        raw.extend_from_slice(
            b"{\"op\":\"put_pipeline\",\"generation\":0,\"pipeline\":{\"id\":\"trunc",
        );
        std::fs::write(&wal, raw).expect("append truncated tail");

        let reloaded = MemoryStore::with_persistence(path).expect("reload store");
        assert_eq!(
            reloaded
                .get_pipeline(&first.id)
                .await
                .expect("get first")
                .expect("first present")
                .name,
            "First"
        );
        assert_eq!(
            reloaded
                .get_pipeline(&second.id)
                .await
                .expect("get second")
                .expect("second present")
                .name,
            "Second"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_memory_store_compacts_full_journal_and_ignores_stale_generation() {
        let (dir, path) = temp_store_path("compact");
        let now = chrono::Utc::now();
        let store = MemoryStore::with_persistence(path.clone()).expect("open store");

        let mut saved_ids = Vec::new();
        for i in 0..WAL_COMPACT_THRESHOLD {
            let pipeline = test_pipeline(&format!("Workflow {i}"), now);
            saved_ids.push(pipeline.id);
            store.save_pipeline(&pipeline).await.expect("save pipeline");
        }
        // At the threshold the journal is folded into store.json and truncated.
        let snapshot = std::fs::read_to_string(&path).expect("snapshot exists after compaction");
        let snap: StoreSnapshot = serde_json::from_str(&snapshot).expect("valid snapshot");
        assert_eq!(snap.pipelines.len(), WAL_COMPACT_THRESHOLD);
        assert_eq!(snap.journal_generation, 1);
        assert_eq!(
            std::fs::metadata(wal_path_for(&path))
                .expect("journal exists")
                .len(),
            0
        );
        drop(store);

        // A stale-generation record left behind by a crash before truncation
        // must not resurrect data already represented in the newer snapshot.
        let stale = StoreJournalEntry::PutPipeline {
            generation: 0,
            pipeline: test_pipeline("Stale", now),
            evicted: None,
        };
        append_journal_entry(&wal_path_for(&path), &stale).expect("append stale entry");

        let reloaded = MemoryStore::with_persistence(path).expect("reload store");
        let all = reloaded.list_pipelines().await.expect("list pipelines");
        assert_eq!(all.len(), WAL_COMPACT_THRESHOLD);
        assert!(all.iter().all(|pipeline| pipeline.name != "Stale"));
        for id in &saved_ids {
            assert!(reloaded.has_pipeline(id).await.expect("has pipeline"));
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_memory_store_appends_after_truncated_tail() {
        let (dir, path) = temp_store_path("append-after-tail");
        let now = chrono::Utc::now();
        let first = test_pipeline("First", now);
        let second = test_pipeline("Second", now);

        let store = MemoryStore::with_persistence(path.clone()).expect("open store");
        store.save_pipeline(&first).await.expect("save first");
        drop(store);

        let wal = wal_path_for(&path);
        let mut raw = std::fs::read(&wal).expect("read journal");
        raw.extend_from_slice(
            b"{\"op\":\"put_pipeline\",\"generation\":0,\"pipeline\":{\"id\":\"trunc",
        );
        std::fs::write(&wal, raw).expect("append truncated tail without newline");

        let reopened = MemoryStore::with_persistence(path.clone()).expect("reopen store");
        reopened.save_pipeline(&second).await.expect("save second");
        drop(reopened);

        let reloaded = MemoryStore::with_persistence(path).expect("reload store");
        assert!(reloaded.has_pipeline(&first.id).await.expect("has first"));
        assert!(
            reloaded.has_pipeline(&second.id).await.expect("has second"),
            "record appended after a truncated tail must survive replay"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_eviction_candidate_respects_cap_and_picks_oldest() {
        let now = chrono::Utc::now();
        let mut pipelines = HashMap::new();
        let mut oldest = None;
        for i in 0..MAX_PERSISTED_PIPELINES {
            let mut pipeline = test_pipeline(&format!("Workflow {i}"), now);
            pipeline.updated_at = now + chrono::Duration::milliseconds(i as i64);
            if i == 0 {
                oldest = Some(pipeline.id);
            }
            pipelines.insert(pipeline.id, pipeline);
        }
        let incoming_id = Uuid::new_v4();
        assert_eq!(eviction_candidate(&pipelines, &incoming_id), oldest);
        let existing_id = *pipelines.keys().next().unwrap();
        assert_eq!(
            eviction_candidate(&pipelines, &existing_id),
            None,
            "updating an existing pipeline must not evict"
        );

        pipelines.remove(&oldest.unwrap());
        assert_eq!(
            eviction_candidate(&pipelines, &incoming_id),
            None,
            "under-cap library must not evict"
        );
    }

    #[tokio::test]
    async fn test_memory_store_replays_journal_eviction() {
        let (dir, path) = temp_store_path("eviction-replay");
        let now = chrono::Utc::now();
        let first = test_pipeline("First", now);
        let store = MemoryStore::with_persistence(path.clone()).expect("open store");
        store.save_pipeline(&first).await.expect("save first");
        drop(store);

        let replacement = test_pipeline("Replacement", now);
        append_journal_entry(
            &wal_path_for(&path),
            &StoreJournalEntry::PutPipeline {
                generation: 0,
                pipeline: replacement.clone(),
                evicted: Some(first.id),
            },
        )
        .expect("append eviction entry");

        let reloaded = MemoryStore::with_persistence(path).expect("reload store");
        let all = reloaded.list_pipelines().await.expect("list pipelines");
        assert_eq!(all.len(), 1);
        assert!(
            !reloaded.has_pipeline(&first.id).await.expect("has first"),
            "journaled eviction must remove the evicted workflow on replay"
        );
        assert_eq!(
            reloaded
                .get_pipeline(&replacement.id)
                .await
                .expect("get replacement")
                .expect("replacement present")
                .name,
            "Replacement"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_memory_store_reads_legacy_snapshot_without_generation() {
        let (dir, path) = temp_store_path("legacy");
        std::fs::create_dir_all(&dir).expect("create dir");
        std::fs::write(&path, r#"{"pipelines":[],"voices":[]}"#).expect("write legacy snapshot");

        let now = chrono::Utc::now();
        let pipeline = test_pipeline("After legacy", now);
        let store = MemoryStore::with_persistence(path.clone()).expect("open legacy store");
        store.save_pipeline(&pipeline).await.expect("save pipeline");
        drop(store);

        let reloaded = MemoryStore::with_persistence(path).expect("reload store");
        assert_eq!(
            reloaded
                .get_pipeline(&pipeline.id)
                .await
                .expect("get pipeline")
                .expect("pipeline present")
                .name,
            "After legacy"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
