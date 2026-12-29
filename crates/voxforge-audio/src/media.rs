use std::path::{Path, PathBuf};
use std::process::Command;
use tracing::{info, warn};
use voxforge_core::error::VoxForgeError;

fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new(program);
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        cmd
    }
    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

/// Controls how synthesized voice-over audio combines with a source video's existing audio.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MuxAudioMode {
    /// Replace the source video's audio track with the voice-over track.
    Replace,
    /// Mix the voice-over track on top of the source video's original audio (falls back to
    /// `Replace` automatically when the video has no audio stream).
    Mix,
}

/// Options for [`MediaProcessor::mux_video_with_options`].
#[derive(Debug, Clone, Copy)]
pub struct MuxOptions {
    pub mode: MuxAudioMode,
    /// Volume multiplier applied to the original video audio when `mode == Mix` (`0.0..=1.5`).
    pub original_volume: f32,
    /// Pad short voice-over audio with trailing silence so the video is never truncated early.
    pub pad_audio_to_video: bool,
}

impl Default for MuxOptions {
    fn default() -> Self {
        Self {
            mode: MuxAudioMode::Replace,
            original_volume: 0.35,
            pad_audio_to_video: true,
        }
    }
}

/// High-performance media extraction and muxing processor for video dubbing workflows.
pub struct MediaProcessor;

impl MediaProcessor {
    /// Detect the path to the ffprobe executable, preferring a sibling next to `ffmpeg`.
    pub fn ffprobe_path() -> Option<PathBuf> {
        if let Some(ffmpeg) = Self::ffmpeg_path() {
            if let Some(parent) = ffmpeg.parent() {
                let candidate = parent.join(if cfg!(windows) {
                    "ffprobe.exe"
                } else {
                    "ffprobe"
                });
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
        let cmd = if cfg!(windows) { "where.exe" } else { "which" };
        if let Ok(output) = hidden_command(cmd).arg("ffprobe").output() {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                if let Some(line) = stdout.lines().next() {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        return Some(PathBuf::from(trimmed));
                    }
                }
            }
        }
        None
    }

    /// Return true if the media file contains at least one audio stream.
    pub fn has_audio_stream(video_path: impl AsRef<Path>) -> bool {
        let Some(ffprobe) = Self::ffprobe_path() else {
            return false;
        };
        let path_str = match video_path.as_ref().to_str() {
            Some(s) if !s.is_empty() => s,
            _ => return false,
        };
        hidden_command(&ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_type",
                "-of",
                "csv=p=0",
                path_str,
            ])
            .output()
            .map(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
            .unwrap_or(false)
    }

    /// Build the FFmpeg CLI arguments for muxing voice-over audio into video.
    pub fn build_mux_args(
        video_path: &str,
        audio_path: &str,
        out_video_path: &str,
        options: MuxOptions,
        source_has_audio: bool,
    ) -> Vec<String> {
        Self::build_mux_args_with_subtitles(
            video_path,
            audio_path,
            None,
            out_video_path,
            options,
            source_has_audio,
        )
    }

