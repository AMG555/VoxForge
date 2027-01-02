import type { Voice } from '../types';

export function isCustomVoice(v: Voice | null | undefined): boolean {
  if (!v) return false;
  return (
    Boolean(v.tags?.some((t) => ['cloned', 'designed', 'blended', 'imported', 'custom'].includes(t))) ||
    v.id.startsWith('cloned-') ||
    v.id.startsWith('studio-cloned-') ||
    v.id.startsWith('qwen3-cloned-') ||
    v.id.startsWith('designed-') ||
    v.id.startsWith('blended-') ||
    v.id.startsWith('studio-blended-') ||
    v.id.startsWith('qwen3-blended-') ||
    v.id.startsWith('persona-') ||
    v.id.startsWith('custom-')
  );
}

export function isServerBackedClone(v: Voice): boolean {
  return (
    v.tags?.includes('cloned') === true ||
    v.id.startsWith('studio-cloned-') ||
    v.id.startsWith('qwen3-cloned-') ||
    v.id.startsWith('cloned-')
  );
}

export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00.00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const cs = Math.floor((seconds - Math.floor(seconds)) * 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export function compactEngineCode(engineId?: string): string {
  const id = (engineId || '').toLowerCase();
  if (id === 'studio-engine' || id.includes('qwen')) return 'STUDIO';
  if (id.includes('edge')) return 'EDGE';
  if (id.includes('piper')) return 'PIPER';
  if (id.includes('kokoro')) return 'KOKORO';
  if (id.includes('router') || id.includes('openai')) return 'ROUTER';
  if (id.includes('omnivoice')) return 'OMNI';
  return id ? id.toUpperCase().slice(0, 6) : 'LOCAL';
}

/**
 * Fallback label for a voice identifier that is not present in the loaded
 * voice catalog. Never expose raw legacy `qwen3-*` profile IDs in UI text.
 */
export function getVoiceFallbackDisplayName(voiceId?: string | null): string {
  const raw = (voiceId || '').trim();
  if (!raw) return 'Unknown voice';
  const normalized = raw.toLowerCase();
  if (
    normalized.startsWith('studio-cloned-') ||
    normalized.startsWith('qwen3-cloned-') ||
    normalized.startsWith('cloned-')
  )
    return 'Cloned voice';
  if (
    normalized.startsWith('studio-blended-') ||
    normalized.startsWith('qwen3-blended-') ||
    normalized.startsWith('blended-')
  )
    return 'Blended voice';
  if (normalized.startsWith('designed-')) return 'Designed voice';
  if (normalized.startsWith('persona-')) return 'Voice profile';
  if (normalized.includes('qwen')) return 'Studio voice';
  return raw;
}

const peakEnvelopeCache = new Map<string, Float32Array>();
let sharedDecodeCtx: AudioContext | null = null;

function getSharedDecodeCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtxClass = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtxClass) return null;
  if (!sharedDecodeCtx || sharedDecodeCtx.state === 'closed') {
    sharedDecodeCtx = new AudioCtxClass();
  }
  return sharedDecodeCtx;
}

export async function decodePeakEnvelope(src: string, buckets = 96): Promise<Float32Array | null> {
  if (!src) return null;
  const cacheKey = `${buckets}:${src}`;
  const cached = peakEnvelopeCache.get(cacheKey);
  if (cached) return cached;

  const ctx = getSharedDecodeCtx();
  if (!ctx) return null;

  try {
    const res = await fetch(src);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    const decoded = await ctx.decodeAudioData(buf.slice(0));
    const channel = decoded.getChannelData(0);
    const peaks = new Float32Array(buckets);
    const blockSize = Math.max(1, Math.floor(channel.length / buckets));
    let maxPeak = 1e-4;
    for (let b = 0; b < buckets; b++) {
      const start = b * blockSize;
      const end = Math.min(channel.length, start + blockSize);
      let peak = 0;
      for (let i = start; i < end; i++) {
        const abs = Math.abs(channel[i]);
        if (abs > peak) peak = abs;
      }
      peaks[b] = peak;
      if (peak > maxPeak) maxPeak = peak;
    }
    for (let b = 0; b < buckets; b++) {
      peaks[b] = peaks[b] / maxPeak;
    }
    if (peakEnvelopeCache.size > 64) {
      const firstKey = peakEnvelopeCache.keys().next().value;
      if (firstKey) peakEnvelopeCache.delete(firstKey);
    }
    peakEnvelopeCache.set(cacheKey, peaks);
    return peaks;
  } catch {
    return null;
  }
}

export function formatDeviceLabel(raw?: string | null): string {
  if (!raw) return 'CPU';
  const trimmed = raw.trim();
  if (!trimmed) return 'CPU';
  if (/^(AMD64|Intel64|x86_64|ARMv8|GenuineIntel|AuthenticAMD)\b/i.test(trimmed) || /Family \d+ Model \d+/i.test(trimmed)) {
    return 'CPU';
  }
  return trimmed;
}

export function generateCryptoSafeId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Insert a paralinguistic cue tag at the textarea caret or selection range.
 * When text is selected and `tag === '[whisper]'`, wraps the selection in
 * `[whisper]...[/whisper]`. Keeps clean spacing without creating double spaces
 * or adding whitespace before trailing punctuation.
 */
export function insertTagAtSelection(
  text: string,
  tag: string,
  selection?: { start: number; end: number } | null
): { text: string; cursor: number } {
  const rawStart = selection ? Math.min(selection.start, selection.end) : text.length;
  const rawEnd = selection ? Math.max(selection.start, selection.end) : text.length;
  const start = Math.max(0, Math.min(text.length, rawStart));
  const end = Math.max(start, Math.min(text.length, rawEnd));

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

/** Tokenize spoken prompt for the teleprompter while keeping `[tag name]` cues atomic. */
export function tokenizeTeleprompterPrompt(prompt: string): string[] {
  const trimmed = prompt.trim();
  if (!trimmed) return [];
  const raw = trimmed.match(/\[[^[\]]+\]|[^[\s]+/g) ?? [];
  const out: string[] = [];
  for (const tok of raw) {
    // Attach trailing standalone punctuation (e.g. `[/whisper].` or `[sigh].`) to the
    // previous spoken word without producing orphaned punctuation chips.
    if (!isParalinguisticTagToken(tok) && /^[.,!?;:…—–"')\]}]+$/.test(tok)) {
      let prevWordIdx = -1;
      for (let i = out.length - 1; i >= 0; i--) {
        if (!isParalinguisticTagToken(out[i])) {
          prevWordIdx = i;
          break;
        }
      }
      if (prevWordIdx >= 0) {
        const prev = out[prevWordIdx];
        if (!prev.endsWith(tok) && !(tok === '.' && /[.!?]$/.test(prev))) {
          out[prevWordIdx] = prev + tok;
        }
      } else if (out.length === 0) {
        out.push(tok);
      }
      continue;
    }
    out.push(tok);
  }
  return out;
}

/** Returns true when a teleprompter token is a bracketed cue/emotion tag. */
export function isParalinguisticTagToken(token: string): boolean {
  return /^\[[^[\]]+\]$/.test(token);
}

