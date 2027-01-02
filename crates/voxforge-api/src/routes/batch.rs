//! POST /v1/audio/batch — script/CSV batch renderer with a downloadable WAV ZIP.
//!
//! Every line is synthesized through the same speaker/cloned-profile path as
//! `/v1/audio/dub`, encoded as its own 16-bit 24 kHz mono WAV, and packed with
//! an SRT timing sheet and a SHA-256 manifest into one stored (uncompressed)
//! ZIP. Stored ZIP is deliberate: WAVs are already PCM and compressing them
//! burns CPU and RAM for almost no size win.

use std::io::Write;

use axum::{
    extract::State,
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use voxforge_audio::WavEncoder;
use voxforge_core::error::ProblemDetails;
use voxforge_core::models::AudioContainerFormat;

use crate::routes::dub::{resample_line, synthesize_script_line, ScriptLineSynthesis};
use crate::state::AppState;

const MAX_BATCH_LINES: usize = 200;
const MAX_LINE_CHARS: usize = 10_000;
const MAX_TOTAL_CHARS: usize = 200_000;
const MAX_GAP_MS: u32 = 60_000;
const SAMPLE_RATE: u32 = 24_000;
/// 20 minutes of total rendered audio per batch keeps memory bounded.
const MAX_TOTAL_SAMPLES: usize = 20 * 60 * SAMPLE_RATE as usize;

#[derive(Debug, Deserialize)]
pub struct BatchRenderRequest {
    /// Lines to render in order.
    pub lines: Vec<BatchRenderLine>,
    /// Voice used when a line omits its own `voice`.
    #[serde(default)]
    pub default_voice: Option<String>,
    /// Silence inserted between cues in the generated SRT timing sheet (ms).
    /// Defaults to 150 ms. Individual WAV files stay tight (no inserted gap).
    #[serde(default)]
    pub gap_ms: Option<u32>,
    /// Include `captions.srt` in the ZIP. Defaults to true.
    #[serde(default)]
    pub include_srt: Option<bool>,
    /// Optional output archive name (sanitized, `.zip` enforced).
    #[serde(default)]
    pub zip_name: Option<String>,
    /// Explicit opt-in to non-neural Tone Match (Edge-TTS + DSP) for legacy
    /// cloned profiles when no cloning-capable neural sidecar is ready.
    #[serde(default)]
    pub allow_tone_match: bool,
}

#[derive(Debug, Deserialize)]
pub struct BatchRenderLine {
    /// Optional stable id / filename stem (e.g. `scene-01`).
    #[serde(default)]
    pub id: Option<String>,
    /// Voice id or cloned profile id. Falls back to `default_voice`.
    #[serde(default)]
    pub voice: Option<String>,
    /// Alias for `voice`, matching dub-script terminology.
    #[serde(default)]
    pub speaker: Option<String>,
    pub text: String,
    #[serde(default)]
    pub speed: Option<f32>,
    #[serde(default)]
    pub pitch: Option<f32>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub instruct: Option<String>,
    #[serde(default)]
    pub seed: Option<u64>,
}

#[derive(Debug, Serialize)]
struct BatchManifestLine {
    index: usize,
    id: String,
    voice: String,
    filename: String,
    text_chars: usize,
    speed: f32,
    pitch: f32,
    language: Option<String>,
    duration_seconds: f64,
    start_seconds: f64,
    end_seconds: f64,
    bytes: usize,
    sha256: String,
    /// Backend actually used for this line (e.g. `omnivoice`, `local-dsp`).
    #[serde(skip_serializing_if = "Option::is_none")]
    backend: Option<String>,
    /// Device used by the backend when reported.
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<String>,
    /// User-facing warnings reported for this line.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
struct BatchManifest {
    generated_at: String,
    sample_rate: u32,
    gap_ms: u32,
    line_count: usize,
    total_duration_seconds: f64,
    srt_included: bool,
    lines: Vec<BatchManifestLine>,
}

fn problem(
    status: StatusCode,
    problem_type: &str,
    title: &str,
    detail: impl Into<String>,
) -> (StatusCode, Json<ProblemDetails>) {
    (
        status,
        Json(ProblemDetails {
            problem_type: format!("https://www.voxforge.run.place/errors/{problem_type}"),
            title: title.to_string(),
            status: status.as_u16(),
            detail: detail.into(),
            instance: "/v1/audio/batch".to_string(),
        }),
    )
}

/// Lowercase ASCII filename slug; non-Latin ids fall back to `line`.
pub(crate) fn filename_slug(input: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "line".to_string()
    } else {
        trimmed
    }
}

pub(crate) fn sanitize_zip_name(input: Option<&str>) -> String {
    let raw = input.unwrap_or("voxforge-batch");
    // Strip any directory component or control characters; keep a harmless stem.
    let stem_raw = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("voxforge-batch")
        .trim();
    let stem = stem_raw
        .strip_suffix(".zip")
        .or_else(|| stem_raw.strip_suffix(".ZIP"))
        .unwrap_or(stem_raw);
    let mut clean: String = stem
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ' ' | '.'))
        .collect();
    clean = clean.trim_matches(['.', ' ']).to_string();
    if clean.is_empty() {
        clean = "voxforge-batch".to_string();
    }
    if clean.len() > 80 {
        clean.truncate(80);
    }
    format!("{clean}.zip")
}

