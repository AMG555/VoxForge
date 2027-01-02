//! System-wide detection of already-installed model weights.
//!
//! The curated catalog owns its download directory, but normal users frequently
//! already have the same weights through a HuggingFace cache, an OpenAI Whisper
//! cache, or a Piper voice directory written by an earlier install. The catalog
//! must reflect those installations instead of offering a second download.
//!
//! Detection is read-only and conservative: placeholder/LFS files, dangling
//! symlinks, and incomplete HuggingFace snapshots (for example a
//! `faster-whisper-small` snapshot that has a tokenizer but no `model.bin`) are
//! never treated as installed.

use chrono::{DateTime, Utc};
use std::path::{Path, PathBuf};

use crate::models::{CatalogItem, ModelFormat};

/// Installed weights are present in the catalog's managed download directory.
pub const SOURCE_CATALOG: &str = "catalog";
/// Installed in another VoxForge/system models directory.
pub const SOURCE_SYSTEM_MODELS: &str = "system_models_dir";
/// Installed in a HuggingFace cache snapshot.
pub const SOURCE_HF_CACHE: &str = "huggingface_cache";
/// Installed in a runtime-specific cache such as `~/.cache/whisper`.
pub const SOURCE_RUNTIME_CACHE: &str = "runtime_cache";

/// Minimum size for a HuggingFace snapshot file to count as real weights. This
/// rejects Git LFS pointer files and stray zero-byte placeholders.
const MIN_HF_WEIGHT_BYTES: u64 = 1024 * 1024;
/// Minimum size for a tokenizer/config companion in a cached snapshot.
const MIN_HF_TOKENIZER_BYTES: u64 = 1024;
/// Minimum size for a runtime cache weight file such as `base.pt`.
const MIN_RUNTIME_WEIGHT_BYTES: u64 = 1024 * 1024;

/// Filesystem roots scanned for installed model weights.
///
/// Tests construct this directly so detection never reads the developer's real
/// home directory or mutates process-wide environment variables.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallRoots {
    /// Primary directory where catalog installs are written and uninstalled.
    pub managed_models_dir: PathBuf,
    /// Additional model directories scanned for existing installations.
    pub scan_model_dirs: Vec<PathBuf>,
    /// HuggingFace hub cache roots (`.../hub`), not the parent `.cache`.
    pub hf_hub_dirs: Vec<PathBuf>,
    /// OpenAI Whisper checkpoints (`base.pt`, `small.pt`, ...).
    pub whisper_cache_dirs: Vec<PathBuf>,
    /// Optional explicit Silero VAD ONNX paths (torch hub cache, etc.).
    pub silero_vad_paths: Vec<PathBuf>,
}

impl Default for InstallRoots {
    fn default() -> Self {
        Self::from_env()
    }
}

impl InstallRoots {
    /// Build scan roots from the active process environment.
    pub fn from_env() -> Self {
        let managed_models_dir = std::env::var("VOXFORGE_MODELS_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("models"));

        let mut scan_model_dirs = vec![managed_models_dir.clone()];
        let data_dir = active_data_dir();
        let data_models = data_dir.join("models");
        push_unique(&mut scan_model_dirs, data_models);

        let home = home_dir();
        let mut hf_hub_dirs = Vec::new();
        for var in ["HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"] {
            if let Ok(dir) = std::env::var(var) {
                let trimmed = dir.trim();
                if !trimmed.is_empty() {
                    push_unique(&mut hf_hub_dirs, PathBuf::from(trimmed));
                }
            }
        }
        if let Ok(dir) = std::env::var("HF_HOME") {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                push_unique(&mut hf_hub_dirs, PathBuf::from(trimmed).join("hub"));
            }
        }
        if let Ok(dir) = std::env::var("XDG_CACHE_HOME") {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                push_unique(
                    &mut hf_hub_dirs,
                    PathBuf::from(trimmed).join("huggingface").join("hub"),
                );
            }
        }
        if let Some(home) = home.as_ref() {
            push_unique(
                &mut hf_hub_dirs,
                home.join(".cache").join("huggingface").join("hub"),
            );
        }
        if cfg!(windows) {
            if let Ok(local) = std::env::var("LOCALAPPDATA") {
                let trimmed = local.trim();
                if !trimmed.is_empty() {
                    push_unique(
                        &mut hf_hub_dirs,
                        PathBuf::from(trimmed).join("huggingface").join("hub"),
                    );
                }
            }
        }

