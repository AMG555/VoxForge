/**
 * Full set of paralinguistic cue tags supported by the Rust audio backend
 * (`crates/voxforge-audio/src/paralinguistics.rs`) and documented in Voice Lab.
 * Keep this list in sync with the Voice Lab chip tray so every editor surface
 * offers the same complete palette.
 */
export const PARALINGUISTIC_TAG_CHIPS: readonly string[] = [
  '[whisper]',
  '[/whisper]',
  '[laugh]',
  '[sigh]',
  '[breath]',
  '[sniff]',
  '[pause:350ms]',
  '[chuckle]',
  '[gasp]',
  '[cough]',
  '[groan]',
  '[clear throat]',
];

/** Suggestions shown while typing a `[` cue in the timeline line input. */
export const TIMELINE_TAG_SUGGESTIONS: readonly string[] = PARALINGUISTIC_TAG_CHIPS;

export interface ParalinguisticTagMeta {
  tag: string;
  /** Short human label used in suggestion menus and badges. */
  label: string;
  /** One-line explanation shown under the tag in suggestion menus. */
  description: string;
  /** Full tooltip text shared with the Voice Lab chip tray. */
  title: string;
  kind: 'delivery' | 'vocal' | 'pause';
  omniNative?: boolean;
  dspOnlyOnOmni?: boolean;
  /** Clicking this cue with selected text wraps the selection. */
  wrapsSelection?: boolean;
}

export const PARALINGUISTIC_TAG_LIST: readonly ParalinguisticTagMeta[] = [
  {
    tag: '[whisper]',
    label: 'Whisper',
    description: 'Wrap selection or whisper until closed',
    title: 'Start whisper (or wrap selected text in [whisper]…[/whisper])',
    kind: 'delivery',
    omniNative: true,
    wrapsSelection: true,
  },
  {
    tag: '[/whisper]',
    label: 'End whisper',
    description: 'Return to normal voice',
    title: 'End whispered span',
    kind: 'delivery',
    omniNative: true,
  },
  {
    tag: '[laugh]',
    label: 'Laugh',
    description: 'Natural laugh burst',
    title: 'Natural laughter (auto-maps to [laughter] on OmniVoice)',
    kind: 'vocal',
    omniNative: true,
  },
  {
    tag: '[sigh]',
    label: 'Sigh',
    description: 'Audible exhale',
    title: 'Audible exhale / sigh',
    kind: 'vocal',
    omniNative: true,
  },
  {
    tag: '[breath]',
    label: 'Breath',
    description: 'Soft natural inhale',
    title: 'Natural breath / inhale',
    kind: 'vocal',
    omniNative: true,
  },
  {
    tag: '[sniff]',
    label: 'Sniff',
    description: 'Quick nasal inhale',
    title: 'Soft sniff',
    kind: 'vocal',
    omniNative: true,
  },
  {
    tag: '[pause:350ms]',
    label: 'Pause 350 ms',
    description: 'Silent beat — edit the ms value as needed',
    title: 'Insert 350 ms silence pause',
    kind: 'pause',
    omniNative: true,
  },
  {
    tag: '[chuckle]',
    label: 'Chuckle',
    description: 'Soft laugh',
    title: 'Soft chuckle (maps to [laughter] on OmniVoice)',
    kind: 'vocal',
  },
  {
    tag: '[gasp]',
    label: 'Gasp',
    description: 'Sharp inhale',
    title: 'Sharp inhale gasp (maps to [breath] on OmniVoice)',
    kind: 'vocal',
  },
  {
    tag: '[cough]',
    label: 'Cough',
    description: 'Short cough',
    title: 'Cough (DSP/non-OmniVoice engines only)',
    kind: 'vocal',
    dspOnlyOnOmni: true,
  },
  {
    tag: '[groan]',
    label: 'Groan',
    description: 'Low vocal groan',
    title: 'Groan (DSP/non-OmniVoice engines only)',
    kind: 'vocal',
    dspOnlyOnOmni: true,
  },
  {
    tag: '[clear throat]',
    label: 'Clear throat',
    description: 'Two rasping bursts',
    title: 'Clear throat (DSP/non-OmniVoice engines only)',
    kind: 'vocal',
    dspOnlyOnOmni: true,
  },
];

const PARALINGUISTIC_TAG_BY_NAME: Record<string, ParalinguisticTagMeta> = Object.fromEntries(
  PARALINGUISTIC_TAG_LIST.map((meta) => [meta.tag, meta])
);

export function getParalinguisticTagMeta(tag: string): ParalinguisticTagMeta {
  return (
    PARALINGUISTIC_TAG_BY_NAME[tag] ?? {
      tag,
      label: tag.replace(/^\[|\]$/g, ''),
      description: 'Custom cue tag',
      title: tag,
      kind: 'vocal',
    }
  );
}

const STATIC_RECOGNIZED_TAG_INNERS = new Set([
  'whisper',
  'whispered',
  '/whisper',
  '/whispered',
  'laugh',
  'laughter',
  'chuckle',
  'gasp',
  'breath',
  'sigh',
  'cough',
  'sniff',
  'groan',
  'clear throat',
  'clearthroat',
]);

const PAUSE_TAG_RE = /^pause\s*:\s*(\d+(?:\.\d+)?)\s*(ms|s)?$/i;

