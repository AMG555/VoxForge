use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::RwLock;
use uuid::Uuid;

use async_trait::async_trait;

use super::DataStore;
use crate::error::{Result, VoxForgeError};
use crate::models::{PipelineDefinition, Voice};

static NEXT_STORE_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Default, Serialize, Deserialize)]
struct StoreSnapshot {
    #[serde(default)]
    pipelines: Vec<PipelineDefinition>,
    #[serde(default)]
    voices: Vec<Voice>,
}

#[derive(Clone, Default)]
pub struct MemoryStore {
    pipelines: Arc<RwLock<HashMap<Uuid, PipelineDefinition>>>,
    voices: Arc<RwLock<HashMap<String, Voice>>>,
    persistence_path: Option<PathBuf>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Create a store backed by an atomic JSON snapshot file so pipelines and
    /// saved voices survive daemon restarts without an external database.
    pub fn with_persistence(path: PathBuf) -> Result<Self> {
        let mut pipelines = HashMap::new();
        let mut voices = HashMap::new();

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
            for p in snap.pipelines {
                pipelines.insert(p.id, p);
            }
            for v in snap.voices {
                voices.insert(v.id.clone(), v);
            }
        }

        Ok(Self {
            pipelines: Arc::new(RwLock::new(pipelines)),
            voices: Arc::new(RwLock::new(voices)),
            persistence_path: Some(path),
        })
    }

    async fn persist_if_configured(&self) -> Result<()> {
        let Some(ref path) = self.persistence_path else {
            return Ok(());
        };
        let pipelines: Vec<PipelineDefinition> =
            self.pipelines.read().await.values().cloned().collect();
        let voices: Vec<Voice> = self.voices.read().await.values().cloned().collect();
        let path_buf = path.clone();
        tokio::task::spawn_blocking(move || {
            let snap = StoreSnapshot { pipelines, voices };
            write_snapshot_atomic(&path_buf, &snap)
        })
        .await
        .map_err(|e| VoxForgeError::Storage(format!("Store persistence task failed: {e}")))?
    }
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
    let json = serde_json::to_string_pretty(snap)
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

    async fn save_pipeline(&self, pipeline: &PipelineDefinition) -> Result<()> {
        {
            let mut lock = self.pipelines.write().await;
            if lock.len() >= 1000 && !lock.contains_key(&pipeline.id) {
                if let Some(oldest_key) = lock.keys().next().cloned() {
                    lock.remove(&oldest_key);
                }
            }
            lock.insert(pipeline.id, pipeline.clone());
        }
        self.persist_if_configured().await
    }

    async fn list_pipelines(&self) -> Result<Vec<PipelineDefinition>> {
        let lock = self.pipelines.read().await;
        Ok(lock.values().cloned().collect())
    }

    async fn delete_pipeline(&self, id: &Uuid) -> Result<bool> {
        let removed = {
            let mut lock = self.pipelines.write().await;
            lock.remove(id).is_some()
        };
        if removed {
            self.persist_if_configured().await?;
        }
        Ok(removed)
    }

    async fn get_voice(&self, id: &str) -> Result<Option<Voice>> {
        let lock = self.voices.read().await;
        Ok(lock.get(id).cloned())
    }

    async fn save_voice(&self, voice: &Voice) -> Result<()> {
        {
            let mut lock = self.voices.write().await;
            lock.insert(voice.id.clone(), voice.clone());
        }
        self.persist_if_configured().await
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

    #[tokio::test]
    async fn test_memory_store_persists_pipelines_across_restart() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("vf-store-{unique}"));
        let path = dir.join("store.json");

        let now = chrono::Utc::now();
        let pipeline = PipelineDefinition {
            id: Uuid::new_v4(),
            name: "Persisted Test".to_string(),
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
        };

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
}
