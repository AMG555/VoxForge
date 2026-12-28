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
