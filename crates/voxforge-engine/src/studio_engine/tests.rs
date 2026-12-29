// Verbatim tests extracted from former `qwen3/mod.rs`.
use super::sidecar_client::{
    is_voxforge_sidecar_health_response, parse_sidecar_endpoint, sidecar_transcribe_payload,
};
use super::*;
use voxforge_core::models::AudioContainerFormat;

struct MockSidecar {
    base_url: String,
    handle: tokio::task::JoinHandle<()>,
    requests: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
}

impl MockSidecar {
    fn endpoint(&self) -> String {
        format!("{}/synthesize", self.base_url)
    }

    fn post_bodies(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for MockSidecar {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

/// Hermetic loopback sidecar for cloning-mode tests. Serves `health_status`
/// and `health_body` on every GET, and when `wav` is Some serves a WAV on
/// POST with the supplied sidecar metadata headers. The synthesis backend
/// header mirrors the `"backend"` field in `health_body` (default omnivoice).
async fn spawn_mock_sidecar(
    health_status: u16,
    health_body: &'static str,
    wav: Option<Vec<u8>>,
) -> MockSidecar {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let backend = health_body
        .split("\"backend\":\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .unwrap_or("omnivoice")
        .to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let requests_for_task = requests.clone();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            let header_end = loop {
                match socket.read(&mut chunk).await {
                    Ok(0) | Err(_) => break None,
                    Ok(n) => {
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break Some(pos + 4);
                        }
                    }
                }
            };
            let Some(header_end) = header_end else {
                continue;
            };
            let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
            let content_length = head
                .lines()
                .find_map(|line| {
                    let lower = line.to_ascii_lowercase();
                    lower
                        .strip_prefix("content-length:")
                        .and_then(|v| v.trim().parse::<usize>().ok())
                })
                .unwrap_or(0);
            while buf.len() < header_end + content_length {
                match socket.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
            }
            let is_get = head.starts_with("GET ");
            if !is_get {
                let body_text = String::from_utf8_lossy(
                    &buf[header_end..(header_end + content_length).min(buf.len())],
                )
                .to_string();
                requests_for_task.lock().unwrap().push(body_text);
            }
            let (status_line, headers, body): (&str, String, Vec<u8>) = if is_get {
                (
                    if health_status == 200 {
                        "HTTP/1.1 200 OK"
                    } else {
                        "HTTP/1.1 503 Service Unavailable"
                    },
                    "Content-Type: application/json\r\n".to_string(),
                    health_body.as_bytes().to_vec(),
                )
            } else if let Some(ref wav_bytes) = wav {
                (
                    "HTTP/1.1 200 OK",
                    format!(
                        "Content-Type: audio/wav\r\n\
                             X-VoxForge-Backend: {backend}\r\n\
                             X-VoxForge-Device: cpu\r\n\
                             X-VoxForge-Transcript-Source: auto\r\n\
                             X-VoxForge-Warnings: prompt cache miss | transcript reviewed\r\n"
                    ),
                    wav_bytes.clone(),
                )
            } else {
                (
                    "HTTP/1.1 503 Service Unavailable",
                    "Content-Type: application/json\r\n".to_string(),
                    br#"{"error":"synth unavailable"}"#.to_vec(),
                )
            };
            let response_head = format!(
                "{status_line}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = socket.write_all(response_head.as_bytes()).await;
            let _ = socket.write_all(&body).await;
            let _ = socket.shutdown().await;
        }
    });
    MockSidecar {
        base_url: format!("http://{addr}"),
        handle,
        requests,
    }
}

fn valid_clone_pcm() -> Vec<i16> {
    (0..2400)
        .map(|i| (((i % 100) * 120) - 5000) as i16)
        .collect()
}

fn clone_request_for_tests(pcm: &[i16], allow_tone_match: bool) -> CloneVoiceRequest {
    let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
    CloneVoiceRequest {
        name: "Mode Test Speaker".to_string(),
        engine_id: "qwen3-tts".to_string(),
        reference_audio_base64: Some(hex::encode(bytes)),
        reference_audio_path: None,
        reference_audio_url: None,
        reference_transcript: Some("Mode test reference sentence.".to_string()),
        additional_reference_audio_base64: vec![],
        language: "en-US".to_string(),
        description: None,
        gender: Some(Gender::Female),
        metadata: HashMap::new(),
        allow_tone_match,
    }
}

fn synth_request_for_profile(
    profile: VoiceProfile,
    allow_tone_match: bool,
) -> ClonedSynthesisRequest {
    ClonedSynthesisRequest {
        text: "Testing honest backend metadata.".to_string(),
        profile,
        speed: 1.0,
        pitch: 0.0,
        format: AudioContainerFormat::Wav,
        language: None,
        instruct: None,
        num_step: None,
        seed: None,
        precision: None,
        preprocess_prompt: None,
        split_sentences: None,
        sentence_pause_ms: None,
        isolate_vocals: None,
        mastering: None,
        mastering_profile: None,
        allow_tone_match,
    }
}

#[tokio::test]
async fn test_engine_display_name_preserves_legacy_id_and_voice_ids() {
    let engine = Qwen3TtsEngine::default();
    assert_eq!(engine.id(), "qwen3-tts");
    assert_eq!(engine.name(), "VoxForge Studio Engine");
    let voices = engine.voices().await.unwrap();
    let conversational = voices
        .iter()
        .find(|v| v.id == "qwen3-female-conversational")
        .expect("legacy conversational voice id must remain stable");
    assert_eq!(conversational.name, "VoxForge Conversational Female");
    let narrator = voices
        .iter()
        .find(|v| v.id == "qwen3-male-narrator")
        .expect("legacy narrator voice id must remain stable");
    assert_eq!(narrator.name, "VoxForge Studio Narrator");
}

#[tokio::test]
async fn test_clone_voice_fails_closed_without_sidecar_or_opt_in() {
    let engine = Qwen3TtsEngine::default();
    let req = clone_request_for_tests(&valid_clone_pcm(), false);
    let err = engine
        .clone_voice(&req)
        .await
        .expect_err("cloning must fail closed without a ready sidecar");
    let message = err.to_string();
    assert!(
        message.contains("allow_tone_match"),
        "error must explain the explicit opt-in: {message}"
    );
    assert!(
        message.contains("neural sidecar"),
        "error must name the missing neural sidecar: {message}"
    );
}

#[tokio::test]
async fn test_clone_voice_tone_match_opt_in_marks_profile_honestly() {
    let engine = Qwen3TtsEngine::default();
    let mut req = clone_request_for_tests(&valid_clone_pcm(), true);
    req.metadata
        .insert("cloning_mode".to_string(), "neural-sidecar".to_string());
    let profile = engine
        .clone_voice(&req)
        .await
        .expect("explicit Tone Match opt-in must succeed without a sidecar");
    assert_eq!(
        profile.metadata.get("cloning_mode").map(String::as_str),
        Some("tone-match"),
        "caller metadata must not overwrite the authoritative mode"
    );
    assert_eq!(
        profile.metadata.get("zero_shot").map(String::as_str),
        Some("false")
    );
    assert_eq!(
        profile.metadata.get("cloning_backend").map(String::as_str),
        Some("local-dsp")
    );
    assert!(profile
        .metadata
        .get("cloning_warning")
        .is_some_and(|w| w.contains("non-neural Tone Match")));
    let capabilities = profile.clone_capabilities.unwrap_or_default();
    assert!(capabilities.iter().any(|c| c == "tone-match"));
    assert!(!capabilities.iter().any(|c| c == "zero-shot"));
}

#[tokio::test]
async fn test_dead_sidecar_fails_closed_and_opt_in_resolves_tone_match() {
    let engine = Qwen3TtsEngine::default().with_endpoint("http://127.0.0.1:1");
    let req = clone_request_for_tests(&valid_clone_pcm(), false);
    assert!(
        engine.clone_voice(&req).await.is_err(),
        "unreachable sidecar must fail closed without opt-in"
    );
    let resolution = engine
        .resolve_cloning_mode(true)
        .await
        .expect("explicit opt-in must resolve to Tone Match when sidecar is dead");
    assert_eq!(resolution.mode, "tone-match");
    assert!(resolution
        .warning
        .as_deref()
        .is_some_and(|w| w.contains("non-neural Tone Match")));

    let profile = engine
        .clone_voice(&clone_request_for_tests(&valid_clone_pcm(), true))
        .await
        .expect("Tone Match opt-in must still create a profile when sidecar is dead");
    assert_eq!(
        profile.metadata.get("cloning_mode").map(String::as_str),
        Some("tone-match")
    );
    assert!(profile
        .metadata
        .get("cloning_warning")
        .is_some_and(|w| w.contains("unavailable")));
}

#[tokio::test]
async fn test_sidecar_not_ready_or_not_cloning_capable_fails_closed() {
    let not_ready = spawn_mock_sidecar(
            503,
            r#"{"status":"starting","ready":false,"backend":"omnivoice","cloning_capable":false,"error":"loading weights"}"#,
            None,
        )
        .await;
    let engine = Qwen3TtsEngine::default().with_endpoint(not_ready.endpoint());
    let req = clone_request_for_tests(&valid_clone_pcm(), false);
    let err = engine
        .clone_voice(&req)
        .await
        .expect_err("ready=false sidecar must fail closed");
    assert!(err.to_string().contains("not ready"), "got: {err}");
    let tone_match = engine
        .clone_voice(&clone_request_for_tests(&valid_clone_pcm(), true))
        .await
        .expect("explicit opt-in may use Tone Match when sidecar is not ready");
    assert!(tone_match
        .metadata
        .get("cloning_warning")
        .is_some_and(|w| w.contains("not ready")));

    let non_cloning = spawn_mock_sidecar(
            200,
            r#"{"status":"ready","ready":true,"backend":"kokoro","cloning_capable":false,"device":"cpu"}"#,
            None,
        )
        .await;
    let engine = Qwen3TtsEngine::default().with_endpoint(non_cloning.endpoint());
    let err = engine
        .clone_voice(&req)
        .await
        .expect_err("non-cloning sidecar must fail closed");
    assert!(
        err.to_string().contains("not cloning-capable"),
        "got: {err}"
    );
}

#[tokio::test]
async fn test_neural_sidecar_synthesis_returns_backend_metadata() {
    let pcm: Vec<i16> = (0..2400).map(|i| ((i % 200) - 100) as i16 * 80).collect();
    let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
    let mock = spawn_mock_sidecar(
            200,
            r#"{"status":"ready","ready":true,"backend":"omnivoice","cloning_capable":true,"device":"cpu"}"#,
            Some(wav),
        )
        .await;
    let engine = Qwen3TtsEngine::default().with_endpoint(mock.endpoint());
    let profile = engine
        .clone_voice(&clone_request_for_tests(&valid_clone_pcm(), false))
        .await
        .expect("ready cloning sidecar must allow clone_voice");
    assert_eq!(
        profile.metadata.get("cloning_mode").map(String::as_str),
        Some("neural-sidecar")
    );
    assert_eq!(
        profile.metadata.get("zero_shot").map(String::as_str),
        Some("true")
    );
    assert_eq!(
        profile.metadata.get("cloning_backend").map(String::as_str),
        Some("omnivoice")
    );
    assert_eq!(
        profile.metadata.get("cloning_device").map(String::as_str),
        Some("cpu")
    );

    let (chunk, _, meta) = engine
        .synthesize_cloned_hq_with_meta(&synth_request_for_profile(profile, false))
        .await
        .expect("mock neural sidecar synthesis must succeed");
    assert!(!chunk.pcm_data.is_empty());
    assert_eq!(meta.backend.as_deref(), Some("omnivoice"));
    assert_eq!(meta.device.as_deref(), Some("cpu"));
    assert_eq!(meta.transcript_source.as_deref(), Some("auto"));
    assert_eq!(
        meta.warnings,
        vec!["prompt cache miss", "transcript reviewed"]
    );
    assert!(meta
        .warnings
        .iter()
        .all(|w| !w.contains("non-neural Tone Match")));
}

#[tokio::test]
async fn test_qwen3_cloning_and_synthesis() {
    let engine = Qwen3TtsEngine::default();
    assert!(engine.supports_cloning());

    let fake_pcm: Vec<i16> = (0..2400).map(|i| ((i % 100) * 100) as i16).collect();
    let bytes: Vec<u8> = fake_pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
    let b64 = hex::encode(bytes);

    let req = CloneVoiceRequest {
        name: "Sample Speaker".to_string(),
        engine_id: "qwen3-tts".to_string(),
        reference_audio_base64: Some(b64),
        reference_audio_path: None,
        reference_audio_url: None,
        reference_transcript: Some("Sample speaker reference sentence.".to_string()),
        additional_reference_audio_base64: vec![],
        language: "en-US".to_string(),
        description: Some("Custom cloned speaker".to_string()),
        gender: Some(Gender::Female),
        metadata: HashMap::new(),
        allow_tone_match: true,
    };

    let profile = engine
        .clone_voice(&req)
        .await
        .expect("Cloning must succeed");
    assert_eq!(profile.name, "Sample Speaker");
    assert!(profile.embedding.is_some());
    assert_eq!(profile.embedding.as_ref().unwrap().len(), 512);

    let synth_req = ClonedSynthesisRequest {
        text: "Testing cloned synthesis output with Qwen3-TTS".to_string(),
        profile,
        speed: 1.0,
        pitch: 0.0,
        format: AudioContainerFormat::Wav,
        language: None,
        instruct: None,
        num_step: None,
        seed: None,
        precision: None,
        preprocess_prompt: None,
        split_sentences: None,
        sentence_pause_ms: None,
        isolate_vocals: None,
        mastering: None,
        mastering_profile: None,
        allow_tone_match: true,
    };

    match engine.synthesize_cloned(&synth_req).await {
        Ok(chunk) => {
            assert_eq!(chunk.sample_rate, 24000);
            assert!(!chunk.pcm_data.is_empty());
        }
        Err(e) => {
            let err_str = e.to_string();
            assert!(
                err_str.contains("No such host is known")
                    || err_str.contains("failed to lookup address")
                    || err_str.contains("Connect")
                    || err_str.contains("timeout")
                    || err_str.contains("timed out")
                    || err_str.contains("Edge TTS WebSocket error"),
                "Unexpected synthesis error: {err_str}"
            );
        }
    }
}

fn clone_request_from_pcm(pcm: &[i16]) -> CloneVoiceRequest {
    let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
    CloneVoiceRequest {
        name: "Guard Speaker".to_string(),
        engine_id: "qwen3-tts".to_string(),
        reference_audio_base64: Some(hex::encode(bytes)),
        reference_audio_path: None,
        reference_audio_url: None,
        reference_transcript: None,
        additional_reference_audio_base64: vec![],
        language: "en-US".to_string(),
        description: None,
        gender: None,
        metadata: HashMap::new(),
        allow_tone_match: false,
    }
}

#[tokio::test]
async fn test_clone_voice_rejects_too_short_reference() {
    // A 50 ms reference cannot yield a real handcrafted acoustic feature vector; cloning used to
    // succeed and store an all-zero embedding instead.
    let engine = Qwen3TtsEngine::default();
    let pcm: Vec<i16> = (0..1200).map(|i| ((i % 100) * 100 - 5000) as i16).collect();
    let err = engine
        .clone_voice(&clone_request_from_pcm(&pcm))
        .await
        .expect_err("too-short reference audio must be rejected");
    assert!(
        matches!(err, VoxForgeError::Config(_)),
        "expected Config error, got {err:?}"
    );
    assert!(err.to_string().contains("too short"), "got: {err}");
}

#[tokio::test]
async fn test_clone_voice_rejects_digital_silence() {
    // Two seconds of pure zeros is long enough by sample count but carries no
    // speaker information; it must not become a stored profile.
    let engine = Qwen3TtsEngine::default();
    let pcm: Vec<i16> = vec![0; 48_000];
    let err = engine
        .clone_voice(&clone_request_from_pcm(&pcm))
        .await
        .expect_err("digital silence must be rejected");
    assert!(
        matches!(err, VoxForgeError::Config(_)),
        "expected Config error, got {err:?}"
    );
    assert!(err.to_string().contains("silence"), "got: {err}");
}

#[test]
fn test_resolve_cross_lingual_base_voice() {
    // Malayalam text with male gender -> ml-IN-MidhunNeural
    let ml_voice_male =
        resolve_cross_lingual_base_voice(Some(&Gender::Male), "നമസ്കാരം സുഖമാണോ", "en-US");
    assert_eq!(ml_voice_male, "ml-IN-MidhunNeural");

    // Malayalam text with female gender -> ml-IN-SobhanaNeural
    let ml_voice_female =
        resolve_cross_lingual_base_voice(Some(&Gender::Female), "നമസ്കാരം", "en-US");
    assert_eq!(ml_voice_female, "ml-IN-SobhanaNeural");

    // Hindi text -> hi-IN-SwaraNeural
    let hi_voice = resolve_cross_lingual_base_voice(Some(&Gender::Female), "नमस्ते भारत", "en-US");
    assert_eq!(hi_voice, "hi-IN-SwaraNeural");

    // German profile language -> de-DE-KatjaNeural
    let de_voice = resolve_cross_lingual_base_voice(Some(&Gender::Female), "Guten Morgen", "de-DE");
    assert_eq!(de_voice, "de-DE-KatjaNeural");

    // English text with male gender -> en-US-GuyNeural
    let en_voice = resolve_cross_lingual_base_voice(Some(&Gender::Male), "Hello world", "en-US");
    assert_eq!(en_voice, "en-US-GuyNeural");

    // ISO 639-3 macrolanguage codes & expanded scripts
    assert_eq!(normalize_language_code("arb"), "ar");
    assert!(is_valid_language_code("en"));
    assert!(is_valid_language_code("en-US"));
    assert!(is_valid_language_code("ml_IN"));
    assert!(is_valid_language_code("zh-CN-liaoning"));
    assert!(is_valid_language_code("AUTO"));
    assert!(is_valid_language_code("Portuguese (Brazil)"));
    assert!(!is_valid_language_code("not-a-lang"));
    assert!(!is_valid_language_code("english please"));
    assert!(!is_valid_language_code("-en"));
    assert!(!is_valid_language_code("en-"));
    assert!(!is_valid_language_code("x1"));
    assert_eq!(normalize_language_code("arb"), "ar");
    assert_eq!(normalize_language_code("mal"), "ml");
    assert_eq!(normalize_language_code("ml-Latn"), "ml");
    assert_eq!(normalize_language_code("Portuguese (Brazil)"), "pt-BR");
    assert_eq!(
        resolve_cross_lingual_base_voice(Some(&Gender::Male), "Marhaba", "arb"),
        "ar-SA-HamedNeural"
    );
    assert_eq!(detect_script_lang("Привет мир"), "ru");
    assert_eq!(detect_script_lang("Γεια σου"), "el");
    assert_eq!(detect_script_lang("שלום"), "he");
    assert_eq!(detect_script_lang("สวัสดี"), "th");
    assert_eq!(detect_script_lang("გამარჯობა"), "ka");
    assert_eq!(detect_script_lang("Բարև"), "hy");
    assert_eq!(detect_script_lang("ሰላም"), "am");
    assert!((nominal_base_voice_f0("ar-SA-HamedNeural") - 120.0).abs() < 1.0);
    assert!((nominal_base_voice_f0("ru-RU-DmitryNeural") - 120.0).abs() < 1.0);
    assert!((nominal_base_voice_f0("el-GR-NestorasNeural") - 120.0).abs() < 1.0);
}

#[test]
fn test_is_valid_language_code_rejects_unknown_primary_subtags() {
    // Syntactically BCP-47 shaped but not a real supported language.
    assert!(!is_valid_language_code("zz_INVALID"));
    assert!(!is_valid_language_code("xx-XX"));
    // Supported catalog/Edge/alias codes still validate.
    for code in [
        "en",
        "en-US",
        "ml-IN",
        "or-IN",
        "ory",
        "pa-IN",
        "ru-RU",
        "el-GR",
        "th-TH",
        "hy-AM",
        "zh-CN-liaoning",
        "arb",
        "fil",
        "yue",
    ] {
        assert!(is_valid_language_code(code), "{code}");
    }
    for line in LANGUAGE_CATALOG_TSV.lines().skip(1) {
        if let Some(id) = line.split('\t').next() {
            let id = id.trim();
            assert!(is_valid_language_code(id), "catalog id {id}");
        }
    }
}

#[test]
fn test_normalize_detected_language_code_maps_bare_whisper_codes() {
    assert_eq!(normalize_detected_language_code("en"), "en-US");
    assert_eq!(normalize_detected_language_code("ml"), "ml-IN");
    assert_eq!(normalize_detected_language_code("hi"), "hi-IN");
    assert_eq!(normalize_detected_language_code("zh"), "zh-CN");
    assert_eq!(normalize_detected_language_code("ml-IN"), "ml-IN");
    assert_eq!(normalize_detected_language_code("en-GB"), "en-GB");
    assert_eq!(normalize_detected_language_code("ind"), "id-ID");
    assert_eq!(normalize_detected_language_code("aeb"), "ar-SA");
    assert_eq!(normalize_detected_language_code("wuu"), "zh-CN");
    assert_eq!(normalize_detected_language_code("jw"), "jv-ID");
    assert_eq!(normalize_detected_language_code("tl"), "fil-PH");
    assert_eq!(normalize_detected_language_code("no"), "nb-NO");
    assert_eq!(normalize_detected_language_code("yue"), "yue-CN");
    assert_eq!(normalize_detected_language_code("be"), "be-BY");
    assert_eq!(normalize_detected_language_code("hy"), "hy-AM");
}

#[test]
fn test_language_matrix_edge_table_scripts_and_detection_parity() {
    let mut seen = std::collections::HashSet::new();
    for &(locale, male, female) in EDGE_TTS_LANG_TABLE {
        assert!(
            seen.insert(locale),
            "duplicate locale in EDGE_TTS_LANG_TABLE: {locale}"
        );
        assert!(!male.is_empty() && !female.is_empty());
        let base = locale.split('-').next().unwrap_or(locale);
        let detected = normalize_detected_language_code(base);
        assert!(
            EDGE_TTS_LANG_TABLE.iter().any(|&(l, _, _)| l == detected),
            "detected language {detected} for base {base} is missing from EDGE_TTS_LANG_TABLE"
        );
        assert_eq!(
            resolve_cross_lingual_base_voice(Some(&Gender::Male), "", locale),
            male,
            "male voice resolution mismatch for {locale}"
        );
        assert_eq!(
            resolve_cross_lingual_base_voice(Some(&Gender::Female), "", locale),
            female,
            "female voice resolution mismatch for {locale}"
        );
    }
    assert_eq!(seen.len(), 151);

    let script_samples = [
        ("നമസ്കാരം", "ml"),
        ("नमस्ते", "hi"),
        ("வணக்கம்", "ta"),
        ("నమస్కారం", "te"),
        ("ನಮಸ್ಕಾರ", "kn"),
        ("নমস্কার", "bn"),
        ("નમસ્તે", "gu"),
        ("ਸਤ ਸ੍ਰੀ ਅਕਾਲ", "pa"),
        ("ନମସ୍କାର", "or"),
        ("ආයුබෝවන්", "si"),
        ("مرحبا", "ar"),
        ("Привет", "ru"),
        ("こんにちは", "ja"),
        ("你好", "zh"),
        ("안녕하세요", "ko"),
        ("Γεια σου", "el"),
        ("שלום", "he"),
        ("สวัสดี", "th"),
        ("ສະບາຍດີ", "lo"),
        ("မင်္ဂလာပါ", "my"),
        ("សួស្តី", "km"),
        ("გამარჯობა", "ka"),
        ("Բարև", "hy"),
        ("ሰላም", "am"),
    ];
    for (sample, expected) in script_samples {
        let detected = detect_script_lang(sample);
        assert_eq!(detected, expected, "script detection failed for {sample}");
        let locale = normalize_detected_language_code(detected);
        assert!(
            EDGE_TTS_LANG_TABLE.iter().any(|&(l, _, _)| l == locale),
            "script language {detected} resolved to unsupported locale {locale}"
        );
    }
}

#[test]
fn test_all_catalog_and_edge_locales_validate_and_route() {
    let catalog_rows: Vec<(&str, &str)> = LANGUAGE_CATALOG_TSV
        .lines()
        .skip(1)
        .filter_map(|line| {
            let mut cols = line.split('\t');
            let id = cols.next()?.trim();
            let _name = cols.next()?;
            let iso = cols.next().unwrap_or("").trim();
            if id.is_empty() {
                None
            } else {
                Some((id, iso))
            }
        })
        .collect();
    assert_eq!(catalog_rows.len(), 646, "catalog row count changed");
    let unique_ids: std::collections::HashSet<&str> =
        catalog_rows.iter().map(|(id, _)| *id).collect();
    assert_eq!(unique_ids.len(), 646, "duplicate catalog language id");
    for &(id, iso) in &catalog_rows {
        assert!(is_valid_language_code(id), "catalog id rejected: {id}");
        if !iso.is_empty() {
            assert!(is_valid_language_code(iso), "catalog iso rejected: {iso}");
        }
        let normalized = normalize_language_code(id);
        assert!(
            !normalized.is_empty(),
            "catalog id normalized to empty: {id}"
        );
        assert!(
            !normalized.eq_ignore_ascii_case("AUTO"),
            "catalog id normalized to AUTO: {id}"
        );
    }

    let make_req = |profile_language: &str, request_language: Option<&str>, text: &str| {
        ClonedSynthesisRequest {
            text: text.to_string(),
            profile: voxforge_core::models::VoiceProfile {
                id: "matrix-profile".to_string(),
                name: "Matrix".to_string(),
                engine_id: "qwen3-tts".to_string(),
                description: None,
                language: profile_language.to_string(),
                gender: None,
                reference_audio_path: None,
                reference_audio_base64: None,
                reference_transcript: None,
                embedding: None,
                clone_capabilities: None,
                similarity_score: None,
                sample_count: 1,
                version: 1,
                metadata: HashMap::new(),
                created_at: Utc::now(),
                refined_at: None,
            },
            speed: 1.0,
            pitch: 0.0,
            format: AudioContainerFormat::Wav,
            language: request_language.map(str::to_string),
            instruct: None,
            num_step: None,
            seed: None,
            precision: None,
            preprocess_prompt: None,
            split_sentences: None,
            sentence_pause_ms: None,
            isolate_vocals: None,
            mastering: None,
            mastering_profile: None,
            allow_tone_match: false,
        }
    };

    for &(locale, _, _) in EDGE_TTS_LANG_TABLE {
        assert!(
            is_valid_language_code(locale),
            "edge locale rejected: {locale}"
        );
        let normalized = normalize_language_code(locale);
        assert!(
            !normalized.is_empty() && !normalized.eq_ignore_ascii_case("AUTO"),
            "edge locale normalized badly: {locale} -> {normalized}"
        );
        assert_eq!(
            resolve_cloned_target_language(&make_req(locale, Some(locale), "123")),
            normalized,
            "explicit target language mismatch for {locale}"
        );
        assert_eq!(
            resolve_cloned_target_language(&make_req(locale, None, "123")),
            normalized,
            "profile target language mismatch for {locale}"
        );
    }
}

#[test]
fn test_normalize_language_code_aliases_and_macros() {
    assert_eq!(normalize_language_code("Portuguese (Brazil)"), "pt-BR");
    assert_eq!(normalize_language_code("Chinese (Simplified)"), "zh-CN");
    assert_eq!(normalize_language_code("Chinese (Traditional)"), "zh-TW");
    assert_eq!(normalize_language_code("ml-Latn"), "ml");
    assert_eq!(normalize_language_code("hi_Latn"), "hi");
    assert_eq!(normalize_language_code("zh-Hans"), "zh-CN");
    assert_eq!(normalize_language_code("zh-Hant"), "zh-TW");
    assert_eq!(normalize_language_code("ces"), "cs");
    assert_eq!(normalize_language_code("deu"), "de");
    assert_eq!(normalize_language_code("en_gb"), "en-GB");
    assert_eq!(normalize_language_code("en-HK"), "en-HK");
    assert_eq!(normalize_language_code("de-CH"), "de-CH");
    assert_eq!(normalize_language_code("jw"), "jv");
    assert_eq!(normalize_language_code("tl"), "fil");
    assert_eq!(normalize_language_code("no"), "nb");
    assert_eq!(normalize_language_code("nor"), "nb");
    assert_eq!(normalize_language_code("yue"), "yue");
    assert_eq!(normalize_language_code("yue-CN"), "yue-CN");
    assert_eq!(normalize_language_code("zh-HK"), "zh-HK");
    assert_eq!(normalize_language_code("zh-CN-liaoning"), "zh-CN-liaoning");
    assert_eq!(normalize_language_code("Chinese (Hong Kong)"), "zh-HK");
    assert_eq!(normalize_language_code("AUTO"), "en-US");
    assert_eq!(normalize_language_code("  "), "en-US");
}

#[test]
fn test_resolve_pronunciation_language_never_returns_auto() {
    assert_eq!(
        resolve_pronunciation_language(Some("AUTO"), "നമസ്കാരം"),
        Some("ml-IN".to_string())
    );
    assert_eq!(
        resolve_pronunciation_language(Some("en-US"), "നമസ്കാരം"),
        Some("en-US".to_string())
    );
    assert_eq!(
        resolve_pronunciation_language(None, "नमस्ते दुनिया"),
        Some("hi-IN".to_string())
    );
    assert_eq!(resolve_pronunciation_language(None, "hello world"), None);
    assert_eq!(
        resolve_pronunciation_language(Some("  "), "hello world"),
        None
    );
}

#[test]
fn test_sidecar_transcribe_payload_defaults_strict_and_forwards_opt_in() {
    let strict = sidecar_transcribe_payload("ZHVtbXk=", Some("te-IN"), false);
    assert_eq!(strict["language"], "te-IN");
    assert_eq!(strict["allow_language_fallback"], false);
    let fallback = sidecar_transcribe_payload("ZHVtbXk=", Some("te-IN"), true);
    assert_eq!(fallback["allow_language_fallback"], true);
    let auto = sidecar_transcribe_payload("ZHVtbXk=", None, false);
    assert!(auto["language"].is_null());
}

#[test]
fn test_parse_sidecar_endpoint_handles_sentinels_and_trailing_slashes() {
    for sentinel in ["off", " OFF ", "none", "disabled", "  "] {
        assert_eq!(parse_sidecar_endpoint(sentinel), None, "{sentinel}");
    }
    assert_eq!(
        parse_sidecar_endpoint(" http://127.0.0.1:9000/ "),
        Some("http://127.0.0.1:9000".to_string())
    );
}

#[test]
fn test_is_voxforge_sidecar_health_response_rejects_unrelated_apps() {
    let unrelated = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"status\":\"ok\",\"app\":\"voxpilot\"}";
    assert!(!is_voxforge_sidecar_health_response(unrelated));
    let plain_html = "HTTP/1.1 200 OK\r\n\r\n<html>ok</html>";
    assert!(!is_voxforge_sidecar_health_response(plain_html));
    let sidecar_ready =
            "HTTP/1.0 200 OK\r\n\r\n{\"status\":\"ok\",\"ready\":true,\"backend\":\"omnivoice\",\"cloning_capable\":true}";
    assert!(is_voxforge_sidecar_health_response(sidecar_ready));
    let sidecar_error =
            "HTTP/1.0 503 Service Unavailable\r\n\r\n{\"status\":\"error\",\"ready\":false,\"backend\":null,\"available_backends\":{}}";
    assert!(is_voxforge_sidecar_health_response(sidecar_error));
}

#[test]
fn test_parse_sidecar_warnings_header_splits_and_trims() {
    assert!(parse_sidecar_warnings_header("").is_empty());
    assert_eq!(
        parse_sidecar_warnings_header("auto transcript rejected: empty | reference cache miss | "),
        vec!["auto transcript rejected: empty", "reference cache miss"]
    );
}

#[test]
fn test_parse_sidecar_transcription_payload_validation() {
    // Malformed / empty objects are rejected outright.
    assert!(parse_sidecar_transcription_payload(&serde_json::json!({})).is_none());
    assert!(parse_sidecar_transcription_payload(&serde_json::json!("not-an-object")).is_none());

    // Missing explicit `valid` is treated as invalid, never as an empty success.
    let unvalidated = parse_sidecar_transcription_payload(&serde_json::json!({
        "text": "hello",
        "language": "en",
    }))
    .expect("has text field");
    assert!(!unvalidated.valid);
    assert!(unvalidated.segments.is_empty());

    // Valid transcript preserves language metadata and timed segments.
    let valid = parse_sidecar_transcription_payload(&serde_json::json!({
        "text": "  നമസ്കാരം  ",
        "valid": true,
        "language": "ml",
        "language_probability": 0.91,
        "duration_seconds": 2.4,
        "segments": [
            { "start": 0.2, "end": 1.4, "text": "നമസ്കാരം" },
            { "start": 1.5, "end": 0.1, "text": "  " },
        ],
    }))
    .expect("valid payload parses");
    assert!(valid.valid);
    assert_eq!(valid.text, "നമസ്കാരം");
    assert_eq!(valid.detected_language.as_deref(), Some("ml"));
    assert_eq!(valid.segments.len(), 1);
    assert_eq!(valid.segments[0].start_seconds, 0.2);
    assert_eq!(valid.segments[0].end_seconds, 1.4);

    // Valid=false suppresses any segments even if the sidecar included them.
    let invalid = parse_sidecar_transcription_payload(&serde_json::json!({
        "text": "loop loop loop",
        "valid": false,
        "language": "en",
        "segments": [{ "start": 0.0, "end": 1.0, "text": "loop loop loop" }],
    }))
    .expect("invalid payload still returns metadata");
    assert!(!invalid.valid);
    assert!(invalid.segments.is_empty());
    assert_eq!(invalid.detected_language.as_deref(), Some("en"));
}

#[test]
fn test_resolve_clone_language_prefers_confident_audio_detection() {
    let (lang, source, probability) = resolve_clone_language(
        "AUTO",
        Some(("ml", Some(0.94))),
        Some("This is clearly an English transcript supplied by the caller."),
    );
    assert_eq!(lang, "ml-IN");
    assert_eq!(source, "audio-detection");
    assert_eq!(probability, Some(0.94));

    // Low-confidence audio guess falls back to the transcript text detector.
    let (lang, source, probability) = resolve_clone_language(
        "AUTO",
        Some(("ml", Some(0.20))),
        Some("This is clearly an English transcript supplied by the caller."),
    );
    assert_eq!(lang, "en-US");
    assert_eq!(source, "transcript-detection");
    assert_eq!(probability, None);

    // Explicit user choice always wins over audio detection.
    let (lang, source, _) = resolve_clone_language("en-GB", Some(("ml", Some(0.99))), None);
    assert_eq!(lang, "en-GB");
    assert_eq!(source, "explicit");

    // No evidence at all stays honestly unresolved.
    let (lang, source, _) = resolve_clone_language("AUTO", None, None);
    assert_eq!(lang, "AUTO");
    assert_eq!(source, "unresolved");
}

#[test]
fn test_resolve_cross_lingual_malayalam_profile_latin_text() {
    assert_eq!(
        resolve_cross_lingual_base_voice(
            Some(&Gender::Male),
            "What are you doing for me?",
            "ml-IN"
        ),
        "en-IN-PrabhatNeural"
    );
    assert_eq!(
        resolve_cross_lingual_base_voice(
            Some(&Gender::Female),
            "What are you doing for me?",
            "ml-IN"
        ),
        "en-IN-NeerjaNeural"
    );
    assert_eq!(
        resolve_cross_lingual_base_voice(Some(&Gender::Male), "നമസ്കാരം", "ml-IN"),
        "ml-IN-MidhunNeural"
    );
}

#[test]
fn test_resolve_cloned_profile_gender_honors_explicit_choice() {
    assert_eq!(
        resolve_cloned_profile_gender(Some(&Gender::Female), Some(0.0)),
        Gender::Female
    );
    assert_eq!(
        resolve_cloned_profile_gender(Some(&Gender::Female), Some(115.0)),
        Gender::Female
    );
    assert_eq!(
        resolve_cloned_profile_gender(Some(&Gender::Male), Some(215.0)),
        Gender::Male
    );
    assert_eq!(
        resolve_cloned_profile_gender(Some(&Gender::Neutral), Some(125.0)),
        Gender::Male
    );
    assert_eq!(
        resolve_cloned_profile_gender(None, Some(0.0)),
        Gender::Female
    );
}

#[test]
fn test_extract_speaker_embedding_with_acoustic_preconditioning() {
    // Empty buffer returns zeros
    let empty_emb = Qwen3TtsEngine::extract_speaker_embedding(&[]);
    assert_eq!(empty_emb.len(), 512);
    assert!(empty_emb.iter().all(|&v| v == 0.0));

    // Audio with low rumble (25Hz) plus speech frequencies (400Hz)
    let sample_rate = 24000f32;
    let pcm: Vec<i16> = (0..4800)
        .map(|i| {
            let t = i as f32 / sample_rate;
            let rumble = (2.0 * std::f32::consts::PI * 25.0 * t).sin() * 8000.0;
            let voice = (2.0 * std::f32::consts::PI * 400.0 * t).sin() * 12000.0;
            (rumble + voice).round() as i16
        })
        .collect();

    let emb = Qwen3TtsEngine::extract_speaker_embedding(&pcm);
    assert_eq!(emb.len(), 512);
    assert!(emb.iter().all(|&v| v.is_finite()));
    // Embedding should have non-trivial variation
    let non_zero_count = emb.iter().filter(|&&v| v.abs() > 0.0001).count();
    assert!(non_zero_count > 400);
}

#[test]
fn test_cloned_target_language_auto_resolves_from_text() {
    let make_req = |profile_language: &str, request_language: Option<&str>, text: &str| {
        ClonedSynthesisRequest {
            text: text.to_string(),
            profile: voxforge_core::models::VoiceProfile {
                id: "auto-lang-profile".to_string(),
                name: "Auto Lang".to_string(),
                engine_id: "qwen3-tts".to_string(),
                description: None,
                language: profile_language.to_string(),
                gender: None,
                reference_audio_path: None,
                reference_audio_base64: None,
                reference_transcript: None,
                embedding: None,
                clone_capabilities: None,
                similarity_score: None,
                sample_count: 1,
                version: 1,
                metadata: HashMap::new(),
                created_at: Utc::now(),
                refined_at: None,
            },
            speed: 1.0,
            pitch: 0.0,
            format: AudioContainerFormat::Wav,
            language: request_language.map(str::to_string),
            instruct: None,
            num_step: None,
            seed: None,
            precision: None,
            preprocess_prompt: None,
            split_sentences: None,
            sentence_pause_ms: None,
            isolate_vocals: None,
            mastering: None,
            mastering_profile: None,
            allow_tone_match: false,
        }
    };

    // AUTO profile + Malayalam text must target Malayalam, not en-US.
    assert_eq!(
        resolve_cloned_target_language(&make_req("AUTO", None, "നമസ്കാരം, സുഖമാണോ?")),
        "ml-IN"
    );
    // Explicit request language wins.
    assert_eq!(
        resolve_cloned_target_language(&make_req("AUTO", Some("en-US"), "നമസ്കാരം")),
        "en-US"
    );
    // Resolved profile language is kept.
    assert_eq!(
        resolve_cloned_target_language(&make_req("ml-IN", None, "Hello there")),
        "ml-IN"
    );
    // A non-Latin text script overrides a mismatched profile language
    // (e.g. English-cloned voice speaking Malayalam without `language`).
    assert_eq!(
        resolve_cloned_target_language(&make_req("en-US", None, "നമസ്കാരം, സുഖമാണോ?")),
        "ml-IN"
    );
    assert_eq!(
        resolve_cloned_target_language(&make_req("en-US", None, "مرحبا. هذا اختبار.")),
        "ar-SA"
    );
    assert_eq!(
        resolve_cloned_target_language(&make_req("en-US", None, "こんにちは。")),
        "ja-JP"
    );
    // Profiles already written in that script keep their regional variant.
    assert_eq!(
        resolve_cloned_target_language(&make_req("mr-IN", None, "नमस्कार. ही एक चाचणी आहे.")),
        "mr-IN"
    );
    assert_eq!(
        resolve_cloned_target_language(&make_req("fa-IR", None, "سلام. این یک آزمون است.")),
        "fa-IR"
    );
    assert_eq!(
        resolve_cloned_target_language(&make_req("uk-UA", None, "Вітаю. Це мовний тест.")),
        "uk-UA"
    );
    // An explicit request language still wins over script detection.
    assert_eq!(
        resolve_cloned_target_language(&make_req("en-US", Some("hi-IN"), "こんにちは。")),
        "hi-IN"
    );
    // Latin text under AUTO resolves via language detection or en-US fallback.
    assert_eq!(
        resolve_cloned_target_language(&make_req("AUTO", None, "Hello there, how are you?")),
        "en-US"
    );
    // A confident Latin-script language different from the profile language
    // overrides it, matching the non-Latin script behavior.
    assert_eq!(
        resolve_cloned_target_language(&make_req(
            "en-US",
            None,
            "Ich heiße Anna und ich arbeite jeden Tag mit einem kleinen Team."
        )),
        "de-DE"
    );
    assert_eq!(
        resolve_cloned_target_language(&make_req(
            "ml-IN",
            None,
            "Je m'appelle Marie et je travaille dans une petite équipe tous les jours."
        )),
        "fr-FR"
    );
    // Same-language Latin text keeps the profile's regional variant.
    assert_eq!(
        resolve_cloned_target_language(&make_req(
            "en-GB",
            None,
            "The workshop is quiet and the light is good for this kind of work."
        )),
        "en-GB"
    );
    // Short or ambiguous Latin text does not have enough evidence to
    // override the profile language.
    assert_eq!(
        resolve_cloned_target_language(&make_req("de-DE", None, "Guten Morgen")),
        "de-DE"
    );
    assert_eq!(
        resolve_cloned_target_language(&make_req("de-DE", None, "Hello there")),
        "de-DE"
    );
    // Explicit request language still wins over Latin text detection.
    assert_eq!(
        resolve_cloned_target_language(&make_req(
            "en-US",
            Some("de-DE"),
            "Hello there, how are you?"
        )),
        "de-DE"
    );

    // Catalog-specific IDs that the generic macro map aliases must stay
    // distinct for OmniVoice conditioning instead of collapsing to ar/nb.
    for (code, expected) in [
        ("acm", "acm"),
        ("aeb", "aeb"),
        ("apc", "apc"),
        ("apd", "apd"),
        ("arb", "arb"),
        ("ary", "ary"),
        ("arz", "arz"),
        ("no", "no"),
        ("npi", "npi"),
        ("acm-IQ", "acm"),
        ("no-NO", "no"),
    ] {
        assert_eq!(
            resolve_cloned_target_language(&make_req("AUTO", Some(code), "123")),
            expected,
            "explicit catalog target changed for {code}"
        );
    }
    // Profile catalog targets are preserved when they match the text.
    assert_eq!(
        resolve_cloned_target_language(&make_req("arb", None, "مرحبا. هذا اختبار.")),
        "arb"
    );
    assert_eq!(
        resolve_cloned_target_language(&make_req("no", None, "123")),
        "no"
    );
    // Ordinary regional tags still keep their region.
    assert_eq!(
        resolve_cloned_target_language(&make_req("en-US", Some("en-US"), "123")),
        "en-US"
    );
}

#[test]
fn test_cloned_target_language_preserves_all_catalog_ids() {
    let make_req = |profile_language: &str, request_language: Option<&str>, text: &str| {
        ClonedSynthesisRequest {
            text: text.to_string(),
            profile: voxforge_core::models::VoiceProfile {
                id: "catalog-target-profile".to_string(),
                name: "Catalog Target".to_string(),
                engine_id: "qwen3-tts".to_string(),
                description: None,
                language: profile_language.to_string(),
                gender: None,
                reference_audio_path: None,
                reference_audio_base64: None,
                reference_transcript: None,
                embedding: None,
                clone_capabilities: None,
                similarity_score: None,
                sample_count: 1,
                version: 1,
                metadata: HashMap::new(),
                created_at: Utc::now(),
                refined_at: None,
            },
            speed: 1.0,
            pitch: 0.0,
            format: AudioContainerFormat::Wav,
            language: request_language.map(str::to_string),
            instruct: None,
            num_step: None,
            seed: None,
            precision: None,
            preprocess_prompt: None,
            split_sentences: None,
            sentence_pause_ms: None,
            isolate_vocals: None,
            mastering: None,
            mastering_profile: None,
            allow_tone_match: false,
        }
    };
    for line in LANGUAGE_CATALOG_TSV.lines().skip(1) {
        let id = line.split('\t').next().unwrap_or("").trim();
        if id.is_empty() {
            continue;
        }
        assert_eq!(
            resolve_cloned_target_language(&make_req("AUTO", Some(id), "123")),
            id,
            "explicit catalog target changed for {id}"
        );
    }
}

#[test]
fn test_local_dsp_warns_when_isolate_vocals_requested() {
    assert!(local_dsp_synthesis_warnings(None).is_empty());
    assert!(local_dsp_synthesis_warnings(Some(false)).is_empty());
    let warnings = local_dsp_synthesis_warnings(Some(true));
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].contains("isolate_vocals"));
    assert!(warnings[0].contains("Demucs"));
    assert!(warnings[0].contains("raw reference"));
}

