//! POST /v1/video/mux — stream video + master voice-over audio into an MP4.
//!
//! Uses multipart streaming straight to RAII-guarded temp files so large video
//! files never sit base64-encoded in memory.

use axum::{
    extract::Multipart,
    http::{header, HeaderValue, StatusCode},
    response::Response,
    Json,
};
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;
use voxforge_audio::{MediaProcessor, MuxAudioMode, MuxOptions};
use voxforge_core::error::ProblemDetails;

const MAX_VIDEO_BYTES: u64 = 500 * 1024 * 1024;
const MAX_AUDIO_BYTES: u64 = 200 * 1024 * 1024;
const MAX_SUBTITLE_BYTES: u64 = 5 * 1024 * 1024;
const ALLOWED_VIDEO_EXTS: &[&str] = &["mp4", "mov", "mkv", "webm", "m4v", "avi"];
const ALLOWED_AUDIO_EXTS: &[&str] = &["wav", "mp3", "m4a", "flac", "ogg"];

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.0.exists() {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

fn problem(
    status: StatusCode,
    error_slug: &str,
    title: &str,
    detail: String,
) -> (StatusCode, Json<ProblemDetails>) {
    (
        status,
        Json(ProblemDetails {
            problem_type: format!("https://www.voxforge.run.place/errors/{error_slug}"),
            title: title.to_string(),
            status: status.as_u16(),
            detail,
            instance: "/v1/video/mux".to_string(),
        }),
    )
}

fn sanitized_extension(file_name: Option<&str>, allowed: &[&str], fallback: &str) -> String {
    let ext = file_name
        .and_then(|name| Path::new(name).extension())
        .and_then(|e| e.to_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if allowed.contains(&ext.as_str()) {
        ext
    } else {
        fallback.to_string()
    }
}

fn parse_mux_mode(raw: &str) -> MuxAudioMode {
    match raw.trim().to_ascii_lowercase().as_str() {
        "mix" | "blend" => MuxAudioMode::Mix,
        _ => MuxAudioMode::Replace,
    }
}

fn parse_original_volume(raw: &str) -> f32 {
    raw.trim()
        .parse::<f32>()
        .ok()
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(0.0, 1.5))
        .unwrap_or(0.35)
}

async fn write_field_to_temp(
    field: &mut axum::extract::multipart::Field<'_>,
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<u64, (StatusCode, Json<ProblemDetails>)> {
    let mut file = tokio::fs::File::create(path).await.map_err(|e| {
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "temp-file-error",
            "Temporary File Error",
            format!("Failed creating temporary {label} file: {e}"),
        )
    })?;
    let mut written: u64 = 0;
    while let Some(chunk) = field.chunk().await.map_err(|e| {
        problem(
            StatusCode::BAD_REQUEST,
            "multipart-read-failed",
            "Upload Read Error",
            format!("Failed reading uploaded {label}: {e}"),
        )
    })? {
        written = written.saturating_add(chunk.len() as u64);
        if written > max_bytes {
            return Err(problem(
                StatusCode::PAYLOAD_TOO_LARGE,
                "upload-too-large",
                "Upload Too Large",
                format!(
                    "Uploaded {label} exceeds maximum allowed size ({} MB).",
                    max_bytes / (1024 * 1024)
                ),
            ));
        }
        file.write_all(&chunk).await.map_err(|e| {
            problem(
                StatusCode::INTERNAL_SERVER_ERROR,
                "temp-write-error",
                "Temporary File Write Error",
                format!("Failed writing temporary {label} file: {e}"),
            )
        })?;
    }
    file.flush().await.map_err(|e| {
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "temp-flush-error",
            "Temporary File Flush Error",
            format!("Failed flushing temporary {label} file: {e}"),
        )
    })?;
    Ok(written)
}

