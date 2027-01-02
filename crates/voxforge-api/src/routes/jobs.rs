use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use voxforge_core::error::ProblemDetails;
use voxforge_pipeline::checkpoint::JobCheckpointManifest;

use crate::state::AppState;

#[derive(Debug, Serialize)]
pub struct ListJobsResponse {
    pub jobs: Vec<JobCheckpointManifest>,
}

#[derive(Debug, Deserialize)]
pub struct CreateJobRequest {
    pub job_id: String,
    pub job_type: String,
    pub title: String,
    pub chapters: Vec<CreateChapterPayload>,
}

#[derive(Debug, Deserialize)]
pub struct CreateChapterPayload {
    pub title: String,
    pub text: String,
    pub voice_id: String,
    pub speed: Option<f32>,
}

#[derive(Debug, Serialize)]
pub struct ResumeJobResponse {
    pub manifest: JobCheckpointManifest,
    pub remaining_indices: Vec<usize>,
    pub is_finished: bool,
}

#[derive(Debug, Deserialize)]
pub struct CompleteChapterRequest {
    pub chapter_index: usize,
    pub output_path: String,
    pub duration_ms: u64,
    pub sha256: String,
}

#[derive(Debug, Deserialize)]
pub struct ParseManuscriptRequest {
    pub manuscript_text: String,
    pub title: Option<String>,
    pub default_voice: Option<String>,
    pub default_speed: Option<f32>,
    /// Optional job_id: if set, registers the checkpoint job immediately
    pub job_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ParseManuscriptResponse {
    pub title: String,
    pub total_words: usize,
    pub total_chapters: usize,
    pub estimated_duration_minutes: f32,
    pub chapters: Vec<voxforge_pipeline::checkpoint::ChapterTask>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest: Option<JobCheckpointManifest>,
}

/// Sanitize a job_id to a safe filesystem segment.
///
/// Uses an allowlist (alphanumeric + `-` + `_`) instead of a denylist so that
/// no variant of path traversal (`../`, `..%2F`, `....//`) can slip through.
/// Returns `"unknown"` for empty or entirely non-safe IDs.
fn sanitize_job_id(id: &str) -> String {
    let safe: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64) // cap length
        .collect();
    if safe.is_empty() || safe == "." || safe == ".." {
        "unknown".to_string()
    } else {
        safe
    }
}

/// Base directory for longform render checkpoints.
///
/// Lives in the app's private data directory rather than the shared system temp
/// dir, so another local user cannot pre-create it as a symlink and read/redirect
/// checkpoint writes. Created with owner-only permissions on Unix.
fn jobs_base_dir() -> PathBuf {
    let base = crate::routes::setup::active_data_dir().join("jobs");
    if let Err(e) = std::fs::create_dir_all(&base) {
        tracing::warn!(error = %e, dir = %base.display(), "Failed creating jobs checkpoint dir");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700)) {
            tracing::warn!(error = %e, dir = %base.display(), "Failed restricting jobs dir permissions");
        }
    }
    base
}

fn get_work_dir(job_id: &str) -> PathBuf {
    jobs_base_dir().join(sanitize_job_id(job_id))
}

/// `GET /v1/jobs/checkpoints` — list recent job checkpoints
pub async fn list_checkpoints_handler(State(_state): State<AppState>) -> Json<ListJobsResponse> {
    let base_dir = jobs_base_dir();
    let mut jobs = Vec::new();

    if let Ok(entries) = std::fs::read_dir(base_dir) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                if let Ok(Some(manifest)) = JobCheckpointManifest::load_from_dir(&entry.path()) {
                    jobs.push(manifest);
                }
            }
        }
    }

    Json(ListJobsResponse { jobs })
}