#[test]
fn test_decode_compressed_reference_formats() {
    // Tiny 0.1s 8kHz tone fixtures encoded by ffmpeg in MP3/OGG/FLAC/M4A.
    // Every container the API accepts must decode to real samples instead of
    // being reinterpreted as raw PCM16 garbage.
    let fixtures: [(&str, &[u8]); 4] = [
        (
            "mp3",
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/ref_sample.mp3"
            )),
        ),
        (
            "ogg",
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/ref_sample.ogg"
            )),
        ),
        (
            "flac",
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/ref_sample.flac"
            )),
        ),
        (
            "m4a",
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/ref_sample.m4a"
            )),
        ),
    ];
    for (name, bytes) in fixtures {
        assert!(
            looks_like_compressed_audio(bytes),
            "{name} fixture must be detected as compressed"
        );
        let (samples, sr) = decode_reference_audio_bytes(bytes)
            .unwrap_or_else(|e| panic!("{name} fixture failed to decode: {e}"));
        assert!(!samples.is_empty(), "{name} decoded to zero samples");
        assert!(sr > 0, "{name} returned zero sample rate");
        assert!(samples.iter().any(|&s| s != 0), "{name} decoded to silence");

        // Compressed payloads already have a container; normalization must
        // leave them untouched rather than wrapping them as raw PCM16.
        let b64 = encode_base64_bytes(bytes);
        assert_eq!(normalize_reference_audio_for_sidecar(&b64), b64);
    }
}

