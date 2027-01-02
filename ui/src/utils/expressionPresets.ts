/**
 * Shared delivery-style presets and opt-in local cue suggestion helpers for
 * Audiobooks, Story Timeline, and Dubbing Studio.
 *
 * Empty value (`''`) intentionally omits `instruct` from synthesis requests
 * and cache fingerprints so existing default outputs remain byte-identical.
 */

export interface DeliveryStylePreset {
  readonly value: string;
  readonly label: string;
  readonly description: string;
}

export const DELIVERY_STYLE_PRESETS: readonly DeliveryStylePreset[] = [
  {
    value: '',
    label: 'Default',
    description: 'Neutral engine delivery (no modulation added).',
  },
  {
    value: 'whisper',
    label: 'Whisper / Secret',
    description: 'Hushed, close-mic intimate tone for secrets and quiet lines.',
  },
  {
    value: 'storyteller',
    label: 'Storyteller / Dramatic',
    description: 'Wider pitch range and longer pauses for narration.',
  },
  {
    value: 'urgent',
    label: 'Urgent / Excited',
    description: 'Faster pace, brighter tone, and tighter pauses.',
  },
  {
    value: 'cheerful',
    label: 'Cheerful / Warm',
    description: 'Lifted pitch and brighter, smiling delivery.',
  },
  {
    value: 'calm',
    label: 'Calm / Melancholic',
    description: 'Slower, softer tone for somber or reflective passages.',
  },
  {
    value: 'tense',
    label: 'Tense / Angry',
    description: 'Sharper energy contrast and brisker cadence.',
  },
  {
    value: 'authoritative',
    label: 'Authoritative / Deep',
    description: 'Lower, steadier delivery for commands or announcements.',
  },
  {
    value: 'soothing',
    label: 'Soothing / Tender',
    description: 'Gentle pace with mild warmth and breathiness.',
  },
];

export interface CueSuggestionChange {
  readonly kind: 'whisper' | 'pause' | 'vocal';
  readonly detail: string;
}

export interface CueSuggestionResult {
  readonly suggestedText: string;
  readonly changes: readonly CueSuggestionChange[];
  readonly suggestedPreset: string;
}

const SECRET_VERB_RE =
  /\b(?:whispered|whispers|whispering|murmured|murmurs|hushed|secretly|telling a secret|in a secret|under (?:his|her|their) breath|leaned in (?:and )?(?:said|spoke|told))\b/i;

const QUOTE_SPAN_RE = /(["“])([^"”\n]{2,400})(["”])/g;

function isInsideTagOrAlreadyWhispered(text: string, start: number, end: number): boolean {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (/\[whisper(?:ed)?\]\s*$/i.test(before) || /^\s*\[\/whisper(?:ed)?\]/i.test(after)) {
    return true;
  }
  const openMatches = before.match(/\[whisper(?:ed)?\]/gi) || [];
  const closeMatches = before.match(/\[\/whisper(?:ed)?\]/gi) || [];
  return openMatches.length > closeMatches.length;
}

function normalizePreset(raw?: string | null): string {
  const trimmed = (raw ?? '').trim();
  return trimmed;
}

/** Suggest a delivery-style preset from dominant mood keywords, or `''` if neutral. */
export function suggestDeliveryPreset(text: string): string {
  const sample = text.trim();
  if (!sample) return '';
  if (SECRET_VERB_RE.test(sample) || /\b(?:secret|hush|quietly|softly)\b/i.test(sample)) {
    return 'whisper';
  }
  if (/\b(?:shouted|yelled|furious|angry|rage|snapped|terrified|panicked)\b/i.test(sample)) {
    return 'tense';
  }
  if (/\b(?:sorrow|grief|melancholy|sadly|wept|sobbing|somber)\b/i.test(sample)) {
    return 'calm';
  }
  if (/\b(?:laughed|cheerfully|beamed|excitedly|delighted)\b/i.test(sample)) {
    return 'cheerful';
  }
  if (/\b(?:hurry|urgently|immediately|danger|quickly)\b/i.test(sample)) {
    return 'urgent';
  }
  return '';
}

/**
 * Rule-based local cue suggester. Strictly opt-in: callers must show a preview
 * and only replace text when the user clicks Apply. Never modifies existing
 * `[...]` cue tags and stays idempotent when run repeatedly.
 */
export function suggestExpressionCues(input: string): CueSuggestionResult {
  if (!input.trim()) {
    return { suggestedText: input, changes: [], suggestedPreset: '' };
  }
  const changes: CueSuggestionChange[] = [];
  let whisperCount = 0;
  let pauseCount = 0;
  let vocalCount = 0;

  // Process line by line so a whisper cue on one sentence never spills across paragraphs.
  const lines = input.split('\n').map((line) => {
    let next = line;

    // 1. Wrap quoted dialogue on lines containing a secret/whisper cue verb.
    if (SECRET_VERB_RE.test(next)) {
      next = next.replace(QUOTE_SPAN_RE, (full, openQ: string, inner: string, closeQ: string, offset: number) => {
        if (isInsideTagOrAlreadyWhispered(next, offset, offset + full.length)) {
          return full;
        }
        if (/\[whisper/i.test(inner)) {
          return full;
        }
        whisperCount += 1;
        return `${openQ}[whisper]${inner}[/whisper]${closeQ}`;
      });
    }

    // 2. Add dramatic pauses after ellipses when not already tagged.
    next = next.replace(/(…|\.{3})(?!\s*\[pause\s*:)(?!\s*\.\.\.)/g, (match: string) => {
      pauseCount += 1;
      return `${match} [pause:450ms]`;
    });

    // 3. Insert procedural vocal beats after explicit stage-direction verbs.
    for (const [re, tag] of [
      [/\b(sighed)\b(?!\s*\[sigh\])/gi, '[sigh]'],
      [/\b(laughed)\b(?!\s*\[(?:laugh|laughter)\])/gi, '[laugh]'],
      [/\b(chuckled)\b(?!\s*\[(?:chuckle|laugh|laughter)\])/gi, '[chuckle]'],
      [/\b(gasped)\b(?!\s*\[gasp\])/gi, '[gasp]'],
    ] as const) {
      next = next.replace(re, (word: string) => {
        vocalCount += 1;
        return `${word} ${tag}`;
      });
    }

    return next;
  });

  if (whisperCount > 0) {
    changes.push({
      kind: 'whisper',
      detail: `Wrapped ${whisperCount} secret/whisper line${whisperCount === 1 ? '' : 's'} in [whisper]…[/whisper]`,
    });
  }
  if (pauseCount > 0) {
    changes.push({
      kind: 'pause',
      detail: `Added ${pauseCount} pause cue${pauseCount === 1 ? '' : 's'} ([pause:450ms]) after ellipses`,
    });
  }
  if (vocalCount > 0) {
    changes.push({
      kind: 'vocal',
      detail: `Added ${vocalCount} vocal cue${vocalCount === 1 ? '' : 's'} ([sigh]/[laugh]/[chuckle]/[gasp])`,
    });
  }

  return {
    suggestedText: lines.join('\n'),
    changes,
    suggestedPreset: suggestDeliveryPreset(input),
  };
}

/** Trim optional delivery directive so empty/whitespace omits the API field cleanly. */
export function cleanInstructValue(raw?: string | null): string | undefined {
  const normalized = normalizePreset(raw);
  return normalized ? normalized : undefined;
}
