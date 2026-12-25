/**
 * VoxForge Language Detector
 * Real-time script & dialect detection with support for:
 * - Native Indic scripts (Malayalam, Hindi, Tamil, Telugu, Kannada, Bengali, Marathi, Gujarati, Urdu, Punjabi)
 * - Romanized Indic Dialects (Manglish, Hinglish, Tanglish, Kanglish, Tenglish)
 * - World languages (English, Spanish, French, German, Japanese, Chinese)
 */

import languages646Raw from '../constants/languages646.json';

export interface DetectedLanguage {
  code: string;
  name: string;
  flag: string;
  isRomanizedDialect: boolean;
  nativeTargetCode?: string;
  suggestedVoiceId?: string;
  confidence: number;
  sampleKeywordsFound?: string[];
}

export interface LanguageOption {
  code: string;
  name: string;
  flag: string;
  nativeScript?: string;
  isRomanized?: boolean;
}

export const SUPPORTED_LANGUAGES: LanguageOption[] = [
  { code: 'AUTO', name: 'Auto-Detect Language', flag: '🌐' },

  // ── Indian Scripts & Romanized Dialects ───────────────────────────────
  { code: 'ml-Latn', name: 'Manglish (Malayalam Romanized)', flag: '🌴', isRomanized: true },
  { code: 'ml-IN',   name: 'Malayalam (മലയാളം)',              flag: '🇮🇳', nativeScript: 'മലയാളം' },
  { code: 'hi-Latn', name: 'Hinglish (Hindi Romanized)',      flag: '🇮🇳', isRomanized: true },
  { code: 'hi-IN',   name: 'Hindi (हिन्दी)',                  flag: '🇮🇳', nativeScript: 'हिन्दी' },
  { code: 'ta-Latn', name: 'Tanglish (Tamil Romanized)',      flag: '🇮🇳', isRomanized: true },
  { code: 'ta-IN',   name: 'Tamil (தமிழ்)',                   flag: '🇮🇳', nativeScript: 'தமிழ்' },
  { code: 'te-IN',   name: 'Telugu (తెలుగు)',                 flag: '🇮🇳', nativeScript: 'తెలుగు' },
  { code: 'kn-IN',   name: 'Kannada (ಕನ್ನಡ)',                 flag: '🇮🇳', nativeScript: 'ಕನ್ನಡ' },
  { code: 'bn-IN',   name: 'Bengali India (বাংলা)',           flag: '🇮🇳', nativeScript: 'বাংলা' },
  { code: 'bn-BD',   name: 'Bengali Bangladesh (বাংলা)',      flag: '🇧🇩', nativeScript: 'বাংলা' },
  { code: 'mr-IN',   name: 'Marathi (मराठी)',                 flag: '🇮🇳', nativeScript: 'मराठी' },
  { code: 'gu-IN',   name: 'Gujarati (ગુજરાતી)',              flag: '🇮🇳', nativeScript: 'ગુજરાતી' },
  { code: 'pa-IN',   name: 'Punjabi India (ਪੰਜਾਬੀ)',          flag: '🇮🇳', nativeScript: 'ਪੰਜਾਬੀ' },
  { code: 'ur-IN',   name: 'Urdu India (اردو)',               flag: '🇮🇳', nativeScript: 'اردو' },
  { code: 'ur-PK',   name: 'Urdu Pakistan (اردو)',            flag: '🇵🇰', nativeScript: 'اردو' },
  { code: 'or-IN',   name: 'Odia (ଓଡ଼ିଆ)',                   flag: '🇮🇳', nativeScript: 'ଓଡ଼ିଆ' },
  { code: 'ne-NP',   name: 'Nepali (नेपाली)',                 flag: '🇳🇵', nativeScript: 'नेपाली' },
  { code: 'si-LK',   name: 'Sinhala (සිංහල)',                 flag: '🇱🇰', nativeScript: 'සිංහල' },
  { code: 'my-MM',   name: 'Burmese (မြန်မာ)',                flag: '🇲🇲', nativeScript: 'မြန်မာ' },
  { code: 'km-KH',   name: 'Khmer (ខ្មែរ)',                   flag: '🇰🇭', nativeScript: 'ខ្មែរ' },
  { code: 'lo-LA',   name: 'Lao (ລາວ)',                       flag: '🇱🇦', nativeScript: 'ລາວ' },

  // ── English variants ───────────────────────────────────────────────────
  { code: 'en-US', name: 'English (US)',           flag: '🇺🇸' },
  { code: 'en-GB', name: 'English (UK)',           flag: '🇬🇧' },
  { code: 'en-AU', name: 'English (Australia)',    flag: '🇦🇺' },
  { code: 'en-CA', name: 'English (Canada)',       flag: '🇨🇦' },
  { code: 'en-NZ', name: 'English (New Zealand)',  flag: '🇳🇿' },
  { code: 'en-IN', name: 'English (India)',        flag: '🇮🇳' },
  { code: 'en-IE', name: 'English (Ireland)',      flag: '🇮🇪' },
  { code: 'en-ZA', name: 'English (South Africa)', flag: '🇿🇦' },
  { code: 'en-SG', name: 'English (Singapore)',   flag: '🇸🇬' },
  { code: 'en-NG', name: 'English (Nigeria)',      flag: '🇳🇬' },
  { code: 'en-KE', name: 'English (Kenya)',        flag: '🇰🇪' },
  { code: 'en-TZ', name: 'English (Tanzania)',     flag: '🇹🇿' },
  { code: 'en-PH', name: 'English (Philippines)',  flag: '🇵🇭' },
  { code: 'en-HK', name: 'English (Hong Kong)',    flag: '🇭🇰' },

  // ── East Asian ─────────────────────────────────────────────────────────
  { code: 'ja-JP',   name: 'Japanese (日本語)',          flag: '🇯🇵', nativeScript: '日本語' },
  { code: 'zh-CN',   name: 'Mandarin (Simplified 中文)',  flag: '🇨🇳', nativeScript: '中文' },
  { code: 'zh-TW',   name: 'Chinese Traditional (繁體)',  flag: '🇹🇼', nativeScript: '繁體中文' },
  { code: 'zh-HK',   name: 'Cantonese HK (粵語)',         flag: '🇭🇰', nativeScript: '粵語' },
  { code: 'ko-KR',   name: 'Korean (한국어)',              flag: '🇰🇷', nativeScript: '한국어' },
  { code: 'mn-MN',   name: 'Mongolian (Монгол)',           flag: '🇲🇳', nativeScript: 'Монгол' },

  // ── Southeast Asian ────────────────────────────────────────────────────
  { code: 'id-ID',   name: 'Indonesian (Bahasa)',   flag: '🇮🇩' },
  { code: 'ms-MY',   name: 'Malay (Bahasa Melayu)', flag: '🇲🇾' },
  { code: 'th-TH',   name: 'Thai (ภาษาไทย)',         flag: '🇹🇭', nativeScript: 'ภาษาไทย' },
  { code: 'vi-VN',   name: 'Vietnamese (Tiếng Việt)', flag: '🇻🇳' },
  { code: 'fil-PH',  name: 'Filipino (Tagalog)',     flag: '🇵🇭' },

  // ── Middle East & North Africa ─────────────────────────────────────────
  { code: 'ar-SA',   name: 'Arabic (Saudi العربية)',   flag: '🇸🇦', nativeScript: 'العربية' },
  { code: 'ar-EG',   name: 'Arabic (Egypt)',           flag: '🇪🇬', nativeScript: 'العربية' },
  { code: 'ar-AE',   name: 'Arabic (UAE)',             flag: '🇦🇪', nativeScript: 'العربية' },
  { code: 'ar-MA',   name: 'Arabic (Morocco)',         flag: '🇲🇦', nativeScript: 'العربية' },
  { code: 'fa-IR',   name: 'Persian / Farsi (فارسی)',  flag: '🇮🇷', nativeScript: 'فارسی' },
  { code: 'he-IL',   name: 'Hebrew (עברית)',           flag: '🇮🇱', nativeScript: 'עברית' },
  { code: 'tr-TR',   name: 'Turkish (Türkçe)',         flag: '🇹🇷' },

  // ── Western Europe ─────────────────────────────────────────────────────
  { code: 'de-DE',   name: 'German (Deutsch)',         flag: '🇩🇪' },
  { code: 'de-AT',   name: 'German (Austria)',         flag: '🇦🇹' },
  { code: 'de-CH',   name: 'German (Switzerland)',     flag: '🇨🇭' },
  { code: 'fr-FR',   name: 'French (Français)',        flag: '🇫🇷' },
  { code: 'fr-BE',   name: 'French (Belgium)',         flag: '🇧🇪' },
  { code: 'fr-CA',   name: 'French (Canada)',          flag: '🇨🇦' },
  { code: 'es-ES',   name: 'Spanish (España)',         flag: '🇪🇸' },
  { code: 'es-MX',   name: 'Spanish (Mexico)',         flag: '🇲🇽' },
  { code: 'es-AR',   name: 'Spanish (Argentina)',      flag: '🇦🇷' },
  { code: 'es-CO',   name: 'Spanish (Colombia)',       flag: '🇨🇴' },
  { code: 'es-US',   name: 'Spanish (US)',             flag: '🇺🇸' },
  { code: 'pt-BR',   name: 'Portuguese (Brasil)',      flag: '🇧🇷' },
  { code: 'pt-PT',   name: 'Portuguese (Portugal)',    flag: '🇵🇹' },
  { code: 'it-IT',   name: 'Italian (Italiano)',       flag: '🇮🇹' },
  { code: 'nl-NL',   name: 'Dutch (Nederlands)',       flag: '🇳🇱' },
  { code: 'nl-BE',   name: 'Dutch (Belgium)',          flag: '🇧🇪' },
  { code: 'sv-SE',   name: 'Swedish (Svenska)',        flag: '🇸🇪' },
  { code: 'nb-NO',   name: 'Norwegian (Norsk)',        flag: '🇳🇴' },
  { code: 'da-DK',   name: 'Danish (Dansk)',           flag: '🇩🇰' },
  { code: 'fi-FI',   name: 'Finnish (Suomi)',          flag: '🇫🇮' },
  { code: 'pl-PL',   name: 'Polish (Polski)',          flag: '🇵🇱' },
  { code: 'cs-CZ',   name: 'Czech (Čeština)',          flag: '🇨🇿' },
  { code: 'sk-SK',   name: 'Slovak (Slovenčina)',      flag: '🇸🇰' },
  { code: 'hu-HU',   name: 'Hungarian (Magyar)',       flag: '🇭🇺' },
  { code: 'ro-RO',   name: 'Romanian (Română)',        flag: '🇷🇴' },
  { code: 'bg-BG',   name: 'Bulgarian (Български)',    flag: '🇧🇬', nativeScript: 'Български' },
  { code: 'hr-HR',   name: 'Croatian (Hrvatski)',      flag: '🇭🇷' },
  { code: 'sl-SI',   name: 'Slovenian (Slovenščina)',  flag: '🇸🇮' },
  { code: 'sr-RS',   name: 'Serbian (Српски)',         flag: '🇷🇸', nativeScript: 'Српски' },
  { code: 'bs-BA',   name: 'Bosnian (Bosanski)',       flag: '🇧🇦' },
  { code: 'mk-MK',   name: 'Macedonian (Македонски)',  flag: '🇲🇰', nativeScript: 'Македонски' },
  { code: 'sq-AL',   name: 'Albanian (Shqip)',         flag: '🇦🇱' },
  { code: 'mt-MT',   name: 'Maltese (Malti)',          flag: '🇲🇹' },
  { code: 'is-IS',   name: 'Icelandic (Íslenska)',     flag: '🇮🇸' },
  { code: 'lv-LV',   name: 'Latvian (Latviešu)',       flag: '🇱🇻' },
  { code: 'lt-LT',   name: 'Lithuanian (Lietuvių)',    flag: '🇱🇹' },
  { code: 'et-EE',   name: 'Estonian (Eesti)',         flag: '🇪🇪' },
  { code: 'ga-IE',   name: 'Irish Gaelic (Gaeilge)',   flag: '🇮🇪' },
  { code: 'cy-GB',   name: 'Welsh (Cymraeg)',          flag: '🏴󠁧󠁢󠁷󠁬󠁳󠁿' },
  { code: 'ca-ES',   name: 'Catalan (Català)',         flag: '🏳️' },
  { code: 'gl-ES',   name: 'Galician (Galego)',        flag: '🏳️' },
  { code: 'eu-ES',   name: 'Basque (Euskara)',         flag: '🏳️' },

  // ── Eastern Europe / Central Asia ─────────────────────────────────────
  { code: 'ru-RU',   name: 'Russian (Русский)',        flag: '🇷🇺', nativeScript: 'Русский' },
  { code: 'uk-UA',   name: 'Ukrainian (Українська)',   flag: '🇺🇦', nativeScript: 'Українська' },
  { code: 'be-BY',   name: 'Belarusian (Беларуская)',  flag: '🇧🇾', nativeScript: 'Беларуская' },
  { code: 'kk-KZ',   name: 'Kazakh (Қазақша)',         flag: '🇰🇿', nativeScript: 'Қазақша' },
  { code: 'uz-UZ',   name: 'Uzbek (Oʻzbekcha)',        flag: '🇺🇿' },
  { code: 'ky-KG',   name: 'Kyrgyz (Кыргызча)',        flag: '🇰🇬', nativeScript: 'Кыргызча' },
  { code: 'tk-TM',   name: 'Turkmen (Türkmen)',        flag: '🇹🇲' },
  { code: 'az-AZ',   name: 'Azerbaijani (Azərbaycan)', flag: '🇦🇿' },
  { code: 'ka-GE',   name: 'Georgian (ქართული)',        flag: '🇬🇪', nativeScript: 'ქართული' },
  { code: 'hy-AM',   name: 'Armenian (Հայերեն)',        flag: '🇦🇲', nativeScript: 'Հայերեն' },

  // ── Africa ─────────────────────────────────────────────────────────────
  { code: 'af-ZA',   name: 'Afrikaans',                flag: '🇿🇦' },
  { code: 'sw-KE',   name: 'Swahili (Kenya)',          flag: '🇰🇪' },
  { code: 'sw-TZ',   name: 'Swahili (Tanzania)',       flag: '🇹🇿' },
  { code: 'am-ET',   name: 'Amharic (አማርኛ)',           flag: '🇪🇹', nativeScript: 'አማርኛ' },
  { code: 'so-SO',   name: 'Somali (Soomaali)',        flag: '🇸🇴' },
  { code: 'zu-ZA',   name: 'Zulu (isiZulu)',           flag: '🇿🇦' },
  { code: 'yo-NG',   name: 'Yoruba',                   flag: '🇳🇬' },
  { code: 'ha-NG',   name: 'Hausa',                    flag: '🇳🇬' },
  { code: 'ig-NG',   name: 'Igbo',                     flag: '🇳🇬' },
  { code: 'ps-AF',   name: 'Pashto (پښتو)',            flag: '🇦🇫', nativeScript: 'پښتو' },

  // ── Backend locale sync (present in EDGE_TTS_LANG_TABLE / qwen3/lang.rs) ────
  { code: 'ar-BH',   name: 'Arabic (Bahrain)',           flag: '🇧🇭', nativeScript: 'العربية' },
  { code: 'ar-DZ',   name: 'Arabic (Algeria)',           flag: '🇩🇿', nativeScript: 'العربية' },
  { code: 'ar-IQ',   name: 'Arabic (Iraq)',              flag: '🇮🇶', nativeScript: 'العربية' },
  { code: 'ar-JO',   name: 'Arabic (Jordan)',            flag: '🇯🇴', nativeScript: 'العربية' },
  { code: 'ar-KW',   name: 'Arabic (Kuwait)',            flag: '🇰🇼', nativeScript: 'العربية' },
  { code: 'ar-LB',   name: 'Arabic (Lebanon)',           flag: '🇱🇧', nativeScript: 'العربية' },
  { code: 'ar-LY',   name: 'Arabic (Libya)',             flag: '🇱🇾', nativeScript: 'العربية' },
  { code: 'ar-OM',   name: 'Arabic (Oman)',              flag: '🇴🇲', nativeScript: 'العربية' },
  { code: 'ar-QA',   name: 'Arabic (Qatar)',             flag: '🇶🇦', nativeScript: 'العربية' },
  { code: 'ar-SY',   name: 'Arabic (Syria)',             flag: '🇸🇾', nativeScript: 'العربية' },
  { code: 'ar-TN',   name: 'Arabic (Tunisia)',           flag: '🇹🇳', nativeScript: 'العربية' },
  { code: 'ar-YE',   name: 'Arabic (Yemen)',             flag: '🇾🇪', nativeScript: 'العربية' },
  { code: 'es-BO',   name: 'Spanish (Bolivia)',          flag: '🇧🇴' },
  { code: 'es-CL',   name: 'Spanish (Chile)',            flag: '🇨🇱' },
  { code: 'es-CR',   name: 'Spanish (Costa Rica)',       flag: '🇨🇷' },
  { code: 'es-CU',   name: 'Spanish (Cuba)',             flag: '🇨🇺' },
  { code: 'es-DO',   name: 'Spanish (Dominican Rep.)',   flag: '🇩🇴' },
  { code: 'es-EC',   name: 'Spanish (Ecuador)',          flag: '🇪🇨' },
  { code: 'es-GQ',   name: 'Spanish (Eq. Guinea)',       flag: '🇬🇶' },
  { code: 'es-GT',   name: 'Spanish (Guatemala)',        flag: '🇬🇹' },
  { code: 'es-HN',   name: 'Spanish (Honduras)',         flag: '🇭🇳' },
  { code: 'es-NI',   name: 'Spanish (Nicaragua)',        flag: '🇳🇮' },
  { code: 'es-PA',   name: 'Spanish (Panama)',           flag: '🇵🇦' },
  { code: 'es-PE',   name: 'Spanish (Peru)',             flag: '🇵🇪' },
  { code: 'es-PR',   name: 'Spanish (Puerto Rico)',      flag: '🇵🇷' },
  { code: 'es-PY',   name: 'Spanish (Paraguay)',         flag: '🇵🇾' },
  { code: 'es-SV',   name: 'Spanish (El Salvador)',      flag: '🇸🇻' },
  { code: 'es-UY',   name: 'Spanish (Uruguay)',          flag: '🇺🇾' },
  { code: 'es-VE',   name: 'Spanish (Venezuela)',        flag: '🇻🇪' },
  { code: 'el-GR',   name: 'Greek (Ελληνικά)',           flag: '🇬🇷', nativeScript: 'Ελληνικά' },
  { code: 'fr-CH',   name: 'French (Switzerland)',       flag: '🇨🇭' },
  { code: 'ht-HT',   name: 'Haitian Creole (Kreyòl)',    flag: '🇭🇹' },
  { code: 'jv-ID',   name: 'Javanese (Basa Jawa)',       flag: '🇮🇩' },
  { code: 'mn-CN',   name: 'Mongolian (China)',          flag: '🇨🇳', nativeScript: 'Монгол' },
  { code: 'qu-PE',   name: 'Quechua (Runasimi)',         flag: '🇵🇪' },
  { code: 'su-ID',   name: 'Sundanese (Basa Sunda)',     flag: '🇮🇩' },
  { code: 'wuu-CN',  name: 'Wu Chinese (吴语)',          flag: '🇨🇳', nativeScript: '吴语' },
  { code: 'yue-CN',  name: 'Cantonese (粵語)',           flag: '🇨🇳', nativeScript: '粵語' },
  { code: 'zh-CN-liaoning', name: 'Northeastern Mandarin (东北话)', flag: '🇨🇳', nativeScript: '东北话' },
];

