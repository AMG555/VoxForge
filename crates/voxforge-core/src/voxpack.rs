//! Portable `.voxpack` voice-pack contract and container I/O.
//!
//! A `.voxpack` is a ZIP archive containing exactly `manifest.json` and
//! `state.safetensors`. The state is the Pocket TTS Multilingual streaming
//! cache exported by `pocket-tts` 4.0.1 as exactly 18 tensors. The manifest
//! binds the pack to the reference WAV bytes (`reference_sha256`), the pinned
//! model/config/tokenizer hashes, and the state bytes/hash/size.
//!
//! Validation follows the published portable voice-pack contract so a pack
//! created here imports cleanly into any compatible receiver.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const VOICE_PACK_SUFFIX: &str = ".voxpack";
// Wire-format identifier required by the published `.voxpack` manifest schema.
pub const VOICE_PACK_FORMAT: &str = "voxpilot-voice-pack";
pub const VOICE_PACK_FORMAT_VERSION: i64 = 1;
pub const POCKET_MULTILINGUAL_ENGINE_ID: &str = "pocket-tts-multilingual";
pub const POCKET_MULTILINGUAL_DIR_NAME: &str = "pocket-tts-multilingual";
pub const POCKET_MULTILINGUAL_MODEL_ID: &str = "Thanushttk/pocket-tts-multilingual";
pub const POCKET_MULTILINGUAL_REVISION: &str = "80c7f2835138c62750d76a93d4333c5c5bb6a754";
pub const POCKET_MULTILINGUAL_CONFIG_SHA256: &str =
    "80788a8610630185fc4d83769bdfac52c4c5ec39d46134726ee1f3599a48973b";
pub const POCKET_MULTILINGUAL_WEIGHTS_SHA256: &str =
    "0b30651a2efc229386076c85e241ded3059d9257652b86572a1a16e7550be09f";
pub const POCKET_MULTILINGUAL_TOKENIZER_SHA256: &str =
    "7cdecfa73a9476e4ef7c009ceacfa1d461bbcbc23b185113879855cde23be9cf";
pub const POCKET_STATE_SCHEMA_VERSION: i64 = 1;
pub const POCKET_RUNTIME_VERSION: &str = "4.0.1";
pub const POCKET_ADAPTER_VERSION: &str = "pocket-tts-multilingual-state-v1";
pub const PACK_MANIFEST_NAME: &str = "manifest.json";
pub const PACK_STATE_NAME: &str = "state.safetensors";

pub const MAX_VOXPACK_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_PACK_MANIFEST_BYTES: usize = 64 * 1024;
pub const MAX_PACK_STATE_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_PACK_ENTRIES: usize = 2;
pub const MAX_SAFETENSORS_HEADER_BYTES: usize = 1024 * 1024;
pub const MAX_POCKET_STATE_FRAMES: usize = 4096;
pub const POCKET_LAYERS: usize = 6;
pub const POCKET_TENSOR_COUNT: usize = POCKET_LAYERS * 3;

pub const PACK_ATTRIBUTION_MODEL: &str = "Thanushttk/pocket-tts-multilingual \
(revision 80c7f2835138c62750d76a93d4333c5c5bb6a754)";
pub const PACK_ATTRIBUTION_VOICE_STATE: &str =
    "Pocket TTS Multilingual voice state encoded from the user's reference audio \
(18 transformer cache tensors, state schema v1)";
pub const PACK_ATTRIBUTION_LICENSE: &str =
    "CC-BY-4.0 (model weights); pocket-tts package license varies";

const POCKET_SUFFIXES: [&str; 3] = ["offset", "pad", "cache"];
const ZIP_LOCAL_HEADER_SIG: u32 = 0x0403_4b50;
const ZIP_CENTRAL_HEADER_SIG: u32 = 0x0201_4b50;
const ZIP_EOCD_SIG: u32 = 0x0605_4b50;
const ZIP_STORED: u16 = 0;

/// Classification of a voice-pack validation failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoxPackErrorKind {
    /// Structural/parse/state corruption (receiver status `corrupt`).
    Corrupt,
    /// Valid structure but targets another runtime/model (maps to `incompatible`).
    Incompatible,
    /// Exceeds an upload/decoded size cap.
    TooLarge,
    /// Pack was baked for different reference WAV bytes (maps to `stale`).
    ReferenceMismatch,
}

/// Error returned while validating or building a `.voxpack`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum VoxPackError {
    #[error("{0}")]
    Corrupt(String),
    #[error("{0}")]
    Incompatible(String),
    #[error("{0}")]
    TooLarge(String),
    #[error("{0}")]
    ReferenceMismatch(String),
}

impl VoxPackError {
    pub fn kind(&self) -> VoxPackErrorKind {
        match self {
            Self::Corrupt(_) => VoxPackErrorKind::Corrupt,
            Self::Incompatible(_) => VoxPackErrorKind::Incompatible,
            Self::TooLarge(_) => VoxPackErrorKind::TooLarge,
            Self::ReferenceMismatch(_) => VoxPackErrorKind::ReferenceMismatch,
        }
    }