        let mut whisper_cache_dirs = Vec::new();
        if let Ok(dir) = std::env::var("XDG_CACHE_HOME") {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                push_unique(
                    &mut whisper_cache_dirs,
                    PathBuf::from(trimmed).join("whisper"),
                );
            }
        }
        if let Some(home) = home.as_ref() {
            push_unique(&mut whisper_cache_dirs, home.join(".cache").join("whisper"));
        }

        let mut silero_vad_paths = Vec::new();
        if let Some(home) = home.as_ref() {
            push_unique(
                &mut silero_vad_paths,
                home.join(".cache")
                    .join("torch")
                    .join("hub")
                    .join("snakers4_silero-vad_master")
                    .join("src")
                    .join("silero_vad")
                    .join("data")
                    .join("silero_vad.onnx"),
            );
        }

        Self {
            managed_models_dir,
            scan_model_dirs,
            hf_hub_dirs,
            whisper_cache_dirs,
            silero_vad_paths,
        }
    }

    /// Isolated roots for unit tests rooted at `dir` (no host caches scanned).
    pub fn isolated(dir: impl Into<PathBuf>) -> Self {
        let dir = dir.into();
        Self {
            managed_models_dir: dir.clone(),
            scan_model_dirs: vec![dir],
            hf_hub_dirs: Vec::new(),
            whisper_cache_dirs: Vec::new(),
            silero_vad_paths: Vec::new(),
        }
    }
}

fn push_unique(list: &mut Vec<PathBuf>, path: PathBuf) {
    if !list.iter().any(|existing| existing == &path) {
        list.push(path);
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var("HOME")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("USERPROFILE")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .map(PathBuf::from)
        })
}

fn active_data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("VOXFORGE_DATA_DIR") {
        let p = PathBuf::from(dir.trim());
        if !p.as_os_str().is_empty() {
            return p;
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let trimmed = appdata.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("VoxForge");
            }
        }
    }
    home_dir()
        .map(|home| home.join(".voxforge"))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// A verified local installation discovered on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedInstall {
    pub path: PathBuf,
    pub source: &'static str,
    pub installed_at: Option<DateTime<Utc>>,
}

/// Target filename used when the catalog downloads a model itself.
pub fn target_filename_for_model(id: &str, format: ModelFormat) -> String {
    if id == "silero-vad" {
        return "silero_vad.onnx".to_string();
    }
    let ext = match format {
        ModelFormat::Onnx => "onnx",
        ModelFormat::Safetensors => "safetensors",
        ModelFormat::PyTorch => "pt",
        ModelFormat::Ggml => "bin",
    };
    format!("{id}.{ext}")
}

/// Candidate filenames in a local models directory for a catalog item.
fn local_candidates(item: &CatalogItem) -> Vec<String> {
    let mut names = vec![target_filename_for_model(&item.id, item.format)];
    if item.id == "piper-en-lessac-medium" {
        names.push("en_US-lessac-medium.onnx".to_string());
    }
    names
}

fn file_metadata(path: &Path, min_bytes: u64) -> Option<DateTime<Utc>> {
    // `metadata` follows symlinks, so HuggingFace snapshot links resolve to the
    // real blob and report its size; dangling links error and are rejected.
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() < min_bytes {
        return None;
    }
    Some(
        meta.modified()
            .map(DateTime::<Utc>::from)
            .unwrap_or_else(|_| Utc::now()),
    )
}

