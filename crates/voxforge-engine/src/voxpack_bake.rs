//! Pocket TTS Multilingual `.voxpack` baking glue.
//!
//! Rust owns the pinned model/runtime check, state schema validation, manifest
//! binding, and ZIP/atomic file writing. The Python sidecar performs the
//! contract-exact reference normalization and Pocket state export.

use std::path::{Path, PathBuf};

use voxforge_core::voxpack::{
    build_pocket_manifest, build_voice_pack, validate_pocket_state_bytes, PocketStateInfo,
    ValidatedVoicePack, VoicePackManifest, VoxPackError, MAX_PACK_STATE_BYTES,
    POCKET_MULTILINGUAL_CONFIG_SHA256, POCKET_MULTILINGUAL_MODEL_ID, POCKET_MULTILINGUAL_REVISION,
    POCKET_MULTILINGUAL_TOKENIZER_SHA256, POCKET_MULTILINGUAL_WEIGHTS_SHA256,
    POCKET_RUNTIME_VERSION,
};

use crate::studio_engine::{bake_pocket_state_via_sidecar_with_autodetect, SidecarBakeOutcome};

/// Local paths to the pinned `pocket-tts-multilingual` assets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PocketBakeAssets {
    pub config_path: PathBuf,
    pub weights_path: PathBuf,
    pub tokenizer_path: PathBuf,
}

impl PocketBakeAssets {
    pub fn new(
        config_path: impl Into<PathBuf>,
        weights_path: impl Into<PathBuf>,
        tokenizer_path: impl Into<PathBuf>,
    ) -> Self {
        Self {
            config_path: config_path.into(),
            weights_path: weights_path.into(),
            tokenizer_path: tokenizer_path.into(),
        }
    }

    pub fn validate_local(&self) -> Result<(), PocketBakeError> {
        for (label, path) in [
            ("config.yaml", &self.config_path),
            ("model.safetensors", &self.weights_path),
            ("tokenizer.model", &self.tokenizer_path),
        ] {
            if !path.is_file() {
                return Err(PocketBakeError::InvalidAssets(format!(
                    "Pinned Pocket TTS Multilingual {label} is missing at {}",
                    path.display()
                )));
            }
        }
        Ok(())
    }
}

/// Why a `.voxpack` bake could not be completed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PocketBakeError {
    #[error("No VoxForge neural sidecar is running to bake Pocket TTS voice states. Start the neural sidecar (e.g., OmniVoice in Voice Lab or POST /v1/system/sidecar/start) and retry.")]
    SidecarOffline,
    #[error("{message}")]
    SidecarFailed {
        message: String,
        timed_out: bool,
        status: Option<u16>,
    },
    #[error("{0}")]
    InvalidAssets(String),
    #[error("{0}")]
    InvalidPack(#[from] VoxPackError),
}

/// Verified output of a sidecar Pocket bake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BakedPocketState {
    pub state_bytes: Vec<u8>,
    pub reference_sha256: String,
    pub normalized_reference_wav: Vec<u8>,
    pub state_info: PocketStateInfo,
    pub sample_rate: u32,
    pub runtime_version: String,
    pub model_id: String,
    pub model_revision: String,
}