    fn corrupt(message: impl Into<String>) -> Self {
        Self::Corrupt(message.into())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoicePackAttribution {
    pub model: String,
    pub voice_state: String,
    pub license: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoicePackModelBinding {
    pub id: String,
    pub revision: String,
    pub config_sha256: String,
    pub weights_sha256: String,
    pub tokenizer_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoicePackStateBinding {
    pub file: String,
    pub sha256: String,
    pub size_bytes: i64,
    pub tensor_count: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoicePackManifest {
    pub format: String,
    pub format_version: i64,
    pub engine_id: String,
    pub state_schema_version: i64,
    pub runtime_version: String,
    pub adapter_version: String,
    pub model: VoicePackModelBinding,
    pub reference_sha256: String,
    pub state: VoicePackStateBinding,
    pub attribution: VoicePackAttribution,
    #[serde(default)]
    pub created_by: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PocketStateInfo {
    pub sequence_length: usize,
    pub tensor_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedVoicePack {
    pub manifest: VoicePackManifest,
    pub state_bytes: Vec<u8>,
    pub state_info: PocketStateInfo,
}

/// Pinned model assets for `pocket-tts-multilingual`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PinnedPocketAsset {
    pub filename: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    pub size_bytes: u64,
}

pub const POCKET_MULTILINGUAL_ASSETS: [PinnedPocketAsset; 3] = [
    PinnedPocketAsset {
        filename: "config.yaml",
        url: "https://huggingface.co/Thanushttk/pocket-tts-multilingual/resolve/80c7f2835138c62750d76a93d4333c5c5bb6a754/config.yaml",
        sha256: POCKET_MULTILINGUAL_CONFIG_SHA256,
        size_bytes: 1151,
    },
    PinnedPocketAsset {
        filename: "model.safetensors",
        url: "https://huggingface.co/Thanushttk/pocket-tts-multilingual/resolve/80c7f2835138c62750d76a93d4333c5c5bb6a754/model.safetensors",
        sha256: POCKET_MULTILINGUAL_WEIGHTS_SHA256,
        size_bytes: 438_033_312,
    },
    PinnedPocketAsset {
        filename: "tokenizer.model",
        url: "https://huggingface.co/Thanushttk/pocket-tts-multilingual/resolve/80c7f2835138c62750d76a93d4333c5c5bb6a754/tokenizer.model",
        sha256: POCKET_MULTILINGUAL_TOKENIZER_SHA256,
        size_bytes: 310_300,
    },
];

/// SHA-256 of arbitrary bytes as lowercase hex.
pub fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    hex::encode(digest)
}

/// True when `value` matches `^[a-f0-9]{64}$`.
pub fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The exact model/config/tokenizer binding for the pinned Pocket TTS
/// Multilingual release.
pub fn expected_pocket_model_binding() -> VoicePackModelBinding {
    VoicePackModelBinding {
        id: POCKET_MULTILINGUAL_MODEL_ID.to_string(),
        revision: POCKET_MULTILINGUAL_REVISION.to_string(),
        config_sha256: POCKET_MULTILINGUAL_CONFIG_SHA256.to_string(),
        weights_sha256: POCKET_MULTILINGUAL_WEIGHTS_SHA256.to_string(),
        tokenizer_sha256: POCKET_MULTILINGUAL_TOKENIZER_SHA256.to_string(),
    }
}

fn check_string_len(field: &str, value: &str, min: usize, max: usize) -> Result<(), VoxPackError> {
    if value.len() < min || value.len() > max {
        return Err(VoxPackError::corrupt(format!(
            "Invalid voice pack manifest ({field}: string length must be between {min} and {max})"
        )));
    }
    Ok(())
}

fn check_sha256(field: &str, value: &str) -> Result<(), VoxPackError> {
    if !is_sha256_hex(value) {
        return Err(VoxPackError::corrupt(format!(
            "Invalid voice pack manifest ({field}: string does not match pattern ^[a-f0-9]{{64}}$)"
        )));
    }
    Ok(())
}

fn check_int_bounds(field: &str, value: i64, min: i64, max: i64) -> Result<(), VoxPackError> {
    if value < min || value > max {
        return Err(VoxPackError::corrupt(format!(
            "Invalid voice pack manifest ({field}: value must be between {min} and {max})"
        )));
    }
    Ok(())
}

impl VoicePackManifest {
    /// Validate all field-level constraints (types are enforced by serde).
    pub fn validate_fields(&self) -> Result<(), VoxPackError> {
        check_string_len("format", &self.format, 1, 64)?;
        check_int_bounds("format_version", self.format_version, 0, 1_000_000)?;
        check_string_len("engine_id", &self.engine_id, 1, 64)?;
        check_int_bounds(
            "state_schema_version",
            self.state_schema_version,
            0,
            1_000_000,
        )?;
        check_string_len("runtime_version", &self.runtime_version, 1, 64)?;
        check_string_len("adapter_version", &self.adapter_version, 1, 128)?;
        check_string_len("model.id", &self.model.id, 1, 200)?;
        check_string_len("model.revision", &self.model.revision, 1, 100)?;
        check_sha256("model.config_sha256", &self.model.config_sha256)?;
        check_sha256("model.weights_sha256", &self.model.weights_sha256)?;
        check_sha256("model.tokenizer_sha256", &self.model.tokenizer_sha256)?;
        check_sha256("reference_sha256", &self.reference_sha256)?;
        check_string_len("state.file", &self.state.file, 1, 64)?;
        check_sha256("state.sha256", &self.state.sha256)?;
        check_int_bounds(
            "state.size_bytes",
            self.state.size_bytes,
            1,
            MAX_PACK_STATE_BYTES as i64,
        )?;
        check_int_bounds("state.tensor_count", self.state.tensor_count, 1, 128)?;
        check_string_len("attribution.model", &self.attribution.model, 1, 500)?;
        check_string_len(
            "attribution.voice_state",
            &self.attribution.voice_state,
            1,
            500,
        )?;
        check_string_len("attribution.license", &self.attribution.license, 1, 500)?;
        if let Some(created_by) = &self.created_by {
            if created_by.len() > 200 {
                return Err(VoxPackError::corrupt(
                    "Invalid voice pack manifest (created_by: string length must be at most 200)",
                ));
            }
        }
        if let Some(created_at) = &self.created_at {
            if created_at.len() > 64 {
                return Err(VoxPackError::corrupt(
                    "Invalid voice pack manifest (created_at: string length must be at most 64)",
                ));
            }
        }
        Ok(())
    }

    /// Validate target format/runtime/model compatibility in the exact
    /// order required by the portable voice-pack contract.
    pub fn validate_binding(&self) -> Result<(), VoxPackError> {
        if self.format != VOICE_PACK_FORMAT {
            return Err(VoxPackError::Incompatible(format!(
                "Unsupported voice pack format '{}'",
                self.format
            )));
        }
        if self.format_version != VOICE_PACK_FORMAT_VERSION {
            return Err(VoxPackError::Incompatible(format!(
                "Unsupported voice pack format_version {}",
                self.format_version
            )));
        }
        if self.engine_id != POCKET_MULTILINGUAL_ENGINE_ID {
            return Err(VoxPackError::Incompatible(format!(
                "Unsupported voice pack engine_id '{}'",
                self.engine_id
            )));
        }
        if self.state_schema_version != POCKET_STATE_SCHEMA_VERSION {
            return Err(VoxPackError::Incompatible(format!(
                "Unsupported voice pack state_schema_version {}",
                self.state_schema_version
            )));
        }
        if self.runtime_version != POCKET_RUNTIME_VERSION {
            return Err(VoxPackError::Incompatible(format!(
                "Voice pack targets pocket-tts runtime {}; this build supports {}",
                self.runtime_version, POCKET_RUNTIME_VERSION
            )));
        }
        if self.adapter_version != POCKET_ADAPTER_VERSION {
            return Err(VoxPackError::Incompatible(format!(
                "Unsupported voice pack adapter_version '{}'",
                self.adapter_version
            )));
        }
        if self.model != expected_pocket_model_binding() {
            return Err(VoxPackError::Incompatible(
                "Voice pack model/config/tokenizer SHA-256 binding does not match \
                 the current Pocket TTS Multilingual catalog entry"
                    .to_string(),
            ));
        }
        if self.state.file != PACK_STATE_NAME {
            return Err(VoxPackError::corrupt(
                "Voice pack manifest references an unsupported state file",
            ));
        }
        Ok(())
    }

    /// Serialize deterministically: sorted keys, 2-space indent, trailing newline.
    pub fn to_json_bytes(&self) -> Result<Vec<u8>, VoxPackError> {
        let value = serde_json::to_value(self)
            .map_err(|e| VoxPackError::corrupt(format!("Could not serialize manifest: {e}")))?;
        let sorted = sort_json_keys(value);
        let mut text = serde_json::to_string_pretty(&sorted)
            .map_err(|e| VoxPackError::corrupt(format!("Could not serialize manifest: {e}")))?;
        text.push('\n');
        Ok(text.into_bytes())
    }
}

fn sort_json_keys(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut entries: Vec<(String, serde_json::Value)> = map.into_iter().collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            let mut sorted = serde_json::Map::new();
            for (key, val) in entries {
                sorted.insert(key, sort_json_keys(val));
            }
            serde_json::Value::Object(sorted)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.into_iter().map(sort_json_keys).collect())
        }
        other => other,
    }
}

/// Parse a manifest from raw JSON bytes, enforcing the 64 KB cap.
pub fn parse_manifest_bytes(raw: &[u8]) -> Result<VoicePackManifest, VoxPackError> {
    if raw.len() > MAX_PACK_MANIFEST_BYTES {
        return Err(VoxPackError::TooLarge(
            "Voice pack manifest exceeds the 64 KB limit".to_string(),
        ));
    }
    let text = std::str::from_utf8(raw)
        .map_err(|_| VoxPackError::corrupt("Voice pack manifest is not valid UTF-8 JSON"))?;
    let manifest: VoicePackManifest = serde_json::from_str(text)
        .map_err(|e| VoxPackError::corrupt(format!("Invalid voice pack manifest ({e})")))?;
    manifest.validate_fields()?;
    Ok(manifest)
}

fn expected_pocket_keys() -> Vec<String> {
    let mut keys = Vec::with_capacity(POCKET_TENSOR_COUNT);
    for layer in 0..POCKET_LAYERS {
        for suffix in POCKET_SUFFIXES {
            keys.push(format!("transformer.layers.{layer}.self_attn/{suffix}"));
        }
    }
    keys
}

fn json_nonneg_int(value: &serde_json::Value) -> Option<i64> {
    value.as_i64().filter(|v| *v >= 0)
}

/// Validate the exact Pocket TTS Multilingual streaming-state tensor schema.
pub fn validate_pocket_state_bytes(data: &[u8]) -> Result<PocketStateInfo, VoxPackError> {
    if data.len() < 8 {
        return Err(VoxPackError::corrupt("Voice pack state is truncated"));
    }
    if data.len() > MAX_PACK_STATE_BYTES {
        return Err(VoxPackError::TooLarge(
            "Voice pack state exceeds the 32 MB decoded limit".to_string(),
        ));
    }
    let header_len_u64 = u64::from_le_bytes(data[0..8].try_into().expect("8 byte prefix"));
    if header_len_u64 < 2 || header_len_u64 > MAX_SAFETENSORS_HEADER_BYTES as u64 {
        return Err(VoxPackError::corrupt(
            "Voice pack state has an invalid safetensors header length",
        ));
    }
    let header_len = header_len_u64 as usize;
    if 8 + header_len > data.len() {
        return Err(VoxPackError::corrupt(
            "Voice pack state safetensors header is truncated",
        ));
    }
    let header_text = std::str::from_utf8(&data[8..8 + header_len]).map_err(|_| {
        VoxPackError::corrupt("Voice pack state safetensors header is not valid JSON")
    })?;
    let header_value: serde_json::Value = serde_json::from_str(header_text).map_err(|_| {
        VoxPackError::corrupt("Voice pack state safetensors header is not valid JSON")
    })?;
    let header = header_value.as_object().ok_or_else(|| {
        VoxPackError::corrupt("Voice pack state safetensors header must be an object")
    })?;

    let expected_keys = expected_pocket_keys();
    let actual_keys: std::collections::HashSet<&str> = header.keys().map(|k| k.as_str()).collect();
    let expected_set: std::collections::HashSet<&str> =
        expected_keys.iter().map(|k| k.as_str()).collect();
    if actual_keys != expected_set {
        let mut missing: Vec<&str> = expected_set.difference(&actual_keys).copied().collect();
        missing.sort();
        let mut unexpected: Vec<&str> = actual_keys.difference(&expected_set).copied().collect();
        unexpected.sort();
        let detail = if let Some(first) = missing.first() {
            format!("missing {first}")
        } else if let Some(first) = unexpected.first() {
            format!("unexpected {first}")
        } else {
            "unexpected entry".to_string()
        };
        return Err(VoxPackError::corrupt(format!(
            "Voice pack state tensor schema mismatch ({detail})"
        )));
    }

    let payload_start = 8 + header_len;
    let payload_len = data.len() - payload_start;
    let mut intervals: Vec<(i64, i64, String)> = Vec::with_capacity(POCKET_TENSOR_COUNT);
    let mut offsets_seen: Vec<i64> = Vec::with_capacity(POCKET_LAYERS);
    let mut pads_seen: Vec<i64> = Vec::with_capacity(POCKET_LAYERS);
    let mut cache_frames_seen: Vec<i64> = Vec::with_capacity(POCKET_LAYERS);

    for layer in 0..POCKET_LAYERS {
        for suffix in POCKET_SUFFIXES {
            let key = format!("transformer.layers.{layer}.self_attn/{suffix}");
            let entry = header.get(&key).expect("key checked above");
            let entry_obj = entry.as_object().filter(|obj| {
                obj.len() == 3
                    && obj.contains_key("dtype")
                    && obj.contains_key("shape")
                    && obj.contains_key("data_offsets")
            });
            let Some(entry_obj) = entry_obj else {
                return Err(VoxPackError::corrupt(format!(
                    "Voice pack state tensor '{key}' has invalid metadata"
                )));
            };
            let dtype = entry_obj.get("dtype").and_then(|v| v.as_str());
            let shape = entry_obj
                .get("shape")
                .and_then(|v| v.as_array())
                .filter(|items| items.iter().all(|v| json_nonneg_int(v).is_some()));
            let offsets = entry_obj
                .get("data_offsets")
                .and_then(|v| v.as_array())
                .filter(|items| {
                    items.len() == 2 && items.iter().all(|v| json_nonneg_int(v).is_some())
                });
            let (Some(dtype), Some(shape), Some(offsets)) = (dtype, shape, offsets) else {
                return Err(VoxPackError::corrupt(format!(
                    "Voice pack state tensor '{key}' has invalid dtype/shape"
                )));
            };
            let shape: Vec<i64> = shape
                .iter()
                .map(|v| json_nonneg_int(v).expect("checked"))
                .collect();
            let start = json_nonneg_int(&offsets[0]).expect("checked");
            let end = json_nonneg_int(&offsets[1]).expect("checked");
            if start < 0 || end < start || end > payload_len as i64 {
                return Err(VoxPackError::corrupt(format!(
                    "Voice pack state tensor '{key}' has invalid byte offsets"
                )));
            }
            if suffix == "offset" || suffix == "pad" {
                if dtype != "I64" || shape != vec![1] {
                    return Err(VoxPackError::corrupt(format!(
                        "Voice pack state tensor '{key}' must be I64[1]"
                    )));
                }
                if end - start != 8 {
                    return Err(VoxPackError::corrupt(format!(
                        "Voice pack state tensor '{key}' has an invalid byte length"
                    )));
                }
                let value_start = payload_start + start as usize;
                let value = i64::from_le_bytes(
                    data[value_start..value_start + 8]
                        .try_into()
                        .expect("8 bytes checked"),
                );
                if suffix == "offset" {
                    if value < 1 || value > MAX_POCKET_STATE_FRAMES as i64 {
                        return Err(VoxPackError::corrupt(format!(
                            "Voice pack state tensor '{key}' has an out-of-range offset"
                        )));
                    }
                    offsets_seen.push(value);
                } else {
                    if value != 0 {
                        return Err(VoxPackError::corrupt(format!(
                            "Voice pack state tensor '{key}' must be zero"
                        )));
                    }
                    pads_seen.push(value);
                }
            } else {
                if dtype != "F32" || shape.len() != 5 {
                    return Err(VoxPackError::corrupt(format!(
                        "Voice pack state tensor '{key}' has unsupported dtype/shape"
                    )));
                }
                if shape[0] != 2
                    || shape[1] != 1
                    || shape[2] < 1
                    || shape[3] != 16
                    || shape[4] != 64
                {
                    return Err(VoxPackError::corrupt(format!(
                        "Voice pack state tensor '{key}' has unsupported shape {shape:?}"
                    )));
                }
                let frames = shape[2];
                if frames > MAX_POCKET_STATE_FRAMES as i64 {
                    return Err(VoxPackError::corrupt(format!(
                        "Voice pack state tensor '{key}' exceeds the sequence-frame cap"
                    )));
                }
                let expected_bytes = frames * 16 * 64 * 4 * 2;
                if end - start != expected_bytes {
                    return Err(VoxPackError::corrupt(format!(
                        "Voice pack state tensor '{key}' has an invalid byte length"
                    )));
                }
                cache_frames_seen.push(frames);
            }
            intervals.push((start, end, key));
        }
    }

    intervals.sort_by(|a, b| (a.0, a.1, &a.2).cmp(&(b.0, b.1, &b.2)));
    let mut cursor: i64 = 0;
    for (start, end, key) in &intervals {
        if *start != cursor {
            return Err(VoxPackError::corrupt(format!(
                "Voice pack state tensor offsets are not contiguous at '{key}'"
            )));
        }
        cursor = *end;
    }
    if cursor != payload_len as i64 {
        return Err(VoxPackError::corrupt(
            "Voice pack state has trailing or missing tensor bytes",
        ));
    }

    let offset_value = offsets_seen[0];
    if offsets_seen.iter().any(|v| *v != offset_value) {
        return Err(VoxPackError::corrupt(
            "Voice pack state layer offsets are inconsistent",
        ));
    }
    if pads_seen.iter().any(|v| *v != pads_seen[0]) {
        return Err(VoxPackError::corrupt(
            "Voice pack state layer pad values are inconsistent",
        ));
    }
    let frames_value = cache_frames_seen[0];
    if cache_frames_seen.iter().any(|v| *v != frames_value) {
        return Err(VoxPackError::corrupt(
            "Voice pack state cache lengths are inconsistent",
        ));
    }
    if frames_value != offset_value {
        return Err(VoxPackError::corrupt(
            "Voice pack state cache length does not match layer offset",
        ));
    }

    Ok(PocketStateInfo {
        sequence_length: frames_value as usize,
        tensor_count: header.len(),
    })
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn read_u16(data: &[u8], offset: usize) -> Option<u16> {
    let bytes = data.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn read_u32(data: &[u8], offset: usize) -> Option<u32> {
    let bytes = data.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// Build a STORED (uncompressed) ZIP archive containing the given entries.
pub fn write_stored_zip(entries: &[(&str, &[u8])]) -> Result<Vec<u8>, VoxPackError> {
    if entries.is_empty() || entries.len() > MAX_PACK_ENTRIES {
        return Err(VoxPackError::corrupt(
            "Voice pack container has too many entries",
        ));
    }
    let mut out = Vec::new();
    let mut central = Vec::new();
    let dos_time: u16 = 0;
    let dos_date: u16 = 0x21; // 1980-01-01, deterministic
    for (name, data) in entries {
        if name.is_empty() || name.len() > u16::MAX as usize {
            return Err(VoxPackError::corrupt("Invalid voice pack entry name"));
        }
        let name_bytes = name.as_bytes();
        let offset = u32::try_from(out.len())
            .map_err(|_| VoxPackError::TooLarge("Voice pack exceeds the 32 MB limit".into()))?;
        let size = u32::try_from(data.len())
            .map_err(|_| VoxPackError::TooLarge("Voice pack entry is too large".into()))?;
        let crc = crc32(data);

        // Local file header
        out.extend_from_slice(&ZIP_LOCAL_HEADER_SIG.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&ZIP_STORED.to_le_bytes());
        out.extend_from_slice(&dos_time.to_le_bytes());
        out.extend_from_slice(&dos_date.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes()); // compressed
        out.extend_from_slice(&size.to_le_bytes()); // uncompressed
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        // Central directory header
        central.extend_from_slice(&ZIP_CENTRAL_HEADER_SIG.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes()); // version made by
        central.extend_from_slice(&20u16.to_le_bytes()); // version needed
        central.extend_from_slice(&0u16.to_le_bytes()); // flags
        central.extend_from_slice(&ZIP_STORED.to_le_bytes());
        central.extend_from_slice(&dos_time.to_le_bytes());
        central.extend_from_slice(&dos_date.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // extra
        central.extend_from_slice(&0u16.to_le_bytes()); // comment
        central.extend_from_slice(&0u16.to_le_bytes()); // disk start
        central.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        central.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }
    let central_offset = u32::try_from(out.len())
        .map_err(|_| VoxPackError::TooLarge("Voice pack exceeds the 32 MB limit".into()))?;
    let central_size = u32::try_from(central.len())
        .map_err(|_| VoxPackError::TooLarge("Voice pack exceeds the 32 MB limit".into()))?;
    out.extend_from_slice(&central);
    let count = u16::try_from(entries.len())
        .map_err(|_| VoxPackError::corrupt("Voice pack container has too many entries"))?;
    out.extend_from_slice(&ZIP_EOCD_SIG.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // disk number
    out.extend_from_slice(&0u16.to_le_bytes()); // cd start disk
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&central_size.to_le_bytes());
    out.extend_from_slice(&central_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // comment len
    if out.len() > MAX_VOXPACK_BYTES {
        return Err(VoxPackError::TooLarge(
            "Voice pack exceeds the 32 MB upload limit".to_string(),
        ));
    }
    Ok(out)
}

struct ZipEntryMeta {
    name: String,
    flags: u16,
    method: u16,
    crc: u32,
    compressed_size: u32,
    uncompressed_size: u32,
    local_offset: u32,
}

fn find_zip_eocd(raw: &[u8]) -> Option<usize> {
    if raw.len() < 22 {
        return None;
    }
    let min = raw.len().saturating_sub(22 + u16::MAX as usize);
    let mut idx = raw.len() - 22;
    loop {
        if read_u32(raw, idx) == Some(ZIP_EOCD_SIG) {
            let comment_len = read_u16(raw, idx + 20).unwrap_or(0) as usize;
            if idx + 22 + comment_len == raw.len() {
                return Some(idx);
            }
        }
        if idx == min {
            return None;
        }
        idx -= 1;
    }
}

fn parse_zip_entries(raw: &[u8]) -> Result<Vec<ZipEntryMeta>, VoxPackError> {
    let bad_zip = || VoxPackError::corrupt("Voice pack is not a valid ZIP container");
    let eocd = find_zip_eocd(raw).ok_or_else(bad_zip)?;
    let disk_number = read_u16(raw, eocd + 4).ok_or_else(bad_zip)?;
    let cd_disk = read_u16(raw, eocd + 6).ok_or_else(bad_zip)?;
    let entries_on_disk = read_u16(raw, eocd + 8).ok_or_else(bad_zip)?;
    let total_entries = read_u16(raw, eocd + 10).ok_or_else(bad_zip)?;
    let cd_size = read_u32(raw, eocd + 12).ok_or_else(bad_zip)? as usize;
    let cd_offset = read_u32(raw, eocd + 16).ok_or_else(bad_zip)? as usize;
    if disk_number != 0 || cd_disk != 0 || entries_on_disk != total_entries {
        return Err(bad_zip());
    }
    if total_entries as usize > MAX_PACK_ENTRIES {
        return Err(VoxPackError::corrupt(
            "Voice pack container has too many entries",
        ));
    }
    let cd_end = cd_offset.checked_add(cd_size).ok_or_else(bad_zip)?;
    if cd_end > eocd || cd_offset > raw.len() {
        return Err(bad_zip());
    }
    let mut entries = Vec::with_capacity(total_entries as usize);
    let mut cursor = cd_offset;
    for _ in 0..total_entries {
        if read_u32(raw, cursor) != Some(ZIP_CENTRAL_HEADER_SIG) {
            return Err(bad_zip());
        }
        let flags = read_u16(raw, cursor + 8).ok_or_else(bad_zip)?;
        let method = read_u16(raw, cursor + 10).ok_or_else(bad_zip)?;
        let crc = read_u32(raw, cursor + 16).ok_or_else(bad_zip)?;
        let compressed_size = read_u32(raw, cursor + 20).ok_or_else(bad_zip)?;
        let uncompressed_size = read_u32(raw, cursor + 24).ok_or_else(bad_zip)?;
        let name_len = read_u16(raw, cursor + 28).ok_or_else(bad_zip)? as usize;
        let extra_len = read_u16(raw, cursor + 30).ok_or_else(bad_zip)? as usize;
        let comment_len = read_u16(raw, cursor + 32).ok_or_else(bad_zip)? as usize;
        let local_offset = read_u32(raw, cursor + 42).ok_or_else(bad_zip)?;
        let name_start = cursor + 46;
        let name_end = name_start.checked_add(name_len).ok_or_else(bad_zip)?;
        let name_bytes = raw.get(name_start..name_end).ok_or_else(bad_zip)?;
        let name = std::str::from_utf8(name_bytes)
            .map_err(|_| bad_zip())?
            .to_string();
        entries.push(ZipEntryMeta {
            name,
            flags,
            method,
            crc,
            compressed_size,
            uncompressed_size,
            local_offset,
        });
        cursor = name_end
            .checked_add(extra_len)
            .and_then(|v| v.checked_add(comment_len))
            .ok_or_else(bad_zip)?;
        if cursor > cd_end {
            return Err(bad_zip());
        }
    }
    if cursor != cd_end {
        return Err(bad_zip());
    }
    Ok(entries)
}

fn read_zip_entry(
    raw: &[u8],
    entry: &ZipEntryMeta,
    limit: usize,
    label: &str,
) -> Result<Vec<u8>, VoxPackError> {
    if entry.flags & 0x1 != 0 {
        return Err(VoxPackError::corrupt(format!(
            "Voice pack {label} is encrypted"
        )));
    }
    if entry.method != ZIP_STORED {
        return Err(VoxPackError::corrupt(format!(
            "Voice pack {label} uses an unsupported compression method"
        )));
    }
    if entry.name.ends_with('/') {
        return Err(VoxPackError::corrupt(format!(
            "Voice pack {label} must not be a directory"
        )));
    }
    if entry.uncompressed_size as usize > limit {
        return Err(VoxPackError::TooLarge(format!(
            "Voice pack {label} exceeds the {limit} byte decoded limit"
        )));
    }
    if entry.compressed_size != entry.uncompressed_size {
        return Err(VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: invalid stored entry size"
        )));
    }
    let local = entry.local_offset as usize;
    if read_u32(raw, local) != Some(ZIP_LOCAL_HEADER_SIG) {
        return Err(VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: invalid local file header"
        )));
    }
    let local_flags = read_u16(raw, local + 6).ok_or_else(|| {
        VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: truncated local header"
        ))
    })?;
    let local_method = read_u16(raw, local + 8).ok_or_else(|| {
        VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: truncated local header"
        ))
    })?;
    if local_flags != entry.flags || local_method != entry.method {
        return Err(VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: header mismatch"
        )));
    }
    let name_len = read_u16(raw, local + 26).ok_or_else(|| {
        VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: truncated local header"
        ))
    })? as usize;
    let extra_len = read_u16(raw, local + 28).ok_or_else(|| {
        VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: truncated local header"
        ))
    })? as usize;
    let name_start = local + 30;
    let name_end = name_start.checked_add(name_len).ok_or_else(|| {
        VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: invalid local header"
        ))
    })?;
    let local_name = raw.get(name_start..name_end).ok_or_else(|| {
        VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: truncated local header"
        ))
    })?;
    if local_name != entry.name.as_bytes() {
        return Err(VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: local header name mismatch"
        )));
    }
    let data_start = name_end.checked_add(extra_len).ok_or_else(|| {
        VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: invalid local header"
        ))
    })?;
    let data_end = data_start
        .checked_add(entry.compressed_size as usize)
        .ok_or_else(|| {
            VoxPackError::corrupt(format!(
                "Could not extract voice pack {label}: invalid entry size"
            ))
        })?;
    let data = raw.get(data_start..data_end).ok_or_else(|| {
        VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: truncated entry"
        ))
    })?;
    if crc32(data) != entry.crc {
        return Err(VoxPackError::corrupt(format!(
            "Could not extract voice pack {label}: Bad CRC-32"
        )));
    }
    Ok(data.to_vec())
}