fn format_srt_time(seconds: f64) -> String {
    let total_ms = (seconds.max(0.0) * 1000.0).round() as u64;
    let ms = total_ms % 1000;
    let total_s = total_ms / 1000;
    let s = total_s % 60;
    let total_m = total_s / 60;
    let m = total_m % 60;
    let h = total_m / 60;
    format!("{h:02}:{m:02}:{s:02},{ms:03}")
}

pub(crate) fn build_srt(cues: &[(f64, f64, String)]) -> String {
    let mut out = String::new();
    for (i, (start, end, text)) in cues.iter().enumerate() {
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            i + 1,
            format_srt_time(*start),
            format_srt_time(*end),
            text.trim()
        ));
    }
    out
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

/// Minimal stored-entry ZIP writer (PKZIP 2.0, UTF-8 names, no compression).
pub(crate) fn build_stored_zip(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    // DOS date 1980-01-01, time 00:00:00 — deterministic archives.
    const DOS_TIME: u16 = 0;
    const DOS_DATE: u16 = 0x0021;
    const FLAGS_UTF8: u16 = 0x0800;

    for (name, data) in entries {
        let offset = out.len() as u32;
        let name_bytes = name.as_bytes();
        let crc = crc32(data);
        let size = data.len() as u32;

        // Local file header
        let _ = out.write_all(&0x0403_4b50u32.to_le_bytes());
        let _ = out.write_all(&20u16.to_le_bytes()); // version needed
        let _ = out.write_all(&FLAGS_UTF8.to_le_bytes());
        let _ = out.write_all(&0u16.to_le_bytes()); // stored
        let _ = out.write_all(&DOS_TIME.to_le_bytes());
        let _ = out.write_all(&DOS_DATE.to_le_bytes());
        let _ = out.write_all(&crc.to_le_bytes());
        let _ = out.write_all(&size.to_le_bytes());
        let _ = out.write_all(&size.to_le_bytes());
        let _ = out.write_all(&(name_bytes.len() as u16).to_le_bytes());
        let _ = out.write_all(&0u16.to_le_bytes());
        let _ = out.write_all(name_bytes);
        let _ = out.write_all(data);

        // Central directory record
        let _ = central.write_all(&0x0201_4b50u32.to_le_bytes());
        let _ = central.write_all(&20u16.to_le_bytes()); // version made by
        let _ = central.write_all(&20u16.to_le_bytes()); // version needed
        let _ = central.write_all(&FLAGS_UTF8.to_le_bytes());
        let _ = central.write_all(&0u16.to_le_bytes()); // stored
        let _ = central.write_all(&DOS_TIME.to_le_bytes());
        let _ = central.write_all(&DOS_DATE.to_le_bytes());
        let _ = central.write_all(&crc.to_le_bytes());
        let _ = central.write_all(&size.to_le_bytes());
        let _ = central.write_all(&size.to_le_bytes());
        let _ = central.write_all(&(name_bytes.len() as u16).to_le_bytes());
        let _ = central.write_all(&0u16.to_le_bytes()); // extra len
        let _ = central.write_all(&0u16.to_le_bytes()); // comment len
        let _ = central.write_all(&0u16.to_le_bytes()); // disk start
        let _ = central.write_all(&0u16.to_le_bytes()); // internal attrs
        let _ = central.write_all(&0u32.to_le_bytes()); // external attrs
        let _ = central.write_all(&offset.to_le_bytes());
        let _ = central.write_all(name_bytes);
    }

    let central_offset = out.len() as u32;
    let central_size = central.len() as u32;
    out.extend_from_slice(&central);
    let count = entries.len() as u16;
    let _ = out.write_all(&0x0605_4b50u32.to_le_bytes());
    let _ = out.write_all(&0u16.to_le_bytes()); // disk number
    let _ = out.write_all(&0u16.to_le_bytes()); // cd start disk
    let _ = out.write_all(&count.to_le_bytes());
    let _ = out.write_all(&count.to_le_bytes());
    let _ = out.write_all(&central_size.to_le_bytes());
    let _ = out.write_all(&central_offset.to_le_bytes());
    let _ = out.write_all(&0u16.to_le_bytes()); // comment len
    out
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

/// Validate the batch and resolve each line's voice. Returns resolved voice ids.
fn resolve_line_voice<'a>(
    line: &'a BatchRenderLine,
    default_voice: Option<&'a str>,
) -> Option<&'a str> {
    line.voice
        .as_deref()
        .or(line.speaker.as_deref())
        .or(default_voice)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// `POST /v1/audio/batch` — render a batch of lines into a downloadable ZIP.