/// Request a `.voxpack` bake from the neural sidecar and validate the returned
/// state against the exact Pocket TTS Multilingual contract.
pub async fn bake_pocket_voice_state(
    reference_audio: &str,
    assets: &PocketBakeAssets,
    created_by: Option<&str>,
    created_at: Option<&str>,
    auto_detect: bool,
) -> Result<BakedPocketState, PocketBakeError> {
    assets.validate_local()?;
    let config_path = assets.config_path.to_string_lossy().to_string();
    let weights_path = assets.weights_path.to_string_lossy().to_string();
    let tokenizer_path = assets.tokenizer_path.to_string_lossy().to_string();
    let outcome = bake_pocket_state_via_sidecar_with_autodetect(
        reference_audio,
        &config_path,
        &weights_path,
        &tokenizer_path,
        auto_detect,
    )
    .await;
    let response = match outcome {
        SidecarBakeOutcome::Success(response) => response,
        SidecarBakeOutcome::Offline => return Err(PocketBakeError::SidecarOffline),
        SidecarBakeOutcome::Failed(failure) => {
            return Err(PocketBakeError::SidecarFailed {
                message: failure.message,
                timed_out: failure.timed_out,
                status: failure.status,
            })
        }
    };
    if response.runtime_version != POCKET_RUNTIME_VERSION {
        return Err(PocketBakeError::InvalidAssets(format!(
            "Pocket TTS runtime '{}' does not match required '{}'",
            response.runtime_version, POCKET_RUNTIME_VERSION
        )));
    }
    if response.model_id != POCKET_MULTILINGUAL_MODEL_ID
        || response.model_revision != POCKET_MULTILINGUAL_REVISION
    {
        return Err(PocketBakeError::InvalidAssets(format!(
            "Pocket TTS model '{}@{}' does not match the pinned catalog entry",
            response.model_id, response.model_revision
        )));
    }
    let state_info = validate_pocket_state_bytes(&response.state_bytes)?;
    if response.state_bytes.len() > MAX_PACK_STATE_BYTES {
        return Err(PocketBakeError::InvalidPack(VoxPackError::TooLarge(
            "Voice pack state exceeds the 32 MB decoded limit".to_string(),
        )));
    }
    // Validate the manifest fields/binding now so the API never returns a pack
    // that its own exporter would reject.
    let _ = build_pocket_manifest(
        &response.state_bytes,
        &response.reference_sha256,
        created_by,
        created_at,
    )?;
    Ok(BakedPocketState {
        state_bytes: response.state_bytes,
        reference_sha256: response.reference_sha256,
        normalized_reference_wav: response.normalized_reference_wav,
        state_info,
        sample_rate: response.sample_rate,
        runtime_version: response.runtime_version,
        model_id: response.model_id,
        model_revision: response.model_revision,
    })
}

/// Bake a full `.voxpack` archive in memory, self-validated against the exact
/// receiver contract.
pub async fn bake_pocket_voice_pack(
    reference_audio: &str,
    assets: &PocketBakeAssets,
    created_by: Option<&str>,
    created_at: Option<&str>,
    auto_detect: bool,
) -> Result<(VoicePackManifest, Vec<u8>, BakedPocketState), PocketBakeError> {
    let baked =
        bake_pocket_voice_state(reference_audio, assets, created_by, created_at, auto_detect)
            .await?;
    let (manifest, pack) = build_voice_pack(
        &baked.state_bytes,
        &baked.reference_sha256,
        created_by,
        created_at,
    )?;
    Ok((manifest, pack, baked))
}

/// Check that a freshly baked pack validates against the receiver contract and
/// the profile's normalized reference hash.
pub fn verify_baked_pack(
    pack: &[u8],
    expected_reference_sha256: &str,
) -> Result<ValidatedVoicePack, VoxPackError> {
    voxforge_core::voxpack::validate_voice_pack(pack, Some(expected_reference_sha256))
}

/// Return the pinned hashes for diagnostics/tests.
pub fn pinned_pocket_hashes() -> [&'static str; 3] {
    [
        POCKET_MULTILINGUAL_CONFIG_SHA256,
        POCKET_MULTILINGUAL_WEIGHTS_SHA256,
        POCKET_MULTILINGUAL_TOKENIZER_SHA256,
    ]
}