/// Validate a `.voxpack` archive against the portable voice-pack contract.
pub fn validate_voice_pack(
    raw: &[u8],
    expected_reference_sha256: Option<&str>,
) -> Result<ValidatedVoicePack, VoxPackError> {
    if raw.is_empty() {
        return Err(VoxPackError::corrupt("Voice pack file is empty"));
    }
    if raw.len() > MAX_VOXPACK_BYTES {
        return Err(VoxPackError::TooLarge(
            "Voice pack exceeds the 32 MB upload limit".to_string(),
        ));
    }
    let entries = parse_zip_entries(raw)?;
    let mut names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    names.sort_unstable();
    let unique_count = {
        let mut deduped = names.clone();
        deduped.dedup();
        deduped.len()
    };
    if unique_count != names.len() {
        return Err(VoxPackError::corrupt(
            "Voice pack container has duplicate entries",
        ));
    }
    let mut expected_names = vec![PACK_MANIFEST_NAME, PACK_STATE_NAME];
    expected_names.sort_unstable();
    if names != expected_names {
        return Err(VoxPackError::corrupt(
            "Voice pack must contain exactly manifest.json and state.safetensors",
        ));
    }
    let manifest_entry = entries
        .iter()
        .find(|e| e.name == PACK_MANIFEST_NAME)
        .expect("names validated");
    let state_entry = entries
        .iter()
        .find(|e| e.name == PACK_STATE_NAME)
        .expect("names validated");

    let manifest_raw = read_zip_entry(raw, manifest_entry, MAX_PACK_MANIFEST_BYTES, "manifest")?;
    let manifest = parse_manifest_bytes(&manifest_raw)?;
    manifest.validate_binding()?;
    if let Some(expected) = expected_reference_sha256 {
        if manifest.reference_sha256 != expected {
            return Err(VoxPackError::ReferenceMismatch(
                "Voice pack reference audio SHA-256 does not match this profile".to_string(),
            ));
        }
    }
    let state_raw = read_zip_entry(raw, state_entry, MAX_PACK_STATE_BYTES, "state")?;
    if state_raw.len() as i64 != manifest.state.size_bytes {
        return Err(VoxPackError::corrupt(
            "Voice pack state size does not match manifest",
        ));
    }
    if sha256_hex(&state_raw) != manifest.state.sha256 {
        return Err(VoxPackError::corrupt(
            "Voice pack state SHA-256 does not match manifest",
        ));
    }
    let state_info = validate_pocket_state_bytes(&state_raw)?;
    if state_info.tensor_count as i64 != manifest.state.tensor_count {
        return Err(VoxPackError::corrupt(
            "Voice pack state tensor count does not match manifest",
        ));
    }
    Ok(ValidatedVoicePack {
        manifest,
        state_bytes: state_raw,
        state_info,
    })
}