#[test]
fn test_decode_audio_payload_handles_data_url() {
    let raw_bytes = b"RIFFfakeaudioWAVEfmt ";
    let b64 = format!(
        "data:audio/wav;base64,{}",
        std::str::from_utf8(&filtered_base64(raw_bytes)).unwrap()
    );
    let decoded = decode_audio_payload(&b64);
    assert_eq!(decoded, raw_bytes);
}
fn filtered_base64(input: &[u8]) -> Vec<u8> {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut bits = 0;
    for &b in input {
        buf = (buf << 8) | (b as u32);
        bits += 8;
        while bits >= 6 {
            bits -= 6;
            out.push(CHARS[((buf >> bits) & 0x3F) as usize]);
        }
    }
    if bits > 0 {
        out.push(CHARS[((buf << (6 - bits)) & 0x3F) as usize]);
        while out.len() % 4 != 0 {
            out.push(b'=');
        }
    }
    out
}

#[test]
fn test_compute_spectral_timbre_deltas() {
    let empty_deltas = compute_spectral_timbre_deltas(&[], &[]);
    assert_eq!(empty_deltas, (0.0, 0.0, 0.0));

    let ref_pcm: Vec<i16> = (0..2400).map(|i| (i % 50 * 200) as i16).collect();
    let syn_pcm: Vec<i16> = (0..2400).map(|i| (i % 20 * 400) as i16).collect();
    let (low, mid, high) = compute_spectral_timbre_deltas(&ref_pcm, &syn_pcm);
    assert!(low.is_finite());
    assert!(mid.is_finite());
    assert!(high.is_finite());
}

