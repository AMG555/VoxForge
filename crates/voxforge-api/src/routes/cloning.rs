//! REST endpoints for voice cloning and voice profile management.
//!
//! | Method | Path                         | Description                             |
//! |--------|------------------------------|-----------------------------------------|
//! | GET    | `/v1/voices/profiles`        | List all persistent voice profiles      |
//! | POST   | `/v1/voices/clone`           | Clone a voice from reference audio      |
//! | POST   | `/v1/voices/profiles/{id}/refine` | Refine an existing voice profile   |
//! | POST   | `/v1/voices/clean`           | Preview a non-destructive cleaned reference clip |
//! | GET    | `/v1/voices/profiles/{id}`   | Retrieve a specific voice profile       |
//! | DELETE | `/v1/voices/profiles/{id}`   | Delete a voice profile                  |

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use voxforge_audio::AudioAnalyzer;
use voxforge_core::error::{ProblemDetails, VoxForgeError};
use voxforge_core::models::{CloneVoiceRequest, VoiceProfile};

use crate::state::AppState;

#[derive(Debug, Serialize)]
pub struct VoiceProfilesListResponse {
    pub count: usize,
    pub profiles: Vec<VoiceProfile>,
}

/// `GET /v1/voices/profiles` — list all stored voice profiles.
pub async fn list_profiles(State(state): State<AppState>) -> Json<VoiceProfilesListResponse> {
    let profiles = state.voice_profiles.list().await;
    Json(VoiceProfilesListResponse {
        count: profiles.len(),
        // The stored reference audio stays on the profile; only the export bundle
        // ships the bytes.
        profiles: profiles
            .iter()
            .map(VoiceProfile::without_reference_audio)
            .collect(),
    })
}

/// `GET /v1/voices/profiles/{id}` — retrieve a specific voice profile.
pub async fn get_profile(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<VoiceProfile>, (StatusCode, Json<ProblemDetails>)> {
    match state.voice_profiles.get(&id).await {
        Some(profile) => Ok(Json(profile.without_reference_audio())),
        None => Err((
            StatusCode::NOT_FOUND,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/profile-not-found".to_string(),
                title: "Voice Profile Not Found".to_string(),
                status: 404,
                detail: format!("Voice profile '{id}' not found"),
                instance: format!("/v1/voices/profiles/{id}"),
            }),
        )),
    }
}

/// `POST /v1/voices/clone` — clone a voice from reference audio.
pub async fn clone_voice(
    State(state): State<AppState>,
    Json(mut body): Json<CloneVoiceRequest>,
) -> Result<(StatusCode, Json<VoiceProfile>), (StatusCode, Json<ProblemDetails>)> {
    if body.name.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid Voice Name".to_string(),
                status: 400,
                detail: "The 'name' field cannot be empty".to_string(),
                instance: "/v1/voices/clone".to_string(),
            }),
        ));
    }

    if body.name.len() > 128 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Voice Name Too Long".to_string(),
                status: 400,
                detail: "The 'name' field cannot exceed 128 characters".to_string(),
                instance: "/v1/voices/clone".to_string(),
            }),
        ));
    }

    if let Some(ref b64) = body.reference_audio_base64 {
        if b64.trim().is_empty() {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/empty-payload".to_string(),
                    title: "Empty Reference Audio".to_string(),
                    status: 400,
                    detail: "'reference_audio_base64' was provided but is empty".to_string(),
                    instance: "/v1/voices/clone".to_string(),
                }),
            ));
        }
        if b64.len() > 35 * 1024 * 1024 {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/payload-too-large"
                        .to_string(),
                    title: "Audio Payload Too Large".to_string(),
                    status: 400,
                    detail: "Reference audio payload exceeds maximum permitted size (35MB)"
                        .to_string(),
                    instance: "/v1/voices/clone".to_string(),
                }),
            ));
        }
    }

    if let Some(ref path) = body.reference_audio_path {
        let trimmed = path.trim();
        let is_unc_or_device = trimmed.starts_with(r"\\")
            || trimmed.starts_with("//")
            || trimmed.starts_with(r"\??\")
            || trimmed.starts_with(r"\\.\");
        let p = std::path::Path::new(trimmed);
        let has_traversal = is_unc_or_device
            || trimmed.is_empty()
            || trimmed.contains('\0')
            || p.components().any(|c| match c {
                std::path::Component::ParentDir => true,
                std::path::Component::Prefix(prefix) => {
                    use std::path::Prefix;
                    matches!(prefix.kind(), Prefix::UNC(..) | Prefix::DeviceNS(..))
                }
                _ => false,
            });
        let is_audio = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|ext| {
                matches!(
                    ext.to_lowercase().as_str(),
                    "wav" | "mp3" | "ogg" | "flac" | "m4a"
                )
            })
            .unwrap_or(false);

        let hits_system_dir = crate::routes::asr::path_hits_forbidden_system_dir(trimmed)
            || std::fs::canonicalize(p)
                .map(|canon| {
                    crate::routes::asr::path_hits_forbidden_system_dir(&canon.to_string_lossy())
                })
                .unwrap_or(false);

        let is_validated_file = p.is_file();
        if has_traversal || !is_audio || hits_system_dir || !is_validated_file {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-path".to_string(),
                    title: "Invalid Reference Audio Path".to_string(),
                    status: 400,
                    detail: "Path traversal, UNC network paths, system directories, and non-audio extensions are strictly prohibited".to_string(),
                    instance: "/v1/voices/clone".to_string(),
                }),
            ));
        }

        // Resolve symlinks/junctions once and re-check the real target: a link
        // with an audio extension must not point at a system file or another
        // extension. Later reads use this canonical path.
        let canonical = std::fs::canonicalize(p).map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-path".to_string(),
                    title: "Reference Audio Not Found".to_string(),
                    status: 400,
                    detail: format!("Reference audio path '{trimmed}' could not be resolved: {e}"),
                    instance: "/v1/voices/clone".to_string(),
                }),
            )
        })?;
        let canonical_is_audio = canonical
            .extension()
            .and_then(|e| e.to_str())
            .map(|ext| {
                matches!(
                    ext.to_lowercase().as_str(),
                    "wav" | "mp3" | "ogg" | "flac" | "m4a"
                )
            })
            .unwrap_or(false);
        let canonical_hits_system_dir =
            crate::routes::asr::path_hits_forbidden_system_dir(&canonical.to_string_lossy());
        if !canonical.is_file() || !canonical_is_audio || canonical_hits_system_dir {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-path".to_string(),
                    title: "Invalid Reference Audio Path".to_string(),
                    status: 400,
                    detail: "Resolved path points at a system directory, a directory, or a non-audio file".to_string(),
                    instance: "/v1/voices/clone".to_string(),
                }),
            ));
        }
        body.reference_audio_path = Some(canonical.to_string_lossy().to_string());
    }

    if body.reference_audio_base64.is_none()
        && body.reference_audio_path.is_none()
        && body.reference_audio_url.is_none()
    {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/missing-audio".to_string(),
                title: "Missing Reference Audio".to_string(),
                status: 400,
                detail: "Either 'reference_audio_base64', 'reference_audio_path', or 'reference_audio_url' is required"
                    .to_string(),
                instance: "/v1/voices/clone".to_string(),
            }),
        ));
    }

    if body.reference_audio_base64.is_none() && body.reference_audio_path.is_none() {
        if let Some(ref raw_url) = body.reference_audio_url {
            let fetched = fetch_remote_audio(raw_url)
                .await
                .map_err(|(status, detail)| {
                    (
                        status,
                        Json(ProblemDetails {
                            problem_type: "https://www.voxforge.run.place/errors/url-fetch-failed"
                                .to_string(),
                            title: "Remote Audio Fetch Failed".to_string(),
                            status: status.as_u16(),
                            detail,
                            instance: "/v1/voices/clone".to_string(),
                        }),
                    )
                })?;
            body.reference_audio_base64 = Some(fetched.audio_base64);
            body.metadata
                .entry("source_url".to_string())
                .or_insert(fetched.source_url);
        }
    }

    // Path-only clone requests used to skip auto-transcription, dedupe, neural
    // sidecar conditioning, and profile audio embedding because the engine and
    // sidecar only saw `reference_audio_path`. Read the validated file once and
    // populate the canonical base64 payload while keeping the path for reference.
    if body.reference_audio_base64.is_none() {
        if let Some(ref path) = body.reference_audio_path {
            const MAX_REFERENCE_FILE_BYTES: u64 = 25 * 1024 * 1024;
            let p = std::path::Path::new(path.trim());
            let file = tokio::fs::File::open(p).await.map_err(|e| {
                (
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/invalid-path"
                            .to_string(),
                        title: "Reference Audio Unreadable".to_string(),
                        status: 400,
                        detail: format!(
                            "Reference audio path '{}' could not be read: {e}",
                            path.trim()
                        ),
                        instance: "/v1/voices/clone".to_string(),
                    }),
                )
            })?;
            let meta = file.metadata().await.map_err(|e| {
                (
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/invalid-path"
                            .to_string(),
                        title: "Reference Audio Unreadable".to_string(),
                        status: 400,
                        detail: format!(
                            "Reference audio path '{}' could not be inspected: {e}",
                            path.trim()
                        ),
                        instance: "/v1/voices/clone".to_string(),
                    }),
                )
            })?;
            if !meta.is_file() || meta.len() > MAX_REFERENCE_FILE_BYTES {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/payload-too-large".to_string(),
                        title: "Audio Payload Too Large".to_string(),
                        status: 400,
                        detail: format!(
                            "Reference audio file must be a regular file no larger than the 25MB limit ({} bytes)",
                            meta.len()
                        ),
                        instance: "/v1/voices/clone".to_string(),
                    }),
                ));
            }
            // Read at most cap+1 bytes so a file growing/swapped after the
            // metadata check cannot make us buffer unbounded data.
            let mut limited = tokio::io::AsyncReadExt::take(file, MAX_REFERENCE_FILE_BYTES + 1);
            let mut bytes = Vec::new();
            tokio::io::AsyncReadExt::read_to_end(&mut limited, &mut bytes)
                .await
                .map_err(|e| {
                    (
                        StatusCode::BAD_REQUEST,
                        Json(ProblemDetails {
                            problem_type: "https://www.voxforge.run.place/errors/invalid-path"
                                .to_string(),
                            title: "Reference Audio Unreadable".to_string(),
                            status: 400,
                            detail: format!(
                                "Reference audio path '{}' could not be read: {e}",
                                path.trim()
                            ),
                            instance: "/v1/voices/clone".to_string(),
                        }),
                    )
                })?;
            if bytes.len() as u64 > MAX_REFERENCE_FILE_BYTES {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/payload-too-large"
                            .to_string(),
                        title: "Audio Payload Too Large".to_string(),
                        status: 400,
                        detail: "Reference audio file exceeds the 25MB limit".to_string(),
                        instance: "/v1/voices/clone".to_string(),
                    }),
                ));
            }
            body.reference_audio_base64 = Some(base64_encode(&bytes));
        }
    }

    // Resolve the target cloning engine
    let engine = state
        .engine_registry
        .get(&body.engine_id)
        .await
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/engine-not-found"
                        .to_string(),
                    title: "Engine Not Found".to_string(),
                    status: 404,
                    detail: format!("Engine '{}' not found in registry", body.engine_id),
                    instance: "/v1/voices/clone".to_string(),
                }),
            )
        })?;

    if !engine.supports_cloning() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/cloning-unsupported"
                    .to_string(),
                title: "Cloning Unsupported".to_string(),
                status: 400,
                detail: format!(
                    "Engine '{}' does not support reference-audio voice cloning",
                    body.engine_id
                ),
                instance: "/v1/voices/clone".to_string(),
            }),
        ));
    }

    let requested_language = body.language.trim();
    if !voxforge_engine::qwen3::is_valid_language_code(requested_language) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid Language Code".to_string(),
                status: StatusCode::BAD_REQUEST.as_u16(),
                detail: format!(
                    "The 'language' parameter '{requested_language}' is not a valid BCP-47 language code (e.g. en-US, ml-IN) or AUTO"
                ),
                instance: "/v1/voices/clone".to_string(),
            }),
        ));
    }

    // Resolve the reference transcript and profile language in one pass.
    // AUTO prefers Whisper's direct audio-language detection from the uploaded
    // clip (even when a transcript was supplied), then falls back to transcript
    // text detection, then honestly keeps AUTO. The sidecar also auto-transcribes
    // a missing transcript when it is live.
    let _sidecar_lease = crate::sidecar_supervisor::begin_request_lease();
    let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
    let prep = voxforge_engine::qwen3::prepare_clone_reference(
        body.language.as_str(),
        body.reference_transcript.as_deref(),
        body.reference_audio_base64.as_deref(),
    )
    .await;
    body.language = prep.language;
    body.reference_transcript = prep.transcript;
    body.metadata
        .insert("language_source".to_string(), prep.language_source);
    if let Some(transcript_source) = prep.transcript_source {
        body.metadata
            .insert("reference_transcript_source".to_string(), transcript_source);
    }
    if let Some(probability) = prep.language_probability {
        body.metadata.insert(
            "detected_language_probability".to_string(),
            format!("{probability:.3}"),
        );
    }

    // Avoid piling up identical profiles when a clone request is retried with
    // the same name and reference audio. This runs after language resolution so
    // an explicit language change is honored instead of replaying the old profile.
    if let Some(ref incoming_audio) = body.reference_audio_base64 {
        let wanted_name = body.name.trim().to_ascii_lowercase();
        for existing in state.voice_profiles.list().await {
            if existing.engine_id != body.engine_id {
                continue;
            }
            if existing.name.trim().to_ascii_lowercase() != wanted_name {
                continue;
            }
            if existing.reference_audio_base64.as_deref() == Some(incoming_audio.as_str()) {
                let existing_transcript = existing
                    .reference_transcript
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("");
                let incoming_transcript = body
                    .reference_transcript
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("");
                if !existing_transcript.eq_ignore_ascii_case(incoming_transcript)
                    && !incoming_transcript.is_empty()
                {
                    // Caller supplied a new/corrected transcript for the same
                    // clip — let it through so the profile can be improved.
                    continue;
                }
                let existing_language = existing.language.trim();
                if !existing_language.eq_ignore_ascii_case(body.language.trim()) {
                    // Explicit/detected language changed for the same clip.
                    continue;
                }
                tracing::info!(
                    profile_id = %existing.id,
                    name = %existing.name,
                    "Returning existing cloned profile for identical name, reference audio, transcript, and language"
                );
                return Ok((
                    StatusCode::CREATED,
                    Json(existing.without_reference_audio()),
                ));
            }
        }
    }

    let profile = engine.clone_voice(&body).await.map_err(|e| {
        // Too-short or undecodable reference audio is a client-input problem
        // (engine reports it as Config), not a server fault. Engine failures on
        // clone are fail-closed sidecar readiness/availability errors -> 503.
        let status = match &e {
            VoxForgeError::Config(_) => StatusCode::UNPROCESSABLE_ENTITY,
            VoxForgeError::Engine(_) => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (
            status,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/cloning-failed".to_string(),
                title: match status {
                    StatusCode::UNPROCESSABLE_ENTITY => "Voice Cloning Rejected",
                    StatusCode::SERVICE_UNAVAILABLE => "Neural Sidecar Unavailable",
                    _ => "Voice Cloning Failed",
                }
                .to_string(),
                status: status.as_u16(),
                detail: e.to_string(),
                instance: "/v1/voices/clone".to_string(),
            }),
        )
    })?;

    state.voice_profiles.insert(profile.clone()).await;

    Ok((StatusCode::CREATED, Json(profile.without_reference_audio())))
}