/** True when a bracketed token is a cue the audio backend understands. */
export function isRecognizedParalinguisticTagToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return false;
  const inner = trimmed
    .slice(1, -1)
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return STATIC_RECOGNIZED_TAG_INNERS.has(inner) || PAUSE_TAG_RE.test(inner);
}

/**
 * Find an unclosed `[` cue query ending at the caret.
 * Works anywhere in the line, not only at the end of the string.
 */
export function findOpenCueTagQuery(
  text: string,
  caret: number = text.length
): { tokenStart: number; query: string } | null {
  const safeCaret = Number.isFinite(caret)
    ? Math.max(0, Math.min(text.length, Math.floor(caret)))
    : text.length;
  const before = text.slice(0, safeCaret);
  const match = /\[([^[\]]*)$/.exec(before);
  if (!match) return null;
  return {
    tokenStart: safeCaret - match[0].length,
    query: match[0],
  };
}

/** Filter cue suggestions for the text typed after `[`. */
export function filterCueTagSuggestions(
  query: string | null | undefined,
  tags: readonly string[] = TIMELINE_TAG_SUGGESTIONS
): string[] {
  if (query === null || query === undefined) return [];
  const raw = query.trim().replace(/^\[/, '').toLowerCase();
  if (!raw) return [...tags];
  const closingOnly = raw.startsWith('/');
  const needle = raw.replace(/^\//, '');
  return tags.filter((tag) => {
    const inner = tag.slice(1, -1).toLowerCase();
    const isClosing = inner.startsWith('/');
    if (closingOnly) {
      return isClosing && inner.slice(1).startsWith(needle);
    }
    return inner.replace(/^\//, '').startsWith(needle);
  });
}

/**
 * Replace the unclosed cue query before the caret with `tag`, preserving any
 * text after the caret and adding clean spacing. Falls back to inserting at the
 * caret when there is no open query.
 */
export function applyCueSuggestionAtCaret(
  text: string,
  tag: string,
  caret: number = text.length
): { text: string; cursor: number } {
  const safeCaret = Number.isFinite(caret)
    ? Math.max(0, Math.min(text.length, Math.floor(caret)))
    : text.length;
  const open = findOpenCueTagQuery(text, safeCaret);
  if (!open) {
    return insertCueTagAtSelection(text, tag, { start: safeCaret, end: safeCaret });
  }

  const before = text.slice(0, open.tokenStart);
  const after = text.slice(safeCaret);
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const afterStartsBoundary = /^[\s.,!?;:\u0964\u0965\u06D4\u061F。，；：！？)\]]/.test(after);
  const needsTrailingSpace = after.length === 0 || !afterStartsBoundary;
  const inserted = `${needsLeadingSpace ? ' ' : ''}${tag}${needsTrailingSpace ? ' ' : ''}`;
  const nextText = `${before}${inserted}${after}`;
  const stepPastExistingSpace = !needsTrailingSpace && after.startsWith(' ') ? 1 : 0;
  return {
    text: nextText,
    cursor: before.length + inserted.length + stepPastExistingSpace,
  };
}

/** Local copy of selection insertion to avoid a utils import cycle. */
function insertCueTagAtSelection(
  text: string,
  tag: string,
  selection: { start: number; end: number }
): { text: string; cursor: number } {
  const start = Math.max(0, Math.min(text.length, Math.min(selection.start, selection.end)));
  const end = Math.max(start, Math.min(text.length, Math.max(selection.start, selection.end)));
  const before = text.slice(0, start);
  const selected = text.slice(start, end);
  const after = text.slice(end);
  const insertBody =
    tag === '[whisper]' && selected.length > 0
      ? `[whisper]${selected}[/whisper]`
      : tag;
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const needsTrailingSpace =
    after.length > 0 && !/^[\s.,!?;:\u0964\u0965\u06D4\u061F。，；：！？)\]]/.test(after);
  const inserted = `${needsLeadingSpace ? ' ' : ''}${insertBody}${needsTrailingSpace ? ' ' : ''}`;
  const nextText = `${before}${inserted}${after}`;
  const stepPastSpace = !needsTrailingSpace && after.startsWith(' ') ? 1 : 0;
  return {
    text: nextText,
    cursor: before.length + inserted.length + stepPastSpace,
  };
}

export interface CueTextPart {
  text: string;
  cue: boolean;
}

/** Split clip text into plain runs and recognized cue tokens for highlighting. */
export function splitCueTaggedText(text: string): CueTextPart[] {
  if (!text) return [];
  const parts: CueTextPart[] = [];
  const tagRe = /\[[^[\]]+\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: text.slice(lastIndex, match.index), cue: false });
    }
    const token = match[0];
    parts.push({ text: token, cue: isRecognizedParalinguisticTagToken(token) });
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    parts.push({ text: text.slice(lastIndex), cue: false });
  }
  return parts;
}

/** Stable, uniquely addressable test id suffix for a cue tag. */
export function cueTagSlug(tag: string): string {
  const inner = tag
    .slice(1, -1)
    .trim()
    .toLowerCase();
  const closing = inner.startsWith('/');
  const base = (closing ? inner.slice(1) : inner)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = base || 'cue';
  return closing ? `${slug}-close` : slug;
}