#[test]
fn test_speaker_embedding_cosine_similarity_consistency() {
    let sample_rate = 24000f32;
    // Speaker A: 130Hz male tone with formants at 500Hz and 1500Hz
    let pcm_a1: Vec<i16> = (0..9600)
        .map(|i| {
            let t = i as f32 / sample_rate;
            let s = (2.0 * std::f32::consts::PI * 130.0 * t).sin() * 12000.0
                + (2.0 * std::f32::consts::PI * 500.0 * t).sin() * 4000.0
                + (2.0 * std::f32::consts::PI * 1500.0 * t).sin() * 2000.0;
            s.round() as i16
        })
        .collect();

    // Speaker A variation: same speaker with slight amplitude change and 20ms offset
    let pcm_a2: Vec<i16> = (480..10080)
        .map(|i| {
            let t = i as f32 / sample_rate;
            let s = (2.0 * std::f32::consts::PI * 130.0 * t).sin() * 14000.0
                + (2.0 * std::f32::consts::PI * 500.0 * t).sin() * 4500.0
                + (2.0 * std::f32::consts::PI * 1500.0 * t).sin() * 2300.0;
            s.round() as i16
        })
        .collect();

    // Speaker B: 260Hz female tone with different formants
    let pcm_b: Vec<i16> = (0..9600)
        .map(|i| {
            let t = i as f32 / sample_rate;
            let s = (2.0 * std::f32::consts::PI * 260.0 * t).sin() * 12000.0
                + (2.0 * std::f32::consts::PI * 850.0 * t).sin() * 5000.0
                + (2.0 * std::f32::consts::PI * 2200.0 * t).sin() * 3000.0;
            s.round() as i16
        })
        .collect();

    let emb_a1 = Qwen3TtsEngine::extract_speaker_embedding(&pcm_a1);
    let emb_a2 = Qwen3TtsEngine::extract_speaker_embedding(&pcm_a2);
    let emb_b = Qwen3TtsEngine::extract_speaker_embedding(&pcm_b);

    // Identical audio must have similarity 1.0
    let sim_self = Qwen3TtsEngine::compute_cosine_similarity(&emb_a1, &emb_a1);
    assert!(
        (sim_self - 1.0).abs() < 1e-4,
        "Self similarity must equal 1.0"
    );

    // Same speaker across different recordings must exhibit high consistency (>0.85)
    let sim_same = Qwen3TtsEngine::compute_cosine_similarity(&emb_a1, &emb_a2);
    assert!(
        sim_same > 0.85,
        "Same speaker similarity should be >0.85, got {sim_same}"
    );

    // Different speaker must have lower similarity
    let sim_diff = Qwen3TtsEngine::compute_cosine_similarity(&emb_a1, &emb_b);
    assert!(
        sim_same > sim_diff,
        "Same speaker ({sim_same}) must be higher than different speaker ({sim_diff})"
    );
}