/// Convenience check for a local pinned asset directory layout.
pub fn assets_from_directory(dir: &Path) -> PocketBakeAssets {
    PocketBakeAssets::new(
        dir.join("config.yaml"),
        dir.join("model.safetensors"),
        dir.join("tokenizer.model"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::studio_engine::parse_sidecar_bake_payload;
    use std::collections::HashMap;
    use voxforge_core::models::VoiceProfile;
    use voxforge_core::voxpack::{
        sha256_hex, validate_voice_pack, VoxPackErrorKind, POCKET_LAYERS,
    };

    fn synthetic_state(frames: usize) -> Vec<u8> {
        assert!(frames >= 1);
        let cache_len = frames * 16 * 64 * 4 * 2;
        let mut header = serde_json::Map::new();
        let mut payload = Vec::new();
        for layer in 0..POCKET_LAYERS {
            for (suffix, dtype, shape, bytes) in [
                (
                    "offset",
                    "I64",
                    serde_json::json!([1]),
                    (frames as i64).to_le_bytes().to_vec(),
                ),
                (
                    "pad",
                    "I64",
                    serde_json::json!([1]),
                    0i64.to_le_bytes().to_vec(),
                ),
            ] {
                let key = format!("transformer.layers.{layer}.self_attn/{suffix}");
                let start = payload.len();
                payload.extend_from_slice(&bytes);
                header.insert(
                    key,
                    serde_json::json!({
                        "dtype": dtype,
                        "shape": shape,
                        "data_offsets": [start, payload.len()]
                    }),
                );
            }
            let key = format!("transformer.layers.{layer}.self_attn/cache");
            let start = payload.len();
            payload.extend(std::iter::repeat_n(0u8, cache_len));
            header.insert(
                key,
                serde_json::json!({
                    "dtype": "F32",
                    "shape": [2, 1, frames, 16, 64],
                    "data_offsets": [start, payload.len()]
                }),
            );
        }
        let header_bytes = serde_json::to_vec(&serde_json::Value::Object(header)).unwrap();
        let mut out = Vec::with_capacity(8 + header_bytes.len() + payload.len());
        out.extend_from_slice(&(header_bytes.len() as u64).to_le_bytes());
        out.extend_from_slice(&header_bytes);
        out.extend_from_slice(&payload);
        out
    }

    fn normalized_wav_bytes() -> Vec<u8> {
        let mut wav = Vec::with_capacity(100);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&92u32.to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&24000u32.to_le_bytes());
        wav.extend_from_slice(&48000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&56u32.to_le_bytes());
        wav.extend_from_slice(&[0x11u8; 56]);
        wav
    }

    fn sidecar_json(state: &[u8], normalized_ref: &[u8]) -> serde_json::Value {
        serde_json::json!({
            "state_base64": crate::base64::encode(state),
            "state_sha256": sha256_hex(state),
            "state_size_bytes": state.len(),
            "reference_sha256": sha256_hex(normalized_ref),
            "normalized_reference_bytes": normalized_ref.len(),
            "normalized_reference_base64": crate::base64::encode(normalized_ref),
            "runtime_version": "4.0.1",
            "model": {
                "id": "Thanushttk/pocket-tts-multilingual",
                "revision": "80c7f2835138c62750d76a93d4333c5c5bb6a754"
            },
            "sample_rate": 24000,
            "tensor_count": 18
        })
    }

    #[test]
    fn sidecar_bake_payload_rejects_hash_and_runtime_model_mismatches() {
        let state = synthetic_state(2);
        let normalized_ref = normalized_wav_bytes();
        let good = sidecar_json(&state, &normalized_ref);
        let parsed = parse_sidecar_bake_payload(&good).expect("valid payload");
        assert_eq!(parsed.state_bytes, state);
        assert_eq!(parsed.normalized_reference_wav, normalized_ref);
        assert_eq!(parsed.reference_sha256, sha256_hex(&normalized_ref));

        let mut bad = good.clone();
        bad["runtime_version"] = serde_json::json!("4.0.0");
        assert!(parse_sidecar_bake_payload(&bad)
            .unwrap_err()
            .contains("runtime_version"));

        let mut bad = good.clone();
        bad["model"]["revision"] = serde_json::json!("deadbeef");
        assert!(parse_sidecar_bake_payload(&bad)
            .unwrap_err()
            .contains("pinned Pocket TTS Multilingual"));

        let mut bad = good.clone();
        bad["state_sha256"] = serde_json::json!("0".repeat(64));
        assert!(parse_sidecar_bake_payload(&bad)
            .unwrap_err()
            .contains("state_sha256"));

        let mut bad = good.clone();
        bad["normalized_reference_bytes"] = serde_json::json!(normalized_ref.len() + 1);
        assert!(parse_sidecar_bake_payload(&bad)
            .unwrap_err()
            .contains("normalized_reference_bytes"));

        let mut bad = good;
        bad["tensor_count"] = serde_json::json!(17);
        assert!(parse_sidecar_bake_payload(&bad)
            .unwrap_err()
            .contains("tensor_count"));
    }

    fn profile_with_reference(reference_bytes: &[u8]) -> VoiceProfile {
        VoiceProfile {
            id: "qwen3-cloned-voxpack-test".to_string(),
            name: "Voxpack Test".to_string(),
            engine_id: "qwen3-cloned".to_string(),
            description: None,
            language: "en-US".to_string(),
            gender: None,
            reference_audio_path: None,
            reference_audio_base64: Some(crate::base64::encode(reference_bytes)),
            reference_transcript: None,
            embedding: None,
            clone_capabilities: None,
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata: HashMap::new(),
            created_at: chrono::Utc::now(),
            refined_at: None,
        }
    }

    #[test]
    fn combined_and_standalone_import_validate_the_same_pack() {
        // The pack is bound to the normalized reference WAV hash, while the
        // .voxpersona carries the original upload bytes. Receiver combined
        // import normalizes the imported profile's reference and validates in
        // one transaction; standalone import re-validates against the existing
        // profile's normalized reference hash.
        let original_upload = b"original-upload-audio-bytes-not-normalized".to_vec();
        let normalized_ref = normalized_wav_bytes();
        let state = synthetic_state(3);
        let sidecar = sidecar_json(&state, &normalized_ref);
        let parsed = parse_sidecar_bake_payload(&sidecar).unwrap();

        let profile = profile_with_reference(&original_upload);
        let bundle =
            crate::persona::PersonaBundle::from_profile_embedded(profile.clone()).expect("bundle");
        let json = bundle.to_json().expect("bundle json");
        let reimported = crate::persona::PersonaBundle::from_json(&json)
            .expect("parse bundle")
            .unpack_profile_for_import()
            .expect("import profile");
        assert_eq!(
            reimported.reference_audio_base64.as_deref(),
            profile.reference_audio_base64.as_deref(),
            "persona import must preserve the embedded reference bytes"
        );
        assert!(reimported.reference_audio_path.is_none());

        let (manifest, pack) = build_voice_pack(
            &parsed.state_bytes,
            &parsed.reference_sha256,
            Some("voxforge"),
            Some("2027-01-02T00:00:00Z"),
        )
        .expect("build pack");
        assert_eq!(manifest.reference_sha256, parsed.reference_sha256);
        assert_eq!(manifest.reference_sha256, sha256_hex(&normalized_ref));

        // Combined import: profile present and pack bound to its normalized ref.
        validate_voice_pack(&pack, Some(&parsed.reference_sha256)).expect("combined import");
        // Standalone import on a matching profile.
        validate_voice_pack(&pack, Some(&sha256_hex(&normalized_ref)))
            .expect("standalone import against matching profile");

        // Standalone import where the existing profile's normalized reference
        // differs must fail closed as stale.
        let other_ref_sha = sha256_hex(b"different normalized reference");
        let err = validate_voice_pack(&pack, Some(&other_ref_sha)).unwrap_err();
        assert_eq!(err.kind(), VoxPackErrorKind::ReferenceMismatch);

        // Tampered pack stays corrupt for both flows.
        let mut tampered = pack.clone();
        let pos = tampered
            .windows(parsed.state_bytes.len())
            .position(|w| w == parsed.state_bytes.as_slice())
            .unwrap();
        tampered[pos] ^= 0x80;
        assert_eq!(
            validate_voice_pack(&tampered, Some(&parsed.reference_sha256))
                .unwrap_err()
                .kind(),
            VoxPackErrorKind::Corrupt
        );
    }
}
