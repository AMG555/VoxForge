import {
  AbTestComparison,
  AbTestScenario,
  BlendVoicesPayload,
  BlendVoicesResponse,
  CatalogItem,
  CatalogListPayload,
  CloneVoicePayload,
  DubRequestPayload,
  DubResponse,
  DubStreamEvent,
  DubStreamProgressEvent,
  HardwareInfo,
  JobCheckpointManifest,
  ParseManuscriptResult,
  PersonaBundle,
  ResumeJobResponse,
  InstallAcceptedPayload,
  InstallProgress,
  MaxSetupInstallResponse,
  MaxSetupPlan,
  PipelineDefinition,
  PipelineStageTiming,
  RefineVoicePayload,
  RuntimeEndpointStatus,
  RuntimeStatusResponse,
  SynthesisMetadata,
  SystemUpdateApplyResult,
  SystemUpdateInfo,
  SystemUpdateProgress,
  Voice,
  VoiceProfile,
} from '../types';
import { normalizeStageOutput } from '../utils/pipelineTelemetry';

export type { PipelineStageTiming, StageOutputSummary } from '../types';

export interface ReferenceClipMetrics {
  duration_seconds: number;
  sample_rate: number;
  channels: number;
  peak_dbfs: number;
  rms_dbfs: number;
  snr_estimate_db: number;
  clipping_detected: boolean;
  is_silent: boolean;
}

export interface CleanReferenceResponse {
  audio_base64: string;
  sample_rate: number;
  original_metrics: ReferenceClipMetrics;
  cleaned_metrics: ReferenceClipMetrics;
  changes: string[];
  trimmed_seconds: number;
  gain_db: number;
  original_preserved: boolean;
}

export interface BatchRenderLinePayload {
  id?: string;
  voice?: string;
  speaker?: string;
  text: string;
  speed?: number;
  pitch?: number;
  language?: string;
  instruct?: string;
  seed?: number;
}

export interface BatchRenderPayload {
  lines: BatchRenderLinePayload[];
  default_voice?: string;
  gap_ms?: number;
  include_srt?: boolean;
  zip_name?: string;
}

export interface BatchRenderDownload {
  blob: Blob;
  filename: string;
  sha256: string;
  lineCount: number;
}

export interface VoxPackDownload {
  blob: Blob;
  filename: string;
  packSha256: string;
  referenceSha256: string;
  stateSha256: string;
  stateSizeBytes: number;
  tensorCount: number;
  sequenceLength: number;
  normalizedReferenceBytes: number;
}

let BASE_URL = '';

export interface PipelineTelemetry {
  total_ms: number;
  stages: PipelineStageTiming[];
}

export const getApiBaseUrl = (): string => BASE_URL;

export const setApiBaseUrl = (url: string): void => {
  BASE_URL = url.trim().replace(/\/+$/, '');
};

/**
 * The token this browser sends to the VoxForge server itself, used only when the
 * deployment was started with `--api-key`. It is deliberately separate from
 * `voxforge_api_key`, which is the router provider's secret: mixing them leaked a
 * third-party API key to the local server as a Bearer token and left a
 * token-protected server with no way to authenticate from the browser at all.
 */
const SERVER_TOKEN_STORAGE_KEY = 'voxforge_server_token';
const SERVER_TOKEN_ORIGIN_STORAGE_KEY = 'voxforge_server_token_origin';

/** Fired (once per window) when the server answers 401, so the UI can ask for a token. */
export const UNAUTHORIZED_EVENT = 'voxforge:unauthorized';

/** Normalized origin of the currently configured API base URL. */
const currentApiOrigin = (): string => {
  if (typeof window === 'undefined') return '';
  const base = getApiBaseUrl();
  try {
    return new URL(base || window.location.origin, window.location.origin).origin;
  } catch {
    return window.location.origin;
  }
};

export const getServerToken = (): string => {
  if (typeof window === 'undefined') return '';
  const token = localStorage.getItem(SERVER_TOKEN_STORAGE_KEY) || '';
  if (!token) return '';
  const origin = currentApiOrigin();
  const storedOrigin = localStorage.getItem(SERVER_TOKEN_ORIGIN_STORAGE_KEY);
  if (!storedOrigin) {
    // Migrate legacy tokens: bind them to the origin that is active right now
    // so a later remote-server switch cannot send them to a different host.
    localStorage.setItem(SERVER_TOKEN_ORIGIN_STORAGE_KEY, origin);
    return token;
  }
  return storedOrigin === origin ? token : '';
};

export const setServerToken = (token: string): void => {
  if (typeof window === 'undefined') return;
  const trimmed = token.trim();
  if (trimmed) {
    localStorage.setItem(SERVER_TOKEN_STORAGE_KEY, trimmed);
    localStorage.setItem(SERVER_TOKEN_ORIGIN_STORAGE_KEY, currentApiOrigin());
  } else {
    localStorage.removeItem(SERVER_TOKEN_STORAGE_KEY);
    localStorage.removeItem(SERVER_TOKEN_ORIGIN_STORAGE_KEY);
  }
};

export const getHeaders = (customHeaders: Record<string, string> = {}): Record<string, string> => {
  const token = getServerToken();
  const headers: Record<string, string> = { ...customHeaders };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
};

export const isAbortError = (err: unknown): boolean =>
  (err instanceof DOMException && err.name === 'AbortError') ||
  (typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: string }).name === 'AbortError');

const DEFAULT_TIMEOUT_MS = 20000;
const PREWARM_COOLDOWN_MS = 15000;

let inFlightUpdateCheck: Promise<SystemUpdateInfo> | null = null;
let inFlightRuntimeStatus: Promise<RuntimeStatusResponse> | null = null;
let inFlightPrewarm: Promise<{ status: string; accepted: boolean }> | null = null;
let lastPrewarmAt = 0;

/**
 * Downloads, model/runtime installs and heavy synthesis/transcription can
 * legitimately take minutes. The default 20s cap would abort those requests
 * while the server goes on to finish them successfully, surfacing a spurious
 * failure in the UI (e.g. "install failed" followed by "already installed").
 * Long-running callers use `longRequest` instead.
 */
