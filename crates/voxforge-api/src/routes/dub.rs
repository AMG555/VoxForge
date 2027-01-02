//! POST /v1/audio/dub — multi-speaker script dubbing.
//!
//! Takes a script with timed cue entries (speaker + text + optional start/end)
//! and synthesizes each line with the assigned voice, returning a single
//! mixed WAV file whose total duration covers all cues.
//!
//! Ships multi-speaker video/audio dialogue dubbing as a first-class API operation.

use axum::{
    body::{Body, Bytes},
    extract::State,
    http::{header, HeaderValue, StatusCode},
    response::Response,
    Json,
};
use futures::stream::poll_fn;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::mpsc;
use voxforge_audio::WavEncoder;
use voxforge_core::error::{ProblemDetails, VoxForgeError};
use voxforge_core::models::AudioContainerFormat;
use voxforge_engine::{ClonedSynthesisMeta, SynthesisRequest};

use crate::state::AppState;

type DubHttpError = (StatusCode, Json<ProblemDetails>);

/// Maximum allowed cue start offset (1 hour). Bounds the mixed output buffer so a
/// client-supplied `start_seconds` cannot force a multi-gigabyte allocation.
const MAX_CUE_START_SECONDS: f64 = 3600.0;

/// Maximum allowed inter-line gap (1 minute). An unbounded gap would push the
/// sequential cursor past the mixed-buffer cap and silently drop later lines.
const MAX_GAP_MS: u32 = 60_000;

/// A single dialogue line in the dubbing script.
#[derive(Debug, Deserialize)]
pub struct DubScriptLine {
    /// Voice/speaker identifier (voice id or cloned profile id).
    pub speaker: String,
    /// Text spoken in this line.
    pub text: String,
    /// Optional start time offset in seconds for silence-padded placement.
    /// When omitted lines are concatenated sequentially.
    #[serde(default)]
    pub start_seconds: Option<f64>,
    /// Optional speaking speed for this line (default 1.0).
    #[serde(default)]
    pub speed: Option<f32>,
    /// Optional pitch shift in semitones for this line (default 0.0).
    #[serde(default)]
    pub pitch: Option<f32>,
    /// Optional explicit output language / dialect for cross-lingual synthesis & number normalization.
    #[serde(default)]
    pub language: Option<String>,
    /// Optional natural-language delivery instruction.
    #[serde(default)]
    pub instruct: Option<String>,
    /// Optional deterministic seed.
    #[serde(default)]
    pub seed: Option<u64>,
}

/// Request body for POST /v1/audio/dub.
#[derive(Debug, Deserialize)]
pub struct DubRequest {
    /// Ordered list of script lines to synthesize and merge.
    pub script: Vec<DubScriptLine>,
    /// Gap in milliseconds between sequentially-placed lines (used when
    /// `start_seconds` is not provided). Default: 0.
    #[serde(default)]
    pub gap_ms: Option<u32>,
    /// Audio output format (wav / pcm). Default: wav.
    #[serde(default)]
    pub response_format: Option<AudioContainerFormat>,
    /// Optional bit depth precision (16 = standard PCM, 24 = studio master, 32 = 32-bit float).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precision: Option<u16>,
    /// Optional studio mastering pass (EQ + 3:1 broadcast compressor + de-esser + peak safety).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mastering: Option<bool>,
    /// Explicit opt-in to non-neural Tone Match (Edge-TTS + DSP) for legacy
    /// cloned profiles when no cloning-capable neural sidecar is ready.
    #[serde(default)]
    pub allow_tone_match: bool,
}

/// Per-line synthesis result returned alongside the mixed audio.
#[derive(Debug, Serialize)]
pub struct DubLineResult {
    pub speaker: String,
    pub start_seconds: f64,
    pub duration_seconds: f64,
    /// Backend actually used for this line (e.g. `omnivoice`, `local-dsp`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    /// Device used by the backend when reported.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// User-facing warnings reported for this line.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub warnings: Vec<String>,
}

