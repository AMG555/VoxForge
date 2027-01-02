/** Pure helpers for Voice Lab tool dialogs and export filenames. */

const WINDOWS_RESERVED_BASENAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Trim trailing sentence punctuation from an unknown error before composing guidance. */
export function formatClipboardError(
  err: unknown,
  fallback: string,
  guidance: string
): string {
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : '';
  const base = (rawMessage.trim() || fallback).replace(/[.\s]+$/, '');
  return `Copy failed: ${base}. ${guidance}`;
}

/**
 * Make a user-visible display name safe for a cross-platform download filename.
 * Preserves readable casing, spaces and Unicode; strips path/control characters
 * and Windows reserved device names.
 */
export function sanitizeDownloadName(
  raw: string | null | undefined,
  maxLength = 100
): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!cleaned) return '';
  const limit = Math.max(1, Math.floor(maxLength));
  const bounded = Array.from(cleaned)
    .slice(0, limit)
    .join('')
    .replace(/[.\s]+$/g, '');
  if (!bounded) return '';
  return WINDOWS_RESERVED_BASENAME.test(bounded) ? `${bounded}-voice` : bounded;
}

/** Build a .voxpersona filename from the clone's display name, falling back to its id. */
export function personaFilename(
  voiceName: string | null | undefined,
  fallbackId?: string | null
): string {
  const base =
    sanitizeDownloadName(voiceName) ||
    sanitizeDownloadName(fallbackId) ||
    'voxforge-voice';
  return `${base}.voxpersona`;
}

/** Build a .voxpack filename from the clone's display name, falling back to its id. */
export function voxpackFilename(
  voiceName: string | null | undefined,
  fallbackId?: string | null
): string {
  const base =
    sanitizeDownloadName(voiceName) ||
    sanitizeDownloadName(fallbackId) ||
    'voxforge-voice';
  return `${base}.voxpack`;
}

/** Build a readable WAV filename for a generated take using its voice display name. */
export function takeDownloadFilename(
  takeNumber: number,
  voiceName: string | null | undefined,
  fallbackId?: string | null
): string {
  const base =
    sanitizeDownloadName(voiceName) ||
    sanitizeDownloadName(fallbackId) ||
    'voice';
  return `voxforge_take_${takeNumber}_${base}.wav`;
}

/** Build the main output WAV filename, preserving ASCII slug behavior and Unicode names. */
export function voiceOutputFilename(
  voiceName: string | null | undefined,
  fallback = 'output'
): string {
  const safe = sanitizeDownloadName(voiceName);
  const asciiSlug = safe
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const unicodeSlug = safe.toLowerCase().replace(/\s+/g, '-');
  return `voxforge-${asciiSlug || unicodeSlug || fallback}.wav`;
}

/** Build a safe manifest download filename from a parsed manuscript title. */
export function manuscriptManifestFilename(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return `${slug || 'voxforge-manuscript'}-manifest.json`;
}