#[tokio::test]
async fn test_clone_voice_from_reference_path() {
    let engine = Qwen3TtsEngine::default();
    let temp_dir = std::env::temp_dir().join(format!("voxforge_test_{}", uuid::Uuid::new_v4()));
    let _ = std::fs::create_dir_all(&temp_dir);
    let wav_path = temp_dir.join("ref_sample.wav");

    let pcm: Vec<i16> = (0..4800).map(|i| ((i % 80) * 150) as i16).collect();
    let wav_bytes = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1)
        .expect("WAV encoding must succeed");
    std::fs::write(&wav_path, wav_bytes).expect("Write wav must succeed");

    let req = CloneVoiceRequest {
        name: "Path Cloned Speaker".to_string(),
        engine_id: "qwen3-tts".to_string(),
        reference_audio_base64: None,
        reference_audio_path: Some(wav_path.to_str().unwrap().to_string()),
        reference_audio_url: None,
        reference_transcript: Some("Testing path cloning.".to_string()),
        additional_reference_audio_base64: vec![],
        language: "en-US".to_string(),
        description: Some("Speaker cloned from local WAV path".to_string()),
        gender: Some(Gender::Male),
        metadata: HashMap::new(),
        allow_tone_match: true,
    };

    let profile = engine
        .clone_voice(&req)
        .await
        .expect("Path cloning must succeed");
    assert_eq!(profile.name, "Path Cloned Speaker");
    assert!(profile.embedding.is_some());
    assert_eq!(profile.embedding.as_ref().unwrap().len(), 512);
    assert!(profile.metadata.contains_key("f0_mean_hz"));

    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn test_clone_voice_multi_sample_aggregation() {
    let engine = Qwen3TtsEngine::default();

    // Build two distinct synthetic PCM blobs
    let make_pcm_b64 = |seed: i16| -> String {
        let pcm: Vec<i16> = (0..4800)
            .map(|i| ((i % 100 + seed as usize) * 100 % 32000) as i16)
            .collect();
        let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        hex::encode(bytes)
    };

    let primary = make_pcm_b64(1);
    let extra = make_pcm_b64(50);

    let req = CloneVoiceRequest {
        name: "Multi-Sample Speaker".to_string(),
        engine_id: "qwen3-tts".to_string(),
        reference_audio_base64: Some(primary),
        reference_audio_path: None,
        reference_audio_url: None,
        reference_transcript: None,
        additional_reference_audio_base64: vec![extra],
        language: "en-US".to_string(),
        description: None,
        gender: None,
        metadata: HashMap::new(),
        allow_tone_match: true,
    };

    let profile = engine
        .clone_voice(&req)
        .await
        .expect("Multi-sample clone must succeed");
    assert_eq!(profile.sample_count, 2);
    assert_eq!(profile.version, 1);
    assert!(profile
        .clone_capabilities
        .as_deref()
        .unwrap_or_default()
        .contains(&"multi-sample-aggregated".to_string()));
    // similarity_score is set when more than 1 sample is provided
    assert!(profile.similarity_score.is_some());
    let sim = profile.similarity_score.unwrap();
    assert!((0.0..=1.0).contains(&sim), "Similarity must be in [0,1]");

    let emb = profile.embedding.as_ref().unwrap();
    assert_eq!(emb.len(), 512);
    // Centroid must be unit-normalized
    let l2: f32 = emb.iter().map(|&x| x * x).sum::<f32>().sqrt();
    assert!(
        (l2 - 1.0).abs() < 1e-3,
        "Centroid embedding must be unit-normalized"
    );
}

