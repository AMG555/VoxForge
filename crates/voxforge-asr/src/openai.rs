use async_trait::async_trait;
use reqwest::multipart::{Form, Part};
use reqwest::Client;
use std::time::Duration;
use tracing::{info, warn};
use voxforge_audio::WavEncoder;
use voxforge_core::error::VoxForgeError;

use crate::traits::{AsrEngine, AsrEngineInfo};
use crate::types::{
    TranscriptionOptions, TranscriptionResult, TranscriptionSegment, WordTimestamp,
};

/// Generic upstream ASR engine supporting any OpenAI-compatible `/v1/audio/transcriptions` endpoint.
/// Works with Faster-Whisper servers, WhisperX servers, vLLM, local-ai, llama.cpp, and OpenAI.
pub struct OpenAiAsrEngine {
    id: String,
    name: String,
    endpoint_url: String,
    api_key: Option<String>,
    default_model: String,
    client: Client,
}

impl OpenAiAsrEngine {
    pub fn new(endpoint_url: impl Into<String>) -> Self {
        Self {
            id: "openai-asr".to_string(),
            name: "OpenAI-Compatible ASR Engine".to_string(),
            endpoint_url: endpoint_url.into(),
            api_key: None,
            default_model: "whisper-1".to_string(),
            client: Client::builder()
                .timeout(Duration::from_secs(60))
                .build()
                .unwrap_or_else(|e| {
                    warn!(error = %e, "Failed to build ASR HTTP client with timeout; using default client");
                    Client::default()
                }),
        }
    }

    pub fn with_options(
        id: impl Into<String>,
        name: impl Into<String>,
        endpoint_url: impl Into<String>,
        api_key: Option<String>,
        default_model: impl Into<String>,
    ) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            endpoint_url: endpoint_url.into(),
            api_key,
            default_model: default_model.into(),
            client: Client::builder()
                .timeout(Duration::from_secs(60))
                .build()
                .unwrap_or_else(|e| {
                    warn!(error = %e, "Failed to build ASR HTTP client with timeout; using default client");
                    Client::default()
                }),
        }
    }

    pub fn from_env() -> Option<Self> {
        let url = std::env::var("VOXFORGE_ASR_URL")
            .ok()
            .or_else(|| std::env::var("VOXFORGE_WHISPER_URL").ok())
            .or_else(|| {
                if auto_detect_local_port(8000) {
                    Some("http://127.0.0.1:8000/v1".to_string())
                } else {
                    None
                }
            })?;
        let key = std::env::var("VOXFORGE_ASR_API_KEY").ok();
        let model = std::env::var("VOXFORGE_ASR_MODEL").unwrap_or_else(|_| "whisper-1".to_string());
        Some(Self::with_options(
            "openai-asr",
            "OpenAI-Compatible Remote ASR",
            url,
            key,
            model,
        ))
    }
}

fn is_openai_models_response(http_response: &str) -> bool {
    let Some((headers, body)) = http_response
        .split_once("\r\n\r\n")
        .or_else(|| http_response.split_once("\n\n"))
    else {
        return false;
    };
    let status_line = headers.lines().next().unwrap_or_default().trim();
    let mut parts = status_line.split_whitespace();
    let proto_ok = parts
        .next()
        .is_some_and(|p| p.starts_with("HTTP/1.") || p.starts_with("HTTP/2"));
    let code_ok = parts.next().is_some_and(|c| c == "200");
    if !proto_ok || !code_ok {
        return false;
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body.trim()) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    obj.get("object").and_then(|v| v.as_str()) == Some("list")
        && obj.get("data").and_then(|v| v.as_array()).is_some()
}

fn auto_detect_local_port(port: u16) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(25)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(100)));
    if stream
        .write_all(b"GET /v1/models HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() >= 8192 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&buf);
    is_openai_models_response(&text)
}