export const ALL_646_LANGUAGES: LanguageOption[] = [
  ...SUPPORTED_LANGUAGES,
  ...languages646Raw
    .filter((l) => {
      // Only hide catalog rows already covered by an Edge locale code
      // (e.g. `nb` -> `nb-NO`). Substring name matching used to drop distinct
      // catalog IDs such as `no` (Norwegian) or `npi` (Nepali) because another
      // locale name merely contained the same substring; `ory` stays distinct
      // from `or-IN` for the same reason.
      const id = l.id.toLowerCase();
      const iso = l.iso.toLowerCase();
      return !SUPPORTED_LANGUAGES.some((s) => {
        const code = s.code.toLowerCase();
        return code === id || code.startsWith(`${id}-`) || code === iso;
      });
    })
    .map((l) => ({
      code: l.id,
      name: `${l.name} (${l.iso.toUpperCase()})`,
      flag: '🌐',
    })),
];

export const REGIONAL_DIALECTS: Record<string, Array<{ code: string; label: string }>> = {
  en: [
    { code: 'en-US', label: 'US' },
    { code: 'en-GB', label: 'UK' },
    { code: 'en-IN', label: 'India' },
    { code: 'en-AU', label: 'Australia' },
  ],
  es: [
    { code: 'es-ES', label: 'Spain' },
    { code: 'es-MX', label: 'Mexico' },
    { code: 'es-AR', label: 'Argentina' },
    { code: 'es-CO', label: 'Colombia' },
  ],
  pt: [
    { code: 'pt-BR', label: 'Brazil' },
    { code: 'pt-PT', label: 'Portugal' },
  ],
  fr: [
    { code: 'fr-FR', label: 'France' },
    { code: 'fr-CA', label: 'Canada' },
  ],
  de: [
    { code: 'de-DE', label: 'Germany' },
    { code: 'de-AT', label: 'Austria' },
    { code: 'de-CH', label: 'Switzerland' },
  ],
  ar: [
    { code: 'ar-SA', label: 'Saudi Arabia' },
    { code: 'ar-EG', label: 'Egypt' },
    { code: 'ar-MA', label: 'Morocco' },
  ],
  zh: [
    { code: 'zh-CN', label: 'Simplified' },
    { code: 'zh-TW', label: 'Traditional' },
    { code: 'zh-HK', label: 'Cantonese' },
  ],
};