/// Response body for POST /v1/audio/dub.
#[derive(Debug, Serialize)]
pub struct DubResponse {
    /// Base64-encoded mixed audio.
    pub audio_base64: String,
    /// Total duration of the mixed output in seconds.
    pub total_duration_seconds: f64,
    /// Per-line timing breakdown.
    pub lines: Vec<DubLineResult>,
    /// Sample rate of the output audio.
    pub sample_rate: u32,
    /// Container format actually produced (echoed from the request).
    pub response_format: AudioContainerFormat,
    /// MIME type corresponding to `response_format`.
    pub content_type: String,
}

/// One NDJSON progress line emitted by `POST /v1/audio/dub/stream`.
#[derive(Debug, Serialize)]
struct DubProgressEvent {
    #[serde(rename = "type")]
    event_type: &'static str,
    stage: &'static str,
    line_count: usize,
    completed_lines: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    line_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    speaker: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_seconds: Option<f64>,
}

impl DubProgressEvent {
    fn line_start(line_index: usize, line_count: usize, speaker: &str) -> Self {
        Self {
            event_type: "progress",
            stage: "line_start",
            line_count,
            completed_lines: line_index,
            line_index: Some(line_index),
            speaker: Some(speaker.to_string()),
            duration_seconds: None,
        }
    }

    fn line_done(
        line_index: usize,
        line_count: usize,
        speaker: &str,
        duration_seconds: f64,
    ) -> Self {
        Self {
            event_type: "progress",
            stage: "line_done",
            line_count,
            completed_lines: line_index + 1,
            line_index: Some(line_index),
            speaker: Some(speaker.to_string()),
            duration_seconds: Some(duration_seconds),
        }
    }

    fn stage(stage: &'static str, line_count: usize) -> Self {
        Self {
            event_type: "progress",
            stage,
            line_count,
            completed_lines: line_count,
            line_index: None,
            speaker: None,
            duration_seconds: None,
        }
    }
}

fn cancelled_problem() -> DubHttpError {
    (
        StatusCode::BAD_REQUEST,
        Json(ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/render-cancelled".to_string(),
            title: "Render Cancelled".to_string(),
            status: 400,
            detail: "The client disconnected before dubbing completed.".to_string(),
            instance: "/v1/audio/dub/stream".to_string(),
        }),
    )
}

/// Validate a dub request before any synthesis starts. Shared by the JSON and
/// NDJSON streaming handlers so malformed scripts get a real 400 status instead
/// of an HTTP 200 stream that only fails later.
fn validate_dub_request(body: &DubRequest) -> Result<(), DubHttpError> {
    if body.script.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/empty-script".to_string(),
                title: "Empty Dubbing Script".to_string(),
                status: 400,
                detail: "The 'script' array must contain at least one line".to_string(),
                instance: "/v1/audio/dub".to_string(),
            }),
        ));
    }

    if body.script.len() > 500 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/script-too-long".to_string(),
                title: "Script Too Long".to_string(),
                status: 400,
                detail: "The 'script' array cannot exceed 500 lines per request".to_string(),
                instance: "/v1/audio/dub".to_string(),
            }),
        ));
    }

    for (i, line) in body.script.iter().enumerate() {
        if line.text.trim().is_empty() {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/empty-line".to_string(),
                    title: "Empty Script Line".to_string(),
                    status: 400,
                    detail: format!("Script line {} has empty 'text'", i),
                    instance: "/v1/audio/dub".to_string(),
                }),
            ));
        }
        if line.text.len() > 10_000 {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/line-too-long".to_string(),
                    title: "Script Line Too Long".to_string(),
                    status: 400,
                    detail: format!("Script line {} exceeds 10,000 character limit", i),
                    instance: "/v1/audio/dub".to_string(),
                }),
            ));
        }
        if line.speaker.trim().is_empty() {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/missing-speaker"
                        .to_string(),
                    title: "Missing Speaker".to_string(),
                    status: 400,
                    detail: format!("Script line {} has empty 'speaker'", i),
                    instance: "/v1/audio/dub".to_string(),
                }),
            ));
        }
        if let Some(ref lang) = line.language {
            if !voxforge_engine::qwen3::is_valid_language_code(lang) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/invalid-parameter".to_string(),
                        title: "Invalid Language Code".to_string(),
                        status: 400,
                        detail: format!(
                            "Script line {} has invalid 'language' '{}' (expected BCP-47 e.g. en-US, ml-IN, or AUTO)",
                            i,
                            lang.trim()
                        ),
                        instance: "/v1/audio/dub".to_string(),
                    }),
                ));
            }
        }
        // `start_seconds` drives the size of the mixed output buffer, so an
        // unbounded value would allocate an arbitrarily large `Vec` (OOM /
        // process abort). Cap each cue to a sane offset.
        if let Some(secs) = line.start_seconds {
            if !secs.is_finite() || secs < 0.0 || secs > MAX_CUE_START_SECONDS {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/invalid-start-seconds"
                            .to_string(),
                        title: "Invalid Start Time".to_string(),
                        status: 400,
                        detail: format!(
                            "Script line {} has 'start_seconds' out of range (0..={MAX_CUE_START_SECONDS})",
                            i
                        ),
                        instance: "/v1/audio/dub".to_string(),
                    }),
                ));
            }
        }
    }

    // Validate the requested bit depth up front: the encoder treats any value
    // other than 24/32 as 16-bit, so an unsupported value would silently
    // downgrade the output instead of erroring.
    if let Some(p) = body.precision {
        if !matches!(p, 16 | 24 | 32) {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/invalid-precision"
                        .to_string(),
                    title: "Invalid Audio Precision".to_string(),
                    status: 400,
                    detail: format!("'precision' must be 16, 24, or 32 (got {p})"),
                    instance: "/v1/audio/dub".to_string(),
                }),
            ));
        }
    }

    Ok(())
}