#[tokio::test]
async fn test_refine_voice_embedding() {
    let engine = Qwen3TtsEngine::default();

    let make_pcm_b64 = |seed: i16| -> String {
        let pcm: Vec<i16> = (0..4800)
            .map(|i| ((i % 120 + seed as usize) * 90 % 32000) as i16)
            .collect();
        let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        hex::encode(bytes)
    };

    // Create initial profile
    let req = CloneVoiceRequest {
        name: "Refineable Speaker".to_string(),
        engine_id: "qwen3-tts".to_string(),
        reference_audio_base64: Some(make_pcm_b64(10)),
        reference_audio_path: None,
        reference_audio_url: None,
        reference_transcript: None,
        additional_reference_audio_base64: vec![],
        language: "en-US".to_string(),
        description: None,
        gender: None,
        metadata: HashMap::new(),
        allow_tone_match: true,
    };

    let profile_v1 = engine
        .clone_voice(&req)
        .await
        .expect("Initial clone must succeed");
    assert_eq!(profile_v1.version, 1);
    assert_eq!(profile_v1.sample_count, 1);
    assert!(profile_v1.refined_at.is_none());

    // Refine with a second sample
    let original_reference = profile_v1.reference_audio_base64.clone();
    let profile_v2 = engine
        .refine_voice_embedding(
            &voxforge_core::models::VoiceProfile {
                reference_transcript: Some("Old clip transcript".to_string()),
                ..profile_v1.clone()
            },
            &make_pcm_b64(75),
            None,
        )
        .await
        .expect("Refinement must succeed");

    assert_eq!(profile_v2.version, 2);
    assert_eq!(profile_v2.sample_count, 2);
    assert!(profile_v2.refined_at.is_some());
    assert!(profile_v2.similarity_score.is_some());
    let sim = profile_v2.similarity_score.unwrap();
    assert!((0.0..=1.0).contains(&sim));

    // Neural synthesis conditions on the stored reference audio, so refinement
    // must fold the new sample into that reference and drop the stale
    // transcript rather than only updating the Rust embedding metadata.
    let refined_reference = profile_v2
        .reference_audio_base64
        .as_ref()
        .expect("Refinement must keep merged reference audio");
    assert_ne!(Some(refined_reference), original_reference.as_ref());
    assert!(profile_v2.reference_transcript.is_none());
    assert_eq!(
        profile_v2
            .metadata
            .get("reference_refined")
            .map(String::as_str),
        Some("true")
    );
    let refined_bytes = decode_audio_payload(refined_reference);
    assert!(refined_bytes.starts_with(b"RIFF"));
    let (merged_pcm, merged_sr) =
        voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(&refined_bytes)
            .expect("Merged reference must be a valid WAV");
    assert_eq!(merged_sr, 24_000);
    // 4800 samples old + 6000 samples gap + 4800 samples new = 15600
    assert_eq!(merged_pcm.len(), 15_600);

    // Embedding must still be unit-normalized
    let emb = profile_v2.embedding.as_ref().unwrap();
    let l2: f32 = emb.iter().map(|&x| x * x).sum::<f32>().sqrt();
    assert!(
        (l2 - 1.0).abs() < 1e-3,
        "Refined embedding must be unit-normalized"
    );

    // When both the old and new transcripts are known, refinement keeps
    // the merged reference aligned by concatenating them.
    let profile_v3 = engine
        .refine_voice_embedding(
            &voxforge_core::models::VoiceProfile {
                reference_transcript: Some(
                    " The quick brown fox jumps over the lazy dog. ".to_string(),
                ),
                ..profile_v2.clone()
            },
            &make_pcm_b64(75),
            Some(" A second distinct studio sentence. "),
        )
        .await
        .expect("Refinement with transcripts must succeed");
    assert_eq!(
        profile_v3.reference_transcript.as_deref(),
        Some("The quick brown fox jumps over the lazy dog. A second distinct studio sentence.")
    );
    // Old transcript without a new transcript cannot describe the merged
    // clip, so it must be cleared rather than left stale.
    assert!(profile_v2.reference_transcript.is_none());

    // Verify refinement rejects empty audio
    let err = engine.refine_voice_embedding(&profile_v3, "", None).await;
    assert!(err.is_err());
}