const MACRO_ISO_MAP: Record<string, string> = {
  arb: 'ar', arz: 'ar', acm: 'ar', apc: 'ar', ary: 'ar', ajp: 'ar', aeb: 'ar', apd: 'ar',
  cmn: 'zh', zho: 'zh', wuu: 'zh',
  jw: 'jv', jav: 'jv', tl: 'fil', tgl: 'fil',
  no: 'nb', nor: 'nb', nob: 'nb', nno: 'nn', msa: 'ms', zsm: 'ms', sun: 'su',
  mal: 'ml', hin: 'hi', tam: 'ta', tel: 'te', kan: 'kn', ben: 'bn',
  urd: 'ur', npi: 'ne', nep: 'ne', jpn: 'ja', kor: 'ko', fra: 'fr', fre: 'fr',
  deu: 'de', ger: 'de', spa: 'es', por: 'pt', rus: 'ru', ita: 'it', nld: 'nl', dut: 'nl',
  tur: 'tr', vie: 'vi', ind: 'id', tha: 'th', ell: 'el', gre: 'el', heb: 'he',
  ukr: 'uk', pol: 'pl', ces: 'cs', cze: 'cs', swe: 'sv', ron: 'ro', rum: 'ro',
  hun: 'hu', fas: 'fa', per: 'fa', mar: 'mr', guj: 'gu', pan: 'pa',
  sin: 'si', khm: 'km', lao: 'lo', mya: 'my', bur: 'my',
  amh: 'am', kat: 'ka', geo: 'ka', hye: 'hy', arm: 'hy',
};

/**
 * Regional default for a bare language code reported by an audio language
 * detector (e.g. Whisper's "ml" -> "ml-IN"). Mirrors the backend's
 * normalize_detected_language_code so the UI selects the same locale the
 * server would store on the profile.
 */
