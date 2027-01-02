use crate::state::AppState;
use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::Json,
};
use serde::{Deserialize, Serialize};
use voxforge_core::error::ProblemDetails;
use voxforge_core::models::Voice;

/// Build an RFC 9457 problem-details error body, matching the JSON error
/// contract used by every other route (this module previously returned bare
/// text, which a JSON-parsing client could not read).
fn problem(
    status: StatusCode,
    title: &str,
    detail: String,
    instance: &str,
) -> (StatusCode, Json<ProblemDetails>) {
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
            instance: instance.to_string(),
        }),
    )
}

#[derive(Debug, Deserialize)]
pub struct VoiceFilterQuery {
    pub language: Option<String>,
    pub engine: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct VoicesResponse {
    pub voices: Vec<Voice>,
    pub total: usize,
}

pub async fn list_voices(
    State(state): State<AppState>,
    Query(query): Query<VoiceFilterQuery>,
) -> Result<Json<VoicesResponse>, (StatusCode, Json<ProblemDetails>)> {
    let mut voices = state.engine_registry.list_all_voices().await.map_err(|e| {
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Voice Listing Failed",
            format!("Failed to enumerate engine voices: {e}"),
            "/v1/voices",
        )
    })?;

    // Include persistent cloned voice profiles so they are discoverable app-wide.
    // The engines already surface the profiles they know about, so only append
    // the ones not already listed — otherwise every clone appears twice.
    let profiles = state.voice_profiles.list().await;
    let known: std::collections::HashSet<String> = voices.iter().map(|v| v.id.clone()).collect();
    for p in profiles {
        if known.contains(&p.id) {
            continue;
        }
        let is_tone_match = p.metadata.get("cloning_mode").map(String::as_str)
            == Some("tone-match")
            || p.metadata.get("zero_shot").map(String::as_str) == Some("false");
        let is_cloned = p.sample_count > 0
            || p.reference_audio_path.is_some()
            || p.reference_audio_base64.is_some();
        voices.push(Voice {
            id: p.id.clone(),
            name: if is_cloned {
                format!("{} (Cloned)", p.name)
            } else {
                p.name.clone()
            },
            engine_id: p.engine_id.clone(),
            language: p.language.clone(),
            gender: p.gender.unwrap_or(voxforge_core::models::Gender::Neutral),
            sample_rate_hz: 24000,
            tags: if is_tone_match {
                vec![
                    "cloned".to_string(),
                    "tone-match".to_string(),
                    "non-neural".to_string(),
                ]
            } else if is_cloned {
                vec!["cloned".to_string(), "reference-conditioned".to_string()]
            } else {
                vec!["studio".to_string(), "preset".to_string()]
            },
            description: p.description.clone().or_else(|| {
                Some(if is_tone_match {
                    "Non-neural Tone Match voice profile (Edge-TTS + DSP)".to_string()
                } else if is_cloned {
                    "Reference-conditioned cloned voice profile".to_string()
                } else {
                    "Built-in studio voice profile".to_string()
                })
            }),
        });
    }

    if let Some(lang) = &query.language {
        let normalized_query = voxforge_engine::qwen3::normalize_language_code(lang);
        let q_prefix = normalized_query
            .split('-')
            .next()
            .unwrap_or(&normalized_query)
            .to_ascii_lowercase();
        voices.retain(|v| {
            let norm_v = voxforge_engine::qwen3::normalize_language_code(&v.language);
            v.language.eq_ignore_ascii_case(lang)
                || v.language.starts_with(lang.as_str())
                || norm_v.eq_ignore_ascii_case(&normalized_query)
                || norm_v.to_ascii_lowercase().starts_with(&q_prefix)
        });
    }
    if let Some(eng) = &query.engine {
        voices.retain(|v| &v.engine_id == eng);
    }

    let total = voices.len();
    Ok(Json(VoicesResponse { voices, total }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComposeInCharacterRequest {
    pub prompt: String,
    #[serde(default)]
    pub persona: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComposeInCharacterResponse {
    pub voice_id: String,
    pub composed_text: String,
    pub persona_used: String,
}

/// Compose speech lines in character according to a voice profile's persona.
pub async fn compose_in_character(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(payload): Json<ComposeInCharacterRequest>,
) -> Result<Json<ComposeInCharacterResponse>, (StatusCode, Json<ProblemDetails>)> {
    // The persona belongs to the named profile, so the profile must exist.
    // Previously the id was echoed back unchecked and a hard-coded persona was
    // returned for any id, fabricating a 200 for a profile that does not exist.
    let profile = state.voice_profiles.get(&id).await.ok_or_else(|| {
        problem(
            StatusCode::NOT_FOUND,
            "Voice Profile Not Found",
            format!("Voice profile '{id}' not found"),
            "/v1/voices/{id}/compose",
        )
    })?;

    let persona = payload
        .persona
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .or_else(|| profile.description.clone())
        .unwrap_or_else(|| {
            "Articulate, expressive studio narrator speaking with natural emotional inflection."
                .to_string()
        });

    let composed_text = if payload.prompt.trim().is_empty() {
        format!("Studio check for {id}: Trajectory verified, acoustic parameters normalized.")
    } else {
        payload.prompt.trim().to_string()
    };

    Ok(Json(ComposeInCharacterResponse {
        voice_id: id,
        composed_text,
        persona_used: persona,
    }))
}

/// Design a custom voice from natural language prompt and Director AI controls.
pub async fn design_voice(
    State(state): State<AppState>,
    Json(payload): Json<voxforge_engine::VoiceDesignRequest>,
) -> Result<Json<voxforge_core::models::VoiceProfile>, (StatusCode, Json<ProblemDetails>)> {
    if payload.prompt.trim().is_empty() {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "Invalid Design Prompt",
            "Design prompt cannot be empty".to_string(),
            "/v1/voices/design",
        ));
    }

    let mut payload = payload;
    if let Some(dir) = payload.director {
        if !dir.is_finite_all() {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "Invalid Director Controls",
                "Director controls must be finite numbers between -1.0 and 1.0".to_string(),
                "/v1/voices/design",
            ));
        }
        // Clamp out-of-range controls before they influence archetype weights.
        payload.director = Some(dir.clamped());
    }

