import type { Voice } from '../types';

export interface TimelineClipData {
  id: string;
  startSec: number;
  durationSec: number;
  text: string;
  voiceId: string;
  speed?: number;
  isSynthesized: boolean;
  /** Non-zero revision incremented whenever rendered audio is saved in IndexedDB. */
  audioRev?: number;
  /** Last synthesis backend (e.g. "omnivoice", "edge-tts") for honest display. */
  backend?: string;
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
  clips: TimelineClipData[];
}

export interface TimelineProjectSnapshot {
  version: 1;
  projectName: string;
  zoomPxPerSec: number;
  autoSequence: boolean;
  gapSec: number;
  activeTrackId: string;
  tracks: TimelineTrackData[];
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
  indexFallback = 0
): string {
  const isLocallyUsable = (v: Voice) =>
    v.engine_id !== 'mock-tts' && v.engine_id !== 'openai-router';
  const exact = voices.find((v) => v.id === preferredId && isLocallyUsable(v));
  if (exact) return exact.id;
  // Prefer zero-key ready voices: Edge-TTS neural catalog, Piper offline ONNX, Kokoro, then cloned Studio voices
  const edgeVoices = voices.filter((v) => v.engine_id === 'edge-tts');
  const piperVoices = voices.filter((v) => v.engine_id === 'piper-tts');
  const kokoroVoices = voices.filter((v) => v.engine_id === 'kokoro');
  const studioVoices = voices.filter((v) => v.engine_id === 'qwen3-tts');
  const readyPool = [...piperVoices, ...edgeVoices, ...kokoroVoices, ...studioVoices];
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
      return next === undefined ? c : { ...c, startSec: next };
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
      if (b.startSec < aEnd - 0.05) {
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
      tracks: snapshot.tracks.map((t) => ({
        id: t.id,
        name: t.name,
        voiceId: t.voiceId,
        color: t.color,
        volume: t.volume,
        pan: t.pan,
        isMuted: t.isMuted,
        isSoloed: t.isSoloed,
        clips: t.clips.map((c) => ({
          id: c.id,
          startSec: c.startSec,
          durationSec: c.durationSec,
          text: c.text,
          voiceId: c.voiceId,
          speed: c.speed ?? 1.0,
          isSynthesized: c.isSynthesized,
          audioRev: c.audioRev ?? 0,
          backend: c.backend,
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
              isSynthesized: Boolean(c.isSynthesized),
              audioRev: typeof c.audioRev === 'number' ? c.audioRev : 0,
              backend: typeof c.backend === 'string' ? c.backend : undefined,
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
        clips,
      });
    }
    const activeTrackId =
      typeof parsed.activeTrackId === 'string' &&
      tracks.some((t) => t.id === parsed.activeTrackId)
        ? parsed.activeTrackId
        : tracks[0]?.id || '';
    return {
      version: 1,
      projectName:
        typeof parsed.projectName === 'string' && parsed.projectName.trim()
          ? parsed.projectName.trim().slice(0, 80)
          : 'Untitled Story',
      zoomPxPerSec: Number.isFinite(parsed.zoomPxPerSec)
        ? Math.max(25, Math.min(90, Number(parsed.zoomPxPerSec)))
        : 45,
      autoSequence: typeof parsed.autoSequence === 'boolean' ? parsed.autoSequence : true,
      gapSec: Number.isFinite(parsed.gapSec) ? Math.max(0, Math.min(5, Number(parsed.gapSec))) : 0.35,
      activeTrackId,
      tracks,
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
const memoryBlobCache = new Map<string, Blob>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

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

export function getCachedClipAudioBlob(clipId: string): Blob | undefined {
  return memoryBlobCache.get(clipId);
}

export async function saveClipAudioBlob(clipId: string, blob: Blob): Promise<boolean> {
  memoryBlobCache.set(clipId, blob);
  const db = await openTimelineDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(TIMELINE_DB_STORE, 'readwrite');
      tx.objectStore(TIMELINE_DB_STORE).put(blob, clipId);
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

export async function loadClipAudioBlob(clipId: string): Promise<Blob | undefined> {
  const cached = memoryBlobCache.get(clipId);
  if (cached) return cached;
  const db = await openTimelineDb();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(TIMELINE_DB_STORE, 'readonly');
      const req = tx.objectStore(TIMELINE_DB_STORE).get(clipId);
      req.onsuccess = () => {
        const res = req.result;
        if (res instanceof Blob) {
          memoryBlobCache.set(clipId, res);
          resolve(res);
        } else {
          resolve(undefined);
        }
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
}

export async function deleteClipAudioBlobs(clipIds: string[]): Promise<void> {
  if (clipIds.length === 0) return;
  for (const id of clipIds) memoryBlobCache.delete(id);
  const db = await openTimelineDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(TIMELINE_DB_STORE, 'readwrite');
      const store = tx.objectStore(TIMELINE_DB_STORE);
      for (const id of clipIds) store.delete(id);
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

export async function loadAllClipAudioBlobs(clipIds: string[]): Promise<Map<string, Blob>> {
  const result = new Map<string, Blob>();
  await Promise.all(
    clipIds.map(async (id) => {
      const blob = await loadClipAudioBlob(id);
      if (blob) result.set(id, blob);
    })
  );
  return result;
}