    /// Build FFmpeg CLI arguments with an optional softsub SRT track (`-c:s mov_text`).
    /// Keeps video stream-copied (`-c:v copy`) for near-instant muxing.
    pub fn build_mux_args_with_subtitles(
        video_path: &str,
        audio_path: &str,
        subtitle_path: Option<&str>,
        out_video_path: &str,
        options: MuxOptions,
        source_has_audio: bool,
    ) -> Vec<String> {
        let mut args = vec![
            "-y".to_string(),
            "-i".to_string(),
            video_path.to_string(),
            "-i".to_string(),
            audio_path.to_string(),
        ];

        if let Some(sub) = subtitle_path {
            args.extend(["-i".to_string(), sub.to_string()]);
        }

        if options.mode == MuxAudioMode::Mix && source_has_audio {
            let vol = if options.original_volume.is_finite() {
                options.original_volume.clamp(0.0, 1.5)
            } else {
                0.35
            };
            let filter = format!(
                "[0:a]volume={vol:.3}[orig];[1:a]apad[vo];[orig][vo]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.98[aout]"
            );
            args.extend([
                "-filter_complex".to_string(),
                filter,
                "-map".to_string(),
                "0:v:0".to_string(),
                "-map".to_string(),
                "[aout]".to_string(),
            ]);
        } else {
            if options.pad_audio_to_video {
                args.extend(["-af".to_string(), "apad".to_string()]);
            }
            args.extend([
                "-map".to_string(),
                "0:v:0".to_string(),
                "-map".to_string(),
                "1:a:0".to_string(),
            ]);
        }

        if subtitle_path.is_some() {
            args.extend([
                "-map".to_string(),
                "2:s:0".to_string(),
                "-c:s".to_string(),
                "mov_text".to_string(),
                "-metadata:s:s:0".to_string(),
                "language=eng".to_string(),
            ]);
        }

        args.extend([
            "-c:v".to_string(),
            "copy".to_string(),
            "-c:a".to_string(),
            "aac".to_string(),
            "-shortest".to_string(),
            out_video_path.to_string(),
        ]);
        args
    }

    /// Mux synthesized voice-over audio into video with pad/mix controls.
    pub fn mux_video_with_options(
        video_path: impl AsRef<Path>,
        audio_path: impl AsRef<Path>,
        out_video_path: impl AsRef<Path>,
        options: MuxOptions,
    ) -> Result<(), VoxForgeError> {
        Self::mux_video_with_subtitles(
            video_path,
            audio_path,
            None::<&Path>,
            out_video_path,
            options,
        )
    }

    /// Mux voice-over audio and optional SRT softsub track into an MP4 container.
    pub fn mux_video_with_subtitles(
        video_path: impl AsRef<Path>,
        audio_path: impl AsRef<Path>,
        subtitle_path: Option<impl AsRef<Path>>,
        out_video_path: impl AsRef<Path>,
        options: MuxOptions,
    ) -> Result<(), VoxForgeError> {
        let v_path = video_path.as_ref();
        let a_path = audio_path.as_ref();
        let s_path_ref = subtitle_path.as_ref().map(|p| p.as_ref());
        let out_path = out_video_path.as_ref();

        if !v_path.exists() {
            return Err(VoxForgeError::AudioProcessing(format!(
                "Source video file not found: {}",
                v_path.display()
            )));
        }
        if !a_path.exists() {
            return Err(VoxForgeError::AudioProcessing(format!(
                "Master audio file not found: {}",
                a_path.display()
            )));
        }
        if let Some(sp) = s_path_ref {
            if !sp.exists() {
                return Err(VoxForgeError::AudioProcessing(format!(
                    "Subtitle file not found: {}",
                    sp.display()
                )));
            }
        }

        let ffmpeg = Self::ffmpeg_path().ok_or_else(|| {
            VoxForgeError::AudioProcessing(
                "FFmpeg is required for video muxing but was not found in PATH or VOXFORGE_FFMPEG_PATH".to_string(),
            )
        })?;

        let source_has_audio = options.mode == MuxAudioMode::Mix && Self::has_audio_stream(v_path);
        let args = Self::build_mux_args_with_subtitles(
            v_path.to_str().unwrap_or_default(),
            a_path.to_str().unwrap_or_default(),
            s_path_ref.and_then(|p| p.to_str()),
            out_path.to_str().unwrap_or_default(),
            options,
            source_has_audio,
        );

        info!(
            video = %v_path.display(),
            audio = %a_path.display(),
            has_subtitles = s_path_ref.is_some(),
            output = %out_path.display(),
            mode = ?options.mode,
            source_has_audio,
            "Muxing voice-over audio into video container using FFmpeg"
        );

        let output = hidden_command(&ffmpeg).args(&args).output().map_err(|e| {
            VoxForgeError::AudioProcessing(format!("Failed to spawn FFmpeg process: {e}"))
        })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            warn!(stderr = %stderr, "FFmpeg video muxing failed");
            return Err(VoxForgeError::AudioProcessing(format!(
                "FFmpeg muxing failed: {stderr}"
            )));
        }

