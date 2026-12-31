import type { StageOutputSummary } from '../types';

/**
 * Narrow an untrusted telemetry/cache value to a StageOutputSummary. Returns
 * undefined when the value is not an object so callers can omit the output
 * instead of rendering placeholder zeros.
 */
export function normalizeStageOutput(value: unknown): StageOutputSummary | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const numberOr = (key: string, fallback = 0): number => {
    const n = raw[key];
    return typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : fallback;
  };
  const speakers = Array.isArray(raw.speakers)
    ? raw.speakers.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 8)
    : [];
  return {
    text_chars: Math.round(numberOr('text_chars')),
    segments: Math.round(numberOr('segments')),
    speakers,
    audio_segments: Math.round(numberOr('audio_segments')),
    audio_ms: Math.round(numberOr('audio_ms')),
    background_ms: Math.round(numberOr('background_ms')),
    master_ms: Math.round(numberOr('master_ms')),
    sample_rate: Math.round(numberOr('sample_rate')),
  };
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 1 : 2)}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds - minutes * 60);
  return `${minutes}m ${String(rem).padStart(2, '0')}s`;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Compact one-line summary of what a pipeline stage left in the shared context. */
export function formatStageOutput(output?: StageOutputSummary): string {
  if (!output) return '';
  const parts: string[] = [];
  if (output.text_chars > 0) parts.push(`${output.text_chars} chars`);
  if (output.segments > 0) parts.push(plural(output.segments, 'segment'));
  if (output.speakers.length > 0) parts.push(plural(output.speakers.length, 'speaker'));
  if (output.audio_segments > 0) {
    const duration = output.audio_ms > 0 ? ` (${formatDurationMs(output.audio_ms)})` : '';
    parts.push(`${plural(output.audio_segments, 'clip')}${duration}`);
  } else if (output.audio_ms > 0) {
    parts.push(`audio ${formatDurationMs(output.audio_ms)}`);
  }
  if (output.background_ms > 0) parts.push(`bg ${formatDurationMs(output.background_ms)}`);
  if (output.master_ms > 0) parts.push(`master ${formatDurationMs(output.master_ms)}`);
  if (parts.length === 0) {
    const khz = output.sample_rate >= 1000 ? `${(output.sample_rate / 1000).toFixed(1)} kHz` : '';
    parts.push(khz ? `no media yet (${khz})` : 'no media yet');
  }
  return parts.join(' · ');
}

/** Detailed multi-part breakdown for inspector panels and tooltips. */
export function describeStageOutput(output: StageOutputSummary): string[] {
  const lines: string[] = [];
  if (output.text_chars > 0) lines.push(`Script text: ${output.text_chars.toLocaleString()} chars`);
  if (output.segments > 0) lines.push(`Parsed segments: ${output.segments}`);
  if (output.speakers.length > 0) lines.push(`Speakers: ${output.speakers.join(', ')}`);
  if (output.audio_segments > 0) {
    lines.push(
      `Rendered audio: ${plural(output.audio_segments, 'clip')}${
        output.audio_ms > 0 ? ` · ${formatDurationMs(output.audio_ms)}` : ''
      }`
    );
  }
  if (output.background_ms > 0) lines.push(`Background bed: ${formatDurationMs(output.background_ms)}`);
  if (output.master_ms > 0) lines.push(`Master track: ${formatDurationMs(output.master_ms)}`);
  if (output.sample_rate > 0) lines.push(`Sample rate: ${output.sample_rate} Hz`);
  return lines;
}
