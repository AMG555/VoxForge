import type { RuntimeStatusResponse, Voice } from '../types';

/**
 * Pure helpers for the Voice directory language and installed-model filters.
 *
 * Installed-model options are deliberately derived only from runtime facts
 * reported by the local server (`installed_model_files`, Python packages and
 * live sidecars). Cloud relays (Edge TTS) and user-configured external routers
 * are never presented as locally installed models.
 */

export const ALL_VOICE_LANGUAGES = 'all';
export const ALL_VOICE_MODELS = 'all';

export const PIPER_MODEL_FILTER_PREFIX = 'piper:';

export interface VoiceLanguageOption {
  code: string;
  count: number;
  displayName: string;
}

export interface InstalledVoiceModelOption {
  value: string;
  engineId: string;
  label: string;
  sublabel: string;
  count: number;
}

/** Piper exposes `en_US-lessac-medium` while the catalog stores `piper-en-lessac-medium`. */
const PIPER_CATALOG_ID_ALIASES: Readonly<Record<string, string>> = {
  'en_US-lessac-medium': 'piper-en-lessac-medium',
};

export function resolvePiperCatalogModelId(voiceId: string): string {
  const trimmed = (voiceId || '').trim();
  return PIPER_CATALOG_ID_ALIASES[trimmed] ?? trimmed;
}

/** Filenames that may hold the ONNX weights for a Piper voice in `installed_model_files`. */
export function piperInstalledFileCandidates(voiceId: string): string[] {
  const trimmed = (voiceId || '').trim();
  if (!trimmed) return [];
  const catalogId = resolvePiperCatalogModelId(trimmed);
  return Array.from(
    new Set([
      `${trimmed}.onnx`,
      `${catalogId}.onnx`,
      `piper-${trimmed}.onnx`,
    ])
  );
}

export function isPiperVoiceInstalled(
  voiceId: string,
  runtime: RuntimeStatusResponse | null | undefined
): boolean {
  const files = runtime?.installed_model_files;
  if (!Array.isArray(files) || files.length === 0) return false;
  const present = new Set(files);
  return piperInstalledFileCandidates(voiceId).some((name) => present.has(name));
}

export function isKokoroModelInstalled(
  runtime: RuntimeStatusResponse | null | undefined
): boolean {
  return Boolean(
    runtime?.kokoro_sidecar?.running || runtime?.python_packages?.kokoro
  );
}

export function isStudioModelInstalled(
  runtime: RuntimeStatusResponse | null | undefined
): boolean {
  const sidecar = runtime?.neural_sidecar;
  return Boolean(
    sidecar?.running ||
      sidecar?.ready ||
      runtime?.python_packages?.omnivoice
  );
}

let cachedDisplayNames:
  | {
      of: (code: string) => string | undefined;
    }
  | null
  | undefined;

function getLanguageDisplayNames(): { of: (code: string) => string | undefined } | null {
  if (cachedDisplayNames !== undefined) return cachedDisplayNames;
  try {
    const ctor = (
      Intl as unknown as {
        DisplayNames?: new (
          locales: string[],
          options: { type: 'language'; fallback: 'code' }
        ) => { of: (code: string) => string | undefined };
      }
    ).DisplayNames;
    cachedDisplayNames = ctor
      ? new ctor(['en'], { type: 'language', fallback: 'code' })
      : null;
  } catch {
    cachedDisplayNames = null;
  }
  return cachedDisplayNames;
}

export function formatLanguageDisplayName(code: string): string {
  const trimmed = (code || '').trim();
  if (!trimmed) return '';
  if (trimmed.toUpperCase() === 'AUTO') return 'Auto-detect';
  try {
    const resolved = getLanguageDisplayNames()?.of(trimmed);
    if (resolved && resolved.trim() && resolved.toLowerCase() !== 'unknown language') {
      return resolved;
    }
  } catch {
    // Fall back to the raw code when Intl.DisplayNames rejects the locale.
  }
  return trimmed;
}