/// Build the manifest for a newly baked Pocket multilingual state.
pub fn build_pocket_manifest(
    state_bytes: &[u8],
    reference_sha256: &str,
    created_by: Option<&str>,
    created_at: Option<&str>,
) -> Result<(VoicePackManifest, PocketStateInfo), VoxPackError> {
    if !is_sha256_hex(reference_sha256) {
        return Err(VoxPackError::corrupt(
            "Normalized reference audio SHA-256 is invalid",
        ));
    }
    let state_info = validate_pocket_state_bytes(state_bytes)?;
    let manifest = VoicePackManifest {
        format: VOICE_PACK_FORMAT.to_string(),
        format_version: VOICE_PACK_FORMAT_VERSION,
        engine_id: POCKET_MULTILINGUAL_ENGINE_ID.to_string(),
        state_schema_version: POCKET_STATE_SCHEMA_VERSION,
        runtime_version: POCKET_RUNTIME_VERSION.to_string(),
        adapter_version: POCKET_ADAPTER_VERSION.to_string(),
        model: expected_pocket_model_binding(),
        reference_sha256: reference_sha256.to_string(),
        state: VoicePackStateBinding {
            file: PACK_STATE_NAME.to_string(),
            sha256: sha256_hex(state_bytes),
            size_bytes: state_bytes.len() as i64,
            tensor_count: state_info.tensor_count as i64,
        },
        attribution: VoicePackAttribution {
            model: PACK_ATTRIBUTION_MODEL.to_string(),
            voice_state: PACK_ATTRIBUTION_VOICE_STATE.to_string(),
            license: PACK_ATTRIBUTION_LICENSE.to_string(),
        },
        created_by: created_by.map(ToString::to_string),
        created_at: created_at.map(ToString::to_string),
    };
    manifest.validate_fields()?;
    Ok((manifest, state_info))
}

