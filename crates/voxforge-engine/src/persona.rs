//! Portable Persona Bundles (`.voxpersona`).
//!
//! Encapsulates complete vocal identity assets:
//! 1. Speaker metadata and 512-D handcrafted acoustic feature vectors.
//! 2. Reference WAV audio samples for reference-conditioned cloning.
//! 3. Default Director AI prosody baseline parameters.
//! 4. Optional visual avatar icon / picture.

use serde::{Deserialize, Serialize};
use voxforge_audio::dsp::DirectorTaxonomy;
use voxforge_core::models::VoiceProfile;

use crate::base64;

/// Self-contained portable voice persona bundle.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonaBundle {
    pub format_version: u32,
    pub profile: VoiceProfile,
    #[serde(default)]
    pub prosody_defaults: DirectorTaxonomy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_base64: Option<String>,
}

/// Why a persona bundle could not be assembled as a self-contained artifact.
#[derive(Debug)]
pub enum PersonaBundleError {
    /// The profile carried only a `reference_audio_path` (no inlined bytes) and
    /// that file could not be read, so the exported bundle would not be usable
    /// on another machine.
    ReferenceAudioUnreadable {
        path: String,
        source: std::io::Error,
    },
    /// The stored reference path contained a `..` component and was refused.
    ReferenceAudioPathRejected { path: String },
    /// The bundle declared a `format_version` this build does not understand.
    UnsupportedFormatVersion { version: u32 },
    /// The bundle's profile has a blank id and cannot be persisted.
    MissingProfileId,
    /// The bundle's profile has a blank display name.
    MissingProfileName,
}

impl std::fmt::Display for PersonaBundleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ReferenceAudioUnreadable { path, source } => write!(
                f,
                "reference audio file '{path}' could not be read ({source}); the profile was \
                 cloned from a local path that is no longer available"
            ),
            Self::ReferenceAudioPathRejected { path } => {
                write!(
                    f,
                    "reference audio path '{path}' is not a permitted location"
                )
            }
            Self::UnsupportedFormatVersion { version } => write!(
                f,
                "unsupported persona bundle format_version {version} (this build supports 1)"
            ),
            Self::MissingProfileId => {
                write!(f, "persona bundle profile is missing a voice profile id")
            }
            Self::MissingProfileName => {
                write!(f, "persona bundle profile is missing a display name")
            }
        }
    }
}

impl std::error::Error for PersonaBundleError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::ReferenceAudioUnreadable { source, .. } => Some(source),
            Self::ReferenceAudioPathRejected { .. }
            | Self::UnsupportedFormatVersion { .. }
            | Self::MissingProfileId
            | Self::MissingProfileName => None,
        }
    }
}

/// Returns the non-blank value of an optional string, if any.
fn non_blank(value: Option<&String>) -> Option<&str> {
    value.map(|s| s.trim()).filter(|s| !s.is_empty())
}

impl PersonaBundle {
    /// Creates a persona bundle from an existing voice profile.
    pub fn from_profile(profile: VoiceProfile) -> Self {
        let energy = profile
            .metadata
            .get("director_energy")
            .and_then(|v| v.parse::<f32>().ok())
            .unwrap_or(0.0);
        let pace = profile
            .metadata
            .get("director_pace")
            .and_then(|v| v.parse::<f32>().ok())
            .unwrap_or(0.0);
        let intimacy = profile
            .metadata
            .get("director_intimacy")
            .and_then(|v| v.parse::<f32>().ok())
            .unwrap_or(0.0);
        let formality = profile
            .metadata
            .get("director_formality")
            .and_then(|v| v.parse::<f32>().ok())
            .unwrap_or(0.0);
        let emotion = profile
            .metadata
            .get("director_emotion")
            .and_then(|v| v.parse::<f32>().ok())
            .unwrap_or(0.0);

        Self {
            format_version: 1,
            profile,
            prosody_defaults: DirectorTaxonomy {
                energy,
                emotion,
                pace,
                intimacy,
                formality,
            },
            avatar_base64: None,
        }
    }

