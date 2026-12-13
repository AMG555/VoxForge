//! W3C Pronunciation Lexicon Specification (PLS) import/export.
//!
//! PLS is the standard XML format used by speech engines (Microsoft SAPI, IBM,
//! Nuance) and by external lexicons such as medical or brand-name dictionaries.
//! VoxForge stores its runtime overrides as plain `term -> replacement` pairs,
//! so this module bridges the two directions:
//!
//! * [`parse_pls`] — extract `<lexeme>` entries from a PLS document. The
//!   `<grapheme>` becomes the matched term; `<alias>` (a respelling) is
//!   preferred, falling back to `<phoneme>` when no alias is present.
//! * [`to_pls`] — serialize the current dictionary back into a PLS document so
//!   users can share or back up their lexicon.
//!
//! The parser is intentionally tolerant and dependency-free so it works on the
//! zero-Python Rust core: it ignores unknown elements, accepts namespace
//! prefixes (`<pls:lexeme>`), decodes XML entities, and never panics on
//! malformed input (errors are returned as `Err(String)`).

use crate::DictionaryEntry;

/// Maximum accepted lexicon document size (bytes). Lexicons are text; a 4 MiB
/// cap comfortably fits large medical/brand dictionaries while bounding memory.
pub const MAX_LEXICON_BYTES: usize = 4 * 1024 * 1024;

/// Format identifier accepted by the import/export endpoints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LexiconFormat {
    Pls,
    Json,
}

impl LexiconFormat {
    /// Parse a user-supplied format string (`pls`, `xml`, `json`, …).
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "pls" | "xml" | "" => Ok(LexiconFormat::Pls),
            "json" => Ok(LexiconFormat::Json),
            other => Err(format!(
                "Unsupported lexicon format '{other}'. Allowed: pls, json."
            )),
        }
    }

    /// Canonical lowercase name.
    pub fn as_str(self) -> &'static str {
        match self {
            LexiconFormat::Pls => "pls",
            LexiconFormat::Json => "json",
        }
    }

    /// MIME type for the exported document.
    pub fn mime_type(self) -> &'static str {
        match self {
            LexiconFormat::Pls => "application/pls+xml; charset=utf-8",
            LexiconFormat::Json => "application/json; charset=utf-8",
        }
    }
}

/// Parse a PLS (or bare-lexeme XML) document into dictionary entries.
///
/// Returns `Err` only for structurally unusable input (oversized, or no usable
/// lexeme at all). Individual lexemes missing a grapheme or a pronunciation are
/// skipped rather than failing the whole file.
pub fn parse_pls(xml: &str) -> Result<Vec<DictionaryEntry>, String> {
    if xml.len() > MAX_LEXICON_BYTES {
        return Err(format!(
            "PLS document too large ({} bytes, max {MAX_LEXICON_BYTES})",
            xml.len()
        ));
    }
    if find_open_tag(xml, "lexeme").is_none() {
        return Err("No <lexeme> elements found in document".to_string());
    }

    let mut entries: Vec<DictionaryEntry> = Vec::new();
    let mut rest = xml;
    while let Some(start) = find_open_tag(rest, "lexeme") {
        // Advance past the `<lexeme ...>` opening tag.
        let after_open = match rest[start..].find('>') {
            Some(offset) => &rest[start + offset + 1..],
            None => break,
        };
        let (block, remainder) = match split_at_close_tag(after_open, "lexeme") {
            Some(pair) => pair,
            None => break, // Unterminated lexeme: stop scanning.
        };
        rest = remainder;

        let grapheme = extract_tag_text(block, "grapheme");
        let replacement =
            extract_tag_text(block, "alias").or_else(|| extract_tag_text(block, "phoneme"));

        if let (Some(term), Some(replacement)) = (grapheme, replacement) {
            let term = term.trim().to_string();
            let replacement = replacement.trim().to_string();
            if !term.is_empty() && !replacement.is_empty() {
                let note = extract_tag_text(block, "example")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                entries.push(DictionaryEntry {
                    term,
                    replacement,
                    note,
                });
            }
        }
    }

    if entries.is_empty() {
        return Err("Document contained no usable <lexeme> entries".to_string());
    }
    Ok(entries)
}