fn metadata_test_profile(metadata: &[(&str, &str)]) -> VoiceProfile {
    VoiceProfile {
        id: "test-profile".to_string(),
        name: "Test Profile".to_string(),
        engine_id: "qwen3-tts".to_string(),
        description: None,
        language: "en-US".to_string(),
        gender: Some(Gender::Female),
        reference_audio_path: None,
        reference_audio_base64: None,
        reference_transcript: None,
        embedding: None,
        clone_capabilities: None,
        similarity_score: None,
        sample_count: 0,
        version: 0,
        metadata: metadata
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        created_at: chrono::Utc::now(),
        refined_at: None,
    }
}

#[test]
fn test_effective_cloned_instruct_precedence_and_director_derivation() {
    // Explicit request directive wins over stored profile metadata.
    let profile = metadata_test_profile(&[
        ("instruct", "stored instruction"),
        ("director_energy", "0.9"),
    ]);
    assert_eq!(
        effective_cloned_instruct(&profile, Some("  explicit  ")).as_deref(),
        Some("explicit")
    );
    // Profile-stored instruct wins over derived director axes.
    assert_eq!(
        effective_cloned_instruct(&profile, None).as_deref(),
        Some("stored instruction")
    );
    // Director axes derive a deterministic directive when no instruct exists.
    let director = metadata_test_profile(&[
        ("director_energy", "0.8"),
        ("director_pace", "-0.7"),
        ("director_intimacy", "0.6"),
        ("director_formality", "0.9"),
        ("director_emotion", "0.5"),
    ]);
    let derived = effective_cloned_instruct(&director, None).expect("director axes derive");
    for token in ["energetic", "slow pace", "intimate", "formal", "expressive"] {
        assert!(derived.contains(token), "missing {token} in {derived}");
    }
    // Non-finite / below-threshold axes are ignored rather than emitted.
    let ignored = metadata_test_profile(&[
        ("director_energy", "NaN"),
        ("director_pace", "0.1"),
        ("director_emotion", "inf"),
    ]);
    assert_eq!(effective_cloned_instruct(&ignored, None), None);
    // Explicit blank directive falls through to profile/director values.
    assert_eq!(
        effective_cloned_instruct(&director, Some("   ")),
        Some(derived)
    );
}