/// `POST /v1/audio/dub` — synthesize a multi-speaker script and return mixed audio.
pub async fn dub_script(
    State(state): State<AppState>,
    Json(body): Json<DubRequest>,
) -> Result<Json<DubResponse>, DubHttpError> {
    validate_dub_request(&body)?;
    render_dub_validated(&state, &body, |_| true)
        .await
        .map(Json)
        .map_err(|problem| {
            if problem.1 .0.problem_type == "https://www.voxforge.run.place/errors/render-cancelled"
            {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/synthesis-failure"
                            .to_string(),
                        title: "Synthesis Failed".to_string(),
                        status: 500,
                        detail: "Dubbing render was cancelled unexpectedly".to_string(),
                        instance: "/v1/audio/dub".to_string(),
                    }),
                )
            } else {
                problem
            }
        })
}

/// `POST /v1/audio/dub/stream` — same dubbing pipeline as `/v1/audio/dub`, but
/// streams NDJSON progress events as each script line is synthesized, then a
/// final `complete` event carrying the `DubResponse` (or an `error` event if a
/// later synthesis/encoding step fails after the 200 response has started).
pub async fn dub_script_stream(
    State(state): State<AppState>,
    Json(body): Json<DubRequest>,
) -> Result<Response, DubHttpError> {
    validate_dub_request(&body)?;

    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        let emit = |event: DubProgressEvent| -> bool {
            match serde_json::to_string(&event) {
                Ok(line) => tx.send(format!("{line}\n")).is_ok(),
                Err(_) => false,
            }
        };

        match render_dub_validated(&state, &body, emit).await {
            Ok(response) => {
                let payload = json!({ "type": "complete", "response": response });
                if let Ok(line) = serde_json::to_string(&payload) {
                    let _ = tx.send(format!("{line}\n"));
                }
            }
            Err((status, Json(details))) => {
                if details.problem_type != "https://www.voxforge.run.place/errors/render-cancelled"
                {
                    let payload = json!({
                        "type": "error",
                        "status": status.as_u16(),
                        "error": details,
                    });
                    if let Ok(line) = serde_json::to_string(&payload) {
                        let _ = tx.send(format!("{line}\n"));
                    }
                }
            }
        }
    });

    let stream = poll_fn(move |cx| match rx.poll_recv(cx) {
        std::task::Poll::Ready(Some(line)) => {
            std::task::Poll::Ready(Some(Ok::<_, std::io::Error>(Bytes::from(line))))
        }
        std::task::Poll::Ready(None) => std::task::Poll::Ready(None),
        std::task::Poll::Pending => std::task::Poll::Pending,
    });

    Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
        )
        .header(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"))
        .header(
            header::TRANSFER_ENCODING,
            HeaderValue::from_static("chunked"),
        )
        .header("x-accel-buffering", HeaderValue::from_static("no"))
        .body(Body::from_stream(stream))
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/stream-failure"
                        .to_string(),
                    title: "Streaming Error".to_string(),
                    status: 500,
                    detail: format!("Could not start dubbing progress stream: {e}"),
                    instance: "/v1/audio/dub/stream".to_string(),
                }),
            )
        })
}