/// `POST /v1/video/mux` — combine uploaded video + master voice-over WAV into MP4.
pub async fn mux_video_handler(
    mut multipart: Multipart,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    if !MediaProcessor::is_available() {
        return Err(problem(
            StatusCode::SERVICE_UNAVAILABLE,
            "ffmpeg-unavailable",
            "FFmpeg Required",
            "FFmpeg was not found in PATH or VOXFORGE_FFMPEG_PATH. Install FFmpeg to export MP4 videos (audio WAV export works without FFmpeg).".to_string(),
        ));
    }

    let request_id = Uuid::new_v4();
    let temp_dir = std::env::temp_dir();
    let mut video_guard: Option<TempFileGuard> = None;
    let mut audio_guard: Option<TempFileGuard> = None;
    let mut subtitle_guard: Option<TempFileGuard> = None;
    let mut mode = MuxAudioMode::Replace;
    let mut original_volume: f32 = 0.35;

    while let Some(mut field) = multipart.next_field().await.map_err(|e| {
        problem(
            StatusCode::BAD_REQUEST,
            "invalid-multipart",
            "Invalid Multipart Upload",
            format!("Could not parse multipart form data: {e}"),
        )
    })? {
        let field_name = field.name().unwrap_or_default().to_string();
        match field_name.as_str() {
            "video" => {
                let ext = sanitized_extension(field.file_name(), ALLOWED_VIDEO_EXTS, "mp4");
                let path = temp_dir.join(format!("voxforge_vo_in_{request_id}.{ext}"));
                let guard = TempFileGuard(path.clone());
                let written =
                    write_field_to_temp(&mut field, &path, MAX_VIDEO_BYTES, "video").await?;
                if written == 0 {
                    return Err(problem(
                        StatusCode::BAD_REQUEST,
                        "empty-video",
                        "Empty Video Upload",
                        "Uploaded 'video' file is empty.".to_string(),
                    ));
                }
                video_guard = Some(guard);
            }
            "audio" => {
                let ext = sanitized_extension(field.file_name(), ALLOWED_AUDIO_EXTS, "wav");
                let path = temp_dir.join(format!("voxforge_vo_audio_{request_id}.{ext}"));
                let guard = TempFileGuard(path.clone());
                let written =
                    write_field_to_temp(&mut field, &path, MAX_AUDIO_BYTES, "audio").await?;
                if written == 0 {
                    return Err(problem(
                        StatusCode::BAD_REQUEST,
                        "empty-audio",
                        "Empty Audio Upload",
                        "Uploaded 'audio' file is empty.".to_string(),
                    ));
                }
                audio_guard = Some(guard);
            }
            "subtitles" => {
                let path = temp_dir.join(format!("voxforge_vo_sub_{request_id}.srt"));
                let guard = TempFileGuard(path.clone());
                let written =
                    write_field_to_temp(&mut field, &path, MAX_SUBTITLE_BYTES, "subtitles").await?;
                if written > 0 {
                    subtitle_guard = Some(guard);
                }
            }
            "mode" => {
                if let Ok(text) = field.text().await {
                    mode = parse_mux_mode(&text);
                }
            }
            "original_volume" => {
                if let Ok(text) = field.text().await {
                    original_volume = parse_original_volume(&text);
                }
            }
            _ => {}
        }
    }

    let video_path = video_guard.as_ref().map(|g| g.0.clone()).ok_or_else(|| {
        problem(
            StatusCode::BAD_REQUEST,
            "missing-video",
            "Missing Video File",
            "Multipart form must include a 'video' file field.".to_string(),
        )
    })?;
    let audio_path = audio_guard.as_ref().map(|g| g.0.clone()).ok_or_else(|| {
        problem(
            StatusCode::BAD_REQUEST,
            "missing-audio",
            "Missing Audio File",
            "Multipart form must include an 'audio' file field.".to_string(),
        )
    })?;

    let out_path = temp_dir.join(format!("voxforge_vo_out_{request_id}.mp4"));
    let out_guard = TempFileGuard(out_path.clone());
    let options = MuxOptions {
        mode,
        original_volume,
        pad_audio_to_video: true,
    };

    let subtitle_path = subtitle_guard.as_ref().map(|g| g.0.clone());
    let out_path_for_task = out_path.clone();
    tokio::task::spawn_blocking(move || {
        MediaProcessor::mux_video_with_subtitles(
            &video_path,
            &audio_path,
            subtitle_path.as_deref(),
            &out_path_for_task,
            options,
        )
    })
    .await
    .map_err(|e| {
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "mux-task-failed",
            "Video Mux Task Error",
            format!("Video muxing task failed: {e}"),
        )
    })?
    .map_err(|e| {
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "mux-failed",
            "Video Mux Failed",
            e.to_string(),
        )
    })?;

    let bytes = tokio::fs::read(&out_guard.0).await.map_err(|e| {
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "mux-read-failed",
            "Video Output Error",
            format!("Failed reading muxed MP4 output: {e}"),
        )
    })?;

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, HeaderValue::from_static("video/mp4"))
        .header(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_static("attachment; filename=\"voxforge-voiceover.mp4\""),
        )
        .body(axum::body::Body::from(bytes))
        .map_err(|e| {
            problem(
                StatusCode::INTERNAL_SERVER_ERROR,
                "response-build-failed",
                "Response Build Error",
                format!("Failed building MP4 response: {e}"),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitized_extension_and_parsers() {
        assert_eq!(
            sanitized_extension(Some("clip.MOV"), ALLOWED_VIDEO_EXTS, "mp4"),
            "mov"
        );
        assert_eq!(
            sanitized_extension(Some("hack.exe"), ALLOWED_VIDEO_EXTS, "mp4"),
            "mp4"
        );
        assert_eq!(
            sanitized_extension(Some("bed.flac"), ALLOWED_AUDIO_EXTS, "wav"),
            "flac"
        );
        assert_eq!(parse_mux_mode("mix"), MuxAudioMode::Mix);
        assert_eq!(parse_mux_mode("replace"), MuxAudioMode::Replace);
        assert_eq!(parse_original_volume("0.25"), 0.25);
        assert_eq!(parse_original_volume("9.0"), 1.5);
        assert_eq!(parse_original_volume("bad"), 0.35);
    }

    #[test]
    fn test_build_mux_args_replace_pads_and_mix_uses_amix() {
        let replace_args = MediaProcessor::build_mux_args(
            "in.mp4",
            "vo.wav",
            "out.mp4",
            MuxOptions {
                mode: MuxAudioMode::Replace,
                original_volume: 0.3,
                pad_audio_to_video: true,
            },
            true,
        );
        assert!(replace_args.contains(&"-af".to_string()));
        assert!(replace_args.contains(&"apad".to_string()));
        assert!(replace_args.contains(&"1:a:0".to_string()));

        let mix_args = MediaProcessor::build_mux_args(
            "in.mp4",
            "vo.wav",
            "out.mp4",
            MuxOptions {
                mode: MuxAudioMode::Mix,
                original_volume: 0.25,
                pad_audio_to_video: true,
            },
            true,
        );
        assert!(mix_args.contains(&"-filter_complex".to_string()));
        let joined = mix_args.join(" ");
        assert!(joined.contains("volume=0.250"));
        assert!(joined.contains("amix=inputs=2"));
        assert!(joined.contains("alimiter=limit=0.98"));

        // Silent video cleanly falls back to replace+pad even when mix was requested.
        let silent_mix = MediaProcessor::build_mux_args(
            "silent.mp4",
            "vo.wav",
            "out.mp4",
            MuxOptions {
                mode: MuxAudioMode::Mix,
                original_volume: 0.25,
                pad_audio_to_video: true,
            },
            false,
        );
        assert!(!silent_mix.contains(&"-filter_complex".to_string()));
        assert!(silent_mix.contains(&"apad".to_string()));

        let with_subs = MediaProcessor::build_mux_args_with_subtitles(
            "in.mp4",
            "vo.wav",
            Some("captions.srt"),
            "out.mp4",
            MuxOptions {
                mode: MuxAudioMode::Replace,
                original_volume: 0.3,
                pad_audio_to_video: true,
            },
            true,
        );
        assert!(with_subs.contains(&"captions.srt".to_string()));
        assert!(with_subs.contains(&"2:s:0".to_string()));
        assert!(with_subs.contains(&"mov_text".to_string()));
    }
}
