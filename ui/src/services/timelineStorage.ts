import type { Voice } from '../types';
import {
  MAX_ZOOM_PX_PER_SEC,
  MIN_ZOOM_PX_PER_SEC,
  clampClipFadeSec,
  clampClipGainDb,
  type TimelineMarkerData,
} from './timelineDaw.ts';

export interface TimelineClipData {
  id: string;
  startSec: number;
  durationSec: number;
  text: string;
  voiceId: string;
  speed?: number;
  /** Optional delivery-style directive (`"whisper"`, `"storyteller"`, etc.); omitted when empty. */
  instruct?: string;
  isSynthesized: boolean;
  /** Non-zero revision incremented whenever rendered audio is saved in IndexedDB. */
  audioRev?: number;
  /** Last synthesis backend (e.g. "omnivoice", "edge-tts") for honest display. */
  backend?: string;
  /**
   * True when the user manually dragged or typed this clip's start time.
   * Auto-sequencing leaves pinned clips in place (so intentional overlap is
   * preserved) and flows other clips around them; Auto-arrange clears it.
   */
  pinnedStart?: boolean;
  /** Optional target cue duration (in seconds) imported from SRT/VTT captions. */
  targetDurationSec?: number;
  /** Non-destructive local WSOLA time-stretch factor (`[0.75, 1.6]`). */
  fitStretch?: number;
  /** Non-destructive per-clip gain trim in dB (`[-24, +12]`, default `0`). */
  gainDb?: number;
  /** Non-destructive per-clip linear fade-in duration in seconds (`[0, 5]`). */
  fadeInSec?: number;
  /** Non-destructive per-clip linear fade-out duration in seconds (`[0, 5]`). */
  fadeOutSec?: number;
  /**
   * Non-destructive edit metadata. Trim/split/duplicate never re-synthesize:
   * they point at cached rendered audio (owned by `sourceAudioClipId`, or the
   * clip itself when unset) and play/mix only the
   * [sourceOffsetSec, sourceOffsetSec + durationSec) window.
   */
  sourceAudioClipId?: string;
  sourceOffsetSec?: number;
  sourceDurationSec?: number;
}

export interface TimelineTrackData {
  id: string;
  name: string;
  voiceId: string;
  color: string;
  volume: number; // 0 to 1
  pan: number; // -1 to 1
  isMuted: boolean;
  isSoloed: boolean;
  /** Prevent accidental dragging, trimming, splitting, or deleting on this lane. */
  isLocked?: boolean;
  clips: TimelineClipData[];
}

export type LoudnessTargetLufs = -14 | -16 | -23 | null;

export interface TimelineVoiceOverSettings {
  panelOpen: boolean;
  bgmFileName: string | null;
  bgmVolume: number;
  bgmMuted: boolean;
  bgmOffsetSec: number;
  bgmLoop: boolean;
  bgmFadeInSec: number;
  bgmFadeOutSec: number;
  duckingEnabled: boolean;
  duckDb: number;
  videoOriginalVolume: number;
  videoMuted: boolean;
  exportMode: 'replace' | 'mix';
  targetLufs: LoudnessTargetLufs;
}

export const DEFAULT_VOICE_OVER_SETTINGS: TimelineVoiceOverSettings = {
  panelOpen: false,
  bgmFileName: null,
  bgmVolume: 0.3,
  bgmMuted: false,
  bgmOffsetSec: 0,
  bgmLoop: true,
  bgmFadeInSec: 0.4,
  bgmFadeOutSec: 1.0,
  duckingEnabled: true,
  duckDb: -12,
  videoOriginalVolume: 0.35,
  videoMuted: false,
  exportMode: 'mix',
  targetLufs: null,
};

export interface TimelineProjectSnapshot {
  version: 1;
  projectName: string;
  zoomPxPerSec: number;
  autoSequence: boolean;
  gapSec: number;
  activeTrackId: string;
  tracks: TimelineTrackData[];
  markers?: TimelineMarkerData[];
  voiceOver?: TimelineVoiceOverSettings;
}

export const TIMELINE_STORAGE_KEY = 'voxforge_timeline_project_v1';
const TIMELINE_DB_NAME = 'voxforge_timeline_v1';
const TIMELINE_DB_STORE = 'clip_audio';
const TIMELINE_DB_VERSION = 1;

export const TIMELINE_CHARACTER_COLORS: readonly string[] = [
  '#F5A524', // Amber
  '#38BDF8', // Sky
  '#34D399', // Emerald
  '#C084FC', // Violet
  '#FB7185', // Rose
  '#FACC15', // Gold
  '#2DD4BF', // Teal
  '#FB923C', // Coral
  '#818CF8', // Indigo
  '#A3E635', // Lime
];

export function pickTimelineColor(index: number): string {
  const safe = Math.max(0, Math.floor(index));
  return TIMELINE_CHARACTER_COLORS[safe % TIMELINE_CHARACTER_COLORS.length];
}

export function cycleTimelineColor(current: string): string {
  const idx = TIMELINE_CHARACTER_COLORS.findIndex(
    (c) => c.toLowerCase() === current.toLowerCase()
  );
  return TIMELINE_CHARACTER_COLORS[(idx + 1) % TIMELINE_CHARACTER_COLORS.length];
}

export function pickReadyDefaultVoice(
  voices: Voice[],
  preferredId: string,
  indexFallback = 0,
  engineOrder: readonly string[] = ['piper-tts', 'edge-tts', 'kokoro', 'qwen3-tts']
): string {
  const isLocallyUsable = (v: Voice) =>
    v.engine_id !== 'mock-tts' && v.engine_id !== 'openai-router';
  const exact = voices.find((v) => v.id === preferredId && isLocallyUsable(v));
  if (exact) return exact.id;
  // Prefer engine-order ready pools; Edge-TTS neural catalog and Piper offline
  // ONNX are zero-key, followed by Kokoro and cloned Studio voices. Callers
  // can pass an explicit order when a zero-key local runtime is not installed.
  const readyPool = engineOrder.flatMap((engine) =>
    voices.filter((v) => v.engine_id === engine)
  );
  if (readyPool.length > 0) {
    return readyPool[indexFallback % readyPool.length].id;
  }
  const usable = voices.filter(isLocallyUsable);
  return usable[indexFallback % Math.max(1, usable.length)]?.id || preferredId;
}