async fn render_dub_validated(
    state: &AppState,
    body: &DubRequest,
    mut emit: impl FnMut(DubProgressEvent) -> bool,
) -> Result<DubResponse, DubHttpError> {
    let sample_rate: u32 = 24_000;
    let gap_samples = {
        let gap_ms = body.gap_ms.unwrap_or(0).min(MAX_GAP_MS) as usize;
        (gap_ms * sample_rate as usize) / 1000
    };
    let format = body.response_format.unwrap_or(AudioContainerFormat::Wav);

    // Synthesize each line and collect PCM segments with their target offsets.
    struct Segment {
        start_sample: usize,
        pcm: Vec<i16>,
        speaker: String,
        meta: ClonedSynthesisMeta,
    }

    let mut segments: Vec<Segment> = Vec::with_capacity(body.script.len());
    let mut sequential_cursor: usize = 0; // Used when start_seconds is not given.

    let line_count = body.script.len();

    for (line_index, line) in body.script.iter().enumerate() {
        if !emit(DubProgressEvent::line_start(
            line_index,
            line_count,
            &line.speaker,
        )) {
            return Err(cancelled_problem());
        }
        let speed = line.speed.unwrap_or(1.0).clamp(0.25, 4.0);
        let pitch = line.pitch.unwrap_or(0.0).clamp(-50.0, 50.0);

        let (pcm_raw, src_rate, meta) = synthesize_script_line(
            state,
            ScriptLineSynthesis {
                speaker: &line.speaker,
                text: &line.text,
                language: line.language.as_deref(),
                instruct: line.instruct.as_deref(),
                speed,
                pitch,
                seed: line.seed,
                precision: body.precision,
                format,
                allow_tone_match: body.allow_tone_match,
                instance: "/v1/audio/dub",
            },
        )
        .await?;

        // Engines do not share one sample rate (Piper renders 22.05 kHz), and a dub
        // can mix speakers from different engines into a single buffer. Resample each
        // line to the canonical mix rate so it never plays at the wrong speed/pitch or
        // reports a duration that does not match the audio.
        let pcm = resample_line(pcm_raw, src_rate, sample_rate);
        let line_duration_seconds = pcm.len() as f64 / sample_rate as f64;
        if !emit(DubProgressEvent::line_done(
            line_index,
            line_count,
            &line.speaker,
            line_duration_seconds,
        )) {
            return Err(cancelled_problem());
        }

        let start_sample = if let Some(secs) = line.start_seconds {
            (secs * sample_rate as f64).round() as usize
        } else {
            sequential_cursor
        };

        sequential_cursor = start_sample + pcm.len() + gap_samples;
        segments.push(Segment {
            start_sample,
            pcm,
            speaker: line.speaker.clone(),
            meta,
        });
    }

    // Compute total length. Defense-in-depth cap in case a segment's own PCM is
    // unexpectedly long; `start_seconds` is already range-checked above.
    let max_total_samples = (MAX_CUE_START_SECONDS as usize + 60) * sample_rate as usize;

    // A line whose PCM lands past the safety cap used to be silently dropped from
    // the mixed buffer while still appearing in `lines` metadata, so the client got
    // truncated audio and a per-line breakdown claiming audio that is not there.
    // Reject the request instead of returning a partially rendered dub.
    if let Some(over) = segments
        .iter()
        .find(|s| s.start_sample.saturating_add(s.pcm.len()) > max_total_samples)
    {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/dub-too-long".to_string(),
                title: "Dubbing Script Too Long".to_string(),
                status: 400,
                detail: format!(
                    "Line for speaker '{}' ends past the maximum mixed length of {} seconds",
                    over.speaker,
                    (MAX_CUE_START_SECONDS + 60.0) as u64
                ),
                instance: "/v1/audio/dub".to_string(),
            }),
        ));
    }

    let total_samples = segments
        .iter()
        .map(|s| s.start_sample + s.pcm.len())
        .max()
        .unwrap_or(0)
        .min(max_total_samples);

    if !emit(DubProgressEvent::stage("mixing", line_count)) {
        return Err(cancelled_problem());
    }

    // Mix into a 32-bit float buffer to eliminate clipping and saturation distortion
    // when multiple speakers overlap or cue timestamps coincide.
    let mut mixed_f32: Vec<f32> = vec![0.0f32; total_samples];
    for seg in &segments {
        for (i, &sample) in seg.pcm.iter().enumerate() {
            let idx = seg.start_sample + i;
            if idx < mixed_f32.len() {
                mixed_f32[idx] += sample as f32;
            }
        }
    }

    // Peak-normalize headroom if cumulative amplitude exceeds 32000.0
    let max_amp = mixed_f32.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
    let scale = if max_amp > 32000.0 {
        32000.0 / max_amp
    } else {
        1.0
    };
    let mut mixed: Vec<i16> = mixed_f32
        .iter()
        .map(|&s| (s * scale).clamp(-32767.0, 32767.0) as i16)
        .collect();

    // Studio look-ahead brickwall limiter guarantees -0.5 dBFS true-peak safety
    voxforge_audio::BrickwallLimiter::process_sr(&mut mixed, -0.5, sample_rate);

    // Optional mastering profile pass (Broadcast EQ, 3:1 compressor, de-esser)
    if body.mastering.unwrap_or(false) {
        if !emit(DubProgressEvent::stage("mastering", line_count)) {
            return Err(cancelled_problem());
        }
        voxforge_audio::MasteringProfile::Broadcast.apply(&mut mixed, sample_rate);
    }

    // Build per-line result metadata.
    let lines: Vec<DubLineResult> = segments
        .iter()
        .map(|s| DubLineResult {
            speaker: s.speaker.clone(),
            start_seconds: s.start_sample as f64 / sample_rate as f64,
            duration_seconds: s.pcm.len() as f64 / sample_rate as f64,
            backend: s.meta.backend.clone(),
            device: s.meta.device.clone(),
            warnings: s.meta.warnings.clone(),
        })
        .collect();

    let total_duration_seconds = total_samples as f64 / sample_rate as f64;
    let precision = body.precision.unwrap_or(16);

    if !emit(DubProgressEvent::stage("encoding", line_count)) {
        return Err(cancelled_problem());
    }

    // Encode to WAV / PCM and base64 with requested bit depth precision (16/24/32-bit).
    // A dub mixes a whole file, so the WAV encode can take seconds on minutes of
    // audio; run it on the blocking pool instead of parking an async worker.
    let audio_bytes = match format {
        AudioContainerFormat::Pcm => mixed
            .iter()
            .flat_map(|s| s.to_le_bytes())
            .collect::<Vec<u8>>(),
        AudioContainerFormat::Wav => tokio::task::spawn_blocking(move || {
            WavEncoder::encode_pcm_to_wav_with_precision(&mixed, sample_rate, 1, precision)
        })
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/encoding-failure"
                        .to_string(),
                    title: "Audio Encoding Error".to_string(),
                    status: 500,
                    detail: format!("Audio encoder task failed: {e}"),
                    instance: "/v1/audio/dub".to_string(),
                }),
            )
        })?
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/encoding-failure"
                        .to_string(),
                    title: "Audio Encoding Error".to_string(),
                    status: 500,
                    detail: e.to_string(),
                    instance: "/v1/audio/dub".to_string(),
                }),
            )
        })?,
        // MP3/Opus/FLAC/AAC are not implemented locally. The old catch-all
        // returned WAV bytes for any of them, so a client that asked for mp3 and
        // decoded the payload as mp3 produced garbage. Reject instead.
        other => {
            return Err((
                StatusCode::NOT_ACCEPTABLE,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/format-not-supported"
                        .to_string(),
                    title: "Output Format Not Supported".to_string(),
                    status: StatusCode::NOT_ACCEPTABLE.as_u16(),
                    detail: format!(
                        "Response format '{:?}' is not supported for dubbing. Use 'wav' or 'pcm'.",
                        other
                    ),
                    instance: "/v1/audio/dub".to_string(),
                }),
            ));
        }
    };

    let audio_base64 = crate::routes::cloning::base64_encode(&audio_bytes);

    Ok(DubResponse {
        audio_base64,
        total_duration_seconds,
        lines,
        sample_rate,
        response_format: format,
        content_type: format.mime_type().to_string(),
    })
}

