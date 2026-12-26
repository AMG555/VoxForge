pub mod client;

use async_trait::async_trait;
use tokio::sync::mpsc;
use tracing::warn;
use voxforge_audio::AudioMerger;
use voxforge_core::error::{Result, VoxForgeError};
use voxforge_core::models::{AudioChunk, Gender, Voice};

use crate::traits::{EngineCapabilities, SynthesisRequest, TtsEngine};
pub use client::{
    decode_mp3_to_pcm, generate_sec_ms_gec, parse_binary_audio_payload, EdgeTtsClient,
};

pub struct EdgeTtsEngine {
    _client: reqwest::Client,
}

impl EdgeTtsEngine {
    pub fn new() -> Self {
        Self {
            _client: reqwest::Client::builder()
                .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0")
                .build()
                .unwrap_or_else(|e| {
                    tracing::warn!(error = %e, "Failed building Edge-TTS HTTP client; using default");
                    reqwest::Client::default()
                }),
        }
    }

    pub fn build_ssml(request: &SynthesisRequest) -> String {
        let speed = if request.speed.is_finite() {
            request.speed.clamp(0.25, 4.0)
        } else {
            1.0
        };
        let rate_pct = ((speed - 1.0) * 100.0).round() as i32;
        let rate_str = if rate_pct >= 0 {
            format!("+{}%", rate_pct)
        } else {
            format!("{}%", rate_pct)
        };

        let pitch = if request.pitch.is_finite() {
            request.pitch.clamp(-50.0, 50.0)
        } else {
            0.0
        };
        let pitch_hz = (pitch * 5.0).round() as i32;
        let pitch_str = if pitch_hz >= 0 {
            format!("+{}Hz", pitch_hz)
        } else {
            format!("{}Hz", pitch_hz)
        };

        let norm_voice = normalize_edge_voice_id(&request.voice_id);
        let formatted_voice = format_edge_voice_name(&norm_voice);
        let xml_lang = extract_locale_from_voice_id(&norm_voice);

        format!(
            r#"<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='{}'><voice name='{}'><prosody pitch='{}' rate='{}' volume='+0%'>{}</prosody></voice></speak>"#,
            quick_xml_escape(&xml_lang),
            quick_xml_escape(&formatted_voice),
            pitch_str,
            rate_str,
            quick_xml_escape(&request.text)
        )
    }

    /// Synthesize one script run, falling back to verified multilingual voices
    /// when the primary voice fails or returns silence for a supported script.
    async fn synthesize_segment_with_fallback(
        request: &SynthesisRequest,
        voice: &str,
        text: &str,
    ) -> Result<AudioChunk> {
        let candidates = edge_voice_fallback_candidates(voice, text);
        let mut last_err: Option<String> = None;
        for candidate in &candidates {
            let mut seg_req = request.clone();
            seg_req.voice_id = candidate.clone();
            seg_req.text = text.to_string();
            let ssml = Self::build_ssml(&seg_req);
            match EdgeTtsClient::synthesize(&seg_req, &ssml).await {
                Ok(chunk) if !pcm_is_effectively_silent(&chunk.pcm_data) => return Ok(chunk),
                Ok(_) => {
                    let message = format!("voice '{candidate}' returned silent audio");
                    warn!(
                        voice = %candidate,
                        script = %crate::qwen3::detect_script_lang(text),
                        "Edge-TTS synthesis produced silence; trying next voice"
                    );
                    last_err = Some(message);
                }
                Err(err) => {
                    warn!(
                        voice = %candidate,
                        error = %err,
                        "Edge-TTS synthesis failed; trying next voice"
                    );
                    last_err = Some(err.to_string());
                }
            }
        }
        let script = crate::qwen3::detect_script_lang(text);
        let detail = last_err.unwrap_or_else(|| "no voice candidates available".to_string());
        if edge_script_needs_sidecar(script) {
            return Err(VoxForgeError::Engine(format!(
                "Edge-TTS has no working voice for script '{script}'. Use the VoxForge Studio Engine (legacy ID qwen3-tts) with a cloning-capable neural sidecar (e.g. OmniVoice) installed, or choose a supported language. Last Edge error: {detail}"
            )));
        }
        Err(VoxForgeError::Engine(format!(
            "Edge-TTS neural synthesis failed: {detail}"
        )))
    }
}

