use std::f32::consts::PI;

/// Paralinguistic emotion expression tags supported in text inputs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParalinguisticTag {
    Laugh,
    Chuckle,
    Gasp,
    Breath,
    Sigh,
    Cough,
    Sniff,
    Groan,
    ClearThroat,
    PauseMs(u32),
}

/// Segment in a parsed paralinguistic script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParalinguisticSegment {
    Text(String),
    /// Text authored inside a `[whisper]…[/whisper]` span. Synthesized normally,
    /// then colourised with the whisper delivery style.
    Whisper(String),
    Emotion(ParalinguisticTag),
}

/// Collapse whitespace and lowercase the inside of a bracketed cue token.
fn normalize_tag_inner(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Parse the value after `pause:` into milliseconds (clamped to 10 s).
fn parse_pause_ms(param: &str) -> Option<u32> {
    let param = param.trim();
    let (num_part, unit) = if let Some(rest) = param.strip_suffix("ms") {
        (rest.trim(), 1.0f32)
    } else if let Some(rest) = param.strip_suffix('s') {
        (rest.trim(), 1000.0f32)
    } else {
        (param, 1.0f32)
    };
    let value: f32 = num_part.parse().ok()?;
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    Some((value * unit).round().min(10_000.0) as u32)
}

fn parse_pause_tag(tag_str: &str) -> Option<u32> {
    let rest = tag_str.strip_prefix("pause")?.trim_start();
    let rest = rest.strip_prefix(':')?.trim();
    parse_pause_ms(rest)
}

fn is_recognized_tag_inner(inner: &str) -> bool {
    matches!(inner, "whisper" | "whispered" | "/whisper" | "/whispered")
        || parse_tag(inner).is_some()
}

/// Check if text contains any recognized paralinguistic bracket tags.
///
/// Matching is token-based (not substring-based), so unknown bracket tokens
/// such as `[laughing]`, `[pause:bad]`, or `[whisperer]` are treated as
/// literal text rather than triggering cue processing.
pub fn has_paralinguistic_tags(input: &str) -> bool {
    let mut cursor = 0usize;
    while let Some(open_rel) = input[cursor..].find('[') {
        let open = cursor + open_rel;
        let Some(close_rel) = input[open + 1..].find(']') else {
            break;
        };
        let close = open + 1 + close_rel;
        let inner = normalize_tag_inner(&input[open + 1..close]);
        if is_recognized_tag_inner(&inner) {
            return true;
        }
        cursor = close + 1;
    }
    false
}

/// Apply the whisper delivery style to a span of synthesized speech.
///
/// Uses the same instruct-driven modulation targets as `instruct: "whisper"`
/// so inline `[whisper]` spans match the request-level whisper directive.
pub fn apply_whisper_style(pcm: &mut [i16], sample_rate: u32) {
    crate::dsp::ModulationTransfer::apply(pcm, sample_rate, None, Some("whisper soft"));
}

/// Return the speakable text with recognized paralinguistic markup removed.
///
/// Engines that cannot interpret `[laugh]`, `[whisper]`, `[pause:...]` markup
/// (Edge-TTS, F5-TTS, Chatterbox, Piper, ...) must synthesize this clean text
/// instead of reading the bracketed tokens aloud. Unknown bracketed text is
/// preserved verbatim because it may be a pronunciation override.
pub fn strip_paralinguistic_tags(input: &str) -> String {
    if !has_paralinguistic_tags(input) {
        return input.trim().to_string();
    }
    fn push_piece(out: &mut String, piece: &str) {
        let normalized = piece.split_whitespace().collect::<Vec<_>>().join(" ");
        if normalized.is_empty() {
            return;
        }
        if !out.is_empty() {
            let first = normalized.chars().next().unwrap_or(' ');
            let last = out.chars().last().unwrap_or(' ');
            let attaches_to_previous = matches!(
                first,
                ',' | '.' | '!' | '?' | ';' | ':' | ')' | ']' | '}' | '%' | '…'
            );
            let attaches_to_next = matches!(last, '(' | '[' | '{');
            if !attaches_to_previous && !attaches_to_next && !out.ends_with(' ') {
                out.push(' ');
            }
        }
        out.push_str(&normalized);
    }

    let mut out = String::with_capacity(input.len());
    for segment in parse_paralinguistic_text(input) {
        match segment {
            ParalinguisticSegment::Text(text) | ParalinguisticSegment::Whisper(text) => {
                push_piece(&mut out, &text);
            }
            ParalinguisticSegment::Emotion(_) => {}
        }
    }
    out.trim().to_string()
}

/// Splice procedural emotion events and whisper styling into already-synthesized
/// PCM using the markup in `input`.
///
/// Used by engines/paths that receive clean text but still need the non-verbal
/// cues and `[whisper]` delivery spans rendered. Placement is proportional to
/// speakable character counts, matching the cloned local-DSP pipeline. Returns
/// `true` when markup was present and the waveform was updated.
pub fn apply_paralinguistic_effects(pcm: &mut Vec<i16>, sample_rate: u32, input: &str) -> bool {
    if !has_paralinguistic_tags(input) {
        return false;
    }
    let sr = sample_rate.clamp(8_000, 192_000);
    let segments = parse_paralinguistic_text(input);
    // A closing-only tag (e.g. a stray `[/whisper]`) has no audible effect and
    // must not split or replace the already-synthesized waveform.
    let has_audible_effect = segments.iter().any(|segment| {
        matches!(
            segment,
            ParalinguisticSegment::Whisper(_) | ParalinguisticSegment::Emotion(_)
        )
    });
    if !has_audible_effect {
        return false;
    }
    let total_chars: usize = segments
        .iter()
        .filter_map(|s| match s {
            ParalinguisticSegment::Text(t) | ParalinguisticSegment::Whisper(t) => {
                Some(t.chars().count())
            }
            _ => None,
        })
        .sum::<usize>()
        .max(1);
    let pcm_len = pcm.len();
    let mut assembled: Vec<i16> = Vec::with_capacity(pcm_len + sr as usize);
    let mut chars_seen = 0usize;

    for segment in &segments {
        match segment {
            ParalinguisticSegment::Text(text) | ParalinguisticSegment::Whisper(text) => {
                let whispered = matches!(segment, ParalinguisticSegment::Whisper(_));
                let char_count = text.chars().count();
                let start = ((pcm_len as f32 * chars_seen as f32 / total_chars as f32).round()
                    as usize)
                    .min(pcm_len);
                let end = if chars_seen + char_count >= total_chars {
                    pcm_len
                } else {
                    ((pcm_len as f32 * (chars_seen + char_count) as f32 / total_chars as f32)
                        .round() as usize)
                        .min(pcm_len)
                };
                if end > start {
                    let mut span = pcm[start..end].to_vec();
                    if whispered {
                        apply_whisper_style(&mut span, sr);
                    }
                    assembled.extend_from_slice(&span);
                }
                chars_seen += char_count;
            }
            ParalinguisticSegment::Emotion(tag) => {
                let mut event = ParalinguisticSynthesizer::synthesize_event(*tag, sr);
                crate::SoftEnvelope::process(&mut event, sr, 4.0, 8.0);
                assembled.extend_from_slice(&event);
            }
        }
    }

    if assembled.is_empty() && !pcm.is_empty() {
        return false;
    }
    if !assembled.is_empty() {
        crate::BrickwallLimiter::process_sr(&mut assembled, -0.5, sr);
    }
    *pcm = assembled;
    true
}

/// Apply an instruct-driven delivery style (e.g. `"whisper"`, `"urgent"`,
/// `"cheerful"`) to already-synthesized speech.
///
/// Engines with a native cloning/prosody pipeline consume `instruct` themselves.
/// Cloud and other non-clone voices do not, so the route applies the same
/// instruct targets (pitch-span, dynamic contrast, spectral tilt, breathiness)
/// here to keep the studio delivery control meaningful on every engine.
pub fn apply_instruct_style(pcm: &mut [i16], sample_rate: u32, instruct: &str) {
    if instruct.trim().is_empty() {
        return;
    }
    crate::dsp::ModulationTransfer::apply(pcm, sample_rate, None, Some(instruct));
}

/// Parse paralinguistic tags and text into an ordered sequence of segments.
///
/// `[whisper]` (or `[whispered]`) turns the whisper delivery style on for the
/// following text until `[/whisper]` or the end of the input.
pub fn parse_paralinguistic_text(input: &str) -> Vec<ParalinguisticSegment> {
    let mut segments = Vec::new();
    let mut cursor = 0;
    let mut whispered = false;

    while cursor < input.len() {
        if let Some(open_idx) = input[cursor..].find('[') {
            let tag_start = cursor + open_idx;
            if let Some(close_idx) = input[tag_start..].find(']') {
                let tag_end = tag_start + close_idx;
                let text_before = input[cursor..tag_start].trim();
                if !text_before.is_empty() {
                    segments.push(text_segment(text_before, whispered));
                }

                let tag_str = normalize_tag_inner(&input[tag_start + 1..tag_end]);
                match tag_str.as_str() {
                    "whisper" | "whispered" => whispered = true,
                    "/whisper" | "/whispered" => whispered = false,
                    _ => match parse_tag(tag_str.as_str()) {
                        Some(tag) => segments.push(ParalinguisticSegment::Emotion(tag)),
                        // Unrecognized tag: preserve as literal text
                        None => segments.push(text_segment(&input[tag_start..=tag_end], whispered)),
                    },
                }
                cursor = tag_end + 1;
            } else {
                break;
            }
        } else {
            break;
        }
    }

    if cursor < input.len() {
        let remainder = input[cursor..].trim();
        if !remainder.is_empty() {
            segments.push(text_segment(remainder, whispered));
        }
    }

    if segments.is_empty() && !input.trim().is_empty() && !has_paralinguistic_tags(input) {
        segments.push(text_segment(input.trim(), whispered));
    }

    segments
}

/// Wrap `text` as a plain or whisper-styled segment depending on the active flag.
fn text_segment(text: &str, whispered: bool) -> ParalinguisticSegment {
    if whispered {
        ParalinguisticSegment::Whisper(text.to_string())
    } else {
        ParalinguisticSegment::Text(text.to_string())
    }
}

fn parse_tag(tag_str: &str) -> Option<ParalinguisticTag> {
    match tag_str {
        "laugh" | "laughter" => Some(ParalinguisticTag::Laugh),
        "chuckle" => Some(ParalinguisticTag::Chuckle),
        "gasp" => Some(ParalinguisticTag::Gasp),
        "breath" => Some(ParalinguisticTag::Breath),
        "sigh" => Some(ParalinguisticTag::Sigh),
        "cough" => Some(ParalinguisticTag::Cough),
        "sniff" => Some(ParalinguisticTag::Sniff),
        "groan" => Some(ParalinguisticTag::Groan),
        "clear throat" | "clearthroat" => Some(ParalinguisticTag::ClearThroat),
        s if s.starts_with("pause") => parse_pause_tag(s).map(ParalinguisticTag::PauseMs),
        _ => None,
    }
}

/// Procedural acoustic synthesizer for paralinguistic and non-verbal speech events.
pub struct ParalinguisticSynthesizer;

impl ParalinguisticSynthesizer {
    /// Synthesize high-fidelity PCM audio for a paralinguistic emotion event.
    pub fn synthesize_event(tag: ParalinguisticTag, sample_rate: u32) -> Vec<i16> {
        // `sample_rate` comes from decoded media headers and is not validated
        // upstream, so a crafted file could request a multi-gigabyte allocation
        // (or divide by zero) for a single event. Clamp to a sane audio range.
        let sample_rate = sample_rate.clamp(8_000, 192_000);
        match tag {
            ParalinguisticTag::PauseMs(ms) => {
                let duration_s = (ms.min(10_000) as f32) / 1000.0;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                vec![0i16; sample_count]
            }
            ParalinguisticTag::Gasp => {
                // Inhalation breath: 220ms, rising amplitude and rising high-pass cutoff
                let duration_s = 0.22;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                let mut pcm = Vec::with_capacity(sample_count);
                let mut rng = 123456789u32;

                for i in 0..sample_count {
                    let t = i as f32 / sample_count as f32; // 0.0 to 1.0
                                                            // Inhalation envelope: exponential rise, quick release
                    let env = (t * PI * 0.5).sin().powf(2.0) * (1.0 - t).clamp(0.0, 1.0).powf(0.5);
                    // Filtered noise
                    rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
                    let white = ((rng as f32 / 4294967296.0) * 2.0 - 1.0) * 0.7;
                    // Voiced inhalation tone
                    let formant = ((i as f32 / sample_rate as f32) * 650.0 * 2.0 * PI).sin() * 0.3;
                    let sample = ((white + formant) * env * 12000.0) as i16;
                    pcm.push(sample);
                }
                pcm
            }
            ParalinguisticTag::Breath => {
                // Gentle natural inhalation breath: 320ms soft filtered noise
                let duration_s = 0.32;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                let mut pcm = Vec::with_capacity(sample_count);
                let mut rng = 424242421u32;

                for i in 0..sample_count {
                    let t = i as f32 / sample_count as f32;
                    let env = (t * PI).sin().powf(1.5);
                    rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
                    let noise = ((rng as f32 / 4294967296.0) * 2.0 - 1.0) * 0.45;
                    let sample = (noise * env * 6500.0) as i16;
                    pcm.push(sample);
                }
                pcm
            }
            ParalinguisticTag::Sigh => {
                // Exhalation breath: 650ms, gentle attack, exponential decay with warm body
                let duration_s = 0.65;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                let mut pcm = Vec::with_capacity(sample_count);
                let mut rng = 987654321u32;

                for i in 0..sample_count {
                    let t = i as f32 / sample_count as f32;
                    let env = if t < 0.15 {
                        t / 0.15
                    } else {
                        (-3.2 * (t - 0.15)).exp()
                    };
                    rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
                    let breath = ((rng as f32 / 4294967296.0) * 2.0 - 1.0) * 0.5;
                    let low_body =
                        ((i as f32 / sample_rate as f32) * 220.0 * 2.0 * PI).sin() * 0.25;
                    let sample = ((breath + low_body) * env * 9500.0) as i16;
                    pcm.push(sample);
                }
                pcm
            }
            ParalinguisticTag::Chuckle => {
                // 3 gentle rhythmic glottal pulses: 380ms total
                let duration_s = 0.38;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                let mut pcm = Vec::with_capacity(sample_count);

                for i in 0..sample_count {
                    let t = i as f32 / sample_rate as f32;
                    // 3 pulses at ~8Hz
                    let pulse_env = (t * 8.0 * PI).sin().abs().powf(3.0);
                    let decay = (1.0 - (i as f32 / sample_count as f32)).powf(0.8);
                    let f0 = 180.0 + (t * 40.0).sin() * 20.0;
                    let tone =
                        (t * f0 * 2.0 * PI).sin() * 0.6 + (t * f0 * 2.0 * 2.0 * PI).sin() * 0.3;
                    let sample = (tone * pulse_env * decay * 11000.0) as i16;
                    pcm.push(sample);
                }
                pcm
            }
            ParalinguisticTag::Laugh => {
                // Full laugh burst: 5 rhythmic voiced pulses with vocal timbre, 750ms
                let duration_s = 0.75;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                let mut pcm = Vec::with_capacity(sample_count);

                for i in 0..sample_count {
                    let t = i as f32 / sample_rate as f32;
                    let burst_env = (t * 6.5 * PI).sin().abs().powf(2.5);
                    let decay = (1.0 - (i as f32 / sample_count as f32)).powf(0.6);
                    let pitch = 220.0 + (t * 5.0).sin() * 35.0;
                    let vowel = (t * pitch * 2.0 * PI).sin() * 0.5
                        + (t * pitch * 2.0 * 2.0 * PI).sin() * 0.25
                        + (t * pitch * 3.0 * 2.0 * PI).sin() * 0.15;
                    let sample = (vowel * burst_env * decay * 14000.0) as i16;
                    pcm.push(sample);
                }
                pcm
            }
            ParalinguisticTag::Cough => {
                // Sharp acoustic pop transient + vocal fold resonance: 260ms
                let duration_s = 0.26;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                let mut pcm = Vec::with_capacity(sample_count);
                let mut rng = 543216789u32;

                for i in 0..sample_count {
                    let t = i as f32 / sample_rate as f32;
                    let env = if t < 0.02 {
                        t / 0.02
                    } else {
                        (-14.0 * (t - 0.02)).exp()
                    };
                    rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
                    let burst = ((rng as f32 / 4294967296.0) * 2.0 - 1.0) * 0.8;
                    let body = (t * 310.0 * 2.0 * PI).sin() * 0.35;
                    let sample = ((burst + body) * env * 16000.0) as i16;
                    pcm.push(sample);
                }
                pcm
            }
            ParalinguisticTag::Sniff => {
                // Sharp nasal intake: 160ms
                let duration_s = 0.16;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                let mut pcm = Vec::with_capacity(sample_count);
                let mut rng = 777888999u32;

                for i in 0..sample_count {
                    let t = i as f32 / sample_rate as f32;
                    let env = (t * PI / duration_s).sin().powf(2.0);
                    rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
                    let noise = (rng as f32 / 4294967296.0) * 2.0 - 1.0;
                    let sample = (noise * env * 10500.0) as i16;
                    pcm.push(sample);
                }
                pcm
            }
            ParalinguisticTag::Groan => {
                // Low vocal fold downward slide: 550ms
                let duration_s = 0.55;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                let mut pcm = Vec::with_capacity(sample_count);

                for i in 0..sample_count {
                    let t = i as f32 / sample_rate as f32;
                    let env = (t * PI / duration_s).sin();
                    let pitch = 140.0 - t * 50.0; // descending
                    let osc = (t * pitch * 2.0 * PI).sin() * 0.6
                        + (t * pitch * 2.0 * 2.0 * PI).sin() * 0.3;
                    let sample = (osc * env * 12500.0) as i16;
                    pcm.push(sample);
                }
                pcm
            }
            ParalinguisticTag::ClearThroat => {
                // Two consecutive rasping friction bursts: 350ms
                let duration_s = 0.35;
                let sample_count = (sample_rate as f32 * duration_s) as usize;
                let mut pcm = Vec::with_capacity(sample_count);
                let mut rng = 333444555u32;

                for i in 0..sample_count {
                    let t = i as f32 / sample_rate as f32;
                    let burst_env = (t * 5.7 * PI).sin().abs().powf(3.0);
                    rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
                    let noise = ((rng as f32 / 4294967296.0) * 2.0 - 1.0) * 0.7;
                    let resonance = (t * 480.0 * 2.0 * PI).sin() * 0.3;
                    let sample = ((noise + resonance) * burst_env * 11500.0) as i16;
                    pcm.push(sample);
                }
                pcm
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_paralinguistic_tags() {
        let input = "Hello world! [laugh] That was funny. [sigh] Moving on.";
        let segments = parse_paralinguistic_text(input);
        assert_eq!(segments.len(), 5);
        assert_eq!(
            segments[0],
            ParalinguisticSegment::Text("Hello world!".into())
        );
        assert_eq!(
            segments[1],
            ParalinguisticSegment::Emotion(ParalinguisticTag::Laugh)
        );
        assert_eq!(
            segments[2],
            ParalinguisticSegment::Text("That was funny.".into())
        );
        assert_eq!(
            segments[3],
            ParalinguisticSegment::Emotion(ParalinguisticTag::Sigh)
        );
        assert_eq!(
            segments[4],
            ParalinguisticSegment::Text("Moving on.".into())
        );
    }

    #[test]
    fn test_parse_whisper_span() {
        let input = "Speak up. [whisper] Now I am quiet. [/whisper] And normal again.";
        let segments = parse_paralinguistic_text(input);
        assert_eq!(segments.len(), 3);
        assert_eq!(segments[0], ParalinguisticSegment::Text("Speak up.".into()));
        assert_eq!(
            segments[1],
            ParalinguisticSegment::Whisper("Now I am quiet.".into())
        );
        assert_eq!(
            segments[2],
            ParalinguisticSegment::Text("And normal again.".into())
        );
    }

    #[test]
    fn test_whisper_without_closing_tag_runs_to_end() {
        let segments = parse_paralinguistic_text(
            "Wait... did you hear that? [whisper] I think someone is outside.",
        );
        assert_eq!(
            segments[1],
            ParalinguisticSegment::Whisper("I think someone is outside.".into())
        );
        assert!(has_paralinguistic_tags("a [whisper] b"));
    }

    #[test]
    fn test_tag_only_input_is_not_spoken_literally() {
        assert!(parse_paralinguistic_text("[whisper]").is_empty());
        assert!(parse_paralinguistic_text("[whisper][/whisper]").is_empty());
        // A lone non-paralinguistic bracket is still preserved as literal text.
        assert_eq!(
            parse_paralinguistic_text("[unknown]"),
            vec![ParalinguisticSegment::Text("[unknown]".into())]
        );
    }

    #[test]
    fn test_apply_whisper_style_alters_signal() {
        let sr = 24000u32;
        let mut pcm: Vec<i16> = (0..sr)
            .map(|i| {
                let t = i as f32 / sr as f32;
                (16000.0 * (2.0 * std::f32::consts::PI * 180.0 * t).sin()) as i16
            })
            .collect();
        let before = pcm.clone();
        apply_whisper_style(&mut pcm, sr);
        assert_ne!(pcm, before, "whisper style must change the waveform");
    }

    #[test]
    fn test_apply_instruct_style_alters_signal_but_blank_is_noop() {
        let sr = 24000u32;
        let make = || -> Vec<i16> {
            (0..sr)
                .map(|i| {
                    let t = i as f32 / sr as f32;
                    (16000.0 * (2.0 * std::f32::consts::PI * 180.0 * t).sin()) as i16
                })
                .collect()
        };

        let mut blank = make();
        let blank_before = blank.clone();
        apply_instruct_style(&mut blank, sr, "   ");
        assert_eq!(blank, blank_before, "blank instruct must be a no-op");

        let mut styled = make();
        let before = styled.clone();
        apply_instruct_style(&mut styled, sr, "whisper");
        assert_ne!(styled, before, "instruct style must change the waveform");
    }

    #[test]
    fn test_synthesize_paralinguistic_events() {
        let gasp = ParalinguisticSynthesizer::synthesize_event(ParalinguisticTag::Gasp, 24000);
        assert!(!gasp.is_empty());
        assert_eq!(gasp.len(), (24000.0 * 0.22) as usize);

        let sigh = ParalinguisticSynthesizer::synthesize_event(ParalinguisticTag::Sigh, 24000);
        assert!(!sigh.is_empty());

        let breath = ParalinguisticSynthesizer::synthesize_event(ParalinguisticTag::Breath, 24000);
        assert_eq!(breath.len(), (24000.0 * 0.32) as usize);
        assert!(has_paralinguistic_tags("Wait [breath] okay"));
        assert_eq!(
            parse_paralinguistic_text("Wait [laughter] [breath] okay"),
            vec![
                ParalinguisticSegment::Text("Wait".into()),
                ParalinguisticSegment::Emotion(ParalinguisticTag::Laugh),
                ParalinguisticSegment::Emotion(ParalinguisticTag::Breath),
                ParalinguisticSegment::Text("okay".into()),
            ]
        );

        let pause =
            ParalinguisticSynthesizer::synthesize_event(ParalinguisticTag::PauseMs(250), 24000);
        assert_eq!(pause.len(), 6000);
        assert!(pause.iter().all(|&s| s == 0));
    }

    #[test]
    fn test_strip_paralinguistic_tags_removes_known_markup_and_keeps_unknown() {
        assert_eq!(
            strip_paralinguistic_tags("Hello [laugh] world [sigh]!"),
            "Hello world!"
        );
        assert_eq!(
            strip_paralinguistic_tags("Wait [breath], listen [pause:200ms]."),
            "Wait, listen."
        );
        assert_eq!(
            strip_paralinguistic_tags("Hello [clear  throat] world"),
            "Hello world"
        );
        assert_eq!(
            strip_paralinguistic_tags("Hello [laughing] world"),
            "Hello [laughing] world"
        );
        assert_eq!(
            strip_paralinguistic_tags("Hello [pause:bad] world"),
            "Hello [pause:bad] world"
        );
        assert_eq!(
            strip_paralinguistic_tags("[whisper]secret[/whisper] [pause:250ms] now"),
            "secret now"
        );
        // Unknown bracket tokens may be pronunciation overrides; never strip them.
        assert_eq!(
            strip_paralinguistic_tags("Say [route] [laugh] now"),
            "Say [route] now"
        );
        assert_eq!(strip_paralinguistic_tags("[laugh] [sigh]"), "");
        assert_eq!(strip_paralinguistic_tags("plain text"), "plain text");
    }

    #[test]
    fn test_has_paralinguistic_tags_matches_complete_tokens_only() {
        assert!(has_paralinguistic_tags("Wait [clear  throat] okay"));
        assert!(has_paralinguistic_tags("Wait [pause : 1.2s] okay"));
        assert!(has_paralinguistic_tags("[WHISPER]hi[/whisper]"));
        // Substring lookalikes are literal text, not cue tags.
        assert!(!has_paralinguistic_tags("Say [laughing] now"));
        assert!(!has_paralinguistic_tags("Say [pause:bad] now"));
        assert!(!has_paralinguistic_tags("Say [whisperer] now"));
        assert!(!has_paralinguistic_tags("Say [route] now"));
        assert!(!has_paralinguistic_tags("array[start]"));
    }

    #[test]
    fn test_apply_paralinguistic_effects_handles_edge_markup() {
        let sr = 24000u32;
        let mut speech: Vec<i16> = (0..2400).map(|i| ((i % 200) - 100) as i16 * 40).collect();
        let before = speech.clone();
        assert!(!apply_paralinguistic_effects(&mut speech, sr, "[/whisper]"));
        assert_eq!(speech, before);
        assert!(!apply_paralinguistic_effects(&mut speech, sr, "[whisper]"));
        assert_eq!(speech, before);

        let mut tag_only = Vec::new();
        assert!(apply_paralinguistic_effects(
            &mut tag_only,
            sr,
            "[pause:100ms]"
        ));
        assert_eq!(tag_only.len(), 2400);
        assert!(tag_only.iter().all(|&s| s == 0));

        let mut laugh_only = Vec::new();
        assert!(apply_paralinguistic_effects(&mut laugh_only, sr, "[laugh]"));
        assert!(!laugh_only.is_empty());
    }

    #[test]
    fn test_apply_paralinguistic_effects_splices_events_and_whisper() {
        let sr = 24000u32;
        let make = || -> Vec<i16> {
            (0..sr / 2)
                .map(|i| {
                    let t = i as f32 / sr as f32;
                    (12000.0 * (2.0 * std::f32::consts::PI * 180.0 * t).sin()) as i16
                })
                .collect()
        };

        let mut no_tags = make();
        let no_tags_before = no_tags.clone();
        assert!(!apply_paralinguistic_effects(&mut no_tags, sr, "plain"));
        assert_eq!(no_tags, no_tags_before);

        let mut with_laugh = make();
        assert!(apply_paralinguistic_effects(
            &mut with_laugh,
            sr,
            "Hi [laugh] there"
        ));
        assert!(
            with_laugh.len() > no_tags_before.len(),
            "laugh event must extend the waveform"
        );

        let mut whispered = make();
        assert!(apply_paralinguistic_effects(
            &mut whispered,
            sr,
            "[whisper]quiet[/whisper]"
        ));
        assert_ne!(whispered, no_tags_before);
    }
}