/// `POST /v1/voices/profiles/{id}/refine` — add a new reference sample to an existing voice profile,
/// updating the handcrafted acoustic feature centroid and incrementing the profile version.
#[derive(Debug, Deserialize)]
pub struct RefineVoiceRequest {
    /// Base64-encoded additional reference audio sample.
    pub audio_base64: String,
    /// Optional transcript of the additional sample.
    pub transcript: Option<String>,
}

pub async fn refine_voice_profile(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RefineVoiceRequest>,
) -> Result<Json<VoiceProfile>, (StatusCode, Json<ProblemDetails>)> {
    if body.audio_base64.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/empty-payload".to_string(),
                title: "Missing Audio Payload".to_string(),
                status: 400,
                detail: "The 'audio_base64' field must not be empty".to_string(),
                instance: format!("/v1/voices/profiles/{id}/refine"),
            }),
        ));
    }

    if body.audio_base64.len() > 35 * 1024 * 1024 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/payload-too-large".to_string(),
                title: "Audio Payload Too Large".to_string(),
                status: 400,
                detail: "Refinement audio payload exceeds maximum permitted size (35MB)"
                    .to_string(),
                instance: format!("/v1/voices/profiles/{id}/refine"),
            }),
        ));
    }

    let profile = state.voice_profiles.get(&id).await.ok_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/profile-not-found".to_string(),
                title: "Voice Profile Not Found".to_string(),
                status: 404,
                detail: format!("Voice profile '{id}' not found"),
                instance: format!("/v1/voices/profiles/{id}/refine"),
            }),
        )
    })?;

    let engine = state
        .engine_registry
        .get(&profile.engine_id)
        .await
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/engine-not-found"
                        .to_string(),
                    title: "Engine Not Found".to_string(),
                    status: 400,
                    detail: format!("Engine '{}' not registered", profile.engine_id),
                    instance: format!("/v1/voices/profiles/{id}/refine"),
                }),
            )
        })?;

    let _sidecar_lease = crate::sidecar_supervisor::begin_request_lease();
    let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
    let mut refined = engine
        .refine_voice_embedding(&profile, &body.audio_base64, body.transcript.as_deref())
        .await
        .map_err(|e| {
            // A too-short or undecodable sample (engine `Config` error) is
            // caused by the request, so it must not be reported as a 500.
            // Engine errors during refinement are fail-closed sidecar readiness
            // or availability failures -> 503.
            let status = match &e {
                VoxForgeError::Config(_) => StatusCode::UNPROCESSABLE_ENTITY,
                VoxForgeError::Engine(_) => StatusCode::SERVICE_UNAVAILABLE,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            (
                status,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/refinement-failed"
                        .to_string(),
                    title: match status {
                        StatusCode::UNPROCESSABLE_ENTITY => "Voice Refinement Rejected",
                        StatusCode::SERVICE_UNAVAILABLE => "Neural Sidecar Unavailable",
                        _ => "Voice Refinement Failed",
                    }
                    .to_string(),
                    status: status.as_u16(),
                    detail: e.to_string(),
                    instance: format!("/v1/voices/profiles/{id}/refine"),
                }),
            )
        })?;

    // The engine clears `reference_transcript` because merged reference audio
    // no longer matches the old transcript. Keep the caller-supplied refinement
    // transcript as provenance metadata instead of silently discarding it.
    if let Some(transcript) = body
        .transcript
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        if transcript.len() <= 10_000 {
            refined
                .metadata
                .insert("refinement_transcript".to_string(), transcript.to_string());
            refined.metadata.insert(
                "refinement_transcript_source".to_string(),
                "request".to_string(),
            );
        } else {
            tracing::warn!(
                profile_id = %id,
                transcript_len = transcript.len(),
                "Ignoring refinement transcript longer than 10,000 characters"
            );
        }
    }

    state.voice_profiles.insert(refined.clone()).await;
    // The refined voice has a new embedding but the same id/version-keyed cache
    // entries, so drop cached audio for it or the next synth would replay the
    // pre-refinement voice.
    state.engine_registry.cache().clear().await;

    Ok(Json(refined.without_reference_audio()))
}

/// `DELETE /v1/voices/profiles/{id}` — remove a stored voice profile.
pub async fn delete_profile(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, (StatusCode, Json<ProblemDetails>)> {
    match state.voice_profiles.remove(&id).await {
        Some(_) => {
            // Drop cached audio for the removed voice so it cannot be replayed
            // from the cache after its profile is gone.
            state.engine_registry.cache().clear().await;
            Ok(StatusCode::NO_CONTENT)
        }
        None => Err((
            StatusCode::NOT_FOUND,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/profile-not-found".to_string(),
                title: "Voice Profile Not Found".to_string(),
                status: 404,
                detail: format!("Voice profile '{id}' not found"),
                instance: format!("/v1/voices/profiles/{id}"),
            }),
        )),
    }
}

#[derive(Debug, Deserialize)]
pub struct AssessAudioRequest {
    pub audio_base64: String,
}

#[derive(Debug, Serialize)]
pub struct VoiceAudioAssessment {
    pub duration_seconds: f64,
    pub sample_rate: u32,
    pub channels: u16,
    pub peak_dbfs: f32,
    pub rms_dbfs: f32,
    pub snr_estimate_db: f32,
    pub clipping_detected: bool,
    pub is_silent: bool,
    pub clarity_rating: &'static str,
    pub recommendations: Vec<String>,
}

pub(crate) fn base64_encode(data: &[u8]) -> String {
    const CHARSET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < data.len() {
        let b0 = data[i] as u32;
        let b1 = if i + 1 < data.len() {
            data[i + 1] as u32
        } else {
            0
        };
        let b2 = if i + 2 < data.len() {
            data[i + 2] as u32
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(CHARSET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(CHARSET[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if i + 1 < data.len() {
            CHARSET[((triple >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if i + 2 < data.len() {
            CHARSET[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
        i += 3;
    }
    out
}

/// True when `s` looks like a hex-encoded payload rather than base64: an even
/// number of bytes whose opening characters are all hex digits. Real base64 audio
/// payloads almost always contain non-hex characters in the opening run, while a
/// hex string is *also* valid base64 — so a decoder that tries base64 first can
/// never fall through to hex and silently returns garbage samples instead.
pub(crate) fn looks_like_hex(s: &str) -> bool {
    s.len() >= 8 && s.len().is_multiple_of(2) && s.chars().take(32).all(|c| c.is_ascii_hexdigit())
}

pub(crate) fn decode_b64_bytes(input: &str) -> Result<Vec<u8>, String> {
    let clean = if let Some(idx) = input.find(',') {
        input[idx + 1..].trim()
    } else {
        input.trim()
    };

    if clean.is_empty() {
        return Err("Empty audio payload".to_string());
    }

    let mut table = [0xFFu8; 256];
    for (i, &b) in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        .iter()
        .enumerate()
    {
        table[b as usize] = i as u8;
    }
    table[b'-' as usize] = 62;
    table[b'_' as usize] = 63;

    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0;

    for b in clean.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = table[b as usize];
        if val == 0xFF {
            // Strict: stop on any character outside the base64 alphabet so invalid
            // input is reported instead of being silently skipped into garbage
            // samples, and so the hex fallback in `decode_b64_to_pcm` can trigger.
            return Err(format!(
                "Invalid base64 character in audio payload: {:?}",
                b as char
            ));
        }
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }

    if out.is_empty() {
        return Err("Empty decoded audio payload".to_string());
    }
    Ok(out)
}

pub(crate) fn decode_audio_bytes(bytes: &[u8]) -> Result<(Vec<i16>, u32, u16), String> {
    if bytes.is_empty() {
        return Err("Decoded audio payload is empty".to_string());
    }

    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        let (mono, sr) = voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(bytes)
            .map_err(|e| format!("Invalid WAV container: {e}"))?;
        return Ok((mono, sr, 1));
    }

    if !bytes.len().is_multiple_of(2) {
        return Err("Raw PCM payload byte length must be even (16-bit samples)".to_string());
    }

    let samples = bytes
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    Ok((samples, 24000, 1))
}

pub(crate) fn decode_b64_to_pcm(input: &str) -> Result<(Vec<i16>, u32, u16), String> {
    let clean = if let Some(idx) = input.find(',') {
        input[idx + 1..].trim()
    } else {
        input.trim()
    };

    if clean.is_empty() {
        return Err("Empty audio payload".to_string());
    }

    let out = if looks_like_hex(clean) {
        hex::decode(clean).map_err(|e| format!("Invalid hex audio payload: {e}"))?
    } else {
        decode_b64_bytes(clean)
            .or_else(|_| hex::decode(clean).map_err(|e| format!("Invalid audio encoding: {e}")))?
    };

    decode_audio_bytes(&out)
}

const MAX_REMOTE_AUDIO_BYTES: usize = 25 * 1024 * 1024;

#[derive(Debug, Deserialize)]
pub struct FetchAudioUrlRequest {
    pub url: String,
}

#[derive(Debug, Serialize)]
pub struct FetchAudioUrlResponse {
    pub audio_base64: String,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: usize,
    pub source_url: String,
    pub normalized_wav: bool,
}

struct TempDirGuard(std::path::PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn is_public_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let octets = v4.octets();
            let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64;
            let is_this_net = octets[0] == 0;
            let is_benchmark = octets[0] == 198 && (octets[1] & 0xFE) == 18;
            let is_ietf = octets[0] == 192 && octets[1] == 0 && octets[2] == 0;
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                || is_cgnat
                || is_this_net
                || is_benchmark
                || is_ietf)
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_public_ip(std::net::IpAddr::V4(mapped));
            }
            let segs = v6.segments();
            let seg0 = segs[0];
            let is_ula = (seg0 & 0xFE00) == 0xFC00;
            let is_link_local = (seg0 & 0xFFC0) == 0xFE80;
            let is_site_local = (seg0 & 0xFFC0) == 0xFEC0;
            let is_documentation = seg0 == 0x2001 && segs[1] == 0x0DB8;
            let is_discard_only = segs[0] == 0x0100 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0;
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || is_ula
                || is_link_local
                || is_site_local
                || is_documentation
                || is_discard_only)
        }
    }
}

pub(crate) async fn validate_remote_url(
    raw_url: &str,
) -> Result<(reqwest::Url, Vec<std::net::SocketAddr>), (StatusCode, String)> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err((
            StatusCode::BAD_REQUEST,
            "URL must be between 1 and 2048 characters".to_string(),
        ));
    }

    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("Invalid URL: {e}")))?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err((
            StatusCode::BAD_REQUEST,
            "Only http:// and https:// URLs are permitted".to_string(),
        ));
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err((
            StatusCode::BAD_REQUEST,
            "URLs with embedded credentials are not permitted".to_string(),
        ));
    }

    let host = parsed
        .host_str()
        .ok_or_else(|| (StatusCode::BAD_REQUEST, "URL is missing a host".to_string()))?;
    let host_lower = host.trim_end_matches('.').to_ascii_lowercase();
    if host_lower == "localhost"
        || host_lower.ends_with(".localhost")
        || host_lower.ends_with(".local")
        || host_lower.ends_with(".internal")
        || host_lower == "metadata.google.internal"
    {
        return Err((
            StatusCode::FORBIDDEN,
            "Local or internal network URLs are blocked".to_string(),
        ));
    }

    let port = parsed.port_or_known_default().ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            "URL port could not be determined".to_string(),
        )
    })?;

    if let Ok(ip) = host
        .trim_matches(|c| c == '[' || c == ']')
        .parse::<std::net::IpAddr>()
    {
        if !is_public_ip(ip) {
            return Err((
                StatusCode::FORBIDDEN,
                "Access to private, loopback, or link-local IPs is blocked".to_string(),
            ));
        }
        return Ok((parsed, vec![std::net::SocketAddr::new(ip, port)]));
    }

    let addrs: Vec<std::net::SocketAddr> = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| {
        (
            StatusCode::GATEWAY_TIMEOUT,
            format!("DNS resolution timed out for '{host}'"),
        )
    })?
    .map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            format!("DNS resolution failed for '{host}': {e}"),
        )
    })?
    .collect();

    if addrs.is_empty() {
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("Host '{host}' resolved to no addresses"),
        ));
    }

    for addr in &addrs {
        if !is_public_ip(addr.ip()) {
            return Err((
                StatusCode::FORBIDDEN,
                "Target URL resolved to a non-public IP address".to_string(),
            ));
        }
    }

    Ok((parsed, addrs))
}

