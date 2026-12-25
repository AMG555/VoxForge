use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tracing::debug;
use voxforge_core::error::{Result, VoxForgeError};
use voxforge_core::models::{AudioChunk, Gender, Voice};

use crate::traits::{EngineCapabilities, SynthesisRequest, TtsEngine};

/// Curated Kokoro-82M voice profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KokoroVoiceDef {
    pub id: &'static str,
    pub name: &'static str,
    pub language: &'static str,
    pub gender: Gender,
    pub accent: &'static str,
    pub description: &'static str,
}

pub const KOKORO_VOICES: &[KokoroVoiceDef] = &[
    KokoroVoiceDef {
        id: "af_heart",
        name: "Heart (Warm & Natural)",
        language: "en-US",
        gender: Gender::Female,
        accent: "American",
        description: "VoxForge flagship warm, conversational American female voice.",
    },
    KokoroVoiceDef {
        id: "af_bella",
        name: "Bella (Expressive)",
        language: "en-US",
        gender: Gender::Female,
        accent: "American",
        description: "Expressive, bright studio American female voice.",
    },
    KokoroVoiceDef {
        id: "af_nicole",
        name: "Nicole (Professional)",
        language: "en-US",
        gender: Gender::Female,
        accent: "American",
        description: "Polished, articulate corporate narrator.",
    },
    KokoroVoiceDef {
        id: "af_sarah",
        name: "Sarah (Calm & Balanced)",
        language: "en-US",
        gender: Gender::Female,
        accent: "American",
        description: "Calm, gentle conversational pacing.",
    },
    KokoroVoiceDef {
        id: "af_sky",
        name: "Sky (Youthful & Energetic)",
        language: "en-US",
        gender: Gender::Female,
        accent: "American",
        description: "Youthful, energetic voice suitable for modern media.",
    },
    KokoroVoiceDef {
        id: "am_adam",
        name: "Adam (Deep & Authoritative)",
        language: "en-US",
        gender: Gender::Male,
        accent: "American",
        description: "Deep, resonant, broadcast-quality American male.",
    },
    KokoroVoiceDef {
        id: "am_michael",
        name: "Michael (Conversational)",
        language: "en-US",
        gender: Gender::Male,
        accent: "American",
        description: "Casual, friendly, everyday conversational tone.",
    },
    KokoroVoiceDef {
        id: "am_george",
        name: "George (Technical Narrator)",
        language: "en-US",
        gender: Gender::Male,
        accent: "American",
        description: "Clear, deliberate delivery for audiobooks and tutorials.",
    },
    KokoroVoiceDef {
        id: "am_fenrir",
        name: "Fenrir (Cinematic)",
        language: "en-US",
        gender: Gender::Male,
        accent: "American",
        description: "Deep cinematic bass voice with punchy cadence.",
    },
    KokoroVoiceDef {
        id: "am_liam",
        name: "Liam (Modern & Direct)",
        language: "en-US",
        gender: Gender::Male,
        accent: "American",
        description: "Crisp and direct delivery with neutral inflection.",
    },
    KokoroVoiceDef {
        id: "bf_emma",
        name: "Emma (Received Pronunciation)",
        language: "en-GB",
        gender: Gender::Female,
        accent: "British",
        description: "Sophisticated British RP female narrator.",
    },
    KokoroVoiceDef {
        id: "bf_isabella",
        name: "Isabella (Warm British)",
        language: "en-GB",
        gender: Gender::Female,
        accent: "British",
        description: "Melodic, warm modern British female voice.",
    },
    KokoroVoiceDef {
        id: "bf_alice",
        name: "Alice (Storyteller)",
        language: "en-GB",
        gender: Gender::Female,
        accent: "British",
        description: "Intimate and expressive for narrative fiction.",
    },
    KokoroVoiceDef {
        id: "bm_george",
        name: "George (Classical British)",
        language: "en-GB",
        gender: Gender::Male,
        accent: "British",
        description: "Refined, distinguished British male narrator.",
    },
    KokoroVoiceDef {
        id: "bm_fable",
        name: "Fable (Dynamic & Crisp)",
        language: "en-GB",
        gender: Gender::Male,
        accent: "British",
        description: "Vibrant British male voice with animated cadences.",
    },
    KokoroVoiceDef {
        id: "bm_lewis",
        name: "Lewis (Calm & Reflective)",
        language: "en-GB",
        gender: Gender::Male,
        accent: "British",
        description: "Soft-spoken, reflective British male voice.",
    },
];