#[async_trait]
impl AsrEngine for OpenAiAsrEngine {
    fn info(&self) -> AsrEngineInfo {
        AsrEngineInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            description: format!(
                "OpenAI-compatible ASR bridge connected to {}",
                self.endpoint_url
            ),
            supported_languages: vec![
                "en".to_string(),
                "es".to_string(),
                "fr".to_string(),
                "de".to_string(),
                "it".to_string(),
                "ja".to_string(),
                "zh".to_string(),
                "pt".to_string(),
            ],
            is_local: false,
            sample_rate: 16000,
        }
    }

    async fn transcribe(
        &self,
        audio_pcm: &[i16],
        sample_rate: u32,
        options: &TranscriptionOptions,
    ) -> Result<TranscriptionResult, VoxForgeError> {
        if audio_pcm.is_empty() {
            return Err(VoxForgeError::AudioProcessing(
                "Cannot transcribe empty audio buffer".to_string(),
            ));
        }

        // 1. Encode PCM16 to in-memory WAV
        let wav_bytes =
            WavEncoder::encode_pcm16_to_wav(audio_pcm, sample_rate, 1).map_err(|e| {
                VoxForgeError::AudioProcessing(format!("Failed to encode WAV for ASR: {e}"))
            })?;

        let model = self.default_model.clone();
        let file_part = Part::bytes(wav_bytes)
            .file_name("audio.wav")
            .mime_str("audio/wav")
            .map_err(|e| VoxForgeError::AudioProcessing(format!("MIME error: {e}")))?;

        let mut form = Form::new()
            .part("file", file_part)
            .text("model", model)
            .text(
                "response_format",
                match options.response_format.as_str() {
                    "text" => "text",
                    _ => "verbose_json",
                },
            );

        if let Some(ref lang) = options.language {
            form = form.text("language", lang.clone());
        }
        if let Some(ref prompt) = options.prompt {
            form = form.text("prompt", prompt.clone());
        }
        if let Some(temp) = options.temperature {
            form = form.text("temperature", temp.to_string());
        }

        // 2. Dispatch request
        let mut req = self.client.post(&self.endpoint_url).multipart(form);
        if let Some(ref key) = self.api_key {
            req = req.bearer_auth(key);
        }

        match req.send().await {
            Ok(resp) => {
                if resp.status().is_success() {
                    if options.response_format.eq_ignore_ascii_case("text") {
                        let text = resp.text().await.unwrap_or_default().trim().to_string();
                        return Ok(TranscriptionResult {
                            text,
                            task: "transcribe".to_string(),
                            language: options
                                .language
                                .clone()
                                .unwrap_or_else(|| "und".to_string()),
                            duration_seconds: audio_pcm.len() as f32 / sample_rate as f32,
                            segments: Vec::new(),
                            words: Vec::new(),
                        });
                    }
                    let json_val: serde_json::Value =
                        resp.json()
                            .await
                            .map_err(|e| VoxForgeError::PipelineExecution {
                                node_id: self.id.clone(),
                                reason: format!("Failed to parse ASR JSON response: {e}"),
                            })?;

                    let result = parse_verbose_json_asr_response(
                        &json_val,
                        audio_pcm.len() as f32 / sample_rate as f32,
                        &self.id,
                        options.temperature.unwrap_or(0.0),
                    )?;

                    info!(
                        engine = %self.id,
                        segments = result.segments.len(),
                        words = result.words.len(),
                        "Successfully received remote ASR transcription"
                    );

                    Ok(result)
                } else {
                    let status = resp.status();
                    let err_body = resp.text().await.unwrap_or_default();
                    warn!(
                        status = %status,
                        endpoint = %self.endpoint_url,
                        "Upstream ASR returned an HTTP error"
                    );
                    Err(VoxForgeError::Engine(format!(
                        "Upstream ASR endpoint {} returned HTTP {status}: {}",
                        self.endpoint_url,
                        err_body.chars().take(300).collect::<String>()
                    )))
                }
            }
            Err(e) => {
                warn!(
                    error = %e,
                    endpoint = %self.endpoint_url,
                    "Cannot reach remote ASR endpoint"
                );
                Err(VoxForgeError::Engine(format!(
                    "Cannot reach upstream ASR endpoint {}: {e}",
                    self.endpoint_url
                )))
            }
        }
    }
}

