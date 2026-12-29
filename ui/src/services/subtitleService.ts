import type { TimelineTrackData } from './timelineStorage';

export interface ParsedSubtitleCue {
  startSec: number;
  endSec: number;
  targetDurationSec: number;
  speaker?: string;
  text: string;
}

export interface CueFitResult {
  status: 'ok' | 'short' | 'overrun';
  deltaSec: number;
  suggestedSpeed: number;
  canAutoFit: boolean;
}

export interface TimeRange {
  startSec: number;
  endSec: number;
}

export interface GainAutomationPoint {
  time: number;
  gain: number;
}

const TIMESTAMP_LINE_RE =
  /^\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})(?:\s+.*)?$/;

function roundTenth(value: number): number {
  return Math.round(value * 10 + 1e-9) / 10;
}

export function parseSubtitleTimestamp(raw: string): number | null {
  const normalized = raw.trim().replace(',', '.');
  const parts = normalized.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;

  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (parts.length === 3) {
    hours = Number(parts[0]);
    minutes = Number(parts[1]);
    seconds = Number(parts[2]);
  } else {
    minutes = Number(parts[0]);
    seconds = Number(parts[1]);
  }
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return null;
  }
  if (hours < 0 || minutes < 0 || minutes >= 60 || seconds < 0 || seconds >= 60) {
    return null;
  }
  return hours * 3600 + minutes * 60 + seconds;
}