/// Parameters for synthesizing one script line, shared by dubbing and batch renders.
pub(crate) struct ScriptLineSynthesis<'a> {
    pub speaker: &'a str,
    pub text: &'a str,
    pub language: Option<&'a str>,
    pub instruct: Option<&'a str>,
    pub speed: f32,
    pub pitch: f32,
    pub seed: Option<u64>,
    pub precision: Option<u16>,
    pub format: AudioContainerFormat,
    pub allow_tone_match: bool,
    pub instance: &'a str,
}

/// Synthesize one line, preferring a cloned profile when the speaker matches one.
/// Extracted so the batch renderer produces exactly the same audio path as dubbing.
pub(crate) async fn synthesize_script_line(
    state: &AppState,
    line: ScriptLineSynthesis<'_>,
) -> Result<(Vec<i16>, u32, voxforge_engine::ClonedSynthesisMeta), (StatusCode, Json<ProblemDetails>)>
{
    if let Some(profile) = state.voice_profiles.find(line.speaker).await {
        let target_engine = match state.engine_registry.get(&profile.engine_id).await {
            Some(e) if e.supports_cloning() => Some(e),
            Some(_) | None => {
                tracing::warn!(
                    profile_id = %profile.id,
                    engine_id = %profile.engine_id,
                    "Profile engine cannot clone; falling back to qwen3-tts"
                );
                state
                    .engine_registry
                    .get("qwen3-tts")
                    .await
                    .filter(|e| e.supports_cloning())
            }
        };

        if let Some(eng) = target_engine {
            let _sidecar_lease = crate::sidecar_supervisor::begin_request_lease();
            let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
            let eff_lang = line
                .language
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
                .map(voxforge_engine::qwen3::normalize_cloned_target_language);
            let profile_lang = profile.language.trim();
            let profile_lang_opt = (!profile_lang.is_empty()
                && !profile_lang.eq_ignore_ascii_case("AUTO"))
            .then_some(profile_lang);
            let pron_lang = eff_lang
                .as_deref()
                .or(profile_lang_opt)
                .map(str::to_string)
                .or_else(|| {
                    voxforge_engine::qwen3::resolve_pronunciation_language(None, line.text)
                });
            let req = voxforge_core::models::ClonedSynthesisRequest {
                text: state
                    .pronunciation
                    .process_with_language(line.text, pron_lang.as_deref()),
                profile: profile.clone(),
                speed: line.speed,
                pitch: line.pitch,
                format: line.format,
                language: eff_lang,
                instruct: line.instruct.map(str::to_string),
                num_step: None,
                seed: line.seed,
                precision: line.precision,
                preprocess_prompt: None,
                split_sentences: None,
                sentence_pause_ms: None,
                isolate_vocals: None,
                mastering: None,
                mastering_profile: None,
                allow_tone_match: line.allow_tone_match,
            };
            return eng
                .synthesize_cloned_hq_with_meta(&req)
                .await
                .map(|(c, _, meta)| (c.pcm_data, c.sample_rate, meta))
                .map_err(|e| {
                    let status = match &e {
                        VoxForgeError::Config(_) => StatusCode::UNPROCESSABLE_ENTITY,
                        VoxForgeError::Engine(_) => StatusCode::SERVICE_UNAVAILABLE,
                        _ => StatusCode::INTERNAL_SERVER_ERROR,
                    };
                    (
                        status,
                        Json(ProblemDetails {
                            problem_type: "https://www.voxforge.run.place/errors/synthesis-failure"
                                .to_string(),
                            title: match status {
                                StatusCode::UNPROCESSABLE_ENTITY => "Dubbing Rejected",
                                StatusCode::SERVICE_UNAVAILABLE => "Neural Sidecar Unavailable",
                                _ => "Synthesis Failed",
                            }
                            .to_string(),
                            status: status.as_u16(),
                            detail: e.to_string(),
                            instance: line.instance.to_string(),
                        }),
                    )
                });
        }
    }

    synthesize_via_registry(state, &line)
        .await
        .map(|(pcm, rate)| (pcm, rate, ClonedSynthesisMeta::default()))
        .map_err(|(status, Json(mut problem))| {
            problem.instance = line.instance.to_string();
            problem.title = if status == StatusCode::NOT_FOUND {
                "Speaker Not Found".to_string()
            } else {
                "Synthesis Error".to_string()
            };
            (status, Json(problem))
        })
}

