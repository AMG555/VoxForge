import type { DubLineResult } from '../types';

/** Shared localStorage key for the Edge-TTS online relay disclosure. */
export const EDGE_TTS_CLOUD_ACK_KEY = 'voxforge_edge_tts_cloud_ack';

export function hasEdgeCloudAcknowledgment(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(EDGE_TTS_CLOUD_ACK_KEY) === 'true';
  } catch {
    return false;
  }
}

export function acknowledgeEdgeCloud(): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(EDGE_TTS_CLOUD_ACK_KEY, 'true');
    }
  } catch {
    // Private mode / quota failures still allow the current session to proceed.
  }
}

export interface ParsedDubLine {
  speaker: string;
  text: string;
  startSeconds?: number;
}

function parseTimeMarker(raw: string): number | undefined {
  const value = raw.trim().replace(/s$/i, '');
  if (!value) return undefined;
  if (value.includes(':')) {
    const parts = value.split(':').map((part) => Number(part));
    if (parts.some((part) => !Number.isFinite(part) || part < 0)) return undefined;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return undefined;
  }
  const secs = Number(value);
  return Number.isFinite(secs) && secs >= 0 ? secs : undefined;
}

/**
 * Parse a dialogue script into speaker-tagged lines.
 *
 * Supports `Speaker: text` and optional cue offsets such as
 * `Speaker [00:05]: text`, `Speaker (5.5s): text`, or `Speaker [12]: text`.
 * Unlabelled continuation lines attach to the preceding speaker.
 */
