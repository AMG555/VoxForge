import React from 'react';
import { AlertTriangle, Check, CheckCircle2, Gauge, Key, Layers, Loader2, Radio } from 'lucide-react';
import { RuntimeEndpointStatus, RuntimeStatusResponse, Voice } from '../../types';
import { useAppDispatch } from '../../store';
import { setWizardOpen } from '../../store/setupSlice';
import { getEngineBackendDisplayName } from '../../services/engineMetadata';
import { StudioSelect } from '../common/StudioControls';
import { isCustomVoice } from '../../utils/voiceHelpers';
import { isPiperVoiceInstalled, resolvePiperCatalogModelId } from '../../utils/voiceFilters';

export interface VoiceLabEngineBannerProps {
  selectedVoice: Voice | null | undefined;
  localVoices: Voice[];
  runtimeStatus: RuntimeStatusResponse | null;
  runtimeActionBusy: string | null;
  routerProvider: 'openrouter' | 'openai' | 'groq' | 'together' | 'custom';
  routerModelInput: string;
  routerCustomUrl: string;
  apiKeyInput: string;
  keySaved: boolean;
  hasLocalRouterOverride: boolean;
  onInstallRuntimeQuick: (pkg: 'kokoro' | 'piper' | 'whisper') => void;
  onInstallModelQuick: (modelId: string) => void;
  onStartSidecarQuick: (backend: 'auto' | 'omnivoice' | 'indicf5' | 'kokoro', port: number) => void;
  onNavigateTab?: (tab: 'catalog') => void;
  onSelectVoiceId: (id: string) => void;
  onProviderChange: (provider: 'openrouter' | 'openai' | 'groq' | 'together' | 'custom') => void;
  onRouterModelInputChange: (val: string) => void;
  onRouterCustomUrlChange: (val: string) => void;
  onApiKeyInputChange: (val: string) => void;
  onSaveRouterConfig: () => void;
  onClearRouterKey: () => void;
  simpleMode?: boolean;
}