export const DETECTED_LANGUAGE_REGIONS: Record<string, string> = {
  en: 'en-US',
  ml: 'ml-IN',
  hi: 'hi-IN',
  ta: 'ta-IN',
  te: 'te-IN',
  kn: 'kn-IN',
  bn: 'bn-IN',
  mr: 'mr-IN',
  gu: 'gu-IN',
  pa: 'pa-IN',
  ur: 'ur-IN',
  or: 'or-IN',
  ne: 'ne-NP',
  si: 'si-LK',
  my: 'my-MM',
  km: 'km-KH',
  lo: 'lo-LA',
  ja: 'ja-JP',
  zh: 'zh-CN',
  ko: 'ko-KR',
  mn: 'mn-MN',
  ar: 'ar-SA',
  fa: 'fa-IR',
  de: 'de-DE',
  fr: 'fr-FR',
  es: 'es-ES',
  pt: 'pt-BR',
  it: 'it-IT',
  ru: 'ru-RU',
  nl: 'nl-NL',
  tr: 'tr-TR',
  vi: 'vi-VN',
  id: 'id-ID',
  th: 'th-TH',
  el: 'el-GR',
  he: 'he-IL',
  uk: 'uk-UA',
  pl: 'pl-PL',
  cs: 'cs-CZ',
  sv: 'sv-SE',
  ro: 'ro-RO',
  hu: 'hu-HU',
  bg: 'bg-BG',
  hr: 'hr-HR',
  sr: 'sr-RS',
  sk: 'sk-SK',
  sl: 'sl-SI',
  lt: 'lt-LT',
  lv: 'lv-LV',
  et: 'et-EE',
  is: 'is-IS',
  da: 'da-DK',
  fi: 'fi-FI',
  nb: 'nb-NO',
  no: 'nb-NO',
  ca: 'ca-ES',
  gl: 'gl-ES',
  eu: 'eu-ES',
  cy: 'cy-GB',
  ga: 'ga-IE',
  af: 'af-ZA',
  sw: 'sw-KE',
  zu: 'zu-ZA',
  ha: 'ha-NG',
  yo: 'yo-NG',
  ig: 'ig-NG',
  so: 'so-SO',
  kk: 'kk-KZ',
  uz: 'uz-UZ',
  az: 'az-AZ',
  ka: 'ka-GE',
  hy: 'hy-AM',
  am: 'am-ET',
  be: 'be-BY',
  bs: 'bs-BA',
  fil: 'fil-PH',
  ht: 'ht-HT',
  jv: 'jv-ID',
  ky: 'ky-KG',
  mk: 'mk-MK',
  ms: 'ms-MY',
  mt: 'mt-MT',
  ps: 'ps-AF',
  qu: 'qu-PE',
  sq: 'sq-AL',
  su: 'su-ID',
  tk: 'tk-TM',
  wuu: 'wuu-CN',
  yue: 'yue-CN',
};

const DISPLAY_LANGUAGE_ALIASES: Record<string, string> = {
  'portuguese (brazil)': 'pt-BR',
  'brazilian portuguese': 'pt-BR',
  'portuguese (portugal)': 'pt-PT',
  'european portuguese': 'pt-PT',
  'chinese (simplified)': 'zh-CN',
  'chinese (traditional)': 'zh-TW',
  'chinese (hong kong)': 'zh-HK',
};

export function normalizeLanguageCode(code?: string): string {
  if (!code) return 'AUTO';
  const trimmed = code.trim();
  if (!trimmed || trimmed.toUpperCase() === 'AUTO') return 'AUTO';
  const lower = trimmed.toLowerCase().replaceAll('_', '-');
  if (DISPLAY_LANGUAGE_ALIASES[lower]) return DISPLAY_LANGUAGE_ALIASES[lower];
  if (lower === 'ml-latn') return 'ml';
  if (lower === 'hi-latn') return 'hi';
  if (lower === 'ta-latn') return 'ta';
  const parts = lower.split('-').filter(Boolean);
  if (parts.length === 0) return 'AUTO';
  const base = MACRO_ISO_MAP[parts[0]] || parts[0];
  if (parts.length >= 2) {
    const region = parts[1];
    if (region === 'latn') return base;
    if (base === 'zh' && (region === 'hans' || region === 'cn' || region === 'sg')) {
      if (region === 'cn' && parts[2] === 'liaoning') {
        return 'zh-CN-liaoning';
      }
      return `${base}-CN`;
    }
    if (base === 'zh' && region === 'hk') {
      return 'zh-HK';
    }
    if (base === 'zh' && (region === 'hant' || region === 'tw')) {
      return `${base}-TW`;
    }
    if (region.length === 2) return `${base}-${region.toUpperCase()}`;
    return `${base}-${region}`;
  }
  return base;
}

/** Normalize a detected language code and fill in a regional default when bare. */
export function normalizeDetectedLanguageCode(code?: string | null): string {
  if (!code) return '';
  const normalized = normalizeLanguageCode(code);
  if (normalized === 'AUTO' || normalized.includes('-')) return normalized;
  return DETECTED_LANGUAGE_REGIONS[normalized] || normalized;
}

// Lexicon for Romanized Manglish (Malayalam written in Latin script)
const MANGLISH_KEYWORDS = new Set([
  'adipoli', 'adpoli', 'kidilam', 'machane', 'chunke', 'pwoli', 'sceneanu', 'sceneaanu',
  'enthokke', 'vishesham', 'njan', 'njangal', 'ninte', 'ningal', 'ivide', 'avide', 'evide', 'evideya',
  'poda', 'mone', 'chetta', 'chechi', 'aano', 'undu', 'illa', 'raksha', 'poli', 'valare',
  'nannayi', 'manassilayi', 'engane', 'ippo', 'ippol', 'kollam', 'thanne', 'sathyam', 'pinne',
  'nokku', 'parayu', 'parayam', 'enthaanu', 'entha', 'kidu', 'chumma', 'parayamo',
  'ariyilla', 'sheriyaanu', 'sheriyaa', 'veruthe', 'thante', 'cheyyanam', 'enthoru', 'nalla',
  'kollaam', 'thannathaane', 'kaaryam', 'sukhamano', 'namaskaram', 'oru', 'ithu', 'athu', 'nammude',
  'naale', 'innu', 'innale', 'varumo', 'poyalo', 'kelkkamo', 'setaayi', 'aliya', 'aliyan',
  'dhaivame', 'ente', 'ponno', 'enteponno', 'kollalo', 'polichu'
]);

// Lexicon for Romanized Hinglish (Hindi written in Latin script)
const HINGLISH_KEYWORDS = new Set([
  'bhai', 'kya', 'haal', 'chal', 'ekdum', 'mast', 'achha', 'accha', 'theek', 'shukriya',
  'dhanyawad', 'yaar', 'kaise', 'kahan', 'karo', 'suno', 'dekho', 'kuch', 'nahi', 'nahin',
  'hota', 'samajh', 'gaya', 'chalega', 'bahut', 'badhiya', 'jhakaas', 'arre', 'arey', 'bolo',
  'apna', 'apne', 'kaam', 'karna', 'kardo', 'zara', 'sunao', 'sabko', 'hoga', 'namaste',
  'dost', 'chalo', 'batao', 'sahi', 'hai', 'hain', 'mujhe', 'tumhe', 'humlog', 'aap', 'mera',
  'humara', 'karega', 'khabar', 'paani', 'arrewaah', 'waah'
]);

// Lexicon for Romanized Tanglish (Tamil written in Latin script)
const TANGLISH_KEYWORDS = new Set([
  'machi', 'vanakkam', 'epdi', 'irukka', 'semma', 'vera', 'veralevel', 'nandri',
  'theriyum', 'solla', 'vaanga', 'ponga', 'thalaiva', 'romba', 'illai', 'podu',
  'paravala', 'solunga', 'kudunga', 'nanba', 'nanbi', 'ennada', 'enna', 'inga', 'anga',
  'seri', 'amma', 'appa', 'machan', 'kandippa', 'apdiya', 'kelunga'
]);