export function deriveVoiceLanguageOptions(
  voices: readonly Voice[]
): VoiceLanguageOption[] {
  const byCode = new Map<string, { code: string; count: number }>();
  for (const voice of voices) {
    if (voice.engine_id === 'mock-tts') continue;
    const raw = (voice.language || '').trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    const existing = byCode.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      byCode.set(key, { code: raw, count: 1 });
    }
  }
  return Array.from(byCode.values())
    .map(({ code, count }) => ({
      code,
      count,
      displayName: formatLanguageDisplayName(code),
    }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

function piperShortName(voice: Voice): string {
  const withoutSuffix = (voice.name || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .trim();
  return withoutSuffix || voice.id;
}

/**
 * Installed TTS models that actually back at least one voice in the directory.
 * Edge cloud voices, external router models, uninstalled Piper weights and a
 * stopped/uninstalled Kokoro or Studio runtime never produce an option.
 */
export function deriveInstalledVoiceModels(
  voices: readonly Voice[],
  runtime: RuntimeStatusResponse | null | undefined
): InstalledVoiceModelOption[] {
  const directoryVoices = voices.filter((voice) => voice.engine_id !== 'mock-tts');
  const options: InstalledVoiceModelOption[] = [];

  const kokoroVoices = directoryVoices.filter((voice) => voice.engine_id === 'kokoro');
  if (kokoroVoices.length > 0 && isKokoroModelInstalled(runtime)) {
    options.push({
      value: 'kokoro',
      engineId: 'kokoro',
      label: 'Kokoro-82M',
      sublabel: 'Local Kokoro sidecar',
      count: kokoroVoices.length,
    });
  }

  const studioVoices = directoryVoices.filter((voice) => voice.engine_id === 'qwen3-tts');
  if (studioVoices.length > 0 && isStudioModelInstalled(runtime)) {
    options.push({
      value: 'qwen3-tts',
      engineId: 'qwen3-tts',
      label: 'VoxForge Studio',
      sublabel: 'Local neural sidecar / OmniVoice',
      count: studioVoices.length,
    });
  }

  const piperModels = new Map<string, { voice: Voice; count: number }>();
  for (const voice of directoryVoices) {
    if (voice.engine_id !== 'piper-tts') continue;
    if (!isPiperVoiceInstalled(voice.id, runtime)) continue;
    const catalogId = resolvePiperCatalogModelId(voice.id);
    const existing = piperModels.get(catalogId);
    if (existing) {
      existing.count += 1;
    } else {
      piperModels.set(catalogId, { voice, count: 1 });
    }
  }
  for (const [catalogId, { voice, count }] of piperModels) {
    options.push({
      value: `${PIPER_MODEL_FILTER_PREFIX}${catalogId}`,
      engineId: 'piper-tts',
      label: `Piper · ${piperShortName(voice)}`,
      sublabel: `${voice.name} · ${voice.language}`,
      count,
    });
  }

  return options.sort((a, b) => a.label.localeCompare(b.label));
}

export function matchesVoiceLanguage(voice: Voice, languageFilter: string): boolean {
  const filter = (languageFilter || '').trim();
  if (!filter || filter.toLowerCase() === ALL_VOICE_LANGUAGES) return true;
  return (voice.language || '').trim().toLowerCase() === filter.toLowerCase();
}

export function matchesVoiceModelFilter(voice: Voice, modelFilter: string): boolean {
  const filter = (modelFilter || '').trim();
  if (!filter || filter === ALL_VOICE_MODELS) return true;
  if (filter === 'kokoro') return voice.engine_id === 'kokoro';
  if (filter === 'qwen3-tts') return voice.engine_id === 'qwen3-tts';
  if (filter.startsWith(PIPER_MODEL_FILTER_PREFIX)) {
    const target = filter.slice(PIPER_MODEL_FILTER_PREFIX.length);
    if (!target) return false;
    return (
      voice.engine_id === 'piper-tts' &&
      resolvePiperCatalogModelId(voice.id) === target
    );
  }
  return false;
}
