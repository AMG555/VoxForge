//! Language identification for a block of text.
//!
//! The clone and synthesis paths need a BCP-47 language tag before they can pick
//! a base voice, and the client is allowed to say "auto". Two things used to go
//! wrong there: the UI fell back to the language of whatever sat in the main text
//! box when a reference clip had no transcript, and the only Latin-script
//! detection that existed was a handful of greeting words, so a full German or
//! French sentence silently became `en-US`.
//!
//! This module keeps the decision where the evidence is: script ranges decide for
//! the non-Latin scripts, and a stop-word score with diacritic support decides
//! between the Latin ones. It reports `None` when there is not enough evidence,
//! so callers can keep the user's explicit choice instead of inventing one.

use std::collections::HashMap;

/// A language identified from text, with the strength of the evidence.
#[derive(Debug, Clone, PartialEq)]
pub struct DetectedLanguage {
    /// BCP-47-ish tag (`de`, `ml`, `pt-BR`, ...).
    pub code: &'static str,
    /// 0.0–1.0. Script matches start high; stop-word matches scale with hits.
    pub confidence: f32,
}

/// Stop words that are frequent in every-day prose and rare in the others.
/// Kept short on purpose: a long list mostly adds ambiguity, not accuracy.
fn stop_words() -> &'static [(&'static str, &'static [&'static str])] {
    &[
        (
            "en",
            &[
                "the", "and", "that", "this", "with", "have", "from", "they", "there", "which",
                "would", "about", "what", "when", "your", "will", "just", "like", "into", "were",
                "been", "because", "people", "should", "could", "their", "them", "then", "than",
                "a", "an", "i", "am", "is", "are", "was", "been", "be", "being", "my", "me", "you",
                "he", "she", "it", "we", "us", "our", "his", "her", "its", "to", "of", "in", "on",
                "at", "for", "as", "by", "or", "not", "no", "but", "if", "so", "can", "do", "does",
                "did", "has", "had", "all", "any", "more", "very", "also", "only", "some", "other",
                "these", "those", "such", "here", "how", "why", "who", "whom", "i'm", "you're",
                "it's", "that's", "don't", "doesn't", "didn't", "can't", "won't", "isn't", "we're",
                "they're", "i've", "i'll", "you'll", "we've",
            ],
        ),
        (
            "de",
            &[
                "der", "die", "das", "und", "ist", "nicht", "ein", "eine", "mit", "sich", "auf",
                "für", "ich", "wir", "sie", "auch", "aber", "wie", "wenn", "noch", "nur", "oder",
                "dem", "den", "des", "hat", "haben", "wird", "werden", "dass", "aus", "bei",
            ],
        ),
        (
            "fr",
            &[
                "le", "la", "les", "et", "est", "une", "des", "que", "qui", "dans", "pour", "pas",
                "sur", "avec", "plus", "nous", "vous", "ils", "elles", "au", "aux", "ce", "cette",
                "sont", "être", "avoir", "mais", "comme", "tout", "fait", "bien",
            ],
        ),
        (
            "es",
            &[
                "el", "la", "los", "las", "que", "de", "en", "un", "una", "por", "para", "con",
                "este", "esta", "como", "pero", "más", "sus", "les", "hay", "muy", "todo", "sin",
                "sobre", "cuando", "donde", "puede", "hace", "esa", "ese",
            ],
        ),
        (
            "it",
            &[
                "il", "lo", "la", "gli", "le", "di", "che", "e", "un", "una", "per", "con", "non",
                "sono", "come", "più", "anche", "questo", "questa", "su", "dal", "della", "delle",
                "nel", "nella", "essere", "avere", "ma", "se", "molto",
            ],
        ),
        (
            "pt",
            &[
                "o", "a", "os", "as", "de", "do", "da", "dos", "das", "que", "em", "um", "uma",
                "para", "com", "não", "por", "mais", "como", "mas", "seu", "sua", "ele", "ela",
                "são", "está", "isso", "muito", "também", "quando", "onde",
            ],
        ),
        (
            "nl",
            &[
                "de", "het", "een", "en", "van", "dat", "die", "niet", "met", "voor", "zijn",
                "maar", "ook", "als", "dan", "bij", "nog", "wel", "kan", "worden", "heeft", "deze",
                "dit", "we", "wij", "ze", "je",
            ],
        ),
        (
            "tr",
            &[
                "bir", "ve", "bu", "için", "ile", "de", "da", "çok", "daha", "gibi", "ama",
                "olarak", "sonra", "kadar", "var", "yok", "ben", "sen", "biz", "onlar", "değil",
            ],
        ),
        (
            "id",
            &[
                "yang", "dan", "di", "ini", "itu", "dengan", "untuk", "tidak", "dari", "dalam",
                "akan", "pada", "juga", "saya", "kita", "mereka", "bisa", "sudah", "ada", "karena",
            ],
        ),
        (
            "pl",
            &[
                "i", "w", "na", "nie", "się", "jest", "że", "do", "to", "ale", "jak", "po", "tak",
                "już", "tylko", "oraz", "przez", "dla", "może", "być", "jestem",
            ],
        ),
        (
            "sv",
            &[
                "och", "att", "det", "som", "är", "för", "med", "den", "har", "inte", "jag", "vi",
                "de", "kan", "ska", "men", "om", "från", "vara", "också",
            ],
        ),
        (
            "da",
            &[
                "og", "at", "det", "som", "er", "for", "med", "den", "har", "ikke", "jeg", "vi",
                "de", "kan", "skal", "men", "om", "fra", "være", "også",
            ],
        ),
        (
            "fi",
            &[
                "ja", "on", "ei", "että", "se", "hän", "me", "ne", "kun", "niin", "mutta", "tai",
                "jos", "olla", "olen", "ovat", "myös", "vain", "kanssa", "joka",
            ],
        ),
        (
            "cs",
            &[
                "a", "v", "se", "na", "je", "že", "to", "s", "do", "ale", "jak", "po", "tak", "už",
                "jen", "nebo", "pro", "může", "být", "jsem", "jsou", "který",
            ],
        ),
        (
            "ro",
            &[
                "și", "în", "de", "la", "un", "o", "cu", "pe", "care", "este", "nu", "mai",
                "pentru", "din", "să", "se", "ca", "dar", "dacă", "fost",
            ],
        ),
        (
            "hu",
            &[
                "a", "az", "és", "hogy", "nem", "is", "egy", "van", "de", "mint", "még", "csak",
                "vagy", "ha", "ezt", "azt", "volt", "lesz", "kell",
            ],
        ),
        (
            "vi",
            &[
                "và", "của", "là", "có", "không", "được", "trong", "cho", "một", "những", "người",
                "này", "đó", "với", "để", "khi", "như", "rất", "cũng",
            ],
        ),
    ]
}