fn looks_like_audio_bytes(bytes: &[u8], content_type: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    if ct.starts_with("audio/") || ct.starts_with("video/") || ct.contains("application/ogg") {
        return true;
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return true;
    }
    if bytes.len() >= 4
        && (&bytes[0..3] == b"ID3"
            || &bytes[0..4] == b"OggS"
            || &bytes[0..4] == b"fLaC"
            || &bytes[0..4] == b"\x1a\x45\xdf\xa3"
            || (bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0))
    {
        return true;
    }
    bytes.len() >= 8 && &bytes[4..8] == b"ftyp"
}

async fn transcode_bytes_to_wav24k(bytes: &[u8], ext_hint: &str) -> Option<Vec<u8>> {
    let tmp_dir =
        std::env::temp_dir().join(format!("voxforge_url_{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&tmp_dir).ok()?;
    let _guard = TempDirGuard(tmp_dir.clone());

    let in_path = tmp_dir.join(format!("input.{ext_hint}"));
    let out_path = tmp_dir.join("normalized.wav");
    tokio::fs::write(&in_path, bytes).await.ok()?;

    let mut cmd = tokio::process::Command::new("ffmpeg");
    crate::routes::system::suppress_console_window(&mut cmd);
    cmd.args(["-y", "-v", "error", "-i"])
        .arg(&in_path)
        .args([
            "-vn",
            "-ac",
            "1",
            "-ar",
            "24000",
            "-c:a",
            "pcm_s16le",
            "-f",
            "wav",
        ])
        .arg(&out_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());

    let status = tokio::time::timeout(std::time::Duration::from_secs(20), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !status.status.success() {
        return None;
    }
    let wav = tokio::fs::read(&out_path).await.ok()?;
    if wav.len() >= 44 && &wav[0..4] == b"RIFF" {
        Some(wav)
    } else {
        None
    }
}

/// Hosts permitted as yt-dlp fallback targets. yt-dlp resolves and follows
/// redirects on its own, so it cannot use the reqwest IP-pinning path used by
/// direct audio fetches; restricting it to well-known public media platforms
/// prevents using the fallback as a generic internal-network probe.
fn is_allowed_ytdlp_host(url: &str) -> bool {
    const ALLOWED_HOSTS: &[&str] = &[
        "youtube.com",
        "youtu.be",
        "soundcloud.com",
        "vimeo.com",
        "dailymotion.com",
        "tiktok.com",
        "twitter.com",
        "x.com",
        "instagram.com",
        "facebook.com",
        "fb.watch",
        "reddit.com",
        "redd.it",
        "twitch.tv",
        "bilibili.com",
        "rumble.com",
        "odysee.com",
        "archive.org",
        "mixcloud.com",
        "audiomack.com",
        "streamable.com",
        "vk.com",
    ];
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    ALLOWED_HOSTS
        .iter()
        .any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")))
}

async fn extract_audio_with_ytdlp(safe_url: &str) -> Result<Vec<u8>, String> {
    if !is_allowed_ytdlp_host(safe_url) {
        return Err(
            "Web media extraction is only supported for recognized public media hosts. \
             Use a direct audio URL or download the clip locally."
                .to_string(),
        );
    }
    let tmp_dir =
        std::env::temp_dir().join(format!("voxforge_ytdlp_{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&tmp_dir)
        .map_err(|e| format!("Failed creating temporary extraction directory: {e}"))?;
    let _guard = TempDirGuard(tmp_dir.clone());
    let template = tmp_dir.join("clip.%(ext)s");

    let mut cmd = tokio::process::Command::new("yt-dlp");
    crate::routes::system::suppress_console_window(&mut cmd);
    cmd.args([
        "--no-playlist",
        "--no-warnings",
        "--no-cache-dir",
        "--max-downloads",
        "1",
        "--max-filesize",
        "25M",
        "--socket-timeout",
        "15",
        "--retries",
        "1",
        "--fragment-retries",
        "1",
        "--extractor-retries",
        "1",
        "--extract-audio",
        "--audio-format",
        "wav",
        "--postprocessor-args",
        "ffmpeg:-ac 1 -ar 24000",
        "--output",
    ])
    .arg(&template)
    .arg("--")
    .arg(safe_url)
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped());

    let output = tokio::time::timeout(std::time::Duration::from_secs(45), cmd.output())
        .await
        .map_err(|_| "Remote media extraction timed out after 45 seconds".to_string())?
        .map_err(|e| {
            format!("Web media extraction requires yt-dlp + ffmpeg installed on host ({e})")
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.lines().last().unwrap_or("Extraction failed").trim();
        return Err(format!("Could not extract audio from URL: {detail}"));
    }

    let entries = std::fs::read_dir(&tmp_dir)
        .map_err(|e| format!("Failed inspecting extracted audio: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path
            .extension()
            .and_then(|s| s.to_str())
            .eq_some_ignore_ascii_case("wav")
        {
            let meta = tokio::fs::metadata(&path)
                .await
                .map_err(|e| format!("Failed inspecting extracted WAV: {e}"))?;
            if !meta.is_file() {
                continue;
            }
            if meta.len() > MAX_REMOTE_AUDIO_BYTES as u64 {
                return Err("Extracted audio exceeds 25MB limit".to_string());
            }
            // Read at most cap+1 bytes so a growing file cannot exhaust memory
            // between the metadata check and the read.
            let file = tokio::fs::File::open(&path)
                .await
                .map_err(|e| format!("Failed reading extracted WAV: {e}"))?;
            let mut limited =
                tokio::io::AsyncReadExt::take(file, (MAX_REMOTE_AUDIO_BYTES + 1) as u64);
            let mut bytes = Vec::new();
            tokio::io::AsyncReadExt::read_to_end(&mut limited, &mut bytes)
                .await
                .map_err(|e| format!("Failed reading extracted WAV: {e}"))?;
            if bytes.len() > MAX_REMOTE_AUDIO_BYTES {
                return Err("Extracted audio exceeds 25MB limit".to_string());
            }
            return Ok(bytes);
        }
    }

    Err("No WAV audio produced from URL".to_string())
}

trait OptStrExt {
    fn eq_some_ignore_ascii_case(&self, other: &str) -> bool;
}

impl OptStrExt for Option<&str> {
    fn eq_some_ignore_ascii_case(&self, other: &str) -> bool {
        self.map(|v| v.eq_ignore_ascii_case(other)).unwrap_or(false)
    }
}

pub(crate) async fn fetch_remote_audio(
    raw_url: &str,
) -> Result<FetchAudioUrlResponse, (StatusCode, String)> {
    // Bound the whole fetch (redirects + slow-drip body + yt-dlp fallback). The
    // per-read timeout alone allows a server to trickle bytes forever.
    match tokio::time::timeout(
        std::time::Duration::from_secs(120),
        fetch_remote_audio_inner(raw_url),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err((
            StatusCode::GATEWAY_TIMEOUT,
            "Remote audio fetch timed out after 120 seconds".to_string(),
        )),
    }
}

async fn fetch_remote_audio_inner(
    raw_url: &str,
) -> Result<FetchAudioUrlResponse, (StatusCode, String)> {
    let (mut current_url, mut addrs) = validate_remote_url(raw_url).await?;
    let mut final_bytes: Option<(Vec<u8>, String, String)> = None;

    for _hop in 0..=4 {
        let host = current_url.host_str().unwrap_or_default().to_string();
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            // Reference audio is user-supplied and can be a few MB; cap only
            // connection setup and per-read inactivity, not the whole transfer.
            .connect_timeout(std::time::Duration::from_secs(20))
            .read_timeout(std::time::Duration::from_secs(60))
            .user_agent(concat!("VoxForge/", env!("CARGO_PKG_VERSION")))
            .resolve_to_addrs(&host, &addrs)
            .build()
            .map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("HTTP client error: {e}"),
                )
            })?;

        let mut resp = client
            .get(current_url.clone())
            .send()
            .await
            .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Failed fetching URL: {e}")))?;

        if resp.status().is_redirection() {
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| {
                    (
                        StatusCode::BAD_GATEWAY,
                        "Redirect without Location header".to_string(),
                    )
                })?;
            let next = current_url.join(loc).map_err(|e| {
                (
                    StatusCode::BAD_GATEWAY,
                    format!("Invalid redirect URL: {e}"),
                )
            })?;
            let (validated, next_addrs) = validate_remote_url(next.as_str()).await?;
            current_url = validated;
            addrs = next_addrs;
            continue;
        }

        if !resp.status().is_success() {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!("Remote server returned HTTP {}", resp.status()),
            ));
        }

        if let Some(len) = resp.content_length() {
            if len as usize > MAX_REMOTE_AUDIO_BYTES {
                return Err((
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Remote audio exceeds 25MB limit".to_string(),
                ));
            }
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();

        let mut buf = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| {
            (
                StatusCode::BAD_GATEWAY,
                format!("Error reading stream: {e}"),
            )
        })? {
            if buf.len() + chunk.len() > MAX_REMOTE_AUDIO_BYTES {
                return Err((
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Remote audio stream exceeded 25MB limit".to_string(),
                ));
            }
            buf.extend_from_slice(&chunk);
        }

        final_bytes = Some((buf, content_type, current_url.to_string()));
        break;
    }

    let (bytes, content_type, resolved_url) = final_bytes.ok_or_else(|| {
        (
            StatusCode::BAD_GATEWAY,
            "Too many HTTP redirects".to_string(),
        )
    })?;

    let mut filename = current_url
        .path_segments()
        .and_then(|mut s| s.next_back())
        .filter(|s| !s.is_empty())
        .unwrap_or("remote_reference.wav")
        .to_string();

    if looks_like_audio_bytes(&bytes, &content_type) {
        let is_wav = bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE";
        if !is_wav {
            let ext = filename.rsplit('.').next().unwrap_or("bin");
            if let Some(wav) = transcode_bytes_to_wav24k(&bytes, ext).await {
                if !filename.to_ascii_lowercase().ends_with(".wav") {
                    filename = format!("{filename}.wav");
                }
                let size_bytes = wav.len();
                return Ok(FetchAudioUrlResponse {
                    audio_base64: base64_encode(&wav),
                    filename,
                    content_type: "audio/wav".to_string(),
                    size_bytes,
                    source_url: resolved_url,
                    normalized_wav: true,
                });
            }
        }
        let size_bytes = bytes.len();
        return Ok(FetchAudioUrlResponse {
            audio_base64: base64_encode(&bytes),
            filename,
            content_type,
            size_bytes,
            source_url: resolved_url,
            normalized_wav: is_wav,
        });
    }

    // Webpage URL fallback (e.g., online video/post): try yt-dlp on validated public URL
    let wav = extract_audio_with_ytdlp(&resolved_url)
        .await
        .map_err(|detail| (StatusCode::UNPROCESSABLE_ENTITY, detail))?;
    let size_bytes = wav.len();
    Ok(FetchAudioUrlResponse {
        audio_base64: base64_encode(&wav),
        filename: "extracted_remote_voice.wav".to_string(),
        content_type: "audio/wav".to_string(),
        size_bytes,
        source_url: resolved_url,
        normalized_wav: true,
    })
}

/// `POST /v1/voices/fetch-url` — download or extract audio from a public HTTP(S) URL for voice cloning.
pub async fn fetch_reference_url(
    Json(body): Json<FetchAudioUrlRequest>,
) -> Result<Json<FetchAudioUrlResponse>, (StatusCode, Json<ProblemDetails>)> {
    let res = fetch_remote_audio(&body.url)
        .await
        .map_err(|(status, detail)| {
            (
                status,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/url-fetch-failed"
                        .to_string(),
                    title: "Remote Audio Fetch Failed".to_string(),
                    status: status.as_u16(),
                    detail,
                    instance: "/v1/voices/fetch-url".to_string(),
                }),
            )
        })?;
    Ok(Json(res))
}

