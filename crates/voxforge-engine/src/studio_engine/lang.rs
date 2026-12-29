use std::sync::OnceLock;
use voxforge_core::models::{ClonedSynthesisRequest, Gender};

use super::transcribe_via_sidecar_detailed_with_options;

/// Comprehensive Edge-TTS language voice table: (BCP-47 prefix, male voice, female voice).
///
/// Covers all languages supported by Microsoft Edge-TTS neural voices.
/// Script-based detection handles non-Latin scripts (Indic, CJK, Arabic, etc.);
/// BCP-47 prefix matching covers all Latin-script languages.
///
/// Based on `edge-tts --list-voices` — 100+ language/locale pairs.
pub(crate) static EDGE_TTS_LANG_TABLE: &[(&str, &str, &str)] = &[
    // ── Indic (script-detected, also prefix-matched) ──────────────────────
    ("ml-IN", "ml-IN-MidhunNeural", "ml-IN-SobhanaNeural"),
    ("hi-IN", "hi-IN-MadhurNeural", "hi-IN-SwaraNeural"),
    ("ta-IN", "ta-IN-ValluvarNeural", "ta-IN-PallaviNeural"),
    ("te-IN", "te-IN-MohanNeural", "te-IN-ShrutiNeural"),
    ("kn-IN", "kn-IN-GaganNeural", "kn-IN-SapnaNeural"),
    ("bn-IN", "bn-IN-BashkarNeural", "bn-IN-TanishaaNeural"),
    ("bn-BD", "bn-BD-PradeepNeural", "bn-BD-NabanitaNeural"),
    ("gu-IN", "gu-IN-NiranjanNeural", "gu-IN-DhwaniNeural"),
    // Edge-TTS has no live pa-IN voice; use live Hindi neural fallbacks.
    ("pa-IN", "hi-IN-MadhurNeural", "hi-IN-SwaraNeural"),
    ("mr-IN", "mr-IN-ManoharNeural", "mr-IN-AarohiNeural"),
    ("ur-IN", "ur-IN-SalmanNeural", "ur-IN-GulNeural"),
    ("ur-PK", "ur-PK-AsadNeural", "ur-PK-UzmaNeural"),
    // Edge-TTS has no live or-IN voice; use live Bengali neural fallbacks.
    ("or-IN", "bn-IN-BashkarNeural", "bn-IN-TanishaaNeural"),
    ("ne-NP", "ne-NP-SagarNeural", "ne-NP-HemkalaNeural"),
    ("si-LK", "si-LK-SameeraNeural", "si-LK-ThiliniNeural"),
    ("my-MM", "my-MM-ThihaNeural", "my-MM-NilarNeural"),
    ("km-KH", "km-KH-PisethNeural", "km-KH-SreymomNeural"),
    ("lo-LA", "lo-LA-ChanthavongNeural", "lo-LA-KeomanyNeural"),
    // ── East Asian ────────────────────────────────────────────────────────
    ("ja-JP", "ja-JP-KeitaNeural", "ja-JP-NanamiNeural"),
    ("zh-CN", "zh-CN-YunxiNeural", "zh-CN-XiaoxiaoNeural"),
    ("zh-TW", "zh-TW-YunJheNeural", "zh-TW-HsiaoChenNeural"),
    ("zh-HK", "zh-HK-WanLungNeural", "zh-HK-HiuGaaiNeural"),
    ("ko-KR", "ko-KR-InJoonNeural", "ko-KR-SunHiNeural"),
    // mn-CN voices are retired; mn-MN is live and speaks the same Cyrillic Mongolian.
    ("mn-CN", "mn-MN-BataaNeural", "mn-MN-YesuiNeural"),
    ("mn-MN", "mn-MN-BataaNeural", "mn-MN-YesuiNeural"),
    // ── Southeast Asian ───────────────────────────────────────────────────
    ("id-ID", "id-ID-ArdiNeural", "id-ID-GadisNeural"),
    ("ms-MY", "ms-MY-OsmanNeural", "ms-MY-YasminNeural"),
    ("th-TH", "th-TH-NiwatNeural", "th-TH-PremwadeeNeural"),
    ("vi-VN", "vi-VN-NamMinhNeural", "vi-VN-HoaiMyNeural"),
    ("fil-PH", "fil-PH-AngeloNeural", "fil-PH-BlessicaNeural"),
    ("jv-ID", "jv-ID-DimasNeural", "jv-ID-SitiNeural"),
    ("su-ID", "su-ID-JajangNeural", "su-ID-TutiNeural"),
    // ── Middle East / North Africa ────────────────────────────────────────
    ("ar-SA", "ar-SA-HamedNeural", "ar-SA-ZariyahNeural"),
    ("ar-EG", "ar-EG-ShakirNeural", "ar-EG-SalmaNeural"),
    ("ar-AE", "ar-AE-HamdanNeural", "ar-AE-FatimaNeural"),
    ("ar-DZ", "ar-DZ-IsmaelNeural", "ar-DZ-AminaNeural"),
    ("ar-BH", "ar-BH-AliNeural", "ar-BH-LailaNeural"),
    ("ar-IQ", "ar-IQ-BasselNeural", "ar-IQ-RanaNeural"),
    ("ar-JO", "ar-JO-TaimNeural", "ar-JO-SanaNeural"),
    ("ar-KW", "ar-KW-FahedNeural", "ar-KW-NouraNeural"),
    ("ar-LB", "ar-LB-RamiNeural", "ar-LB-LaylaNeural"),
    ("ar-LY", "ar-LY-OmarNeural", "ar-LY-ImanNeural"),
    ("ar-MA", "ar-MA-JamalNeural", "ar-MA-MounaNeural"),
    ("ar-OM", "ar-OM-AbdullahNeural", "ar-OM-AyshaNeural"),
    ("ar-QA", "ar-QA-MoazNeural", "ar-QA-AmalNeural"),
    ("ar-SY", "ar-SY-LaithNeural", "ar-SY-AmanyNeural"),
    ("ar-TN", "ar-TN-HediNeural", "ar-TN-ReemNeural"),
    ("ar-YE", "ar-YE-SalehNeural", "ar-YE-MaryamNeural"),
    ("fa-IR", "fa-IR-FaridNeural", "fa-IR-DilaraNeural"),
    ("he-IL", "he-IL-AvriNeural", "he-IL-HilaNeural"),
    ("tr-TR", "tr-TR-AhmetNeural", "tr-TR-EmelNeural"),
    // ── English variants ──────────────────────────────────────────────────
    ("en-US", "en-US-GuyNeural", "en-US-AriaNeural"),
    ("en-GB", "en-GB-RyanNeural", "en-GB-SoniaNeural"),
    (
        "en-AU",
        "en-AU-WilliamMultilingualNeural",
        "en-AU-NatashaNeural",
    ),
    ("en-CA", "en-CA-LiamNeural", "en-CA-ClaraNeural"),
    ("en-NZ", "en-NZ-MitchellNeural", "en-NZ-MollyNeural"),
    ("en-IN", "en-IN-PrabhatNeural", "en-IN-NeerjaNeural"),
    ("en-IE", "en-IE-ConnorNeural", "en-IE-EmilyNeural"),
    ("en-ZA", "en-ZA-LukeNeural", "en-ZA-LeahNeural"),
    ("en-SG", "en-SG-WayneNeural", "en-SG-LunaNeural"),
    ("en-TZ", "en-TZ-ElimuNeural", "en-TZ-ImaniNeural"),
    ("en-KE", "en-KE-ChilembaNeural", "en-KE-AsiliaNeural"),
    ("en-NG", "en-NG-AbeoNeural", "en-NG-EzinneNeural"),
    ("en-PH", "en-PH-JamesNeural", "en-PH-RosaNeural"),
    ("en-HK", "en-HK-SamNeural", "en-HK-YanNeural"),
    // ── Western Europe ────────────────────────────────────────────────────
    ("de-DE", "de-DE-ConradNeural", "de-DE-KatjaNeural"),
    ("de-AT", "de-AT-JonasNeural", "de-AT-IngridNeural"),
    ("de-CH", "de-CH-JanNeural", "de-CH-LeniNeural"),
    ("fr-FR", "fr-FR-HenriNeural", "fr-FR-DeniseNeural"),
    ("fr-BE", "fr-BE-GerardNeural", "fr-BE-CharlineNeural"),
    ("fr-CH", "fr-CH-FabriceNeural", "fr-CH-ArianeNeural"),
    ("fr-CA", "fr-CA-AntoineNeural", "fr-CA-SylvieNeural"),
    ("es-ES", "es-ES-AlvaroNeural", "es-ES-ElviraNeural"),
    ("es-MX", "es-MX-JorgeNeural", "es-MX-DaliaNeural"),
    ("es-AR", "es-AR-TomasNeural", "es-AR-ElenaNeural"),
    ("es-CO", "es-CO-GonzaloNeural", "es-CO-SalomeNeural"),
    ("es-CL", "es-CL-LorenzoNeural", "es-CL-CatalinaNeural"),
    ("es-PE", "es-PE-AlexNeural", "es-PE-CamilaNeural"),
    ("es-VE", "es-VE-SebastianNeural", "es-VE-PaolaNeural"),
    ("es-US", "es-US-AlonsoNeural", "es-US-PalomaNeural"),
    ("es-CU", "es-CU-ManuelNeural", "es-CU-BelkysNeural"),
    ("es-UY", "es-UY-MateoNeural", "es-UY-ValentinaNeural"),
    ("es-PY", "es-PY-MarioNeural", "es-PY-TaniaNeural"),
    ("es-NI", "es-NI-FedericoNeural", "es-NI-YolandaNeural"),
    ("es-PA", "es-PA-RobertoNeural", "es-PA-MargaritaNeural"),
    ("es-DO", "es-DO-EmilioNeural", "es-DO-RamonaNeural"),
    ("es-EC", "es-EC-LuisNeural", "es-EC-AndreaNeural"),
    ("es-GT", "es-GT-AndresNeural", "es-GT-MartaNeural"),
    ("es-HN", "es-HN-CarlosNeural", "es-HN-KarlaNeural"),
    ("es-SV", "es-SV-RodrigoNeural", "es-SV-LorenaNeural"),
    ("es-BO", "es-BO-MarceloNeural", "es-BO-SofiaNeural"),
    ("es-PR", "es-PR-VictorNeural", "es-PR-KarinaNeural"),
    ("es-CR", "es-CR-JuanNeural", "es-CR-MariaNeural"),
    ("es-GQ", "es-GQ-JavierNeural", "es-GQ-TeresaNeural"),
    ("pt-BR", "pt-BR-AntonioNeural", "pt-BR-FranciscaNeural"),
    ("pt-PT", "pt-PT-DuarteNeural", "pt-PT-RaquelNeural"),
    ("it-IT", "it-IT-DiegoNeural", "it-IT-ElsaNeural"),
    ("nl-NL", "nl-NL-MaartenNeural", "nl-NL-FennaNeural"),
    ("nl-BE", "nl-BE-ArnaudNeural", "nl-BE-DenaNeural"),
    ("sv-SE", "sv-SE-MattiasNeural", "sv-SE-SofieNeural"),
    ("nb-NO", "nb-NO-FinnNeural", "nb-NO-PernilleNeural"),
    ("da-DK", "da-DK-JeppeNeural", "da-DK-ChristelNeural"),
    ("fi-FI", "fi-FI-HarriNeural", "fi-FI-NooraNeural"),
    ("pl-PL", "pl-PL-MarekNeural", "pl-PL-ZofiaNeural"),
    ("cs-CZ", "cs-CZ-AntoninNeural", "cs-CZ-VlastaNeural"),
    ("sk-SK", "sk-SK-LukasNeural", "sk-SK-ViktoriaNeural"),
    ("hu-HU", "hu-HU-TamasNeural", "hu-HU-NoemiNeural"),
    ("ro-RO", "ro-RO-EmilNeural", "ro-RO-AlinaNeural"),
    ("bg-BG", "bg-BG-BorislavNeural", "bg-BG-KalinaNeural"),
    ("hr-HR", "hr-HR-SreckoNeural", "hr-HR-GabrijelaNeural"),
    ("sl-SI", "sl-SI-RokNeural", "sl-SI-PetraNeural"),
    ("sr-RS", "sr-RS-NicholasNeural", "sr-RS-SophieNeural"),
    ("bs-BA", "bs-BA-GoranNeural", "bs-BA-VesnaNeural"),
    ("mk-MK", "mk-MK-AleksandarNeural", "mk-MK-MarijaNeural"),
    ("sq-AL", "sq-AL-IlirNeural", "sq-AL-AnilaNeural"),
    ("mt-MT", "mt-MT-JosephNeural", "mt-MT-GraceNeural"),
    ("is-IS", "is-IS-GunnarNeural", "is-IS-GudrunNeural"),
    ("lv-LV", "lv-LV-NilsNeural", "lv-LV-EveritaNeural"),
    ("lt-LT", "lt-LT-LeonasNeural", "lt-LT-OnaNeural"),
    ("et-EE", "et-EE-KertNeural", "et-EE-AnuNeural"),
    ("ga-IE", "ga-IE-ColmNeural", "ga-IE-OrlaNeural"),
    ("cy-GB", "cy-GB-AledNeural", "cy-GB-NiaNeural"),
    // ── Eastern Europe / Former Soviet ────────────────────────────────────
    ("ru-RU", "ru-RU-DmitryNeural", "ru-RU-SvetlanaNeural"),
    ("uk-UA", "uk-UA-OstapNeural", "uk-UA-PolinaNeural"),
    // be-BY voices are retired; use live Russian neural fallbacks (Cyrillic).
    ("be-BY", "ru-RU-DmitryNeural", "ru-RU-SvetlanaNeural"),
    ("az-AZ", "az-AZ-BabekNeural", "az-AZ-BanuNeural"),
    ("kk-KZ", "kk-KZ-DauletNeural", "kk-KZ-AigulNeural"),
    // ky-KG voices are retired; live Kazakh neural voices render Kyrgyz Cyrillic.
    ("ky-KG", "kk-KZ-DauletNeural", "kk-KZ-AigulNeural"),
    ("uz-UZ", "uz-UZ-SardorNeural", "uz-UZ-MadinaNeural"),
    // tk-TM voices are retired; live Turkish neural voices render Turkmen Latin.
    ("tk-TM", "tr-TR-AhmetNeural", "tr-TR-EmelNeural"),
    ("ka-GE", "ka-GE-GiorgiNeural", "ka-GE-EkaNeural"),
    // hy-AM voices are retired; fall back to the live Georgian regional voices.
    ("hy-AM", "ka-GE-GiorgiNeural", "ka-GE-EkaNeural"),
    // ── Africa ────────────────────────────────────────────────────────────
    ("af-ZA", "af-ZA-WillemNeural", "af-ZA-AdriNeural"),
    ("sw-KE", "sw-KE-RafikiNeural", "sw-KE-ZuriNeural"),
    ("sw-TZ", "sw-TZ-DaudiNeural", "sw-TZ-RehemaNeural"),
    ("am-ET", "am-ET-AmehaNeural", "am-ET-MekdesNeural"),
    ("so-SO", "so-SO-MuuseNeural", "so-SO-UbaxNeural"),
    ("zu-ZA", "zu-ZA-ThembaNeural", "zu-ZA-ThandoNeural"),
    // yo-NG voices are retired; live Nigerian English voices render Yoruba Latin.
    ("yo-NG", "en-NG-AbeoNeural", "en-NG-EzinneNeural"),
    // ig-NG voices are retired; live Nigerian English voices render Igbo Latin.
    ("ig-NG", "en-NG-AbeoNeural", "en-NG-EzinneNeural"),
    // ha-NG voices are retired; live Nigerian English voices render Hausa Latin.
    ("ha-NG", "en-NG-AbeoNeural", "en-NG-EzinneNeural"),
    ("ps-AF", "ps-AF-GulNawazNeural", "ps-AF-LatifaNeural"),
    // ── Americas (additional) ─────────────────────────────────────────────
    ("gl-ES", "gl-ES-RoiNeural", "gl-ES-SabelaNeural"),
    ("ca-ES", "ca-ES-EnricNeural", "ca-ES-JoanaNeural"),
    // eu-ES voices are retired; live Spanish neural voices render Basque Latin.
    ("eu-ES", "es-ES-AlvaroNeural", "es-ES-ElviraNeural"),
    // ht-HT voices are retired; live French neural voices render Haitian Creole Latin.
    ("ht-HT", "fr-FR-YvesNeural", "fr-FR-YvetteNeural"),
    // qu-PE voices are retired; live Peruvian Spanish voices render Quechua Latin.
    ("qu-PE", "es-PE-AlexNeural", "es-PE-CamilaNeural"),
    // ── Pacific ───────────────────────────────────────────────────────────
    // wuu-CN voices are retired; live Mandarin neural voices render Wu Chinese.
    ("wuu-CN", "zh-CN-YunxiNeural", "zh-CN-XiaoxiaoNeural"),
    // yue-CN voices are retired; live Cantonese zh-HK voices render Yue Chinese.
    ("yue-CN", "zh-HK-WanLungNeural", "zh-HK-HiuGaaiNeural"),
    (
        "zh-CN-liaoning",
        "zh-CN-liaoning-XiaobeiNeural",
        "zh-CN-liaoning-XiaobeiNeural",
    ),
    ("el-GR", "el-GR-NestorasNeural", "el-GR-AthinaNeural"),
];

