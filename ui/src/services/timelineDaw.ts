export type TimelineSnapMode = 'off' | 0.1 | 0.5 | 1;

export const MIN_ZOOM_PX_PER_SEC = 10;
export const MAX_ZOOM_PX_PER_SEC = 240;
export const MIN_CLIP_GAIN_DB = -24;
export const MAX_CLIP_GAIN_DB = 12;
export const MAX_CLIP_FADE_SEC = 5;

export interface RulerTick {
  sec: number;
  isMajor: boolean;
  label?: string;
}

export interface TimelineMarkerData {
  id: string;
  timeSec: number;
  label: string;
  color?: string;
}

/** Format ruler timestamp cleanly: `0:00`, `0:05`, `1:30`, or `0.5s` when zoomed in tightly. */
export function formatRulerLabel(sec: number, showTenths = false): string {
  const safe = Math.max(0, sec);
  if (showTenths && safe < 60) {
    const rounded = Math.round(safe * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
  }
  const total = Math.round(safe);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

/** Adaptive pro-DAW major/minor ruler ticks so labels never collide at any zoom level. */
export function computeRulerTicks(totalDurationSec: number, zoomPxPerSec: number): RulerTick[] {
  const safeDur = Math.max(1, Number.isFinite(totalDurationSec) ? totalDurationSec : 16);
  const safeZoom = Math.max(MIN_ZOOM_PX_PER_SEC, Math.min(MAX_ZOOM_PX_PER_SEC, zoomPxPerSec || 45));

  // Target >= ~70px between major labels
  const candidates: Array<{ major: number; minor: number; tenths?: boolean }> = [
    { major: 0.5, minor: 0.25, tenths: true },
    { major: 1, minor: 0.25, tenths: true },
    { major: 2, minor: 0.5, tenths: false },
    { major: 5, minor: 1, tenths: false },
    { major: 10, minor: 2, tenths: false },
    { major: 15, minor: 5, tenths: false },
    { major: 30, minor: 5, tenths: false },
    { major: 60, minor: 15, tenths: false },
  ];
  const chosen =
    candidates.find((c) => c.major * safeZoom >= 68) ?? candidates[candidates.length - 1];

  const ticks: RulerTick[] = [];
  const step = chosen.minor;
  const count = Math.floor((safeDur + 1e-6) / step);
  for (let i = 0; i <= count; i++) {
    const sec = Math.round(i * step * 1000) / 1000;
    const isMajor = Math.abs(sec / chosen.major - Math.round(sec / chosen.major)) < 1e-4;
    ticks.push({
      sec,
      isMajor,
      ...(isMajor ? { label: formatRulerLabel(sec, chosen.tenths) } : {}),
    });
  }
  return ticks;
}

/** Compute horizontal zoom that fits the whole timeline cleanly into the viewport. */
export function computeFitZoomPxPerSec(
  viewportWidthPx: number,
  consoleWidthPx: number,
  totalDurationSec: number
): number {
  const usable = Math.max(240, viewportWidthPx - consoleWidthPx - 28);
  const dur = Math.max(4, totalDurationSec);
  const raw = Math.floor(usable / dur);
  return Math.max(MIN_ZOOM_PX_PER_SEC, Math.min(MAX_ZOOM_PX_PER_SEC, raw));
}

export interface SnapResult {
  timeSec: number;
  snappedToSec: number | null;
}

/**
 * Snap a dragged time to magnetic targets (playhead, clip edges, markers) first,
 * falling back to the selected grid step. Pass `bypass = true` when holding Alt.
 */
export function snapTimeSec(
  rawSec: number,
  mode: TimelineSnapMode,
  targets: readonly number[],
  zoomPxPerSec: number,
  thresholdPx = 9,
  bypass = false
): SnapResult {
  const clamped = Math.max(0, rawSec);
  if (bypass || mode === 'off') {
    return { timeSec: Math.round(clamped * 100) / 100, snappedToSec: null };
  }

  const maxDeltaSec = thresholdPx / Math.max(MIN_ZOOM_PX_PER_SEC, zoomPxPerSec || 45);
  let bestTarget: number | null = null;
  let bestDist = maxDeltaSec;
  for (const t of targets) {
    if (!Number.isFinite(t) || t < 0) continue;
    const d = Math.abs(clamped - t);
    if (d <= bestDist) {
      bestDist = d;
      bestTarget = Math.round(t * 100) / 100;
    }
  }
  if (bestTarget !== null) {
    return { timeSec: bestTarget, snappedToSec: bestTarget };
  }

  const grid = Math.round(clamped / mode) * mode;
  return { timeSec: Math.max(0, Math.round(grid * 100) / 100), snappedToSec: null };
}

/** Convert decibels to linear Web Audio gain (`0 dB = 1.0`). Clamped to `[-24, +12]` dB. */
export function dbToLinearGain(gainDb?: number): number {
  const safeDb =
    typeof gainDb === 'number' && Number.isFinite(gainDb)
      ? Math.max(MIN_CLIP_GAIN_DB, Math.min(MAX_CLIP_GAIN_DB, gainDb))
      : 0;
  if (safeDb === 0) return 1;
  return Math.pow(10, safeDb / 20);
}

export function clampClipGainDb(gainDb?: number): number {
  if (typeof gainDb !== 'number' || !Number.isFinite(gainDb)) return 0;
  const clamped = Math.max(MIN_CLIP_GAIN_DB, Math.min(MAX_CLIP_GAIN_DB, Math.round(gainDb * 2) / 2));
  return Object.is(clamped, -0) ? 0 : clamped;
}

export function clampClipFadeSec(fadeSec?: number, maxDurationSec?: number): number {
  if (typeof fadeSec !== 'number' || !Number.isFinite(fadeSec) || fadeSec <= 0) return 0;
  const ceiling =
    typeof maxDurationSec === 'number' && Number.isFinite(maxDurationSec) && maxDurationSec > 0
      ? Math.min(MAX_CLIP_FADE_SEC, maxDurationSec)
      : MAX_CLIP_FADE_SEC;
  return Math.max(0, Math.min(ceiling, Math.round(fadeSec * 100) / 100));
}

/** Compute effective non-overlapping fade-in/out lengths for a clip duration. */
export function resolveClipFades(
  durationSec: number,
  fadeInSec?: number,
  fadeOutSec?: number
): { fadeIn: number; fadeOut: number } {
  const safeDur = Math.max(0.02, durationSec);
  let fadeIn = clampClipFadeSec(fadeInSec, safeDur);
  let fadeOut = clampClipFadeSec(fadeOutSec, safeDur);
  if (fadeIn + fadeOut > safeDur) {
    const scale = safeDur / (fadeIn + fadeOut);
    fadeIn = Math.round(fadeIn * scale * 1000) / 1000;
    fadeOut = Math.round(fadeOut * scale * 1000) / 1000;
  }
  return { fadeIn, fadeOut };
}

/**
 * Schedule per-clip gain + fade-in/fade-out automation on a Web Audio GainNode.
 * Shared across Master Mix, VO Stem export, and single-clip audition.
 */
export function scheduleClipGainEnvelope(
  gainParam: AudioParam,
  baseLinearGain: number,
  startAtSec: number,
  durationSec: number,
  fadeInSec?: number,
  fadeOutSec?: number
): void {
  const safeBase = Math.max(0, baseLinearGain);
  const { fadeIn, fadeOut } = resolveClipFades(durationSec, fadeInSec, fadeOutSec);
  const endAtSec = startAtSec + Math.max(0.01, durationSec);

  if (fadeIn > 0.005) {
    gainParam.setValueAtTime(0.0001, startAtSec);
    gainParam.linearRampToValueAtTime(safeBase, startAtSec + fadeIn);
  } else {
    gainParam.setValueAtTime(safeBase, startAtSec);
  }

  if (fadeOut > 0.005) {
    const fadeStart = Math.max(startAtSec + fadeIn, endAtSec - fadeOut);
    gainParam.setValueAtTime(safeBase, fadeStart);
    gainParam.linearRampToValueAtTime(0.0001, endAtSec);
  }
}

/** Format markers into YouTube / podcast chapter timestamps (`00:00 Intro`). */
export function formatChaptersText(markers: readonly TimelineMarkerData[]): string {
  const sorted = [...markers].sort((a, b) => a.timeSec - b.timeSec);
  return sorted
    .map((m) => {
      const total = Math.max(0, Math.floor(m.timeSec));
      const h = Math.floor(total / 3600);
      const mins = Math.floor((total % 3600) / 60);
      const secs = total % 60;
      const stamp =
        h > 0
          ? `${h}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
          : `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      return `${stamp} ${m.label.trim() || 'Marker'}`;
    })
    .join('\n');
}