/// `POST /v1/voices/assess` — evaluate reference audio quality for voice cloning.
pub async fn assess_reference_audio(
    Json(body): Json<AssessAudioRequest>,
) -> Result<Json<VoiceAudioAssessment>, (StatusCode, Json<ProblemDetails>)> {
    if body.audio_base64.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/empty-payload".to_string(),
                title: "Missing Audio Payload".to_string(),
                status: 400,
                detail: "The 'audio_base64' field must not be empty".to_string(),
                instance: "/v1/voices/assess".to_string(),
            }),
        ));
    }

    if body.audio_base64.len() > 35 * 1024 * 1024 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/payload-too-large".to_string(),
                title: "Audio Payload Too Large".to_string(),
                status: 400,
                detail: "Reference audio payload exceeds maximum permitted size (35MB)".to_string(),
                instance: "/v1/voices/assess".to_string(),
            }),
        ));
    }

    let (samples, sample_rate, channels) =
        decode_b64_to_pcm(&body.audio_base64).map_err(|detail| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-audio".to_string(),
                    title: "Invalid Audio Input".to_string(),
                    status: 400,
                    detail,
                    instance: "/v1/voices/assess".to_string(),
                }),
            )
        })?;

    let metrics = AudioAnalyzer::analyze_pcm16(&samples, sample_rate, channels);
    let clipping_detected = metrics.clipping_samples_count > 0;

    let clarity_rating =
        if metrics.snr_estimate_db >= 25.0 && !clipping_detected && metrics.duration_seconds >= 3.0
        {
            "excellent"
        } else if metrics.snr_estimate_db >= 16.0 && metrics.clipping_samples_count < 10 {
            "good"
        } else if metrics.snr_estimate_db >= 10.0 {
            "fair"
        } else {
            "noisy"
        };

    let mut recommendations = Vec::new();
    if metrics.duration_seconds < 3.0 {
        recommendations.push(
            "Audio sample is short (<3s). Provide 5–15 seconds for optimal voice cloning."
                .to_string(),
        );
    } else if metrics.duration_seconds < 7.0 {
        recommendations.push(
            "Clip is brief (<7s). Reading a full 10–18s calibration passage captures broader vowels, consonants, and natural pitch contours."
                .to_string(),
        );
    } else if metrics.duration_seconds > 60.0 {
        recommendations.push(
            "Audio sample is long (>60s). Trim to a focused 10–20 second clean speech segment."
                .to_string(),
        );
    }

    if clipping_detected {
        recommendations.push(
            "Audio clipping detected. Lower your microphone recording gain to avoid harsh distortion."
                .to_string(),
        );
    }

    if metrics.snr_estimate_db < 15.0 && !metrics.is_silent {
        recommendations.push(
            "High room noise floor detected. Use studio high-pass cut and noise gating."
                .to_string(),
        );
    }

    if metrics.is_silent {
        recommendations.push(
            "Audio is completely silent or muted. Check microphone input permissions.".to_string(),
        );
    }

    if recommendations.is_empty() {
        recommendations
            .push("Studio-grade reference audio ready for neural voice cloning.".to_string());
    }

    Ok(Json(VoiceAudioAssessment {
        duration_seconds: metrics.duration_seconds,
        sample_rate: metrics.sample_rate,
        channels: metrics.channels,
        peak_dbfs: metrics.peak_dbfs,
        rms_dbfs: metrics.rms_dbfs,
        snr_estimate_db: metrics.snr_estimate_db,
        clipping_detected,
        is_silent: metrics.is_silent,
        clarity_rating,
        recommendations,
    }))
}

/// Maximum reference payload accepted by the cleaner (same cap as `/v1/voices/assess`).
const MAX_REFERENCE_PAYLOAD_BYTES: usize = 35 * 1024 * 1024;
/// Soft ceiling on boost gain so room tone is never amplified into hiss.
const MAX_CLEAN_BOOST_DB: f32 = 14.0;

#[derive(Debug, Deserialize)]
pub struct CleanReferenceRequest {
    /// Base64 (or data-URI) WAV/PCM reference clip. The original bytes are never mutated.
    pub audio_base64: String,
    /// High-pass rumble cutoff in Hz. Defaults to 80 Hz; `0` disables the filter.
    #[serde(default)]
    pub high_pass_hz: Option<f32>,
    /// Silence-trim threshold in dBFS. Defaults to -45 dBFS.
    #[serde(default)]
    pub trim_threshold_dbfs: Option<f32>,
    /// Padding retained around detected speech when trimming (ms). Defaults to 50 ms.
    #[serde(default)]
    pub padding_ms: Option<u32>,
    /// Target peak in dBFS after normalization. Defaults to -1.0 dBFS.
    #[serde(default)]
    pub target_peak_dbfs: Option<f32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReferenceClipMetrics {
    pub duration_seconds: f64,
    pub sample_rate: u32,
    pub channels: u16,
    pub peak_dbfs: f32,
    pub rms_dbfs: f32,
    pub snr_estimate_db: f32,
    pub clipping_detected: bool,
    pub is_silent: bool,
}

impl ReferenceClipMetrics {
    fn from_pcm(samples: &[i16], sample_rate: u32) -> Self {
        let m = AudioAnalyzer::analyze_pcm16(samples, sample_rate, 1);
        Self {
            duration_seconds: m.duration_seconds,
            sample_rate: m.sample_rate,
            channels: 1,
            peak_dbfs: m.peak_dbfs,
            rms_dbfs: m.rms_dbfs,
            snr_estimate_db: m.snr_estimate_db,
            clipping_detected: m.clipping_samples_count > 0,
            is_silent: m.is_silent,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct CleanReferenceResponse {
    /// Base64-encoded 24 kHz-or-source-rate 16-bit mono WAV of the cleaned clip.
    pub audio_base64: String,
    pub sample_rate: u32,
    pub original_metrics: ReferenceClipMetrics,
    pub cleaned_metrics: ReferenceClipMetrics,
    /// Human-readable summary of the applied stages.
    pub changes: Vec<String>,
    /// Seconds removed from head/tail silence.
    pub trimmed_seconds: f64,
    /// Net peak-normalization gain applied (dB).
    pub gain_db: f32,
    /// True: cleaning is preview-only and the caller decides whether to use it.
    pub original_preserved: bool,
}

/// Apply peak normalization with a bounded upward gain so near-silent room
/// tone is not boosted into audible hiss. Attenuation is always allowed.
fn normalize_peak_limited(samples: &mut [i16], target_peak_dbfs: f32) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let peak_abs = samples.iter().map(|&s| (s as i32).abs()).max().unwrap_or(0);
    if peak_abs < 16 {
        return 0.0;
    }
    let target_linear = 10f32.powf(target_peak_dbfs.clamp(-12.0, -0.1) / 20.0);
    let current_linear = peak_abs as f32 / 32768.0;
    let mut gain = target_linear / current_linear.max(1e-6);
    let max_boost = 10f32.powf(MAX_CLEAN_BOOST_DB / 20.0);
    if gain > max_boost {
        gain = max_boost;
    }
    // Never clip: attenuation is fine, but a boosted sample is clamped.
    let gain_db = 20.0 * gain.log10();
    if (gain - 1.0).abs() < 0.001 {
        return 0.0;
    }
    for sample in samples.iter_mut() {
        let scaled = (*sample as f32 * gain).round();
        if scaled.is_finite() {
            *sample = scaled.clamp(-32768.0, 32767.0) as i16;
        }
    }
    gain_db
}

/// `POST /v1/voices/clean` — preview a cleaned reference clip for cloning.
///
/// Stages: 80 Hz high-pass rumble cut, silence trim with VAD padding, bounded
/// peak normalization and 16-bit mono WAV encoding. This endpoint is
/// non-destructive: it never writes a profile or mutates the submitted clip.
/// The UI keeps the original bytes in memory so the user can A/B preview and
/// restore the original before cloning.
pub async fn clean_reference_audio(
    Json(body): Json<CleanReferenceRequest>,
) -> Result<Json<CleanReferenceResponse>, (StatusCode, Json<ProblemDetails>)> {
    let instance = "/v1/voices/clean";
    if body.audio_base64.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/empty-payload".to_string(),
                title: "Missing Audio Payload".to_string(),
                status: 400,
                detail: "The 'audio_base64' field must not be empty".to_string(),
                instance: instance.to_string(),
            }),
        ));
    }
    if body.audio_base64.len() > MAX_REFERENCE_PAYLOAD_BYTES {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/payload-too-large".to_string(),
                title: "Audio Payload Too Large".to_string(),
                status: 400,
                detail: "Reference audio payload exceeds maximum permitted size (35MB)".to_string(),
                instance: instance.to_string(),
            }),
        ));
    }

    let (mut samples, sample_rate, _channels) =
        decode_b64_to_pcm(&body.audio_base64).map_err(|detail| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-audio".to_string(),
                    title: "Invalid Audio Input".to_string(),
                    status: 400,
                    detail,
                    instance: instance.to_string(),
                }),
            )
        })?;

    if sample_rate == 0 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-audio".to_string(),
                title: "Invalid Audio Input".to_string(),
                status: 400,
                detail: "Audio sample rate cannot be zero".to_string(),
                instance: instance.to_string(),
            }),
        ));
    }

    let original_metrics = ReferenceClipMetrics::from_pcm(&samples, sample_rate);
    if original_metrics.is_silent || samples.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/silent-audio".to_string(),
                title: "Silent Reference Clip".to_string(),
                status: 400,
                detail: "The clip is silent or muted — there is no speech to clean.".to_string(),
                instance: instance.to_string(),
            }),
        ));
    }

    let high_pass_hz = body.high_pass_hz.unwrap_or(80.0);
    if !high_pass_hz.is_finite() || !(0.0..=200.0).contains(&high_pass_hz) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid High-Pass Cutoff".to_string(),
                status: 400,
                detail: "'high_pass_hz' must be between 0 and 200 Hz".to_string(),
                instance: instance.to_string(),
            }),
        ));
    }
    let trim_threshold_dbfs = body.trim_threshold_dbfs.unwrap_or(-45.0);
    if !trim_threshold_dbfs.is_finite() || !(-70.0..=-20.0).contains(&trim_threshold_dbfs) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid Trim Threshold".to_string(),
                status: 400,
                detail: "'trim_threshold_dbfs' must be between -70 and -20 dBFS".to_string(),
                instance: instance.to_string(),
            }),
        ));
    }
    let padding_ms = body.padding_ms.unwrap_or(50).min(500);
    let target_peak_dbfs = body.target_peak_dbfs.unwrap_or(-1.0);
    if !target_peak_dbfs.is_finite() || !(-12.0..=-0.1).contains(&target_peak_dbfs) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Invalid Target Peak".to_string(),
                status: 400,
                detail: "'target_peak_dbfs' must be between -12.0 and -0.1 dBFS".to_string(),
                instance: instance.to_string(),
            }),
        ));
    }

    let mut changes: Vec<String> = Vec::new();

    if high_pass_hz > 0.0 {
        voxforge_audio::ParametricEq::high_pass(&mut samples, sample_rate, high_pass_hz);
        changes.push(format!(
            "Applied {high_pass_hz:.0} Hz high-pass rumble filter"
        ));
    }

    let before_trim = samples.len();
    let trimmed = voxforge_audio::SilenceTrimmer::trim(
        &samples,
        sample_rate,
        trim_threshold_dbfs,
        padding_ms,
    );
    let trimmed_seconds;
    if trimmed.is_empty() {
        // Silence truncation would consume the whole clip; keep the unfiltered
        // speech and let normalization proceed rather than returning nothing.
        trimmed_seconds = 0.0;
        changes.push("Skipped silence trim (no voiced window crossed the threshold)".to_string());
    } else {
        let removed = before_trim.saturating_sub(trimmed.len());
        trimmed_seconds = removed as f64 / sample_rate as f64;
        if removed > 0 {
            changes.push(format!(
                "Trimmed {:.2}s of leading/trailing silence",
                trimmed_seconds
            ));
        }
        samples = trimmed;
    }

    let gain_db = normalize_peak_limited(&mut samples, target_peak_dbfs);
    if gain_db.abs() >= 0.05 {
        changes.push(format!(
            "Peak normalized to {:.1} dBFS ({:+.1} dB)",
            target_peak_dbfs, gain_db
        ));
    }

    let wav_bytes =
        voxforge_audio::WavEncoder::encode_pcm_to_wav_with_precision(&samples, sample_rate, 1, 16)
            .map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/encoding-failure"
                            .to_string(),
                        title: "Audio Encoding Error".to_string(),
                        status: 500,
                        detail: e.to_string(),
                        instance: instance.to_string(),
                    }),
                )
            })?;

    let cleaned_metrics = ReferenceClipMetrics::from_pcm(&samples, sample_rate);
    if changes.is_empty() {
        changes
            .push("Clip was already clean — encoded as standardized 16-bit mono WAV".to_string());
    }

    Ok(Json(CleanReferenceResponse {
        audio_base64: base64_encode(&wav_bytes),
        sample_rate,
        original_metrics,
        cleaned_metrics,
        changes,
        trimmed_seconds,
        gain_db,
        original_preserved: true,
    }))
}