pub(super) const LANGUAGE_CATALOG_TSV: &str = include_str!("../../../../data/lang_id_name_map.tsv");

/// Primary language subtags supported by the bundled 646-language catalog,
/// the Edge-TTS locale table, and the lenient alias normalizer. Rejecting
/// unknown primary subtags (e.g. `zz`, `xx`) catches bogus codes such as
/// `zz_INVALID` that are syntactically BCP-47 shaped but not real languages.
pub(super) fn known_language_bases() -> &'static std::collections::HashSet<&'static str> {
    static BASES: OnceLock<std::collections::HashSet<&'static str>> = OnceLock::new();
    BASES.get_or_init(|| {
        let mut bases = std::collections::HashSet::new();
        for line in LANGUAGE_CATALOG_TSV.lines().skip(1) {
            let mut cols = line.split('\t');
            if let Some(id) = cols.next() {
                let id = id.trim();
                if !id.is_empty() {
                    bases.insert(id);
                }
            }
            let _name = cols.next();
            if let Some(iso) = cols.next() {
                let iso = iso.trim();
                if !iso.is_empty() {
                    bases.insert(iso);
                }
            }
        }
        for &(locale, _, _) in EDGE_TTS_LANG_TABLE {
            if let Some(base) = locale.split('-').next() {
                bases.insert(base);
            }
        }
        for alias in [
            "acm", "aeb", "ajp", "apd", "apc", "arb", "ary", "arz", "arm", "bur", "ces", "cmn",
            "cze", "dut", "ell", "fas", "fre", "geo", "ger", "gre", "hye", "jav", "jw", "kat",
            "msa", "mya", "nep", "nno", "nob", "nor", "npi", "pan", "per", "rum", "sun", "tgl",
            "tl", "wuu", "zho", "zsm",
        ] {
            bases.insert(alias);
        }
        bases
    })
}