/// Kokoro-82M lightweight neural text-to-speech engine.
/// Compatible with local Kokoro-FastAPI, ONNX sidecars, and embedded fallback.
pub struct KokoroTtsEngine {
    sample_rate: u32,
    endpoint_url: Option<String>,
    http_client: reqwest::Client,
}

impl Default for KokoroTtsEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl KokoroTtsEngine {
    pub fn new() -> Self {
        let endpoint_url = std::env::var("VOXFORGE_KOKORO_URL")
            .ok()
            .or_else(|| std::env::var("KOKORO_API_URL").ok())
            .or_else(|| Some("http://127.0.0.1:8880".to_string()));

        Self {
            sample_rate: 24000,
            endpoint_url,
            http_client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(45))
                .build()
                .unwrap_or_else(|e| {
                    tracing::warn!(error = %e, "Failed building timed Kokoro HTTP client; using default");
                    reqwest::Client::default()
                }),
        }
    }

    pub fn with_endpoint(mut self, url: impl Into<String>) -> Self {
        self.endpoint_url = Some(url.into());
        self
    }

    /// Return `true` only when a real Kokoro inference sidecar responds healthy over HTTP.
    pub async fn has_live_sidecar(&self) -> bool {
        let Some(ref base_url) = self.endpoint_url else {
            return false;
        };
        let health_url = format!("{}/health", base_url.trim_end_matches('/'));
        let Ok(client) = reqwest::Client::builder()
            .timeout(std::time::Duration::from_millis(600))
            .build()
        else {
            return false;
        };
        match client.get(&health_url).send().await {
            Ok(resp) if resp.status().is_success() => {
                let body = resp.text().await.unwrap_or_default();
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
                    if let Some(backend) = json.get("backend").and_then(|b| b.as_str()) {
                        return backend.eq_ignore_ascii_case("kokoro");
                    }
                    if let Some(ready) = json.get("ready").and_then(|r| r.as_bool()) {
                        return ready;
                    }
                }
                // Third-party OpenAI-compatible Kokoro servers may return a
                // non-JSON or minimal 200 health response.
                true
            }
            _ => false,
        }
    }

    /// Decode WAV or RAW PCM payload into mono 16-bit PCM samples plus sample rate.
    /// Supports PCM (16/24/32-bit int) and IEEE float (32-bit) WAV with mono or multi-channel downmix.
    fn parse_audio_response(&self, bytes: &[u8]) -> Result<(Vec<i16>, u32)> {
        if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
            let mut offset = 12;
            let mut sample_rate = self.sample_rate;
            let mut audio_format = 1u16;
            let mut num_channels = 1u16;
            let mut bits_per_sample = 16u16;
            while offset + 8 <= bytes.len() {
                let chunk_id = &bytes[offset..offset + 4];
                let chunk_size = u32::from_le_bytes(
                    bytes[offset + 4..offset + 8]
                        .try_into()
                        .map_err(|_| VoxForgeError::AudioProcessing("Invalid WAV chunk".into()))?,
                ) as usize;
                offset += 8;

                if chunk_id == b"fmt " && chunk_size >= 16 && offset + 16 <= bytes.len() {
                    audio_format = u16::from_le_bytes([bytes[offset], bytes[offset + 1]]);
                    num_channels =
                        u16::from_le_bytes([bytes[offset + 2], bytes[offset + 3]]).max(1);
                    let parsed_rate = u32::from_le_bytes([
                        bytes[offset + 4],
                        bytes[offset + 5],
                        bytes[offset + 6],
                        bytes[offset + 7],
                    ]);
                    bits_per_sample = u16::from_le_bytes([bytes[offset + 14], bytes[offset + 15]]);
                    if (8_000..=192_000).contains(&parsed_rate) {
                        sample_rate = parsed_rate;
                    }
                }

                if chunk_id == b"data" {
                    let end = std::cmp::min(offset + chunk_size, bytes.len());
                    let pcm_bytes = &bytes[offset..end];
                    let ch = num_channels as usize;
                    let samples = match (audio_format, bits_per_sample) {
                        (1, 16) => pcm_bytes
                            .chunks_exact(2 * ch)
                            .map(|frame| {
                                let sum: i32 = frame
                                    .chunks_exact(2)
                                    .map(|p| i16::from_le_bytes([p[0], p[1]]) as i32)
                                    .sum();
                                (sum / ch as i32).clamp(i16::MIN as i32, i16::MAX as i32) as i16
                            })
                            .collect(),
                        (1, 24) => pcm_bytes
                            .chunks_exact(3 * ch)
                            .map(|frame| {
                                let sum: i64 = frame
                                    .chunks_exact(3)
                                    .map(|p| {
                                        let v = (p[0] as i32)
                                            | ((p[1] as i32) << 8)
                                            | ((p[2] as i8 as i32) << 16);
                                        (v >> 8) as i64
                                    })
                                    .sum();
                                (sum / ch as i64).clamp(i16::MIN as i64, i16::MAX as i64) as i16
                            })
                            .collect(),
                        (1, 32) => pcm_bytes
                            .chunks_exact(4 * ch)
                            .map(|frame| {
                                let sum: i64 = frame
                                    .chunks_exact(4)
                                    .map(|p| {
                                        (i32::from_le_bytes([p[0], p[1], p[2], p[3]]) >> 16) as i64
                                    })
                                    .sum();
                                (sum / ch as i64).clamp(i16::MIN as i64, i16::MAX as i64) as i16
                            })
                            .collect(),
                        (3, 32) => pcm_bytes
                            .chunks_exact(4 * ch)
                            .map(|frame| {
                                let sum: f32 = frame
                                    .chunks_exact(4)
                                    .map(|p| {
                                        let s = f32::from_le_bytes([p[0], p[1], p[2], p[3]]);
                                        if s.is_finite() {
                                            s.clamp(-1.0, 1.0)
                                        } else {
                                            0.0
                                        }
                                    })
                                    .sum();
                                ((sum / ch as f32) * 32767.0)
                                    .round()
                                    .clamp(i16::MIN as f32, i16::MAX as f32)
                                    as i16
                            })
                            .collect(),
                        (fmt, bps) => {
                            return Err(VoxForgeError::AudioProcessing(format!(
                                "Unsupported Kokoro WAV encoding (format={fmt}, bits_per_sample={bps})"
                            )));
                        }
                    };
                    return Ok((samples, sample_rate));
                }

                // Chunks in WAV are padded to word boundary (even byte offset)
                let padded_size = chunk_size.saturating_add(chunk_size & 1);
                if padded_size == 0 {
                    // Zero-length chunk: avoid infinite loop
                    break;
                }
                offset = match offset.checked_add(padded_size) {
                    Some(next) => next,
                    None => break,
                };
            }

            return Err(VoxForgeError::AudioProcessing(
                "WAV response missing valid data subchunk".into(),
            ));
        }

        // Direct raw 16-bit PCM little-endian
        let samples = bytes
            .chunks_exact(2)
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        Ok((samples, self.sample_rate))
    }
}