export function estimateClipDurationSec(text: string, speed = 1.0): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const base = Math.max(1.8, words / 2.6);
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? Math.max(0.5, Math.min(2.0, speed)) : 1.0;
  return Math.round((base / safeSpeed) * 10) / 10;
}

function roundTenth(value: number): number {
  return Math.round(value * 10 + 1e-9) / 10;
}

const OVERLAP_EPSILON_SEC = 0.05;

function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0)
    .toString(16)
    .padStart(8, '0')}`;
}

export const MIN_CLIP_DURATION_SEC = 0.15;

function roundWindow(value: number): number {
  return Math.round(value * 100 + 1e-9) / 100;
}

/** Clip id whose cached rendered blob backs this clip. */
export function getClipAudioSourceId(
  clip: Pick<TimelineClipData, 'id' | 'sourceAudioClipId'>
): string {
  return clip.sourceAudioClipId || clip.id;
}

export function getClipSourceOffsetSec(
  clip: Pick<TimelineClipData, 'sourceOffsetSec'>
): number {
  return Number.isFinite(clip.sourceOffsetSec) && (clip.sourceOffsetSec ?? 0) > 0
    ? Number(clip.sourceOffsetSec)
    : 0;
}

/** Full duration of the cached source audio backing a clip. */
export function getClipSourceDurationSec(
  clip: Pick<TimelineClipData, 'sourceOffsetSec' | 'durationSec' | 'sourceDurationSec'>
): number {
  if (Number.isFinite(clip.sourceDurationSec) && (clip.sourceDurationSec ?? 0) > 0) {
    return Math.max(Number(clip.sourceDurationSec), getClipSourceOffsetSec(clip) + clip.durationSec);
  }
  return Math.max(getClipSourceOffsetSec(clip) + clip.durationSec, 0.01);
}

/** True when the clip plays only a sub-window of its cached source audio. */
export function clipHasAudioWindow(
  clip: Pick<TimelineClipData, 'sourceOffsetSec' | 'durationSec' | 'sourceDurationSec' | 'fitStretch'>
): boolean {
  if (getClipSourceOffsetSec(clip) > 0.0001) return true;
  if (typeof clip.fitStretch === 'number' && Math.abs(clip.fitStretch - 1) > 0.005) {
    return false;
  }
  if (Number.isFinite(clip.sourceDurationSec) && (clip.sourceDurationSec ?? 0) > 0) {
    return Math.abs(Number(clip.sourceDurationSec) - clip.durationSec) > 0.005;
  }
  return false;
}

function normalizeClipWindowFields(
  clip: TimelineClipData
): TimelineClipData {
  const next: TimelineClipData = { ...clip };
  if (!next.sourceAudioClipId || next.sourceAudioClipId === next.id) {
    delete next.sourceAudioClipId;
  }
  if (!Number.isFinite(next.sourceOffsetSec) || (next.sourceOffsetSec ?? 0) <= 0.0001) {
    delete next.sourceOffsetSec;
  }
  if (!Number.isFinite(next.sourceDurationSec) || (next.sourceDurationSec ?? 0) <= 0) {
    delete next.sourceDurationSec;
  }
  return next;
}

/**
 * Split a clip at an absolute timeline position without touching its rendered
 * audio. Both halves share the same cached source blob and audio fingerprint.
 * Returns null when the playhead is outside the clip or too close to an edge.
 */
export function splitClipAtTime(
  clip: TimelineClipData,
  playheadSec: number,
  newClipId: string
): { left: TimelineClipData; right: TimelineClipData } | null {
  if (!newClipId || newClipId === clip.id) return null;
  const localOffset = roundWindow(playheadSec - clip.startSec);
  const remaining = roundWindow(clip.durationSec - localOffset);
  if (localOffset < MIN_CLIP_DURATION_SEC || remaining < MIN_CLIP_DURATION_SEC) return null;

  const sourceOffset = getClipSourceOffsetSec(clip);
  const sourceDuration = Math.max(
    getClipSourceDurationSec(clip),
    sourceOffset + clip.durationSec
  );
  const sourceAudioClipId = clip.sourceAudioClipId || clip.id;

  const left = normalizeClipWindowFields({
    ...clip,
    durationSec: localOffset,
    sourceDurationSec: sourceDuration,
    pinnedStart: true,
  });
  const right = normalizeClipWindowFields({
    ...clip,
    id: newClipId,
    startSec: roundWindow(clip.startSec + localOffset),
    durationSec: remaining,
    sourceAudioClipId,
    sourceOffsetSec: sourceOffset + localOffset,
    sourceDurationSec: sourceDuration,
    pinnedStart: true,
  });
  return { left, right };
}

/**
 * Trim a clip's left or right edge by `deltaSec` within its cached source
 * audio. Never changes the audio fingerprint, so no re-synthesis is needed.
 */
export function trimClipWindow(
  clip: TimelineClipData,
  edge: 'start' | 'end',
  deltaSec: number
): TimelineClipData | null {
  if (!Number.isFinite(deltaSec) || Math.abs(deltaSec) < 0.001) return null;
  const currentOffset = getClipSourceOffsetSec(clip);
  const sourceDuration = getClipSourceDurationSec(clip);
  let startSec = clip.startSec;
  let durationSec = clip.durationSec;
  let offsetSec = currentOffset;

  if (edge === 'start') {
    const nextStart = Math.max(0, clip.startSec + deltaSec);
    const applied = nextStart - clip.startSec;
    const nextOffset = currentOffset + applied;
    const nextDuration = clip.durationSec - applied;
    if (nextOffset < -1e-6 || nextDuration < MIN_CLIP_DURATION_SEC) return null;
    if (nextOffset + nextDuration > sourceDuration + 0.02) return null;
    startSec = nextStart;
    offsetSec = Math.max(0, nextOffset);
    durationSec = nextDuration;
  } else {
    const nextDuration = clip.durationSec + deltaSec;
    if (nextDuration < MIN_CLIP_DURATION_SEC) return null;
    const maxDuration = sourceDuration - currentOffset;
    durationSec = Math.min(nextDuration, maxDuration);
    if (durationSec < MIN_CLIP_DURATION_SEC) return null;
  }

  startSec = roundWindow(startSec);
  durationSec = roundWindow(Math.max(MIN_CLIP_DURATION_SEC, durationSec));
  offsetSec = roundWindow(offsetSec);

  if (
    Math.abs(startSec - clip.startSec) < 0.001 &&
    Math.abs(durationSec - clip.durationSec) < 0.001 &&
    Math.abs(offsetSec - currentOffset) < 0.001
  ) {
    return null;
  }

  return normalizeClipWindowFields({
    ...clip,
    startSec,
    durationSec,
    sourceOffsetSec: offsetSec > 0 ? offsetSec : undefined,
    sourceDurationSec: roundWindow(Math.max(sourceDuration, offsetSec + durationSec)),
    pinnedStart: true,
  });
}

/** Duplicate a clip (sharing cached audio) at an optional new start time. */
export function duplicateClipData(
  clip: TimelineClipData,
  newClipId: string,
  startSec?: number
): TimelineClipData {
  const sourceDuration = getClipSourceDurationSec(clip);
  return normalizeClipWindowFields({
    ...clip,
    id: newClipId,
    startSec:
      startSec !== undefined
        ? Math.max(0, roundTenth(startSec))
        : roundTenth(clip.startSec + clip.durationSec),
    sourceAudioClipId: clip.sourceAudioClipId || clip.id,
    sourceDurationSec: sourceDuration,
    pinnedStart: true,
  });
}

/**
 * Slice a normalized peak envelope for display of a trimmed/split window.
 * Keeps the original waveform shape but only shows the audible portion.
 */
export function slicePeakEnvelope(
  peaks: readonly number[],
  offsetSec: number,
  durationSec: number,
  sourceDurationSec: number
): number[] {
  if (peaks.length === 0) return [];
  const safeSource = Math.max(sourceDurationSec, 0.01);
  const startRatio = Math.max(0, Math.min(1, offsetSec / safeSource));
  const endRatio = Math.max(startRatio, Math.min(1, (offsetSec + durationSec) / safeSource));
  const span = endRatio - startRatio;
  if (span >= 0.999) return [...peaks];
  const count = Math.max(8, Math.min(peaks.length, Math.round(peaks.length * span) || 8));
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const ratio = count === 1 ? startRatio : startRatio + (span * i) / (count - 1);
    const idx = Math.max(0, Math.min(peaks.length - 1, Math.floor(ratio * peaks.length)));
    out.push(peaks[idx]);
  }
  return out;
}

/**
 * Stable fingerprint of everything that affects a clip's rendered audio.
 * Editing text, speaker/voice, or speed changes the fingerprint so a stale
 * cached blob or in-flight synthesis result is never treated as current.
 * Trim/split/duplicate geometry is intentionally excluded so cached audio is
 * reused without re-synthesis.
 */
export function clipAudioFingerprint(
  clip: Pick<TimelineClipData, 'text' | 'voiceId' | 'speed' | 'instruct'>
): string {
  const speed = Number.isFinite(clip.speed) && (clip.speed ?? 0) > 0 ? Number(clip.speed) : 1;
  const instruct = (clip.instruct ?? '').trim();
  // Omit empty instruct so existing cached clip fingerprints remain byte-identical.
  const fields = instruct
    ? [clip.voiceId.trim(), speed.toFixed(3), clip.text, instruct]
    : [clip.voiceId.trim(), speed.toFixed(3), clip.text];
  return hashString(JSON.stringify(fields));
}

/**
 * Fingerprint of the mixed master WAV inputs (track gain/pan/mute/solo and
 * clip timing/window/text/voice/speed). Used to reuse or invalidate saved
 * masters. Trim/split metadata is included because it changes the mix even
 * though the clip's own audio cache stays valid.
 */
export function computeTimelineRenderFingerprint(tracks: TimelineTrackData[]): string {
  const payload = tracks.map((track) => ({
    id: track.id,
    voiceId: track.voiceId,
    volume: Math.round(track.volume * 1000) / 1000,
    pan: Math.round(track.pan * 1000) / 1000,
    isMuted: track.isMuted,
    isSoloed: track.isSoloed,
    clips: track.clips.map((clip) => ({
      id: clip.id,
      startSec: roundTenth(clip.startSec),
      durationSec: Math.round(clip.durationSec * 1000) / 1000,
      sourceAudioClipId: clip.sourceAudioClipId ?? null,
      sourceOffsetSec: Math.round(getClipSourceOffsetSec(clip) * 1000) / 1000,
      text: clip.text,
      voiceId: clip.voiceId,
      speed: Math.round((clip.speed ?? 1) * 1000) / 1000,
      ...(clip.instruct?.trim() ? { instruct: clip.instruct.trim() } : {}),
      fitStretch: Math.round((clip.fitStretch ?? 1) * 100) / 100,
      gainDb: clampClipGainDb(clip.gainDb),
      fadeInSec: clampClipFadeSec(clip.fadeInSec, clip.durationSec),
      fadeOutSec: clampClipFadeSec(clip.fadeOutSec, clip.durationSec),
    })),
  }));
  return hashString(JSON.stringify(payload));
}

/** Map every overlapping clip id to the ids of clips it overlaps on any track. */
export function findOverlapConflicts(tracks: TimelineTrackData[]): Map<string, string[]> {
  const all: Array<{ trackId: string; clip: TimelineClipData }> = [];
  for (const track of tracks) {
    for (const clip of track.clips) all.push({ trackId: track.id, clip });
  }
  const conflicts = new Map<string, string[]>();
  const add = (a: string, b: string) => {
    const list = conflicts.get(a);
    if (list) {
      if (!list.includes(b)) list.push(b);
    } else {
      conflicts.set(a, [b]);
    }
  };
  for (let i = 0; i < all.length; i++) {
    const a = all[i].clip;
    const aEnd = a.startSec + a.durationSec;
    for (let j = i + 1; j < all.length; j++) {
      const b = all[j].clip;
      const bEnd = b.startSec + b.durationSec;
      if (a.startSec < bEnd - OVERLAP_EPSILON_SEC && b.startSec < aEnd - OVERLAP_EPSILON_SEC) {
        add(a.id, b.id);
        add(b.id, a.id);
      }
    }
  }
  return conflicts;
}

/** All clip ids (across every track) that overlap any other clip. */
export function findAllOverlappingClipIds(tracks: TimelineTrackData[]): Set<string> {
  return new Set(findOverlapConflicts(tracks).keys());
}

/**
 * True when at least one overlap pair involves two automatically placed
 * (unpinned) clips. Any overlap involving a manually placed (pinned) clip is
 * intentional and must be preserved.
 */
export function hasUnpinnedOverlap(tracks: TimelineTrackData[]): boolean {
  const conflicts = findOverlapConflicts(tracks);
  if (conflicts.size === 0) return false;
  const clips = new Map<string, TimelineClipData>();
  for (const track of tracks) {
    for (const clip of track.clips) clips.set(clip.id, clip);
  }
  const checked = new Set<string>();
  for (const [id, partners] of conflicts) {
    const a = clips.get(id);
    if (!a) continue;
    for (const partnerId of partners) {
      const pairKey = id < partnerId ? `${id}|${partnerId}` : `${partnerId}|${id}`;
      if (checked.has(pairKey)) continue;
      checked.add(pairKey);
      const b = clips.get(partnerId);
      if (!b) continue;
      if (!a.pinnedStart && !b.pinnedStart) return true;
    }
  }
  return false;
}

/**
 * Resolve accidental overlap after automatic changes (synthesis duration
 * growth, automatic line insertion) without touching manually placed clips.
 * Unpinned clips keep their position unless they collide with another
 * unpinned clip, then flow to the next free slot with the conversational gap.
 * Pinned clips stay fixed so any manual overlap remains visible and marked.
 */
export function resolveAutoSequence(
  tracks: TimelineTrackData[],
  gapSec = 0.35,
  startOffsetSec = 0
): TimelineTrackData[] {
  const safeGap = Math.max(0, Math.min(5, gapSec));
  const movable: Array<{ clip: TimelineClipData; seq: number }> = [];
  let seq = 0;
  for (const track of tracks) {
    for (const clip of track.clips) {
      if (!clip.pinnedStart) movable.push({ clip, seq: seq++ });
    }
  }

  movable.sort((a, b) => a.clip.startSec - b.clip.startSec || a.seq - b.seq);
  const nextStartByClip = new Map<string, number>();
  let cursor = Math.max(0, startOffsetSec);

  for (const item of movable) {
    const duration = Math.max(0.1, item.clip.durationSec);
    const start = Math.max(roundTenth(item.clip.startSec), roundTenth(cursor));
    nextStartByClip.set(item.clip.id, start);
    cursor = roundTenth(start + duration + safeGap);
  }

  return tracks.map((track) => ({
    ...track,
    clips: track.clips.map((clip) => {
      const next = nextStartByClip.get(clip.id);
      return next === undefined || Math.abs(next - clip.startSec) < 1e-6
        ? clip
        : { ...clip, startSec: next };
    }),
  }));
}

export function computeNextClipStart(
  tracks: TimelineTrackData[],
  targetTrackId: string,
  currentTimeSec: number,
  autoSequence: boolean,
  gapSec = 0.35
): number {
  const safeGap = Math.max(0, Math.min(5, gapSec));
  if (autoSequence) {
    const allEnds = tracks.flatMap((t) => t.clips.map((c) => c.startSec + c.durationSec));
    if (allEnds.length === 0) return 0.2;
    return roundTenth(Math.max(...allEnds) + safeGap);
  }
  const track = tracks.find((t) => t.id === targetTrackId);
  const ends = track ? track.clips.map((c) => c.startSec + c.durationSec) : [];
  const start = Math.max(currentTimeSec, ...ends);
  return roundTenth(start);
}

/**
 * Sequence all clips across all character tracks in chronological order
 * with a clean conversational gap so speakers never accidentally talk over
 * each other. Preserves clip audio and track assignment.
 */
export function autoArrangeDialogue(
  tracks: TimelineTrackData[],
  gapSec = 0.35,
  startOffsetSec = 0.2
): TimelineTrackData[] {
  const safeGap = Math.max(0, Math.min(5, gapSec));
  const ordered: Array<{ trackId: string; clip: TimelineClipData; seq: number }> = [];
  let seq = 0;
  for (const track of tracks) {
    for (const clip of track.clips) {
      ordered.push({ trackId: track.id, clip, seq: seq++ });
    }
  }
  ordered.sort((a, b) => a.clip.startSec - b.clip.startSec || a.seq - b.seq);

  const nextStartByClip = new Map<string, number>();
  let cursor = Math.max(0, startOffsetSec);
  for (const item of ordered) {
    const rounded = Math.round(cursor * 10) / 10;
    nextStartByClip.set(item.clip.id, rounded);
    cursor = rounded + Math.max(0.5, item.clip.durationSec) + safeGap;
  }

  return tracks.map((t) => ({
    ...t,
    clips: t.clips.map((c) => {
      const next = nextStartByClip.get(c.id);
      if (next === undefined) return c;
      const { pinnedStart: _pinnedStart, ...unpinned } = c;
      return { ...unpinned, startSec: next };
    }),
  }));
}

/** Detect clips that overlap another clip on the same track. */
export function findOverlappingClipIds(track: TimelineTrackData): Set<string> {
  const overlaps = new Set<string>();
  const sorted = [...track.clips].sort((a, b) => a.startSec - b.startSec);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    const aEnd = a.startSec + a.durationSec;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      if (b.startSec < aEnd - OVERLAP_EPSILON_SEC) {
        overlaps.add(a.id);
        overlaps.add(b.id);
      } else {
        break;
      }
    }
  }
  return overlaps;
}

export interface ParsedScriptLine {
  speaker: string;
  text: string;
}

/**
 * Parse multi-character dialogue scripts of the form:
 *   Host: Welcome everyone!
 *   Guest: [laugh] Happy to be here.
 * Continuation lines without `Speaker:` attach to the preceding speaker, or
 * fallbackSpeaker when starting without a label.
 */
export function parseDialogueScript(
  rawScript: string,
  fallbackSpeaker = 'Narrator'
): ParsedScriptLine[] {
  const lines = rawScript.replace(/\r\n/g, '\n').split('\n');
  const out: ParsedScriptLine[] = [];
  const speakerRe = /^([^:\n]{1,40}?)\s*:\s*(.+)$/;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const match = speakerRe.exec(line);
    if (match) {
      const speaker = match[1].trim();
      const text = match[2].trim();
      // Ignore URL-like prefixes such as https: or http:
      if (/^https?$/i.test(speaker)) {
        if (out.length > 0) {
          out[out.length - 1].text = `${out[out.length - 1].text} ${line}`;
        } else {
          out.push({ speaker: fallbackSpeaker, text: line });
        }
        continue;
      }
      if (speaker && text) {
        out.push({ speaker, text });
        continue;
      }
    }
    if (out.length > 0) {
      out[out.length - 1].text = `${out[out.length - 1].text} ${line}`;
    } else {
      out.push({ speaker: fallbackSpeaker, text: line });
    }
  }
  return out;
}

export function buildDemoTimelineTracks(voices: Voice[]): TimelineTrackData[] {
  const defaultHostVoice = pickReadyDefaultVoice(voices, 'en-US-AriaNeural', 0);
  const defaultGuestVoice = pickReadyDefaultVoice(voices, 'en-US-GuyNeural', 1);
  return [
    {
      id: 'track-1',
      name: 'Host',
      voiceId: defaultHostVoice,
      color: TIMELINE_CHARACTER_COLORS[0],
      volume: 0.9,
      pan: -0.15,
      isMuted: false,
      isSoloed: false,
      clips: [
        {
          id: 'clip-1',
          startSec: 0.3,
          durationSec: 4.5,
          text: 'Welcome to VoxForge Studio. Today we examine neural synthesis and multi-speaker storytelling.',
          voiceId: defaultHostVoice,
          speed: 1.0,
          isSynthesized: false,
        },
        {
          id: 'clip-3',
          startSec: 9.5,
          durationSec: 5.0,
          text: 'Notice how each character keeps their own voice, mix level, and cached audio.',
          voiceId: defaultHostVoice,
          speed: 1.0,
          isSynthesized: false,
        },
      ],
    },
    {
      id: 'track-2',
      name: 'Guest',
      voiceId: defaultGuestVoice,
      color: TIMELINE_CHARACTER_COLORS[1],
      volume: 0.85,
      pan: 0.2,
      isMuted: false,
      isSoloed: false,
      clips: [
        {
          id: 'clip-2',
          startSec: 5.2,
          durationSec: 4.0,
          text: 'Indeed. [laugh] Keeping generated audio saved across sessions makes editing effortless.',
          voiceId: defaultGuestVoice,
          speed: 1.0,
          isSynthesized: false,
        },
      ],
    },
  ];
}

export function serializeTimelineProject(snapshot: TimelineProjectSnapshot): string {
  return JSON.stringify(
    {
      version: 1,
      projectName: snapshot.projectName,
      zoomPxPerSec: snapshot.zoomPxPerSec,
      autoSequence: snapshot.autoSequence,
      gapSec: snapshot.gapSec,
      activeTrackId: snapshot.activeTrackId,
      ...(snapshot.voiceOver ? { voiceOver: snapshot.voiceOver } : {}),
      ...(snapshot.markers && snapshot.markers.length > 0
        ? {
            markers: snapshot.markers.map((m) => ({
              id: m.id,
              timeSec: Math.round(Math.max(0, m.timeSec) * 100) / 100,
              label: m.label.trim().slice(0, 80) || 'Marker',
              ...(m.color ? { color: m.color } : {}),
            })),
          }
        : {}),
      tracks: snapshot.tracks.map((t) => ({
        id: t.id,
        name: t.name,
        voiceId: t.voiceId,
        color: t.color,
        volume: t.volume,
        pan: t.pan,
        isMuted: t.isMuted,
        isSoloed: t.isSoloed,
        ...(t.isLocked ? { isLocked: true } : {}),
        clips: t.clips.map((c) => ({
          id: c.id,
          startSec: c.startSec,
          durationSec: c.durationSec,
          text: c.text,
          voiceId: c.voiceId,
          speed: c.speed ?? 1.0,
          ...(c.instruct?.trim() ? { instruct: c.instruct.trim() } : {}),
          isSynthesized: c.isSynthesized,
          audioRev: c.audioRev ?? 0,
          backend: c.backend,
          ...(c.pinnedStart ? { pinnedStart: true } : {}),
          ...(clampClipGainDb(c.gainDb) !== 0 ? { gainDb: clampClipGainDb(c.gainDb) } : {}),
          ...(clampClipFadeSec(c.fadeInSec, c.durationSec) > 0
            ? { fadeInSec: clampClipFadeSec(c.fadeInSec, c.durationSec) }
            : {}),
          ...(clampClipFadeSec(c.fadeOutSec, c.durationSec) > 0
            ? { fadeOutSec: clampClipFadeSec(c.fadeOutSec, c.durationSec) }
            : {}),
          ...(typeof c.targetDurationSec === 'number' &&
          Number.isFinite(c.targetDurationSec) &&
          c.targetDurationSec > 0
            ? { targetDurationSec: Math.round(c.targetDurationSec * 10) / 10 }
            : {}),
          ...(typeof c.fitStretch === 'number' &&
          Number.isFinite(c.fitStretch) &&
          Math.abs(c.fitStretch - 1) > 0.005
            ? { fitStretch: Math.round(Math.max(0.75, Math.min(1.6, c.fitStretch)) * 100) / 100 }
            : {}),
          ...(c.sourceAudioClipId && c.sourceAudioClipId !== c.id
            ? { sourceAudioClipId: c.sourceAudioClipId }
            : {}),
          ...(typeof c.sourceOffsetSec === 'number' && c.sourceOffsetSec > 0
            ? { sourceOffsetSec: c.sourceOffsetSec }
            : {}),
          ...(typeof c.sourceDurationSec === 'number' &&
          Number.isFinite(c.sourceDurationSec) &&
          c.sourceDurationSec > 0
            ? { sourceDurationSec: c.sourceDurationSec }
            : {}),
        })),
      })),
    },
    null,
    2
  );
}

export function deserializeTimelineProject(raw: string): TimelineProjectSnapshot | null {
  try {
    const parsed = JSON.parse(raw) as Partial<TimelineProjectSnapshot>;
    if (!parsed || !Array.isArray(parsed.tracks)) return null;
    const tracks: TimelineTrackData[] = [];
    for (let i = 0; i < parsed.tracks.length; i++) {
      const t = parsed.tracks[i] as Partial<TimelineTrackData>;
      if (!t || typeof t.id !== 'string' || typeof t.name !== 'string') continue;
      const clips: TimelineClipData[] = Array.isArray(t.clips)
        ? (t.clips as Partial<TimelineClipData>[])
            .filter(
              (c): c is Partial<TimelineClipData> & { id: string; text: string } =>
                Boolean(c && typeof c.id === 'string' && typeof c.text === 'string')
            )
            .map((c) => ({
              id: c.id,
              startSec: Number.isFinite(c.startSec) ? Math.max(0, Number(c.startSec)) : 0,
              durationSec:
                Number.isFinite(c.durationSec) && Number(c.durationSec) > 0
                  ? Number(c.durationSec)
                  : estimateClipDurationSec(c.text),
              text: c.text,
              voiceId: typeof c.voiceId === 'string' ? c.voiceId : String(t.voiceId || ''),
              speed:
                Number.isFinite(c.speed) && Number(c.speed) > 0
                  ? Math.max(0.5, Math.min(2.0, Number(c.speed)))
                  : 1.0,
              ...(typeof c.instruct === 'string' && c.instruct.trim()
                ? { instruct: c.instruct.trim() }
                : {}),
              isSynthesized: Boolean(c.isSynthesized),
              audioRev: typeof c.audioRev === 'number' ? c.audioRev : 0,
              ...(typeof c.backend === 'string' ? { backend: c.backend } : {}),
              ...(c.pinnedStart === true ? { pinnedStart: true } : {}),
              ...(typeof c.sourceAudioClipId === 'string' &&
              c.sourceAudioClipId.trim() &&
              c.sourceAudioClipId !== c.id
                ? { sourceAudioClipId: c.sourceAudioClipId }
                : {}),
              ...(Number.isFinite(c.sourceOffsetSec) && Number(c.sourceOffsetSec) > 0
                ? { sourceOffsetSec: Math.round(Number(c.sourceOffsetSec) * 100) / 100 }
                : {}),
              ...(Number.isFinite(c.sourceDurationSec) && Number(c.sourceDurationSec) > 0
                ? { sourceDurationSec: Number(c.sourceDurationSec) }
                : {}),
              ...(Number.isFinite(c.targetDurationSec) && Number(c.targetDurationSec) > 0
                ? { targetDurationSec: Math.round(Number(c.targetDurationSec) * 10) / 10 }
                : {}),
              ...(Number.isFinite(c.fitStretch) && Math.abs(Number(c.fitStretch) - 1) > 0.005
                ? {
                    fitStretch:
                      Math.round(Math.max(0.75, Math.min(1.6, Number(c.fitStretch))) * 100) / 100,
                  }
                : {}),
              ...(clampClipGainDb(c.gainDb) !== 0 ? { gainDb: clampClipGainDb(c.gainDb) } : {}),
              ...(clampClipFadeSec(c.fadeInSec) > 0
                ? { fadeInSec: clampClipFadeSec(c.fadeInSec) }
                : {}),
              ...(clampClipFadeSec(c.fadeOutSec) > 0
                ? { fadeOutSec: clampClipFadeSec(c.fadeOutSec) }
                : {}),
            }))
        : [];
      tracks.push({
        id: t.id,
        name: t.name,
        voiceId: typeof t.voiceId === 'string' ? t.voiceId : '',
        color: typeof t.color === 'string' && t.color.trim() ? t.color : pickTimelineColor(i),
        volume: Number.isFinite(t.volume) ? Math.max(0, Math.min(1, Number(t.volume))) : 0.85,
        pan: Number.isFinite(t.pan) ? Math.max(-1, Math.min(1, Number(t.pan))) : 0,
        isMuted: Boolean(t.isMuted),
        isSoloed: Boolean(t.isSoloed),
        ...(t.isLocked === true ? { isLocked: true } : {}),
        clips,
      });
    }
    const activeTrackId =
      typeof parsed.activeTrackId === 'string' &&
      tracks.some((t) => t.id === parsed.activeTrackId)
        ? parsed.activeTrackId
        : tracks[0]?.id || '';
    const rawVo = parsed.voiceOver as Partial<TimelineVoiceOverSettings> | undefined;
    const validLufs: LoudnessTargetLufs =
      rawVo?.targetLufs === -14 || rawVo?.targetLufs === -16 || rawVo?.targetLufs === -23
        ? rawVo.targetLufs
        : null;
    const voiceOver: TimelineVoiceOverSettings | undefined = rawVo
      ? {
          panelOpen: Boolean(rawVo.panelOpen),
          bgmFileName:
            typeof rawVo.bgmFileName === 'string' && rawVo.bgmFileName.trim()
              ? rawVo.bgmFileName.trim().slice(0, 160)
              : null,
          bgmVolume: Number.isFinite(rawVo.bgmVolume)
            ? Math.max(0, Math.min(1, Number(rawVo.bgmVolume)))
            : DEFAULT_VOICE_OVER_SETTINGS.bgmVolume,
          bgmMuted: Boolean(rawVo.bgmMuted),
          bgmOffsetSec: Number.isFinite(rawVo.bgmOffsetSec)
            ? Math.max(0, Math.round(Number(rawVo.bgmOffsetSec) * 10) / 10)
            : DEFAULT_VOICE_OVER_SETTINGS.bgmOffsetSec,
          bgmLoop:
            typeof rawVo.bgmLoop === 'boolean'
              ? rawVo.bgmLoop
              : DEFAULT_VOICE_OVER_SETTINGS.bgmLoop,
          bgmFadeInSec: Number.isFinite(rawVo.bgmFadeInSec)
            ? Math.max(0, Math.min(10, Math.round(Number(rawVo.bgmFadeInSec) * 10) / 10))
            : DEFAULT_VOICE_OVER_SETTINGS.bgmFadeInSec,
          bgmFadeOutSec: Number.isFinite(rawVo.bgmFadeOutSec)
            ? Math.max(0, Math.min(10, Math.round(Number(rawVo.bgmFadeOutSec) * 10) / 10))
            : DEFAULT_VOICE_OVER_SETTINGS.bgmFadeOutSec,
          duckingEnabled:
            typeof rawVo.duckingEnabled === 'boolean'
              ? rawVo.duckingEnabled
              : DEFAULT_VOICE_OVER_SETTINGS.duckingEnabled,
          duckDb: Number.isFinite(rawVo.duckDb)
            ? Math.max(-24, Math.min(-3, Math.round(Number(rawVo.duckDb))))
            : DEFAULT_VOICE_OVER_SETTINGS.duckDb,
          videoOriginalVolume: Number.isFinite(rawVo.videoOriginalVolume)
            ? Math.max(0, Math.min(1, Number(rawVo.videoOriginalVolume)))
            : DEFAULT_VOICE_OVER_SETTINGS.videoOriginalVolume,
          videoMuted: Boolean(rawVo.videoMuted),
          exportMode: rawVo.exportMode === 'replace' ? 'replace' : 'mix',
          targetLufs: validLufs,
        }
      : undefined;
    const markers: TimelineMarkerData[] = Array.isArray(parsed.markers)
      ? (parsed.markers as Partial<TimelineMarkerData>[])
          .filter(
            (m): m is Partial<TimelineMarkerData> & { id: string; timeSec: number } =>
              Boolean(m && typeof m.id === 'string' && Number.isFinite(m.timeSec))
          )
          .map((m) => ({
            id: m.id,
            timeSec: Math.round(Math.max(0, m.timeSec) * 100) / 100,
            label: typeof m.label === 'string' && m.label.trim() ? m.label.trim().slice(0, 80) : 'Marker',
            ...(typeof m.color === 'string' && m.color.trim() ? { color: m.color } : {}),
          }))
          .sort((a, b) => a.timeSec - b.timeSec)
      : [];
    return {
      version: 1,
      projectName:
        typeof parsed.projectName === 'string' && parsed.projectName.trim()
          ? parsed.projectName.trim().slice(0, 80)
          : 'Untitled Story',
      zoomPxPerSec: Number.isFinite(parsed.zoomPxPerSec)
        ? Math.max(MIN_ZOOM_PX_PER_SEC, Math.min(MAX_ZOOM_PX_PER_SEC, Number(parsed.zoomPxPerSec)))
        : 45,
      autoSequence: typeof parsed.autoSequence === 'boolean' ? parsed.autoSequence : true,
      gapSec: Number.isFinite(parsed.gapSec) ? Math.max(0, Math.min(5, Number(parsed.gapSec))) : 0.35,
      activeTrackId,
      tracks,
      ...(markers.length > 0 ? { markers } : {}),
      ...(voiceOver ? { voiceOver } : {}),
    };
  } catch {
    return null;
  }
}

export function loadTimelineProjectFromStorage(): TimelineProjectSnapshot | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(TIMELINE_STORAGE_KEY);
    return raw ? deserializeTimelineProject(raw) : null;
  } catch (err) {
    console.warn('Failed to load timeline project from localStorage:', err);
    return null;
  }
}

export function saveTimelineProjectToStorage(snapshot: TimelineProjectSnapshot): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    window.localStorage.setItem(TIMELINE_STORAGE_KEY, serializeTimelineProject(snapshot));
    return true;
  } catch (err) {
    console.warn('Failed to persist timeline project to localStorage:', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// In-memory + IndexedDB audio blob vault (survives tab switches AND restarts)
// ---------------------------------------------------------------------------
interface CachedBlobEntry {
  blob: Blob;
  /** Present on new entries; legacy stored Blobs have no fingerprint. */
  fingerprint?: string;
}

const memoryBlobCache = new Map<string, CachedBlobEntry>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

/**
 * New renders are stored under a content-fingerprint key so an edit + undo (or
 * two different versions of the same clip id) can both stay cached. Legacy
 * unfingerprinted entries remain readable under their bare clip id.
 */
function blobCacheKey(clipId: string, fingerprint?: string): string {
  return fingerprint ? `${clipId}::${fingerprint}` : clipId;
}

function normalizeCachedEntry(value: unknown): CachedBlobEntry | null {
  if (value instanceof Blob) return { blob: value };
  if (value && typeof value === 'object') {
    const record = value as { blob?: unknown; fingerprint?: unknown };
    if (record.blob instanceof Blob) {
      return {
        blob: record.blob,
        fingerprint: typeof record.fingerprint === 'string' ? record.fingerprint : undefined,
      };
    }
  }
  return null;
}

function entryMatchesFingerprint(entry: CachedBlobEntry, fingerprint?: string): boolean {
  if (!fingerprint) return true;
  // Legacy blobs predate fingerprints; accept them so existing saved work is kept.
  return !entry.fingerprint || entry.fingerprint === fingerprint;
}

function openTimelineDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(TIMELINE_DB_NAME, TIMELINE_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(TIMELINE_DB_STORE)) {
            db.createObjectStore(TIMELINE_DB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          console.warn('Timeline IndexedDB open failed:', req.error);
          resolve(null);
        };
      } catch (err) {
        console.warn('Timeline IndexedDB unavailable:', err);
        resolve(null);
      }
    });
  }
  return dbPromise;
}

export function getCachedClipAudioBlob(
  clipId: string,
  fingerprint?: string,
  allowLegacy = true
): Blob | undefined {
  if (fingerprint) {
    const versioned = memoryBlobCache.get(blobCacheKey(clipId, fingerprint));
    if (versioned) return versioned.blob;
    if (!allowLegacy) return undefined;
  }
  const entry = memoryBlobCache.get(clipId);
  if (!entry || !entryMatchesFingerprint(entry, fingerprint)) return undefined;
  return entry.blob;
}

export async function saveClipAudioBlob(
  clipId: string,
  blob: Blob,
  fingerprint?: string
): Promise<boolean> {
  const entry: CachedBlobEntry = fingerprint ? { blob, fingerprint } : { blob };
  const key = blobCacheKey(clipId, fingerprint);
  memoryBlobCache.set(key, entry);
  const db = await openTimelineDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(TIMELINE_DB_STORE, 'readwrite');
      tx.objectStore(TIMELINE_DB_STORE).put(entry, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => {
        console.warn(`Failed to save audio blob for clip ${clipId}:`, tx.error);
        resolve(false);
      };
    } catch (err) {
      console.warn(`Failed to write clip ${clipId} to IndexedDB:`, err);
      resolve(false);
    }
  });
}

export async function loadClipAudioBlob(
  clipId: string,
  fingerprint?: string,
  allowLegacy = true
): Promise<Blob | undefined> {
  const readKey = async (key: string): Promise<CachedBlobEntry | null | undefined> => {
    const cached = memoryBlobCache.get(key);
    if (cached) return cached;
    const db = await openTimelineDb();
    if (!db) return undefined;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(TIMELINE_DB_STORE, 'readonly');
        const req = tx.objectStore(TIMELINE_DB_STORE).get(key);
        req.onsuccess = () => {
          const entry = normalizeCachedEntry(req.result);
          if (entry) memoryBlobCache.set(key, entry);
          resolve(entry);
        };
        req.onerror = () => {
          console.warn(`Failed to load audio blob for clip ${clipId}:`, req.error);
          resolve(undefined);
        };
      } catch (err) {
        console.warn(`Failed to read clip ${clipId} from IndexedDB:`, err);
        resolve(undefined);
      }
    });
  };

  if (fingerprint) {
    const versioned = await readKey(blobCacheKey(clipId, fingerprint));
    if (versioned && entryMatchesFingerprint(versioned, fingerprint)) return versioned.blob;
    if (!allowLegacy) return undefined;
  }
  const legacy = await readKey(clipId);
  if (legacy && entryMatchesFingerprint(legacy, fingerprint)) return legacy.blob;
  return undefined;
}

export async function deleteClipAudioBlobs(clipIds: string[]): Promise<void> {
  if (clipIds.length === 0) return;
  const matchesClip = (key: string, id: string) => key === id || key.startsWith(`${id}::`);
  for (const id of clipIds) {
    for (const key of Array.from(memoryBlobCache.keys())) {
      if (matchesClip(key, id)) memoryBlobCache.delete(key);
    }
  }
  const db = await openTimelineDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(TIMELINE_DB_STORE, 'readwrite');
      const store = tx.objectStore(TIMELINE_DB_STORE);
      const keysReq = store.getAllKeys();
      keysReq.onsuccess = () => {
        for (const rawKey of keysReq.result) {
          const key = String(rawKey);
          for (const id of clipIds) {
            if (matchesClip(key, id)) store.delete(rawKey);
          }
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        console.warn('Failed to delete clip audio blobs:', tx.error);
        resolve();
      };
    } catch (err) {
      console.warn('Failed to delete clip audio blobs from IndexedDB:', err);
      resolve();
    }
  });
}

export async function clearAllClipAudioBlobs(): Promise<void> {
  memoryBlobCache.clear();
  const db = await openTimelineDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(TIMELINE_DB_STORE, 'readwrite');
      tx.objectStore(TIMELINE_DB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        console.warn('Failed to clear timeline IndexedDB store:', tx.error);
        resolve();
      };
    } catch (err) {
      console.warn('Failed to clear timeline IndexedDB:', err);
      resolve();
    }
  });
}

export async function loadAllClipAudioBlobs(
  clipIds: string[],
  fingerprints?: Record<string, string>,
  allowLegacy = true
): Promise<Map<string, Blob>> {
  const result = new Map<string, Blob>();
  await Promise.all(
    clipIds.map(async (id) => {
      const blob = await loadClipAudioBlob(id, fingerprints?.[id], allowLegacy);
      if (blob) result.set(id, blob);
    })
  );
  return result;
}

const MASTER_CACHE_PREFIX = 'master:';

/** Save a finished master WAV keyed by the tracks/audio fingerprint. */
export async function saveMasterAudioBlob(fingerprint: string, blob: Blob): Promise<boolean> {
  return saveClipAudioBlob(`${MASTER_CACHE_PREFIX}${fingerprint}`, blob);
}

/** Load a previously rendered master WAV for unchanged timeline settings. */
export async function loadMasterAudioBlob(fingerprint: string): Promise<Blob | undefined> {
  return loadClipAudioBlob(`${MASTER_CACHE_PREFIX}${fingerprint}`);
}

export function getCachedMasterAudioBlob(fingerprint: string): Blob | undefined {
  return getCachedClipAudioBlob(`${MASTER_CACHE_PREFIX}${fingerprint}`);
}

const BED_AUDIO_KEY = '__voiceover_bgm__';

/** Persist the optional Voice-Over background music / audio bed in IndexedDB. */
export async function saveBedAudioBlob(blob: Blob): Promise<boolean> {
  return saveClipAudioBlob(BED_AUDIO_KEY, blob);
}

/** Load the persisted Voice-Over background music / audio bed if present. */
export async function loadBedAudioBlob(): Promise<Blob | undefined> {
  return loadClipAudioBlob(BED_AUDIO_KEY);
}

export function getCachedBedAudioBlob(): Blob | undefined {
  return getCachedClipAudioBlob(BED_AUDIO_KEY);
}

export async function deleteBedAudioBlob(): Promise<void> {
  await deleteClipAudioBlobs([BED_AUDIO_KEY]);
}