/// Build a complete validated `.voxpack` ZIP from raw state bytes.
pub fn build_voice_pack(
    state_bytes: &[u8],
    reference_sha256: &str,
    created_by: Option<&str>,
    created_at: Option<&str>,
) -> Result<(VoicePackManifest, Vec<u8>), VoxPackError> {
    let (manifest, _) =
        build_pocket_manifest(state_bytes, reference_sha256, created_by, created_at)?;
    let manifest_bytes = manifest.to_json_bytes()?;
    let zip = write_stored_zip(&[
        (PACK_MANIFEST_NAME, manifest_bytes.as_slice()),
        (PACK_STATE_NAME, state_bytes),
    ])?;
    // Self-verify the generated archive against the exact receiver contract.
    validate_voice_pack(&zip, Some(reference_sha256))?;
    Ok((manifest, zip))
}

/// Atomically write a `.voxpack` to `path` via a sibling temporary file.
pub fn write_voice_pack_atomic(
    path: &std::path::Path,
    state_bytes: &[u8],
    reference_sha256: &str,
    created_by: Option<&str>,
    created_at: Option<&str>,
) -> Result<(VoicePackManifest, Vec<u8>), VoxPackError> {
    let (manifest, zip) = build_voice_pack(state_bytes, reference_sha256, created_by, created_at)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            VoxPackError::Corrupt(format!("Could not create voice pack directory: {e}"))
        })?;
    }
    let filename = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("voice.voxpack");
    let temp_name = format!(".{filename}.{}.tmp", uuid::Uuid::new_v4().simple());
    let temp_path = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(temp_name),
        _ => std::path::PathBuf::from(temp_name),
    };
    let write_result = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp_path)?;
        file.write_all(&zip)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temp_path, path)
    })();
    if let Err(err) = write_result {
        let _ = std::fs::remove_file(&temp_path);
        return Err(VoxPackError::Corrupt(format!(
            "Could not write voice pack atomically: {err}"
        )));
    }
    Ok((manifest, zip))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn synthetic_state(frames: usize) -> Vec<u8> {
        assert!(frames >= 1);
        let cache_len = frames * 16 * 64 * 4 * 2;
        let mut header = serde_json::Map::new();
        let mut payload = Vec::new();
        for layer in 0..POCKET_LAYERS {
            let offset_key = format!("transformer.layers.{layer}.self_attn/offset");
            let start = payload.len();
            payload.extend_from_slice(&(frames as i64).to_le_bytes());
            header.insert(
                offset_key,
                json!({"dtype": "I64", "shape": [1], "data_offsets": [start, payload.len()]}),
            );
            let pad_key = format!("transformer.layers.{layer}.self_attn/pad");
            let start = payload.len();
            payload.extend_from_slice(&0i64.to_le_bytes());
            header.insert(
                pad_key,
                json!({"dtype": "I64", "shape": [1], "data_offsets": [start, payload.len()]}),
            );
            let cache_key = format!("transformer.layers.{layer}.self_attn/cache");
            let start = payload.len();
            payload.extend(std::iter::repeat_n(0u8, cache_len));
            header.insert(
                cache_key,
                json!({"dtype": "F32", "shape": [2, 1, frames, 16, 64], "data_offsets": [start, payload.len()]}),
            );
        }
        let header_bytes = serde_json::to_vec(&serde_json::Value::Object(header)).unwrap();
        let mut out = Vec::with_capacity(8 + header_bytes.len() + payload.len());
        out.extend_from_slice(&(header_bytes.len() as u64).to_le_bytes());
        out.extend_from_slice(&header_bytes);
        out.extend_from_slice(&payload);
        out
    }

    fn ref_sha(tag: &str) -> String {
        sha256_hex(tag.as_bytes())
    }

    fn replace_manifest_in_pack(
        state: &[u8],
        mutate: impl FnOnce(&mut serde_json::Value),
    ) -> Vec<u8> {
        let (manifest, _) =
            build_pocket_manifest(state, &ref_sha("ref"), Some("test"), None).unwrap();
        let mut value = serde_json::to_value(&manifest).unwrap();
        mutate(&mut value);
        let manifest_bytes = serde_json::to_vec(&value).unwrap();
        write_stored_zip(&[
            (PACK_MANIFEST_NAME, manifest_bytes.as_slice()),
            (PACK_STATE_NAME, state),
        ])
        .unwrap()
    }

    #[test]
    fn pocket_state_schema_is_exact_and_validated() {
        let state = synthetic_state(3);
        let info = validate_pocket_state_bytes(&state).unwrap();
        assert_eq!(info.sequence_length, 3);
        assert_eq!(info.tensor_count, 18);

        // Missing tensor -> schema mismatch.
        let header_len = u64::from_le_bytes(state[0..8].try_into().unwrap()) as usize;
        let mut header: serde_json::Value =
            serde_json::from_slice(&state[8..8 + header_len]).unwrap();
        header
            .as_object_mut()
            .unwrap()
            .remove("transformer.layers.0.self_attn/pad");
        let bad_header = serde_json::to_vec(&header).unwrap();
        let mut bad = Vec::new();
        bad.extend_from_slice(&(bad_header.len() as u64).to_le_bytes());
        bad.extend_from_slice(&bad_header);
        bad.extend_from_slice(&state[8 + header_len..]);
        let err = validate_pocket_state_bytes(&bad).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::Corrupt);
        assert!(err.to_string().contains("missing"));
    }

    #[test]
    fn pocket_state_rejects_nonzero_pad_and_offset_frame_mismatch() {
        let state = synthetic_state(2);
        let header_len = u64::from_le_bytes(state[0..8].try_into().unwrap()) as usize;
        let header: serde_json::Value = serde_json::from_slice(&state[8..8 + header_len]).unwrap();
        let payload_start = 8 + header_len;
        // pad of layer 0 starts right after 8-byte offset
        let pad_off = header["transformer.layers.0.self_attn/pad"]["data_offsets"][0]
            .as_u64()
            .unwrap() as usize;
        let mut bad = state.clone();
        bad[payload_start + pad_off..payload_start + pad_off + 8]
            .copy_from_slice(&1i64.to_le_bytes());
        let err = validate_pocket_state_bytes(&bad).unwrap_err();
        assert!(err.to_string().contains("must be zero"));

        let mut bad = state.clone();
        for layer in 0..POCKET_LAYERS {
            let offset_off = header[&format!("transformer.layers.{layer}.self_attn/offset")]
                ["data_offsets"][0]
                .as_u64()
                .unwrap() as usize;
            bad[payload_start + offset_off..payload_start + offset_off + 8]
                .copy_from_slice(&3i64.to_le_bytes());
        }
        let err = validate_pocket_state_bytes(&bad).unwrap_err();
        assert!(err
            .to_string()
            .contains("cache length does not match layer offset"));
    }

    #[test]
    fn build_and_validate_pack_matches_manifest_contract() {
        let state = synthetic_state(4);
        let reference_sha = ref_sha("reference wav bytes");
        let (manifest, pack) = build_voice_pack(
            &state,
            &reference_sha,
            Some("voxforge-test"),
            Some("2027-01-02T00:00:00Z"),
        )
        .unwrap();
        assert_eq!(manifest.format, VOICE_PACK_FORMAT);
        assert_eq!(manifest.format_version, 1);
        assert_eq!(manifest.engine_id, "pocket-tts-multilingual");
        assert_eq!(manifest.state_schema_version, 1);
        assert_eq!(manifest.runtime_version, "4.0.1");
        assert_eq!(manifest.adapter_version, "pocket-tts-multilingual-state-v1");
        assert_eq!(manifest.reference_sha256, reference_sha);
        assert_eq!(manifest.state.file, "state.safetensors");
        assert_eq!(manifest.state.tensor_count, 18);
        assert_eq!(manifest.state.size_bytes, state.len() as i64);
        assert_eq!(manifest.model, expected_pocket_model_binding());

        let validated = validate_voice_pack(&pack, Some(&reference_sha)).unwrap();
        assert_eq!(validated.manifest, manifest);
        assert_eq!(validated.state_info.sequence_length, 4);
        assert_eq!(validated.state_bytes, state);
    }

    #[test]
    fn tampered_state_hash_is_rejected() {
        let state = synthetic_state(2);
        let reference_sha = ref_sha("ref");
        let (_, mut tampered) = build_voice_pack(&state, &reference_sha, None, None).unwrap();
        // Flip one state byte inside the stored archive and fix CRC so the
        // manifest hash check is what catches it.
        let needle = state.as_slice();
        let pos = tampered
            .windows(needle.len())
            .position(|w| w == needle)
            .expect("state bytes present");
        tampered[pos + needle.len() - 1] ^= 0x01;
        // Recompute CRC for the entry (local and central headers).
        let entries = parse_zip_entries(&tampered).unwrap();
        let state_entry = entries.iter().find(|e| e.name == PACK_STATE_NAME).unwrap();
        let local_offset = state_entry.local_offset as usize;
        let name_len = read_u16(&tampered, local_offset + 26).unwrap() as usize;
        let extra_len = read_u16(&tampered, local_offset + 28).unwrap() as usize;
        let start = local_offset + 30 + name_len + extra_len;
        let crc = crc32(&tampered[start..start + state.len()]);
        tampered[local_offset + 14..local_offset + 18].copy_from_slice(&crc.to_le_bytes());
        // locate central header
        let eocd = find_zip_eocd(&tampered).unwrap();
        let cd_offset = read_u32(&tampered, eocd + 16).unwrap() as usize;
        let mut cursor = cd_offset;
        loop {
            let name_len = read_u16(&tampered, cursor + 28).unwrap() as usize;
            let extra_len = read_u16(&tampered, cursor + 30).unwrap() as usize;
            let comment_len = read_u16(&tampered, cursor + 32).unwrap() as usize;
            let name = std::str::from_utf8(&tampered[cursor + 46..cursor + 46 + name_len]).unwrap();
            if name == PACK_STATE_NAME {
                tampered[cursor + 16..cursor + 20].copy_from_slice(&crc.to_le_bytes());
                break;
            }
            cursor += 46 + name_len + extra_len + comment_len;
        }
        let err = validate_voice_pack(&tampered, Some(&reference_sha)).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::Corrupt);
        assert!(err.to_string().contains("SHA-256 does not match manifest"));
    }

    #[test]
    fn bad_crc_is_rejected() {
        let state = synthetic_state(1);
        let (_, mut pack) = build_voice_pack(&state, &ref_sha("ref"), None, None).unwrap();
        let pos = pack
            .windows(state.len())
            .position(|w| w == state.as_slice())
            .unwrap();
        pack[pos] ^= 0xff;
        let err = validate_voice_pack(&pack, None).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::Corrupt);
        assert!(err.to_string().contains("CRC-32"));
    }

    #[test]
    fn stale_reference_is_reference_mismatch() {
        let state = synthetic_state(1);
        let (_, pack) = build_voice_pack(&state, &ref_sha("original"), None, None).unwrap();
        let err = validate_voice_pack(&pack, Some(&ref_sha("changed"))).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::ReferenceMismatch);
    }

    #[test]
    fn runtime_and_model_mismatches_are_incompatible() {
        let state = synthetic_state(1);
        let pack = replace_manifest_in_pack(&state, |value| {
            value["runtime_version"] = json!("4.0.0");
        });
        let err = validate_voice_pack(&pack, None).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::Incompatible);
        assert!(err.to_string().contains("4.0.0"));

        let pack = replace_manifest_in_pack(&state, |value| {
            value["model"]["weights_sha256"] = json!("0".repeat(64));
        });
        let err = validate_voice_pack(&pack, None).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::Incompatible);

        let pack = replace_manifest_in_pack(&state, |value| {
            value["state"]["file"] = json!("other.safetensors");
        });
        let err = validate_voice_pack(&pack, None).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::Corrupt);
    }

    #[test]
    fn unknown_manifest_fields_and_bad_zip_are_rejected() {
        let state = synthetic_state(1);
        let pack = replace_manifest_in_pack(&state, |value| {
            value["extra"] = json!(true);
        });
        let err = validate_voice_pack(&pack, None).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::Corrupt);

        let err = validate_voice_pack(b"not a zip", None).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::Corrupt);

        // Missing state entry.
        let bad = write_stored_zip(&[(PACK_MANIFEST_NAME, b"{}")]).unwrap();
        let err = validate_voice_pack(&bad, None).unwrap_err();
        assert!(err
            .to_string()
            .contains("exactly manifest.json and state.safetensors"));
    }

    #[test]
    fn atomic_write_roundtrips() {
        let dir = std::env::temp_dir().join(format!(
            "voxforge_voxpack_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("voice.voxpack");
        let state = synthetic_state(2);
        let reference_sha = ref_sha("atomic");
        let (_, built) =
            write_voice_pack_atomic(&path, &state, &reference_sha, None, None).unwrap();
        let on_disk = std::fs::read(&path).unwrap();
        assert_eq!(on_disk, built);
        validate_voice_pack(&on_disk, Some(&reference_sha)).unwrap();
        let leftover_tmp = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().ends_with(".tmp"));
        assert!(!leftover_tmp);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