#[derive(Debug, Deserialize)]
pub struct VerifyVoiceRequest {
    /// Base64-encoded reference audio clip (or original sample).
    pub reference_audio_base64: Option<String>,
    /// Base64-encoded synthesized or test audio to compare against.
    pub test_audio_base64: String,
    /// Optional stored voice profile ID to compare against.
    pub voice_profile_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct VoiceVerificationResponse {
    /// Calibrated identity score: a blend of pitch, formant-envelope, and
    /// embedding agreement. 1.0 means the test audio is indistinguishable from
    /// the reference on those three cues.
    pub similarity_score: f32,
    /// Raw cosine similarity of the 512-D acoustic embedding. Reported for
    /// inspection only; on its own it does not separate speakers (see the
    /// calibration note in `verify_voice`).
    pub embedding_similarity: f32,
    pub is_match: bool,
    pub confidence_rating: &'static str,
    pub reference_f0_hz: f32,
    pub test_f0_hz: f32,
    pub pitch_match_percent: f32,
    pub timbre_match_percent: f32,
    pub formant_match_percent: f32,
    pub cadence_match_percent: f32,
    pub overall_biometric_score: f32,
    pub recommendations: Vec<String>,
}

/// Pitch and formant agreement between two acoustic fingerprints, each in
/// `0.0..=1.0`.
///
/// These are the two cues that separate speakers in practice. The embedding
/// cosine is deliberately not part of this: measured on this host it scored an
/// impostor pair (0.993) above a genuine pair (0.989).
fn pitch_and_formant_agreement(
    reference_f0: f32,
    reference_f1: f32,
    reference_f2: f32,
    test_f0: f32,
    test_f1: f32,
    test_f2: f32,
) -> (f32, f32) {
    let pitch = (1.0 - ((reference_f0 - test_f0).abs() / reference_f0.max(50.0))).clamp(0.0, 1.0);
    let f1 = (1.0 - ((reference_f1 - test_f1).abs() / reference_f1.max(100.0))).clamp(0.0, 1.0);
    let f2 = (1.0 - ((reference_f2 - test_f2).abs() / reference_f2.max(200.0))).clamp(0.0, 1.0);
    (pitch, f1 * 0.5 + f2 * 0.5)
}

/// Minimum pitch agreement for an identity match. Genuine pairs measured at
/// 96.8-98.9 %, impostor pairs at 74.7-83.3 %.
const IDENTITY_PITCH_FLOOR: f32 = 0.88;
/// Minimum formant-envelope agreement for an identity match. Genuine pairs
/// measured at 99 %, impostor pairs at 68-77 %.
const IDENTITY_FORMANT_FLOOR: f32 = 0.85;

/// `POST /v1/voices/verify` — evaluate speaker acoustic identity and compute cosine similarity.
pub async fn verify_voice(
    State(state): State<AppState>,
    Json(body): Json<VerifyVoiceRequest>,
) -> Result<Json<VoiceVerificationResponse>, (StatusCode, Json<ProblemDetails>)> {
    if body.test_audio_base64.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/missing-audio".to_string(),
                title: "Missing Test Audio".to_string(),
                status: 400,
                detail: "'test_audio_base64' is required for voice verification".to_string(),
                instance: "/v1/voices/verify".to_string(),
            }),
        ));
    }

    let (test_samples, test_sr, _) =
        decode_b64_to_pcm(&body.test_audio_base64).map_err(|detail| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-audio".to_string(),
                    title: "Invalid Test Audio".to_string(),
                    status: 400,
                    detail,
                    instance: "/v1/voices/verify".to_string(),
                }),
            )
        })?;

    let test_emb = voxforge_engine::Qwen3TtsEngine::extract_speaker_embedding(&test_samples);
    let test_prosody = voxforge_audio::ProsodyMirror::analyze(&test_samples, test_sr);

    // A blank id is not a profile name; treat it as "not supplied" so it can
    // never fuzzy-match. When an id IS supplied it must resolve exactly (by id,
    // or case-insensitively by name): a typo must be a 404, never a biometric
    // verdict for a different speaker.
    let requested_profile_id = body
        .voice_profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (ref_emb, ref_f0, ref_f1, ref_f2, ref_pace) = if let Some(profile_id) = requested_profile_id
    {
        let profile = match state.voice_profiles.get(profile_id).await {
            Some(p) => Some(p),
            None => {
                let list = state.voice_profiles.list().await;
                list.into_iter()
                    .find(|p| p.name.eq_ignore_ascii_case(profile_id))
            }
        };
        let Some(profile) = profile else {
            return Err((
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/profile-not-found"
                        .to_string(),
                    title: "Voice Profile Not Found".to_string(),
                    status: 404,
                    detail: format!("Voice profile '{profile_id}' not found"),
                    instance: "/v1/voices/verify".to_string(),
                }),
            ));
        };

        // Prefer the stored embedding. Otherwise rebuild it from the profile's
        // own reference audio. If neither is available, report that instead of
        // substituting an all-zero vector, which would silently score a
        // confident mismatch (cosine similarity of a zero vector is 0.0).
        let emb = if let Some(e) = profile.embedding.clone().filter(|e| !e.is_empty()) {
            Some(e)
        } else {
            profile
                .reference_audio_base64
                .as_deref()
                .and_then(|b64| decode_b64_to_pcm(b64).ok())
                .map(|(samples, _, _)| {
                    voxforge_engine::Qwen3TtsEngine::extract_speaker_embedding(&samples)
                })
                .or_else(|| {
                    profile.reference_audio_path.as_deref().and_then(|path| {
                        std::fs::read(path)
                            .ok()
                            .and_then(|bytes| {
                                voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(&bytes).ok()
                            })
                            .map(|(samples, _)| {
                                voxforge_engine::Qwen3TtsEngine::extract_speaker_embedding(&samples)
                            })
                    })
                })
        };
        let Some(emb) = emb else {
            return Err((
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/profile-has-no-embedding".to_string(),
                    title: "Profile Has No Speaker Embedding".to_string(),
                    status: 422,
                    detail: format!(
                        "Voice profile '{profile_id}' has no stored embedding and its reference audio is missing or unreadable"
                    ),
                    instance: "/v1/voices/verify".to_string(),
                }),
            ));
        };
        let f0 = profile
            .metadata
            .get("f0_mean_hz")
            .and_then(|s| s.parse().ok())
            .unwrap_or(150.0);
        let f1 = profile
            .metadata
            .get("formant_f1_hz")
            .and_then(|s| s.parse().ok())
            .unwrap_or(500.0);
        let f2 = profile
            .metadata
            .get("formant_f2_hz")
            .and_then(|s| s.parse().ok())
            .unwrap_or(1500.0);
        let pace = profile
            .metadata
            .get("syllable_rate")
            .and_then(|s| s.parse().ok())
            .unwrap_or(4.2);
        (emb, f0, f1, f2, pace)
    } else if let Some(ref ref_b64) = body.reference_audio_base64 {
        let (ref_samples, ref_sr, _) = decode_b64_to_pcm(ref_b64).map_err(|detail| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-audio".to_string(),
                    title: "Invalid Reference Audio".to_string(),
                    status: 400,
                    detail,
                    instance: "/v1/voices/verify".to_string(),
                }),
            )
        })?;
        let emb = voxforge_engine::Qwen3TtsEngine::extract_speaker_embedding(&ref_samples);
        let prosody = voxforge_audio::ProsodyMirror::analyze(&ref_samples, ref_sr);
        (
            emb,
            prosody.f0_mean_hz,
            prosody.formant_f1_hz,
            prosody.formant_f2_hz,
            prosody.syllable_rate,
        )
    } else {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/missing-reference".to_string(),
                title: "Missing Reference Audio or Profile".to_string(),
                status: 400,
                detail: "Provide either 'reference_audio_base64' or 'voice_profile_id'".to_string(),
                instance: "/v1/voices/verify".to_string(),
            }),
        ));
    };

    let embedding_similarity =
        voxforge_engine::Qwen3TtsEngine::compute_cosine_similarity(&ref_emb, &test_emb);

    let (pitch_ratio, formant_ratio) = pitch_and_formant_agreement(
        ref_f0,
        ref_f1,
        ref_f2,
        test_prosody.f0_mean_hz,
        test_prosody.formant_f1_hz,
        test_prosody.formant_f2_hz,
    );
    let pitch_match_percent = (pitch_ratio * 10_000.0).round() / 100.0;
    let formant_match_percent = (formant_ratio * 100.0).round();
    let timbre_match_percent = ((embedding_similarity.clamp(0.0, 1.0)) * 100.0).round();

    let pace_delta = (ref_pace - test_prosody.syllable_rate).abs();
    let cadence_match_percent =
        ((1.0 - (pace_delta / ref_pace.max(1.0))).clamp(0.0, 1.0) * 100.0).round();

    // Calibration note. Measured on this host with two English syntheses per
    // speaker (4 genuine pairs, 8 impostor pairs, one male/female pair):
    //   pitch match      genuine 96.8-98.9 %   impostor 74.7-83.3 %
    //   formant match    genuine 99 %          impostor 68-77 %
    //   embedding cosine genuine 0.989-0.992   impostor 0.966-0.993
    // The embedding cosine does not separate speakers at all here, and cadence
    // is a constant 100 % because the syllable-rate estimate saturates on short
    // clips. So the cosine gets a small correction weight, cadence stays
    // informational, and the verdict is decided by pitch and formant envelope.
    let timbre_ratio = embedding_similarity.clamp(0.0, 1.0);

    let similarity_score =
        (pitch_ratio * 0.50 + formant_ratio * 0.35 + timbre_ratio * 0.15).clamp(0.0, 1.0);
    let overall_biometric_score = (f64::from(similarity_score) * 1000.0).round() as f32 / 10.0;

    // Both thresholds sit between the genuine and impostor distributions above,
    // so a different speaker cannot pass on the strength of one cue alone.
    let is_match = pitch_ratio >= IDENTITY_PITCH_FLOOR && formant_ratio >= IDENTITY_FORMANT_FLOOR;
    let confidence_rating = if !is_match {
        "low"
    } else if pitch_ratio >= 0.92 && formant_ratio >= 0.92 {
        "high"
    } else {
        "medium"
    };

    let mut recommendations = Vec::new();
    if is_match {
        recommendations.push(format!(
            "Speaker identity verified: pitch and formant envelope agree with the reference ({overall_biometric_score:.1}% aggregate agreement)."
        ));
    } else {
        recommendations.push(
            "Acoustic disparity detected between reference identity and generated speech."
                .to_string(),
        );
        if pitch_ratio < 0.88 {
            recommendations.push(format!(
                "Pitch offset needed: target is {ref_f0:.1}Hz vs synthesized {test_f0:.1}Hz.",
                test_f0 = test_prosody.f0_mean_hz
            ));
        }
        if formant_ratio < 0.85 {
            recommendations.push(
                "Formant envelope mismatch: adjust vocal tract resonance parameters.".to_string(),
            );
        }
    }

    Ok(Json(VoiceVerificationResponse {
        similarity_score,
        embedding_similarity,
        is_match,
        confidence_rating,
        reference_f0_hz: ref_f0,
        test_f0_hz: test_prosody.f0_mean_hz,
        pitch_match_percent,
        timbre_match_percent,
        formant_match_percent,
        cadence_match_percent,
        overall_biometric_score,
        recommendations,
    }))
}

// ---------------------------------------------------------------------------
// VoxPersona export via PersonaBundle
// ---------------------------------------------------------------------------

/// `GET /v1/voices/profiles/{id}/export` — export a stored voice profile as a downloadable
/// `.voxpersona` bundle (JSON envelope wrapping the full VoiceProfile + 512-D embedding).
/// Uses the canonical `PersonaBundle` format from `voxforge-engine`.
pub async fn export_profile_as_bundle(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<voxforge_engine::PersonaBundle>, (StatusCode, Json<ProblemDetails>)> {
    let profile = state.voice_profiles.get(&id).await.ok_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/profile-not-found".to_string(),
                title: "Voice Profile Not Found".to_string(),
                status: 404,
                detail: format!("Voice profile '{id}' not found"),
                instance: format!("/v1/voices/profiles/{id}/export"),
            }),
        )
    })?;

    // Inline the reference audio so the bundle is self-contained; a profile
    // cloned from a local path would otherwise export a machine-local path.
    let bundle = voxforge_engine::PersonaBundle::from_profile_embedded(profile).map_err(|e| {
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/persona-export-failed"
                    .to_string(),
                title: "Persona Export Failed".to_string(),
                status: 422,
                detail: format!("Cannot export profile '{id}' as a portable bundle: {e}"),
                instance: format!("/v1/voices/profiles/{id}/export"),
            }),
        )
    })?;

    Ok(Json(bundle))
}

const DOWNLOAD_BASENAME_MAX_CHARS: usize = 100;

fn sanitize_download_basename(raw: &str) -> Option<String> {
    let mut cleaned = String::new();
    let mut last_was_space = false;
    for ch in raw.chars() {
        let safe = if ch.is_control()
            || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            ' '
        } else {
            ch
        };
        if safe.is_whitespace() {
            if !cleaned.is_empty() && !last_was_space {
                cleaned.push(' ');
                last_was_space = true;
            }
        } else {
            cleaned.push(safe);
            last_was_space = false;
        }
    }
    let trimmed = cleaned.trim_matches(|c: char| c.is_whitespace() || c == '.');
    let bounded: String = trimmed.chars().take(DOWNLOAD_BASENAME_MAX_CHARS).collect();
    let bounded = bounded.trim_matches(|c: char| c.is_whitespace() || c == '.');
    if bounded.is_empty() {
        return None;
    }
    const WINDOWS_RESERVED: &[&str] = &[
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if WINDOWS_RESERVED
        .iter()
        .any(|reserved| bounded.eq_ignore_ascii_case(reserved))
    {
        return Some(format!("{bounded}-voice"));
    }
    Some(bounded.to_string())
}