export const VoiceLabEngineBanner: React.FC<VoiceLabEngineBannerProps> = ({
  selectedVoice,
  localVoices,
  runtimeStatus,
  runtimeActionBusy,
  routerProvider,
  routerModelInput,
  routerCustomUrl,
  apiKeyInput,
  keySaved,
  hasLocalRouterOverride,
  onInstallRuntimeQuick,
  onInstallModelQuick,
  onStartSidecarQuick,
  onNavigateTab,
  onSelectVoiceId,
  onProviderChange,
  onRouterModelInputChange,
  onRouterCustomUrlChange,
  onApiKeyInputChange,
  onSaveRouterConfig,
  onClearRouterKey,
  simpleMode = false,
}) => {
  const handleInstallRuntimeQuick = onInstallRuntimeQuick;
  const handleInstallModelQuick = onInstallModelQuick;
  const handleStartSidecarQuick = onStartSidecarQuick;
  const handleProviderChange = onProviderChange;
  const setRouterModelInput = onRouterModelInputChange;
  const setRouterCustomUrl = onRouterCustomUrlChange;
  const setApiKeyInput = onApiKeyInputChange;
  const handleSaveRouterConfig = onSaveRouterConfig;
  const handleClearRouterKey = onClearRouterKey;
  const switchToVoice = (id: string) => onSelectVoiceId(id);
  return (
    <>
          {selectedVoice?.engine_id === 'piper-tts' && (() => {
            const voiceId = selectedVoice.id;
            const catalogModelId = resolvePiperCatalogModelId(voiceId);
            const modelInstalled = isPiperVoiceInstalled(voiceId, runtimeStatus);
            const cliReady = Boolean(runtimeStatus?.piper_cli_available);
            return (
              <div className="p-3.5 rounded-lg bg-well border border-line flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div className="flex items-start space-x-3">
                  <Layers className="w-4 h-4 text-content flex-shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold text-content">
                      {simpleMode
                        ? cliReady && modelInstalled
                          ? 'Offline voice ready'
                          : 'Offline voice needs setup'
                        : `Piper ONNX Local Engine — ${cliReady && modelInstalled ? 'Ready Offline' : 'Setup Required'}`}
                    </div>
                    <p className="text-content-secondary text-2xs mt-0.5">
                      {simpleMode
                        ? cliReady && modelInstalled
                          ? 'Runs privately on your computer with no internet.'
                          : !cliReady && !modelInstalled
                          ? 'One-time download needed to use this offline voice.'
                          : !cliReady
                          ? 'Install the offline voice engine to start using this voice.'
                          : 'Download this voice to start using it offline.'
                        : !cliReady && !modelInstalled
                        ? `Requires Piper CLI runtime and '${catalogModelId}' weights.`
                        : !cliReady
                        ? `Voice weights found, but Piper CLI runtime is not installed on this machine.`
                        : !modelInstalled
                        ? `Requires '${catalogModelId}' ONNX weights to synthesize speech locally.`
                        : `Local Piper binary and '${catalogModelId}' weights detected cleanly.`}
                    </p>
                  </div>
                </div>
                <div className="flex items-center flex-wrap gap-2 shrink-0">
                  {!cliReady && (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleInstallRuntimeQuick('piper')}
                      className="vf-btn vf-btn-primary h-7 px-2.5 text-2xs"
                    >
                      {runtimeActionBusy === 'install-piper'
                        ? 'Installing…'
                        : simpleMode
                        ? 'Set up offline voices'
                        : 'Install Native Piper (No Python)'}
                    </button>
                  )}
                  {!modelInstalled && (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleInstallModelQuick(catalogModelId)}
                      className="px-2.5 py-1 rounded bg-elevated hover:bg-elevated text-content border border-line font-semibold text-2xs transition-colors"
                    >
                      {runtimeActionBusy === `model-${catalogModelId}`
                        ? 'Downloading…'
                        : simpleMode
                        ? 'Download voice'
                        : `Download ${voiceId}`}
                    </button>
                  )}
                  {onNavigateTab && (
                    <button
                      type="button"
                      onClick={() => onNavigateTab('catalog')}
                      className="vf-btn h-7 px-2.5 text-2xs"
                    >
                      Model Catalog
                    </button>
                  )}
                </div>
              </div>
            );
          })()}

          {selectedVoice?.engine_id === 'kokoro' && (
            <div
              className={`p-3.5 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs ${
                runtimeStatus?.kokoro_sidecar.running
                  ? 'bg-well border-line'
                  : 'bg-elevated border-line'
              }`}
            >
              <div className="flex items-start space-x-3">
                <Layers className="w-4 h-4 text-content-secondary flex-shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-content-secondary">
                    {simpleMode
                      ? runtimeStatus?.kokoro_sidecar.running
                        ? 'Offline voice ready'
                        : 'Offline voice isn’t running yet'
                      : `Kokoro-82M Neural Engine — ${runtimeStatus?.kokoro_sidecar.running ? 'Sidecar Running (:8880)' : 'Local Runtime Required'}`}
                  </div>
                  <p className="text-content-secondary text-2xs mt-0.5">
                    {simpleMode
                      ? runtimeStatus?.kokoro_sidecar.running
                        ? 'Ready to create speech privately on your computer.'
                        : 'Start this voice or switch to Aria to generate right away.'
                      : runtimeStatus?.kokoro_sidecar.running
                      ? 'Connected to Kokoro inference server at http://127.0.0.1:8880.'
                      : 'Kokoro voices require the Kokoro Python package & sidecar server on port 8880 (no silent mock beep fallback).'}
                  </p>
                </div>
              </div>
              {!runtimeStatus?.kokoro_sidecar.running && (
                <div className="flex items-center flex-wrap gap-2 shrink-0">
                  {runtimeStatus?.python_packages.kokoro ? (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleStartSidecarQuick('kokoro', 8880)}
                      className="vf-btn vf-btn-primary h-7 px-2.5 text-2xs"
                    >
                      {runtimeActionBusy === 'start-kokoro'
                        ? 'Starting…'
                        : simpleMode
                        ? 'Start voice'
                        : 'Start Kokoro Sidecar'}
                    </button>
                  ) : runtimeStatus?.python_available && (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleInstallRuntimeQuick('kokoro')}
                      className="vf-btn h-7 px-2.5 text-2xs"
                    >
                      {runtimeActionBusy === 'install-kokoro'
                        ? 'Installing…'
                        : simpleMode
                        ? 'Install offline voice'
                        : 'Install Kokoro Runtime'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const aria = localVoices.find((v) => v.id === 'en-US-AriaNeural');
                      if (aria) {
                        switchToVoice(aria.id);
                      }
                    }}
                    className="vf-btn h-7 px-2.5 text-2xs"
                  >
                    {simpleMode ? 'Switch to Aria' : 'Switch to Aria (Edge-TTS)'}
                  </button>
                </div>
              )}
            </div>
          )}

          {!simpleMode && selectedVoice?.engine_id === 'openai-router' && (
            <div className="p-4 rounded-md bg-well border border-line space-y-3.5 text-xs">
              <div className="flex items-center justify-between border-b border-line pb-2">
                <div className="flex items-center gap-2 text-content-secondary font-semibold">
                  <Key className="w-4 h-4" />
                  <span>External Router Platform &amp; Credentials</span>
                </div>
                <span className="text-2xs font-mono text-content-muted">Browser override</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-2xs font-mono text-content-secondary mb-1">
                    Router Provider
                  </label>
                  <StudioSelect
                    aria-label="Router Provider"
                    value={routerProvider}
                    onChange={(v) => handleProviderChange(v as 'openrouter' | 'openai' | 'groq' | 'together' | 'custom')}
                    options={[
                      { value: 'openrouter', label: 'OpenRouter (openrouter.ai)' },
                      { value: 'openai', label: 'OpenAI Direct (api.openai.com)' },
                      { value: 'groq', label: 'Groq Cloud (api.groq.com)' },
                      { value: 'together', label: 'Together AI (together.xyz)' },
                      { value: 'custom', label: 'Custom Server / Local URL' },
                    ]}
                    searchable={false}
                  />
                </div>

                <div>
                  <label className="block text-2xs font-mono text-content-secondary mb-1">
                    Model ID (optional with server env)
                  </label>
                  <input
                    type="text"
                    value={routerModelInput}
                    onChange={(e) => setRouterModelInput(e.target.value)}
                    placeholder="e.g. openai/tts-1, tts-1"
                    className="vf-input w-full h-8 px-2.5 text-xs font-mono"
                  />
                </div>
              </div>

              {routerProvider === 'custom' && (
                <div>
                  <label className="block text-2xs font-mono text-content-secondary mb-1">
                    Custom Base URL
                  </label>
                  <input
                    type="text"
                    value={routerCustomUrl}
                    onChange={(e) => setRouterCustomUrl(e.target.value)}
                    placeholder="e.g. http://localhost:8000/v1 or https://my-proxy/v1"
                    className="vf-input w-full h-8 px-2.5 text-xs font-mono"
                  />
                </div>
              )}

              <div>
                <label className="block text-2xs font-mono text-content-secondary mb-1">
                  API Key / Bearer Token (optional if set on server)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    placeholder={
                      routerProvider === 'openrouter'
                        ? 'sk-or-v1-...'
                        : routerProvider === 'openai'
                        ? 'sk-proj-...'
                        : routerProvider === 'groq'
                        ? 'gsk_...'
                        : 'Enter provider API key...'
                    }
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    className="vf-input flex-1 h-8 px-3 text-xs font-mono"
                  />
                  <button
                    type="button"
                    onClick={handleSaveRouterConfig}
                    className="vf-btn h-8 px-3 text-2xs"
                  >
                    {keySaved ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-success" />
                        <span>Saved</span>
                      </>
                    ) : (
                      <span>Save override</span>
                    )}
                  </button>
                  {apiKeyInput && (
                    <button
                      type="button"
                      onClick={handleClearRouterKey}
                      className="vf-btn h-8 px-2.5 text-2xs"
                      title="Remove saved router key from browser localStorage"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <p className="mt-1 text-2xs text-content-muted font-mono">
                  Saved in browser localStorage only when you click Save override — avoid shared machines.
                </p>
              </div>

              {!hasLocalRouterOverride && (
                <div className="p-2 rounded bg-surface border border-line text-content-secondary text-2xs font-mono">
                  Requests forward to server router settings (<code className="text-content">--router-url</code> / <code className="text-content">VOXFORGE_ROUTER_API_KEY</code>) unless overridden above.
                </div>
              )}
            </div>
          )}

          {selectedVoice?.engine_id === 'mock-tts' && (
            <div className="p-3 rounded-lg bg-well border border-line flex flex-wrap items-center justify-between gap-2 text-xs text-content-secondary">
              <div className="flex items-center space-x-2">
                <AlertTriangle className="w-4 h-4 text-content flex-shrink-0" />
                <span>
                  {simpleMode ? (
                    <>
                      <strong>Test tone only:</strong> plays a simple beep instead of a human voice.
                    </>
                  ) : (
                    <>
                      <strong>Calibration Test Tone Generator:</strong> Emits a 440 Hz mathematical sine tone for latency/DSP testing (not human speech).
                    </>
                  )}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  const aria = localVoices.find((v) => v.id === 'en-US-AriaNeural');
                  if (aria) {
                    switchToVoice(aria.id);
                  }
                }}
                className="px-2.5 py-1 rounded bg-elevated hover:bg-elevated text-content border border-line text-2xs font-semibold"
              >
                Switch to Human Voice (Aria)
              </button>
            </div>
          )}
    </>
  );
};

