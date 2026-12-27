export const FAVORITE_VOICES_STORAGE_KEY = 'voxforge_favorite_voice_ids';

/** Normalize persisted or user-provided favorites to a deduped list of voice ids. */
export function normalizeFavoriteVoiceIds(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const value of input) {
    if (typeof value !== 'string') continue;
    const id = value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function readStoredFavoriteVoiceIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(FAVORITE_VOICES_STORAGE_KEY);
    if (!raw) return [];
    return normalizeFavoriteVoiceIds(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function persistFavoriteVoiceIds(ids: readonly string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      FAVORITE_VOICES_STORAGE_KEY,
      JSON.stringify(normalizeFavoriteVoiceIds(ids))
    );
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

/** Stable partition: favorite voices first, preserving the caller's original order. */
export function sortVoicesFavoritesFirst<T extends { id: string }>(
  voices: readonly T[],
  favoriteIds: readonly string[]
): T[] {
  if (favoriteIds.length === 0) return [...voices];
  const favoriteSet = new Set(favoriteIds);
  return [...voices].sort(
    (a, b) => Number(favoriteSet.has(b.id)) - Number(favoriteSet.has(a.id))
  );
}