/// Return `true` when `lang` is empty, `AUTO`, a known display name, or a
/// supported BCP-47-shaped language tag (`en`, `en-US`, `ml-IN`,
/// `zh-CN-liaoning`, `arb`).
///
/// `normalize_language_code` is deliberately lenient because profile data may
/// contain legacy values, but request validation must not silently turn
/// garbage such as `"not-a-lang"` or an unknown primary subtag such as
/// `"zz_INVALID"` into a fake profile language.
pub fn is_valid_language_code(lang: &str) -> bool {
    let trimmed = lang.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("AUTO") {
        return true;
    }
    let lower = trimmed.to_lowercase();
    if matches!(
        lower.as_str(),
        "portuguese (brazil)"
            | "brazilian portuguese"
            | "portuguese (portugal)"
            | "european portuguese"
            | "chinese (simplified)"
            | "chinese (traditional)"
            | "chinese (hong kong)"
    ) {
        return true;
    }
    let normalized = trimmed.replace('_', "-");
    let mut parts = normalized.split('-');
    let Some(primary) = parts.next() else {
        return false;
    };
    if !(2..=8).contains(&primary.len()) || !primary.chars().all(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    let primary_lower = primary.to_ascii_lowercase();
    if !known_language_bases().contains(primary_lower.as_str()) {
        return false;
    }
    parts.all(|part| {
        (2..=8).contains(&part.len()) && part.chars().all(|c| c.is_ascii_alphanumeric())
    })
}

/// Normalize BCP-47 locales, ISO 639-3 macrolanguage codes, Romanized tags, and display names.
pub fn normalize_language_code(lang: &str) -> String {
    let trimmed = lang.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("AUTO") {
        return "en-US".to_string();
    }

    let lower = trimmed.to_ascii_lowercase().replace('_', "-");
    match lower.as_str() {
        "portuguese (brazil)" | "brazilian portuguese" => return "pt-BR".to_string(),
        "portuguese (portugal)" | "european portuguese" => return "pt-PT".to_string(),
        "chinese (simplified)" => return "zh-CN".to_string(),
        "chinese (traditional)" => return "zh-TW".to_string(),
        "chinese (hong kong)" => return "zh-HK".to_string(),
        "ml-latn" => return "ml".to_string(),
        "hi-latn" => return "hi".to_string(),
        "ta-latn" => return "ta".to_string(),
        _ => {}
    }

    fn map_macro(code: &str) -> &str {
        match code {
            "arb" | "arz" | "acm" | "apc" | "ary" | "ajp" | "aeb" | "apd" => "ar",
            "cmn" | "zho" | "wuu" => "zh",
            "jw" | "jav" => "jv",
            "tl" | "tgl" => "fil",
            "no" | "nor" | "nob" => "nb",
            "nno" => "nn",
            "msa" | "zsm" => "ms",
            "sun" => "su",
            "mal" => "ml",
            "hin" => "hi",
            "tam" => "ta",
            "tel" => "te",
            "kan" => "kn",
            "ben" => "bn",
            "urd" => "ur",
            "npi" | "nep" => "ne",
            "jpn" => "ja",
            "kor" => "ko",
            "fra" | "fre" => "fr",
            "deu" | "ger" => "de",
            "spa" => "es",
            "por" => "pt",
            "rus" => "ru",
            "ita" => "it",
            "nld" | "dut" => "nl",
            "tur" => "tr",
            "vie" => "vi",
            "ind" => "id",
            "tha" => "th",
            "ell" | "gre" => "el",
            "heb" => "he",
            "ukr" => "uk",
            "pol" => "pl",
            "ces" | "cze" => "cs",
            "swe" => "sv",
            "ron" | "rum" => "ro",
            "hun" => "hu",
            "fas" | "per" => "fa",
            "mar" => "mr",
            "guj" => "gu",
            "pan" => "pa",
            "sin" => "si",
            "khm" => "km",
            "lao" => "lo",
            "mya" | "bur" => "my",
            "amh" => "am",
            "kat" | "geo" => "ka",
            "hye" | "arm" => "hy",
            _ => code,
        }
    }

    let parts: Vec<&str> = lower.split('-').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return "en-US".to_string();
    }
    let base = map_macro(parts[0]);
    if parts.len() >= 2 {
        let region = parts[1];
        if region == "latn" {
            return base.to_string();
        }
        if base == "zh" && matches!(region, "hans" | "cn" | "sg") {
            if region == "cn" && parts.get(2) == Some(&"liaoning") {
                return "zh-CN-liaoning".to_string();
            }
            return format!("{base}-CN");
        }
        if base == "zh" && region == "hk" {
            return "zh-HK".to_string();
        }
        if base == "zh" && matches!(region, "hant" | "tw") {
            return format!("{base}-TW");
        }
        if region.len() == 2 {
            return format!("{base}-{}", region.to_ascii_uppercase());
        }
        return format!("{base}-{region}");
    }
    base.to_string()
}

