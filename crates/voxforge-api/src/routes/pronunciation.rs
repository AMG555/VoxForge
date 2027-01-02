//! REST endpoints for runtime pronunciation dictionary management.
//!
//! | Method | Path                                         | Description                   |
//! |--------|----------------------------------------------|-------------------------------|
//! | GET    | `/v1/pronunciation/dictionary`               | List all dictionary entries   |
//! | POST   | `/v1/pronunciation/dictionary`               | Add or update an entry        |
//! | DELETE | `/v1/pronunciation/dictionary/{term}`        | Remove an entry               |
//! | POST   | `/v1/pronunciation/dictionary/import`        | Bulk-import a PLS/JSON lexicon|
//! | GET    | `/v1/pronunciation/dictionary/export`        | Export the lexicon as PLS/JSON|

use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use voxforge_core::error::ProblemDetails;
use voxforge_pronunciation::{DictionaryEntry, LexiconFormat};

use crate::state::AppState;

#[derive(Debug, Serialize)]
pub struct DictionaryListResponse {
    pub count: usize,
    pub entries: Vec<DictionaryEntry>,
}

#[derive(Debug, Deserialize)]
pub struct UpsertEntryRequest {
    pub term: String,
    pub replacement: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// `GET /v1/pronunciation/dictionary` — return all current entries sorted by term.
pub async fn list_dictionary(State(state): State<AppState>) -> Json<DictionaryListResponse> {
    let entries = state.pronunciation.dictionary().list();
    Json(DictionaryListResponse {
        count: entries.len(),
        entries,
    })
}

/// `POST /v1/pronunciation/dictionary` — add or update a pronunciation entry.
///
/// Returns 201 Created on insert, 200 OK on update.
pub async fn upsert_entry(
    State(state): State<AppState>,
    Json(body): Json<UpsertEntryRequest>,
) -> Result<(StatusCode, Json<DictionaryEntry>), (StatusCode, Json<ProblemDetails>)> {
    if body.term.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Empty Term".to_string(),
                status: 400,
                detail: "The 'term' field must not be empty".to_string(),
                instance: "/v1/pronunciation/dictionary".to_string(),
            }),
        ));
    }
    if body.term.len() > 250 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Term Too Long".to_string(),
                status: 400,
                detail: "The 'term' field cannot exceed 250 characters".to_string(),
                instance: "/v1/pronunciation/dictionary".to_string(),
            }),
        ));
    }
    if body.replacement.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Empty Replacement".to_string(),
                status: 400,
                detail: "The 'replacement' field must not be empty".to_string(),
                instance: "/v1/pronunciation/dictionary".to_string(),
            }),
        ));
    }
    if body.replacement.len() > 1000 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                title: "Replacement Too Long".to_string(),
                status: 400,
                detail: "The 'replacement' field cannot exceed 1000 characters".to_string(),
                instance: "/v1/pronunciation/dictionary".to_string(),
            }),
        ));
    }
    if let Some(ref note) = body.note {
        if note.len() > 1000 {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-parameter"
                        .to_string(),
                    title: "Note Too Long".to_string(),
                    status: 400,
                    detail: "The 'note' field cannot exceed 1000 characters".to_string(),
                    instance: "/v1/pronunciation/dictionary".to_string(),
                }),
            ));
        }
    }

    let entry = DictionaryEntry {
        term: body.term,
        replacement: body.replacement,
        note: body.note,
    };
    let previous = state.pronunciation.dictionary().upsert(entry.clone());
    let status = if previous.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok((status, Json(entry)))
}

/// `DELETE /v1/pronunciation/dictionary/{term}` — remove an entry.
///
/// Returns 204 No Content on success, 404 if the term was not found.
pub async fn delete_entry(
    State(state): State<AppState>,
    Path(term): Path<String>,
) -> Result<StatusCode, (StatusCode, Json<ProblemDetails>)> {
    match state.pronunciation.dictionary().remove(&term) {
        Some(_) => Ok(StatusCode::NO_CONTENT),
        None => Err((
            StatusCode::NOT_FOUND,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/term-not-found".to_string(),
                title: "Term Not Found".to_string(),
                status: 404,
                detail: format!("Term '{term}' not found in pronunciation dictionary"),
                instance: format!("/v1/pronunciation/dictionary/{term}"),
            }),
        )),
    }
}