export const LONG_TIMEOUT_MS = 1_800_000;

/**
 * fetch with a hard timeout. A caller-supplied AbortSignal is chained so manual
 * cancellation still works, while a timeout surfaces as a plain Error (never an
 * AbortError) so callers never mistake a stalled request for a user cancel.
 */
export async function request(
  input: string,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const external = init.signal ?? null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort);
  }
  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    if (response.status === 401 && typeof window !== 'undefined') {
      // Tell the app shell once; it offers a token prompt. Every caller still sees
      // the 401 itself, so an error message is never swallowed.
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    }
    return response;
  } catch (err) {
    if (timedOut) throw new Error(`Request to ${input} timed out after ${timeoutMs}ms`);
    throw err;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * `request` variant for long-running endpoints (installs, downloads, heavy
 * synthesis). Keeps the manual-cancel contract of `request` but lifts the hard
 * timeout so a slow-but-successful operation is not reported as a failure.
 */
export async function longRequest(input: string, init: RequestInit = {}): Promise<Response> {
  return request(input, init, LONG_TIMEOUT_MS);
}

/** Parses a JSON body, turning a malformed/empty body into a clear Error. */
export async function parseJson<T = unknown>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`Malformed JSON response (HTTP ${res.status})`);
  }
}

function detailToText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          const record = item as Record<string, unknown>;
          return detailToText(record.msg ?? record.message ?? record.detail);
        }
        return undefined;
      })
      .filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join('; ') : undefined;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return (
      detailToText(record.message) ??
      detailToText(record.msg) ??
      detailToText(record.detail)
    );
  }
  return undefined;
}

/**
 * Extract a human-readable error from an error response body. Handles plain
 * strings, ProblemDetails `detail`/`title`, nested validation arrays and empty
 * bodies so every API failure surfaces a concrete reason instead of "[object Object]".
 */
export function extractApiError(payload: unknown, fallback: string): string {
  if (typeof payload === 'string') return payload.trim() || fallback;
  if (!payload || typeof payload !== 'object') return fallback;
  const record = payload as Record<string, unknown>;
  return (
    detailToText(record.detail) ??
    detailToText(record.title) ??
    detailToText(record.error) ??
    detailToText(record.message) ??
    fallback
  );
}

async function apiError(res: Response, fallback: string): Promise<string> {
  try {
    const payload: unknown = await res.json();
    return extractApiError(payload, fallback);
  } catch {
    return fallback;
  }
}

/**
 * Read a download filename from Content-Disposition, preferring the RFC 5987
 * `filename*` form so Unicode voice names survive, then the quoted/plain ASCII
 * `filename` parameter, and finally the caller's fallback.
 */
export function parseContentDispositionFilename(
  disposition: string,
  fallback: string
): string {
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  if (extended?.[1]) {
    const raw = extended[1].trim().replace(/^"|"$/g, '');
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded) return decoded;
    } catch {
      // Malformed percent-encoding: fall through to the ASCII parameter.
    }
  }
  const quoted = /filename="([^"]+)"/i.exec(disposition);
  if (quoted?.[1]) return quoted[1];
  const plain = /filename=([^;]+)/i.exec(disposition);
  const value = plain?.[1]?.trim().replace(/^"|"$/g, '');
  return value || fallback;
}