fn ascii_download_fallback(base: &str) -> Option<String> {
    let mut fallback = String::new();
    for ch in base.chars() {
        if ch.is_ascii() && !ch.is_ascii_control() && !matches!(ch, '"' | '\\' | ';') {
            fallback.push(ch);
        } else if !fallback.ends_with('_') {
            fallback.push('_');
        }
    }
    let trimmed = fallback.trim_matches(|c: char| c == '_' || c == ' ' || c == '.');
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn percent_encode_rfc5987(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        let attr_char = byte.is_ascii_alphanumeric()
            || matches!(
                *byte,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            );
        if attr_char {
            encoded.push(*byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

fn voxpack_content_disposition(display_name: &str, fallback_id: &str) -> String {
    let suffix = voxforge_core::voxpack::VOICE_PACK_SUFFIX;
    let display_base =
        sanitize_download_basename(display_name).unwrap_or_else(|| fallback_id.to_string());
    let ascii_base = ascii_download_fallback(&display_base)
        .or_else(|| ascii_download_fallback(fallback_id))
        .unwrap_or_else(|| "voxforge-voice".to_string());
    let mut value = format!("attachment; filename=\"{ascii_base}{suffix}\"");
    if display_base != ascii_base {
        value.push_str(&format!(
            "; filename*=UTF-8''{}{}",
            percent_encode_rfc5987(&display_base),
            suffix
        ));
    }
    value
}

/// `POST /v1/voices/profiles/{id}/voxpack` — bake and export a portable
/// `.voxpack` (Pocket TTS Multilingual streaming state + manifest) for a stored
/// voice profile. The reference audio is passed exactly as it is embedded in a
/// `.voxpersona` export so the pack's `reference_sha256` stays bound to the
/// same normalized reference WAV bytes.
pub async fn bake_profile_voxpack(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::response::Response, (StatusCode, Json<ProblemDetails>)> {
    use axum::http::{header, HeaderValue};
    use axum::response::IntoResponse;

    let instance = format!("/v1/voices/profiles/{id}/voxpack");
    let problem = |status: StatusCode, title: &str, detail: String| {
        (
            status,
            Json(ProblemDetails {
                problem_type: format!(
                    "https://www.voxforge.run.place/errors/{}",
                    title.to_lowercase().replace(' ', "-")
                ),
                title: title.to_string(),
                status: status.as_u16(),
                detail,
                instance: instance.clone(),
            }),
        )
    };

    let profile = state.voice_profiles.get(&id).await.ok_or_else(|| {
        problem(
            StatusCode::NOT_FOUND,
            "Voice Profile Not Found",
            format!("Voice profile '{id}' not found"),
        )
    })?;

    let safe_id = voxforge_engine::VoiceProfileStore::sanitize_id(&id).ok_or_else(|| {
        problem(
            StatusCode::BAD_REQUEST,
            "Invalid Voice Profile Id",
            format!("Voice profile id '{id}' cannot be used for a portable export"),
        )
    })?;
    let content_disposition = voxpack_content_disposition(&profile.name, &safe_id);

    let bundle = voxforge_engine::PersonaBundle::from_profile_embedded(profile).map_err(|e| {
        problem(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Voice Pack Bake Failed",
            format!("Cannot bake profile '{id}' into a .voxpack: {e}"),
        )
    })?;
    let reference_audio = bundle
        .profile
        .reference_audio_base64
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            problem(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Voice Pack Bake Failed",
                format!("Voice profile '{id}' has no reference audio to bake"),
            )
        })?
        .to_string();

    let asset_paths = state
        .model_catalog
        .pocket_multilingual_assets()
        .ok_or_else(|| {
            problem(
                StatusCode::CONFLICT,
                "Pocket TTS Multilingual Not Installed",
                format!(
                    "Install the pinned '{}' model (config.yaml, model.safetensors, tokenizer.model) before baking a .voxpack",
                    voxforge_core::voxpack::POCKET_MULTILINGUAL_ENGINE_ID
                ),
            )
        })?;
    let assets = voxforge_engine::PocketBakeAssets::new(
        asset_paths.config_path,
        asset_paths.weights_path,
        asset_paths.tokenizer_path,
    );
    let created_by = Some("voxforge");
    let created_at = Some(chrono::Utc::now().to_rfc3339());

    let _sidecar_lease = crate::sidecar_supervisor::begin_request_lease();
    let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
    let baked = voxforge_engine::bake_pocket_voice_state(
        &reference_audio,
        &assets,
        created_by,
        created_at.as_deref(),
        state.sidecar_autodetect,
    )
    .await
    .map_err(|e| match e {
        voxforge_engine::PocketBakeError::SidecarOffline => problem(
            StatusCode::SERVICE_UNAVAILABLE,
            "Neural Sidecar Offline",
            e.to_string(),
        ),
        voxforge_engine::PocketBakeError::SidecarFailed {
            message,
            timed_out,
            status,
        } => {
            if timed_out {
                problem(
                    StatusCode::GATEWAY_TIMEOUT,
                    "Voice Pack Bake Timed Out",
                    message,
                )
            } else if status == Some(400) {
                problem(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "Voice Pack Bake Rejected",
                    message,
                )
            } else {
                problem(StatusCode::BAD_GATEWAY, "Voice Pack Bake Failed", message)
            }
        }
        voxforge_engine::PocketBakeError::InvalidAssets(message) => problem(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Voice Pack Bake Rejected",
            message,
        ),
        voxforge_engine::PocketBakeError::InvalidPack(err) => problem(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Voice Pack Bake Rejected",
            err.to_string(),
        ),
    })?;

    let output_dir = crate::routes::setup::active_data_dir().join("voice_packs");
    let output_path = output_dir.join(format!("{safe_id}.voxpack"));
    let state_bytes = baked.state_bytes.clone();
    let reference_sha = baked.reference_sha256.clone();
    let created_by_owned = created_by.map(ToString::to_string);
    let created_at_owned = created_at.clone();
    let write_path = output_path.clone();
    let (manifest, pack) = tokio::task::spawn_blocking(move || {
        voxforge_core::voxpack::write_voice_pack_atomic(
            &write_path,
            &state_bytes,
            &reference_sha,
            created_by_owned.as_deref(),
            created_at_owned.as_deref(),
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| {
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Voice Pack Write Failed",
            format!("Voice pack write task failed: {e}"),
        )
    })?
    .map_err(|e| {
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Voice Pack Write Failed",
            e,
        )
    })?;

    let pack_sha = voxforge_core::voxpack::sha256_hex(&pack);
    let mut response = pack.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(value) = HeaderValue::from_str(&content_disposition) {
        headers.insert(header::CONTENT_DISPOSITION, value);
    }
    for (name, value) in [
        ("x-voxforge-voxpack-sha256", pack_sha.as_str()),
        (
            "x-voxforge-reference-sha256",
            manifest.reference_sha256.as_str(),
        ),
        ("x-voxforge-state-sha256", manifest.state.sha256.as_str()),
    ] {
        if let Ok(value) = HeaderValue::from_str(value) {
            headers.insert(name, value);
        }
    }
    if let Ok(value) = HeaderValue::from_str(&manifest.state.size_bytes.to_string()) {
        headers.insert("x-voxforge-state-size-bytes", value);
    }
    if let Ok(value) = HeaderValue::from_str(&manifest.state.tensor_count.to_string()) {
        headers.insert("x-voxforge-tensor-count", value);
    }
    if let Ok(value) = HeaderValue::from_str(&baked.state_info.sequence_length.to_string()) {
        headers.insert("x-voxforge-sequence-length", value);
    }
    if let Ok(value) = HeaderValue::from_str(&baked.normalized_reference_wav.len().to_string()) {
        headers.insert("x-voxforge-normalized-reference-bytes", value);
    }
    Ok(response)
}

/// `POST /v1/voices/profiles/compare` — compute embedding cosine similarity between two profiles.
#[derive(Debug, Deserialize)]
pub struct CompareProfilesRequest {
    pub profile_id_a: String,
    pub profile_id_b: String,
}

#[derive(Debug, Serialize)]
pub struct ProfileComparisonResponse {
    pub profile_id_a: String,
    pub profile_id_b: String,
    /// Raw embedding cosine. Reported for inspection; it does not decide the
    /// verdict (an impostor pair measured higher than a genuine pair).
    pub cosine_similarity: f32,
    /// `None` when a profile carries no acoustic metadata to compare.
    pub pitch_match_percent: Option<f32>,
    pub formant_match_percent: Option<f32>,
    pub is_same_speaker: bool,
    pub confidence: &'static str,
    /// Which evidence produced the verdict: `pitch_and_formants` or
    /// `profile_metadata_missing`.
    pub basis: &'static str,
}

/// `POST /v1/voices/profiles/compare` — compare two stored voice profiles by embedding cosine similarity.
pub async fn compare_profiles(
    State(state): State<AppState>,
    Json(body): Json<CompareProfilesRequest>,
) -> Result<Json<ProfileComparisonResponse>, (StatusCode, Json<ProblemDetails>)> {
    let profile_a = state
        .voice_profiles
        .get(&body.profile_id_a)
        .await
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/profile-not-found"
                        .to_string(),
                    title: "Profile A Not Found".to_string(),
                    status: 404,
                    detail: format!("Voice profile '{}' not found", body.profile_id_a),
                    instance: "/v1/voices/profiles/compare".to_string(),
                }),
            )
        })?;

    let profile_b = state
        .voice_profiles
        .get(&body.profile_id_b)
        .await
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/profile-not-found"
                        .to_string(),
                    title: "Profile B Not Found".to_string(),
                    status: 404,
                    detail: format!("Voice profile '{}' not found", body.profile_id_b),
                    instance: "/v1/voices/profiles/compare".to_string(),
                }),
            )
        })?;

    let emb_a = profile_a.embedding.as_deref().unwrap_or(&[]);
    let emb_b = profile_b.embedding.as_deref().unwrap_or(&[]);

    if emb_a.is_empty() || emb_b.is_empty() {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/missing-embedding".to_string(),
                title: "Missing Speaker Embedding".to_string(),
                status: 422,
                detail: "One or both profiles lack an acoustic feature vector".to_string(),
                instance: "/v1/voices/profiles/compare".to_string(),
            }),
        ));
    }

    let cosine_similarity =
        voxforge_engine::Qwen3TtsEngine::compute_cosine_similarity(emb_a, emb_b);

    // The same calibration problem as `verify_voice`: the embedding cosine is
    // high between different speakers too, so the verdict comes from the pitch
    // and formant envelope stored alongside each profile. A profile without
    // acoustic metadata is reported as such instead of being guessed at.
    let fingerprint = |profile: &VoiceProfile| {
        let read = |key: &str| {
            profile
                .metadata
                .get(key)
                .and_then(|value| value.parse::<f32>().ok())
        };
        match (
            read("f0_mean_hz"),
            read("formant_f1_hz"),
            read("formant_f2_hz"),
        ) {
            (Some(f0), Some(f1), Some(f2)) => Some((f0, f1, f2)),
            _ => None,
        }
    };

    let (is_same_speaker, pitch_match_percent, formant_match_percent, confidence, basis) =
        match (fingerprint(&profile_a), fingerprint(&profile_b)) {
            (Some((a_f0, a_f1, a_f2)), Some((b_f0, b_f1, b_f2))) => {
                let (pitch, formant) =
                    pitch_and_formant_agreement(a_f0, a_f1, a_f2, b_f0, b_f1, b_f2);
                let same = pitch >= IDENTITY_PITCH_FLOOR && formant >= IDENTITY_FORMANT_FLOOR;
                let confidence = if !same {
                    "low"
                } else if pitch >= 0.92 && formant >= 0.92 {
                    "high"
                } else {
                    "medium"
                };
                (
                    same,
                    Some((pitch * 10_000.0).round() / 100.0),
                    Some((formant * 100.0).round()),
                    confidence,
                    "pitch_and_formants",
                )
            }
            _ => (false, None, None, "low", "profile_metadata_missing"),
        };

    Ok(Json(ProfileComparisonResponse {
        profile_id_a: body.profile_id_a,
        profile_id_b: body.profile_id_b,
        cosine_similarity,
        pitch_match_percent,
        formant_match_percent,
        is_same_speaker,
        confidence,
        basis,
    }))
}

/// Request payload to blend two voice profiles into a new hybrid profile.
#[derive(Debug, Deserialize)]
pub struct BlendProfilesRequest {
    pub name: String,
    pub profile_id_a: String,
    pub profile_id_b: String,
    /// Blend weight for profile B (0.0 to 1.0).
    /// 0.0 = 100% profile A, 1.0 = 100% profile B, 0.5 = 50/50 balanced blend.
    #[serde(default = "default_blend_weight")]
    pub weight_b: f32,
    #[serde(default)]
    pub description: Option<String>,
}

fn default_blend_weight() -> f32 {
    0.5
}

#[derive(Debug, Serialize)]
pub struct BlendProfilesResponse {
    pub blended_profile: VoiceProfile,
    pub interpolation_weight_b: f32,
    pub cosine_similarity_to_a: f32,
    pub cosine_similarity_to_b: f32,
}