#[tokio::test]
async fn test_non_omnivoice_sidecar_gets_clean_text_and_local_emotion_effects() {
    let pcm: Vec<i16> = (0..2400).map(|i| ((i % 200) - 100) as i16 * 80).collect();
    let wav = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1).unwrap();
    let mock = spawn_mock_sidecar(
            200,
            r#"{"status":"ready","ready":true,"backend":"f5tts","cloning_capable":true,"device":"cpu"}"#,
            Some(wav),
        )
        .await;
    let engine = Qwen3TtsEngine::default().with_endpoint(mock.endpoint());
    let profile = engine
        .clone_voice(&clone_request_for_tests(&valid_clone_pcm(), false))
        .await
        .expect("f5tts sidecar clone must succeed");

    let mut req = synth_request_for_profile(profile, false);
    req.text = "Hello [laugh] there".to_string();
    let (chunk, _, meta) = engine
        .synthesize_cloned_hq_with_meta(&req)
        .await
        .expect("non-omni sidecar synthesis must succeed");
    assert_eq!(meta.backend.as_deref(), Some("f5tts"));
    assert!(
        chunk.pcm_data.len() > pcm.len(),
        "procedural laugh event must be spliced into sidecar output"
    );
    let bodies = mock.post_bodies();
    assert_eq!(bodies.len(), 1);
    let sent: serde_json::Value = serde_json::from_str(&bodies[0]).unwrap();
    assert_eq!(sent["text"], "Hello there");
    assert!(sent.get("instruct").is_some());

    // Tag-only input must not call the sidecar at all; events render locally.
    let mut tag_only = synth_request_for_profile(profile_from_meta(&meta), false);
    tag_only.text = "[laugh]".to_string();
    let (tag_chunk, _, _) = engine
        .synthesize_cloned_hq_with_meta(&tag_only)
        .await
        .expect("tag-only non-omni input must render locally");
    assert!(!tag_chunk.pcm_data.is_empty());
    assert_eq!(
        mock.post_bodies().len(),
        1,
        "tag-only input must not POST to the sidecar"
    );
}

fn profile_from_meta(_meta: &ClonedSynthesisMeta) -> VoiceProfile {
    metadata_test_profile(&[("cloning_mode", "neural-sidecar")])
}