/// Resolve a language for pronunciation/normalization without ever returning
/// `AUTO` or forcing a generic English branch when the text is non-Latin.
///
/// `explicit` wins when it is a real language. Otherwise the script of `text`
/// is used; `None` means "unknown" so callers can fall back to the voice
/// profile default or leave normalization neutral.
pub fn resolve_pronunciation_language(explicit: Option<&str>, text: &str) -> Option<String> {
    if let Some(lang) = explicit
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"))
    {
        // Legacy profile strings may be display names or aliases;
        // `normalize_language_code` stays lenient and never returns AUTO here.
        return Some(normalize_language_code(lang));
    }
    let script = detect_script_lang(text);
    if !script.is_empty() {
        return Some(normalize_detected_language_code(script));
    }
    None
}

/// Normalize a language code reported by an audio language detector (Whisper
/// returns bare ISO-639-1 codes such as `en`, `ml`, `zh`) into a regional
/// BCP-47 tag that the voice catalog and synthesis routing both understand.
pub fn normalize_detected_language_code(lang: &str) -> String {
    let normalized = normalize_language_code(lang);
    if normalized.contains('-') {
        return normalized;
    }
    let regioned = match normalized.as_str() {
        "en" => "en-US",
        "ml" => "ml-IN",
        "hi" => "hi-IN",
        "ta" => "ta-IN",
        "te" => "te-IN",
        "kn" => "kn-IN",
        "bn" => "bn-IN",
        "mr" => "mr-IN",
        "gu" => "gu-IN",
        "pa" => "pa-IN",
        "ur" => "ur-IN",
        "or" => "or-IN",
        "ne" => "ne-NP",
        "si" => "si-LK",
        "my" => "my-MM",
        "km" => "km-KH",
        "lo" => "lo-LA",
        "ja" => "ja-JP",
        "zh" => "zh-CN",
        "ko" => "ko-KR",
        "mn" => "mn-MN",
        "ar" => "ar-SA",
        "fa" => "fa-IR",
        "de" => "de-DE",
        "fr" => "fr-FR",
        "es" => "es-ES",
        "pt" => "pt-BR",
        "it" => "it-IT",
        "ru" => "ru-RU",
        "nl" => "nl-NL",
        "tr" => "tr-TR",
        "vi" => "vi-VN",
        "id" => "id-ID",
        "th" => "th-TH",
        "el" => "el-GR",
        "he" => "he-IL",
        "uk" => "uk-UA",
        "pl" => "pl-PL",
        "cs" => "cs-CZ",
        "sv" => "sv-SE",
        "ro" => "ro-RO",
        "hu" => "hu-HU",
        "bg" => "bg-BG",
        "hr" => "hr-HR",
        "sr" => "sr-RS",
        "sk" => "sk-SK",
        "sl" => "sl-SI",
        "lt" => "lt-LT",
        "lv" => "lv-LV",
        "et" => "et-EE",
        "is" => "is-IS",
        "da" => "da-DK",
        "fi" => "fi-FI",
        "nb" | "no" => "nb-NO",
        "ca" => "ca-ES",
        "gl" => "gl-ES",
        "eu" => "eu-ES",
        "cy" => "cy-GB",
        "ga" => "ga-IE",
        "af" => "af-ZA",
        "sw" => "sw-KE",
        "zu" => "zu-ZA",
        "ha" => "ha-NG",
        "yo" => "yo-NG",
        "ig" => "ig-NG",
        "so" => "so-SO",
        "kk" => "kk-KZ",
        "uz" => "uz-UZ",
        "az" => "az-AZ",
        "be" => "be-BY",
        "bs" => "bs-BA",
        "fil" => "fil-PH",
        "ht" => "ht-HT",
        "jv" => "jv-ID",
        "ky" => "ky-KG",
        "mk" => "mk-MK",
        "ms" => "ms-MY",
        "mt" => "mt-MT",
        "ps" => "ps-AF",
        "qu" => "qu-PE",
        "sq" => "sq-AL",
        "su" => "su-ID",
        "tk" => "tk-TM",
        "wuu" => "wuu-CN",
        "yue" => "yue-CN",
        "ka" => "ka-GE",
        "hy" => "hy-AM",
        "am" => "am-ET",
        _ => return normalized,
    };
    regioned.to_string()
}