#[derive(Debug, Deserialize)]
pub struct ApplyPronunciationRequest {
    pub text: String,
    pub language: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ApplyPronunciationResponse {
    pub original: String,
    pub processed: String,
    pub replacements_count: usize,
}

/// Maximum text size accepted by the apply-pronunciation endpoint.
pub const MAX_APPLY_TEXT_CHARS: usize = 50_000;

/// `POST /v1/pronunciation/apply` — apply runtime pronunciation dictionary replacements to text
pub async fn apply_pronunciation(
    State(state): State<AppState>,
    Json(body): Json<ApplyPronunciationRequest>,
) -> Json<ApplyPronunciationResponse> {
    // `MAX_APPLY_TEXT_CHARS` counts characters, not bytes: slicing the string at
    // a fixed byte offset panics when it lands mid-scalar (any non-ASCII text).
    let original = if body.text.chars().count() > MAX_APPLY_TEXT_CHARS {
        body.text
            .chars()
            .take(MAX_APPLY_TEXT_CHARS)
            .collect::<String>()
    } else {
        body.text
    };
    let (processed, replacements_count) =
        state.pronunciation.dictionary().apply_with_count(&original);

    Json(ApplyPronunciationResponse {
        original,
        processed,
        replacements_count,
    })
}

/// Request body for `POST /v1/pronunciation/dictionary/import`.
#[derive(Debug, Deserialize)]
pub struct ImportLexiconRequest {
    /// Lexicon format: `pls` (default) or `json`.
    #[serde(default)]
    pub format: Option<String>,
    /// Raw lexicon document text.
    pub content: String,
    /// When true, replace the entire dictionary instead of merging.
    #[serde(default)]
    pub replace: bool,
}

/// Response body for a successful lexicon import.
#[derive(Debug, Serialize)]
pub struct ImportLexiconResponse {
    /// Number of entries parsed from the document.
    pub imported: usize,
    /// Number of entries in the dictionary after the import.
    pub total_entries: usize,
    /// Canonical format that was parsed.
    pub format: String,
    /// True when the dictionary was replaced rather than merged.
    pub replaced: bool,
}

/// Response body for `GET /v1/pronunciation/dictionary/export`.
#[derive(Debug, Deserialize)]
pub struct ExportLexiconQuery {
    /// Lexicon format: `pls` (default) or `json`.
    #[serde(default)]
    pub format: Option<String>,
    /// BCP-47 language tag written to the PLS `xml:lang` attribute.
    #[serde(default)]
    pub lang: Option<String>,
}

fn lexicon_problem(status: StatusCode, title: &str, detail: String, instance: &str) -> Response {
    (
        status,
        Json(ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/invalid-lexicon".to_string(),
            title: title.to_string(),
            status: status.as_u16(),
            detail,
            instance: instance.to_string(),
        }),
    )
        .into_response()
}

/// Maximum accepted lexicon document size for bulk import (8 MB).
pub const MAX_LEXICON_IMPORT_BYTES: usize = 8 * 1024 * 1024;

/// `POST /v1/pronunciation/dictionary/import` — bulk-load a PLS or JSON lexicon.
pub async fn import_lexicon(
    State(state): State<AppState>,
    Json(body): Json<ImportLexiconRequest>,
) -> Response {
    if body.content.len() > MAX_LEXICON_IMPORT_BYTES {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/payload-too-large".to_string(),
                title: "Lexicon Too Large".to_string(),
                status: StatusCode::PAYLOAD_TOO_LARGE.as_u16(),
                detail: format!(
                    "The lexicon document exceeds the 8 MB limit (was {} bytes)",
                    body.content.len()
                ),
                instance: "/v1/pronunciation/dictionary/import".to_string(),
            }),
        )
            .into_response();
    }
    let format = match LexiconFormat::parse(body.format.as_deref().unwrap_or("pls")) {
        Ok(f) => f,
        Err(detail) => {
            return lexicon_problem(
                StatusCode::BAD_REQUEST,
                "Invalid Lexicon Format",
                detail,
                "/v1/pronunciation/dictionary/import",
            )
        }
    };
    let parsed = match format {
        LexiconFormat::Pls => voxforge_pronunciation::parse_pls(&body.content),
        LexiconFormat::Json => voxforge_pronunciation::parse_json(&body.content),
    };
    let entries = match parsed {
        Ok(entries) => entries,
        Err(detail) => {
            return lexicon_problem(
                StatusCode::BAD_REQUEST,
                "Invalid Lexicon Document",
                detail,
                "/v1/pronunciation/dictionary/import",
            )
        }
    };

    let imported = entries.len();
    if body.replace {
        state.pronunciation.dictionary().replace_all(entries);
    } else {
        for entry in entries {
            state.pronunciation.dictionary().upsert(entry);
        }
    }
    let total_entries = state.pronunciation.dictionary().list().len();

    Json(ImportLexiconResponse {
        imported,
        total_entries,
        format: format.as_str().to_string(),
        replaced: body.replace,
    })
    .into_response()
}

/// `GET /v1/pronunciation/dictionary/export` — download the lexicon as PLS/JSON.
pub async fn export_lexicon(
    State(state): State<AppState>,
    Query(query): Query<ExportLexiconQuery>,
) -> Response {
    let format = match LexiconFormat::parse(query.format.as_deref().unwrap_or("pls")) {
        Ok(f) => f,
        Err(detail) => {
            return lexicon_problem(
                StatusCode::BAD_REQUEST,
                "Invalid Lexicon Format",
                detail,
                "/v1/pronunciation/dictionary/export",
            )
        }
    };
    let entries = state.pronunciation.dictionary().list();
    let body = match format {
        LexiconFormat::Pls => {
            voxforge_pronunciation::to_pls(&entries, query.lang.as_deref().unwrap_or("en-US"))
        }
        LexiconFormat::Json => match serde_json::to_string_pretty(&entries) {
            Ok(json) => json,
            Err(err) => {
                return lexicon_problem(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Lexicon Serialization Failed",
                    err.to_string(),
                    "/v1/pronunciation/dictionary/export",
                )
            }
        },
    };
    ([(header::CONTENT_TYPE, format.mime_type())], body).into_response()
}