/// Resample a synthesized line from its engine rate to the canonical mix rate.
///
/// Engines do not share one sample rate (Piper renders 22.05 kHz). Placing a line
/// rendered at its own rate into a buffer the client decodes at the mix rate plays
/// it at the wrong speed and pitch and reports a duration that does not match the
/// audio, so each line is resampled first. A zero source rate is treated as
/// already-canonical rather than crashing the resampler.
pub(crate) fn resample_line(pcm: Vec<i16>, src_rate: u32, mix_rate: u32) -> Vec<i16> {
    if src_rate == mix_rate || src_rate == 0 {
        pcm
    } else {
        voxforge_audio::Resampler::resample(&pcm, src_rate, mix_rate)
    }
}

/// Synthesize a single line via the engine registry (non-cloned path).
async fn synthesize_via_registry(
    state: &AppState,
    line: &ScriptLineSynthesis<'_>,
) -> Result<(Vec<i16>, u32), (StatusCode, Json<ProblemDetails>)> {
    let (speaker, text, language, speed, pitch, format, instruct) = (
        line.speaker,
        line.text,
        line.language,
        line.speed,
        line.pitch,
        line.format,
        line.instruct,
    );
    // Resolve the named speaker exactly. A name that does not resolve must be a
    // 404: silently synthesizing with the first registered voice would return
    // the wrong speaker with HTTP 200 and no indication anything was wrong.
    let (engine, voice) = state
        .engine_registry
        .resolve_voice(speaker)
        .await
        .map_err(|_| {
            (
                StatusCode::NOT_FOUND,
                Json(ProblemDetails {
                    problem_type: "https://www.voxforge.run.place/errors/speaker-not-found"
                        .to_string(),
                    title: "Speaker Not Found".to_string(),
                    status: 404,
                    detail: format!(
                        "Speaker '{speaker}' not found in the engine registry or voice profiles"
                    ),
                    instance: "/v1/audio/dub".to_string(),
                }),
            )
        })?;
    let needs_sidecar_fallback = matches!(
        voxforge_engine::qwen3::detect_script_lang(text),
        "pa" | "or"
    );
    let _sidecar_lease =
        needs_sidecar_fallback.then(crate::sidecar_supervisor::begin_request_lease);
    if needs_sidecar_fallback {
        let _ = crate::sidecar_supervisor::ensure_ready_for_request().await;
    }

    let eff_lang = language
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
        .map(str::to_string)
        .or_else(|| {
            let voice_lang = voice.language.trim();
            (!voice_lang.is_empty() && !voice_lang.eq_ignore_ascii_case("AUTO"))
                .then(|| voice_lang.to_string())
        })
        .or_else(|| voxforge_engine::qwen3::resolve_pronunciation_language(None, text));
    // Strip recognized [laugh]/[whisper]/[pause:...] markup before synthesis so
    // generic engines never read bracket tokens aloud, then re-apply the
    // procedural events / whisper spans and delivery style to the rendered PCM.
    let stripped = voxforge_audio::strip_paralinguistic_tags(text);
    let spoken_text = stripped.as_str();
    let rate_scale = instruct
        .map(|ins| voxforge_audio::InstructModulation::from_str_opt(Some(ins)).rate_scale)
        .unwrap_or(1.0);
    let mut chunk = if spoken_text.is_empty() || !spoken_text.chars().any(char::is_alphanumeric) {
        voxforge_core::models::AudioChunk {
            pcm_data: Vec::new(),
            sample_rate: voice.sample_rate_hz.max(8_000),
            channels: 1,
            is_final: true,
        }
    } else {
        let req = SynthesisRequest {
            text: state
                .pronunciation
                .process_with_language(spoken_text, eff_lang.as_deref()),
            voice_id: voice.id,
            speed: (speed.clamp(0.25, 4.0) * rate_scale).clamp(0.25, 4.0),
            pitch,
            format,
        };

        state
            .engine_registry
            .synthesize_cached(engine, &req)
            .await
            .map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(ProblemDetails {
                        problem_type: "https://www.voxforge.run.place/errors/synthesis-failure"
                            .to_string(),
                        title: "Synthesis Error".to_string(),
                        status: 500,
                        detail: e.to_string(),
                        instance: "/v1/audio/dub".to_string(),
                    }),
                )
            })?
    };

    if let Some(ins) = instruct.map(str::trim).filter(|s| !s.is_empty()) {
        if !chunk.pcm_data.is_empty() {
            voxforge_audio::apply_instruct_style(&mut chunk.pcm_data, chunk.sample_rate, ins);
        }
    }
    voxforge_audio::apply_paralinguistic_effects(&mut chunk.pcm_data, chunk.sample_rate, text);

    Ok((chunk.pcm_data, chunk.sample_rate))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_base64_encode_roundtrip() {
        let data = b"Hello, VoxForge dubbing!";
        let encoded = crate::routes::cloning::base64_encode(data);
        // Verify it is valid base64 by checking length and characters.
        assert!(!encoded.is_empty());
        assert!(encoded
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/' || c == '='));
    }

    #[test]
    fn test_dub_request_validation_empty_script() {
        // Validate that the DubRequest deserializes correctly.
        let json = r#"{"script":[]}"#;
        let req: DubRequest = serde_json::from_str(json).unwrap();
        assert!(req.script.is_empty());
    }

    #[test]
    fn test_dub_script_line_defaults() {
        let json = r#"{"speaker":"alice","text":"Hello world"}"#;
        let line: DubScriptLine = serde_json::from_str(json).unwrap();
        assert_eq!(line.speaker, "alice");
        assert_eq!(line.text, "Hello world");
        assert!(line.start_seconds.is_none());
        assert!(line.speed.is_none());
        assert!(line.pitch.is_none());
    }

    #[test]
    fn test_dub_request_precision_and_mastering() {
        let json = r#"{"script":[{"speaker":"bob","text":"Testing mastering and 24-bit audio."}],"precision":24,"mastering":true}"#;
        let req: DubRequest = serde_json::from_str(json).unwrap();
        assert_eq!(req.precision, Some(24));
        assert_eq!(req.mastering, Some(true));
        assert_eq!(req.script.len(), 1);
    }

    #[test]
    fn test_resample_line_maps_engine_rate_to_mix_rate() {
        // A 1 s line at 22.05 kHz must become ~24 kHz (24000 samples), not stay at
        // 22050 — otherwise it plays ~8.8% fast and its duration metadata lies.
        let one_second_22050: Vec<i16> = (0..22050).map(|i| (i % 100) as i16).collect();
        let out = resample_line(one_second_22050, 22050, 24000);
        assert!(
            (out.len() as i64 - 24000).abs() <= 48,
            "expected ~24000 samples, got {}",
            out.len()
        );

        // Already at the mix rate: returned untouched (no quality loss / work).
        let same = vec![1i16, 2, 3, 4];
        assert_eq!(resample_line(same.clone(), 24000, 24000), same);

        // A zero source rate is passed through rather than panicking.
        assert_eq!(resample_line(vec![7i16, 8], 0, 24000), vec![7i16, 8]);
    }
}