function formatSubtitleTimestamp(seconds: number, separator: ',' | '.'): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalMs = Math.round(safe * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const remAfterHours = totalMs % 3_600_000;
  const minutes = Math.floor(remAfterHours / 60_000);
  const remAfterMinutes = remAfterHours % 60_000;
  const secs = Math.floor(remAfterMinutes / 1000);
  const ms = remAfterMinutes % 1000;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(secs)}${separator}${pad3(ms)}`;
}

/**
 * Parse SRT or WebVTT caption text into timed dialogue cues suitable for the
 * Stories Timeline Voice-Over workflow.
 */
export function parseSubtitleFile(raw: string): ParsedSubtitleCue[] {
  const cleaned = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = cleaned.split(/\n{2,}/);
  const cues: ParsedSubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    const head = lines[0].toUpperCase();
    if (head.startsWith('WEBVTT') || head.startsWith('NOTE') || head.startsWith('STYLE') || head.startsWith('REGION')) {
      continue;
    }

    const timingIdx = lines.findIndex((l) => TIMESTAMP_LINE_RE.test(l));
    if (timingIdx < 0) continue;
    const match = lines[timingIdx].match(TIMESTAMP_LINE_RE);
    if (!match) continue;

    const startRaw = parseSubtitleTimestamp(match[1]);
    const endRaw = parseSubtitleTimestamp(match[2]);
    if (startRaw === null || endRaw === null || endRaw <= startRaw) continue;

    let text = lines
      .slice(timingIdx + 1)
      .join(' ')
      .trim();
    if (!text) continue;

    let speaker: string | undefined;
    const voiceTag = text.match(/^<v(?:\.[^>\s]+)?\s+([^>]+)>([\s\S]*)$/i);
    if (voiceTag) {
      speaker = voiceTag[1].trim();
      text = voiceTag[2].replace(/<\/v>/gi, '').trim();
    } else {
      const strippedForSpeaker = text.replace(/<[^>]+>/g, '').trim();
      const speakerMatch = strippedForSpeaker.match(/^([A-Za-z][A-Za-z0-9 _.'-]{0,28}):\s+(.+)$/);
      if (speakerMatch && !/^https?$/i.test(speakerMatch[1])) {
        speaker = speakerMatch[1].trim();
        text = speakerMatch[2].trim();
      } else {
        text = strippedForSpeaker;
      }
    }

    text = text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!text) continue;

    const startSec = roundTenth(startRaw);
    const endSec = Math.max(roundTenth(startSec + 0.3), roundTenth(endRaw));
    cues.push({
      startSec,
      endSec,
      targetDurationSec: roundTenth(endSec - startSec),
      speaker: speaker || undefined,
      text,
    });
  }

  return cues.sort((a, b) => a.startSec - b.startSec);
}

function collectOrderedSubtitleCues(tracks: TimelineTrackData[]) {
  const anySoloed = tracks.some((t) => t.isSoloed);
  return tracks
    .filter((t) => (anySoloed ? t.isSoloed && !t.isMuted : !t.isMuted))
    .flatMap((t) =>
      t.clips.map((c) => ({
        startSec: Math.max(0, c.startSec),
        endSec: Math.max(c.startSec + 0.1, c.startSec + c.durationSec),
        speaker: t.name,
        text: c.text.trim(),
      }))
    )
    .filter((c) => c.text.length > 0)
    .sort((a, b) => a.startSec - b.startSec);
}

export function buildSrtFromTracks(tracks: TimelineTrackData[]): string {
  const cues = collectOrderedSubtitleCues(tracks);
  return cues
    .map(
      (cue, idx) =>
        `${idx + 1}\n${formatSubtitleTimestamp(cue.startSec, ',')} --> ${formatSubtitleTimestamp(
          cue.endSec,
          ','
        )}\n${cue.text}`
    )
    .join('\n\n')
    .concat(cues.length > 0 ? '\n' : '');
}

export function buildVttFromTracks(tracks: TimelineTrackData[]): string {
  const cues = collectOrderedSubtitleCues(tracks);
  const body = cues
    .map(
      (cue) =>
        `${formatSubtitleTimestamp(cue.startSec, '.')} --> ${formatSubtitleTimestamp(
          cue.endSec,
          '.'
        )}\n<v ${cue.speaker}>${cue.text}</v>`
    )
    .join('\n\n');
  return cues.length > 0 ? `WEBVTT\n\n${body}\n` : 'WEBVTT\n';
}

/**
 * Evaluate how well a clip fits inside its target subtitle/video cue window.
 * Suggested speed is safely clamped to `[0.85, 1.25]` so voices stay natural.
 */
export function computeCueFit(
  clipDurationSec: number,
  targetDurationSec: number,
  currentSpeed = 1.0
): CueFitResult {
  const safeTarget = Math.max(0.2, targetDurationSec);
  const safeClip = Math.max(0.1, clipDurationSec);
  const safeSpeed = Number.isFinite(currentSpeed) && currentSpeed > 0 ? currentSpeed : 1.0;
  const deltaSec = Math.round((safeClip - safeTarget) * 10) / 10;
  const rawSuggested = safeSpeed * (safeClip / safeTarget);
  const suggestedSpeed = Math.round(Math.max(0.85, Math.min(1.25, rawSuggested)) * 20) / 20;
  const canAutoFit = Math.abs(suggestedSpeed - safeSpeed) >= 0.04;

  if (deltaSec > 0.15) {
    return { status: 'overrun', deltaSec, suggestedSpeed, canAutoFit };
  }
  if (deltaSec < -0.5) {
    return { status: 'short', deltaSec, suggestedSpeed, canAutoFit: false };
  }
  return { status: 'ok', deltaSec, suggestedSpeed: safeSpeed, canAutoFit: false };
}

export function mergeVoiceRanges(ranges: TimeRange[], mergeGapSec = 0.25): TimeRange[] {
  const valid = ranges
    .filter((r) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec > r.startSec)
    .map((r) => ({ startSec: Math.max(0, r.startSec), endSec: r.endSec }))
    .sort((a, b) => a.startSec - b.startSec);
  if (valid.length === 0) return [];

  const merged: TimeRange[] = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1];
    const next = valid[i];
    if (next.startSec <= prev.endSec + mergeGapSec) {
      prev.endSec = Math.max(prev.endSec, next.endSec);
    } else {
      merged.push(next);
    }
  }
  return merged;
}

/**
 * Compute smooth gain automation points that attenuate a background music bed
 * while any voice-over clip is active.
 */
export function computeDuckingGainPoints(
  voiceRanges: TimeRange[],
  totalDurationSec: number,
  baseGain: number,
  duckDb = -12,
  attackSec = 0.08,
  releaseSec = 0.35
): GainAutomationPoint[] {
  const safeBase = Math.max(0, Math.min(1.5, Number.isFinite(baseGain) ? baseGain : 0.35));
  const safeTotal = Math.max(0.1, Number.isFinite(totalDurationSec) ? totalDurationSec : 1);
  const ratio = Math.pow(10, Math.max(-36, Math.min(0, duckDb)) / 20);
  const duckedGain = safeBase * ratio;
  const merged = mergeVoiceRanges(voiceRanges, 0.25);

  if (merged.length === 0 || safeBase <= 1e-4) {
    return [
      { time: 0, gain: safeBase },
      { time: safeTotal, gain: safeBase },
    ];
  }

  const points: GainAutomationPoint[] = [{ time: 0, gain: safeBase }];
  for (const span of merged) {
    const rampDownStart = Math.max(0, span.startSec - attackSec);
    const holdStart = Math.max(rampDownStart, span.startSec);
    const holdEnd = Math.min(safeTotal, span.endSec);
    const rampUpEnd = Math.min(safeTotal, span.endSec + releaseSec);

    if (rampDownStart > points[points.length - 1].time + 1e-4) {
      points.push({ time: rampDownStart, gain: safeBase });
    }
    if (holdStart >= points[points.length - 1].time) {
      points.push({ time: holdStart, gain: duckedGain });
    }
    if (holdEnd > points[points.length - 1].time) {
      points.push({ time: holdEnd, gain: duckedGain });
    }
    if (rampUpEnd > points[points.length - 1].time) {
      points.push({ time: rampUpEnd, gain: safeBase });
    }
  }

  if (safeTotal > points[points.length - 1].time) {
    points.push({ time: safeTotal, gain: safeBase });
  }
  return points;
}

export interface LocalStretchFitResult {
  status: 'ok' | 'short' | 'overrun';
  deltaSec: number;
  suggestedStretch: number;
  canAutoFit: boolean;
}

/**
 * Evaluate a pitch-preserving local WSOLA time-stretch target (no TTS re-synth).
 * Wider natural range `[0.75x, 1.60x]` than re-synthesis speed clamping.
 */
export function computeLocalStretchFit(
  baseDurationSec: number,
  targetDurationSec: number,
  currentStretch = 1.0
): LocalStretchFitResult {
  const safeBase = Math.max(0.1, Number.isFinite(baseDurationSec) ? baseDurationSec : 0.1);
  const safeTarget = Math.max(0.2, Number.isFinite(targetDurationSec) ? targetDurationSec : 0.2);
  const safeCurrent =
    Number.isFinite(currentStretch) && currentStretch > 0 ? currentStretch : 1.0;
  const effectiveDuration = safeBase / safeCurrent;
  const deltaSec = Math.round((effectiveDuration - safeTarget) * 10) / 10;
  const rawStretch = safeBase / safeTarget;
  const suggestedStretch = Math.round(Math.max(0.75, Math.min(1.6, rawStretch)) * 100) / 100;
  const canAutoFit = Math.abs(suggestedStretch - safeCurrent) >= 0.03;

  if (deltaSec > 0.15) {
    return { status: 'overrun', deltaSec, suggestedStretch, canAutoFit };
  }
  if (deltaSec < -0.5) {
    return { status: 'short', deltaSec, suggestedStretch, canAutoFit: false };
  }
  return { status: 'ok', deltaSec, suggestedStretch: safeCurrent, canAutoFit: false };
}

export interface BgmEnvelopeOptions {
  voiceRanges: TimeRange[];
  totalDurationSec: number;
  baseGain: number;
  duckingEnabled: boolean;
  duckDb?: number;
  offsetSec?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  /** End time of audible bed content (defaults to `totalDurationSec`). */
  bedEndSec?: number;
  attackSec?: number;
  releaseSec?: number;
}

function samplePiecewiseLinear(points: GainAutomationPoint[], time: number): number {
  if (points.length === 0) return 0;
  if (time <= points[0].time) return points[0].gain;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    if (time <= curr.time) {
      const span = curr.time - prev.time;
      if (span <= 1e-6) return curr.gain;
      const t = (time - prev.time) / span;
      return prev.gain + (curr.gain - prev.gain) * t;
    }
  }
  return points[points.length - 1].gain;
}

/**
 * Single source of truth for BGM bed gain automation shared across:
 * - Live Web Audio ducked preview during timeline Play
 * - SVG ducking/fade envelope overlay on the Music Bed timeline lane
 * - OfflineAudioContext master WAV and Bed stem renders
 */
export function computeBgmEnvelope(options: BgmEnvelopeOptions): GainAutomationPoint[] {
  const safeTotal = Math.max(0.1, Number.isFinite(options.totalDurationSec) ? options.totalDurationSec : 1);
  const safeBase = Math.max(0, Math.min(1.5, Number.isFinite(options.baseGain) ? options.baseGain : 0.3));
  const offsetSec = Math.max(0, Math.min(safeTotal, Number.isFinite(options.offsetSec) ? Number(options.offsetSec) : 0));
  const bedEndSec = Math.max(
    offsetSec,
    Math.min(
      safeTotal,
      Number.isFinite(options.bedEndSec) ? Number(options.bedEndSec) : safeTotal
    )
  );
  const bedLength = Math.max(0, bedEndSec - offsetSec);
  const fadeInSec = Math.max(0, Math.min(bedLength, Number.isFinite(options.fadeInSec) ? Number(options.fadeInSec) : 0));
  const fadeOutSec = Math.max(0, Math.min(bedLength, Number.isFinite(options.fadeOutSec) ? Number(options.fadeOutSec) : 0));

  if (safeBase <= 1e-4 || bedLength <= 1e-4) {
    return [
      { time: 0, gain: 0 },
      { time: safeTotal, gain: 0 },
    ];
  }

  const duckPoints = options.duckingEnabled
    ? computeDuckingGainPoints(
        options.voiceRanges,
        safeTotal,
        safeBase,
        options.duckDb ?? -12,
        options.attackSec ?? 0.08,
        options.releaseSec ?? 0.35
      )
    : [
        { time: 0, gain: safeBase },
        { time: safeTotal, gain: safeBase },
      ];

  const keyTimes = new Set<number>([0, offsetSec, bedEndSec, safeTotal]);
  if (fadeInSec > 0) keyTimes.add(offsetSec + fadeInSec);
  if (fadeOutSec > 0) keyTimes.add(bedEndSec - fadeOutSec);
  for (const pt of duckPoints) {
    if (pt.time >= 0 && pt.time <= safeTotal) keyTimes.add(Math.round(pt.time * 1000) / 1000);
  }

  const sortedTimes = Array.from(keyTimes).sort((a, b) => a - b);
  const out: GainAutomationPoint[] = [];

  for (const t of sortedTimes) {
    let fadeFactor = 1;
    if (t < offsetSec || t > bedEndSec) {
      fadeFactor = 0;
    } else {
      if (fadeInSec > 1e-4 && t < offsetSec + fadeInSec) {
        fadeFactor = Math.min(fadeFactor, (t - offsetSec) / fadeInSec);
      }
      if (fadeOutSec > 1e-4 && t > bedEndSec - fadeOutSec) {
        fadeFactor = Math.min(fadeFactor, (bedEndSec - t) / fadeOutSec);
      }
    }
    const duckVal = samplePiecewiseLinear(duckPoints, t);
    const gain = Math.max(0, duckVal * Math.max(0, Math.min(1, fadeFactor)));
    if (out.length === 0 || t - out[out.length - 1].time > 1e-4) {
      out.push({ time: t, gain });
    } else {
      out[out.length - 1] = { time: t, gain };
    }
  }

  if (offsetSec > 0 && out.length > 0 && out[0].time === 0) {
    out[0].gain = 0;
  }
  return out;
}