/// Serialize dictionary entries to a PLS document for the given language tag.
///
/// `lang` is emitted as `xml:lang` on the `<lexicon>` root (e.g. `en-US`).
pub fn to_pls(entries: &[DictionaryEntry], lang: &str) -> String {
    let lang = if lang.trim().is_empty() {
        "en-US"
    } else {
        lang.trim()
    };
    let mut out = String::with_capacity(entries.len() * 96 + 256);
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str("<lexicon version=\"1.0\" ");
    out.push_str("xmlns=\"http://www.w3.org/2005/01/pronunciation-lexicon\" ");
    out.push_str("xml:lang=\"");
    out.push_str(&escape_xml(lang));
    out.push_str("\" alphabet=\"ipa\">\n");
    for entry in entries {
        out.push_str("  <lexeme>\n    <grapheme>");
        out.push_str(&escape_xml(&entry.term));
        out.push_str("</grapheme>\n    <alias>");
        out.push_str(&escape_xml(&entry.replacement));
        out.push_str("</alias>\n");
        if let Some(note) = entry.note.as_deref().filter(|n| !n.trim().is_empty()) {
            out.push_str("    <example>");
            out.push_str(&escape_xml(note));
            out.push_str("</example>\n");
        }
        out.push_str("  </lexeme>\n");
    }
    out.push_str("</lexicon>\n");
    out
}

