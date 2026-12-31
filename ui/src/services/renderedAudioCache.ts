/**
 * Content-addressed cache for rendered audio outputs (pipeline runs, dub
 * renders, audiobook chapters). Unchanged inputs reuse the stored audio bytes
 * instead of sending another synthesis/render request; an edited input gets a
 * new key so old renders remain available for undo/revert.
 *
 * Memory fallback keeps Node unit tests and quota-limited browsers working
 * without IndexedDB.
 */
export interface RenderedAudioEntry {
  blob: Blob;
  meta?: Record<string, unknown>;
}

const DB_NAME = 'voxforge-rendered-audio';
const DB_VERSION = 1;
const STORE = 'renders';
const memoryCache = new Map<string, RenderedAudioEntry>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          console.warn('Rendered audio IndexedDB open failed:', req.error);
          resolve(null);
        };
      } catch (err) {
        console.warn('Rendered audio IndexedDB unavailable:', err);
        resolve(null);
      }
    });
  }
  return dbPromise;
}

/** Deterministic JSON stringify (sorted object keys) so fingerprints are stable. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** FNV-1a 32-bit doubled to a 16-hex-char digest; synchronous fallback/hash. */
function fnv1aPair(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
  );
}

async function digestText(text: string): Promise<string> {
  try {
    const subtle =
      typeof globalThis.crypto !== 'undefined' ? globalThis.crypto.subtle : undefined;
    if (subtle && typeof TextEncoder !== 'undefined') {
      const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch (err) {
    console.warn('Subtle digest unavailable; using fallback fingerprint', err);
  }
  return fnv1aPair(text);
}

/** Hash pre-serialized render payload text into a cache key. */
export async function renderedAudioTextFingerprint(payloadText: string): Promise<string> {
  return digestText(payloadText);
}

/** Hash an arbitrary render payload into a cache key. */
export async function renderedAudioFingerprint(payload: unknown): Promise<string> {
  return digestText(stableStringify(payload));
}

/**
 * Hash an uploaded audio data URL once at upload time, so cache keys can include
 * a compact content digest instead of re-hashing a multi-megabyte base64 string
 * on every render or pointer move.
 */
export async function renderedAudioDataFingerprint(dataUrl: string): Promise<string> {
  return digestText(dataUrl);
}

function normalizeEntry(value: unknown): RenderedAudioEntry | null {
  if (value instanceof Blob) return { blob: value };
  if (value && typeof value === 'object') {
    const rec = value as { blob?: unknown; meta?: unknown };
    if (rec.blob instanceof Blob) {
      return {
        blob: rec.blob,
        meta:
          rec.meta && typeof rec.meta === 'object'
            ? (rec.meta as Record<string, unknown>)
            : undefined,
      };
    }
  }
  return null;
}

export function getCachedRenderedAudio(key: string): RenderedAudioEntry | undefined {
  return memoryCache.get(key);
}

export async function saveRenderedAudio(
  key: string,
  blob: Blob,
  meta?: Record<string, unknown>
): Promise<boolean> {
  const entry: RenderedAudioEntry = { blob, meta };
  memoryCache.set(key, entry);
  const db = await openDb();
  if (!db) return false;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(entry, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch (err) {
    console.warn('Failed to persist rendered audio; kept in memory only:', err);
    return false;
  }
}

export async function loadRenderedAudio(key: string): Promise<RenderedAudioEntry | undefined> {
  const cached = memoryCache.get(key);
  if (cached) return cached;
  const db = await openDb();
  if (!db) return undefined;
  try {
    const raw = await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const entry = normalizeEntry(raw);
    if (entry) memoryCache.set(key, entry);
    return entry ?? undefined;
  } catch (err) {
    console.warn('Failed to load rendered audio from cache:', err);
    return undefined;
  }
}

export function clearRenderedAudioMemoryCache(): void {
  memoryCache.clear();
}