        Ok(())
    }
    /// Detect the path to the ffmpeg executable.
    pub fn ffmpeg_path() -> Option<PathBuf> {
        if let Ok(path) = std::env::var("VOXFORGE_FFMPEG_PATH") {
            let p = PathBuf::from(path);
            if p.exists() {
                return Some(p);
            }
        }

        // Check system path
        let cmd = if cfg!(windows) { "where.exe" } else { "which" };
        if let Ok(output) = hidden_command(cmd).arg("ffmpeg").output() {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                if let Some(line) = stdout.lines().next() {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        return Some(PathBuf::from(trimmed));
                    }
                }
            }
        }

        // Direct execution probe fallback: a bare spawn succeeding only proves
        // a process started, so require a successful exit before trusting it.
        if let Ok(output) = hidden_command("ffmpeg").arg("-version").output() {
            if output.status.success() {
                return Some(PathBuf::from("ffmpeg"));
            }
        }

        None
    }

    /// Check whether FFmpeg is available on the host system.
    pub fn is_available() -> bool {
        Self::ffmpeg_path().is_some()
    }

    /// Extract audio stream from a video file into a standard 16-bit mono WAV container.
    pub fn extract_audio(
        video_path: impl AsRef<Path>,
        out_wav_path: impl AsRef<Path>,
        sample_rate: u32,
    ) -> Result<(), VoxForgeError> {
        let v_path = video_path.as_ref();
        let out_path = out_wav_path.as_ref();

        if !v_path.exists() {
            return Err(VoxForgeError::AudioProcessing(format!(
                "Source video file not found: {}",
                v_path.display()
            )));
        }

        let ffmpeg = Self::ffmpeg_path().ok_or_else(|| {
            VoxForgeError::AudioProcessing(
                "FFmpeg is required for video audio extraction but was not found in PATH or VOXFORGE_FFMPEG_PATH".to_string(),
            )
        })?;

        let sample_rate_str = sample_rate.to_string();
        let args = [
            "-y",
            "-i",
            v_path.to_str().unwrap_or_default(),
            "-vn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            &sample_rate_str,
            "-ac",
            "1",
            out_path.to_str().unwrap_or_default(),
        ];

        info!(
            video = %v_path.display(),
            output = %out_path.display(),
            "Extracting audio stream using FFmpeg"
        );

        let output = hidden_command(&ffmpeg).args(args).output().map_err(|e| {
            VoxForgeError::AudioProcessing(format!("Failed to spawn FFmpeg process: {e}"))
        })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            warn!(stderr = %stderr, "FFmpeg audio extraction failed");
            return Err(VoxForgeError::AudioProcessing(format!(
                "FFmpeg extraction failed: {stderr}"
            )));
        }

        Ok(())
    }

    /// Mux synthesized master audio into an existing video stream without re-encoding video.
    pub fn mux_video(
        video_path: impl AsRef<Path>,
        audio_path: impl AsRef<Path>,
        out_video_path: impl AsRef<Path>,
    ) -> Result<(), VoxForgeError> {
        let v_path = video_path.as_ref();
        let a_path = audio_path.as_ref();
        let out_path = out_video_path.as_ref();

        if !v_path.exists() {
            return Err(VoxForgeError::AudioProcessing(format!(
                "Source video file not found: {}",
                v_path.display()
            )));
        }
        if !a_path.exists() {
            return Err(VoxForgeError::AudioProcessing(format!(
                "Master audio file not found: {}",
                a_path.display()
            )));
        }

        let ffmpeg = Self::ffmpeg_path().ok_or_else(|| {
            VoxForgeError::AudioProcessing(
                "FFmpeg is required for video muxing but was not found in PATH or VOXFORGE_FFMPEG_PATH".to_string(),
            )
        })?;

        let args = [
            "-y",
            "-i",
            v_path.to_str().unwrap_or_default(),
            "-i",
            a_path.to_str().unwrap_or_default(),
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-shortest",
            out_path.to_str().unwrap_or_default(),
        ];

        info!(
            video = %v_path.display(),
            audio = %a_path.display(),
            output = %out_path.display(),
            "Muxing master audio into video container using FFmpeg"
        );

        let output = hidden_command(&ffmpeg).args(args).output().map_err(|e| {
            VoxForgeError::AudioProcessing(format!("Failed to spawn FFmpeg process: {e}"))
        })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            warn!(stderr = %stderr, "FFmpeg video muxing failed");
            return Err(VoxForgeError::AudioProcessing(format!(
                "FFmpeg muxing failed: {stderr}"
            )));
        }

        Ok(())
    }

    /// Extract audio from video directly into raw PCM16 samples and sample rate.
    pub fn extract_audio_to_pcm(
        video_path: impl AsRef<Path>,
        sample_rate: u32,
    ) -> Result<(Vec<i16>, u32, u16), VoxForgeError> {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let temp_wav =
            std::env::temp_dir().join(format!("voxforge_demux_{}_{nanos}.wav", std::process::id()));
        let _guard = TempFileGuard(&temp_wav);

        Self::extract_audio(video_path, &temp_wav, sample_rate)?;
        let wav_bytes = std::fs::read(&temp_wav).map_err(|e| {
            VoxForgeError::AudioProcessing(format!("Failed reading extracted audio temp file: {e}"))
        })?;

        crate::wav::WavEncoder::decode_wav_to_pcm16(&wav_bytes)
    }

    /// Mux raw WAV bytes into video container using FFmpeg.
    pub fn mux_video_bytes(
        video_path: impl AsRef<Path>,
        wav_bytes: &[u8],
        out_video_path: impl AsRef<Path>,
    ) -> Result<(), VoxForgeError> {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let temp_wav =
            std::env::temp_dir().join(format!("voxforge_mux_{}_{nanos}.wav", std::process::id()));
        let _guard = TempFileGuard(&temp_wav);

        std::fs::write(&temp_wav, wav_bytes).map_err(|e| {
            VoxForgeError::AudioProcessing(format!("Failed writing temp audio for video mux: {e}"))
        })?;

        Self::mux_video(video_path, &temp_wav, out_video_path)
    }
}