pub async fn render_batch(
    State(state): State<AppState>,
    Json(body): Json<BatchRenderRequest>,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    if body.lines.is_empty() {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "empty-script",
            "Empty Batch Script",
            "The 'lines' array must contain at least one line",
        ));
    }
    if body.lines.len() > MAX_BATCH_LINES {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "script-too-long",
            "Batch Too Large",
            format!("A batch can contain at most {MAX_BATCH_LINES} lines"),
        ));
    }

    let gap_ms = body.gap_ms.unwrap_or(150).min(MAX_GAP_MS);
    let include_srt = body.include_srt.unwrap_or(true);
    let zip_name = sanitize_zip_name(body.zip_name.as_deref());

    let mut total_chars = 0usize;
    let mut voices: Vec<String> = Vec::with_capacity(body.lines.len());
    for (i, line) in body.lines.iter().enumerate() {
        let text = line.text.trim();
        if text.is_empty() {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "empty-line",
                "Empty Script Line",
                format!("Batch line {} has empty 'text'", i + 1),
            ));
        }
        let text_chars = line.text.chars().count();
        if line.text.len() > MAX_LINE_CHARS.saturating_mul(4) || text_chars > MAX_LINE_CHARS {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "line-too-long",
                "Script Line Too Long",
                format!(
                    "Batch line {} exceeds the {MAX_LINE_CHARS} character limit",
                    i + 1
                ),
            ));
        }
        total_chars += text_chars;
        if total_chars > MAX_TOTAL_CHARS {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "batch-too-large",
                "Batch Too Large",
                format!("Batch text exceeds the {MAX_TOTAL_CHARS} character limit"),
            ));
        }
        let Some(voice) = resolve_line_voice(line, body.default_voice.as_deref()) else {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "missing-speaker",
                "Missing Voice",
                format!(
                    "Batch line {} has no 'voice' and no 'default_voice' was provided",
                    i + 1
                ),
            ));
        };
        if let Some(ref lang) = line.language {
            if !voxforge_engine::qwen3::is_valid_language_code(lang) {
                return Err(problem(
                    StatusCode::BAD_REQUEST,
                    "invalid-parameter",
                    "Invalid Language Code",
                    format!(
                        "Batch line {} has invalid 'language' '{}' (expected BCP-47 e.g. en-US, ml-IN, or AUTO)",
                        i + 1,
                        lang.trim()
                    ),
                ));
            }
        }
        voices.push(voice.to_string());
    }

    let mut entries: Vec<(String, Vec<u8>)> = Vec::with_capacity(body.lines.len() + 2);
    let mut manifest_lines: Vec<BatchManifestLine> = Vec::with_capacity(body.lines.len());
    let mut cues: Vec<(f64, f64, String)> = Vec::with_capacity(body.lines.len());
    let mut cursor_seconds = 0.0f64;
    let mut total_samples = 0usize;
    let gap_seconds = gap_ms as f64 / 1000.0;

    for (i, line) in body.lines.iter().enumerate() {
        let voice = &voices[i];
        let speed = line.speed.unwrap_or(1.0).clamp(0.25, 4.0);
        let pitch = line.pitch.unwrap_or(0.0).clamp(-50.0, 50.0);

        let (pcm_raw, src_rate, meta) = synthesize_script_line(
            &state,
            ScriptLineSynthesis {
                speaker: voice,
                text: line.text.trim(),
                language: line.language.as_deref(),
                instruct: line.instruct.as_deref(),
                speed,
                pitch,
                seed: line.seed,
                precision: Some(16),
                format: AudioContainerFormat::Wav,
                allow_tone_match: body.allow_tone_match,
                instance: "/v1/audio/batch",
            },
        )
        .await?;

        let pcm = resample_line(pcm_raw, src_rate, SAMPLE_RATE);
        if pcm.is_empty() {
            return Err(problem(
                StatusCode::INTERNAL_SERVER_ERROR,
                "empty-synthesis",
                "Empty Synthesis",
                format!("Batch line {} produced no audio", i + 1),
            ));
        }
        total_samples = total_samples.saturating_add(pcm.len());
        if total_samples > MAX_TOTAL_SAMPLES {
            return Err(problem(
                StatusCode::PAYLOAD_TOO_LARGE,
                "batch-too-long",
                "Batch Audio Too Long",
                format!(
                    "Rendered batch would exceed the {} minute safety cap; split it into smaller batches",
                    MAX_TOTAL_SAMPLES / SAMPLE_RATE as usize / 60
                ),
            ));
        }

        let wav = WavEncoder::encode_pcm_to_wav_with_precision(&pcm, SAMPLE_RATE, 1, 16).map_err(
            |e| {
                problem(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "encoding-failure",
                    "Audio Encoding Error",
                    e.to_string(),
                )
            },
        )?;
        let duration = pcm.len() as f64 / SAMPLE_RATE as f64;
        let id = line
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("line-{:03}", i + 1));
        let filename = format!("audio/{:03}-{}.wav", i + 1, filename_slug(&id));
        let bytes_len = wav.len();
        let sha256 = sha256_hex(&wav);

        manifest_lines.push(BatchManifestLine {
            index: i + 1,
            id,
            voice: voice.clone(),
            filename: filename.clone(),
            text_chars: line.text.chars().count(),
            speed,
            pitch,
            language: line.language.clone(),
            duration_seconds: duration,
            start_seconds: cursor_seconds,
            end_seconds: cursor_seconds + duration,
            bytes: bytes_len,
            sha256,
            backend: meta.backend,
            device: meta.device,
            warnings: meta.warnings,
        });
        cues.push((cursor_seconds, cursor_seconds + duration, line.text.clone()));
        cursor_seconds += duration + gap_seconds;
        entries.push((filename, wav));
    }

    if include_srt {
        entries.push(("captions.srt".to_string(), build_srt(&cues).into_bytes()));
    }

    let total_duration_seconds = manifest_lines
        .iter()
        .map(|l| l.duration_seconds)
        .sum::<f64>();
    let manifest = BatchManifest {
        generated_at: chrono::Utc::now().to_rfc3339(),
        sample_rate: SAMPLE_RATE,
        gap_ms,
        line_count: manifest_lines.len(),
        total_duration_seconds,
        srt_included: include_srt,
        lines: manifest_lines,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| {
        problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "manifest-failure",
            "Manifest Serialization Error",
            e.to_string(),
        )
    })?;
    entries.push(("manifest.json".to_string(), manifest_bytes));

    let zip = build_stored_zip(&entries);
    let zip_sha = sha256_hex(&zip);
    let safe_ascii_name: String = zip_name
        .chars()
        .map(|c| if c.is_ascii() { c } else { '_' })
        .collect();

    let mut response = zip.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/zip"),
    );
    if let Ok(value) = HeaderValue::from_str(&format!("attachment; filename=\"{safe_ascii_name}\""))
    {
        headers.insert(header::CONTENT_DISPOSITION, value);
    }
    if let Ok(value) = HeaderValue::from_str(&zip_sha) {
        headers.insert("x-voxforge-zip-sha256", value);
    }
    if let Ok(value) = HeaderValue::from_str(&manifest.line_count.to_string()) {
        headers.insert("x-voxforge-batch-lines", value);
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_crc32_known_vector() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    }

    #[test]
    fn test_stored_zip_has_local_central_and_eocd() {
        let zip = build_stored_zip(&[
            ("hello.txt".to_string(), b"world".to_vec()),
            ("audio/001-a.wav".to_string(), vec![1, 2, 3, 4]),
        ]);
        assert_eq!(&zip[0..4], &0x0403_4b50u32.to_le_bytes());
        let eocd = zip
            .windows(4)
            .rposition(|w| w == 0x0605_4b50u32.to_le_bytes())
            .expect("EOCD missing");
        let count = u16::from_le_bytes([zip[eocd + 10], zip[eocd + 11]]);
        assert_eq!(count, 2);
        // Central directory offset and size must land inside the archive.
        let cd_size = u32::from_le_bytes(zip[eocd + 12..eocd + 16].try_into().unwrap());
        let cd_offset = u32::from_le_bytes(zip[eocd + 16..eocd + 20].try_into().unwrap());
        assert_eq!(cd_offset as usize + cd_size as usize, eocd);
        assert_eq!(
            &zip[cd_offset as usize..cd_offset as usize + 4],
            &0x0201_4b50u32.to_le_bytes()
        );
    }

    #[test]
    fn test_slug_and_zip_name_are_safe() {
        assert_eq!(filename_slug("Scene 01: Intro!"), "scene-01-intro");
        assert_eq!(filename_slug("../../evil"), "evil");
        assert_eq!(filename_slug("മലയാളം"), "line");
        assert_eq!(sanitize_zip_name(Some("../../etc/passwd")), "passwd.zip");
        assert_eq!(sanitize_zip_name(Some("my batch.ZIP")), "my batch.zip");
        assert_eq!(sanitize_zip_name(None), "voxforge-batch.zip");
    }

    #[test]
    fn test_srt_time_formatting() {
        assert_eq!(format_srt_time(0.0), "00:00:00,000");
        assert_eq!(format_srt_time(3661.234), "01:01:01,234");
        let srt = build_srt(&[
            (0.0, 1.5, "Hello".to_string()),
            (2.0, 3.0, "World".to_string()),
        ]);
        assert!(srt.contains("1\n00:00:00,000 --> 00:00:01,500\nHello"));
        assert!(srt.contains("2\n00:00:02,000 --> 00:00:03,000\nWorld"));
    }

    #[test]
    fn test_batch_line_resolves_voice_precedence() {
        let line = BatchRenderLine {
            id: None,
            voice: None,
            speaker: Some("speaker-voice".to_string()),
            text: "hi".to_string(),
            speed: None,
            pitch: None,
            language: None,
            instruct: None,
            seed: None,
        };
        assert_eq!(
            resolve_line_voice(&line, Some("default")),
            Some("speaker-voice")
        );
        let line2 = BatchRenderLine {
            voice: None,
            speaker: None,
            ..line
        };
        assert_eq!(resolve_line_voice(&line2, Some("default")), Some("default"));
        assert_eq!(resolve_line_voice(&line2, None), None);
    }
}