export interface VoiceLabAdvisorProps {
  selectedVoice: Voice | null | undefined;
  localVoices: Voice[];
  text: string;
  detectedLanguageCode: string;
  refinementSteps: number;
  runtimeStatus: RuntimeStatusResponse | null;
  runtimeActionBusy: string | null;
  runtimeActionInfo: string | null;
  neuralSidecar: RuntimeEndpointStatus | null;
  neuralRunning: boolean;
  neuralReady: boolean;
  neuralStarting: boolean;
  neuralBackendLabel: string;
  neuralDeviceDetail: string;
  cudaGpuName?: string;
  cpuOnlyOnCudaGpu: boolean;
  sidecarCpuFallback: boolean;
  sidecarCpuOnCudaGpu: boolean;
  onRestartSidecarQuick: () => void;
  onStartSidecarQuick: (backend: 'auto' | 'omnivoice' | 'indicf5' | 'kokoro', port: number) => void;
  onRefreshRuntimeStatus: () => void;
  onSelectVoice: (voice: Voice) => void;
  onSetRefinementSteps: (steps: number) => void;
  onSetText: (next: string) => void;
  onToast: (message: string, isError?: boolean) => void;
  simpleMode?: boolean;
}

export const VoiceLabAdvisor: React.FC<VoiceLabAdvisorProps> = ({
  selectedVoice,
  localVoices,
  text,
  detectedLanguageCode,
  refinementSteps,
  runtimeStatus,
  runtimeActionBusy,
  runtimeActionInfo,
  neuralSidecar,
  neuralRunning,
  neuralReady,
  neuralStarting,
  neuralBackendLabel,
  neuralDeviceDetail,
  cudaGpuName,
  cpuOnlyOnCudaGpu,
  sidecarCpuFallback,
  sidecarCpuOnCudaGpu,
  onRestartSidecarQuick,
  onStartSidecarQuick,
  onRefreshRuntimeStatus,
  onSelectVoice,
  onSetRefinementSteps,
  onSetText,
  onToast,
  simpleMode = false,
}) => {
  const dispatch = useAppDispatch();
  const detectedLang = { code: detectedLanguageCode };
  const cudaGpu = cudaGpuName ? { name: cudaGpuName } : undefined;
  const runStartSidecarQuick = (_b: string, _p: number, _c: boolean, _f: boolean) => onRestartSidecarQuick();
  const handleStartSidecarQuick = onStartSidecarQuick;
  const refreshRuntimeStatus = onRefreshRuntimeStatus;
  const handleSelectVoice = onSelectVoice;
  const setRefinementSteps = onSetRefinementSteps;
  const setText = onSetText;
  const flashToast = onToast;
  return (
    <>
            {(() => {
              const voiceLowRes =
                selectedVoice &&
                (selectedVoice.id.toLowerCase().includes('x_low') ||
                  selectedVoice.id.toLowerCase().endsWith('-low'));
              const mlHasDashOrBareNum =
                /[\u0D00-\u0D7F]/.test(text) &&
                (/[—–]/.test(text) ||
                  /(^|[.!?।;\n]\s*)(?:[1-9]|ഒന്ന്|രണ്ട്|മൂന്ന്|നാല്|അഞ്ച്|ആറ്|ഏഴ്)\s*[.)—–-]+/.test(text));
              const isIndicPrompt = /^(ml|hi|ta|te|kn|bn|mr|gu|pa|or|as)\b/i.test(detectedLang.code);

              if (selectedVoice?.engine_id === 'qwen3-tts' && cpuOnlyOnCudaGpu) {
                return (
                  <div className="px-3.5 py-2.5 rounded-lg bg-elevated border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-content-secondary min-w-0">
                      <AlertTriangle className="w-4 h-4 text-content shrink-0" />
                      {simpleMode ? (
                        <span>
                          <strong className="text-content">Voice cloning is running slowly on CPU.</strong>{' '}
                          Restart or open Setup to use your graphics card for much faster results.
                        </span>
                      ) : (
                      <span>
                        {sidecarCpuFallback ? (
                          <>
                            <strong className="text-content">Neural sidecar fell back to CPU</strong> while {cudaGpu?.name} is present
                            {neuralSidecar?.device_fallback_reason ? ` — ${neuralSidecar.device_fallback_reason}` : ''}. Short clips still work on CPU; restart the engine or re-run Runtime Setup to retry the GPU.
                          </>
                        ) : sidecarCpuOnCudaGpu ? (
                          <>
                            <strong className="text-content">Neural sidecar running on CPU</strong> while {cudaGpu?.name} is present
                            {neuralSidecar?.torch_version ? ` (PyTorch ${neuralSidecar.torch_version})` : ''} — restart the engine to use the GPU, or re-run Runtime Setup if CUDA wheels are missing.
                          </>
                        ) : (
                          <>
                            <strong className="text-content">CPU-only PyTorch detected</strong> while {cudaGpu?.name} is present — re-run Runtime Setup so the managed CUDA environment powers cloning (~10× faster).
                          </>
                        )}
                        {neuralSidecar?.python_executable ? (
                          <>
                            {' '}
                            Sidecar Python: <span className="font-mono">{neuralSidecar.python_executable}</span>.
                            {runtimeStatus?.python_executable &&
                              runtimeStatus.python_executable.toLowerCase() !==
                                neuralSidecar.python_executable.toLowerCase() && (
                                <>
                                  {' '}
                                  Host Python: <span className="font-mono">{runtimeStatus.python_executable}</span>.
                                </>
                              )}
                          </>
                        ) : (
                          runtimeStatus?.python_executable && (
                            <>
                              {' '}
                              Host Python: <span className="font-mono">{runtimeStatus.python_executable}</span>.
                            </>
                          )
                        )}
                      </span>
                      )}
                    </div>
                    {sidecarCpuFallback ? (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => void runStartSidecarQuick('omnivoice', 9000, true, true)}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>{runtimeActionBusy === 'start-omnivoice' ? 'Restarting…' : simpleMode ? 'Restart' : 'Restart Engine'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn h-7 text-2xs shrink-0"
                        >
                          <span>{simpleMode ? 'Open Setup' : 'Runtime Setup'}</span>
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => dispatch(setWizardOpen(true))}
                        className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                      >
                        <span>{simpleMode ? 'Speed up with GPU' : 'Enable GPU CUDA'}</span>
                      </button>
                    )}
                  </div>
                );
              }

              if (selectedVoice?.engine_id === 'qwen3-tts' && runtimeStatus) {
                const canStartIndic = Boolean(isIndicPrompt && runtimeStatus?.python_packages?.indicf5);
                const canStartOmni = Boolean(runtimeStatus?.python_packages?.omnivoice);
                const backendLabel = neuralBackendLabel || getEngineBackendDisplayName(neuralSidecar?.backend);
                const deviceName = neuralDeviceDetail ? ` (${neuralDeviceDetail})` : '';
                if (neuralStarting) {
                  return (
                    <div className="px-3.5 py-2.5 rounded-lg bg-elevated border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <Loader2 className="w-4 h-4 text-content shrink-0 animate-spin" />
                        <span>
                          {simpleMode ? (
                            <>
                              <strong className="text-content">Preparing voice cloning…</strong>{' '}
                              This can take a minute the first time. Your speech will be ready automatically.
                            </>
                          ) : (
                            <>
                              <strong className="text-content">Neural sidecar loading…</strong>{' '}
                              OmniVoice weights are loading into memory. This can take several minutes on CPU — synthesis will use it automatically when ready.
                            </>
                          )}
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={runtimeActionBusy !== null}
                        onClick={() => refreshRuntimeStatus()}
                        className="vf-btn h-7 text-2xs shrink-0"
                      >
                        <span>Refresh status</span>
                      </button>
                    </div>
                  );
                }
                if (neuralRunning && neuralReady && neuralSidecar?.cloning_capable === false) {
                  return (
                    <div className="px-3.5 py-2.5 rounded-lg bg-elevated border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <AlertTriangle className="w-4 h-4 text-content shrink-0" />
                        <span>
                          <strong className="text-content">Sidecar ready ({backendLabel}{deviceName})</strong>{' '}
                          but this backend does not support neural voice cloning. Start OmniVoice for cloned profiles.
                        </span>
                      </div>
                      {canStartOmni ? (
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => handleStartSidecarQuick('omnivoice', 9000)}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>Use OmniVoice (:9000)</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>Setup Neural Runtime</span>
                        </button>
                      )}
                    </div>
                  );
                }
                if (neuralRunning && neuralReady) {
                  return (
                    <div className="px-3.5 py-2 rounded-lg bg-well border border-line text-2xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
                        <span>
                          {simpleMode ? (
                            <>
                              <strong className="text-content">Voice cloning ready.</strong>
                            </>
                          ) : (
                            <>
                              <strong className="text-content">Neural sidecar ready:</strong>{' '}
                              {backendLabel}{deviceName} · neural cloning active for this voice.
                            </>
                          )}
                        </span>
                      </div>
                      {!simpleMode && runtimeActionInfo && (
                        <span className="font-mono text-content-muted truncate max-w-[260px]" title={runtimeActionInfo}>
                          {runtimeActionInfo}
                        </span>
                      )}
                    </div>
                  );
                }
                if (neuralRunning && !neuralReady) {
                  return (
                    <div className="px-3.5 py-2.5 rounded-lg bg-danger/10 border border-danger/30 text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <AlertTriangle className="w-4 h-4 text-danger shrink-0" />
                        <span>
                          {simpleMode ? (
                            <>
                              <strong className="text-content">Voice cloning couldn’t start.</strong>{' '}
                              Open Setup to repair it.
                            </>
                          ) : (
                            <>
                              <strong className="text-content">Sidecar running, backend failed to load:</strong>{' '}
                              {neuralSidecar?.error || 'no speech backend is ready.'}
                            </>
                          )}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {!simpleMode && neuralSidecar?.log_path && (
                          <span className="font-mono text-2xs text-content-muted hidden md:inline max-w-[220px] truncate" title={neuralSidecar.log_path}>
                            log: {neuralSidecar.log_path}
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => refreshRuntimeStatus()}
                          className="vf-btn h-7 text-2xs shrink-0"
                        >
                          <span>Recheck</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>Runtime Setup</span>
                        </button>
                      </div>
                    </div>
                  );
                }
                if (!neuralRunning) {
                  return (
                    <div className="px-3.5 py-2.5 rounded-md bg-elevated border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <Radio className="w-4 h-4 text-caution shrink-0" />
                        <span>
                          {simpleMode ? (
                            <>
                              <strong className="text-content">Voice cloning isn’t running yet.</strong>{' '}
                              {canStartOmni || canStartIndic
                                ? 'Start it to use this cloned voice.'
                                : 'Open Setup to turn on voice cloning.'}
                            </>
                          ) : (
                            <>
                              <strong className="text-content">Sidecar offline:</strong>{' '}
                              {canStartOmni
                                ? 'OmniVoice is installed but the sidecar is not running. Start it to enable neural cloning (Tone Match requires explicit opt-in).'
                                : canStartIndic
                                ? 'start IndicF5 (:9000) for studio Indic cloning accuracy.'
                                : 'install OmniVoice / IndicF5 in Runtime Setup for neural cloning; offline Tone Match requires explicit opt-in.'}
                            </>
                          )}
                        </span>
                      </div>
                      {canStartOmni ? (
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => handleStartSidecarQuick('omnivoice', 9000)}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>
                            {runtimeActionBusy === 'start-omnivoice'
                              ? 'Starting…'
                              : simpleMode
                              ? 'Start cloning'
                              : 'Start OmniVoice (:9000)'}
                          </span>
                        </button>
                      ) : canStartIndic ? (
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => handleStartSidecarQuick('indicf5', 9000)}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>{simpleMode ? 'Start cloning' : 'Start IndicF5 (:9000)'}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>{simpleMode ? 'Set up cloning' : 'Setup Neural Runtime'}</span>
                        </button>
                      )}
                    </div>
                  );
                }
                return null;
              }

              if (voiceLowRes) {
                const upgradeCandidate = localVoices.find(
                  (v) =>
                    v.engine_id !== 'mock-tts' &&
                    !v.id.toLowerCase().includes('x_low') &&
                    !v.id.toLowerCase().endsWith('-low') &&
                    (v.language || '').split('-')[0] === (selectedVoice.language || '').split('-')[0]
                ) || localVoices.find((v) => v.id === 'en-US-AriaNeural');
                return (
                  <div className="px-3.5 py-2.5 rounded-lg bg-surface border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-content-secondary min-w-0">
                      <Gauge className="w-4 h-4 text-content shrink-0" />
                      <span>
                        <strong className="text-content">Compact edge voice selected</strong> — switch to a Medium/Neural voice for richer natural articulation.
                      </span>
                    </div>
                    {upgradeCandidate && (
                      <button
                        type="button"
                        onClick={() => handleSelectVoice(upgradeCandidate)}
                        className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                      >
                        <span>Upgrade to {upgradeCandidate.name.split(' ')[0]}</span>
                      </button>
                    )}
                  </div>
                );
              }

              if (isCustomVoice(selectedVoice) && refinementSteps < 16) {
                return (
                  <div className="px-3.5 py-2 rounded-lg bg-surface border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                    <span className="text-content-secondary">
                      <strong className="text-content">Fast preview steps ({refinementSteps}):</strong> raise to 32 steps (OmniVoice default) for cleanest vocal clarity.
                    </span>
                    <button
                      type="button"
                      onClick={() => setRefinementSteps(32)}
                      className="vf-btn h-7 text-2xs border-line text-content shrink-0"
                    >
                      Set 32 Steps
                    </button>
                  </div>
                );
              }

              if (mlHasDashOrBareNum) {
                return (
                  <div className="px-3.5 py-2 rounded-lg bg-surface border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                    <span className="text-content-secondary">
                      <strong className="text-content">Indic phrasing tip:</strong> convert em-dashes and bare list digits into ordinals for clearer Malayalam rhythm.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const ordMap = ['ഒന്നാമത്തെ', 'രണ്ടാമത്തെ', 'മൂന്നാമത്തെ', 'നാലാമത്തെ', 'അഞ്ചാമത്തെ', 'ആറാമത്തെ', 'ഏഴാമത്തെ', 'എട്ടാമത്തെ', 'ഒൻപതാമത്തെ'];
                        const wordIdx: Record<string, number> = {
                          'ഒന്ന്': 0, 'ഒന്നു': 0, 'രണ്ട്': 1, 'രണ്ടു': 1, 'മൂന്ന്': 2, 'മൂന്നു': 2,
                          'നാല്': 3, 'നാലു': 3, 'അഞ്ച്': 4, 'അഞ്ചു': 4, 'ആറ്': 5, 'ആറു': 5, 'ഏഴ്': 6, 'ഏഴു': 6,
                        };
                        let fixed = text
                          .replace(
                            /(^|[.!?।;\n]\s*)(?:([1-9])|(ഒന്ന്|ഒന്നു|രണ്ട്|രണ്ടു|മൂന്ന്|മൂന്നു|നാല്|നാലു|അഞ്ച്|അഞ്ചു|ആറ്|ആറു|ഏഴ്|ഏഴു))\s*[.)—–-]+\s*/gm,
                            (_m, lead, d, w) => `${lead || ''}${ordMap[d ? Number(d) - 1 : (wordIdx[w] ?? 0)]}, `
                          )
                          .replace(/\s*[—–]+\s*/g, ', ');
                        const chMap: Record<string, string> = {
                          'ഒന്ന്': 'ഒന്നു', 'രണ്ട്': 'രണ്ടു', 'മൂന്ന്': 'മൂന്നു',
                          'നാല്': 'നാലു', 'അഞ്ച്': 'അഞ്ചു', 'ആറ്': 'ആറു', 'ഏഴ്': 'ഏഴു',
                        };
                        fixed = fixed.replace(
                          /(^|[^\u0D00-\u0D7F])(ഒന്ന്|രണ്ട്|മൂന്ന്|നാല്|അഞ്ച്|ആറ്|ഏഴ്)(?=$|[^\u0D00-\u0D7F])/g,
                          (_m, pre, w) => `${pre}${chMap[w] || w}`
                        );
                        setText(fixed);
                        flashToast('Optimized Malayalam phrasing, ordinals & dash pauses.');
                      }}
                      className="vf-btn h-7 text-2xs border-line text-content shrink-0"
                    >
                      Optimize Indic Phrasing
                    </button>
                  </div>
                );
              }
              return null;
            })()}
    </>
  );
};