/// `POST /v1/voices/profiles/blend` — interpolate two stored voice profiles into a new hybrid persona.
pub async fn blend_profiles(
    State(state): State<AppState>,
    Json(body): Json<BlendProfilesRequest>,
) -> Result<Json<BlendProfilesResponse>, (StatusCode, Json<ProblemDetails>)> {
    if body.name.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Missing Voice Name".to_string(),
                status: 400,
                detail: "The 'name' field cannot be empty".to_string(),
                instance: "/v1/voices/profiles/blend".to_string(),
            }),
        ));
    }

    if body.name.len() > 128 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Voice Name Too Long".to_string(),
                status: 400,
                detail: "The 'name' field cannot exceed 128 characters".to_string(),
                instance: "/v1/voices/profiles/blend".to_string(),
            }),
        ));
    }

    let w_b = if body.weight_b.is_finite() {
        body.weight_b.clamp(0.0, 1.0)
    } else {
        0.5
    };
    let w_a = 1.0 - w_b;

    let profile_a = state
        .voice_profiles
        .get(&body.profile_id_a)
        .await
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/profile-not-found"
                        .to_string(),
                    title: "Profile A Not Found".to_string(),
                    status: 404,
                    detail: format!("Voice profile '{}' not found", body.profile_id_a),
                    instance: "/v1/voices/profiles/blend".to_string(),
                }),
            )
        })?;

    let profile_b = state
        .voice_profiles
        .get(&body.profile_id_b)
        .await
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/profile-not-found"
                        .to_string(),
                    title: "Profile B Not Found".to_string(),
                    status: 404,
                    detail: format!("Voice profile '{}' not found", body.profile_id_b),
                    instance: "/v1/voices/profiles/blend".to_string(),
                }),
            )
        })?;

    let emb_a = profile_a.embedding.as_deref().unwrap_or(&[]);
    let emb_b = profile_b.embedding.as_deref().unwrap_or(&[]);

    if emb_a.is_empty() || emb_b.is_empty() || emb_a.len() != emb_b.len() {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/missing-embedding".to_string(),
                title: "Incompatible Speaker Embeddings".to_string(),
                status: 422,
                detail:
                    "Both profiles must contain non-empty, matching-dimension acoustic feature vectors"
                        .to_string(),
                instance: "/v1/voices/profiles/blend".to_string(),
            }),
        ));
    }

    // Spherical linear / normalized linear interpolation of acoustic feature vectors
    let mut blended_emb = Vec::with_capacity(emb_a.len());
    let mut sum_sq = 0.0f32;
    for i in 0..emb_a.len() {
        let val = w_a * emb_a[i] + w_b * emb_b[i];
        blended_emb.push(val);
        sum_sq += val * val;
    }
    let norm = sum_sq.sqrt().max(1e-12);
    for val in &mut blended_emb {
        *val /= norm;
    }

    let cosine_similarity_to_a =
        voxforge_engine::Qwen3TtsEngine::compute_cosine_similarity(&blended_emb, emb_a);
    let cosine_similarity_to_b =
        voxforge_engine::Qwen3TtsEngine::compute_cosine_similarity(&blended_emb, emb_b);

    // Interpolate acoustic metadata (F0, formants, syllable rate, jitter, shimmer)
    let mut metadata = HashMap::new();
    metadata.insert("engine".to_string(), "qwen3-tts".to_string());
    let source_is_neural = |p: &voxforge_core::models::VoiceProfile| {
        p.metadata.get("zero_shot").map(String::as_str) == Some("true")
            || p.metadata.get("cloning_mode").map(String::as_str) == Some("neural-sidecar")
    };
    if source_is_neural(&profile_a) || source_is_neural(&profile_b) {
        metadata.insert("zero_shot".to_string(), "true".to_string());
    } else {
        metadata.insert("zero_shot".to_string(), "false".to_string());
    }
    metadata.insert("blended".to_string(), "true".to_string());
    metadata.insert(
        "blended_from".to_string(),
        format!("{}:{:.2},{}:{:.2}", profile_a.id, w_a, profile_b.id, w_b),
    );

    let interp_num = |key: &str, def: f32, prec: usize| -> String {
        let va = profile_a
            .metadata
            .get(key)
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(def);
        let vb = profile_b
            .metadata
            .get(key)
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(def);
        format!("{:.*}", prec, w_a * va + w_b * vb)
    };

    metadata.insert("f0_mean_hz".to_string(), interp_num("f0_mean_hz", 150.0, 1));
    metadata.insert(
        "f0_std_semitones".to_string(),
        interp_num("f0_std_semitones", 2.5, 2),
    );
    metadata.insert(
        "formant_f1_hz".to_string(),
        interp_num("formant_f1_hz", 500.0, 1),
    );
    metadata.insert(
        "formant_f2_hz".to_string(),
        interp_num("formant_f2_hz", 1500.0, 1),
    );
    metadata.insert(
        "formant_f3_hz".to_string(),
        interp_num("formant_f3_hz", 2500.0, 1),
    );
    metadata.insert(
        "syllable_rate".to_string(),
        interp_num("syllable_rate", 4.2, 2),
    );
    metadata.insert(
        "spectral_tilt_db".to_string(),
        interp_num("spectral_tilt_db", -6.0, 2),
    );
    metadata.insert(
        "voicing_ratio".to_string(),
        interp_num("voicing_ratio", 0.85, 3),
    );
    metadata.insert("hnr_db".to_string(), interp_num("hnr_db", 18.0, 2));

    let blended_profile = VoiceProfile {
        id: format!("qwen3-blended-{}", uuid::Uuid::new_v4()),
        name: body.name.trim().to_string(),
        engine_id: "qwen3-tts".to_string(),
        language: if w_a >= 0.5 {
            profile_a.language.clone()
        } else {
            profile_b.language.clone()
        },
        gender: if w_a >= 0.5 {
            profile_a.gender
        } else {
            profile_b.gender
        },
        description: body.description.or_else(|| {
            Some(format!(
                "Acoustic blend of '{}' ({:.0}%) and '{}' ({:.0}%)",
                profile_a.name,
                w_a * 100.0,
                profile_b.name,
                w_b * 100.0
            ))
        }),
        reference_audio_path: None,
        reference_audio_base64: profile_a.reference_audio_base64.clone(),
        reference_transcript: None,
        embedding: Some(blended_emb),
        clone_capabilities: Some(vec![
            "cross_lingual".to_string(),
            "reference-conditioned".to_string(),
            "blended".to_string(),
        ]),
        similarity_score: Some(cosine_similarity_to_a.min(cosine_similarity_to_b)),
        sample_count: (profile_a.sample_count + profile_b.sample_count).max(2),
        version: 1,
        metadata,
        created_at: chrono::Utc::now(),
        refined_at: None,
    };

    state.voice_profiles.insert(blended_profile.clone()).await;

    Ok(Json(BlendProfilesResponse {
        blended_profile: blended_profile.without_reference_audio(),
        interpolation_weight_b: w_b,
        cosine_similarity_to_a,
        cosine_similarity_to_b,
    }))
}

#[derive(Debug, Deserialize)]
pub struct CheckAudioRequest {
    pub audio_base64: String,
}