/// `POST /v1/jobs/checkpoint` — create or register an audiobook/longform render job
pub async fn create_checkpoint_handler(
    State(_state): State<AppState>,
    Json(body): Json<CreateJobRequest>,
) -> Result<(StatusCode, Json<JobCheckpointManifest>), (StatusCode, Json<ProblemDetails>)> {
    if body.chapters.len() > 5000 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/too-many-chapters".to_string(),
                title: "Too Many Chapters".to_string(),
                status: 400,
                detail: "Exceeded maximum allowed chapters per job (5,000)".to_string(),
                instance: "/v1/jobs/checkpoint".to_string(),
            }),
        ));
    }

    // An empty id sanitizes to the shared literal "unknown", which would make
    // unrelated jobs overwrite each other; reject it instead of silently
    // aliasing them together.
    if body.job_id.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/missing-job-id".to_string(),
                title: "Missing Job ID".to_string(),
                status: 400,
                detail: "The 'job_id' field must not be empty".to_string(),
                instance: "/v1/jobs/checkpoint".to_string(),
            }),
        ));
    }
    if body.job_type.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/missing-job-type".to_string(),
                title: "Missing Job Type".to_string(),
                status: 400,
                detail: "The 'job_type' field must not be empty".to_string(),
                instance: "/v1/jobs/checkpoint".to_string(),
            }),
        ));
    }
    if body.title.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/missing-title".to_string(),
                title: "Missing Title".to_string(),
                status: 400,
                detail: "The 'title' field must not be empty".to_string(),
                instance: "/v1/jobs/checkpoint".to_string(),
            }),
        ));
    }

    // Reject oversized chapter text so the whole manuscript cannot be used to
    // exhaust memory/disk via the 32 MB body limit.
    const MAX_CHAPTER_TEXT_BYTES: usize = 5 * 1024 * 1024;
    for (i, ch) in body.chapters.iter().enumerate() {
        if ch.text.len() > MAX_CHAPTER_TEXT_BYTES {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/chapter-too-large"
                        .to_string(),
                    title: "Chapter Text Too Large".to_string(),
                    status: 413,
                    detail: format!("Chapter {i} exceeds the 5MB text limit"),
                    instance: "/v1/jobs/checkpoint".to_string(),
                }),
            ));
        }
        if ch.title.trim().is_empty() {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/missing-chapter-title"
                        .to_string(),
                    title: "Missing Chapter Title".to_string(),
                    status: 400,
                    detail: format!("Chapter {i} has an empty 'title'"),
                    instance: "/v1/jobs/checkpoint".to_string(),
                }),
            ));
        }
        if ch.voice_id.trim().is_empty() {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/missing-chapter-voice"
                        .to_string(),
                    title: "Missing Chapter Voice".to_string(),
                    status: 400,
                    detail: format!("Chapter {i} has an empty 'voice_id'"),
                    instance: "/v1/jobs/checkpoint".to_string(),
                }),
            ));
        }
    }

    let work_dir = get_work_dir(&body.job_id);

    let mut manifest = JobCheckpointManifest::new(body.job_id, body.job_type, body.title);
    for ch in body.chapters {
        let speed = ch
            .speed
            .map(|s| {
                if s.is_finite() {
                    s.clamp(0.25, 4.0)
                } else {
                    1.0
                }
            })
            .unwrap_or(1.0);
        manifest.add_chapter(ch.title, ch.text, ch.voice_id, speed);
    }

    manifest.save_to_dir(&work_dir).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/io-error".to_string(),
                title: "Failed to Save Checkpoint".to_string(),
                status: 500,
                detail: e.to_string(),
                instance: "/v1/jobs/checkpoint".to_string(),
            }),
        )
    })?;

    Ok((StatusCode::CREATED, Json(manifest)))
}

/// `POST /v1/jobs/{id}/resume` — inspect and resume an interrupted render job
pub async fn resume_job_handler(
    State(_state): State<AppState>,
    Path(job_id): Path<String>,
) -> Result<Json<ResumeJobResponse>, (StatusCode, Json<ProblemDetails>)> {
    let work_dir = get_work_dir(&job_id);

    let manifest = JobCheckpointManifest::load_from_dir(&work_dir)
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/io-error".to_string(),
                    title: "Failed to Read Checkpoint".to_string(),
                    status: 500,
                    detail: e.to_string(),
                    instance: format!("/v1/jobs/{job_id}/resume"),
                }),
            )
        })?
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/not-found".to_string(),
                    title: "Job Checkpoint Not Found".to_string(),
                    status: 404,
                    detail: format!("No resume manifest found for job ID '{job_id}'"),
                    instance: format!("/v1/jobs/{job_id}/resume"),
                }),
            )
        })?;

    let remaining_indices = manifest.get_remaining_indices();
    let is_finished = manifest.is_finished();

    Ok(Json(ResumeJobResponse {
        manifest,
        remaining_indices,
        is_finished,
    }))
}

