/** Pure helpers for Voice Lab tool dialogs. */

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