/// Detect a model installed anywhere on the machine using explicit scan roots.
pub fn detect_install(item: &CatalogItem, roots: &InstallRoots) -> Option<DetectedInstall> {
    if item.id == voxforge_core::voxpack::POCKET_MULTILINGUAL_ENGINE_ID {
        return detect_pocket_multilingual(item, roots);
    }
    if let Some(found) = detect_in_model_dirs(item, roots) {
        return Some(found);
    }
    if let Some(found) = detect_in_runtime_caches(item, roots) {
        return Some(found);
    }
    if let Some(found) = detect_in_hf_cache(item, roots) {
        return Some(found);
    }
    None
}

fn detect_pocket_multilingual(item: &CatalogItem, roots: &InstallRoots) -> Option<DetectedInstall> {
    let _ = item;
    let dir_name = voxforge_core::voxpack::POCKET_MULTILINGUAL_DIR_NAME;
    for dir in &roots.scan_model_dirs {
        for candidate in [dir.join(dir_name), dir.clone()] {
            if let Some(found) = pocket_assets_in_directory(&candidate) {
                let installed_at = file_metadata(&found.weights_path, 1);
                let source = if same_dir(dir, &roots.managed_models_dir) {
                    SOURCE_CATALOG
                } else {
                    SOURCE_SYSTEM_MODELS
                };
                return Some(DetectedInstall {
                    path: found.directory,
                    source,
                    installed_at,
                });
            }
        }
    }
    let repo_folder = "models--Thanushttk--pocket-tts-multilingual";
    for hub in &roots.hf_hub_dirs {
        for snapshot in snapshot_dirs(hub, repo_folder) {
            if let Some(found) = pocket_assets_in_directory(&snapshot) {
                let installed_at = file_metadata(&found.weights_path, 1);
                return Some(DetectedInstall {
                    path: found.directory,
                    source: SOURCE_HF_CACHE,
                    installed_at,
                });
            }
        }
    }
    None
}

fn detect_in_model_dirs(item: &CatalogItem, roots: &InstallRoots) -> Option<DetectedInstall> {
    let names = local_candidates(item);
    for dir in &roots.scan_model_dirs {
        for name in &names {
            let candidate = dir.join(name);
            if let Some(installed_at) = file_metadata(&candidate, 1) {
                let source = if same_dir(dir, &roots.managed_models_dir) {
                    SOURCE_CATALOG
                } else {
                    SOURCE_SYSTEM_MODELS
                };
                return Some(DetectedInstall {
                    path: candidate,
                    source,
                    installed_at: Some(installed_at),
                });
            }
        }
    }
    None
}

fn same_dir(a: &Path, b: &Path) -> bool {
    let ca = std::fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = std::fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    ca == cb
}

fn detect_in_runtime_caches(item: &CatalogItem, roots: &InstallRoots) -> Option<DetectedInstall> {
    if item.id == "silero-vad" {
        for path in &roots.silero_vad_paths {
            if let Some(installed_at) = file_metadata(path, 1) {
                return Some(DetectedInstall {
                    path: path.clone(),
                    source: SOURCE_RUNTIME_CACHE,
                    installed_at: Some(installed_at),
                });
            }
        }
    }

    let whisper_name = match item.id.as_str() {
        "whisper-base" => Some("base.pt"),
        "whisper-small" => Some("small.pt"),
        _ => None,
    };
    if let Some(name) = whisper_name {
        for dir in &roots.whisper_cache_dirs {
            let candidate = dir.join(name);
            if let Some(installed_at) = file_metadata(&candidate, MIN_RUNTIME_WEIGHT_BYTES) {
                return Some(DetectedInstall {
                    path: candidate,
                    source: SOURCE_RUNTIME_CACHE,
                    installed_at: Some(installed_at),
                });
            }
        }
    }
    None
}