#[async_trait]
impl TtsEngine for KokoroTtsEngine {
    fn id(&self) -> &'static str {
        "kokoro"
    }

    fn name(&self) -> &'static str {
        "Kokoro-82M Neural Engine"
    }

    fn is_local(&self) -> bool {
        true
    }

    fn capabilities(&self) -> EngineCapabilities {
        EngineCapabilities {
            cost_per_1k_chars: 0.0,
            avg_latency_ms: 120,
            quality_score: 0.94,
            languages: vec!["en-US".to_string(), "en-GB".to_string()],
            is_local: true,
            supports_cloning: false,
            supports_streaming: true,
        }
    }

    async fn voices(&self) -> Result<Vec<Voice>> {
        let mut result = Vec::new();
        for def in KOKORO_VOICES {
            result.push(Voice {
                id: def.id.to_string(),
                name: def.name.to_string(),
                engine_id: "kokoro".to_string(),
                language: def.language.to_string(),
                gender: def.gender.clone(),
                sample_rate_hz: self.sample_rate,
                tags: vec![
                    def.accent.to_string(),
                    "neural-studio".to_string(),
                    "kokoro-82m".to_string(),
                ],
                description: Some(def.description.to_string()),
            });
        }
        Ok(result)
    }

    async fn synthesize(&self, request: &SynthesisRequest) -> Result<AudioChunk> {
        let target_voice = request.voice_id.trim();
        let Some(ref base_url) = self.endpoint_url else {
            return Err(VoxForgeError::Engine(
                "Kokoro endpoint is not configured (set VOXFORGE_KOKORO_URL)".to_string(),
            ));
        };

        let endpoint = format!("{}/v1/audio/speech", base_url.trim_end_matches('/'));
        let payload = serde_json::json!({
            "model": "kokoro",
            "input": request.text,
            "voice": target_voice,
            "response_format": "wav",
            "speed": request.speed
        });

        debug!(url = %endpoint, voice = %target_voice, "Dispatching Kokoro synthesis to sidecar");
        let resp = self
            .http_client
            .post(&endpoint)
            .json(&payload)
            .send()
            .await
            .map_err(|err| {
                VoxForgeError::Engine(format!(
                    "Kokoro sidecar unreachable at {base_url}: {err}. Start the Kokoro runtime from Model Catalog / Hardware & Engines."
                ))
            })?;

        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            let detail = body.trim();
            return Err(VoxForgeError::Engine(format!(
                "Kokoro sidecar returned HTTP {status}: {}",
                if detail.is_empty() {
                    "no error body"
                } else {
                    detail
                }
            )));
        }

        let bytes = resp.bytes().await.map_err(|err| {
            VoxForgeError::Engine(format!("Failed to read Kokoro sidecar response: {err}"))
        })?;
        let (pcm, sample_rate) = self.parse_audio_response(&bytes).map_err(|err| {
            VoxForgeError::Engine(format!("Kokoro sidecar returned invalid audio: {err}"))
        })?;
        if pcm.is_empty() {
            return Err(VoxForgeError::Engine(
                "Kokoro sidecar returned empty audio".to_string(),
            ));
        }

        Ok(AudioChunk {
            sample_rate,
            channels: 1,
            pcm_data: pcm,
            is_final: true,
        })
    }

    async fn synthesize_stream(
        &self,
        request: &SynthesisRequest,
    ) -> Result<mpsc::Receiver<Result<AudioChunk>>> {
        let (tx, rx) = mpsc::channel(8);
        let full_chunk = self.synthesize(request).await?;

        tokio::spawn(async move {
            // 100 ms chunks scaled to the voice's real output sample rate.
            let chunk_size = ((full_chunk.sample_rate as usize) / 10).max(1);
            let mut offset = 0;
            let total = full_chunk.pcm_data.len();

            while offset < total {
                let end = (offset + chunk_size).min(total);
                let sub = AudioChunk {
                    sample_rate: full_chunk.sample_rate,
                    channels: full_chunk.channels,
                    pcm_data: full_chunk.pcm_data[offset..end].to_vec(),
                    is_final: end >= total,
                };
                if tx.send(Ok(sub)).await.is_err() {
                    break;
                }
                offset = end;
            }
        });

        Ok(rx)
    }

    async fn health_check(&self) -> Result<bool> {
        Ok(self.has_live_sidecar().await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_wav(sample_rate: u32, samples: &[i16]) -> Vec<u8> {
        let data_len = (samples.len() * 2) as u32;
        let mut wav = Vec::with_capacity(44 + data_len as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for s in samples {
            wav.extend_from_slice(&s.to_le_bytes());
        }
        wav
    }

    /// Start a one-shot HTTP server that captures the request body and replies
    /// with the provided status/body.
    async fn spawn_mock_http(
        status_line: &'static str,
        content_type: &'static str,
        body: Vec<u8>,
    ) -> (String, tokio::sync::oneshot::Receiver<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let mut captured = String::new();
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = vec![0u8; 16 * 1024];
                let mut req = Vec::new();
                loop {
                    let n = match socket.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    req.extend_from_slice(&buf[..n]);
                    if let Some(pos) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers_end = pos + 4;
                        let headers = String::from_utf8_lossy(&req[..headers_end]);
                        let content_len = headers
                            .lines()
                            .find_map(|line| {
                                let lower = line.to_ascii_lowercase();
                                lower
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if req.len() >= headers_end + content_len {
                            captured = String::from_utf8_lossy(
                                &req[headers_end..headers_end + content_len],
                            )
                            .to_string();
                            break;
                        }
                    }
                }
                let header = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(&body).await;
                let _ = socket.shutdown().await;
            }
            let _ = tx.send(captured);
        });
        (format!("http://{addr}"), rx)
    }

    #[test]
    fn test_kokoro_voices_catalog_integrity() {
        assert!(!KOKORO_VOICES.is_empty());
        for voice in KOKORO_VOICES {
            assert!(!voice.id.is_empty(), "Voice ID cannot be empty");
            assert!(!voice.name.is_empty(), "Voice name cannot be empty");
            assert!(!voice.language.is_empty(), "Voice language cannot be empty");
            assert!(!voice.accent.is_empty(), "Voice accent cannot be empty");
        }
    }

    #[test]
    fn test_kokoro_builder_endpoint() {
        let engine = KokoroTtsEngine::new().with_endpoint("http://127.0.0.1:8880");
        assert_eq!(
            engine.endpoint_url.as_deref(),
            Some("http://127.0.0.1:8880")
        );
    }

    #[tokio::test]
    async fn test_kokoro_streaming_synthesis() {
        let wav = test_wav(24000, &[100, -200, 300, -400]);
        let (url, body_rx) = spawn_mock_http("200 OK", "audio/wav", wav).await;
        let engine = KokoroTtsEngine::new().with_endpoint(url);
        let req = SynthesisRequest {
            text: "Testing stream delivery from Kokoro.".to_string(),
            voice_id: "af_heart".to_string(),
            speed: 1.0,
            pitch: 0.0,
            format: voxforge_core::models::AudioContainerFormat::Wav,
        };

        let mut rx = engine
            .synthesize_stream(&req)
            .await
            .expect("Stream receiver must open");
        let first_chunk = rx
            .recv()
            .await
            .expect("Must yield at least one chunk")
            .unwrap();
        assert_eq!(first_chunk.sample_rate, 24000);
        assert_eq!(first_chunk.pcm_data, vec![100, -200, 300, -400]);
        assert!(first_chunk.is_final);

        let body = body_rx.await.unwrap();
        assert!(body.contains("\"input\":\"Testing stream delivery from Kokoro.\""));
        assert!(body.contains("\"voice\":\"af_heart\""));
    }

    #[tokio::test]
    async fn test_kokoro_sidecar_down_errors_instead_of_silent_tone() {
        // Port 1 on loopback is closed in test environments; no silent fallback tone.
        let engine = KokoroTtsEngine::new().with_endpoint("http://127.0.0.1:1");
        let req = SynthesisRequest {
            text: "Hello".to_string(),
            voice_id: "af_heart".to_string(),
            speed: 1.0,
            pitch: 0.0,
            format: voxforge_core::models::AudioContainerFormat::Wav,
        };
        let err = engine
            .synthesize(&req)
            .await
            .expect_err("Unreachable Kokoro sidecar must surface an error");
        assert!(err.to_string().contains("Kokoro sidecar unreachable"));
        assert!(!engine.health_check().await.unwrap());
    }

    #[tokio::test]
    async fn test_kokoro_sidecar_http_error_is_propagated() {
        let (url, _rx) = spawn_mock_http(
            "500 Internal Server Error",
            "application/json",
            br#"{"error":"CUDA out of memory"}"#.to_vec(),
        )
        .await;
        let engine = KokoroTtsEngine::new().with_endpoint(url);
        let req = SynthesisRequest {
            text: "Hello".to_string(),
            voice_id: "af_heart".to_string(),
            speed: 1.0,
            pitch: 0.0,
            format: voxforge_core::models::AudioContainerFormat::Wav,
        };
        let err = engine.synthesize(&req).await.unwrap_err().to_string();
        assert!(err.contains("HTTP 500"));
        assert!(err.contains("CUDA out of memory"));
    }

    #[tokio::test]
    async fn test_kokoro_health_check_requires_kokoro_backend() {
        let (url, _rx) = spawn_mock_http(
            "200 OK",
            "application/json",
            br#"{"status":"ok","ready":true,"backend":"kokoro"}"#.to_vec(),
        )
        .await;
        let engine = KokoroTtsEngine::new().with_endpoint(url);
        assert!(engine.health_check().await.unwrap());

        let (url, _rx) = spawn_mock_http(
            "200 OK",
            "application/json",
            br#"{"status":"ok","ready":true,"backend":"omnivoice"}"#.to_vec(),
        )
        .await;
        let engine = KokoroTtsEngine::new().with_endpoint(url);
        assert!(!engine.health_check().await.unwrap());
    }

    #[tokio::test]
    async fn test_kokoro_streaming_parses_actual_wav_sample_rate() {
        let wav = test_wav(22050, &[10, -10]);
        let (url, _rx) = spawn_mock_http("200 OK", "audio/wav", wav).await;
        let engine = KokoroTtsEngine::new().with_endpoint(url);
        let req = SynthesisRequest {
            text: "Hi".to_string(),
            voice_id: "bf_emma".to_string(),
            speed: 1.0,
            pitch: 0.0,
            format: voxforge_core::models::AudioContainerFormat::Wav,
        };
        let mut rx = engine.synthesize_stream(&req).await.unwrap();
        let chunk = rx.recv().await.unwrap().unwrap();
        assert_eq!(chunk.sample_rate, 22050);
        assert_eq!(chunk.pcm_data, vec![10, -10]);
    }

    #[test]
    fn test_kokoro_parse_audio_response_wav_and_raw() {
        let engine = KokoroTtsEngine::new();
        // 1. Raw PCM
        let raw = vec![0x10, 0x00, 0x20, 0x00];
        let (pcm, raw_sr) = engine.parse_audio_response(&raw).unwrap();
        assert_eq!(pcm, vec![0x0010, 0x0020]);
        assert_eq!(raw_sr, 24000);

        // 2. Synthesized valid minimal WAV
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&28u32.to_le_bytes()); // remaining len
        wav.extend_from_slice(b"WAVE");
        // Unknown 0-sized chunk preceding data (test loop termination safety)
        wav.extend_from_slice(b"LIST");
        wav.extend_from_slice(&0u32.to_le_bytes());
        // Data chunk
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&4u32.to_le_bytes());
        wav.extend_from_slice(&[0x34, 0x12, 0x78, 0x56]);

        let parsed_wav = engine.parse_audio_response(&wav);
        // LIST chunk with 0-size breaks out safely without infinite loop, returning missing data error
        assert!(parsed_wav.is_err());

        // Now with fmt + data chunk and a non-default sample rate
        let valid_wav = test_wav(22050, &[0x1234, 0x5678]);
        let (parsed_valid, sample_rate) = engine.parse_audio_response(&valid_wav).unwrap();
        assert_eq!(parsed_valid, vec![0x1234, 0x5678]);
        assert_eq!(sample_rate, 22050);

        // 32-bit IEEE float stereo WAV decodes to mono i16 instead of static noise
        let mut f32_wav = Vec::new();
        let frames: &[(f32, f32)] = &[(0.5, 0.5), (-0.5, -0.5)];
        let data_len = (frames.len() * 8) as u32;
        f32_wav.extend_from_slice(b"RIFF");
        f32_wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        f32_wav.extend_from_slice(b"WAVEfmt ");
        f32_wav.extend_from_slice(&16u32.to_le_bytes());
        f32_wav.extend_from_slice(&3u16.to_le_bytes()); // IEEE float
        f32_wav.extend_from_slice(&2u16.to_le_bytes()); // stereo
        f32_wav.extend_from_slice(&24000u32.to_le_bytes());
        f32_wav.extend_from_slice(&(24000u32 * 8).to_le_bytes());
        f32_wav.extend_from_slice(&8u16.to_le_bytes());
        f32_wav.extend_from_slice(&32u16.to_le_bytes());
        f32_wav.extend_from_slice(b"data");
        f32_wav.extend_from_slice(&data_len.to_le_bytes());
        for (l, r) in frames {
            f32_wav.extend_from_slice(&l.to_le_bytes());
            f32_wav.extend_from_slice(&r.to_le_bytes());
        }
        let (f32_pcm, f32_sr) = engine.parse_audio_response(&f32_wav).unwrap();
        assert_eq!(f32_sr, 24000);
        assert_eq!(f32_pcm.len(), 2);
        assert!((f32_pcm[0] as i32 - 16384).abs() <= 2);
        assert!((f32_pcm[1] as i32 + 16384).abs() <= 2);
    }
}