    /// Like [`from_profile`](Self::from_profile), but guarantees the resulting
    /// bundle is self-contained and therefore usable on any machine.
    ///
    /// A profile cloned from a local `reference_audio_path` stores only that
    /// path, so a bundle built verbatim from it would point at a file that
    /// exists on the exporter's disk alone. This reads that file, inlines the
    /// bytes as Base64, and clears the path so the exported profile clones
    /// identically wherever it is imported. Profiles that already carry inlined
    /// bytes are unaffected. Fails loudly if the referenced file is gone.
    pub fn from_profile_embedded(mut profile: VoiceProfile) -> Result<Self, PersonaBundleError> {
        if non_blank(profile.reference_audio_base64.as_ref()).is_none() {
            if let Some(path) = non_blank(profile.reference_audio_path.as_ref()) {
                if std::path::Path::new(path)
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
                {
                    return Err(PersonaBundleError::ReferenceAudioPathRejected {
                        path: path.to_string(),
                    });
                }
                let bytes = std::fs::read(path).map_err(|source| {
                    PersonaBundleError::ReferenceAudioUnreadable {
                        path: path.to_string(),
                        source,
                    }
                })?;
                profile.reference_audio_base64 = Some(base64::encode(&bytes));
            }
        }
        // Inlined bytes travel with the bundle; a stored path does not.
        profile.reference_audio_path = None;
        Ok(Self::from_profile(profile))
    }

    /// Serializes bundle to UTF-8 JSON.
    pub fn to_json(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string_pretty(self)
    }

    /// Parses bundle from UTF-8 JSON.
    pub fn from_json(json_str: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(json_str)
    }

    /// Unpacks bundle directly into a registered VoiceProfile.
    pub fn unpack_profile(self) -> VoiceProfile {
        self.profile
    }