fn detect_in_hf_cache(item: &CatalogItem, roots: &InstallRoots) -> Option<DetectedInstall> {
    if roots.hf_hub_dirs.is_empty() {
        return None;
    }

    // Special runtime repositories that differ from the catalog download URL.
    if item.id == "kokoro-v0_19" {
        for hub in &roots.hf_hub_dirs {
            // Runtime sidecar downloads hexgrad/Kokoro-82M. A snapshot that only
            // has config.json/voices is incomplete and must not count.
            if let Some(path) = find_hf_any_weight_file(hub, "models--hexgrad--Kokoro-82M") {
                let installed_at = file_metadata(&path, MIN_HF_WEIGHT_BYTES);
                if installed_at.is_some() {
                    return Some(DetectedInstall {
                        path,
                        source: SOURCE_HF_CACHE,
                        installed_at,
                    });
                }
            }
        }
    }

    let faster_whisper_repo = match item.id.as_str() {
        "whisper-base" => Some("models--Systran--faster-whisper-base"),
        "whisper-small" => Some("models--Systran--faster-whisper-small"),
        _ => None,
    };
    if let Some(repo) = faster_whisper_repo {
        for hub in &roots.hf_hub_dirs {
            if let Some((path, installed_at)) = find_complete_faster_whisper_snapshot(hub, repo) {
                return Some(DetectedInstall {
                    path,
                    source: SOURCE_HF_CACHE,
                    installed_at,
                });
            }
        }
    }

    // Generic HuggingFace catalog mapping derived from the pinned download URL.
    if let Some((repo_folder, rel_path)) = hf_download_target(&item.download_url) {
        for hub in &roots.hf_hub_dirs {
            if let Some(path) = find_hf_snapshot_file(hub, &repo_folder, &rel_path) {
                let installed_at = file_metadata(&path, MIN_HF_WEIGHT_BYTES);
                if installed_at.is_some() {
                    return Some(DetectedInstall {
                        path,
                        source: SOURCE_HF_CACHE,
                        installed_at,
                    });
                }
            }
        }
    }

    // IndicF5 is also distributed under the upstream ai4bharat repo.
    if item.id == "indicf5-indic" {
        for hub in &roots.hf_hub_dirs {
            if let Some(path) =
                find_hf_snapshot_file(hub, "models--ai4bharat--IndicF5", "model.safetensors")
            {
                let installed_at = file_metadata(&path, MIN_HF_WEIGHT_BYTES);
                if installed_at.is_some() {
                    return Some(DetectedInstall {
                        path,
                        source: SOURCE_HF_CACHE,
                        installed_at,
                    });
                }
            }
        }
    }

    None
}

/// Parse `https://huggingface.co/<owner>/<repo>/resolve/<rev>/<relpath>` into
/// the cache folder name and relative snapshot path.
fn hf_download_target(url: &str) -> Option<(String, String)> {
    let parsed = reqwest::Url::parse(url).ok()?;
    if !parsed
        .host_str()
        .map(|h| h.eq_ignore_ascii_case("huggingface.co"))
        .unwrap_or(false)
    {
        return None;
    }
    let segments: Vec<&str> = parsed
        .path_segments()?
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.len() < 5 || segments[2] != "resolve" {
        return None;
    }
    let repo_folder = format!("models--{}--{}", segments[0], segments[1]);
    let rel_path = segments[4..].join("/");
    Some((repo_folder, rel_path))
}

fn snapshot_dirs(hub: &Path, repo_folder: &str) -> Vec<PathBuf> {
    let snapshots = hub.join(repo_folder).join("snapshots");
    let Ok(entries) = std::fs::read_dir(&snapshots) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|path| path.is_dir())
        .collect();
    // Newest lexicographically last; reverse so the most recent commit wins.
    dirs.sort();
    dirs.reverse();
    dirs
}

fn find_hf_snapshot_file(hub: &Path, repo_folder: &str, rel_path: &str) -> Option<PathBuf> {
    let rel = Path::new(rel_path);
    let basename = rel.file_name()?.to_str()?;
    for snapshot in snapshot_dirs(hub, repo_folder) {
        let candidate = snapshot.join(rel);
        if file_metadata(&candidate, MIN_HF_WEIGHT_BYTES).is_some() {
            return Some(candidate);
        }
        // Some repos expose the same filename under a different subdirectory;
        // accept a uniquely named weight file in the snapshot as a fallback.
        if let Some(found) = find_file_recursively(&snapshot, basename, MIN_HF_WEIGHT_BYTES, 6) {
            return Some(found);
        }
    }
    None
}

