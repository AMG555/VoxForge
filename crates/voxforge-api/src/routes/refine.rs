use std::sync::LazyLock;

use axum::{extract::State, http::StatusCode, Json};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::state::AppState;
use voxforge_core::error::ProblemDetails;

static FILLER_REGEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:,\s*)?\b(um|uh|er|ah|like|you know|sort of|kind of|i mean|basically|actually)\b[,.]?",
    )
    .expect("Valid filler regex")
});

static DANGLING_PUNCT_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+([,.!?;:])").expect("Valid punctuation regex"));

static DUP_COMMA_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r",\s*,+").expect("Valid comma regex"));

static SPACE_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("Valid space regex"));

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefineTextRequest {
    pub text: String,
    #[serde(default = "default_true", alias = "remove_fillers")]
    pub strip_fillers: bool,
    #[serde(default = "default_true", alias = "punctuation_pass")]
    pub fix_punctuation: bool,
    #[serde(default = "default_true", alias = "fix_repetitions")]
    pub strip_hallucinations: bool,
    #[serde(default)]
    pub persona_prompt: Option<String>,
    /// Optional BCP-47 language of the text. English filler rules are only
    /// applied for English (or when omitted), because words like German "er"
    /// or "um" are lexical, not fillers.
    #[serde(default)]
    pub language: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefineTextResponse {
    pub original_text: String,
    pub refined_text: String,
    pub fillers_removed: usize,
    pub hallucination_loops_removed: usize,
}

/// Maximum text size accepted by the refine endpoint (same as speech endpoint: 50 KB).
pub const MAX_REFINE_TEXT_CHARS: usize = 50_000;

/// Refine dictated or transcribed text by stripping verbal fillers ("um", "uh"),
/// filtering repetitive hallucination loops, and formatting punctuation.
pub async fn refine_text(
    State(_state): State<AppState>,
    Json(payload): Json<RefineTextRequest>,
) -> Result<Json<RefineTextResponse>, (StatusCode, Json<ProblemDetails>)> {
    if payload.text.len() > MAX_REFINE_TEXT_CHARS {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/text-too-long".to_string(),
                title: "Text Too Long".to_string(),
                status: StatusCode::UNPROCESSABLE_ENTITY.as_u16(),
                detail: format!(
                    "Input text exceeds the {} character limit",
                    MAX_REFINE_TEXT_CHARS
                ),
                instance: "/v1/audio/refine".to_string(),
            }),
        ));
    }

    let mut refined = payload.text.clone();
    let mut fillers_count = 0;
    let mut loop_count = 0;

    // 1. Strip conversational filler words if requested. The filler list is
    // English-specific; skip it for other languages so lexical words (German
    // "er"/"um", etc.) are not deleted.
    let english_or_unspecified = payload
        .language
        .as_deref()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.eq_ignore_ascii_case("AUTO"))
        .map(|l| l.to_ascii_lowercase().starts_with("en"))
        .unwrap_or(true);
    if payload.strip_fillers && english_or_unspecified {
        fillers_count = FILLER_REGEX.find_iter(&refined).count();
        refined = FILLER_REGEX.replace_all(&refined, "").to_string();
    }

    // 2. Strip Whisper hallucination repetition loops (loops of identical words)
    if payload.strip_hallucinations {
        let words: Vec<&str> = refined.split_whitespace().collect();
        if words.len() >= 4 {
            let mut cleaned_words = Vec::new();
            let mut i = 0;
            while i < words.len() {
                cleaned_words.push(words[i]);
                let mut run = 0;
                while i + 1 < words.len() && words[i].eq_ignore_ascii_case(words[i + 1]) {
                    run += 1;
                    i += 1;
                }
                if run >= 2 {
                    loop_count += 1;
                }
                i += 1;
            }
            refined = cleaned_words.join(" ");
        }
    }

    // 3. Fix punctuation and whitespace cleanup
    if payload.fix_punctuation {
        refined = DUP_COMMA_REGEX.replace_all(&refined, ",").to_string();
        refined = DANGLING_PUNCT_REGEX.replace_all(&refined, "$1").to_string();
        refined = SPACE_REGEX.replace_all(&refined, " ").trim().to_string();
        refined = refined
            .trim_start_matches(|c: char| c == ',' || c == ';' || c.is_whitespace())
            .to_string();

        let mut chars = refined.chars();
        if let Some(first) = chars.next() {
            refined = first.to_uppercase().collect::<String>() + chars.as_str();
        }
    }

    Ok(Json(RefineTextResponse {
        original_text: payload.text,
        refined_text: refined,
        fillers_removed: fillers_count,
        hallucination_loops_removed: loop_count,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state() -> AppState {
        let registry = std::sync::Arc::new(voxforge_engine::EngineRegistry::new());
        let store = std::sync::Arc::new(voxforge_core::store::memory::MemoryStore::new());
        let hardware = voxforge_hardware::HardwareProbe::probe();
        AppState::new(registry, store, hardware, None)
    }

    #[tokio::test]
    async fn test_refine_text_strips_fillers() {
        let state = test_state();
        let req = RefineTextRequest {
            text: "Um, so basically, we need to, like, ship the neural audio model.".to_string(),
            strip_fillers: true,
            fix_punctuation: true,
            strip_hallucinations: true,
            persona_prompt: None,
            language: None,
        };

        let Json(res) = refine_text(State(state), Json(req)).await.unwrap();
        assert!(res.fillers_removed >= 3);
        assert!(!res.refined_text.contains("basically"));
        assert!(!res.refined_text.to_lowercase().starts_with("um"));
    }

    #[tokio::test]
    async fn test_refine_text_strips_hallucination_loops() {
        let state = test_state();
        let req = RefineTextRequest {
            text: "The audio graph model model model model was executing properly.".to_string(),
            strip_fillers: false,
            fix_punctuation: true,
            strip_hallucinations: true,
            persona_prompt: None,
            language: None,
        };

        let Json(res) = refine_text(State(state), Json(req)).await.unwrap();
        assert!(res.hallucination_loops_removed >= 1);
        assert!(!res.refined_text.contains("model model"));
    }

    #[tokio::test]
    async fn test_refine_text_clean_noop() {
        let state = test_state();
        let req = RefineTextRequest {
            text: "Neural synthesis operates with high precision.".to_string(),
            strip_fillers: true,
            fix_punctuation: true,
            strip_hallucinations: true,
            persona_prompt: None,
            language: None,
        };

        let Json(res) = refine_text(State(state), Json(req)).await.unwrap();
        assert_eq!(res.fillers_removed, 0);
        assert_eq!(res.hallucination_loops_removed, 0);
        assert_eq!(res.refined_text, res.original_text);
    }

    #[tokio::test]
    async fn test_refine_text_skips_english_filler_rules_for_non_english() {
        let state = test_state();
        let req = RefineTextRequest {
            text: "Er um geht es um die Sache.".to_string(),
            strip_fillers: true,
            fix_punctuation: true,
            strip_hallucinations: true,
            persona_prompt: None,
            language: Some("de-DE".to_string()),
        };

        let Json(res) = refine_text(State(state), Json(req)).await.unwrap();
        assert_eq!(res.fillers_removed, 0);
        assert!(res.refined_text.contains("Er um geht es um die Sache."));
    }

    #[tokio::test]
    async fn test_refine_text_treats_auto_and_english_as_english_fillers() {
        let state = test_state();
        let auto_req = RefineTextRequest {
            text: "Um, we should ship it.".to_string(),
            strip_fillers: true,
            fix_punctuation: true,
            strip_hallucinations: true,
            persona_prompt: None,
            language: Some("AUTO".to_string()),
        };
        let Json(auto_res) = refine_text(State(state), Json(auto_req)).await.unwrap();
        assert!(auto_res.fillers_removed >= 1);
        assert!(!auto_res.refined_text.to_lowercase().contains("um,"));

        let state = test_state();
        let en_req = RefineTextRequest {
            text: "Ah, like this works.".to_string(),
            strip_fillers: true,
            fix_punctuation: true,
            strip_hallucinations: true,
            persona_prompt: None,
            language: Some("en-GB".to_string()),
        };
        let Json(en_res) = refine_text(State(state), Json(en_req)).await.unwrap();
        assert!(en_res.fillers_removed >= 2);
    }

    #[tokio::test]
    async fn test_refine_text_cleans_dangling_commas_around_fillers() {
        let state = test_state();
        let req = RefineTextRequest {
            text: "Um, well, like, this is, uh, clean text.".to_string(),
            strip_fillers: true,
            fix_punctuation: true,
            strip_hallucinations: true,
            persona_prompt: None,
            language: None,
        };
        let Json(res) = refine_text(State(state), Json(req)).await.unwrap();
        assert_eq!(res.refined_text, "Well this is clean text.");
    }
}