// Lexicon for European common words
const SPANISH_KEYWORDS = new Set([
  'hola', 'buenos', 'dias', 'tardes', 'noches', 'gracias', 'por', 'favor', 'amigo', 'como',
  'estas', 'bien', 'donde', 'esta', 'adios', 'hasta', 'luego', 'senor', 'senora',
  'el', 'los', 'las', 'que', 'es', 'un', 'una', 'para', 'con', 'muy', 'pero', 'más',
  'también', 'cuando', 'puede', 'hace', 'todo', 'sin', 'sobre', 'este', 'esta', 'esto'
]);

const FRENCH_KEYWORDS = new Set([
  'bonjour', 'salut', 'merci', 'beaucoup', 'comment', 'allez', 'vous', 'bien', 'oui',
  'non', 's\'il', 'vous', 'plait', 'au', 'revoir', 'monsieur', 'madame',
  'le', 'les', 'et', 'est', 'une', 'des', 'que', 'qui', 'dans', 'pour', 'pas',
  'sur', 'avec', 'plus', 'nous', 'ils', 'elles', 'aux', 'ce', 'cette', 'sont'
]);

const GERMAN_KEYWORDS = new Set([
  'hallo', 'guten', 'tag', 'morgen', 'abend', 'danke', 'bitte', 'wie', 'geht\'s', 'tschuss',
  'auf', 'wiedersehen', 'ja', 'nein', 'freund', 'schon', 'wunderbar',
  'der', 'die', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'mit', 'sich', 'ich',
  'wir', 'sie', 'auch', 'aber', 'wenn', 'noch', 'nur', 'oder', 'den', 'dem', 'hat',
  'haben', 'wird', 'werden', 'dass', 'aus', 'bei', 'jeden', 'mein', 'meine'
]);

// Accented characters that point at one language when several appear. Single
// ambiguous marks (é, è, à, ç) are deliberately absent — they do not separate
// French from Spanish, Portuguese or Italian on their own.
const DIACRITIC_HINTS: Array<[RegExp, string, number]> = [
  [/[ß]/g, 'de-DE', 2],
  [/[ñ¿¡]/g, 'es-ES', 2],
  [/[ãõ]/g, 'pt-BR', 2],
  [/[œêëîïûù]/g, 'fr-FR', 2],
  [/[ășț]/g, 'ro-RO', 2],
  [/[őű]/g, 'hu-HU', 2],
  [/[ğış]/g, 'tr-TR', 2],
  [/[ąćęłńśźż]/g, 'pl-PL', 2],
];