/// Diacritics that only one of the supported Latin languages uses in practice.
fn diacritic_hits(lower: &str) -> HashMap<&'static str, u32> {
    let mut hits: HashMap<&'static str, u32> = HashMap::new();
    for ch in lower.chars() {
        let lang = match ch {
            'ß' => "de",
            'ñ' | '¿' | '¡' => "es",
            'ã' | 'õ' => "pt",
            'œ' => "fr",
            'ă' | 'ș' | 'ț' => "ro",
            'ő' | 'ű' => "hu",
            'ğ' | 'ş' | 'ı' => "tr",
            'ą' | 'ę' | 'ł' | 'ż' | 'ś' | 'ć' | 'ń' | 'ź' => "pl",
            'ř' | 'ě' | 'ů' => "cs",
            'ø' | 'æ' => "da",
            'đ' => "vi",
            _ => continue,
        };
        *hits.entry(lang).or_insert(0) += 1;
    }
    hits
}

/// Identify the language of `text`, or `None` when the evidence is too thin.
pub fn detect_language(text: &str) -> Option<DetectedLanguage> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Non-Latin scripts are unambiguous when they dominate the text. A stray
    // accented character does not decide the language on its own.
    let alphabetic = trimmed.chars().filter(|c| c.is_alphabetic()).count();
    let non_latin = trimmed
        .chars()
        .filter(|c| c.is_alphabetic() && (*c as u32) >= 0x0370)
        .count();
    if alphabetic > 0 && non_latin * 100 >= alphabetic * 15 {
        let script = crate::qwen3::detect_script_lang(trimmed);
        if !script.is_empty() {
            return Some(DetectedLanguage {
                code: match script {
                    "ml" => "ml-IN",
                    "hi" => "hi-IN",
                    "ta" => "ta-IN",
                    "te" => "te-IN",
                    "kn" => "kn-IN",
                    "bn" => "bn-IN",
                    "gu" => "gu-IN",
                    "pa" => "pa-IN",
                    "ar" => "ar-SA",
                    "ja" => "ja-JP",
                    "zh" => "zh-CN",
                    "ko" => "ko-KR",
                    "ru" => "ru-RU",
                    "el" => "el-GR",
                    "he" => "he-IL",
                    "th" => "th-TH",
                    "ka" => "ka-GE",
                    "hy" => "hy-AM",
                    "am" => "am-ET",
                    "si" => "si-LK",
                    "km" => "km-KH",
                    "lo" => "lo-LA",
                    "my" => "my-MM",
                    other => other,
                },
                confidence: 0.95,
            });
        }
    }

    let lower = trimmed.to_lowercase().replace(['’', '‘'], "'");
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric() && c != '\'' && c != '-')
        .filter(|w| !w.is_empty())
        .collect();
    if words.is_empty() {
        return None;
    }

    let mut scores: HashMap<&'static str, f32> = HashMap::new();
    for (lang, words_for_lang) in stop_words() {
        // Rewards distinct words, not repetition: a paragraph of "und und und"
        // is not stronger evidence than one clean sentence.
        let mut seen = std::collections::HashSet::new();
        let unique = words
            .iter()
            .filter(|word| words_for_lang.contains(word))
            .filter(|word| seen.insert(**word))
            .count();
        if unique > 0 {
            *scores.entry(lang).or_insert(0.0) += unique as f32;
        }
    }

    for (lang, hits) in diacritic_hits(&lower) {
        *scores.entry(lang).or_insert(0.0) += hits as f32 * 0.6;
    }

    let mut ranked: Vec<(&'static str, f32)> = scores.into_iter().collect();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let (best_lang, best_score) = *ranked.first()?;
    let runner_up = ranked.get(1).map(|(_, score)| *score).unwrap_or(0.0);

    // One incidental word is not evidence. Require either two supporting words
    // or a single very distinctive one plus diacritics.
    if best_score < 1.5 {
        return None;
    }
    // A near-tie is not a decision either.
    if best_score - runner_up < 1.0 {
        return None;
    }

    let confidence = (0.55 + best_score * 0.05).min(0.95);
    Some(DetectedLanguage {
        code: best_lang,
        confidence,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code(text: &str) -> Option<&'static str> {
        detect_language(text).map(|d| d.code)
    }

    #[test]
    fn detects_latin_languages_from_real_sentences() {
        assert_eq!(
            code("Ich heiße Anna und ich arbeite jeden Tag mit einem kleinen Team."),
            Some("de")
        );
        assert_eq!(
            code("Je m'appelle Marie et je travaille dans une petite équipe tous les jours."),
            Some("fr")
        );
        assert_eq!(
            code("Me llamo Ana y trabajo con un equipo pequeño todos los días."),
            Some("es")
        );
        assert_eq!(
            code("Mi chiamo Anna e lavoro con un piccolo gruppo ogni giorno."),
            Some("it")
        );
        assert_eq!(
            code("Tenho um projeto novo e preciso de mais tempo para terminar."),
            Some("pt")
        );
        assert_eq!(
            code("Ik werk elke dag met een klein team en ik leer nog veel."),
            Some("nl")
        );
        assert_eq!(
            code("The workshop is quiet and the light is good for this kind of work."),
            Some("en")
        );
        // Everyday English must not be misclassified as Polish just because
        // "I" and "to" also appear in the Polish stop-word list.
        assert_eq!(
            code("Hello, my name is Aria. Today I am speaking naturally in clear studio quality to verify zero shot voice cloning across languages."),
            Some("en")
        );
        assert_eq!(
            code("I'm testing this cloned voice with a simple English sentence."),
            Some("en")
        );
    }

    #[test]
    fn detects_non_latin_scripts() {
        assert_eq!(code("നമസ്കാരം, സുഖമാണോ?"), Some("ml-IN"));
        assert_eq!(code("नमस्ते, आप कैसे हैं?"), Some("hi-IN"));
        assert_eq!(code("Привет, как дела сегодня?"), Some("ru-RU"));
        assert_eq!(code("こんにちは、元気ですか"), Some("ja-JP"));
    }

    #[test]
    fn refuses_to_guess_without_evidence() {
        assert_eq!(code(""), None);
        assert_eq!(code("VoxForge"), None);
        assert_eq!(code("ok"), None);
        // A single shared word is a near-tie between several languages.
        assert_eq!(code("de la"), None);
    }
}