/// Minimum Whisper language-probability accepted before preferring audio
/// detection over transcript-text detection.
pub const MIN_AUDIO_LANGUAGE_PROBABILITY: f32 = 0.5;

pub(super) fn is_plausible_transcript(text: &str) -> bool {
    let cleaned = text.trim();
    cleaned.chars().count() >= 3
        && !cleaned.contains('\u{FFFD}')
        && cleaned.chars().any(|c| c.is_alphanumeric())
}

pub(super) fn resolve_clone_language(
    requested_language: &str,
    audio_detected: Option<(&str, Option<f32>)>,
    transcript: Option<&str>,
) -> (String, &'static str, Option<f32>) {
    let requested = requested_language.trim();
    if !requested.is_empty() && !requested.eq_ignore_ascii_case("AUTO") {
        return (normalize_language_code(requested), "explicit", None);
    }
    if let Some((lang, probability)) = audio_detected {
        let confident = probability
            .map(|p| p >= MIN_AUDIO_LANGUAGE_PROBABILITY)
            .unwrap_or(true);
        let lang = lang.trim();
        if !lang.is_empty() && confident {
            return (
                normalize_detected_language_code(lang),
                "audio-detection",
                probability,
            );
        }
    }
    if let Some(detected) = transcript.and_then(crate::lang_detect::detect_language) {
        return (
            normalize_detected_language_code(detected.code),
            "transcript-detection",
            None,
        );
    }
    ("AUTO".to_string(), "unresolved", None)
}