fn find_hf_any_weight_file(hub: &Path, repo_folder: &str) -> Option<PathBuf> {
    for snapshot in snapshot_dirs(hub, repo_folder) {
        let mut found = Vec::new();
        collect_weight_files(&snapshot, &mut found, 0);
        found.sort();
        if let Some(path) = found.into_iter().next() {
            return Some(path);
        }
    }
    None
}

fn is_weight_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ["model.pth", "model.pt", "model.onnx", "model.safetensors"]
        .iter()
        .any(|needle| lower == *needle)
        || (lower.contains("kokoro")
            && (lower.ends_with(".pth")
                || lower.ends_with(".pt")
                || lower.ends_with(".safetensors")))
}

fn collect_weight_files(dir: &Path, out: &mut Vec<PathBuf>, depth: usize) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if name.eq_ignore_ascii_case("voices") {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            collect_weight_files(&path, out, depth + 1);
        } else if is_weight_filename(name) && file_metadata(&path, MIN_HF_WEIGHT_BYTES).is_some() {
            out.push(path);
        }
    }
}

fn find_file_recursively(
    dir: &Path,
    basename: &str,
    min_bytes: u64,
    remaining_depth: usize,
) -> Option<PathBuf> {
    if remaining_depth == 0 {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        if name.to_str() == Some(basename) && file_metadata(&path, min_bytes).is_some() {
            return Some(path);
        }
        if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
            subdirs.push(path);
        }
    }
    for subdir in subdirs {
        if let Some(found) =
            find_file_recursively(&subdir, basename, min_bytes, remaining_depth - 1)
        {
            return Some(found);
        }
    }
    None
}

/// A faster-whisper snapshot must contain both the CTranslate2 weights and its
/// tokenizer; partial snapshots left by an interrupted download are ignored.
fn find_complete_faster_whisper_snapshot(
    hub: &Path,
    repo_folder: &str,
) -> Option<(PathBuf, Option<DateTime<Utc>>)> {
    for snapshot in snapshot_dirs(hub, repo_folder) {
        let model_bin = snapshot.join("model.bin");
        let tokenizer = snapshot.join("tokenizer.json");
        let Some(model_modified) = file_metadata(&model_bin, MIN_HF_WEIGHT_BYTES) else {
            continue;
        };
        if file_metadata(&tokenizer, MIN_HF_TOKENIZER_BYTES).is_none() {
            continue;
        }
        return Some((model_bin, Some(model_modified)));
    }
    None
}

/// Resolved local files for the pinned `pocket-tts-multilingual` model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PocketMultilingualAssets {
    pub directory: PathBuf,
    pub config_path: PathBuf,
    pub weights_path: PathBuf,
    pub tokenizer_path: PathBuf,
}

/// Local directory layout used by the catalog for `pocket-tts-multilingual`.
pub fn pocket_multilingual_install_dir(managed_models_dir: &Path) -> PathBuf {
    managed_models_dir.join(voxforge_core::voxpack::POCKET_MULTILINGUAL_DIR_NAME)
}

fn pocket_assets_in_directory(dir: &Path) -> Option<PocketMultilingualAssets> {
    let assets = voxforge_core::voxpack::POCKET_MULTILINGUAL_ASSETS;
    if !assets
        .iter()
        .all(|asset| file_metadata(&dir.join(asset.filename), 1).is_some())
    {
        return None;
    }
    Some(PocketMultilingualAssets {
        directory: dir.to_path_buf(),
        config_path: dir.join(assets[0].filename),
        weights_path: dir.join(assets[1].filename),
        tokenizer_path: dir.join(assets[2].filename),
    })
}