/// `POST /v1/audio/check` — scan audio for signal anomalies (clipping, silence gaps, volume jumps, DC offset).
pub async fn check_audio_signal(
    Json(body): Json<CheckAudioRequest>,
) -> Result<Json<voxforge_audio::AudioSignalReport>, (StatusCode, Json<ProblemDetails>)> {
    if body.audio_base64.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/empty-payload".to_string(),
                title: "Missing Audio Payload".to_string(),
                status: 400,
                detail: "The 'audio_base64' field must not be empty".to_string(),
                instance: "/v1/audio/check".to_string(),
            }),
        ));
    }

    if body.audio_base64.len() > 35 * 1024 * 1024 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/payload-too-large".to_string(),
                title: "Audio Payload Too Large".to_string(),
                status: 400,
                detail: "Audio payload exceeds maximum permitted size (35MB)".to_string(),
                instance: "/v1/audio/check".to_string(),
            }),
        ));
    }

    let (samples, sample_rate, channels) =
        decode_b64_to_pcm(&body.audio_base64).map_err(|detail| {
            (
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-audio".to_string(),
                    title: "Invalid Audio Input".to_string(),
                    status: 400,
                    detail,
                    instance: "/v1/audio/check".to_string(),
                }),
            )
        })?;

    let report =
        voxforge_audio::AudioAnalyzer::check_signal_anomalies(&samples, sample_rate, channels);
    Ok(Json(report))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;

    fn b64_encode(data: &[u8]) -> String {
        const CHARSET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut result = String::new();
        let mut i = 0;
        while i < data.len() {
            let b0 = data[i] as u32;
            let b1 = if i + 1 < data.len() {
                data[i + 1] as u32
            } else {
                0
            };
            let b2 = if i + 2 < data.len() {
                data[i + 2] as u32
            } else {
                0
            };
            let triple = (b0 << 16) | (b1 << 8) | b2;

            result.push(CHARSET[((triple >> 18) & 0x3F) as usize] as char);
            result.push(CHARSET[((triple >> 12) & 0x3F) as usize] as char);
            if i + 1 < data.len() {
                result.push(CHARSET[((triple >> 6) & 0x3F) as usize] as char);
            } else {
                result.push('=');
            }
            if i + 2 < data.len() {
                result.push(CHARSET[(triple & 0x3F) as usize] as char);
            } else {
                result.push('=');
            }
            i += 3;
        }
        result
    }

    fn test_state() -> AppState {
        let registry = std::sync::Arc::new(voxforge_engine::EngineRegistry::new());
        let store = std::sync::Arc::new(voxforge_core::store::memory::MemoryStore::new());
        let hardware = voxforge_hardware::HardwareProbe::probe();
        AppState::new(registry, store, hardware, None)
    }

    #[test]
    fn test_voxpack_content_disposition_uses_display_name() {
        assert_eq!(
            voxpack_content_disposition("tstclone222", "qwen3-cloned-bde25465"),
            "attachment; filename=\"tstclone222.voxpack\""
        );
        assert_eq!(
            voxpack_content_disposition("  My: Voice / Clone?  ", "qwen3-cloned-bde25465"),
            "attachment; filename=\"My Voice Clone.voxpack\""
        );
        assert_eq!(
            voxpack_content_disposition("CON", "fallback"),
            "attachment; filename=\"CON-voice.voxpack\""
        );
        assert_eq!(
            voxpack_content_disposition("", "qwen3-cloned-bde25465"),
            "attachment; filename=\"qwen3-cloned-bde25465.voxpack\""
        );
        let unicode = voxpack_content_disposition("പുതിയ ശബ്ദം", "fallback");
        assert_eq!(
            unicode,
            "attachment; filename=\"fallback.voxpack\"; filename*=UTF-8''%E0%B4%AA%E0%B5%81%E0%B4%A4%E0%B4%BF%E0%B4%AF%20%E0%B4%B6%E0%B4%AC%E0%B5%8D%E0%B4%A6%E0%B4%82.voxpack"
        );
    }

    #[tokio::test]
    async fn test_profile_responses_omit_reference_audio_but_the_store_keeps_it() {
        let state = test_state();
        let mut metadata = HashMap::new();
        metadata.insert("f0_mean_hz".to_string(), "140.0".to_string());
        let profile = VoiceProfile {
            id: "payload-probe".to_string(),
            name: "Payload Probe".to_string(),
            engine_id: "qwen3-tts".to_string(),
            language: "en-US".to_string(),
            gender: None,
            description: None,
            reference_audio_path: None,
            reference_audio_base64: Some("QUJDREVG".to_string()),
            reference_transcript: None,
            embedding: Some(vec![0.1; 512]),
            clone_capabilities: None,
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata,
            created_at: chrono::Utc::now(),
            refined_at: None,
        };
        state.voice_profiles.insert(profile.clone()).await;

        let listed = list_profiles(State(state.clone())).await.0;
        assert!(
            listed
                .profiles
                .iter()
                .all(|p| p.reference_audio_base64.is_none()),
            "list response must not ship the reference audio"
        );

        let single = get_profile(State(state.clone()), Path(profile.id.clone()))
            .await
            .expect("profile exists")
            .0;
        assert!(single.reference_audio_base64.is_none());
        assert_eq!(single.id, profile.id);

        // The stored copy still has the bytes: refinement and re-embedding need them.
        let stored = state
            .voice_profiles
            .get(&profile.id)
            .await
            .expect("profile still stored");
        assert_eq!(stored.reference_audio_base64.as_deref(), Some("QUJDREVG"));
    }

    #[tokio::test]
    async fn test_verify_voice_empty_test_audio_rejected() {
        let state = test_state();
        let req = VerifyVoiceRequest {
            reference_audio_base64: Some("dGVzdA==".to_string()),
            test_audio_base64: "   ".to_string(),
            voice_profile_id: None,
        };
        let err = verify_voice(State(state), Json(req)).await.unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
        assert_eq!(err.1 .0.title, "Missing Test Audio");
    }

    #[tokio::test]
    async fn test_verify_voice_missing_reference_rejected() {
        let state = test_state();
        let pcm: Vec<i16> = (0..4800).map(|i| ((i % 80) * 100) as i16).collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
        let b64 = b64_encode(&wav);

        let req = VerifyVoiceRequest {
            reference_audio_base64: None,
            test_audio_base64: b64,
            voice_profile_id: None,
        };
        let err = verify_voice(State(state), Json(req)).await.unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
        assert_eq!(err.1 .0.title, "Missing Reference Audio or Profile");
    }

    #[tokio::test]
    async fn test_verify_voice_identical_audio_matches_with_high_confidence() {
        let state = test_state();
        // 140Hz tone with formants
        let pcm: Vec<i16> = (0..9600)
            .map(|i| {
                let t = i as f32 / 24000.0;
                let s = (2.0 * std::f32::consts::PI * 140.0 * t).sin() * 12000.0
                    + (2.0 * std::f32::consts::PI * 500.0 * t).sin() * 4000.0;
                s.round() as i16
            })
            .collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
        let b64 = b64_encode(&wav);

        let req = VerifyVoiceRequest {
            reference_audio_base64: Some(b64.clone()),
            test_audio_base64: b64,
            voice_profile_id: None,
        };
        let res = verify_voice(State(state), Json(req))
            .await
            .expect("Verification must succeed");
        assert!(res.0.is_match);
        assert_eq!(res.0.confidence_rating, "high");
        assert!(res.0.similarity_score > 0.95);
        assert!(res.0.overall_biometric_score > 90.0);
    }

    /// A deterministic speech-like signal: a harmonic stack shaped by two
    /// formant peaks and amplitude-modulated at 4 Hz.
    fn synthesized_voice(f0: f32, formant_f1: f32, formant_f2: f32) -> String {
        let sr = 24000.0f32;
        let pcm: Vec<i16> = (0..28800)
            .map(|i| {
                let t = i as f32 / sr;
                let mut sample = 0.0f32;
                let mut harmonic = 1.0f32;
                while harmonic * f0 < 4000.0 {
                    let freq = harmonic * f0;
                    let mut gain = 0.05f32;
                    for (center, width, amp) in
                        [(formant_f1, 90.0f32, 1.0f32), (formant_f2, 110.0, 0.7)]
                    {
                        gain += amp * (-((freq - center).powi(2)) / (2.0 * width * width)).exp();
                    }
                    sample += gain * (2.0 * std::f32::consts::PI * freq * t + harmonic * 0.7).sin();
                    harmonic += 1.0;
                }
                let envelope = 0.55 + 0.45 * (2.0 * std::f32::consts::PI * 4.0 * t).sin().abs();
                (sample * envelope * 1800.0)
                    .round()
                    .clamp(-32768.0, 32767.0) as i16
            })
            .collect();
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
        b64_encode(&wav)
    }

    #[tokio::test]
    async fn test_verify_voice_accepts_the_same_speaker_and_rejects_another() {
        let state = test_state();

        // Two "takes" of one speaker, then a second speaker an octave-ish away.
        let reference = synthesized_voice(140.0, 700.0, 1220.0);
        let same_speaker = synthesized_voice(141.0, 705.0, 1215.0);
        let other_speaker = synthesized_voice(205.0, 850.0, 1650.0);

        let verify = |reference_audio: String, test_audio: String| {
            let req = VerifyVoiceRequest {
                reference_audio_base64: Some(reference_audio),
                test_audio_base64: test_audio,
                voice_profile_id: None,
            };
            verify_voice(State(state.clone()), Json(req))
        };

        let same = verify(reference.clone(), same_speaker)
            .await
            .expect("same-speaker verification must succeed");
        assert!(same.0.is_match, "genuine pair was rejected: {:?}", same.0);
        assert!(
            same.0.similarity_score > 0.95,
            "genuine similarity regressed: {}",
            same.0.similarity_score
        );

        // Regression guard: the embedding cosine between these two clips is
        // ~0.96, which the old rule accepted as a "medium confidence" match.
        let other = verify(reference, other_speaker)
            .await
            .expect("different-speaker verification must succeed");
        assert!(
            !other.0.is_match,
            "a different speaker was accepted: similarity={} pitch={} formant={}",
            other.0.similarity_score, other.0.pitch_match_percent, other.0.formant_match_percent
        );
        assert_eq!(other.0.confidence_rating, "low");
        assert!(
            other.0.similarity_score < 0.88,
            "impostor similarity is too high: {}",
            other.0.similarity_score
        );
        assert!(
            other.0.embedding_similarity > 0.9,
            "this case is only meaningful while the raw cosine stays high: {}",
            other.0.embedding_similarity
        );
    }

    #[tokio::test]
    async fn test_blend_profiles_endpoint() {
        let state = test_state();
        let mut meta_a = HashMap::new();
        meta_a.insert("f0_mean_hz".to_string(), "130.0".to_string());
        meta_a.insert("formant_f1_hz".to_string(), "480.0".to_string());
        let profile_a = VoiceProfile {
            id: "speaker-a".to_string(),
            name: "Speaker A".to_string(),
            engine_id: "qwen3-tts".to_string(),
            language: "en-US".to_string(),
            gender: Some(voxforge_core::models::Gender::Male),
            description: None,
            reference_audio_path: None,
            reference_audio_base64: None,
            reference_transcript: None,
            embedding: Some(vec![1.0; 512]),
            clone_capabilities: None,
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata: meta_a,
            created_at: chrono::Utc::now(),
            refined_at: None,
        };
        state.voice_profiles.insert(profile_a.clone()).await;

        let mut meta_b = HashMap::new();
        meta_b.insert("f0_mean_hz".to_string(), "210.0".to_string());
        meta_b.insert("formant_f1_hz".to_string(), "550.0".to_string());
        let profile_b = VoiceProfile {
            id: "speaker-b".to_string(),
            name: "Speaker B".to_string(),
            engine_id: "qwen3-tts".to_string(),
            language: "en-US".to_string(),
            gender: Some(voxforge_core::models::Gender::Female),
            description: None,
            reference_audio_path: None,
            reference_audio_base64: None,
            reference_transcript: None,
            embedding: Some(vec![0.8; 512]),
            clone_capabilities: None,
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata: meta_b,
            created_at: chrono::Utc::now(),
            refined_at: None,
        };
        state.voice_profiles.insert(profile_b.clone()).await;

        let blend_req = BlendProfilesRequest {
            name: "Speaker A+B Blend".to_string(),
            profile_id_a: profile_a.id.clone(),
            profile_id_b: profile_b.id.clone(),
            weight_b: 0.5,
            description: Some("Hybrid test blend".to_string()),
        };
        let blend_res = blend_profiles(State(state.clone()), Json(blend_req))
            .await
            .unwrap()
            .0;
        assert_eq!(blend_res.blended_profile.name, "Speaker A+B Blend");
        assert_eq!(blend_res.interpolation_weight_b, 0.5);
        assert!(blend_res.cosine_similarity_to_a > 0.95);
        assert!(blend_res.cosine_similarity_to_b > 0.95);
        assert!(blend_res.blended_profile.embedding.is_some());
        assert_eq!(
            blend_res.blended_profile.metadata.get("blended").unwrap(),
            "true"
        );
        let blended_f0: f32 = blend_res
            .blended_profile
            .metadata
            .get("f0_mean_hz")
            .unwrap()
            .parse()
            .unwrap();
        assert!((blended_f0 - 170.0).abs() < 1.0);
    }

    /// Builds a stored profile carrying an acoustic fingerprint and an embedding
    /// that is nearly parallel to every other profile's, which is exactly the
    /// case the old cosine-only rule misjudged.
    fn fingerprint_profile(
        id: &str,
        f0: Option<f32>,
        f1: f32,
        f2: f32,
        embedding_head: f32,
    ) -> VoiceProfile {
        let mut metadata = HashMap::new();
        if let Some(f0) = f0 {
            metadata.insert("f0_mean_hz".to_string(), f0.to_string());
            metadata.insert("formant_f1_hz".to_string(), f1.to_string());
            metadata.insert("formant_f2_hz".to_string(), f2.to_string());
        }
        let mut embedding = vec![1.0f32; 512];
        embedding[0] = embedding_head;
        VoiceProfile {
            id: id.to_string(),
            name: id.to_string(),
            engine_id: "qwen3-tts".to_string(),
            language: "en-US".to_string(),
            gender: None,
            description: None,
            reference_audio_path: None,
            reference_audio_base64: None,
            reference_transcript: None,
            embedding: Some(embedding),
            clone_capabilities: None,
            similarity_score: None,
            sample_count: 1,
            version: 1,
            metadata,
            created_at: chrono::Utc::now(),
            refined_at: None,
        }
    }

    #[tokio::test]
    async fn test_compare_profiles_uses_acoustic_cues_not_the_embedding_cosine() {
        let state = test_state();
        state
            .voice_profiles
            .insert(fingerprint_profile("a", Some(140.0), 700.0, 1220.0, 1.0))
            .await;
        state
            .voice_profiles
            .insert(fingerprint_profile(
                "a-take-2",
                Some(141.0),
                705.0,
                1215.0,
                1.0,
            ))
            .await;
        state
            .voice_profiles
            .insert(fingerprint_profile("b", Some(205.0), 850.0, 1650.0, 0.9))
            .await;
        state
            .voice_profiles
            .insert(fingerprint_profile("no-metadata", None, 0.0, 0.0, 1.0))
            .await;

        let compare = |a: &str, b: &str| {
            let req = CompareProfilesRequest {
                profile_id_a: a.to_string(),
                profile_id_b: b.to_string(),
            };
            compare_profiles(State(state.clone()), Json(req))
        };

        let same = compare("a", "a-take-2")
            .await
            .expect("compare must succeed")
            .0;
        assert!(same.is_same_speaker, "genuine profiles were split");
        assert_eq!(same.confidence, "high");
        assert_eq!(same.basis, "pitch_and_formants");

        let other = compare("a", "b").await.expect("compare must succeed").0;
        assert!(
            other.cosine_similarity > 0.99,
            "this case is only meaningful while the cosine stays high: {}",
            other.cosine_similarity
        );
        assert!(
            !other.is_same_speaker,
            "different speakers were called the same: pitch={:?} formant={:?}",
            other.pitch_match_percent, other.formant_match_percent
        );
        assert_eq!(other.confidence, "low");
        assert_eq!(other.basis, "pitch_and_formants");

        let unknown = compare("a", "no-metadata")
            .await
            .expect("compare must succeed")
            .0;
        assert!(!unknown.is_same_speaker);
        assert_eq!(unknown.basis, "profile_metadata_missing");
        assert!(unknown.pitch_match_percent.is_none());
    }

    fn reference_clip_with_silence_and_quiet_tone() -> String {
        let sr = 24_000u32;
        let mut pcm: Vec<i16> = vec![0; sr as usize];
        // 1s mid-level 440Hz + 880Hz tone so VAD detects voiced content.
        for i in 0..sr {
            let t = i as f32 / sr as f32;
            let s = (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.24
                + (2.0 * std::f32::consts::PI * 880.0 * t).sin() * 0.08;
            // Small energy modulation so quality heuristics see "speech-like" frames.
            let env = 0.65 + 0.35 * (2.0 * std::f32::consts::PI * 4.0 * t).sin().abs();
            pcm.push((s * env * 32767.0) as i16);
        }
        pcm.extend(std::iter::repeat_n(0i16, sr as usize));
        let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, sr, 1).unwrap();
        base64_encode(&wav)
    }

    #[tokio::test]
    async fn test_clean_reference_trims_normalizes_and_preserves_original() {
        let original = reference_clip_with_silence_and_quiet_tone();
        let original_bytes = decode_b64_bytes(&original).unwrap();

        let res = clean_reference_audio(Json(CleanReferenceRequest {
            audio_base64: original.clone(),
            high_pass_hz: None,
            trim_threshold_dbfs: None,
            padding_ms: Some(10),
            target_peak_dbfs: None,
        }))
        .await
        .expect("clean must succeed")
        .0;

        assert!(res.original_preserved);
        assert!(
            res.trimmed_seconds > 1.0,
            "expected trailing/leading silence trimmed, got {}",
            res.trimmed_seconds
        );
        assert!(res.cleaned_metrics.duration_seconds < res.original_metrics.duration_seconds);
        assert!(
            (res.cleaned_metrics.peak_dbfs - (-1.0)).abs() < 0.5,
            "peak was {}",
            res.cleaned_metrics.peak_dbfs
        );
        assert!(res.gain_db > 0.0);
        assert!(!res.changes.is_empty());
        assert_eq!(&decode_b64_bytes(&res.audio_base64).unwrap()[0..4], b"RIFF");

        // The submitted clip bytes and the original profile inputs stay untouched.
        assert_eq!(decode_b64_bytes(&original).unwrap(), original_bytes);
    }

    #[tokio::test]
    async fn test_clean_reference_rejects_silent_and_bad_options() {
        let silent_wav =
            voxforge_audio::WavEncoder::encode_pcm16_to_wav(&vec![0i16; 24_000], 24_000, 1)
                .unwrap();
        let silent = base64_encode(&silent_wav);
        let err = clean_reference_audio(Json(CleanReferenceRequest {
            audio_base64: silent,
            high_pass_hz: None,
            trim_threshold_dbfs: None,
            padding_ms: None,
            target_peak_dbfs: None,
        }))
        .await
        .expect_err("silent clip must be rejected");
        assert_eq!(err.0, StatusCode::BAD_REQUEST);

        let clip = reference_clip_with_silence_and_quiet_tone();
        let bad = clean_reference_audio(Json(CleanReferenceRequest {
            audio_base64: clip,
            high_pass_hz: Some(900.0),
            trim_threshold_dbfs: None,
            padding_ms: None,
            target_peak_dbfs: None,
        }))
        .await
        .expect_err("invalid high-pass must be rejected");
        assert_eq!(bad.0, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_decode_b64_to_pcm_handles_24bit_and_32bit_float_wav() {
        let f32_samples: Vec<f32> = vec![0.0, 0.25, -0.5, 0.75, -0.125];
        for depth in [16u16, 24u16, 32u16] {
            let wav = voxforge_audio::WavEncoder::encode_f32_to_wav_with_precision(
                &f32_samples,
                24000,
                1,
                depth,
            )
            .unwrap();
            let b64 = base64_encode(&wav);
            let (pcm, sr, ch) = decode_b64_to_pcm(&b64).unwrap();
            assert_eq!(sr, 24000);
            assert_eq!(ch, 1);
            assert_eq!(pcm.len(), f32_samples.len());
            assert!((pcm[1] as f32 / 32768.0 - 0.25).abs() < 0.01);
        }
    }

    #[tokio::test]
    async fn test_validate_remote_url_blocks_ssrf_targets() {
        for bad in [
            "http://127.0.0.1:8080/audio.wav",
            "http://localhost/audio.wav",
            "https://169.254.169.254/latest/meta-data",
            "http://10.0.0.1/secret.wav",
            "http://192.168.1.50/secret.wav",
            "http://[::1]:9000/audio.wav",
            "http://[2001:db8::1]/audio.wav",
            "file:///etc/passwd",
        ] {
            assert!(
                validate_remote_url(bad).await.is_err(),
                "Expected SSRF rejection for {bad}"
            );
        }
    }

    #[test]
    fn test_ytdlp_fallback_host_allowlist() {
        assert!(is_allowed_ytdlp_host("https://www.youtube.com/watch?v=abc"));
        assert!(is_allowed_ytdlp_host("https://youtu.be/abc"));
        assert!(is_allowed_ytdlp_host("https://soundcloud.com/artist/track"));
        assert!(!is_allowed_ytdlp_host(
            "https://evil-youtube.com/watch?v=abc"
        ));
        assert!(!is_allowed_ytdlp_host("http://127.0.0.1:8080/clip"));
        assert!(!is_allowed_ytdlp_host("http://localhost:9000/clip"));
        assert!(!is_allowed_ytdlp_host("file:///etc/passwd"));
    }
}