/// Resolved reference metadata for a clone request: the transcript to store,
/// the profile language, and how each was obtained.
#[derive(Debug, Clone, PartialEq)]
pub struct CloneReferencePrep {
    pub language: String,
    pub language_source: String,
    pub language_probability: Option<f32>,
    pub transcript: Option<String>,
    pub transcript_source: Option<String>,
}

/// Resolve a clone request's profile language and reference transcript.
///
/// For `AUTO` (or empty language), Whisper's direct audio-language detection
/// from the reference clip wins, even when the caller supplied a transcript.
/// If the sidecar is offline or the clip had no confident language detection,
/// fall back to the transcript text detector, then honestly keep `AUTO`.
pub async fn prepare_clone_reference(
    requested_language: &str,
    provided_transcript: Option<&str>,
    audio_base64: Option<&str>,
) -> CloneReferencePrep {
    let requested = requested_language.trim();
    let auto_language = requested.is_empty() || requested.eq_ignore_ascii_case("AUTO");
    let provided = provided_transcript
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    let transcript_was_provided = provided.is_some();
    let mut transcript = provided;
    let mut transcript_source = if transcript_was_provided {
        Some("provided".to_string())
    } else {
        None
    };
    let mut audio_detected: Option<(String, Option<f32>)> = None;

    if let Some(audio) = audio_base64.map(str::trim).filter(|s| !s.is_empty()) {
        if transcript.is_none() || auto_language {
            let hint = if auto_language { None } else { Some(requested) };
            let allow_language_fallback = !auto_language;
            if let Some(result) =
                transcribe_via_sidecar_detailed_with_options(audio, hint, allow_language_fallback)
                    .await
            {
                if auto_language {
                    if let Some(lang) = result
                        .detected_language
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        audio_detected = Some((lang.to_string(), result.language_probability));
                    }
                }
                if transcript.is_none() && result.valid {
                    let cleaned = result.text.trim();
                    if is_plausible_transcript(cleaned) {
                        transcript = Some(cleaned.to_string());
                        transcript_source = Some("auto".to_string());
                    } else if !cleaned.is_empty() {
                        tracing::warn!(
                            transcript = %cleaned,
                            "Discarding implausible auto-transcript for cloned reference audio"
                        );
                    }
                }
            }
        }
    }

    let (language, language_source, language_probability) = resolve_clone_language(
        requested,
        audio_detected
            .as_ref()
            .map(|(lang, prob)| (lang.as_str(), *prob)),
        transcript.as_deref(),
    );
    CloneReferencePrep {
        language,
        language_source: language_source.to_string(),
        language_probability,
        transcript,
        transcript_source,
    }
}

/// Minimum confidence for a Latin-script text detector result to override a
/// mismatched profile language. `lang_detect::detect_language` already returns
/// `None` for ambiguous/short input; this extra floor keeps that contract
/// explicit if its scoring changes.
pub(super) const MIN_TEXT_TARGET_LANGUAGE_CONFIDENCE: f32 = 0.60;

/// Whether `lang` is an exact language ID from the bundled 646-language
/// catalog (case/underscore normalized on lookup).
pub(super) fn is_catalog_language_id(lang: &str) -> bool {
    static CATALOG_IDS: OnceLock<std::collections::HashSet<&'static str>> = OnceLock::new();
    let ids = CATALOG_IDS.get_or_init(|| {
        LANGUAGE_CATALOG_TSV
            .lines()
            .skip(1)
            .filter_map(|line| {
                let id = line.split('\t').next()?.trim();
                if id.is_empty() {
                    None
                } else {
                    Some(id)
                }
            })
            .collect()
    });
    let lower = lang.trim().replace('_', "-").to_ascii_lowercase();
    ids.contains(lower.as_str())
}