/// Parse an OpenAI-compatible `verbose_json` transcription response.
///
/// A missing `text` field is an upstream contract violation and errors instead
/// of silently succeeding with an empty transcript; a missing `language` is
/// reported honestly as `und` rather than guessing English.
fn parse_verbose_json_asr_response(
    json_val: &serde_json::Value,
    fallback_duration: f32,
    node_id: &str,
    temperature: f32,
) -> Result<TranscriptionResult, VoxForgeError> {
    let text = json_val
        .get("text")
        .and_then(|t| t.as_str())
        .ok_or_else(|| VoxForgeError::PipelineExecution {
            node_id: node_id.to_string(),
            reason: "ASR response is missing required string field 'text'".to_string(),
        })?
        .to_string();
    let lang = json_val
        .get("language")
        .and_then(|l| l.as_str())
        .filter(|l| !l.trim().is_empty())
        .map(|l| l.to_string())
        .unwrap_or_else(|| "und".to_string());
    let duration_sec = json_val
        .get("duration")
        .and_then(|d| d.as_f64())
        .unwrap_or(fallback_duration as f64) as f32;

    let mut segments = Vec::new();
    if let Some(segs_arr) = json_val.get("segments").and_then(|s| s.as_array()) {
        for (i, s) in segs_arr.iter().enumerate() {
            let start_s = s.get("start").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let end_s = s
                .get("end")
                .and_then(|v| v.as_f64())
                .unwrap_or(duration_sec as f64);
            let seg_text = s
                .get("text")
                .and_then(|t| t.as_str())
                .unwrap_or_default()
                .trim()
                .to_string();
            let speaker = s
                .get("speaker")
                .and_then(|spk| spk.as_str())
                .map(|spk| spk.to_string());

            segments.push(TranscriptionSegment {
                id: i as u32,
                seek: (start_s * 100.0) as u32,
                start_ms: (start_s * 1000.0) as u64,
                end_ms: (end_s * 1000.0) as u64,
                text: seg_text,
                tokens: Vec::new(),
                temperature,
                avg_logprob: -0.2,
                compression_ratio: 1.0,
                no_speech_prob: 0.01,
                speaker,
                words: Vec::new(),
            });
        }
    }

    let mut words = Vec::new();
    if let Some(words_arr) = json_val.get("words").and_then(|w| w.as_array()) {
        for w in words_arr {
            let word_str = w.get("word").and_then(|v| v.as_str()).unwrap_or_default();
            let start_s = w.get("start").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let end_s = w.get("end").and_then(|v| v.as_f64()).unwrap_or(start_s);
            let conf = w
                .get("score")
                .or_else(|| w.get("probability"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.95) as f32;
            words.push(WordTimestamp {
                word: word_str.to_string(),
                start_ms: (start_s * 1000.0) as u64,
                end_ms: (end_s * 1000.0) as u64,
                probability: conf,
            });
        }
    }

    if segments.is_empty() && !text.is_empty() {
        segments.push(TranscriptionSegment {
            id: 0,
            seek: 0,
            start_ms: 0,
            end_ms: (duration_sec * 1000.0) as u64,
            text: text.clone(),
            tokens: Vec::new(),
            temperature: 0.0,
            avg_logprob: -0.1,
            compression_ratio: 1.0,
            no_speech_prob: 0.01,
            speaker: None,
            words: Vec::new(),
        });
    }

    Ok(TranscriptionResult {
        text,
        task: "transcribe".to_string(),
        language: lang,
        duration_seconds: duration_sec,
        segments,
        words,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_verbose_json_asr_response_parses_segments_and_words() {
        let payload = serde_json::json!({
            "text": "Hello world",
            "language": "ml",
            "duration": 2.5,
            "segments": [
                { "start": 0.1, "end": 2.0, "text": "Hello world", "speaker": "SPEAKER_00" }
            ],
            "words": [
                { "word": "Hello", "start": 0.1, "end": 0.5, "probability": 0.97 },
                { "word": "world", "start": 0.6, "end": 1.0 }
            ]
        });
        let result = parse_verbose_json_asr_response(&payload, 9.0, "openai", 0.2).unwrap();
        assert_eq!(result.text, "Hello world");
        assert_eq!(result.language, "ml");
        assert!((result.duration_seconds - 2.5).abs() < 1e-6);
        assert_eq!(result.segments.len(), 1);
        assert_eq!(result.segments[0].speaker.as_deref(), Some("SPEAKER_00"));
        assert_eq!(result.segments[0].temperature, 0.2);
        assert_eq!(result.words.len(), 2);
        assert!((result.words[0].probability - 0.97).abs() < 1e-6);
        assert!((result.words[1].probability - 0.95).abs() < 1e-6);
    }

    #[test]
    fn test_parse_verbose_json_asr_response_rejects_missing_text_and_defaults_language() {
        let missing = serde_json::json!({ "language": "en" });
        let err = parse_verbose_json_asr_response(&missing, 1.0, "openai", 0.0)
            .expect_err("missing text must error");
        assert!(err
            .to_string()
            .contains("missing required string field 'text'"));

        let minimal = serde_json::json!({ "text": "Hi", "language": "" });
        let result = parse_verbose_json_asr_response(&minimal, 4.0, "openai", 0.0).unwrap();
        assert_eq!(result.language, "und");
        assert!((result.duration_seconds - 4.0).abs() < 1e-6);
        // No upstream segments -> one honest fallback segment spanning the clip.
        assert_eq!(result.segments.len(), 1);
        assert_eq!(result.segments[0].end_ms, 4000);
    }

    #[tokio::test]
    async fn test_openai_asr_unreachable_endpoint_errors() {
        let engine = OpenAiAsrEngine::new("http://127.0.0.1:19999/v1/audio/transcriptions");
        let pcm = vec![0i16; 16000]; // 1 second
        let opts = TranscriptionOptions::default();

        // An unreachable upstream must surface as an error, not a placeholder
        // transcript masquerading as a successful result.
        let err = engine
            .transcribe(&pcm, 16000, &opts)
            .await
            .expect_err("unreachable upstream must error");
        assert!(
            err.to_string()
                .contains("Cannot reach upstream ASR endpoint"),
            "got: {err}"
        );
    }

    #[test]
    fn test_is_openai_models_response_rejects_unrelated_servers() {
        let html = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<!doctype html><title>VoxPilot</title>";
        assert!(!is_openai_models_response(html));

        let non_list =
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"status\":\"ok\"}";
        assert!(!is_openai_models_response(non_list));

        let not_found = "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\n\r\n{\"object\":\"list\",\"data\":[]}";
        assert!(!is_openai_models_response(not_found));

        let valid = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"object\":\"list\",\"data\":[{\"id\":\"whisper-1\"}]}";
        assert!(is_openai_models_response(valid));
    }
}