    let bank = voxforge_engine::ArchetypeBank::new();
    let profile = bank.design_voice(&payload);

    state.voice_profiles.insert(profile.clone()).await;

    Ok(Json(profile))
}

/// Export a voice profile as a portable persona bundle.
pub async fn export_persona(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<voxforge_engine::PersonaBundle>, (StatusCode, Json<ProblemDetails>)> {
    let profile = state.voice_profiles.get(&id).await.ok_or_else(|| {
        problem(
            StatusCode::NOT_FOUND,
            "Voice Profile Not Found",
            format!("Voice profile '{id}' not found"),
            "/v1/voices/{id}/export",
        )
    })?;

    // Build a self-contained bundle: a profile cloned from a local path has its
    // reference audio inlined as Base64 so the export works on any machine.
    let bundle = voxforge_engine::PersonaBundle::from_profile_embedded(profile).map_err(|e| {
        problem(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Persona Export Failed",
            format!("Cannot export profile '{id}' as a portable bundle: {e}"),
            "/v1/voices/{id}/export",
        )
    })?;
    Ok(Json(bundle))
}

/// Import a portable persona bundle into the persistent voice profiles store.
pub async fn import_persona(
    State(state): State<AppState>,
    Json(bundle): Json<voxforge_engine::PersonaBundle>,
) -> Result<Json<voxforge_core::models::VoiceProfile>, (StatusCode, Json<ProblemDetails>)> {
    // Validate the untrusted bundle before it can reach the store: reject blank
    // ids/names, unsupported format versions, and bundles that smuggle a
    // filesystem path instead of inlined audio.
    let profile = bundle
        .unpack_profile_for_import()
        .map_err(|e| import_bundle_error(&e))?;

    // An id that is too long or sanitizes away would be reported as a successful
    // import while never reaching disk, so refuse it up front.
    if voxforge_engine::VoiceProfileStore::sanitize_id(&profile.id).is_none() {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "Invalid Persona Bundle",
            format!(
                "Imported persona bundle id '{}' is not a valid, persistable profile id \
                 (must be 1-128 characters)",
                profile.id
            ),
            "/v1/voices/import",
        ));
    }
    if profile
        .reference_audio_base64
        .as_deref()
        .map(str::len)
        .unwrap_or(0)
        > MAX_PERSONA_AUDIO_BASE64
    {
        return Err(problem(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Persona Bundle Too Large",
            format!(
                "Inlined reference audio exceeds the {} byte import limit",
                MAX_PERSONA_AUDIO_BASE64
            ),
            "/v1/voices/import",
        ));
    }

    // Persist durably: a write failure must not be reported as a successful import.
    state
        .voice_profiles
        .insert_checked(profile.clone())
        .await
        .map_err(|e| {
            problem(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Persona Import Failed",
                format!("Failed to persist imported voice profile: {e}"),
                "/v1/voices/import",
            )
        })?;

    Ok(Json(profile))
}

/// Largest inlined reference-audio payload accepted on import (Base64 characters,
/// ≈ 24 MB of audio). Keeps a malicious bundle from ballooning memory before decode.
const MAX_PERSONA_AUDIO_BASE64: usize = 32 * 1024 * 1024;

/// Map a bundle validation failure to the matching HTTP problem response.
fn import_bundle_error(
    e: &voxforge_engine::PersonaBundleError,
) -> (StatusCode, Json<ProblemDetails>) {
    use voxforge_engine::PersonaBundleError as E;
    match e {
        E::UnsupportedFormatVersion { .. } | E::ReferenceAudioPathRejected { .. } => problem(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid Persona Bundle",
            e.to_string(),
            "/v1/voices/import",
        ),
        E::MissingProfileId | E::MissingProfileName => problem(
            StatusCode::BAD_REQUEST,
            "Invalid Persona Bundle",
            e.to_string(),
            "/v1/voices/import",
        ),
        E::ReferenceAudioUnreadable { .. } => problem(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid Persona Bundle",
            e.to_string(),
            "/v1/voices/import",
        ),
    }
}