/// Map retired or renamed Microsoft Edge-TTS voice identifiers to verified live equivalents.
pub fn normalize_edge_voice_id(voice_id: &str) -> String {
    match voice_id {
        "de-DE-KatjaNeural" => "de-DE-TanjaNeural".to_string(),
        "de-DE-ConradNeural" => "de-DE-ChristophNeural".to_string(),
        "en-AU-WilliamNeural" => "en-AU-WilliamMultilingualNeural".to_string(),
        "en-KE-AsilNeural" => "en-KE-ChilembaNeural".to_string(),
        "en-KE-ChiamaNeural" => "en-KE-AsiliaNeural".to_string(),
        "es-EC-AndresNeural" => "es-EC-LuisNeural".to_string(),
        "ca-ES-AlbaNeural" => "ca-ES-JoanaNeural".to_string(),
        "zu-ZA-ThandekileNeural" => "zu-ZA-ThembaNeural".to_string(),
        // Edge-TTS does not publish live voices for these locales; map every
        // retired voice ID to a verified live neural fallback instead of
        // letting Edge-TTS return an empty audio stream.
        "pa-IN-VaaniNeural" => "hi-IN-SwaraNeural".to_string(),
        "pa-IN-OjasNeural" => "hi-IN-MadhurNeural".to_string(),
        "or-IN-SukantNeural" => "bn-IN-BashkarNeural".to_string(),
        "or-IN-SubhasiniNeural" => "bn-IN-TanishaaNeural".to_string(),
        "mn-CN-NaranbaatarNeural" => "mn-MN-BataaNeural".to_string(),
        "mn-CN-YesuiNeural" => "mn-MN-YesuiNeural".to_string(),
        "be-BY-NikolayNeural" => "ru-RU-DmitryNeural".to_string(),
        "be-BY-YanaNeural" => "ru-RU-SvetlanaNeural".to_string(),
        "ky-KG-IshenbekNeural" => "kk-KZ-DauletNeural".to_string(),
        "ky-KG-AizatNeural" => "kk-KZ-AigulNeural".to_string(),
        "tk-TM-AgabekNeural" => "tr-TR-AhmetNeural".to_string(),
        "tk-TM-EzzatNeural" => "tr-TR-EmelNeural".to_string(),
        "hy-AM-HaykNeural" => "ka-GE-GiorgiNeural".to_string(),
        "hy-AM-AnahitNeural" => "ka-GE-EkaNeural".to_string(),
        "yo-NG-IsiolaNeural" => "en-NG-AbeoNeural".to_string(),
        "yo-NG-EzinneNeural" => "en-NG-EzinneNeural".to_string(),
        "ig-NG-EchewuNeural" => "en-NG-AbeoNeural".to_string(),
        "ig-NG-EzinneNeural" => "en-NG-EzinneNeural".to_string(),
        "ha-NG-OmaruNeural" => "en-NG-AbeoNeural".to_string(),
        "ha-NG-HalimaNeural" => "en-NG-EzinneNeural".to_string(),
        "eu-ES-AitorNeural" => "es-ES-AlvaroNeural".to_string(),
        "eu-ES-AinhoaNeural" => "es-ES-ElviraNeural".to_string(),
        "ht-HT-RamaNeural" => "fr-FR-YvesNeural".to_string(),
        "ht-HT-KellyNeural" => "fr-FR-YvetteNeural".to_string(),
        "qu-PE-NinanNeural" => "es-PE-AlexNeural".to_string(),
        "qu-PE-ChuraNeural" => "es-PE-CamilaNeural".to_string(),
        "wuu-CN-YunzheNeural" => "zh-CN-YunxiNeural".to_string(),
        "wuu-CN-XiaotongNeural" => "zh-CN-XiaoxiaoNeural".to_string(),
        "yue-CN-YunSongNeural" => "zh-HK-WanLungNeural".to_string(),
        "yue-CN-XiaoMinNeural" => "zh-HK-HiuGaaiNeural".to_string(),
        other => other.to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScriptRunKind {
    Malayalam,
    Latin,
}

/// Verified multilingual Edge-TTS voices that can pronounce scripts whose
/// locale-specific neural voice rejects the input (Russian/Greek/Thai/Armenian).
const EDGE_FEMALE_MULTILINGUAL_FALLBACKS: &[&str] = &[
    "en-US-EmmaMultilingualNeural",
    "en-US-AvaMultilingualNeural",
];
const EDGE_MALE_MULTILINGUAL_FALLBACKS: &[&str] = &[
    "en-US-BrianMultilingualNeural",
    "en-US-AndrewMultilingualNeural",
    "en-AU-WilliamMultilingualNeural",
];

/// Scripts that have no working Microsoft Edge voice at all. Punjabi (Gurmukhi)
/// and Odia must be synthesized by the local neural sidecar (OmniVoice).
pub fn edge_script_needs_sidecar(script: &str) -> bool {
    matches!(script, "pa" | "or")
}

fn edge_script_has_multilingual_fallback(script: &str) -> bool {
    matches!(script, "ru" | "el" | "th" | "hy")
}

/// Ordered candidate voices for one script run: the resolved primary voice
/// first, followed by verified same-gender multilingual voices when the primary
/// locale is known to reject that script. Odia/Punjabi have no working Edge
/// fallback and are handled by the neural sidecar in `Qwen3TtsEngine`.
pub fn edge_voice_fallback_candidates(primary_voice: &str, text: &str) -> Vec<String> {
    let primary = normalize_edge_voice_id(primary_voice);
    let mut out = vec![primary.clone()];
    let script = crate::qwen3::detect_script_lang(text);
    if !edge_script_has_multilingual_fallback(script) {
        return out;
    }
    let fallbacks = match infer_edge_voice_gender(&primary) {
        Gender::Male => EDGE_MALE_MULTILINGUAL_FALLBACKS,
        _ => EDGE_FEMALE_MULTILINGUAL_FALLBACKS,
    };
    for &voice in fallbacks {
        if !out.iter().any(|v| v.eq_ignore_ascii_case(voice)) {
            out.push(voice.to_string());
        }
    }
    out
}

/// Edge-TTS responds with a short silent MP3 (~0.26 s) instead of an error for
/// some unsupported script/voice pairs (e.g. Gurmukhi on a multilingual voice).
/// Treat near-silent decoded PCM as failure so fallback voices are attempted.
fn pcm_is_effectively_silent(pcm: &[i16]) -> bool {
    if pcm.is_empty() {
        return true;
    }
    let peak = pcm.iter().map(|&s| (s as i32).abs()).max().unwrap_or(0);
    peak < 64
}

fn is_malayalam_char(c: char) -> bool {
    ('\u{0D00}'..='\u{0D7F}').contains(&c)
}

/// Segment text sent to a Malayalam Edge-TTS voice so Latin/English spans route to matching
/// Indian-English voices (`en-IN-PrabhatNeural` / `en-IN-NeerjaExpressiveNeural`) instead of
/// triggering Edge-TTS's Malayalam voice gibberish bug on Latin characters.
pub fn segment_malayalam_latin_runs(voice_id: &str, text: &str) -> Vec<(String, String)> {
    let norm_voice = normalize_edge_voice_id(voice_id);
    let en_in_voice = match norm_voice.as_str() {
        "ml-IN-MidhunNeural" => "en-IN-PrabhatNeural",
        "ml-IN-SobhanaNeural" => "en-IN-NeerjaExpressiveNeural",
        _ => return vec![(norm_voice, text.to_string())],
    };

    let has_ml = text.chars().any(is_malayalam_char);
    let has_latin = text.chars().any(|c| c.is_ascii_alphabetic());

    if !has_ml && has_latin {
        return vec![(en_in_voice.to_string(), text.to_string())];
    }
    if !has_latin {
        return vec![(norm_voice, text.to_string())];
    }

    // Mixed Malayalam + Latin text: group whitespace-delimited tokens into contiguous script runs.
    let mut runs: Vec<(ScriptRunKind, String)> = Vec::new();
    for token in text.split_whitespace() {
        let token_kind = if token.chars().any(is_malayalam_char) {
            Some(ScriptRunKind::Malayalam)
        } else if token.chars().any(|c| c.is_ascii_alphabetic()) {
            Some(ScriptRunKind::Latin)
        } else {
            None
        };

        let effective_kind = token_kind.unwrap_or_else(|| {
            runs.last()
                .map(|(k, _)| *k)
                .unwrap_or(ScriptRunKind::Malayalam)
        });

        if let Some((last_kind, last_buf)) = runs.last_mut() {
            if *last_kind == effective_kind {
                if !last_buf.is_empty() {
                    last_buf.push(' ');
                }
                last_buf.push_str(token);
                continue;
            }
        }
        runs.push((effective_kind, token.to_string()));
    }

    if runs.is_empty() {
        return vec![(norm_voice, text.to_string())];
    }

    runs.into_iter()
        .map(|(kind, chunk)| {
            let v = match kind {
                ScriptRunKind::Malayalam => norm_voice.clone(),
                ScriptRunKind::Latin => en_in_voice.to_string(),
            };
            (v, chunk)
        })
        .collect()
}

fn infer_edge_voice_gender(norm_voice: &str) -> Gender {
    let lower = norm_voice.to_ascii_lowercase();
    if [
        "guy",
        "christopher",
        "andrew",
        "brian",
        "ryan",
        "prabhat",
        "william",
        "midhun",
        "madhur",
        "valluvar",
        "mohan",
        "gagan",
        "bashkar",
        "dhwani_male",
        "niranjan",
        "henri",
        "christoph",
        "alvaro",
        "diego",
        "yunxi",
        "keita",
        "injoon",
        "antonio",
        "hamed",
        "wanlung",
        "giorgi",
        "dmitry",
        "nestoras",
        "niwat",
    ]
    .iter()
    .any(|tok| lower.contains(tok))
    {
        Gender::Male
    } else {
        Gender::Female
    }
}

/// Segment text across incompatible Unicode scripts for any Edge-TTS voice so selecting e.g.
/// `en-US-AriaNeural` with Malayalam text routes non-Latin tokens cleanly to a matching neural
/// voice of the same gender instead of returning an empty audio stream from Edge-TTS.
pub fn segment_edge_tts_script_runs(voice_id: &str, text: &str) -> Vec<(String, String)> {
    let norm_voice = normalize_edge_voice_id(voice_id);
    if matches!(
        norm_voice.as_str(),
        "ml-IN-MidhunNeural" | "ml-IN-SobhanaNeural"
    ) {
        return segment_malayalam_latin_runs(&norm_voice, text);
    }

    let voice_locale = extract_locale_from_voice_id(&norm_voice);
    let voice_prefix = voice_locale
        .split('-')
        .next()
        .unwrap_or("en")
        .to_ascii_lowercase();
    let gender = infer_edge_voice_gender(&norm_voice);
    let has_kana = text
        .chars()
        .any(|c| matches!(c as u32, 0x3040..=0x30FF | 0x31F0..=0x31FF));

    let mut runs: Vec<(String, String)> = Vec::new();
    for token in text.split_whitespace() {
        let tok_script = crate::qwen3::detect_script_lang(token);
        let has_latin = token.chars().any(|c| c.is_ascii_alphabetic());

        let target_voice: Option<String> = if !tok_script.is_empty() {
            if tok_script == voice_prefix
                || (tok_script == "zh" && (voice_prefix == "ja" || has_kana))
            {
                Some(norm_voice.clone())
            } else {
                Some(
                    crate::qwen3::resolve_cross_lingual_base_voice(
                        Some(&gender),
                        token,
                        tok_script,
                    )
                    .to_string(),
                )
            }
        } else if has_latin {
            Some(norm_voice.clone())
        } else {
            None
        };

        let resolved = target_voice.unwrap_or_else(|| {
            runs.last()
                .map(|(v, _)| v.clone())
                .unwrap_or_else(|| norm_voice.clone())
        });

        if let Some((last_voice, last_buf)) = runs.last_mut() {
            if *last_voice == resolved {
                if !last_buf.is_empty() {
                    last_buf.push(' ');
                }
                last_buf.push_str(token);
                continue;
            }
        }
        runs.push((resolved, token.to_string()));
    }

    if runs.is_empty() {
        return vec![(norm_voice, text.to_string())];
    }
    runs
}

pub fn format_edge_voice_name(voice_id: &str) -> String {
    if voice_id.starts_with("Microsoft Server Speech") {
        return voice_id.to_string();
    }
    let norm_voice = normalize_edge_voice_id(voice_id);
    let parts: Vec<&str> = norm_voice.split('-').collect();
    if parts.len() >= 3 {
        let lang = parts[0];
        let region = parts[1];
        let name = parts[2..].join("-");
        format!(
            "Microsoft Server Speech Text to Speech Voice ({}-{}, {})",
            lang, region, name
        )
    } else {
        norm_voice
    }
}

pub fn extract_locale_from_voice_id(voice_id: &str) -> String {
    if voice_id.contains('(') && voice_id.contains(',') {
        if let Some(start) = voice_id.find('(') {
            if let Some(comma) = voice_id.find(',') {
                if comma > start {
                    return voice_id[start + 1..comma].trim().to_string();
                }
            }
        }
    }
    let norm_voice = normalize_edge_voice_id(voice_id);
    let parts: Vec<&str> = norm_voice.split('-').collect();
    if parts.len() >= 2 && parts[0].len() >= 2 && parts[1].len() >= 2 {
        format!("{}-{}", parts[0], parts[1])
    } else {
        "en-US".to_string()
    }
}

fn quick_xml_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

impl Default for EdgeTtsEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl TtsEngine for EdgeTtsEngine {
    fn id(&self) -> &'static str {
        "edge-tts"
    }

    fn name(&self) -> &'static str {
        "Microsoft Edge TTS Cloud Relay"
    }

    fn is_local(&self) -> bool {
        false
    }

    fn capabilities(&self) -> EngineCapabilities {
        EngineCapabilities {
            cost_per_1k_chars: 0.0, // free tier via browser relay
            avg_latency_ms: 300,
            quality_score: 0.85,
            languages: vec![
                "en-US".to_string(),
                "en-GB".to_string(),
                "en-IN".to_string(),
                "ml-IN".to_string(),
                "hi-IN".to_string(),
                "ta-IN".to_string(),
                "te-IN".to_string(),
                "kn-IN".to_string(),
                "bn-IN".to_string(),
                "mr-IN".to_string(),
                "gu-IN".to_string(),
                "ur-IN".to_string(),
                "de-DE".to_string(),
                "fr-FR".to_string(),
                "es-ES".to_string(),
                "zh-CN".to_string(),
                "ja-JP".to_string(),
            ],
            is_local: false,
            supports_cloning: false,
            supports_streaming: true,
        }
    }

    async fn voices(&self) -> Result<Vec<Voice>> {
        Ok(vec![
            Voice {
                id: "en-US-AriaNeural".to_string(),
                name: "Aria (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-US".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["conversational".to_string(), "news".to_string()],
                description: Some("Clear, natural American female voice".to_string()),
            },
            Voice {
                id: "en-US-GuyNeural".to_string(),
                name: "Guy (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-US".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["conversational".to_string(), "friendly".to_string()],
                description: Some("Warm, friendly American male voice".to_string()),
            },
            Voice {
                id: "en-US-JennyNeural".to_string(),
                name: "Jenny (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-US".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["conversational".to_string(), "expressive".to_string()],
                description: Some("Natural, conversational American female voice".to_string()),
            },
            Voice {
                id: "en-GB-SoniaNeural".to_string(),
                name: "Sonia (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-GB".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["british".to_string(), "narration".to_string()],
                description: Some("Crisp British English female voice".to_string()),
            },
            Voice {
                id: "en-GB-RyanNeural".to_string(),
                name: "Ryan (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-GB".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["british".to_string(), "storytelling".to_string()],
                description: Some("Polished British English male voice".to_string()),
            },
            Voice {
                id: "en-IN-NeerjaExpressiveNeural".to_string(),
                name: "Neerja (Indian English Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec![
                    "english".to_string(),
                    "indian-english".to_string(),
                    "expressive".to_string(),
                ],
                description: Some("Natural Indian-English expressive female voice".to_string()),
            },
            Voice {
                id: "en-IN-PrabhatNeural".to_string(),
                name: "Prabhat (Indian English Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "en-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec![
                    "english".to_string(),
                    "indian-english".to_string(),
                    "narration".to_string(),
                ],
                description: Some(
                    "Clear Indian-English male voice for narration and tech".to_string(),
                ),
            },
            // --- Indian Languages Neural Voices ---
            Voice {
                id: "ml-IN-SobhanaNeural".to_string(),
                name: "Sobhana (Neural - മലയാളം)".to_string(),
                engine_id: self.id().to_string(),
                language: "ml-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec![
                    "malayalam".to_string(),
                    "kerala".to_string(),
                    "expressive".to_string(),
                ],
                description: Some(
                    "Warm, expressive Malayalam female voice with natural native cadence"
                        .to_string(),
                ),
            },
            Voice {
                id: "ml-IN-MidhunNeural".to_string(),
                name: "Midhun (Neural - മലയാളം)".to_string(),
                engine_id: self.id().to_string(),
                language: "ml-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec![
                    "malayalam".to_string(),
                    "kerala".to_string(),
                    "broadcast".to_string(),
                ],
                description: Some(
                    "Crisp, authoritative Malayalam male voice for news and narration".to_string(),
                ),
            },
            Voice {
                id: "hi-IN-SwaraNeural".to_string(),
                name: "Swara (Neural - हिन्दी)".to_string(),
                engine_id: self.id().to_string(),
                language: "hi-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["hindi".to_string(), "conversational".to_string()],
                description: Some(
                    "Natural Hindi female voice with authentic conversational rhythm".to_string(),
                ),
            },
            Voice {
                id: "hi-IN-MadhurNeural".to_string(),
                name: "Madhur (Neural - हिन्दी)".to_string(),
                engine_id: self.id().to_string(),
                language: "hi-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["hindi".to_string(), "storytelling".to_string()],
                description: Some("Deep, engaging Hindi male voice".to_string()),
            },
            Voice {
                id: "ta-IN-PallaviNeural".to_string(),
                name: "Pallavi (Neural - தமிழ்)".to_string(),
                engine_id: self.id().to_string(),
                language: "ta-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["tamil".to_string(), "expressive".to_string()],
                description: Some("Fluent Tamil female voice with crisp articulation".to_string()),
            },
            Voice {
                id: "ta-IN-ValluvarNeural".to_string(),
                name: "Valluvar (Neural - தமிழ்)".to_string(),
                engine_id: self.id().to_string(),
                language: "ta-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["tamil".to_string(), "narration".to_string()],
                description: Some(
                    "Resonant Tamil male voice for stories and broadcast".to_string(),
                ),
            },
            Voice {
                id: "te-IN-ShrutiNeural".to_string(),
                name: "Shruti (Neural - తెలుగు)".to_string(),
                engine_id: self.id().to_string(),
                language: "te-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["telugu".to_string(), "melodic".to_string()],
                description: Some("Melodic Telugu female voice with natural cadence".to_string()),
            },
            Voice {
                id: "te-IN-MohanNeural".to_string(),
                name: "Mohan (Neural - తెలుగు)".to_string(),
                engine_id: self.id().to_string(),
                language: "te-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["telugu".to_string(), "professional".to_string()],
                description: Some("Clear, articulate Telugu male voice".to_string()),
            },
            Voice {
                id: "kn-IN-SapnaNeural".to_string(),
                name: "Sapna (Neural - ಕನ್ನಡ)".to_string(),
                engine_id: self.id().to_string(),
                language: "kn-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["kannada".to_string(), "conversational".to_string()],
                description: Some("Engaging Kannada female voice with smooth flow".to_string()),
            },
            Voice {
                id: "kn-IN-GaganNeural".to_string(),
                name: "Gagan (Neural - ಕನ್ನಡ)".to_string(),
                engine_id: self.id().to_string(),
                language: "kn-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["kannada".to_string(), "broadcast".to_string()],
                description: Some("Warm Kannada male voice".to_string()),
            },
            Voice {
                id: "bn-IN-TanishaaNeural".to_string(),
                name: "Tanishaa (Neural - বাংলা)".to_string(),
                engine_id: self.id().to_string(),
                language: "bn-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["bengali".to_string(), "expressive".to_string()],
                description: Some("Sweet, expressive Bengali female voice".to_string()),
            },
            Voice {
                id: "bn-IN-BashkarNeural".to_string(),
                name: "Bashkar (Neural - বাংলা)".to_string(),
                engine_id: self.id().to_string(),
                language: "bn-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["bengali".to_string(), "narration".to_string()],
                description: Some("Articulate Bengali male voice".to_string()),
            },
            Voice {
                id: "mr-IN-AarohiNeural".to_string(),
                name: "Aarohi (Neural - मराठी)".to_string(),
                engine_id: self.id().to_string(),
                language: "mr-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["marathi".to_string(), "conversational".to_string()],
                description: Some("Polished Marathi female voice".to_string()),
            },
            Voice {
                id: "mr-IN-ManoharNeural".to_string(),
                name: "Manohar (Neural - मराठी)".to_string(),
                engine_id: self.id().to_string(),
                language: "mr-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["marathi".to_string(), "storytelling".to_string()],
                description: Some("Deep Marathi male voice".to_string()),
            },
            Voice {
                id: "gu-IN-DhwaniNeural".to_string(),
                name: "Dhwani (Neural - ગુજરાતી)".to_string(),
                engine_id: self.id().to_string(),
                language: "gu-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["gujarati".to_string(), "expressive".to_string()],
                description: Some("Clear Gujarati female voice".to_string()),
            },
            Voice {
                id: "gu-IN-NiranjanNeural".to_string(),
                name: "Niranjan (Neural - ગુજરાતી)".to_string(),
                engine_id: self.id().to_string(),
                language: "gu-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["gujarati".to_string(), "friendly".to_string()],
                description: Some("Warm Gujarati male voice".to_string()),
            },
            Voice {
                id: "ur-IN-GulNeural".to_string(),
                name: "Gul (Neural - اردو)".to_string(),
                engine_id: self.id().to_string(),
                language: "ur-IN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["urdu".to_string(), "poetic".to_string()],
                description: Some("Eloquent Urdu female voice".to_string()),
            },
            Voice {
                id: "ur-IN-SalmanNeural".to_string(),
                name: "Salman (Neural - اردو)".to_string(),
                engine_id: self.id().to_string(),
                language: "ur-IN".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["urdu".to_string(), "narration".to_string()],
                description: Some("Poetic and resonant Urdu male voice".to_string()),
            },
            // --- Global Languages ---
            Voice {
                id: "de-DE-TanjaNeural".to_string(),
                name: "Tanja (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "de-DE".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["german".to_string(), "broadcast".to_string()],
                description: Some("Standard German female voice".to_string()),
            },
            Voice {
                id: "fr-FR-DeniseNeural".to_string(),
                name: "Denise (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "fr-FR".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["french".to_string(), "expressive".to_string()],
                description: Some("Articulate French female voice".to_string()),
            },
            Voice {
                id: "es-ES-AlvaroNeural".to_string(),
                name: "Alvaro (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "es-ES".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec!["spanish".to_string(), "clear".to_string()],
                description: Some("Standard Castilian Spanish male voice".to_string()),
            },
            Voice {
                id: "ja-JP-NanamiNeural".to_string(),
                name: "Nanami (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "ja-JP".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["japanese".to_string(), "anime".to_string()],
                description: Some("Pleasant, fluent Japanese female voice".to_string()),
            },
            Voice {
                id: "zh-CN-XiaoxiaoNeural".to_string(),
                name: "Xiaoxiao (Neural)".to_string(),
                engine_id: self.id().to_string(),
                language: "zh-CN".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["chinese".to_string(), "audiobook".to_string()],
                description: Some("Warm, natural Mandarin Chinese female voice".to_string()),
            },
            Voice {
                id: "zh-HK-HiuGaaiNeural".to_string(),
                name: "HiuGaai (Cantonese HK - 粵語)".to_string(),
                engine_id: self.id().to_string(),
                language: "zh-HK".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec![
                    "cantonese".to_string(),
                    "hong-kong".to_string(),
                    "conversational".to_string(),
                ],
                description: Some("Native Hong Kong Cantonese female neural voice".to_string()),
            },
            Voice {
                id: "zh-HK-WanLungNeural".to_string(),
                name: "WanLung (Cantonese HK - 粵語)".to_string(),
                engine_id: self.id().to_string(),
                language: "zh-HK".to_string(),
                gender: Gender::Male,
                sample_rate_hz: 24000,
                tags: vec![
                    "cantonese".to_string(),
                    "hong-kong".to_string(),
                    "narration".to_string(),
                ],
                description: Some("Native Hong Kong Cantonese male neural voice".to_string()),
            },
            Voice {
                id: "ko-KR-SunHiNeural".to_string(),
                name: "SunHi (Korean - 한국어)".to_string(),
                engine_id: self.id().to_string(),
                language: "ko-KR".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["korean".to_string(), "expressive".to_string()],
                description: Some("Natural Seoul Korean female neural voice".to_string()),
            },
            Voice {
                id: "pt-BR-FranciscaNeural".to_string(),
                name: "Francisca (Brazilian Portuguese)".to_string(),
                engine_id: self.id().to_string(),
                language: "pt-BR".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["portuguese".to_string(), "brazil".to_string()],
                description: Some("Warm Brazilian Portuguese female neural voice".to_string()),
            },
            Voice {
                id: "ar-EG-SalmaNeural".to_string(),
                name: "Salma (Arabic - العربية)".to_string(),
                engine_id: self.id().to_string(),
                language: "ar-EG".to_string(),
                gender: Gender::Female,
                sample_rate_hz: 24000,
                tags: vec!["arabic".to_string(), "narration".to_string()],
                description: Some("Clear Arabic female neural voice".to_string()),
            },
        ])
    }

    async fn synthesize(&self, request: &SynthesisRequest) -> Result<AudioChunk> {
        let runs = segment_edge_tts_script_runs(&request.voice_id, &request.text);
        if runs.len() <= 1 {
            let (seg_voice, seg_text) = runs.into_iter().next().unwrap_or_else(|| {
                (
                    normalize_edge_voice_id(&request.voice_id),
                    request.text.clone(),
                )
            });
            return Self::synthesize_segment_with_fallback(request, &seg_voice, &seg_text).await;
        }

        let mut segments: Vec<Vec<i16>> = Vec::with_capacity(runs.len());
        let mut sample_rate = 24000u32;
        let mut channels = 1u16;
        let mut first_segment = true;
        for (seg_voice, seg_text) in runs {
            let chunk =
                Self::synthesize_segment_with_fallback(request, &seg_voice, &seg_text).await?;
            // Take the rate/channels from the first segment and keep them: adopting
            // the last segment's rate silently mis-timed every earlier segment when
            // they differed. Mismatched channels cannot be joined at all.
            if first_segment {
                sample_rate = chunk.sample_rate;
                channels = chunk.channels;
                first_segment = false;
            }
            if chunk.channels != channels {
                return Err(VoxForgeError::Engine(format!(
                    "Edge-TTS segment returned {} channel(s) but {} were expected",
                    chunk.channels, channels
                )));
            }
            let mut pcm = chunk.pcm_data;
            if chunk.sample_rate != sample_rate && !pcm.is_empty() {
                pcm = voxforge_audio::Resampler::resample(&pcm, chunk.sample_rate, sample_rate);
            }
            if !pcm.is_empty() {
                segments.push(pcm);
            }
        }

        let refs: Vec<&[i16]> = segments.iter().map(|v| v.as_slice()).collect();
        let joined = AudioMerger::silence_gap_join(&refs, sample_rate, 15, 35);
        Ok(AudioChunk {
            sample_rate,
            channels,
            pcm_data: joined,
            is_final: true,
        })
    }

    async fn synthesize_stream(
        &self,
        request: &SynthesisRequest,
    ) -> Result<mpsc::Receiver<Result<AudioChunk>>> {
        let (tx, rx) = mpsc::channel(16);
        let request_clone = request.clone();

        tokio::spawn(async move {
            let engine = EdgeTtsEngine::new();
            match engine.synthesize(&request_clone).await {
                Ok(chunk) => {
                    let chunk_size = 4800; // 200ms at 24kHz
                    let mut offset = 0;
                    let total = chunk.pcm_data.len();
                    while offset < total {
                        let end = (offset + chunk_size).min(total);
                        let sub = AudioChunk {
                            sample_rate: chunk.sample_rate,
                            channels: chunk.channels,
                            pcm_data: chunk.pcm_data[offset..end].to_vec(),
                            is_final: end >= total,
                        };
                        if tx.send(Ok(sub)).await.is_err() {
                            break;
                        }
                        offset = end;
                    }
                }
                Err(e) => {
                    warn!("Live Edge-TTS streaming error: {}", e);
                    let _ = tx.send(Err(e)).await;
                }
            }
        });

        Ok(rx)
    }

    async fn health_check(&self) -> Result<bool> {
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_retired_edge_voice_ids() {
        assert_eq!(
            normalize_edge_voice_id("de-DE-KatjaNeural"),
            "de-DE-TanjaNeural"
        );
        assert_eq!(
            normalize_edge_voice_id("de-DE-ConradNeural"),
            "de-DE-ChristophNeural"
        );
        assert_eq!(
            normalize_edge_voice_id("en-AU-WilliamNeural"),
            "en-AU-WilliamMultilingualNeural"
        );
        assert_eq!(
            normalize_edge_voice_id("pa-IN-VaaniNeural"),
            "hi-IN-SwaraNeural"
        );
        let retired_fallbacks = [
            ("or-IN-SukantNeural", "bn-IN-BashkarNeural"),
            ("mn-CN-NaranbaatarNeural", "mn-MN-BataaNeural"),
            ("be-BY-NikolayNeural", "ru-RU-DmitryNeural"),
            ("ky-KG-IshenbekNeural", "kk-KZ-DauletNeural"),
            ("tk-TM-AgabekNeural", "tr-TR-AhmetNeural"),
            ("hy-AM-HaykNeural", "ka-GE-GiorgiNeural"),
            ("yo-NG-IsiolaNeural", "en-NG-AbeoNeural"),
            ("ig-NG-EchewuNeural", "en-NG-AbeoNeural"),
            ("ha-NG-OmaruNeural", "en-NG-AbeoNeural"),
            ("eu-ES-AitorNeural", "es-ES-AlvaroNeural"),
            ("ht-HT-RamaNeural", "fr-FR-YvesNeural"),
            ("qu-PE-NinanNeural", "es-PE-AlexNeural"),
            ("wuu-CN-YunzheNeural", "zh-CN-YunxiNeural"),
            ("yue-CN-YunSongNeural", "zh-HK-WanLungNeural"),
        ];
        for (retired, live) in retired_fallbacks {
            assert_eq!(normalize_edge_voice_id(retired), live, "{retired}");
        }
        assert_eq!(
            normalize_edge_voice_id("en-US-AriaNeural"),
            "en-US-AriaNeural"
        );
    }

    #[test]
    fn test_segment_malayalam_latin_runs() {
        let en_midhun =
            segment_malayalam_latin_runs("ml-IN-MidhunNeural", "What are you doing for me?");
        assert_eq!(
            en_midhun,
            vec![(
                "en-IN-PrabhatNeural".to_string(),
                "What are you doing for me?".to_string()
            )]
        );

        let en_sobhana = segment_malayalam_latin_runs("ml-IN-SobhanaNeural", "Hello world");
        assert_eq!(
            en_sobhana,
            vec![(
                "en-IN-NeerjaExpressiveNeural".to_string(),
                "Hello world".to_string()
            )]
        );

        let ml_native = segment_malayalam_latin_runs("ml-IN-SobhanaNeural", "നമസ്കാരം സുഖമാണോ");
        assert_eq!(
            ml_native,
            vec![(
                "ml-IN-SobhanaNeural".to_string(),
                "നമസ്കാരം സുഖമാണോ".to_string()
            )]
        );

        let mixed = segment_malayalam_latin_runs("ml-IN-MidhunNeural", "ഇന്ന് weather വളരെ cold ആണ്");
        assert_eq!(
            mixed,
            vec![
                ("ml-IN-MidhunNeural".to_string(), "ഇന്ന്".to_string()),
                ("en-IN-PrabhatNeural".to_string(), "weather".to_string()),
                ("ml-IN-MidhunNeural".to_string(), "വളരെ".to_string()),
                ("en-IN-PrabhatNeural".to_string(), "cold".to_string()),
                ("ml-IN-MidhunNeural".to_string(), "ആണ്".to_string()),
            ]
        );
    }

    #[test]
    fn test_edge_voice_fallback_candidates_cover_failing_scripts() {
        // Russian female primary must include the verified multilingual voice.
        let ru = edge_voice_fallback_candidates("ru-RU-SvetlanaNeural", "Здравствуйте");
        assert_eq!(ru[0], "ru-RU-SvetlanaNeural");
        assert!(ru.contains(&"en-US-EmmaMultilingualNeural".to_string()));

        // Armenian falls back to same-gender multilingual voices.
        let hy_male = edge_voice_fallback_candidates("ka-GE-GiorgiNeural", "Բարև");
        assert_eq!(hy_male[0], "ka-GE-GiorgiNeural");
        assert!(hy_male.contains(&"en-US-BrianMultilingualNeural".to_string()));

        // Greek/Thai/Russian/Armenian are the only scripts with Edge fallbacks.
        let hi = edge_voice_fallback_candidates("hi-IN-SwaraNeural", "नमस्ते");
        assert_eq!(hi, vec!["hi-IN-SwaraNeural".to_string()]);

        // Punjabi and Odia have no working Edge voice; Qwen3 routes them to the
        // sidecar instead of appending unusable multilingual candidates.
        assert!(edge_script_needs_sidecar("pa"));
        assert!(edge_script_needs_sidecar("or"));
        assert!(!edge_script_needs_sidecar("ru"));
        let pa = edge_voice_fallback_candidates("hi-IN-SwaraNeural", "ਸਤ ਸ੍ਰੀ ਅਕਾਲ");
        assert_eq!(pa, vec!["hi-IN-SwaraNeural".to_string()]);
    }

    #[test]
    fn test_pcm_is_effectively_silent_detects_silent_edge_output() {
        assert!(pcm_is_effectively_silent(&[]));
        assert!(pcm_is_effectively_silent(&[0, 1, -1, 5]));
        assert!(!pcm_is_effectively_silent(&[0, 1200, -1800]));
    }

    #[test]
    fn test_segment_edge_tts_script_runs_cross_script_fallback() {
        let aria_ml = segment_edge_tts_script_runs("en-US-AriaNeural", "ഇപ്പോൾ നിങ്ങൾ സുഖമാണോ");
        assert_eq!(
            aria_ml,
            vec![(
                "ml-IN-SobhanaNeural".to_string(),
                "ഇപ്പോൾ നിങ്ങൾ സുഖമാണോ".to_string()
            )]
        );

        let guy_mixed = segment_edge_tts_script_runs("en-US-GuyNeural", "Hello ഇന്ന് weather നല്ലതാണ്");
        assert_eq!(
            guy_mixed,
            vec![
                ("en-US-GuyNeural".to_string(), "Hello".to_string()),
                ("ml-IN-MidhunNeural".to_string(), "ഇന്ന്".to_string()),
                ("en-US-GuyNeural".to_string(), "weather".to_string()),
                ("ml-IN-MidhunNeural".to_string(), "നല്ലതാണ്".to_string()),
            ]
        );
    }
}