/// Normalize a cloned-synthesis target language without collapsing distinct
/// catalog IDs that the generic macro map aliases.
///
/// `normalize_language_code` intentionally maps ISO macrocodes such as `arb`
/// and `no` to BCP-47 bases for Edge-TTS/ASR. OmniVoice, however, has separate
/// catalog entries for Arabic dialects and Norwegian, so collapsing them to
/// `ar`/`nb` makes distinct requests produce identical conditioning. Preserve
/// exact catalog IDs (and catalog base IDs whose macro map would change them)
/// for cloned targets, e.g. `acm` stays `acm`, `no` stays `no`.
pub fn normalize_cloned_target_language(lang: &str) -> String {
    let trimmed = lang.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("AUTO") {
        return "en-US".to_string();
    }
    let lower = trimmed.replace('_', "-").to_ascii_lowercase();
    if is_catalog_language_id(&lower) {
        return lower;
    }
    let normalized = normalize_language_code(trimmed);
    if let Some(primary) = lower.split('-').next() {
        if !primary.is_empty() && is_catalog_language_id(primary) {
            let normalized_base = normalized.split('-').next().unwrap_or("");
            if normalized_base != primary {
                return primary.to_string();
            }
        }
    }
    normalized
}

/// Resolve the target synthesis language for a cloned-voice request.
///
/// Explicit request language wins, then text evidence, then the profile
/// language. A profile language must not override an unmistakable non-Latin
/// script in the text: cloning an English voice and asking it to speak
/// Malayalam/Japanese/Arabic without an explicit `language` must target that
/// script's language, not force English-accented decoding. For Latin-script
/// text, a confident different language also overrides a mismatched profile
/// (for example an English-cloned voice speaking a full German sentence).
/// Matching regional variants are preserved (`en-GB` stays `en-GB` for
/// English text), and short/ambiguous text keeps the profile language. When
/// both are unset/AUTO, infer from the text instead of forcing en-US.
pub(super) fn resolve_cloned_target_language(request: &ClonedSynthesisRequest) -> String {
    let explicit_language = request
        .language
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AUTO"));
    if let Some(lang) = explicit_language {
        return normalize_cloned_target_language(lang);
    }
    let script = detect_script_lang(&request.text);
    let profile_language = request.profile.language.trim();
    if !profile_language.is_empty() && !profile_language.eq_ignore_ascii_case("AUTO") {
        let normalized_profile = normalize_cloned_target_language(profile_language);
        let profile_for_matching = normalize_language_code(profile_language);
        let profile_base = profile_for_matching.split('-').next().unwrap_or("");
        if !script.is_empty() {
            if language_matches_script(profile_base, script) {
                return normalized_profile;
            }
            return normalize_detected_language_code(script);
        }
        // Latin script (or text with no detectable script): let a confident
        // language classifier catch cross-lingual text against a mismatched
        // profile. Same-language text keeps the profile's regional variant.
        if let Some(detected) = crate::lang_detect::detect_language(&request.text) {
            if detected.confidence >= MIN_TEXT_TARGET_LANGUAGE_CONFIDENCE {
                let normalized_detected = normalize_detected_language_code(detected.code);
                let detected_base = normalized_detected.split('-').next().unwrap_or("");
                if !detected_base.is_empty() && detected_base != profile_base {
                    return normalized_detected;
                }
            }
        }
        return normalized_profile;
    }
    if !script.is_empty() {
        return normalize_detected_language_code(script);
    }
    if let Some(detected) = crate::lang_detect::detect_language(&request.text) {
        return normalize_detected_language_code(detected.code);
    }
    "en-US".to_string()
}

/// Whether a language's primary code is normally written in `script`
/// (as returned by [`detect_script_lang`]). Used to decide if a stored voice
/// profile language actually suits the requested text.
pub(super) fn language_matches_script(language_base: &str, script: &str) -> bool {
    match script {
        "ml" => matches!(language_base, "ml"),
        // Devanagari is shared by Hindi, Marathi, Nepali, Sanskrit, etc.
        "hi" => matches!(language_base, "hi" | "mr" | "ne" | "sa"),
        "ta" => matches!(language_base, "ta"),
        "te" => matches!(language_base, "te"),
        "kn" => matches!(language_base, "kn"),
        // Assamese uses the Bengali script.
        "bn" => matches!(language_base, "bn" | "as"),
        "gu" => matches!(language_base, "gu"),
        "pa" => matches!(language_base, "pa"),
        "or" => matches!(language_base, "or"),
        // Arabic script is shared by Arabic, Persian, Urdu, Pashto, Sindhi, Kurdish.
        "ar" => matches!(language_base, "ar" | "fa" | "ur" | "ps" | "sd" | "ku"),
        "ja" => matches!(language_base, "ja"),
        "zh" => matches!(language_base, "zh"),
        "ko" => matches!(language_base, "ko"),
        "si" => matches!(language_base, "si"),
        "km" => matches!(language_base, "km"),
        "lo" => matches!(language_base, "lo"),
        "my" => matches!(language_base, "my"),
        // Cyrillic script is shared across Slavic and Turkic languages.
        "ru" => matches!(
            language_base,
            "ru" | "uk" | "be" | "bg" | "sr" | "mk" | "kk" | "ky" | "tg" | "mn" | "ba" | "tt"
        ),
        "el" => matches!(language_base, "el"),
        "he" => matches!(language_base, "he" | "yi"),
        "th" => matches!(language_base, "th"),
        "ka" => matches!(language_base, "ka"),
        "hy" => matches!(language_base, "hy"),
        "am" => matches!(language_base, "am" | "ti"),
        _ => true,
    }
}