/// Locate the pinned Pocket TTS Multilingual asset triplet under explicit roots.
pub fn find_pocket_multilingual_assets(roots: &InstallRoots) -> Option<PocketMultilingualAssets> {
    for dir in &roots.scan_model_dirs {
        if let Some(found) = pocket_assets_in_directory(
            &dir.join(voxforge_core::voxpack::POCKET_MULTILINGUAL_DIR_NAME),
        ) {
            return Some(found);
        }
        if let Some(found) = pocket_assets_in_directory(dir) {
            return Some(found);
        }
    }
    let repo_folder = "models--Thanushttk--pocket-tts-multilingual";
    for hub in &roots.hf_hub_dirs {
        for snapshot in snapshot_dirs(hub, repo_folder) {
            if let Some(found) = pocket_assets_in_directory(&snapshot) {
                return Some(found);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ModelStatus, ModelType, QualityTier};
    use tempfile_stub::TempDir;

    mod tempfile_stub {
        use std::path::{Path, PathBuf};

        pub struct TempDir {
            path: PathBuf,
        }

        impl TempDir {
            pub fn new(label: &str) -> Self {
                let mut path = std::env::temp_dir();
                let unique = format!(
                    "vf-catalog-{label}-{}-{}",
                    std::process::id(),
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_nanos()
                );
                path.push(unique);
                std::fs::create_dir_all(&path).expect("create temp dir");
                Self { path }
            }

            pub fn path(&self) -> &Path {
                &self.path
            }
        }

        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.path);
            }
        }
    }

    fn write_sparse(path: &Path, len: u64) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let file = std::fs::File::create(path).unwrap();
        file.set_len(len).unwrap();
    }

    fn sample_item(id: &str, download_url: &str) -> CatalogItem {
        let format = if download_url.ends_with(".onnx") || download_url.contains(".onnx") {
            ModelFormat::Onnx
        } else {
            ModelFormat::Safetensors
        };
        CatalogItem {
            id: id.to_string(),
            name: id.to_string(),
            description: String::new(),
            model_type: ModelType::Tts,
            format,
            size_bytes: 100,
            sha256: String::new(),
            download_url: download_url.to_string(),
            docs_url: String::new(),
            license: String::new(),
            license_url: String::new(),
            license_risk: crate::models::LicenseRisk::Permissive,
            pros: Vec::new(),
            cons: Vec::new(),
            best_for: Vec::new(),
            min_ram_mb: 0,
            min_vram_mb: 0,
            requires_gpu: false,
            runtime_requirement: String::new(),
            supported_languages: Vec::new(),
            quality_tier: QualityTier::Standard,
            quality_rank: 70,
            status: ModelStatus::Available,
            installed_at: None,
            local_path: None,
            system_fit: None,
            installed_source: None,
        }
    }

    #[test]
    fn detects_direct_piper_and_alias_in_managed_dir() {
        let tmp = TempDir::new("piper");
        let roots = InstallRoots::isolated(tmp.path());
        write_sparse(&tmp.path().join("en_US-lessac-medium.onnx"), 4096);
        let item = sample_item(
            "piper-en-lessac-medium",
            "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx",
        );
        let found = detect_install(&item, &roots).expect("alias must be detected");
        assert_eq!(found.source, SOURCE_CATALOG);
        assert!(found.path.ends_with("en_US-lessac-medium.onnx"));
    }

    #[test]
    fn rejects_zero_byte_placeholders() {
        let tmp = TempDir::new("zero");
        let roots = InstallRoots::isolated(tmp.path());
        write_sparse(&tmp.path().join("silero_vad.onnx"), 0);
        let item = sample_item(
            "silero-vad",
            "https://github.com/snakers4/silero-vad/raw/x.onnx",
        );
        assert!(detect_install(&item, &roots).is_none());
    }

    #[test]
    fn detects_complete_hf_snapshot_and_rejects_incomplete() {
        let tmp = TempDir::new("hf");
        let hub = tmp.path().join("hub");
        // Real OmniVoice snapshot.
        write_sparse(
            &hub.join("models--k2-fsa--OmniVoice")
                .join("snapshots")
                .join("abc")
                .join("model.safetensors"),
            2 * 1024 * 1024,
        );
        let omni = sample_item(
            "omnivoice-base",
            "https://huggingface.co/k2-fsa/OmniVoice/resolve/main/model.safetensors",
        );
        let mut roots = InstallRoots::isolated(tmp.path().join("models"));
        roots.hf_hub_dirs = vec![hub.clone()];
        let found = detect_install(&omni, &roots).expect("OmniVoice snapshot detected");
        assert_eq!(found.source, SOURCE_HF_CACHE);

        // faster-whisper-small snapshot has tokenizer/config but no model.bin.
        let small_snap = hub
            .join("models--Systran--faster-whisper-small")
            .join("snapshots")
            .join("def");
        write_sparse(&small_snap.join("tokenizer.json"), 4096);
        write_sparse(&small_snap.join("config.json"), 4096);
        let small = sample_item(
            "whisper-small",
            "https://huggingface.co/onnx-community/whisper-small/resolve/main/onnx/encoder_model.onnx",
        );
        assert!(detect_install(&small, &roots).is_none());

        // Kokoro cache has only config + a small voice file.
        let kokoro_snap = hub
            .join("models--hexgrad--Kokoro-82M")
            .join("snapshots")
            .join("xyz");
        write_sparse(&kokoro_snap.join("config.json"), 4096);
        write_sparse(&kokoro_snap.join("voices").join("af_nicole.pt"), 4096);
        let kokoro = sample_item(
            "kokoro-v0_19",
            "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model.onnx",
        );
        assert!(detect_install(&kokoro, &roots).is_none());
    }

    #[test]
    fn detects_runtime_whisper_and_complete_faster_whisper() {
        let tmp = TempDir::new("whisper");
        let whisper_dir = tmp.path().join("whisper-cache");
        let hub = tmp.path().join("hub");
        write_sparse(&whisper_dir.join("small.pt"), 2 * 1024 * 1024);
        let snap = hub
            .join("models--Systran--faster-whisper-base")
            .join("snapshots")
            .join("abc");
        write_sparse(&snap.join("model.bin"), 2 * 1024 * 1024);
        write_sparse(&snap.join("tokenizer.json"), 4096);

        let mut roots = InstallRoots::isolated(tmp.path().join("models"));
        roots.whisper_cache_dirs = vec![whisper_dir];
        roots.hf_hub_dirs = vec![hub];

        let small = sample_item(
            "whisper-small",
            "https://huggingface.co/onnx-community/whisper-small/resolve/main/onnx/encoder_model.onnx",
        );
        let found = detect_install(&small, &roots).expect("small.pt detected");
        assert_eq!(found.source, SOURCE_RUNTIME_CACHE);
        assert!(found.path.ends_with("small.pt"));

        let base = sample_item(
            "whisper-base",
            "https://huggingface.co/onnx-community/whisper-base/resolve/main/onnx/encoder_model.onnx",
        );
        let found = detect_install(&base, &roots).expect("complete faster-whisper detected");
        assert_eq!(found.source, SOURCE_HF_CACHE);
        assert!(found.path.ends_with("model.bin"));
    }

    #[test]
    fn detects_system_models_dir_separately_from_managed_dir() {
        let tmp = TempDir::new("sysdir");
        let managed = tmp.path().join("managed");
        let system = tmp.path().join("appdata-models");
        write_sparse(&system.join("en_US-amy-medium.onnx"), 4096);
        let roots = InstallRoots {
            managed_models_dir: managed.clone(),
            scan_model_dirs: vec![managed, system],
            hf_hub_dirs: Vec::new(),
            whisper_cache_dirs: Vec::new(),
            silero_vad_paths: Vec::new(),
        };
        let item = sample_item(
            "en_US-amy-medium",
            "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/amy/medium/en_US-amy-medium.onnx",
        );
        let found = detect_install(&item, &roots).expect("system model detected");
        assert_eq!(found.source, SOURCE_SYSTEM_MODELS);
    }
}