export function parseDubbingScript(rawScript: string, fallbackSpeaker = 'Narrator'): ParsedDubLine[] {
  const lines = rawScript.replace(/\r\n/g, '\n').split('\n');
  const out: ParsedDubLine[] = [];
  const speakerRe =
    /^([^:\n]{1,48}?)(?:\s*[\[(]\s*(?:at\s+)?((?:\d{1,2}:)?\d{1,2}(?:\.\d+)?)\s*s?\s*[\])])?\s*:\s*(.+)$/i;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const match = speakerRe.exec(line);
    if (match) {
      const speaker = match[1].trim();
      const text = match[3].trim();
      if (/^https?$/i.test(speaker)) {
        if (out.length > 0) {
          out[out.length - 1].text = `${out[out.length - 1].text} ${line}`;
        } else {
          out.push({ speaker: fallbackSpeaker, text: line });
        }
        continue;
      }
      if (speaker && text) {
        const startSeconds = match[2] !== undefined ? parseTimeMarker(match[2]) : undefined;
        out.push(
          startSeconds !== undefined
            ? { speaker, text, startSeconds }
            : { speaker, text }
        );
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

export function formatSrtTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSecs = Math.floor(totalMs / 1000);
  const secs = totalSecs % 60;
  const totalMins = Math.floor(totalSecs / 60);
  const mins = totalMins % 60;
  const hours = Math.floor(totalMins / 60);
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(
    secs
  ).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export interface SrtCueInput {
  startSeconds: number;
  durationSeconds: number;
  speaker?: string;
  text: string;
}

export function generateSrt(cues: SrtCueInput[]): string {
  return cues
    .filter((cue) => cue.text.trim().length > 0)
    .map((cue, index) => {
      const start = Math.max(0, cue.startSeconds);
      const end = Math.max(start + 0.05, start + Math.max(0.05, cue.durationSeconds));
      const prefix = cue.speaker?.trim() ? `${cue.speaker.trim()}: ` : '';
      return `${index + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${prefix}${cue.text.trim()}\n`;
    })
    .join('\n');
}

export function dubCuesFromResult(
  lines: DubLineResult[],
  texts: string[],
  speakers?: string[]
): SrtCueInput[] {
  return lines.map((line, index) => ({
    startSeconds: line.start_seconds,
    durationSeconds: line.duration_seconds,
    speaker: speakers?.[index] || line.speaker,
    text: texts[index] ?? '',
  }));
}

export function base64ToBlob(base64: string, contentType = 'application/octet-stream'): Blob {
  const clean = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: contentType });
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Read duration from a standard RIFF/WAVE buffer without decoding audio. */
export function parseWavDurationMs(buffer: ArrayBuffer): number | null {
  const view = new DataView(buffer);
  if (view.byteLength < 44) return null;
  const readTag = (offset: number) =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );
  if (readTag(0) !== 'RIFF' || readTag(8) !== 'WAVE') return null;

  let byteRate = 0;
  let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= view.byteLength) {
    const tag = readTag(offset);
    const size = view.getUint32(offset + 4, true);
    if (tag === 'fmt ' && offset + 20 <= view.byteLength) {
      byteRate = view.getUint32(offset + 16, true);
    } else if (tag === 'data') {
      dataSize = Math.min(size, view.byteLength - offset - 8);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (!byteRate || byteRate <= 0 || dataSize <= 0) return null;
  return Math.round((dataSize / byteRate) * 1000);
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Web Crypto SHA-256 is unavailable in this environment.');
  }
  const source = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

// ---------------------------------------------------------------------------
// Minimal store-only ZIP writer (no runtime dependencies) for audiobook export.
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  name: string;
  bytes: Uint8Array;
}

export function buildStoreZip(entries: ZipEntryInput[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const prepared = entries.map((entry) => ({
    nameBytes: encoder.encode(entry.name),
    data: entry.bytes,
    crc: crc32(entry.bytes),
  }));

  let localSize = 0;
  let centralSize = 0;
  for (const entry of prepared) {
    localSize += 30 + entry.nameBytes.length + entry.data.length;
    centralSize += 46 + entry.nameBytes.length;
  }
  const totalSize = localSize + centralSize + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  let offset = 0;

  const writeU16 = (value: number) => {
    view.setUint16(offset, value & 0xffff, true);
    offset += 2;
  };
  const writeU32 = (value: number) => {
    view.setUint32(offset, value >>> 0, true);
    offset += 4;
  };

  const localOffsets: number[] = [];
  for (const entry of prepared) {
    localOffsets.push(offset);
    writeU32(0x04034b50);
    writeU16(20);
    writeU16(0x0800);
    writeU16(0);
    writeU16(0);
    writeU16(0);
    writeU32(entry.crc);
    writeU32(entry.data.length);
    writeU32(entry.data.length);
    writeU16(entry.nameBytes.length);
    writeU16(0);
    out.set(entry.nameBytes, offset);
    offset += entry.nameBytes.length;
    out.set(entry.data, offset);
    offset += entry.data.length;
  }

  const centralStart = offset;
  prepared.forEach((entry, index) => {
    writeU32(0x02014b50);
    writeU16(20);
    writeU16(20);
    writeU16(0x0800);
    writeU16(0);
    writeU16(0);
    writeU16(0);
    writeU32(entry.crc);
    writeU32(entry.data.length);
    writeU32(entry.data.length);
    writeU16(entry.nameBytes.length);
    writeU16(0);
    writeU16(0);
    writeU16(0);
    writeU16(0);
    writeU32(0);
    writeU32(localOffsets[index]);
    out.set(entry.nameBytes, offset);
    offset += entry.nameBytes.length;
  });

  writeU32(0x06054b50);
  writeU16(0);
  writeU16(0);
  writeU16(prepared.length);
  writeU16(prepared.length);
  writeU32(offset - centralStart);
  writeU32(centralStart);
  writeU16(0);

  return out;
}

// ---------------------------------------------------------------------------
// Generation progress helpers (shared by Dubbing, Audiobooks, Stories timeline)
// ---------------------------------------------------------------------------

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export type DubProgressStage =
  | 'starting'
  | 'line_start'
  | 'line_done'
  | 'mixing'
  | 'mastering'
  | 'encoding';

/**
 * Overall pipeline percent for a dubbing render. Line synthesis owns the first
 * 85% in proportion to completed lines; the remaining stages get labelled
 * checkpoints so the bar never claims audio is finished before the server has
 * mixed, optionally mastered, and encoded it.
 */
export function dubProgressPercent(
  stage: DubProgressStage,
  completedLines: number,
  lineCount: number
): number {
  const total = Math.max(0, Math.floor(lineCount));
  const completed = Math.max(0, Math.min(total, Math.floor(completedLines)));
  const synthesisPercent = total > 0 ? Math.min(85, Math.floor((completed / total) * 85)) : 0;
  switch (stage) {
    case 'starting':
      return 0;
    case 'line_start':
    case 'line_done':
      return synthesisPercent;
    case 'mixing':
      return 90;
    case 'mastering':
      return 94;
    case 'encoding':
      return 97;
    default:
      return synthesisPercent;
  }
}

export type QueueProgressStage = 'synthesizing' | 'saving' | 'checkpointing';

/**
 * Chapter-queue progress for Audiobooks. Only whole completed chapters are
 * counted, with a small, labelled fractional step while the current chapter is
 * being hashed/checkpointed so the bar does not jump straight from 0 to 100.
 */
export function queueProgressPercent(
  stage: QueueProgressStage,
  completedChapters: number,
  totalChapters: number
): number {
  const total = Math.max(0, Math.floor(totalChapters));
  if (total === 0) return 0;
  const completed = Math.max(0, Math.min(total, Math.floor(completedChapters)));
  const stageFraction = stage === 'saving' ? 0.5 : stage === 'checkpointing' ? 0.85 : 0;
  return clampInt(((completed + stageFraction) / total) * 100, 0, 100);
}

export type TimelineProgressMode = 'clips' | 'master';
export type TimelineProgressStage = 'synthesizing' | 'loading' | 'mixing' | 'encoding';

/**
 * Stories & Podcasts render progress. Render-all is purely per-clip, while a
 * master export spends the first 85% synthesizing/loading clips and the rest on
 * mixing/encoding, so the bar stays monotonic across both phases.
 */
export function timelineProgressPercent(
  mode: TimelineProgressMode,
  stage: TimelineProgressStage,
  done: number,
  total: number
): number {
  const safeTotal = Math.max(0, Math.floor(total));
  const safeDone = Math.max(0, Math.min(safeTotal, Math.floor(done)));
  if (mode === 'clips') {
    if (stage === 'mixing') return 95;
    if (stage === 'encoding') return 98;
    return safeTotal > 0 ? clampInt((safeDone / safeTotal) * 100, 0, 100) : 0;
  }
  if (stage === 'mixing') return 92;
  if (stage === 'encoding') return 97;
  return safeTotal > 0 ? Math.min(85, Math.round(clamp01(safeDone / safeTotal) * 85)) : 0;
}