    /// Validate and unpack a bundle received from an untrusted source (HTTP import,
    /// MCP import) into a profile that is safe to persist.
    ///
    /// Portable bundles are self-contained: reference audio travels inlined as Base64.
    /// A bundle that carries only a `reference_audio_path` would make the importer's
    /// server read an arbitrary file from its own disk on the next export (a
    /// local-file-disclosure vector), so a path-only bundle is refused and any path is
    /// dropped even when valid inlined audio is present.
    pub fn unpack_profile_for_import(self) -> Result<VoiceProfile, PersonaBundleError> {
        if self.format_version != 1 {
            return Err(PersonaBundleError::UnsupportedFormatVersion {
                version: self.format_version,
            });
        }

        let mut profile = self.profile;

        if profile.id.trim().is_empty() {
            return Err(PersonaBundleError::MissingProfileId);
        }
        if profile.name.trim().is_empty() {
            return Err(PersonaBundleError::MissingProfileName);
        }

        let has_inline = non_blank(profile.reference_audio_base64.as_ref()).is_some();
        let has_path = non_blank(profile.reference_audio_path.as_ref()).is_some();
        if !has_inline && has_path {
            return Err(PersonaBundleError::ReferenceAudioPathRejected {
                path: profile.reference_audio_path.clone().unwrap_or_default(),
            });
        }

        // A portable bundle never carries a filesystem path across machines.
        profile.reference_audio_path = None;
        Ok(profile)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn test_persona_from_profile_with_defaults() {
        let profile = VoiceProfile {
            id: "vp_test".to_string(),
            name: "Test Speaker".to_string(),
            engine_id: "qwen3".to_string(),
            description: None,
            language: "en-US".to_string(),
            gender: None,
            reference_audio_path: None,
            reference_audio_base64: None,
            reference_transcript: None,
            embedding: Some(vec![0.1; 512]),
            clone_capabilities: None,
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata: HashMap::new(),
            created_at: chrono::Utc::now(),
            refined_at: None,
        };

        let bundle = PersonaBundle::from_profile(profile.clone());
        assert_eq!(bundle.format_version, 1);
        assert_eq!(bundle.prosody_defaults.energy, 0.0);
        assert_eq!(bundle.prosody_defaults.pace, 0.0);
        assert_eq!(bundle.profile.id, "vp_test");
        assert_eq!(bundle.unpack_profile().id, "vp_test");
    }

    #[test]
    fn test_persona_from_profile_with_director_metadata() {
        let mut metadata = HashMap::new();
        metadata.insert("director_energy".to_string(), "0.75".to_string());
        metadata.insert("director_pace".to_string(), "1.2".to_string());
        metadata.insert("director_emotion".to_string(), "0.5".to_string());
        metadata.insert("director_intimacy".to_string(), "0.3".to_string());
        metadata.insert("director_formality".to_string(), "-0.2".to_string());

        let profile = VoiceProfile {
            id: "vp_custom".to_string(),
            name: "Custom Persona".to_string(),
            engine_id: "qwen3".to_string(),
            description: Some("Custom voice".to_string()),
            language: "en-US".to_string(),
            gender: None,
            reference_audio_path: None,
            reference_audio_base64: Some("data:audio/wav;base64,UklGRg==".to_string()),
            reference_transcript: None,
            embedding: Some(vec![0.2; 512]),
            clone_capabilities: None,
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata,
            created_at: chrono::Utc::now(),
            refined_at: None,
        };

        let bundle = PersonaBundle::from_profile(profile);
        assert_eq!(bundle.prosody_defaults.energy, 0.75);
        assert_eq!(bundle.prosody_defaults.pace, 1.2);
        assert_eq!(bundle.prosody_defaults.emotion, 0.5);
        assert_eq!(bundle.prosody_defaults.intimacy, 0.3);
        assert_eq!(bundle.prosody_defaults.formality, -0.2);

        // Serialization roundtrip
        let json = bundle.to_json().expect("Serialization failed");
        let parsed = PersonaBundle::from_json(&json).expect("Deserialization failed");
        assert_eq!(parsed.profile.id, "vp_custom");
        assert_eq!(parsed.prosody_defaults.energy, 0.75);
    }

    fn path_profile(id: &str, path: Option<String>, base64: Option<String>) -> VoiceProfile {
        VoiceProfile {
            id: id.to_string(),
            name: "Path Speaker".to_string(),
            engine_id: "qwen3-tts".to_string(),
            description: None,
            language: "en-US".to_string(),
            gender: None,
            reference_audio_path: path,
            reference_audio_base64: base64,
            reference_transcript: None,
            embedding: Some(vec![0.1; 512]),
            clone_capabilities: None,
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata: HashMap::new(),
            created_at: chrono::Utc::now(),
            refined_at: None,
        }
    }

    fn scratch_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "voxforge_persona_{}_{}_{}",
            tag,
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn embedded_bundle_inlines_path_reference_audio() {
        let dir = scratch_dir("inline");
        let file = dir.join("reference.wav");
        let payload = b"RIFF____WAVE__reference-bytes";
        std::fs::write(&file, payload).expect("write reference");

        let profile = path_profile("vp_path", Some(file.to_string_lossy().into_owned()), None);
        let bundle = PersonaBundle::from_profile_embedded(profile).expect("bundle");

        // The bundle no longer depends on the exporter's filesystem...
        assert!(bundle.profile.reference_audio_path.is_none());
        // ...and carries the exact bytes so it clones anywhere.
        let encoded = bundle
            .profile
            .reference_audio_base64
            .clone()
            .expect("inlined base64");
        assert_eq!(crate::base64::decode(&encoded).unwrap(), payload);

        // The inlined audio survives the JSON round-trip an import performs.
        let json = bundle.to_json().expect("serialize");
        let parsed = PersonaBundle::from_json(&json).expect("deserialize");
        let round_tripped = parsed
            .profile
            .reference_audio_base64
            .expect("base64 after round-trip");
        let decoded = crate::base64::decode(&round_tripped).unwrap();
        assert_eq!(decoded, payload);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn embedded_bundle_keeps_existing_inlined_bytes() {
        let profile = path_profile(
            "vp_inline",
            Some("/nonexistent/other-machine.wav".to_string()),
            Some("QUJD".to_string()),
        );
        let bundle = PersonaBundle::from_profile_embedded(profile).expect("bundle");
        assert_eq!(
            bundle.profile.reference_audio_base64.as_deref(),
            Some("QUJD")
        );
        assert!(bundle.profile.reference_audio_path.is_none());
    }

    #[test]
    fn embedded_bundle_fails_loudly_when_path_reference_is_gone() {
        let dir = scratch_dir("missing");
        let missing = dir.join("vanished.wav");
        let profile = path_profile(
            "vp_missing",
            Some(missing.to_string_lossy().into_owned()),
            None,
        );
        let err = PersonaBundle::from_profile_embedded(profile).expect_err("must fail");
        assert!(matches!(
            err,
            PersonaBundleError::ReferenceAudioUnreadable { .. }
        ));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn embedded_bundle_rejects_traversal_path_reference() {
        let profile = path_profile(
            "vp_traversal",
            Some("../secrets/reference.wav".to_string()),
            None,
        );
        let err = PersonaBundle::from_profile_embedded(profile).expect_err("must fail");
        assert!(matches!(
            err,
            PersonaBundleError::ReferenceAudioPathRejected { .. }
        ));
    }

    #[test]
    fn import_rejects_path_only_bundle() {
        // A bundle that carries only a path would make the importer read an
        // arbitrary file from its own disk on the next export.
        let mut bundle = PersonaBundle::from_profile(path_profile(
            "vp_import_path",
            Some("/etc/passwd".to_string()),
            None,
        ));
        bundle.format_version = 1;
        let err = bundle
            .unpack_profile_for_import()
            .expect_err("path-only bundle must be rejected");
        assert!(matches!(
            err,
            PersonaBundleError::ReferenceAudioPathRejected { .. }
        ));
    }

    #[test]
    fn import_drops_path_even_when_inline_audio_present() {
        let bundle = PersonaBundle::from_profile(path_profile(
            "vp_import_both",
            Some("/tmp/other-machine.wav".to_string()),
            Some("QUJD".to_string()),
        ));
        let profile = bundle.unpack_profile_for_import().expect("valid bundle");
        assert!(
            profile.reference_audio_path.is_none(),
            "import must never retain a filesystem path"
        );
        assert_eq!(profile.reference_audio_base64.as_deref(), Some("QUJD"));
    }

    #[test]
    fn import_rejects_unsupported_format_version() {
        let mut bundle = PersonaBundle::from_profile(path_profile("vp_ver", None, None));
        bundle.format_version = 999;
        let err = bundle
            .unpack_profile_for_import()
            .expect_err("future version must be rejected");
        assert!(matches!(
            err,
            PersonaBundleError::UnsupportedFormatVersion { version: 999 }
        ));
    }

    #[test]
    fn import_rejects_blank_id_and_name() {
        let mut blank_id = PersonaBundle::from_profile(path_profile("   ", None, None));
        blank_id.format_version = 1;
        assert!(matches!(
            blank_id.unpack_profile_for_import().expect_err("blank id"),
            PersonaBundleError::MissingProfileId
        ));

        let mut blank_name = PersonaBundle::from_profile(path_profile("vp_ok", None, None));
        blank_name.profile.name = "  ".to_string();
        blank_name.format_version = 1;
        assert!(matches!(
            blank_name
                .unpack_profile_for_import()
                .expect_err("blank name"),
            PersonaBundleError::MissingProfileName
        ));
    }
}