/// RAII guard ensuring temporary filesystem artifacts are always cleaned up on exit or panic.
struct TempFileGuard<'a>(&'a Path);

impl<'a> Drop for TempFileGuard<'a> {
    fn drop(&mut self) {
        if self.0.exists() {
            let _ = std::fs::remove_file(self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_media_processor_missing_file_error() {
        let res = MediaProcessor::extract_audio(
            Path::new("non_existent_file.mp4"),
            Path::new("target/out.wav"),
            24000,
        );
        assert!(res.is_err());
    }

    #[test]
    fn test_media_processor_availability_probe() {
        let avail = MediaProcessor::is_available();
        let path = MediaProcessor::ffmpeg_path();
        assert_eq!(avail, path.is_some());
    }

    #[test]
    fn test_temp_file_guard_cleanup() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let temp_dir = std::env::temp_dir();
        let candidate = temp_dir.join(format!(
            "voxforge_guard_test_{}_{nanos}.tmp",
            std::process::id()
        ));
        let temp_path = if std::fs::write(&candidate, b"test payload").is_ok() {
            candidate
        } else {
            let local_tmp = std::path::PathBuf::from("target").join("tmp");
            let _ = std::fs::create_dir_all(&local_tmp);
            let local_path = local_tmp.join(format!(
                "voxforge_guard_test_{}_{nanos}.tmp",
                std::process::id()
            ));
            if std::fs::write(&local_path, b"test payload").is_ok() {
                local_path
            } else {
                return; // Environment does not allow file creation in tests
            }
        };
        assert!(temp_path.exists());
        {
            let _guard = TempFileGuard(&temp_path);
            assert!(temp_path.exists());
        }
        assert!(!temp_path.exists());
    }
}