/** Narrows an untrusted value to an array, so UI code never iterates undefined. */
export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export const api = {
  async getHealth(): Promise<{
    status: string;
    version: string;
    neural_sidecar?: RuntimeEndpointStatus;
  }> {
    const res = await request(`${BASE_URL}/health`, {
      headers: getHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch health');
    return parseJson(res);
  },

  async getReadiness(): Promise<HardwareInfo> {
    const res = await request(`${BASE_URL}/health/ready`, {
      headers: getHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch readiness');
    return parseJson(res);
  },

  async getVoices(language?: string, engine?: string): Promise<Voice[]> {
    const params = new URLSearchParams();
    if (language) params.append('language', language);
    if (engine) params.append('engine', engine);

    const res = await request(`${BASE_URL}/v1/voices?${params.toString()}`, {
      headers: getHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch voices');
    const data = await parseJson<{ voices?: Voice[] }>(res);
    return asArray<Voice>(data?.voices);
  },

  async synthesizeDirectWithMeta(options: {
    input: string;
    voice: string;
    model?: string;
    language?: string;
    speed?: number;
    pitch?: number;
    instruct?: string;
    crossfade_ms?: number;
    num_step?: number;
    precision?: number;
    seed?: number;
    preprocess_prompt?: boolean;
    split_sentences?: boolean;
    sentence_pause_ms?: number;
    isolate_vocals?: boolean;
    mastering?: boolean;
    mastering_profile?: 'broadcast' | 'intimate' | string;
    /** Explicit opt-in to non-neural Tone Match (Edge-TTS + DSP) for cloned profiles. */
    allow_tone_match?: boolean;
    signal?: AbortSignal;
  }): Promise<{ blob: Blob; metadata: SynthesisMetadata }> {
    const res = await longRequest(`${BASE_URL}/v1/audio/speech`, {
      method: 'POST',
      signal: options.signal,
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model:
          options.model ||
          (options.voice.startsWith('qwen3') ||
          options.voice.startsWith('studio-') ||
          options.voice.startsWith('cloned-') ||
          options.voice.startsWith('designed-') ||
          options.voice.startsWith('persona-') ||
          options.voice.startsWith('custom-') ||
          options.voice.startsWith('blended-')
            ? 'qwen3-tts'
            : 'edge-tts'),
        input: options.input,
        voice: options.voice,
        language: options.language && options.language !== 'AUTO' ? options.language : undefined,
        speed: options.speed ?? 1.0,
        pitch: options.pitch ?? 0.0,
        instruct: options.instruct,
        num_step: options.num_step,
        precision: options.precision,
        crossfade_ms: options.crossfade_ms,
        seed: options.seed,
        preprocess_prompt: options.preprocess_prompt,
        split_sentences: options.split_sentences,
        sentence_pause_ms: options.sentence_pause_ms,
        isolate_vocals: options.isolate_vocals,
        mastering: options.mastering,
        mastering_profile: options.mastering_profile,
        ...(options.allow_tone_match ? { allow_tone_match: true } : {}),
        response_format: 'wav',
      }),
    });

    if (!res.ok) {
      throw new Error(await apiError(res, 'Synthesis failed'));
    }

    const rawWarnings = res.headers.get('X-VoxForge-Warnings') || '';
    const metadata: SynthesisMetadata = {
      backend: res.headers.get('X-VoxForge-Backend') || undefined,
      device: res.headers.get('X-VoxForge-Device') || undefined,
      transcriptSource: res.headers.get('X-VoxForge-Transcript-Source') || undefined,
      warnings: rawWarnings
        .split(' | ')
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    };
    return { blob: await res.blob(), metadata };
  },

  async synthesizeDirect(options: {
    input: string;
    voice: string;
    model?: string;
    language?: string;
    speed?: number;
    pitch?: number;
    instruct?: string;
    crossfade_ms?: number;
    num_step?: number;
    precision?: number;
    seed?: number;
    preprocess_prompt?: boolean;
    split_sentences?: boolean;
    sentence_pause_ms?: number;
    isolate_vocals?: boolean;
    mastering?: boolean;
    mastering_profile?: 'broadcast' | 'intimate' | string;
    signal?: AbortSignal;
  }): Promise<Blob> {
    const { blob } = await api.synthesizeDirectWithMeta(options);
    return blob;
  },

  /**
   * Upload raw background-audio bytes once and return a temporary asset ID.
   * Callers fall back to `background_audio_base64` when this endpoint is
   * unavailable (e.g. against an older server).
   */
  async uploadPipelineAsset(
    dataUrl: string,
    signal?: AbortSignal
  ): Promise<{ id: string }> {
    if (!dataUrl.startsWith('data:')) {
      throw new Error('Background audio payload is not a data URL');
    }
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const blob = await (await fetch(dataUrl)).blob();
    const res = await longRequest(`${BASE_URL}/v1/pipeline/assets`, {
      method: 'POST',
      signal,
      headers: getHeaders({ 'Content-Type': 'application/octet-stream' }),
      body: blob,
    });
    if (!res.ok) {
      const err = new Error(await apiError(res, 'Background audio upload failed')) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    const payload = await parseJson<{ id?: unknown }>(res);
    if (typeof payload.id !== 'string' || !payload.id) {
      throw new Error('Background audio upload response did not include an asset id');
    }
    return { id: payload.id };
  },

  async executePipeline(
    pipeline: PipelineDefinition & { server_id?: string },
    options: {
      text?: string;
      inputAudioBase64?: string;
      backgroundAudioBase64?: string;
      backgroundAudioAssetId?: string;
      signal?: AbortSignal;
    } = {}
  ): Promise<{ blob: Blob; telemetry: PipelineTelemetry | null }> {
    // Synced Canvas workflows keep a stable local id (sometimes a preset slug)
    // and record their server UUID separately. Send that UUID so the backend's
    // side-effect persistence targets the existing library entry instead of
    // minting a duplicate pipeline record.
    const { server_id: serverId, ...definition } = pipeline;
    const res = await longRequest(`${BASE_URL}/v1/pipeline/execute`, {
      method: 'POST',
      signal: options.signal,
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        pipeline: { ...definition, id: serverId || definition.id },
        input_text: options.text,
        input_audio_base64: options.inputAudioBase64,
        background_audio_base64: options.backgroundAudioBase64,
        background_audio_asset_id: options.backgroundAudioAssetId,
      }),
    });

    if (!res.ok) {
      const err = new Error(await apiError(res, 'Pipeline execution failed')) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }

    let telemetry: PipelineTelemetry | null = null;
    const rawTelemetry = res.headers.get('x-voxforge-pipeline-telemetry');
    if (rawTelemetry) {
      try {
        const binary = atob(rawTelemetry);
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        if (
          parsed &&
          typeof parsed.total_ms === 'number' &&
          Array.isArray(parsed.stages)
        ) {
          telemetry = {
            total_ms: parsed.total_ms,
            stages: parsed.stages
              .filter(
                (stage: unknown): stage is { node_id: string; latency_ms: number; output?: unknown } =>
                  typeof stage === 'object' &&
                  stage !== null &&
                  typeof (stage as { node_id?: unknown }).node_id === 'string' &&
                  typeof (stage as { latency_ms?: unknown }).latency_ms === 'number'
              )
              .map(
                (stage: { node_id: string; latency_ms: number; output?: unknown }): PipelineStageTiming => {
                  const output = normalizeStageOutput(stage.output);
                  return {
                    node_id: stage.node_id,
                    latency_ms: stage.latency_ms,
                    ...(output ? { output } : {}),
                  };
                }
              ),
          };
        }
      } catch (err) {
        console.warn('Could not decode pipeline telemetry header', err);
      }
    }

    const blob = await res.blob();
    return { blob, telemetry };
  },

  async listPipelines(signal?: AbortSignal): Promise<PipelineDefinition[]> {
    const res = await request(`${BASE_URL}/v1/pipelines`, {
      method: 'GET',
      headers: getHeaders(),
      signal,
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to load saved pipelines'));
    }
    const payload = await parseJson<{ count?: number; pipelines?: PipelineDefinition[] }>(res);
    return Array.isArray(payload.pipelines) ? payload.pipelines : [];
  },

  async getPipeline(id: string, signal?: AbortSignal): Promise<PipelineDefinition> {
    const res = await request(`${BASE_URL}/v1/pipelines/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: getHeaders(),
      signal,
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to load saved pipeline'));
    }
    return parseJson<PipelineDefinition>(res);
  },

  async savePipeline(pipeline: PipelineDefinition, signal?: AbortSignal): Promise<PipelineDefinition> {
    const res = await request(`${BASE_URL}/v1/pipelines`, {
      method: 'POST',
      signal,
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(pipeline),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to save pipeline on server'));
    }
    return parseJson<PipelineDefinition>(res);
  },

  async deletePipeline(id: string, signal?: AbortSignal): Promise<void> {
    const res = await request(`${BASE_URL}/v1/pipelines/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getHeaders(),
      signal,
    });
    // A pipeline already removed by another client counts as deleted.
    if (!res.ok && res.status !== 404) {
      throw new Error(await apiError(res, 'Failed to delete pipeline on server'));
    }
  },

  async runAbTest(
    scenario: AbTestScenario,
    signal?: AbortSignal,
    options?: { includeAudio?: boolean }
  ): Promise<AbTestComparison> {
    const includeAudioQuery = options?.includeAudio ? '?include_audio=true' : '';
    const res = await longRequest(`${BASE_URL}/v1/qa/ab-test${includeAudioQuery}`, {
      method: 'POST',
      signal,
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        name: scenario.name,
        text: scenario.text,
        variant_a: {
          text: '',
          voice_id: scenario.variant_a.voice_id,
          speed: scenario.variant_a.speed ?? 1.0,
          pitch: scenario.variant_a.pitch ?? 0.0,
          format: 'wav',
        },
        variant_b: {
          text: '',
          voice_id: scenario.variant_b.voice_id,
          speed: scenario.variant_b.speed ?? 1.0,
          pitch: scenario.variant_b.pitch ?? 0.0,
          format: 'wav',
        },
      }),
    });

    if (!res.ok) {
      throw new Error(await apiError(res, 'A/B Test failed'));
    }

    return parseJson(res);
  },

  async getCatalogDetails(type?: string, installedOnly?: boolean): Promise<CatalogListPayload> {
    const params = new URLSearchParams();
    if (type) params.append('type', type);
    if (installedOnly) params.append('installed_only', 'true');

    const res = await request(`${BASE_URL}/v1/catalog/models?${params.toString()}`, {
      headers: getHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch catalog models');
    return parseJson(res);
  },

  async installModel(
    id: string,
    options?: { background?: boolean; acknowledgeLicense?: boolean }
  ): Promise<CatalogItem | InstallAcceptedPayload> {
    const params = new URLSearchParams();
    if (options?.background) params.set('background', 'true');
    if (options?.acknowledgeLicense) params.set('acknowledge_license', 'true');
    const query = params.toString() ? `?${params.toString()}` : '';
    const res = await longRequest(
      `${BASE_URL}/v1/catalog/models/${encodeURIComponent(id)}/install${query}`,
      {
        method: 'POST',
        headers: getHeaders({ 'Content-Type': 'application/json' }),
      }
    );
    if (!res.ok) {
      throw new Error(await apiError(res, 'Model install failed'));
    }
    return parseJson(res);
  },

  /** Tier-aware one-click setup plan for the detected host hardware. */
  async getMaxSetupPlan(options?: { acknowledgeLicense?: boolean }): Promise<MaxSetupPlan> {
    const query = options?.acknowledgeLicense ? '?acknowledge_license=true' : '';
    const res = await request(`${BASE_URL}/v1/catalog/max-setup${query}`, {
      headers: getHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch max setup plan');
    return parseJson(res);
  },

  /** Queue every missing model in the max setup plan (skips installed models). */
  async installMaxSetup(options?: {
    background?: boolean;
    acknowledgeLicense?: boolean;
  }): Promise<MaxSetupInstallResponse> {
    const params = new URLSearchParams();
    if (options?.background) params.set('background', 'true');
    if (options?.acknowledgeLicense) params.set('acknowledge_license', 'true');
    const query = params.toString() ? `?${params.toString()}` : '';
    const res = await longRequest(
      `${BASE_URL}/v1/catalog/max-setup/install${query}`,
      {
        method: 'POST',
        headers: getHeaders({ 'Content-Type': 'application/json' }),
      }
    );
    if (!res.ok) {
      throw new Error(await apiError(res, 'Max setup install failed'));
    }
    return parseJson(res);
  },

  /** Progress for one install, or null when the server tracks nothing for it. */
  async getInstallProgress(id: string): Promise<InstallProgress | null> {
    const res = await request(
      `${BASE_URL}/v1/catalog/installs/${encodeURIComponent(id)}`,
      { headers: getHeaders() }
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('Failed to read install progress');
    return parseJson(res);
  },

  /** Every tracked install, including ones started from another tab or session. */
  async listInstalls(): Promise<InstallProgress[]> {
    const res = await request(`${BASE_URL}/v1/catalog/installs`, { headers: getHeaders() });
    if (!res.ok) throw new Error('Failed to list installs');
    const payload = (await parseJson(res)) as { installs?: InstallProgress[] };
    return payload?.installs ?? [];
  },

  async uninstallModel(id: string): Promise<CatalogItem> {
    const res = await longRequest(`${BASE_URL}/v1/catalog/models/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getHeaders(),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Model uninstall failed'));
    }
    return parseJson(res);
  },

  async cloneVoice(payload: CloneVoicePayload): Promise<VoiceProfile> {
    const res = await longRequest(`${BASE_URL}/v1/voices/clone`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Voice cloning failed'));
    }
    return parseJson(res);
  },

  async fetchRemoteAudioUrl(url: string): Promise<{
    audio_base64: string;
    filename: string;
    content_type: string;
    size_bytes: number;
    source_url: string;
    normalized_wav: boolean;
  }> {
    // Only absolute http(s) URLs are valid here; reject javascript:/data:/file:
    // before they are ever forwarded to the backend fetcher.
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('Enter a valid absolute URL (http:// or https://).');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http(s) audio URLs are supported.');
    }
    const res = await longRequest(`${BASE_URL}/v1/voices/fetch-url`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ url }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Remote audio fetch failed'));
    }
    return parseJson(res);
  },

  async refineVoice(profileId: string, payload: RefineVoicePayload): Promise<VoiceProfile> {
    const res = await longRequest(`${BASE_URL}/v1/voices/profiles/${encodeURIComponent(profileId)}/refine`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Voice refinement failed'));
    }
    return parseJson(res);
  },

  async deleteVoiceProfile(profileId: string): Promise<void> {
    const res = await request(`${BASE_URL}/v1/voices/profiles/${encodeURIComponent(profileId)}`, {
      method: 'DELETE',
      headers: getHeaders(),
    });
    if (!res.ok) {
      const err = new Error(await apiError(res, 'Failed to delete voice profile')) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
  },

  async transcribeAudio(
    audioBase64: string,
    model = 'whisper-base',
    language?: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<{
    text: string;
    duration_seconds?: number;
    source?: string;
    language?: string;
    language_probability?: number;
    warning?: string;
  }> {
    const res = await longRequest(`${BASE_URL}/v1/audio/transcriptions`, {
      method: 'POST',
      signal: options.signal,
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        audio_base64: audioBase64,
        model,
        language: language || undefined,
        response_format: 'json',
      }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Audio transcription failed'));
    }
    const source = res.headers.get('X-VoxForge-ASR-Source') || undefined;
    const data = await parseJson<{
      text: string;
      duration_seconds?: number;
      language?: string;
      language_probability?: number;
      warning?: string;
    }>(res);
    return { ...data, source };
  },

  async refineText(
    text: string,
    options: {
      remove_fillers?: boolean;
      fix_repetitions?: boolean;
      punctuation_pass?: boolean;
      language?: string;
      signal?: AbortSignal;
    } = {}
  ): Promise<{ refined_text: string; removed_fillers: number; cleaned_repetitions: number }> {
    const res = await longRequest(`${BASE_URL}/v1/audio/refine`, {
      method: 'POST',
      signal: options.signal,
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        text,
        strip_fillers: options.remove_fillers ?? true,
        strip_hallucinations: options.fix_repetitions ?? true,
        fix_punctuation: options.punctuation_pass ?? true,
        language: options.language && options.language !== 'AUTO' ? options.language : undefined,
      }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Text refinement failed'));
    }
    const data = await parseJson<{
      refined_text?: string;
      fillers_removed?: number;
      removed_fillers?: number;
      hallucination_loops_removed?: number;
      cleaned_repetitions?: number;
    }>(res);
    return {
      refined_text: data.refined_text ?? text,
      removed_fillers: Number(data.fillers_removed ?? data.removed_fillers ?? 0),
      cleaned_repetitions: Number(data.hallucination_loops_removed ?? data.cleaned_repetitions ?? 0),
    };
  },

  async speechToSpeechWithMeta(payload: {
    audio_base64: string;
    target_voice: string;
    speed?: number;
    preserve_tempo?: boolean;
    language?: string;
    instruct?: string;
    seed?: number;
    precision?: number;
    allow_tone_match?: boolean;
    signal?: AbortSignal;
  }): Promise<{ blob: Blob; metadata: SynthesisMetadata }> {
    const res = await longRequest(`${BASE_URL}/v1/audio/speech-to-speech`, {
      method: 'POST',
      signal: payload.signal,
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        audio_base64: payload.audio_base64,
        target_voice: payload.target_voice,
        speed: payload.speed ?? 1.0,
        preserve_tempo: payload.preserve_tempo ?? true,
        language: payload.language && payload.language !== 'AUTO' ? payload.language : undefined,
        instruct: payload.instruct,
        seed: payload.seed,
        precision: payload.precision,
        ...(payload.allow_tone_match ? { allow_tone_match: true } : {}),
        response_format: 'wav',
      }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Speech-to-Speech conversion failed'));
    }
    const rawWarnings = res.headers.get('X-VoxForge-Warnings') || '';
    const metadata: SynthesisMetadata = {
      backend: res.headers.get('X-VoxForge-Backend') || undefined,
      device: res.headers.get('X-VoxForge-Device') || undefined,
      transcriptSource: res.headers.get('X-VoxForge-Transcript-Source') || undefined,
      warnings: rawWarnings
        .split(' | ')
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    };
    return { blob: await res.blob(), metadata };
  },

  async speechToSpeech(payload: {
    audio_base64: string;
    target_voice: string;
    speed?: number;
    preserve_tempo?: boolean;
    language?: string;
    instruct?: string;
    seed?: number;
    precision?: number;
    allow_tone_match?: boolean;
    signal?: AbortSignal;
  }): Promise<Blob> {
    const { blob } = await api.speechToSpeechWithMeta(payload);
    return blob;
  },

  async assessAudio(audio_base64: string): Promise<{
    duration_seconds: number;
    sample_rate: number;
    channels: number;
    peak_dbfs: number;
    rms_dbfs: number;
    snr_estimate_db: number;
    clipping_detected: boolean;
    is_silent: boolean;
    clarity_rating: 'excellent' | 'good' | 'fair' | 'noisy';
    recommendations: string[];
  }> {
    const res = await longRequest(`${BASE_URL}/v1/voices/assess`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ audio_base64 }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Audio assessment failed'));
    }
    return parseJson(res);
  },

  async cleanReferenceAudio(payload: {
    audio_base64: string;
    high_pass_hz?: number;
    trim_threshold_dbfs?: number;
    padding_ms?: number;
    target_peak_dbfs?: number;
  }): Promise<CleanReferenceResponse> {
    const res = await longRequest(`${BASE_URL}/v1/voices/clean`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Reference clean failed'));
    }
    return parseJson(res);
  },

  async renderBatch(payload: BatchRenderPayload): Promise<BatchRenderDownload> {
    const res = await longRequest(`${BASE_URL}/v1/audio/batch`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Batch render failed'));
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') || '';
    return {
      blob,
      filename: parseContentDispositionFilename(disposition, 'voxforge-batch.zip'),
      sha256: res.headers.get('x-voxforge-zip-sha256') || '',
      lineCount: Number(res.headers.get('x-voxforge-batch-lines') || '0'),
    };
  },

  async designVoice(payload: {
    prompt: string;
    name?: string;
    gender?: 'male' | 'female' | 'neutral';
    language?: string;
    director?: {
      energy: number;
      emotion: number;
      pace: number;
      intimacy: number;
      formality: number;
    };
  }): Promise<Voice> {
    const res = await longRequest(`${BASE_URL}/v1/voices/design`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Voice design failed'));
    }
    return parseJson(res);
  },

  async exportPersona(voiceId: string): Promise<PersonaBundle> {
    const res = await request(`${BASE_URL}/v1/voices/${encodeURIComponent(voiceId)}/export`, {
      headers: getHeaders(),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to export persona bundle'));
    }
    return parseJson(res);
  },

  async bakeVoxPack(profileId: string): Promise<VoxPackDownload> {
    const res = await longRequest(
      `${BASE_URL}/v1/voices/profiles/${encodeURIComponent(profileId)}/voxpack`,
      {
        method: 'POST',
        headers: getHeaders(),
      }
    );
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to bake .voxpack voice pack'));
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') || '';
    return {
      blob,
      filename: parseContentDispositionFilename(
        disposition,
        'voxforge-voice.voxpack'
      ),
      packSha256: res.headers.get('x-voxforge-voxpack-sha256') || '',
      referenceSha256: res.headers.get('x-voxforge-reference-sha256') || '',
      stateSha256: res.headers.get('x-voxforge-state-sha256') || '',
      stateSizeBytes: Number(res.headers.get('x-voxforge-state-size-bytes') || '0'),
      tensorCount: Number(res.headers.get('x-voxforge-tensor-count') || '0'),
      sequenceLength: Number(res.headers.get('x-voxforge-sequence-length') || '0'),
      normalizedReferenceBytes: Number(
        res.headers.get('x-voxforge-normalized-reference-bytes') || '0'
      ),
    };
  },

  async importPersona(bundle: Record<string, unknown>): Promise<Voice> {
    const res = await request(`${BASE_URL}/v1/voices/import`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(bundle),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to import persona bundle'));
    }
    return parseJson(res);
  },

  async blendVoices(payload: BlendVoicesPayload): Promise<BlendVoicesResponse> {
    const res = await longRequest(`${BASE_URL}/v1/voices/profiles/blend`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to blend voice profiles'));
    }
    return parseJson(res);
  },

  async getDictionary(): Promise<{ count: number; entries: Array<{ term: string; replacement: string; note?: string }> }> {
    const res = await request(`${BASE_URL}/v1/pronunciation/dictionary`, {
      headers: getHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch pronunciation dictionary');
    return parseJson(res);
  },

  async upsertDictionary(entry: { term: string; replacement: string; note?: string }): Promise<{ count: number; entries: Array<{ term: string; replacement: string; note?: string }> }> {
    const res = await request(`${BASE_URL}/v1/pronunciation/dictionary`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(entry),
    });
    if (!res.ok) throw new Error('Failed to save pronunciation entry');
    return parseJson(res);
  },

  async deleteDictionary(term: string): Promise<void> {
    const res = await request(`${BASE_URL}/v1/pronunciation/dictionary/${encodeURIComponent(term)}`, {
      method: 'DELETE',
      headers: getHeaders(),
    });
    if (!res.ok) throw new Error('Failed to delete pronunciation entry');
  },

  async applyPronunciation(text: string, language?: string): Promise<{ original: string; processed: string; replacements_count: number }> {
    const res = await request(`${BASE_URL}/v1/pronunciation/apply`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ text, language }),
    });
    if (!res.ok) throw new Error('Failed to apply pronunciation rules');
    return parseJson(res);
  },

  async importLexicon(payload: { format: 'pls' | 'json'; content: string; replace?: boolean }): Promise<{ imported: number; total_entries: number; format: string; replaced: boolean }> {
    const res = await request(`${BASE_URL}/v1/pronunciation/dictionary/import`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to import lexicon'));
    }
    return parseJson(res);
  },

  async exportLexicon(format: 'pls' | 'json', lang?: string): Promise<string> {
    const params = new URLSearchParams({ format });
    if (lang) params.set('lang', lang);
    const res = await request(`${BASE_URL}/v1/pronunciation/dictionary/export?${params.toString()}`, {
      headers: getHeaders(),
    });
    if (!res.ok) throw new Error('Failed to export lexicon');
    return res.text();
  },

  async verifyWatermark(audioBase64: string): Promise<{ is_detected: boolean; confidence: number; payload?: number; signature_match: boolean; sample_rate: number; duration_seconds: number }> {
    const res = await longRequest(`${BASE_URL}/v1/audio/verify-watermark`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ audio_base64: audioBase64 }),
    });
    if (!res.ok) throw new Error('Failed to verify audio watermark');
    return parseJson(res);
  },

  async verifyVoice(payload: {
    reference_audio_base64?: string;
    test_audio_base64: string;
    voice_profile_id?: string;
  }): Promise<{
    similarity_score: number;
    embedding_similarity: number;
    is_match: boolean;
    confidence_rating: 'high' | 'medium' | 'low';
    reference_f0_hz: number;
    test_f0_hz: number;
    pitch_match_percent: number;
    timbre_match_percent: number;
    formant_match_percent: number;
    cadence_match_percent: number;
    overall_biometric_score: number;
    recommendations: string[];
  }> {
    const res = await longRequest(`${BASE_URL}/v1/voices/verify`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Voice verification failed'));
    }
    return parseJson(res);
  },

  async checkAudioSignal(audioBase64: string): Promise<{
    metrics: {
      duration_seconds: number;
      sample_rate: number;
      channels: number;
      total_samples: number;
      peak_amplitude: number;
      peak_dbfs: number;
      rms_amplitude: number;
      rms_dbfs: number;
      clipping_samples_count: number;
      is_silent: boolean;
      snr_estimate_db: number;
    };
    is_clean: boolean;
    warnings_count: number;
    anomalies: Array<{
      kind: 'Clipping' | 'LongSilence' | 'RelativeVolumeJump' | 'DcOffset' | 'EmptyAudio' | 'InvalidSample';
      severity: 'Info' | 'Warning' | 'Critical';
      timestamp_seconds: number;
      duration_seconds?: number;
      value: number;
      message: string;
    }>;
    scan_bounded: boolean;
  }> {
    const res = await longRequest(`${BASE_URL}/v1/audio/check`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ audio_base64: audioBase64 }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Audio signal check failed'));
    }
    return parseJson(res);
  },

  async parseManuscript(options: {
    manuscript_text: string;
    title?: string;
    default_voice?: string;
    default_speed?: number;
    job_id?: string;
    max_words_per_chapter?: number;
    signal?: AbortSignal;
  }): Promise<ParseManuscriptResult> {
    const { signal, ...body } = options;
    const res = await longRequest(`${BASE_URL}/v1/jobs/parse-manuscript`, {
      method: 'POST',
      signal,
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Manuscript parse failed'));
    }
    return parseJson(res);
  },

  async dubScript(
    payload: DubRequestPayload,
    options?: { signal?: AbortSignal }
  ): Promise<DubResponse> {
    const res = await longRequest(`${BASE_URL}/v1/audio/dub`, {
      method: 'POST',
      signal: options?.signal,
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Dubbing failed'));
    }
    return parseJson(res);
  },

  /**
   * Dubbing with live per-line progress over NDJSON. The server synthesizes
   * lines sequentially and emits progress events as each finishes, then mixes
   * and returns the same DubResponse as `/v1/audio/dub` in a `complete` event.
   */
  async dubScriptStream(
    payload: DubRequestPayload,
    options?: {
      signal?: AbortSignal;
      onProgress?: (event: DubStreamProgressEvent) => void;
    }
  ): Promise<DubResponse> {
    const res = await longRequest(`${BASE_URL}/v1/audio/dub/stream`, {
      method: 'POST',
      signal: options?.signal,
      headers: getHeaders({
        'Content-Type': 'application/json',
        Accept: 'application/x-ndjson',
      }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Dubbing failed'));
    }
    if (!res.body) {
      throw new Error('This browser cannot read streaming dubbing progress.');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalResponse: DubResponse | null = null;

    const handleLine = (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      let event: DubStreamEvent;
      try {
        event = JSON.parse(trimmed) as DubStreamEvent;
      } catch {
        throw new Error('Malformed progress event from the dubbing stream.');
      }
      if (!event || typeof event !== 'object') return;
      if (event.type === 'progress') {
        options?.onProgress?.(event);
      } else if (event.type === 'complete') {
        finalResponse = event.response;
      } else if (event.type === 'error') {
        throw new Error(extractApiError(event.error, 'Dubbing failed'));
      }
    };

    let streamEnded = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          streamEnded = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf('\n');
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          handleLine(line);
          newlineIndex = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleLine(buffer);
    } catch (err) {
      if (!streamEnded) {
        void reader.cancel().catch(() => undefined);
      }
      throw err;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader lock already released by cancel/error path.
      }
    }

    if (!finalResponse) {
      throw new Error('Dubbing stream ended before the mixed audio was returned.');
    }
    return finalResponse;
  },

  async listJobCheckpoints(): Promise<JobCheckpointManifest[]> {
    const res = await request(`${BASE_URL}/v1/jobs/checkpoints`, {
      headers: getHeaders(),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to list job checkpoints'));
    }
    const data = await parseJson<{ jobs?: JobCheckpointManifest[] }>(res);
    return asArray<JobCheckpointManifest>(data?.jobs);
  },

  async createJobCheckpoint(payload: {
    job_id: string;
    job_type: string;
    title: string;
    chapters: Array<{ title: string; text: string; voice_id: string; speed?: number }>;
  }): Promise<JobCheckpointManifest> {
    const res = await request(`${BASE_URL}/v1/jobs/checkpoint`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to create job checkpoint'));
    }
    return parseJson(res);
  },

  async resumeJob(jobId: string): Promise<ResumeJobResponse> {
    const res = await request(`${BASE_URL}/v1/jobs/${encodeURIComponent(jobId)}/resume`, {
      method: 'POST',
      headers: getHeaders(),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to inspect job checkpoint'));
    }
    return parseJson(res);
  },

  async completeChapter(
    jobId: string,
    payload: {
      chapter_index: number;
      output_path: string;
      duration_ms: number;
      sha256: string;
    }
  ): Promise<JobCheckpointManifest> {
    const res = await request(`${BASE_URL}/v1/jobs/${encodeURIComponent(jobId)}/complete`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed to update chapter checkpoint'));
    }
    return parseJson(res);
  },

  async checkSystemUpdate(force = false): Promise<SystemUpdateInfo> {
    if (!force && inFlightUpdateCheck) {
      return inFlightUpdateCheck;
    }
    const query = force ? '?force=true' : '';
    const task = (async () => {
      const res = await request(`${BASE_URL}/v1/system/update${query}`, {
        headers: getHeaders(),
      });
      if (!res.ok) {
        throw new Error(await apiError(res, 'Failed checking for updates'));
      }
      return parseJson<SystemUpdateInfo>(res);
    })();
    if (!force) {
      inFlightUpdateCheck = task.finally(() => {
        if (inFlightUpdateCheck === task) inFlightUpdateCheck = null;
      });
      return inFlightUpdateCheck;
    }
    return task;
  },

  async getSystemUpdateProgress(): Promise<SystemUpdateProgress> {
    const res = await request(`${BASE_URL}/v1/system/update/progress`, {
      headers: getHeaders(),
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed reading update progress'));
    }
    return parseJson(res);
  },

  async applySystemUpdate(autoRestart = false): Promise<SystemUpdateApplyResult> {
    const res = await longRequest(`${BASE_URL}/v1/system/update/apply`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ auto_restart: autoRestart }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Update installation failed'));
    }
    return parseJson(res);
  },

  async restartSystemServer(): Promise<{ status: string; message: string }> {
    const res = await longRequest(`${BASE_URL}/v1/system/restart`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Server restart failed'));
    }
    return parseJson(res);
  },

  async getRuntimeStatus(): Promise<RuntimeStatusResponse> {
    if (inFlightRuntimeStatus) {
      return inFlightRuntimeStatus;
    }
    // Host inspection may spawn Python (`import torch`) on a cold cache.
    const task = (async () => {
      const res = await request(`${BASE_URL}/v1/system/runtimes`, { headers: getHeaders() }, 30000);
      if (!res.ok) {
        throw new Error(await apiError(res, 'Failed querying host runtimes'));
      }
      return parseJson<RuntimeStatusResponse>(res);
    })();
    inFlightRuntimeStatus = task.finally(() => {
      if (inFlightRuntimeStatus === task) inFlightRuntimeStatus = null;
    });
    return inFlightRuntimeStatus;
  },

  async startSidecar(
    backend: 'auto' | 'omnivoice' | 'indicf5' | 'chatterbox' | 'cosyvoice' | 'f5tts' | 'kokoro' | 'kitten' | 'canto' | 'pocket' | 'voxcpm' | 'qwen3_tts' = 'auto',
    port?: number,
    options?: { acknowledgeLicense?: boolean; restart?: boolean }
  ): Promise<{
    status: string;
    backend: string;
    port: number;
    url: string;
    message: string;
    device_fallback?: boolean;
    device_fallback_reason?: string | null;
  }> {
    const res = await longRequest(`${BASE_URL}/v1/system/sidecar/start`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        backend,
        port,
        acknowledge_license: options?.acknowledgeLicense === true,
        restart: options?.restart === true,
      }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, 'Failed starting neural sidecar'));
    }
    return parseJson(res);
  },

  async prewarmSidecar(): Promise<{ status: string; accepted: boolean }> {
    if (inFlightPrewarm) {
      return inFlightPrewarm;
    }
    if (Date.now() - lastPrewarmAt < PREWARM_COOLDOWN_MS) {
      return { status: 'cooldown', accepted: false };
    }
    lastPrewarmAt = Date.now();
    // Fire-and-forget warm-up for an idle-stopped sidecar. Callers swallow
    // network errors because the actual synthesis request still lazily starts
    // the sidecar if this background hint did not reach the server.
    const task = (async () => {
      const res = await request(`${BASE_URL}/v1/system/sidecar/prewarm`, {
        method: 'POST',
        headers: getHeaders({ 'Content-Type': 'application/json' }),
        body: '{}',
      });
      if (!res.ok) {
        lastPrewarmAt = 0;
        throw new Error(await apiError(res, 'Failed prewarming neural sidecar'));
      }
      return parseJson<{ status: string; accepted: boolean }>(res);
    })();
    inFlightPrewarm = task.finally(() => {
      if (inFlightPrewarm === task) inFlightPrewarm = null;
    });
    return inFlightPrewarm;
  },

  async installNativeRuntime(
    target: 'piper'
  ): Promise<{ status: string; target: string; python_required: boolean; binary_path: string; message: string }> {
    const res = await longRequest(`${BASE_URL}/v1/system/runtimes/install-native`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ target }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, `Failed installing native ${target} binary`));
    }
    return parseJson(res);
  },

  async muxVideoVoiceOver(options: {
    video: File;
    audio: Blob;
    subtitles?: Blob | null;
    mode: 'replace' | 'mix';
    originalVolume?: number;
    signal?: AbortSignal;
    onUploadProgress?: (percent: number) => void;
    onStageChange?: (stage: 'uploading' | 'muxing') => void;
  }): Promise<Blob> {
    const form = new FormData();
    form.append('video', options.video, options.video.name || 'video.mp4');
    form.append('audio', options.audio, 'voxforge-master.wav');
    if (options.subtitles) {
      form.append('subtitles', options.subtitles, 'captions.srt');
    }
    form.append('mode', options.mode);
    form.append('original_volume', String(options.originalVolume ?? 0.35));

    return new Promise<Blob>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${BASE_URL}/v1/video/mux`, true);
      xhr.responseType = 'blob';
      const headers = getHeaders();
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() !== 'content-type') {
          xhr.setRequestHeader(k, v);
        }
      }

      const onAbort = () => {
        xhr.abort();
      };
      if (options.signal) {
        if (options.signal.aborted) {
          reject(new DOMException('MP4 export cancelled', 'AbortError'));
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      const cleanup = () => {
        options.signal?.removeEventListener('abort', onAbort);
      };

      options.onStageChange?.('uploading');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
          options.onUploadProgress?.(pct);
          if (pct >= 100) options.onStageChange?.('muxing');
        }
      };
      xhr.upload.onload = () => {
        options.onUploadProgress?.(100);
        options.onStageChange?.('muxing');
      };
      xhr.onabort = () => {
        cleanup();
        reject(new DOMException('MP4 export cancelled', 'AbortError'));
      };
      xhr.onerror = () => {
        cleanup();
        reject(new Error('Network error while uploading video for MP4 export.'));
      };
      xhr.onload = async () => {
        cleanup();
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(xhr.response as Blob);
          return;
        }
        let msg = `Video MP4 export failed (${xhr.status})`;
        try {
          const text = await (xhr.response as Blob).text();
          const parsed = JSON.parse(text) as { detail?: string; title?: string; error?: { message?: string } };
          msg = parsed.detail || parsed.error?.message || parsed.title || msg;
        } catch {
          // Keep status message fallback.
        }
        reject(new Error(msg));
      };
      xhr.send(form);
    });
  },

  async installRuntimePackage(
    pkg: 'kokoro' | 'piper' | 'whisper' | 'chatterbox' | 'kitten' | 'canto' | 'indicf5' | 'demucs' | 'pocket',
    options?: { acknowledgeLicense?: boolean }
  ): Promise<{ status: string; package: string; installed_specs: string[]; message: string }> {
    const res = await longRequest(`${BASE_URL}/v1/system/runtimes/install`, {
      method: 'POST',
      headers: getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        package: pkg,
        acknowledge_license: options?.acknowledgeLicense === true,
      }),
    });
    if (!res.ok) {
      throw new Error(await apiError(res, `Failed installing ${pkg} runtime`));
    }
    return parseJson(res);
  },
};