/// `POST /v1/jobs/{id}/complete` — record a finished chapter in the checkpoint.
///
/// The UI renders chapters client-side one at a time; this endpoint makes the
/// server-side checkpoint authoritative so an interrupted job resumes at the
/// first unfinished chapter instead of re-rendering the whole book.
pub async fn complete_chapter_handler(
    State(_state): State<AppState>,
    Path(job_id): Path<String>,
    Json(body): Json<CompleteChapterRequest>,
) -> Result<Json<JobCheckpointManifest>, (StatusCode, Json<ProblemDetails>)> {
    let output_path = body.output_path.trim();
    if output_path.is_empty() || output_path.len() > 512 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-output-path"
                    .to_string(),
                title: "Invalid Output Path".to_string(),
                status: 400,
                detail: "The 'output_path' field must be 1-512 characters".to_string(),
                instance: format!("/v1/jobs/{job_id}/complete"),
            }),
        ));
    }
    let sha256 = body.sha256.trim();
    if sha256.is_empty() || sha256.len() > 128 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-sha256".to_string(),
                title: "Invalid Chapter Checksum".to_string(),
                status: 400,
                detail: "The 'sha256' field must be 1-128 characters".to_string(),
                instance: format!("/v1/jobs/{job_id}/complete"),
            }),
        ));
    }

    let work_dir = get_work_dir(&job_id);
    let mut manifest = JobCheckpointManifest::load_from_dir(&work_dir)
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/io-error".to_string(),
                    title: "Failed to Read Checkpoint".to_string(),
                    status: 500,
                    detail: e.to_string(),
                    instance: format!("/v1/jobs/{job_id}/complete"),
                }),
            )
        })?
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/not-found".to_string(),
                    title: "Job Checkpoint Not Found".to_string(),
                    status: 404,
                    detail: format!("No resume manifest found for job ID '{job_id}'"),
                    instance: format!("/v1/jobs/{job_id}/complete"),
                }),
            )
        })?;

    if body.chapter_index >= manifest.chapters.len() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/invalid-chapter-index"
                    .to_string(),
                title: "Invalid Chapter Index".to_string(),
                status: 400,
                detail: format!(
                    "Chapter index {} is out of range for a job with {} chapters",
                    body.chapter_index,
                    manifest.chapters.len()
                ),
                instance: format!("/v1/jobs/{job_id}/complete"),
            }),
        ));
    }

    manifest.mark_completed(
        body.chapter_index,
        output_path.to_string(),
        body.duration_ms,
        sha256.to_string(),
    );
    manifest.save_to_dir(&work_dir).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/io-error".to_string(),
                title: "Failed to Save Checkpoint".to_string(),
                status: 500,
                detail: e.to_string(),
                instance: format!("/v1/jobs/{job_id}/complete"),
            }),
        )
    })?;

    Ok(Json(manifest))
}