export function detectLanguage(text: string): DetectedLanguage {
  const trimmed = text.trim();
  if (!trimmed) {
    // No input means no evidence: report auto-detect with zero confidence
    // rather than asserting English at full confidence.
    return {
      code: 'AUTO',
      name: 'Auto-detect',
      flag: '🌐',
      isRomanizedDialect: false,
      confidence: 0,
    };
  }

  // 1. Check Native Script Unicode Ranges
  let malayalamChars = 0;
  let devanagariChars = 0;
  let tamilChars = 0;
  let teluguChars = 0;
  let kannadaChars = 0;
  let bengaliChars = 0;
  let gujaratiChars = 0;
  let gurmukhiChars = 0;
  let arabicChars = 0;
  let cjkChars = 0;
  let japaneseChars = 0;
  let koreanChars = 0;
  let cyrillicChars = 0;
  let greekChars = 0;
  let hebrewChars = 0;
  let thaiChars = 0;
  let georgianChars = 0;
  let armenianChars = 0;
  let ethiopicChars = 0;
  let sinhalaChars = 0;
  let khmerChars = 0;
  let laoChars = 0;
  let myanmarChars = 0;
  let odiaChars = 0;
  let urduChars = 0;
  let totalScriptChars = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    // Malayalam: U+0D00 - U+0D7F
    if (code >= 0x0d00 && code <= 0x0d7f) {
      malayalamChars++;
      totalScriptChars++;
    }
    // Devanagari (Hindi, Marathi): U+0900 - U+097F
    else if (code >= 0x0900 && code <= 0x097f) {
      devanagariChars++;
      totalScriptChars++;
    }
    // Odia: U+0B00 - U+0B7F
    else if (code >= 0x0b00 && code <= 0x0b7f) {
      odiaChars++;
      totalScriptChars++;
    }
    // Tamil: U+0B80 - U+0BFF
    else if (code >= 0x0b80 && code <= 0x0bff) {
      tamilChars++;
      totalScriptChars++;
    }
    // Telugu: U+0C00 - U+0C7F
    else if (code >= 0x0c00 && code <= 0x0c7f) {
      teluguChars++;
      totalScriptChars++;
    }
    // Kannada: U+0C80 - U+0CFF
    else if (code >= 0x0c80 && code <= 0x0cff) {
      kannadaChars++;
      totalScriptChars++;
    }
    // Bengali: U+0980 - U+09FF
    else if (code >= 0x0980 && code <= 0x09ff) {
      bengaliChars++;
      totalScriptChars++;
    }
    // Gujarati: U+0A80 - U+0AFF
    else if (code >= 0x0a80 && code <= 0x0aff) {
      gujaratiChars++;
      totalScriptChars++;
    }
    // Gurmukhi (Punjabi): U+0A00 - U+0A7F
    else if (code >= 0x0a00 && code <= 0x0a7f) {
      gurmukhiChars++;
      totalScriptChars++;
    }
    // Arabic / Urdu: U+0600 - U+06FF
    else if (code >= 0x0600 && code <= 0x06ff) {
      arabicChars++;
      totalScriptChars++;
      // Urdu-specific letters (not used by Arabic) to disambiguate the two.
      if (
        code === 0x0679 || code === 0x067e || code === 0x0686 || code === 0x0688 ||
        code === 0x0691 || code === 0x0698 || code === 0x06a9 || code === 0x06af ||
        code === 0x06ba || code === 0x06be || code === 0x06c1 || code === 0x06c2 ||
        code === 0x06c3 || code === 0x06cc || code === 0x06d2
      ) {
        urduChars++;
      }
    }
    // Korean Hangul syllables: U+AC00 - U+D7A3, Hangul Jamo: U+1100 - U+11FF
    else if ((code >= 0xac00 && code <= 0xd7a3) || (code >= 0x1100 && code <= 0x11ff)) {
      koreanChars++;
      totalScriptChars++;
    }
    // Japanese Hiragana & Katakana: U+3040 - U+30FF
    else if ((code >= 0x3040 && code <= 0x309f) || (code >= 0x30a0 && code <= 0x30ff)) {
      japaneseChars++;
      totalScriptChars++;
    }
    // CJK Unified Ideographs: U+4E00 - U+9FFF
    else if (code >= 0x4e00 && code <= 0x9fff) {
      cjkChars++;
      totalScriptChars++;
    }
    // Cyrillic: U+0400 - U+04FF
    else if (code >= 0x0400 && code <= 0x04ff) {
      cyrillicChars++;
      totalScriptChars++;
    }
    // Greek: U+0370 - U+03FF
    else if (code >= 0x0370 && code <= 0x03ff) {
      greekChars++;
      totalScriptChars++;
    }
    // Hebrew: U+0590 - U+05FF
    else if (code >= 0x0590 && code <= 0x05ff) {
      hebrewChars++;
      totalScriptChars++;
    }
    // Thai: U+0E00 - U+0E7F
    else if (code >= 0x0e00 && code <= 0x0e7f) {
      thaiChars++;
      totalScriptChars++;
    }
    // Georgian: U+10A0 - U+10FF
    else if (code >= 0x10a0 && code <= 0x10ff) {
      georgianChars++;
      totalScriptChars++;
    }
    // Armenian: U+0530 - U+058F
    else if (code >= 0x0530 && code <= 0x058f) {
      armenianChars++;
      totalScriptChars++;
    }
    // Ethiopic (Amharic): U+1200 - U+137F
    else if (code >= 0x1200 && code <= 0x137f) {
      ethiopicChars++;
      totalScriptChars++;
    }
    // Sinhala: U+0D80 - U+0DFF
    else if (code >= 0x0d80 && code <= 0x0dff) {
      sinhalaChars++;
      totalScriptChars++;
    }
    // Khmer: U+1780 - U+17FF
    else if (code >= 0x1780 && code <= 0x17ff) {
      khmerChars++;
      totalScriptChars++;
    }
    // Lao: U+0E80 - U+0EFF
    else if (code >= 0x0e80 && code <= 0x0eff) {
      laoChars++;
      totalScriptChars++;
    }
    // Myanmar: U+1000 - U+109F
    else if (code >= 0x1000 && code <= 0x109f) {
      myanmarChars++;
      totalScriptChars++;
    }
  }

  // Native Script Matches (dominant count)
  if (malayalamChars >= 2 || (malayalamChars > 0 && totalScriptChars === malayalamChars)) {
    return {
      code: 'ml-IN',
      name: 'Malayalam (മലയാളം)',
      flag: '🇮🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'ml-IN-SobhanaNeural',
      confidence: Math.min(1.0, 0.7 + (malayalamChars / trimmed.length) * 0.3),
    };
  }

  if (tamilChars >= 2 || (tamilChars > 0 && totalScriptChars === tamilChars)) {
    return {
      code: 'ta-IN',
      name: 'Tamil (தமிழ்)',
      flag: '🇮🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'ta-IN-PallaviNeural',
      confidence: Math.min(1.0, 0.7 + (tamilChars / trimmed.length) * 0.3),
    };
  }

  if (teluguChars >= 2 || (teluguChars > 0 && totalScriptChars === teluguChars)) {
    return {
      code: 'te-IN',
      name: 'Telugu (తెలుగు)',
      flag: '🇮🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'te-IN-ShrutiNeural',
      confidence: Math.min(1.0, 0.7 + (teluguChars / trimmed.length) * 0.3),
    };
  }

  if (kannadaChars >= 2 || (kannadaChars > 0 && totalScriptChars === kannadaChars)) {
    return {
      code: 'kn-IN',
      name: 'Kannada (ಕನ್ನಡ)',
      flag: '🇮🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'kn-IN-SapnaNeural',
      confidence: Math.min(1.0, 0.7 + (kannadaChars / trimmed.length) * 0.3),
    };
  }

  if (devanagariChars >= 2 || (devanagariChars > 0 && totalScriptChars === devanagariChars)) {
    return {
      code: 'hi-IN',
      name: 'Hindi (हिन्दी)',
      flag: '🇮🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'hi-IN-SwaraNeural',
      confidence: Math.min(1.0, 0.7 + (devanagariChars / trimmed.length) * 0.3),
    };
  }

  if (bengaliChars >= 2 || (bengaliChars > 0 && totalScriptChars === bengaliChars)) {
    return {
      code: 'bn-IN',
      name: 'Bengali (বাংলা)',
      flag: '🇮🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'bn-IN-TanishaaNeural',
      confidence: Math.min(1.0, 0.7 + (bengaliChars / trimmed.length) * 0.3),
    };
  }

  if (gujaratiChars >= 2 || (gujaratiChars > 0 && totalScriptChars === gujaratiChars)) {
    return {
      code: 'gu-IN',
      name: 'Gujarati (ગુજરાતી)',
      flag: '🇮🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'gu-IN-DhwaniNeural',
      confidence: Math.min(1.0, 0.7 + (gujaratiChars / trimmed.length) * 0.3),
    };
  }

  if (gurmukhiChars >= 2 || (gurmukhiChars > 0 && totalScriptChars === gurmukhiChars)) {
    return {
      code: 'pa-IN',
      name: 'Punjabi (ਪੰਜਾਬੀ)',
      flag: '🇮🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'hi-IN-SwaraNeural',
      confidence: Math.min(1.0, 0.7 + (gurmukhiChars / trimmed.length) * 0.3),
    };
  }

  if (odiaChars >= 2 || (odiaChars > 0 && totalScriptChars === odiaChars)) {
    return {
      code: 'or-IN',
      name: 'Odia (ଓଡ଼ିଆ)',
      flag: '🇮🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'or-IN-SubhasiniNeural',
      confidence: Math.min(1.0, 0.7 + (odiaChars / trimmed.length) * 0.3),
    };
  }

  if (koreanChars >= 1) {
    return {
      code: 'ko-KR',
      name: 'Korean (한국어)',
      flag: '🇰🇷',
      isRomanizedDialect: false,
      suggestedVoiceId: 'ko-KR-SunHiNeural',
      confidence: Math.min(1.0, 0.7 + (koreanChars / trimmed.length) * 0.3),
    };
  }

  if (arabicChars >= 2 || (arabicChars > 0 && totalScriptChars === arabicChars)) {
    // Distinguish Arabic (ar-SA) from Urdu (ur-IN) based on context — default to Arabic
    // since we now surface ar-SA in the language selector
    if (urduChars >= 1) {
      return {
        code: 'ur-IN',
        name: 'Urdu (اردو)',
        flag: '🇮🇳',
        isRomanizedDialect: false,
        suggestedVoiceId: 'ur-IN-GulNeural',
        confidence: Math.min(1.0, 0.7 + (arabicChars / trimmed.length) * 0.3),
      };
    }
    return {
      code: 'ar-SA',
      name: 'Arabic (العربية)',
      flag: '🇸🇦',
      isRomanizedDialect: false,
      suggestedVoiceId: 'ar-SA-ZariyahNeural',
      confidence: Math.min(1.0, 0.7 + (arabicChars / trimmed.length) * 0.3),
    };
  }

  if (japaneseChars >= 1) {
    return {
      code: 'ja-JP',
      name: 'Japanese (日本語)',
      flag: '🇯🇵',
      isRomanizedDialect: false,
      suggestedVoiceId: 'ja-JP-NanamiNeural',
      confidence: 0.95,
    };
  }

  if (cjkChars >= 2) {
    return {
      code: 'zh-CN',
      name: 'Mandarin Chinese (中文)',
      flag: '🇨🇳',
      isRomanizedDialect: false,
      suggestedVoiceId: 'zh-CN-XiaoxiaoNeural',
      confidence: 0.95,
    };
  }

  const expandedScripts: Array<[number, string, string, string, string]> = [
    [cyrillicChars, 'ru-RU', 'Russian (Русский)', '🇷🇺', 'ru-RU-SvetlanaNeural'],
    [greekChars, 'el-GR', 'Greek (Ελληνικά)', '🇬🇷', 'el-GR-AthinaNeural'],
    [hebrewChars, 'he-IL', 'Hebrew (עברית)', '🇮🇱', 'he-IL-HilaNeural'],
    [thaiChars, 'th-TH', 'Thai (ไทย)', '🇹🇭', 'th-TH-PremwadeeNeural'],
    [georgianChars, 'ka-GE', 'Georgian (ქართული)', '🇬🇪', 'ka-GE-EkaNeural'],
    [armenianChars, 'hy-AM', 'Armenian (Հայերեն)', '🇦🇲', 'hy-AM-AnahitNeural'],
    [ethiopicChars, 'am-ET', 'Amharic (አማርኛ)', '🇪🇹', 'am-ET-MekdesNeural'],
    [sinhalaChars, 'si-LK', 'Sinhala (සිංහල)', '🇱🇰', 'si-LK-ThiliniNeural'],
    [khmerChars, 'km-KH', 'Khmer (ខ្មែរ)', '🇰🇭', 'km-KH-SreymomNeural'],
    [laoChars, 'lo-LA', 'Lao (ລາວ)', '🇱🇦', 'lo-LA-KeomanyNeural'],
    [myanmarChars, 'my-MM', 'Burmese (မြန်မာ)', '🇲🇲', 'my-MM-NilarNeural'],
  ];
  for (const [count, code, name, flag, suggestedVoiceId] of expandedScripts) {
    if (count >= 2 || (count > 0 && totalScriptChars === count)) {
      return {
        code,
        name,
        flag,
        isRomanizedDialect: false,
        suggestedVoiceId,
        confidence: Math.min(1.0, 0.7 + (count / trimmed.length) * 0.3),
      };
    }
  }

  // 2. Latin Script: Check for Romanized Indic Dialects (Manglish, Hinglish, Tanglish)
  const words = trimmed
    .toLowerCase()
    .replace(/[^\w\s']/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1);

  const COMMON_ENGLISH_WORDS = new Set([
    'the', 'be', 'to', 'of', 'and', 'a', 'in', 'that', 'have', 'i', 'it', 'for', 'not', 'on', 'with',
    'he', 'as', 'you', 'do', 'at', 'this', 'but', 'his', 'by', 'from', 'they', 'we', 'say', 'her', 'she',
    'or', 'an', 'will', 'my', 'one', 'all', 'would', 'there', 'their', 'what', 'so', 'up', 'out', 'if',
    'about', 'who', 'get', 'which', 'go', 'me', 'when', 'make', 'can', 'like', 'time', 'no', 'just', 'him',
    'know', 'take', 'people', 'into', 'year', 'your', 'good', 'some', 'could', 'them', 'see', 'other',
    'than', 'then', 'now', 'look', 'only', 'come', 'its', 'over', 'think', 'also', 'back', 'after', 'use',
    'two', 'how', 'our', 'work', 'first', 'well', 'way', 'even', 'new', 'want', 'because', 'any', 'these',
    'give', 'day', 'most', 'us', 'room', 'morning', 'sun', 'transforms', 'golden', 'paradise', 'whispered',
    'wonder', 'voice', 'eyes', 'watched', 'play', 'light', 'old', 'wooden', 'floorboards', 'sound', 'acoustic',
    'waves', 'travel', 'earth', 'density', 'normal', 'audio', 'test', 'sample', 'speech', 'speech-to-speech',
    'human', 'neural', 'quality', 'system', 'check', 'model', 'file', 'read', 'write', 'fast', 'faster',
    'rate', 'between', 'through', 'where', 'each', 'does', 'such', 'much', 'before', 'must', 'both', 'still',
    'here', 'there', 'why', 'should', 'again', 'off', 'went', 'never', 'found', 'thought', 'might', 'under',
    'always', 'something', 'without', 'place', 'different', 'around', 'small', 'every', 'great', 'tell', 'large',
    'water', 'long', 'very', 'another', 'world', 'high', 'last', 'start', 'run', 'number', 'part', 'little'
  ]);

  const matchedManglish: string[] = [];
  const matchedHinglish: string[] = [];
  const matchedTanglish: string[] = [];
  const matchedSpanish: string[] = [];
  const matchedFrench: string[] = [];
  const matchedGerman: string[] = [];
  let matchedEnglishCount = 0;

  for (const word of words) {
    if (COMMON_ENGLISH_WORDS.has(word)) matchedEnglishCount++;
    if (MANGLISH_KEYWORDS.has(word)) matchedManglish.push(word);
    if (HINGLISH_KEYWORDS.has(word)) matchedHinglish.push(word);
    if (TANGLISH_KEYWORDS.has(word)) matchedTanglish.push(word);
    if (SPANISH_KEYWORDS.has(word)) matchedSpanish.push(word);
    if (FRENCH_KEYWORDS.has(word)) matchedFrench.push(word);
    if (GERMAN_KEYWORDS.has(word)) matchedGerman.push(word);
  }

  // If text has English words and English count is higher or equal to dialect hits, retain English
  const totalDialectMatches = matchedHinglish.length + matchedManglish.length + matchedTanglish.length;
  const isPredominantlyEnglish = matchedEnglishCount > 0 && matchedEnglishCount >= totalDialectMatches;

  // Dialect detection requires at least 2 distinct keywords for 3+ word text, or >= 50% dialect ratio
  const minDialectThreshold = words.length >= 3 ? 2 : 1;

  // Manglish Detection
  if (!isPredominantlyEnglish && matchedManglish.length >= minDialectThreshold && matchedManglish.length >= matchedHinglish.length && matchedManglish.length >= matchedTanglish.length) {
    const confidence = Math.min(0.98, 0.65 + matchedManglish.length * 0.12);
    return {
      code: 'ml-Latn',
      name: 'Manglish (Malayalam Romanized)',
      flag: '🌴',
      isRomanizedDialect: true,
      nativeTargetCode: 'ml-IN',
      suggestedVoiceId: 'ml-IN-SobhanaNeural',
      confidence,
      sampleKeywordsFound: matchedManglish,
    };
  }

  // Hinglish Detection
  if (!isPredominantlyEnglish && matchedHinglish.length >= minDialectThreshold && matchedHinglish.length >= matchedTanglish.length) {
    const confidence = Math.min(0.98, 0.65 + matchedHinglish.length * 0.12);
    return {
      code: 'hi-Latn',
      name: 'Hinglish (Hindi Romanized)',
      flag: '🇮🇳',
      isRomanizedDialect: true,
      nativeTargetCode: 'hi-IN',
      suggestedVoiceId: 'hi-IN-SwaraNeural',
      confidence,
      sampleKeywordsFound: matchedHinglish,
    };
  }

  // Tanglish Detection
  if (!isPredominantlyEnglish && matchedTanglish.length >= minDialectThreshold) {
    const confidence = Math.min(0.98, 0.65 + matchedTanglish.length * 0.12);
    return {
      code: 'ta-Latn',
      name: 'Tanglish (Tamil Romanized)',
      flag: '🇮🇳',
      isRomanizedDialect: true,
      nativeTargetCode: 'ta-IN',
      suggestedVoiceId: 'ta-IN-PallaviNeural',
      confidence,
      sampleKeywordsFound: matchedTanglish,
    };
  }

  // European languages check
  if (matchedSpanish.length >= 2) {
    return {
      code: 'es-ES',
      name: 'Spanish (Español)',
      flag: '🇪🇸',
      isRomanizedDialect: false,
      suggestedVoiceId: 'es-ES-AlvaroNeural',
      confidence: 0.85,
    };
  }

  if (matchedFrench.length >= 2) {
    return {
      code: 'fr-FR',
      name: 'French (Français)',
      flag: '🇫🇷',
      isRomanizedDialect: false,
      suggestedVoiceId: 'fr-FR-DeniseNeural',
      confidence: 0.85,
    };
  }

  if (matchedGerman.length >= 2) {
    return {
      code: 'de-DE',
      name: 'German (Deutsch)',
      flag: '🇩🇪',
      isRomanizedDialect: false,
      suggestedVoiceId: 'de-DE-TanjaNeural',
      confidence: 0.85,
    };
  }

  // Accent evidence breaks the tie when the word lists do not.
  for (const [pattern, code, threshold] of DIACRITIC_HINTS) {
    const hits = (trimmed.match(pattern) || []).length;
    if (hits >= threshold) {
      const preset: Record<string, { name: string; flag: string; suggestedVoiceId: string }> = {
        'de-DE': { name: 'German (Deutsch)', flag: '🇩🇪', suggestedVoiceId: 'de-DE-TanjaNeural' },
        'es-ES': { name: 'Spanish (Español)', flag: '🇪🇸', suggestedVoiceId: 'es-ES-AlvaroNeural' },
        'pt-BR': { name: 'Portuguese (Brasil)', flag: '🇧🇷', suggestedVoiceId: 'pt-BR-FranciscaNeural' },
        'fr-FR': { name: 'French (Français)', flag: '🇫🇷', suggestedVoiceId: 'fr-FR-DeniseNeural' },
        'ro-RO': { name: 'Romanian (Română)', flag: '🇷🇴', suggestedVoiceId: 'ro-RO-AlinaNeural' },
        'hu-HU': { name: 'Hungarian (Magyar)', flag: '🇭🇺', suggestedVoiceId: 'hu-HU-NoemiNeural' },
        'tr-TR': { name: 'Turkish (Türkçe)', flag: '🇹🇷', suggestedVoiceId: 'tr-TR-EmelNeural' },
        'pl-PL': { name: 'Polish (Polski)', flag: '🇵🇱', suggestedVoiceId: 'pl-PL-ZofiaNeural' },
      };
      const meta = preset[code];
      if (meta) {
        return {
          code,
          name: meta.name,
          flag: meta.flag,
          isRomanizedDialect: false,
          suggestedVoiceId: meta.suggestedVoiceId,
          confidence: 0.8,
        };
      }
    }
  }

  // Default Latin: English
  return {
    code: 'en-US',
    name: 'English (US)',
    flag: '🇺🇸',
    isRomanizedDialect: false,
    suggestedVoiceId: 'en-US-AriaNeural',
    confidence: 0.9,
  };
}

export const DEFAULT_ENGLISH_SAMPLE_PROMPT =
  '"Do you see how the morning sun transforms the room into a golden paradise?" he whispered with wonder in his voice as his eyes watched the play of light on the old wooden floorboards.';

export const NATIVE_LANGUAGE_SAMPLES: Record<string, string> = {
  en: DEFAULT_ENGLISH_SAMPLE_PROMPT,
  'en-gb':
    'Good morning from London. Notice how naturally clear consonants and balanced studio cadence bring long-form narration to life.',
  'en-in':
    'Welcome to VoxForge Studio. Our neural synthesis engine renders crisp, warm, and natural Indian English cadence for low-latency local playback.',
  'en-au':
    'G’day! Welcome to the studio — notice how relaxed inflection and clear acoustics keep conversational narration easy to follow.',
  ml: 'പ്രഭാതവെയിലിൽ തിളങ്ങുന്ന മുറിയിലേക്ക് നോക്കി അവൻ സന്തോഷത്തോടെ പറഞ്ഞു, ഈ ശബ്ദം വളരെ വ്യക്തവും സ്വാഭാവികവുമാണ്.',
  hi: 'सुबह की सुनहरी धूप में कमरे की खूबसूरती देखकर उसने मुस्कुराते हुए कहा, यह आवाज़ बिल्कुल स्वाभाविक और स्पष्ट लग रही है।',
  ta: 'காலை இளவெயில் அறையைப் பொன்னிறமாக்கும் அழகைப் பார்த்து, இந்தக் குரல் மிகவும் இயல்பாகவும் தெளிவாகவும் ஒலிக்கிறது என்று அவர் கூறினார்.',
  te: 'ఉదయపు లేత ఎండలో గదిని చూసి ఆనందంతో చిరునవ్వు నవ్వుతూ, ఈ స్వరం ఎంతో స్పష్టంగా మరియు సహజంగా వినిపిస్తోందని అన్నారు.',
  kn: 'ಮುಂಜಾನೆಯ ಹೊಂಬಿಸಿಲಿನಲ್ಲಿ ಕೋಣೆಯ ಸೌಂದರ್ಯವನ್ನು ನೋಡಿ ಸಂತೋಷದಿಂದ, ಈ ಧ್ವನಿ ತುಂಬಾ ಸ್ಪಷ್ಟ ಮತ್ತು ಸಹಜವಾಗಿ ಕೇಳುತ್ತಿದೆ ಎಂದು ಹೇಳಿದರು.',
  bn: 'সকালের সোনালি রোদে ঘরের সৌন্দর্য দেখে সে মুগ্ধ হয়ে বলল, এই কণ্ঠস্বর একদম স্বাভাবিক এবং স্পষ্ট শোনাচ্ছে।',
  mr: 'सकाळच्या कोवळ्या उन्हात खोलीचे सौंदर्य पाहून तो आनंदाने म्हणाला, हा आवाज खूप स्पष्ट आणि नैसर्गिक वाटतो आहे.',
  gu: 'સવારના સોનેરી તડકામાં ઓરડાની સુંદરતા જોઈને તેણે ખુશીથી કહ્યું, આ અવાજ ખૂબ જ સ્પષ્ટ અને સ્વાભાવિક લાગે છે.',
  pa: 'ਸਵੇਰ ਦੀ ਸੁਨਹਿਰੀ ਧੁੱਪ ਵਿੱਚ ਕਮਰੇ ਦੀ ਸੁੰਦਰਤਾ ਵੇਖ ਕੇ ਉਸ ਨੇ ਖੁਸ਼ੀ ਨਾਲ ਕਿਹਾ, ਇਹ ਆਵਾਜ਼ ਬਿਲਕੁਲ ਸਾਫ਼ ਅਤੇ ਕੁਦਰਤੀ ਲੱਗ ਰਹੀ ਹੈ।',
  ur: 'صبح کی سنہری دھوپ میں کمرے کی خوبصورتی دیکھ کر اس نے مسکراتے ہوئے کہا، یہ آواز بالکل واضح اور فطری لگ رہی ہے۔',
  ar: 'صباح الخير! استمع كيف يمزج هذا المحرك العصبي بين وضوح المخارج العربية والانسيابية الطبيعية في الأداء الصوتي.',
  'zh-hk': '早晨！你而家聽到嘅係自然流暢嘅香港廣東話語音合成，無論係日常對話定係專業旁白都非常清晰動聽。',
  yue: '早晨！你而家聽到嘅係自然流暢嘅香港廣東話語音合成，無論係日常對話定係專業旁白都非常清晰動聽。',
  zh: '清晨的阳光洒满工作室，每一个字句的停顿、语气与呼吸都显得格外自然清晰，仿佛真人在轻声讲述故事。',
  ja: '朝の柔らかな光が差し込むスタジオで、自然な抑揚とクリアな発音で日本語のナレーションをお届けします。',
  ko: '맑은 아침 햇살이 비추는 스튜디오에서, 자연스러운 억양과 선명한 발음으로 한국어 음성을 들려드립니다.',
  fr: 'Bonjour et bienvenue au studio. Écoutez la fluidité naturelle de l’intonation française et la clarté de chaque phrase.',
  de: 'Guten Morgen im Studio. Hören Sie, wie natürlich Sprachrhythmus, Betonung und klare Artikulation im Deutschen zusammenwirken.',
  es: 'Buenos días desde el estudio. Escucha la naturalidad en cada pausa, el ritmo expresivo y la claridad de la voz en español.',
  it: 'Buongiorno dallo studio di registrazione. Ascolta come l’intonazione naturale e le pause curate rendano la voce viva e autentica.',
  pt: 'Bom dia do estúdio. Ouça como o ritmo natural, a entonação suave e a clareza tornam a narração em português fluida e envolvente.',
  ru: 'Доброе утро из студии. Обратите внимание, как естественно звучат интонации, паузы и чистота русской речи.',
  tr: 'Stüdyodan günaydın. Doğal vurgu, akıcı nefes aralıkları ve net telaffuzla Türkçe seslendirmenin kalitesini dinleyin.',
  vi: 'Chào buổi sáng từ phòng thu. Hãy lắng nghe giọng nói tiếng Việt tự nhiên, rõ ràng với nhịp điệu truyền cảm.',
  th: 'สวัสดีตอนเช้าจากสตูดิโอ ลองฟังเสียงสังเคราะห์ภาษาไทยที่เป็นธรรมชาติและคมชัดในทุกจังหวะการพูด',
  id: 'Selamat pagi dari studio. Dengarkan bagaimana intonasi yang hangat dan artikulasi yang jernih membuat narasi terdengar sangat alami.',
  nl: 'Goedemorgen vanuit de studio. Hoor hoe natuurlijke intonatie en heldere uitspraak elke Nederlandse zin tot leven brengen.',
  pl: 'Dzień dobry ze studia. Posłuchaj, jak naturalna intonacja i wyraźna artykulacja brzmią w języku polskim.',
};

const ALL_BUILTIN_SAMPLES_SET = new Set<string>(
  Object.values(NATIVE_LANGUAGE_SAMPLES).map((s) => s.trim())
);

export function getSamplePromptForLanguage(langCode?: string): string {
  const raw = (langCode || 'en-US').trim().toLowerCase();
  if (!raw || raw === 'auto') return DEFAULT_ENGLISH_SAMPLE_PROMPT;
  if (NATIVE_LANGUAGE_SAMPLES[raw]) return NATIVE_LANGUAGE_SAMPLES[raw];
  if (raw.startsWith('zh-hk') || raw.startsWith('yue')) return NATIVE_LANGUAGE_SAMPLES['zh-hk'];
  const base = raw.split('-')[0];
  return NATIVE_LANGUAGE_SAMPLES[base] || DEFAULT_ENGLISH_SAMPLE_PROMPT;
}

export function isBuiltInSamplePrompt(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return ALL_BUILTIN_SAMPLES_SET.has(trimmed);
}