/// Detect which Unicode script block dominates the text.
/// Returns a BCP-47 script-based language code or empty string if Latin/unknown.
pub fn detect_script_lang(text: &str) -> &'static str {
    let mut counts = [0u32; 24];
    // 0=ml, 1=hi, 2=ta, 3=te, 4=kn, 5=bn, 6=gu, 7=pa,
    // 8=ar, 9=ja, 10=zh, 11=ko, 12=si, 13=km, 14=lo, 15=my,
    // 16=ru(Cyrillic), 17=el(Greek), 18=he(Hebrew), 19=th(Thai),
    // 20=ka(Georgian), 21=hy(Armenian), 22=am(Ethiopic), 23=or(Odia)
    for c in text.chars() {
        let cp = c as u32;
        match cp {
            0x0D00..=0x0D7F => counts[0] += 1,
            0x0900..=0x097F => counts[1] += 1,
            0x0B80..=0x0BFF => counts[2] += 1,
            0x0C00..=0x0C7F => counts[3] += 1,
            0x0C80..=0x0CFF => counts[4] += 1,
            0x0980..=0x09FF => counts[5] += 1,
            0x0A80..=0x0AFF => counts[6] += 1,
            0x0A00..=0x0A7F => counts[7] += 1,
            0x0600..=0x06FF | 0x0750..=0x077F | 0xFB50..=0xFDFF => counts[8] += 1,
            0x3040..=0x30FF | 0x31F0..=0x31FF => counts[9] += 1,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF => counts[10] += 1,
            0xAC00..=0xD7A3 | 0x1100..=0x11FF => counts[11] += 1,
            0x0D80..=0x0DFF => counts[12] += 1,
            0x1780..=0x17FF => counts[13] += 1,
            0x0E80..=0x0EFF => counts[14] += 1,
            0x1000..=0x109F => counts[15] += 1,
            0x0400..=0x04FF => counts[16] += 1,
            0x0370..=0x03FF => counts[17] += 1,
            0x0590..=0x05FF => counts[18] += 1,
            0x0E00..=0x0E7F => counts[19] += 1,
            0x10A0..=0x10FF => counts[20] += 1,
            0x0530..=0x058F => counts[21] += 1,
            0x1200..=0x137F => counts[22] += 1,
            0x0B00..=0x0B7F => counts[23] += 1,
            _ => {}
        }
    }
    let max_idx = counts
        .iter()
        .enumerate()
        .max_by_key(|(_, &v)| v)
        .map(|(i, _)| i)
        .unwrap_or(0);
    if counts[max_idx] == 0 {
        return "";
    }
    match max_idx {
        0 => "ml",
        1 => "hi",
        2 => "ta",
        3 => "te",
        4 => "kn",
        5 => "bn",
        6 => "gu",
        7 => "pa",
        8 => "ar",
        9 => "ja",
        10 => "zh",
        11 => "ko",
        12 => "si",
        13 => "km",
        14 => "lo",
        15 => "my",
        16 => "ru",
        17 => "el",
        18 => "he",
        19 => "th",
        20 => "ka",
        21 => "hy",
        22 => "am",
        23 => "or",
        _ => "",
    }
}

pub(super) fn resolve_cloned_profile_gender(
    explicit: Option<&Gender>,
    f0_mean_hz: Option<f32>,
) -> Gender {
    match explicit {
        Some(Gender::Male) => Gender::Male,
        Some(Gender::Female) => Gender::Female,
        Some(Gender::Neutral) | None => match f0_mean_hz {
            Some(f0) if f0 > 0.0 && f0 < 165.0 => Gender::Male,
            _ => Gender::Female,
        },
    }
}

/// Resolve the best-matching Edge-TTS base voice for a given speaker gender + language tag.
///
/// Resolution priority:
/// 1. Script detection from text (non-Latin scripts only).
/// 2. Exact BCP-47 locale match in `EDGE_TTS_LANG_TABLE` (e.g. `en-GB`).
/// 3. Language-prefix match (e.g. `ar-` matches `ar-SA` as first entry).
/// 4. English fallback.
pub fn resolve_cross_lingual_base_voice(
    gender: Option<&Gender>,
    text: &str,
    profile_lang: &str,
) -> &'static str {
    let is_male = matches!(gender, Some(Gender::Male));
    let pick = |male: &'static str, female: &'static str| {
        if is_male {
            male
        } else {
            female
        }
    };

    // 1. Script detection — non-Latin scripts short-circuit the profile tag entirely.
    //    e.g. Malayalam text with profile_lang="en-US" must still return an ml-* voice.
    let script_lang = if !text.trim().is_empty() {
        detect_script_lang(text)
    } else {
        ""
    };

    if !script_lang.is_empty() {
        // Script was detected: search by script prefix first.
        let script_prefix = script_lang.split('-').next().unwrap_or(script_lang);
        for &(bcp47, male, female) in EDGE_TTS_LANG_TABLE {
            if bcp47.starts_with(script_prefix) {
                return pick(male, female);
            }
        }
    }

    let normalized = normalize_language_code(profile_lang);
    let prefix = normalized.split('-').next().unwrap_or(&normalized);

    // Edge-TTS Malayalam voices glitch badly on pure Latin/English text, so route
    // Latin-only text targeted at a Malayalam profile through Indian-English voices.
    if prefix.eq_ignore_ascii_case("ml") && text.chars().any(|c| c.is_ascii_alphabetic()) {
        return pick("en-IN-PrabhatNeural", "en-IN-NeerjaNeural");
    }

    // 2. Exact locale match (e.g. "en-GB", "fr-CA", "pt-BR", "pt-PT") — only reached for Latin/undetected scripts.
    for &(bcp47, male, female) in EDGE_TTS_LANG_TABLE {
        if profile_lang.eq_ignore_ascii_case(bcp47) || normalized.eq_ignore_ascii_case(bcp47) {
            return pick(male, female);
        }
    }

    // 3. Language-prefix match on normalized language code (e.g. "arb"->"ar" matches "ar-SA")
    for &(bcp47, male, female) in EDGE_TTS_LANG_TABLE {
        if bcp47.starts_with(prefix) && !prefix.is_empty() {
            return pick(male, female);
        }
    }

    // 4. English fallback
    pick("en-US-GuyNeural", "en-US-AriaNeural")
}