/// `POST /v1/jobs/parse-manuscript` — parse raw markdown manuscript into chapters
pub async fn parse_manuscript_handler(
    State(_state): State<AppState>,
    Json(body): Json<ParseManuscriptRequest>,
) -> Result<Json<ParseManuscriptResponse>, (StatusCode, Json<ProblemDetails>)> {
    if body.manuscript_text.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/empty-payload".to_string(),
                title: "Missing Manuscript Text".to_string(),
                status: 400,
                detail: "The 'manuscript_text' field cannot be empty".to_string(),
                instance: "/v1/jobs/parse-manuscript".to_string(),
            }),
        ));
    }

    if body.manuscript_text.len() > 10 * 1024 * 1024 {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/payload-too-large".to_string(),
                title: "Manuscript Payload Too Large".to_string(),
                status: 413,
                detail:
                    "Manuscript payload exceeds maximum permitted size of 10MB (~2,000,000 words)"
                        .to_string(),
                instance: "/v1/jobs/parse-manuscript".to_string(),
            }),
        ));
    }

    let default_voice = body
        .default_voice
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("en-US-AriaNeural");
    let default_speed = body
        .default_speed
        .filter(|s| s.is_finite())
        .unwrap_or(1.0)
        .clamp(0.5, 2.5);
    let title = body
        .title
        .unwrap_or_else(|| "Untitled Audiobook".to_string());

    let chapters = JobCheckpointManifest::parse_manuscript(
        &body.manuscript_text,
        default_voice,
        default_speed,
    );

    let total_words: usize = chapters
        .iter()
        .map(|c| c.text.split_whitespace().count())
        .sum();
    let estimated_duration_minutes = total_words as f32 / 150.0;

    // A blank job_id would sanitize to the shared "unknown" dir and collide with
    // other jobs, so treat it as "not requested".
    let job_id = body
        .job_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    // Do not register an empty checkpoint when the manuscript contains no
    // readable chapter bodies; otherwise the jobs list fills with orphan 0/0
    // jobs that can never be resumed or exported.
    let manifest = if let Some(job_id) = job_id.filter(|_| !chapters.is_empty()) {
        let work_dir = get_work_dir(job_id);
        let mut m =
            JobCheckpointManifest::new(job_id.to_string(), "audiobook".to_string(), title.clone());
        for ch in &chapters {
            m.add_chapter(
                ch.title.clone(),
                ch.text.clone(),
                ch.voice_id.clone(),
                ch.speed,
            );
        }
        // Previously the save error was discarded, so the client was told the
        // job was registered while nothing was written to disk.
        m.save_to_dir(&work_dir).map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/io-error".to_string(),
                    title: "Failed to Save Checkpoint".to_string(),
                    status: 500,
                    detail: e.to_string(),
                    instance: "/v1/jobs/parse-manuscript".to_string(),
                }),
            )
        })?;
        Some(m)
    } else {
        None
    };

    Ok(Json(ParseManuscriptResponse {
        title,
        total_words,
        total_chapters: chapters.len(),
        estimated_duration_minutes,
        chapters,
        manifest,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_get_work_dir_sanitizes_path_traversal() {
        // Classic traversal
        let dir = get_work_dir("../../../etc/passwd");
        let dir_str = dir.to_str().unwrap_or("");
        assert!(!dir_str.contains(".."), "must not contain ..");
        assert!(!dir_str.contains("/etc"), "must not reach /etc");
        // All special chars become '_' or are dropped
        assert!(dir_str.ends_with("______etc_passwd"));

        // Dot-dot variant that the old .replace("..","") would not catch
        let dir2 = get_work_dir(".../...");
        let d2 = dir2.to_str().unwrap_or("");
        assert!(!d2.contains(".."), "triple-dot variant must be neutralized");

        // Null byte
        let dir3 = get_work_dir("valid\x00evil");
        let d3 = dir3.to_str().unwrap_or("");
        assert!(!d3.contains('\x00'));

        // Length cap
        let long_id = "a".repeat(200);
        let dir4 = get_work_dir(&long_id);
        let last_seg = dir4.file_name().unwrap().to_str().unwrap();
        assert!(last_seg.len() <= 64);
    }

    #[test]
    fn test_create_job_request_deserialization() {
        let json = r#"{
            "job_id": "job-101",
            "job_type": "audiobook",
            "title": "Moby Dick",
            "chapters": [
                {
                    "title": "Chapter 1",
                    "text": "Call me Ishmael.",
                    "voice_id": "en-us-male-1",
                    "speed": 1.1
                }
            ]
        }"#;

        let req: CreateJobRequest = serde_json::from_str(json).unwrap();
        assert_eq!(req.job_id, "job-101");
        assert_eq!(req.chapters.len(), 1);
        assert_eq!(req.chapters[0].speed, Some(1.1));
    }

    #[test]
    fn test_parse_manuscript_request_deserialization() {
        let json = serde_json::json!({
            "manuscript_text": "# Chapter 1\nHello world",
            "title": "Test Book",
            "default_voice": "mock-narrator",
            "default_speed": 1.05
        });

        let req: ParseManuscriptRequest = serde_json::from_value(json).unwrap();
        assert_eq!(req.title, Some("Test Book".to_string()));
        assert_eq!(req.default_voice, Some("mock-narrator".to_string()));
        assert_eq!(req.default_speed, Some(1.05));
    }
}
