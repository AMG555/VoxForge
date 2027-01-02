import React, { useEffect, useRef, useState } from 'react';
import {
  Cpu,
  Server,
  Zap,
  Activity,
  ShieldCheck,
  ArrowUpCircle,
  Loader2,
  Play,
  Download,
  AlertTriangle,
  ExternalLink,
  Check,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { HardwareInfo, RuntimeStatusResponse, SystemUpdateInfo } from '../../types';
import { ScreenHeader } from '../common/ScreenHeader';
import { ConsentModal } from '../common/ConsentModal';
import { isTauriRuntime, openExternalUrl } from '../../services/desktopBridge';
import { api } from '../../services/api';
import {
  assessEngineSystemFit,
  ENGINE_REFERENCE_MAP,
  getEngineDisplayName,
} from '../../services/engineMetadata';

const fitDotColorLocal = (tier?: string): string => {
  if (tier === 'optimal') return 'bg-success';
  if (tier === 'good') return 'bg-content-secondary';
  if (tier === 'insufficient') return 'bg-danger';
  return 'bg-caution';
};

const sidecarPortSuffix = (url: string | undefined, fallback: number): string => {
  const match = url ? /:(\d+)(?:\/|$)/.exec(url) : null;
  return `:${match ? match[1] : fallback}`;
};

interface HardwareInspectorProps {
  hardware: HardwareInfo | null;
  onNavigateTab?: (tab: 'workflows' | 'canvas' | 'timeline' | 'voices' | 'catalog' | 'hardware' | 'qa') => void;
  updateInfo?: SystemUpdateInfo | null;
  onOpenUpdates?: () => void;
  onOpenRuntimeSetup?: () => void;
}

interface EngineDescriptor {
  name: string;
  category: string;
  description: string;
  statusBadge: {
    label: string;
    dot: string;
  };
  action?: {
    label: string;
    tab: 'catalog' | 'voices';
  };
}

const ENGINE_DESCRIPTORS: Record<string, EngineDescriptor> = {
  'edge-tts': {
    name: 'Microsoft Edge Cloud Relay',
    category: 'Cloud WebSocket Relay',
    description: 'High-fidelity zero-cost neural speech relay with real-time streaming chunking.',
    statusBadge: {
      label: 'Online & ready',
      dot: 'bg-success',
    },
  },
  'piper-tts': {
    name: 'Piper Local Neural ONNX Engine',
    category: 'Offline On-Device Neural',
    description: 'Ultra-fast native ONNX runtime running locally without cloud dependency. Requires model weights.',
    statusBadge: {
      label: 'Weights configured',
      dot: 'bg-caution',
    },
    action: {
      label: 'Manage in Catalog',
      tab: 'catalog',
    },
  },
  kokoro: {
    name: 'Kokoro-82M Neural Engine',
    category: 'Local ONNX / Python Sidecar',
    description: '82M-parameter natural voice engine (af_heart, af_bella, etc.). Requires local Kokoro sidecar running on port 8880.',
    statusBadge: {
      label: 'Sidecar required',
      dot: 'bg-caution',
    },
    action: {
      label: 'Open Catalog',
      tab: 'catalog',
    },
  },
  'openai-router': {
    name: 'OpenRouter & OpenAI Cloud Gateway',
    category: 'Upstream Model Router',
    description: 'Dynamic load-balancer and fall-through proxy for OpenRouter and OpenAI neural voices.',
    statusBadge: {
      label: 'Key not set',
      dot: 'bg-content-muted',
    },
    action: {
      label: 'Configure Key',
      tab: 'voices',
    },
  },
  'qwen3-tts': {
    name: 'VoxForge Studio Engine',
    category: 'Local Voice Cloning + Optional Tone Match',
    description: 'Local voice cloning via optional neural sidecar (OmniVoice, Chatterbox, CosyVoice, F5-TTS) or explicit non-neural Tone Match opt-in.',
    statusBadge: {
      label: 'Sidecar-gated',
      dot: 'bg-caution',
    },
  },
  'pocket-tts': {
    name: 'Pocket TTS CPU Engine',
    category: 'Compact CPU-First Sidecar',
    description: 'Fast CPU-first preset-voice synthesis; voice cloning requires gated weights.',
    statusBadge: {
      label: 'Optional sidecar',
      dot: 'bg-content-muted',
    },
    action: {
      label: 'Open Catalog',
      tab: 'catalog',
    },
  },
  'voxcpm2': {
    name: 'VoxCPM2 Multilingual Engine',
    category: 'Optional Isolated Heavy Sidecar',
    description: 'High-fidelity cloning model requiring an isolated Python 3.10-3.12 + CUDA environment.',
    statusBadge: {
      label: 'Isolated install only',
      dot: 'bg-content-muted',
    },
    action: {
      label: 'Open Catalog',
      tab: 'catalog',
    },
  },
  'mock-tts': {
    name: 'In-Memory Synthesis Benchmark Harness',
    category: 'Mathematical Test Harness',
    description: 'Deterministic sine wave harmonic generator for unit testing, buffer verification, and latency benchmarks.',
    statusBadge: {
      label: 'Benchmark harness',
      dot: 'bg-content-muted',
    },
  },
};

export const HardwareInspector: React.FC<HardwareInspectorProps> = ({
  hardware,
  onNavigateTab,
  updateInfo,
  onOpenUpdates,
  onOpenRuntimeSetup,
}) => {
  const [runtimes, setRuntimes] = useState<RuntimeStatusResponse | null>(null);
  const [runtimesError, setRuntimesError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [expandedEngines, setExpandedEngines] = useState<Set<string>>(new Set());
  const [actionNotice, setActionNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [sidecarLicensePrompt, setSidecarLicensePrompt] = useState<{
    backend: 'omnivoice';
    port: number;
  } | null>(null);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const toggleEngineDetails = (engineId: string) => {
    setExpandedEngines((prev) => {
      const next = new Set(prev);
      if (next.has(engineId)) next.delete(engineId);
      else next.add(engineId);
      return next;
    });
  };

  const refreshRuntimes = async (): Promise<RuntimeStatusResponse | null> => {
    try {
      const data = await api.getRuntimeStatus();
      if (unmountedRef.current) return data;
      setRuntimes(data);
      setRuntimesError(null);
      return data;
    } catch (err: any) {
      if (unmountedRef.current) return null;
      setRuntimesError(err?.message || 'Unable to reach VoxForge host runtime status.');
      return null;
    }
  };

  useEffect(() => {
    void refreshRuntimes();
    // Background prewarm/lazy-start can bring an idle-stopped sidecar online
    // while this page is already open. Poll on a light interval (server caches
    // the probe) so the Hardware page transitions from stopped/loading to live
    // without requiring a manual refresh.
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshRuntimes();
    }, 5000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refreshRuntimes();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const runStartSidecar = async (
    backend: 'auto' | 'omnivoice' | 'kokoro',
    port: number,
    acknowledgeLicense: boolean
  ) => {
    setBusyAction(`start-${backend}`);
    setActionNotice(null);
    try {
      const res = await api.startSidecar(backend, port, { acknowledgeLicense });
      if (unmountedRef.current) return;
      setActionNotice({ text: res.message });
      if (res.status === 'already_running') {
        setActionNotice({ text: `Sidecar (${backend}) active on :${port}.` });
        return;
      }
      // Cold OmniVoice/PyTorch loads on CPU can take 25-40s; keep polling so
      // the Hardware page reflects "Sidecar live" without a manual refresh.
      for (let attempt = 1; attempt <= 24; attempt++) {
        await new Promise((r) => setTimeout(r, 2500));
        if (unmountedRef.current) return;
        try {
          const rt = await refreshRuntimes();
          if (unmountedRef.current) return;
          const isLive =
            backend === 'kokoro'
              ? Boolean(rt?.kokoro_sidecar.running)
              : Boolean(rt?.neural_sidecar.running && rt?.neural_sidecar.ready);
          if (isLive) {
            setActionNotice({ text: `Sidecar (${backend}) active on :${port}.` });
            return;
          }
        } catch {
          // Ignore transient poll errors while weights load.
        }
      }
      if (!unmountedRef.current) {
        setActionNotice({
          text: `Sidecar (${backend}) is still warming up in the background — refresh in a moment if it is not shown live yet.`,
        });
      }
    } catch (err: any) {
      if (!unmountedRef.current) {
        setActionNotice({ text: err?.message || 'Failed starting sidecar', isError: true });
      }
    } finally {
      if (!unmountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleStartSidecar = (backend: 'auto' | 'omnivoice' | 'kokoro', port: number) => {
    if (backend === 'auto' || backend === 'omnivoice') {
      setSidecarLicensePrompt({ backend: 'omnivoice', port });
      return;
    }
    void runStartSidecar(backend, port, false);
  };

  const handleInstallRuntime = async (pkg: 'kokoro' | 'piper' | 'whisper') => {
    setBusyAction(`install-${pkg}`);
    setActionNotice(null);
    try {
      const res =
        pkg === 'piper'
          ? await api.installNativeRuntime('piper')
          : await api.installRuntimePackage(pkg);
      setActionNotice({ text: res.message });
      await refreshRuntimes();
    } catch (err: any) {
      setActionNotice({ text: err?.message || `Failed installing ${pkg}`, isError: true });
    } finally {
      setBusyAction(null);
    }
  };

  const registeredEngines = hardware?.registered_engines ?? [];

  const hasAnyPiperWeights = Boolean(
    runtimes?.installed_model_files.some((f) => f.endsWith('.onnx') && !f.includes('whisper') && !f.includes('silero'))
  );

  const getEngineReadiness = (
    engineId: string
  ): { isReady: boolean; badge: { label: string; dot: string } } | null => {
    if (!runtimes) return null;
    if (engineId === 'kokoro') {
      const isReady = runtimes.kokoro_sidecar.running;
      const portSuffix = sidecarPortSuffix(runtimes.kokoro_sidecar.url, 8880);
      return {
        isReady,
        badge: isReady
          ? { label: `Sidecar live (${portSuffix})`, dot: 'bg-success' }
          : runtimes.python_packages.kokoro
          ? { label: 'Installed (stopped)', dot: 'bg-caution' }
          : { label: 'Not installed', dot: 'bg-danger' },
      };
    }
    if (engineId === 'piper-tts') {
      const isReady = runtimes.piper_cli_available && hasAnyPiperWeights;
      return {
        isReady,
        badge: isReady
          ? { label: 'Runtime & model ready', dot: 'bg-success' }
          : !runtimes.piper_cli_available
          ? { label: 'Piper CLI missing', dot: 'bg-danger' }
          : { label: 'Weights missing', dot: 'bg-caution' },
      };
    }
    if (engineId === 'qwen3-tts') {
      const running = Boolean(runtimes.neural_sidecar.running);
      const ready = Boolean(runtimes.neural_sidecar.ready);
      const err = runtimes.neural_sidecar.error;
      const portSuffix = sidecarPortSuffix(runtimes.neural_sidecar.url, 9000);
      if (running && ready) {
        return { isReady: true, badge: { label: `Sidecar live (${portSuffix})`, dot: 'bg-success' } };
      }
      if (running && err) {
        return { isReady: false, badge: { label: `Sidecar error (${portSuffix})`, dot: 'bg-danger' } };
      }
      if (running) {
        return { isReady: false, badge: { label: `Loading weights (${portSuffix})`, dot: 'bg-caution' } };
      }
      if (runtimes.neural_sidecar.starting) {
        return { isReady: false, badge: { label: `Loading weights (${portSuffix})`, dot: 'bg-caution' } };
      }
      return {
        isReady: false,
        badge: runtimes.python_packages.omnivoice
          ? { label: 'OmniVoice ready (stopped)', dot: 'bg-caution' }
          : { label: 'Sidecar offline · fail-closed', dot: 'bg-caution' },
      };
    }
    return null;
  };

  const readyEngineCount = registeredEngines.filter((engineId) => {
    const state = getEngineReadiness(engineId);
    return state ? state.isReady : true;
  }).length;
  const setupNeededCount = Math.max(0, registeredEngines.length - readyEngineCount);

  return (
    <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
      <ScreenHeader
        title="Hardware capability profile"
        description="Host capabilities, accelerators, and registered speech engines."
        actions={
          onOpenRuntimeSetup ? (
            <button type="button" onClick={onOpenRuntimeSetup} className="vf-btn">
              Runtime setup
            </button>
          ) : undefined
        }
      />

      <div className="max-w-[1200px] mx-auto w-full px-4 sm:px-6 lg:px-8 py-5 pb-32 space-y-4">
        {(!hardware || runtimesError) && (
          <div role="status" className="px-3.5 py-2.5 rounded-md bg-elevated border border-line flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 text-content-secondary">
              <AlertTriangle className="w-3.5 h-3.5 text-brand shrink-0" />
              <span>{runtimesError || 'Backend host telemetry offline — start VoxForge server and retry.'}</span>
            </div>
            <button type="button" onClick={() => void refreshRuntimes()} className="vf-btn h-7 text-2xs">
              Retry probe
            </button>
          </div>
        )}

        {/* Host summary strip */}
        <section className="vf-panel overflow-hidden grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-line">
          <div className="p-3.5 min-w-0">
            <div className="vf-label flex items-center gap-1.5">
              <Server className="w-3.5 h-3.5" />
              <span>Assigned tier &amp; RAM</span>
            </div>
            <p className="text-base font-semibold font-mono vf-tnum text-content mt-1.5 truncate">
              {hardware ? hardware.hardware_tier.replace(/_/g, ' ') : 'Unknown'}
            </p>
            <p className="text-2xs text-content-muted font-mono vf-tnum mt-0.5 truncate">
              {hardware?.hardware_profile
                ? `${(hardware.hardware_profile.total_memory_mb / 1024).toFixed(1)} GB RAM · ${(hardware.hardware_profile.available_memory_mb / 1024).toFixed(1)} GB free`
                : hardware
                ? 'Memory profile unavailable'
                : 'Backend offline — capability unknown'}
            </p>
          </div>

          <div className="p-3.5 min-w-0">
            <div className="vf-label flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5" />
              <span>Platform, CPU &amp; GPU</span>
            </div>
            <p className="text-base font-semibold font-mono text-content mt-1.5 truncate">
              {hardware ? `${hardware.os} (${hardware.arch})` : 'Unknown'}
            </p>
            <p className="text-2xs text-content-muted truncate mt-0.5">
              {hardware?.hardware_profile
                ? `${hardware.hardware_profile.cpu_logical_threads} threads · ${
                    hardware.hardware_profile.gpus?.[0]
                      ? `${hardware.hardware_profile.gpus[0].name} (${(hardware.hardware_profile.gpus[0].vram_mb / 1024).toFixed(1)} GB)`
                      : 'No GPU detected · CPU mode'
                  }`
                : hardware
                ? 'CPU profile unavailable'
                : 'Backend offline — capability unknown'}
            </p>
          </div>

          <div className="p-3.5 min-w-0">
            <div className="vf-label flex items-center gap-1.5">
              <Zap className="w-3.5 h-3.5" />
              <span>Registered engines</span>
            </div>
            <p className="text-base font-semibold font-mono vf-tnum text-content mt-1.5">
              {!hardware
                ? '0 ready'
                : !runtimes
                ? `${registeredEngines.length} registered`
                : `${readyEngineCount} ready`}
            </p>
            <p className="text-2xs text-content-muted mt-0.5">
              {!hardware
                ? 'Backend offline — engine list unavailable'
                : !runtimes
                ? 'Probing live engine readiness'
                : setupNeededCount > 0
                ? `${setupNeededCount} need setup · ${registeredEngines.length} registered`
                : `All ${registeredEngines.length} engines ready`}
            </p>
          </div>
        </section>

        {(() => {
          const cudaGpu = hardware?.hardware_profile?.gpus?.find((g) => g.has_cuda);
          const sidecar = runtimes?.neural_sidecar;
          // Trust the live sidecar's reported device: a sidecar already running on a
          // GPU is proof that CUDA-enabled PyTorch is available, even if the runtime
          // probe selected a different Python interpreter.
          const sidecarReady = Boolean(
            sidecar?.running && (sidecar?.ready ?? Boolean(sidecar?.backend))
          );
          const sidecarOnGpu = Boolean(
            sidecarReady &&
              sidecar?.device &&
              !['cpu', 'unknown'].includes(String(sidecar.device).toLowerCase())
          );
          const sidecarOnCpu = Boolean(
            sidecarReady && String(sidecar?.device || '').toLowerCase() === 'cpu'
          );
          const sidecarCpuFallback = Boolean(cudaGpu && sidecarOnCpu && sidecar?.device_fallback);
          const sidecarCpuWithCuda = Boolean(
            cudaGpu &&
              sidecarOnCpu &&
              !sidecarCpuFallback &&
              (runtimes?.python_packages?.cuda_torch ||
                sidecar?.cuda_available === true ||
                (sidecar?.torch_version && !/\+cpu\b/i.test(sidecar.torch_version)))
          );
          const cpuOnlyTorch = Boolean(
            cudaGpu &&
              runtimes?.python_packages?.torch &&
              !runtimes?.python_packages?.cuda_torch &&
              !sidecarOnGpu &&
              !sidecarCpuFallback &&
              !sidecarCpuWithCuda
          );
          if (!cpuOnlyTorch && !sidecarCpuFallback && !sidecarCpuWithCuda) return null;
          const title = sidecarCpuFallback
            ? `GPU load failed (${cudaGpu?.name}), neural sidecar fell back to CPU`
            : sidecarCpuWithCuda
            ? `Neural sidecar is running on CPU despite ${cudaGpu?.name}`
            : `CUDA GPU available (${cudaGpu?.name}), but Python PyTorch is CPU-only`;
          const detail = sidecarCpuFallback
            ? `${String(sidecar?.device_fallback_reason || 'The GPU backend could not load.').trim()} OmniVoice still works on CPU (~10× slower); restart the engine or re-run Runtime Setup to retry the GPU.`
            : sidecarCpuWithCuda
            ? `CUDA PyTorch is installed${sidecar?.torch_version ? ` (PyTorch ${sidecar.torch_version})` : ''}, but the active sidecar process is running on CPU. Restart the engine to retry GPU acceleration.`
            : 'Neural cloning sidecars run on CPU (~10× slower) until CUDA PyTorch wheels are installed via Runtime Setup.';
          return (
            <div className="px-3.5 py-3 rounded-md bg-elevated border border-line flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-start gap-2.5 min-w-0">
                <AlertTriangle className="w-3.5 h-3.5 text-caution shrink-0 mt-0.5" />
                <div>
                  <div className="font-medium text-content">{title}</div>
                  <p className="text-2xs text-content-secondary mt-0.5">{detail}</p>
                </div>
              </div>
              {onOpenRuntimeSetup && (
                <button
                  type="button"
                  onClick={onOpenRuntimeSetup}
                  className="vf-btn h-7 text-2xs shrink-0"
                >
                  Open runtime setup
                </button>
              )}
            </div>
          );
        })()}

        {/* Engine registry */}
        <section className="vf-panel overflow-hidden">
          <div className="vf-panel-header">
            <div className="flex items-center gap-2">
              <Activity className="w-3.5 h-3.5 text-content-muted" />
              <span>Speech synthesis engines</span>
            </div>
            <span className="text-2xs font-normal font-mono text-content-muted hidden sm:inline">
              Live host &amp; sidecar telemetry
            </span>
          </div>

          <div className="divide-y divide-line">
            {registeredEngines.map((engineId) => {
              const baseDesc = ENGINE_DESCRIPTORS[engineId] || {
                name: getEngineDisplayName(engineId),
                category: 'Synthesis Engine',
                description: 'Speech generation engine registered in kernel.',
                statusBadge: {
                  label: 'Online',
                  dot: 'bg-success',
                },
              };

              const liveState = getEngineReadiness(engineId);
              const statusBadge = liveState?.badge ?? baseDesc.statusBadge;
              const isReady = liveState?.isReady ?? engineId !== 'openai-router';

              const ref = ENGINE_REFERENCE_MAP[engineId];
              const fit = assessEngineSystemFit(engineId, hardware, runtimes);
              const isPrimaryFlagship = engineId === 'qwen3-tts' && fit.score >= 82;
              const isExpanded = expandedEngines.has(engineId);

              return (
                <div key={engineId}>
                  <div className="px-4 py-3 hover:bg-elevated/40 transition-colors">
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
                      <div className="flex items-start gap-2.5 min-w-0 flex-1">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                            <span className="text-xs font-medium text-content truncate">{ref?.name || baseDesc.name}</span>
                            {isPrimaryFlagship && (
                              <span className="vf-chip vf-chip-amber shrink-0">Recommended</span>
                            )}
                            <span className="vf-status shrink-0">
                              <span className={`vf-status-dot ${isReady ? 'bg-success' : statusBadge.dot}`} />
                              <span className="font-mono">{statusBadge.label}</span>
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-content-muted mt-0.5">
                            <span>{ref?.category || baseDesc.category}</span>
                            {ref && <><span>·</span><span className="font-mono">{ref.footprint}</span></>}
                            <span className="inline-flex items-center gap-1 ml-0.5">
                              <span className={`w-1.5 h-1.5 rounded-full ${fitDotColorLocal(fit.tier)}`} />
                              {fit.label}
                            </span>
                          </div>
                          <p className="text-2xs text-content-secondary line-clamp-1 mt-1">
                            {ref?.description || baseDesc.description}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center flex-wrap gap-1.5 flex-shrink-0 pl-4 lg:pl-0">
                        {engineId === 'kokoro' && runtimes && !runtimes.kokoro_sidecar.running && (
                          runtimes.python_packages.kokoro ? (
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() => handleStartSidecar('kokoro', 8880)}
                              className="vf-btn h-7 text-2xs"
                            >
                              {busyAction === 'start-kokoro' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                              <span>Start Kokoro</span>
                            </button>
                          ) : runtimes.python_available && (
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() => handleInstallRuntime('kokoro')}
                              className="vf-btn h-7 text-2xs"
                            >
                              {busyAction === 'install-kokoro' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                              <span>Install Kokoro</span>
                            </button>
                          )
                        )}
                        {engineId === 'piper-tts' && runtimes && !runtimes.piper_cli_available && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => handleInstallRuntime('piper')}
                            className="vf-btn h-7 text-2xs"
                          >
                            {busyAction === 'install-piper' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                            <span>Install native Piper</span>
                          </button>
                        )}
                        {engineId === 'qwen3-tts' && runtimes && !runtimes.neural_sidecar.running && !runtimes.neural_sidecar.starting && runtimes.python_packages.omnivoice && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => handleStartSidecar('omnivoice', 9000)}
                            className="vf-btn h-7 text-2xs"
                          >
                            {busyAction === 'start-omnivoice' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                            <span>Start OmniVoice</span>
                          </button>
                        )}
                        {baseDesc.action && onNavigateTab && (
                          <button
                            onClick={() => onNavigateTab(baseDesc.action!.tab)}
                            className="vf-btn-quiet h-7 px-2 rounded text-2xs font-medium"
                          >
                            {baseDesc.action.label}
                          </button>
                        )}
                        {ref && (
                          <button
                            type="button"
                            onClick={() => toggleEngineDetails(engineId)}
                            aria-expanded={isExpanded}
                            className="vf-btn-quiet inline-flex items-center gap-1 h-7 px-2 rounded text-2xs"
                          >
                            <span>{isExpanded ? 'Less' : 'Details'}</span>
                            {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                          </button>
                        )}
                      </div>
                    </div>

                    {ref && isExpanded && (
                      <div className="mt-2.5 ml-4 rounded-md bg-well border border-line p-3 text-2xs space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-content-secondary">
                          <span>System check: <span className="text-content">{fit.reason}</span></span>
                          {engineId === 'qwen3-tts' && (
                            <span className="text-content-muted">512-D acoustic features</span>
                          )}
                          {ref.docsUrl && (
                            <a
                              href={ref.docsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => {
                                if (isTauriRuntime()) {
                                  e.preventDefault();
                                  void openExternalUrl(ref.docsUrl);
                                }
                              }}
                              className="inline-flex items-center gap-1 text-content-secondary hover:text-content"
                            >
                              <ExternalLink className="w-3 h-3" />
                              <span>Official docs</span>
                            </a>
                          )}
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                          <div className="space-y-1">
                            <div className="vf-label">Pros</div>
                            {ref.pros.map((p) => (
                              <div key={p} className="flex items-start gap-1.5 text-content-secondary">
                                <Check className="w-3 h-3 text-success mt-0.5 shrink-0" />
                                <span>{p}</span>
                              </div>
                            ))}
                          </div>
                          <div className="space-y-1">
                            <div className="vf-label">Cons</div>
                            {ref.cons.map((c) => (
                              <div key={c} className="flex items-start gap-1.5 text-content-secondary">
                                <span className="font-mono shrink-0">−</span>
                                <span>{c}</span>
                              </div>
                            ))}
                          </div>
                          <div className="space-y-1">
                            <div className="vf-label">Best for</div>
                            {ref.bestFor.map((b) => (
                              <div key={b} className="text-content-secondary">{b}</div>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {actionNotice && (
            <div className={`px-4 py-2.5 border-t border-line text-xs flex flex-wrap items-center justify-between gap-2 ${actionNotice.isError ? 'text-danger' : 'text-content-secondary'}`}>
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 mt-1.5 ${actionNotice.isError ? 'bg-danger' : 'bg-success'}`} />
                <span className={actionNotice.isError ? 'leading-relaxed' : 'font-mono'}>{actionNotice.text}</span>
              </div>
              {actionNotice.isError && onOpenRuntimeSetup && (
                <button
                  type="button"
                  onClick={onOpenRuntimeSetup}
                  className="vf-btn h-7 px-2.5 text-2xs shrink-0"
                >
                  Open Runtime Setup
                </button>
              )}
            </div>
          )}
        </section>

        {/* Software updates */}
        <section className="vf-panel px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <ShieldCheck className="w-4 h-4 text-content-muted shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-content">Software updates &amp; integrity</span>
                <span className="text-2xs font-mono vf-tnum text-content-muted">
                  v{updateInfo?.current_version || __APP_VERSION__}
                </span>
                {updateInfo?.update_available && updateInfo.latest_version && (
                  <span className="text-2xs font-medium text-content">
                    v{updateInfo.latest_version} available
                  </span>
                )}
              </div>
              <p className="text-2xs text-content-secondary mt-0.5">
                {updateInfo?.update_hint ||
                  'SHA-256 verified updates with atomic executable swap (unsigned unless a signing cert is configured).'}
              </p>
            </div>
          </div>

          {onOpenUpdates && (
            <button
              type="button"
              onClick={onOpenUpdates}
              className="vf-btn shrink-0 self-start sm:self-auto"
            >
              <ArrowUpCircle className="w-3.5 h-3.5" />
              <span>{updateInfo?.update_available ? `Update to v${updateInfo.latest_version}` : 'Check updates'}</span>
            </button>
          )}
        </section>
      </div>

      <ConsentModal
        open={sidecarLicensePrompt !== null}
        eyebrow="License acknowledgment required"
        title="Start OmniVoice sidecar?"
        icon={<AlertTriangle className="w-4 h-4" />}
        confirmLabel="Acknowledge & start sidecar"
        checkboxLabel="I have reviewed OmniVoice's CC-BY-NC weight license and understand the weights are non-commercial."
        onClose={() => setSidecarLicensePrompt(null)}
        onConfirm={() => {
          const prompt = sidecarLicensePrompt;
          setSidecarLicensePrompt(null);
          if (prompt) void runStartSidecar(prompt.backend, prompt.port, true);
        }}
        testId="sidecar-license-modal"
      >
        <div className="space-y-2.5">
          <p>
            <span className="font-semibold text-content">OmniVoice (k2-fsa/OmniVoice)</span> code
            is Apache-2.0, but its model weights are CC-BY-NC (non-commercial). VoxForge does not
            bundle these weights; starting the sidecar may download them under upstream terms.
          </p>
          <a
            href="https://huggingface.co/k2-fsa/OmniVoice"
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              if (isTauriRuntime()) {
                event.preventDefault();
                void openExternalUrl('https://huggingface.co/k2-fsa/OmniVoice');
              }
            }}
            className="inline-flex items-center gap-1.5 text-content underline underline-offset-2 hover:text-caution"
          >
            <ExternalLink className="w-3 h-3" />
            <span>Read upstream license terms</span>
          </a>
        </div>
      </ConsentModal>
    </div>
  );
};