/// Parse a JSON lexicon document: either a bare array of entries or an object
/// with an `entries` array. Accepts `term`/`grapheme` and
/// `replacement`/`alias`/`phoneme` keys.
pub fn parse_json(content: &str) -> Result<Vec<DictionaryEntry>, String> {
    if content.len() > MAX_LEXICON_BYTES {
        return Err(format!(
            "Lexicon document too large ({} bytes, max {MAX_LEXICON_BYTES})",
            content.len()
        ));
    }
    let value: serde_json::Value =
        serde_json::from_str(content).map_err(|e| format!("Invalid JSON lexicon: {e}"))?;
    let array = match &value {
        serde_json::Value::Array(items) => items.clone(),
        serde_json::Value::Object(map) => map
            .get("entries")
            .and_then(|v| v.as_array())
            .cloned()
            .ok_or_else(|| "JSON object must contain an 'entries' array".to_string())?,
        _ => return Err("JSON lexicon must be an array or an object".to_string()),
    };

    let mut entries = Vec::with_capacity(array.len());
    for item in &array {
        let term = item
            .get("term")
            .or_else(|| item.get("grapheme"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let replacement = item
            .get("replacement")
            .or_else(|| item.get("alias"))
            .or_else(|| item.get("phoneme"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if term.is_empty() || replacement.is_empty() {
            continue;
        }
        let note = item
            .get("note")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        entries.push(DictionaryEntry {
            term: term.to_string(),
            replacement: replacement.to_string(),
            note,
        });
    }
    if entries.is_empty() {
        return Err("JSON lexicon contained no usable entries".to_string());
    }
    Ok(entries)
}

/// True when the byte at `i` can continue a namespace prefix or tag name.
fn is_name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

/// Offset of an opening `<tag` (optionally namespace-prefixed) in `haystack`.
///
/// Matches `<lexeme`, `<pls:lexeme`, and `<lexeme>` but not `<lexemeOther`.
/// Case-insensitive; scans bytes once so it stays linear on large inputs.
fn find_open_tag(haystack: &str, tag: &str) -> Option<usize> {
    let bytes = haystack.as_bytes();
    let needle = tag.as_bytes();
    let mut i = 0;
    while i + 1 + needle.len() <= bytes.len() {
        if bytes[i] == b'<' {
            let mut j = i + 1;
            let mut k = j;
            while k < bytes.len() && is_name_byte(bytes[k]) {
                k += 1;
            }
            if k < bytes.len() && bytes[k] == b':' {
                j = k + 1;
            }
            if j + needle.len() <= bytes.len()
                && bytes[j..j + needle.len()].eq_ignore_ascii_case(needle)
            {
                let after = j + needle.len();
                match bytes.get(after) {
                    Some(b'>') | Some(b'/') => return Some(i),
                    Some(c) if c.is_ascii_whitespace() => return Some(i),
                    _ => {}
                }
            }
        }
        i += 1;
    }
    None
}

/// Offset of a closing `</tag` (optionally namespace-prefixed) in `haystack`.
fn find_close_tag_pos(haystack: &str, tag: &str) -> Option<usize> {
    let bytes = haystack.as_bytes();
    let needle = tag.as_bytes();
    let mut i = 0;
    while i + 2 + needle.len() <= bytes.len() {
        if bytes[i] == b'<' && bytes[i + 1] == b'/' {
            let mut j = i + 2;
            let mut k = j;
            while k < bytes.len() && is_name_byte(bytes[k]) {
                k += 1;
            }
            if k < bytes.len() && bytes[k] == b':' {
                j = k + 1;
            }
            if j + needle.len() <= bytes.len()
                && bytes[j..j + needle.len()].eq_ignore_ascii_case(needle)
            {
                let after = j + needle.len();
                match bytes.get(after) {
                    Some(b'>') => return Some(i),
                    Some(c) if c.is_ascii_whitespace() => return Some(i),
                    _ => {}
                }
            }
        }
        i += 1;
    }
    None
}

/// Split `body` at the matching close tag: returns (inner, remainder).
fn split_at_close_tag<'a>(body: &'a str, tag: &str) -> Option<(&'a str, &'a str)> {
    let close = find_close_tag_pos(body, tag)?;
    let inner = &body[..close];
    let after = &body[close..];
    let end = after.find('>')?;
    Some((inner, &after[end + 1..]))
}

/// Extract the first `<tag ...>text</tag>` value within `block`, decoding
/// entities and stripping nested markup. Returns `None` when absent/empty.
fn extract_tag_text(block: &str, tag: &str) -> Option<String> {
    let start = find_open_tag(block, tag)?;
    let gt = start + block[start..].find('>')?;
    if block[start..gt].trim_end().ends_with("/>") {
        return None; // Self-closing tag carries no text.
    }
    let inner_start = gt + 1;
    let close = find_close_tag_pos(&block[inner_start..], tag)?;
    let raw = &block[inner_start..inner_start + close];
    let text = decode_entities(&strip_markup(raw));
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Remove any nested XML tags (e.g. `<phoneme>` inside a grapheme) from text.
fn strip_markup(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for c in text.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}

/// Decode the five predefined XML entities plus numeric character references.
fn decode_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < text.len() {
        if bytes[i] == b'&' {
            if let Some(semi) = text[i..].find(';').map(|o| i + o) {
                if let Some(replacement) = decode_entity(&text[i + 1..semi]) {
                    out.push_str(&replacement);
                    i = semi + 1;
                    continue;
                }
            }
        }
        let ch = text[i..].chars().next().unwrap_or('\u{FFFD}');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Resolve a single entity body (`amp`, `#39`, `#x27`, …).
fn decode_entity(entity: &str) -> Option<String> {
    match entity {
        "amp" => Some("&".to_string()),
        "lt" => Some("<".to_string()),
        "gt" => Some(">".to_string()),
        "quot" => Some("\"".to_string()),
        "apos" => Some("'".to_string()),
        _ => {
            let code = entity.strip_prefix('#')?;
            let value = if let Some(hex) = code.strip_prefix(['x', 'X']) {
                u32::from_str_radix(hex, 16).ok()?
            } else {
                code.parse::<u32>().ok()?
            };
            char::from_u32(value).map(|c| c.to_string())
        }
    }
}

/// Escape `&`, `<`, `>`, `"`, `'` for inclusion in XML text/attributes.
fn escape_xml(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(term: &str, replacement: &str) -> DictionaryEntry {
        DictionaryEntry {
            term: term.to_string(),
            replacement: replacement.to_string(),
            note: None,
        }
    }

    #[test]
    fn parses_alias_lexemes() {
        let xml = r#"<?xml version="1.0"?>
<lexicon version="1.0" xml:lang="en-US">
  <lexeme>
    <grapheme>SQL</grapheme>
    <alias>sequel</alias>
  </lexeme>
  <lexeme>
    <grapheme>VoxForge</grapheme>
    <alias>Vox Forge</alias>
  </lexeme>
</lexicon>"#;
        let entries = parse_pls(xml).expect("parse ok");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0], entry("SQL", "sequel"));
        assert_eq!(entries[1], entry("VoxForge", "Vox Forge"));
    }

    #[test]
    fn falls_back_to_phoneme_when_no_alias() {
        let xml = "<lexicon><lexeme><grapheme>nginx</grapheme><phoneme>engine X</phoneme></lexeme></lexicon>";
        let entries = parse_pls(xml).expect("parse ok");
        assert_eq!(entries, vec![entry("nginx", "engine X")]);
    }

    #[test]
    fn prefers_alias_over_phoneme() {
        let xml = "<lexicon><lexeme><grapheme>GIF</grapheme><phoneme>dʒ ɪ f</phoneme><alias>jif</alias></lexeme></lexicon>";
        let entries = parse_pls(xml).expect("parse ok");
        assert_eq!(entries, vec![entry("GIF", "jif")]);
    }

    #[test]
    fn skips_lexemes_missing_parts() {
        let xml = "<lexicon><lexeme><grapheme>ok</grapheme><alias>okay</alias></lexeme><lexeme><grapheme>lonely</grapheme></lexeme><lexeme><alias>no grapheme</alias></lexeme></lexicon>";
        let entries = parse_pls(xml).expect("parse ok");
        assert_eq!(entries, vec![entry("ok", "okay")]);
    }

    #[test]
    fn decodes_entities() {
        let xml = "<lexicon><lexeme><grapheme>A&amp;B</grapheme><alias>and&#39; co</alias></lexeme></lexicon>";
        let entries = parse_pls(xml).expect("parse ok");
        assert_eq!(entries, vec![entry("A&B", "and' co")]);
    }

    #[test]
    fn handles_namespaced_tags() {
        let xml = r#"<pls:lexicon><pls:lexeme><pls:grapheme>H2O</pls:grapheme><pls:alias>water</pls:alias></pls:lexeme></pls:lexicon>"#;
        let entries = parse_pls(xml).expect("parse ok");
        assert_eq!(entries, vec![entry("H2O", "water")]);
    }

    #[test]
    fn rejects_documents_without_lexemes() {
        assert!(parse_pls("<root></root>").is_err());
        assert!(parse_pls("").is_err());
    }

    #[test]
    fn roundtrips_through_export_and_import() {
        let entries = vec![entry("SQL", "sequel"), entry("R&D", "R and D")];
        let pls = to_pls(&entries, "en-GB");
        assert!(pls.contains("xml:lang=\"en-GB\""));
        assert!(pls.contains("R&amp;D"));
        let parsed = parse_pls(&pls).expect("reparse ok");
        assert_eq!(parsed, entries);
    }

    #[test]
    fn parses_json_array_and_object() {
        let arr = r#"[{"term":"SQL","replacement":"sequel"}]"#;
        assert_eq!(parse_json(arr).unwrap(), vec![entry("SQL", "sequel")]);
        let obj = r#"{"entries":[{"term":"GIF","replacement":"jif","note":"acronym"}]}"#;
        let parsed = parse_json(obj).unwrap();
        assert_eq!(parsed[0].term, "GIF");
        assert_eq!(parsed[0].note.as_deref(), Some("acronym"));
    }

    #[test]
    fn json_rejects_unusable_payloads() {
        assert!(parse_json("not json").is_err());
        assert!(parse_json("[{\"term\":\"x\"}]").is_err());
    }

    #[test]
    fn format_parsing_is_case_insensitive() {
        assert_eq!(LexiconFormat::parse("PLS").unwrap(), LexiconFormat::Pls);
        assert_eq!(LexiconFormat::parse("json").unwrap(), LexiconFormat::Json);
        assert!(LexiconFormat::parse("yaml").is_err());
    }
}
