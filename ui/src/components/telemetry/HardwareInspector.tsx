import React, { useEffect, useState } from 'react';
import {
  Cpu,
  Server,
  Zap,
  CheckCircle2,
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
import { isTauriRuntime, openExternalUrl } from '../../services/desktopBridge';
import { api } from '../../services/api';
import {
  assessEngineSystemFit,
  ENGINE_REFERENCE_MAP,
  getFitBadgeClasses,
} from '../../services/engineMetadata';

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
    bg: string;
    text: string;
    border: string;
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
      bg: 'bg-success/10',
      text: 'text-success',
      border: 'border-success/30',
    },
  },
  'piper-tts': {
    name: 'Piper Local Neural ONNX Engine',
    category: 'Offline On-Device Neural',
    description: 'Ultra-fast native ONNX runtime running locally without cloud dependency. Requires model weights.',
    statusBadge: {
      label: 'Weights configured',
      bg: 'bg-brand/10',
      text: 'text-brand',
      border: 'border-brand/30',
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
      bg: 'bg-brand/10',
      text: 'text-brand',
      border: 'border-brand/30',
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
      label: 'Router ready',
      bg: 'bg-info/10',
      text: 'text-info',
      border: 'border-info/30',
    },
    action: {
      label: 'Configure Key',
      tab: 'voices',
    },
  },
  'qwen3-tts': {
    name: 'Qwen3 Zero-Shot Voice Cloner',
    category: 'Acoustic Conditioning Transformer',
    description: 'Speaker embedding extraction and zero-shot voice cloning transformer pipeline.',
    statusBadge: {
      label: 'Cloning ready',
      bg: 'bg-brand/10',
      text: 'text-brand',
      border: 'border-brand/30',
    },
  },
  'mock-tts': {
    name: 'In-Memory Synthesis Benchmark Harness',
    category: 'Mathematical Test Harness',
    description: 'Deterministic sine wave harmonic generator for unit testing, buffer verification, and latency benchmarks.',
    statusBadge: {
      label: 'Benchmark harness',
      bg: 'bg-slate-500/10',
      text: 'text-slate-400',
      border: 'border-slate-500/30',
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
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [expandedEngines, setExpandedEngines] = useState<Set<string>>(new Set());
  const [actionNotice, setActionNotice] = useState<{ text: string; isError?: boolean } | null>(null);

  const toggleEngineDetails = (engineId: string) => {
    setExpandedEngines((prev) => {
      const next = new Set(prev);
      if (next.has(engineId)) next.delete(engineId);
      else next.add(engineId);
      return next;
    });
  };

  const refreshRuntimes = async () => {
    try {
      const data = await api.getRuntimeStatus();
      setRuntimes(data);
    } catch {
      // Non-fatal in offline dev
    }
  };

  useEffect(() => {
    refreshRuntimes();
  }, []);

  const handleStartSidecar = async (backend: 'auto' | 'omnivoice' | 'kokoro', port: number) => {
    setBusyAction(`start-${backend}`);
    setActionNotice(null);
    try {
      const res = await api.startSidecar(backend, port);
      setActionNotice({ text: res.message });
      setTimeout(refreshRuntimes, 1200);
    } catch (err: any) {
      setActionNotice({ text: err?.message || 'Failed starting sidecar', isError: true });
    } finally {
      setBusyAction(null);
    }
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

  return (
    <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
      <ScreenHeader
      overline="System telemetry"
      title="Hardware Capability Profile"
      description="Automated host probe for SIMD vector extensions, accelerators, and active synthesis engines."
      icon={<Cpu className="w-5 h-5 text-brand" />}
      actions={
        onOpenRuntimeSetup ? (
          <button type="button" onClick={onOpenRuntimeSetup} className="vf-btn">
            Runtime setup
            </button>
            ) : null
          }
          />

          <div className="max-w-[1200px] mx-auto w-full px-4 sm:px-6 lg:px-8 py-6 pb-36 space-y-6">

        <div className="vf-panel-flat grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-line overflow-hidden">
          <div className="p-4 space-y-1.5">
            <div className="flex items-center gap-2 text-content-muted">
              <Server className="w-4 h-4 text-info" />
              <span className="text-xs font-medium">Assigned Tier &amp; RAM</span>
            </div>
            <p className="text-lg font-semibold font-mono vf-tnum text-content">
              {hardware ? hardware.hardware_tier.replace(/_/g, ' ') : 'Unknown'}
            </p>
            <p className="text-2xs text-content-muted font-mono vf-tnum">
              {hardware?.hardware_profile
                ? `${(hardware.hardware_profile.total_memory_mb / 1024).toFixed(1)} GB RAM · ${(hardware.hardware_profile.available_memory_mb / 1024).toFixed(1)} GB free`
                : hardware
                ? 'Memory profile unavailable'
                : 'Backend offline — capability unknown'}
            </p>
          </div>

          <div className="p-4 space-y-1.5">
            <div className="flex items-center gap-2 text-content-muted">
              <Cpu className="w-4 h-4 text-success" />
              <span className="text-xs font-medium">Platform, CPU &amp; GPU</span>
            </div>
            <p className="text-lg font-semibold font-mono text-content">
              {hardware ? `${hardware.os} (${hardware.arch})` : 'Unknown'}
            </p>
            <p className="text-2xs text-content-muted truncate">
              {hardware?.hardware_profile
                ? `${hardware.hardware_profile.cpu_logical_threads} threads · ${
                    hardware.hardware_profile.gpus?.[0]
                      ? `${hardware.hardware_profile.gpus[0].name} (${(hardware.hardware_profile.gpus[0].vram_mb / 1024).toFixed(1)} GB)`
                      : 'CPU SIMD Mode'
                  }`
                : hardware
                ? 'CPU profile unavailable'
                : 'Backend offline — capability unknown'}
            </p>
          </div>

          <div className="p-4 space-y-1.5">
            <div className="flex items-center gap-2 text-content-muted">
              <Zap className="w-4 h-4 text-brand" />
              <span className="text-xs font-medium">Registered Engines</span>
            </div>
            <p className="text-lg font-semibold font-mono vf-tnum text-content">
              {registeredEngines.length} Online
            </p>
            <p className="text-2xs text-content-muted">
              {hardware ? 'Multi-engine dispatch active' : 'Backend offline — engine list unavailable'}
            </p>
          </div>
        </div>

        {(() => {
          const cudaGpu = hardware?.hardware_profile?.gpus?.find((g) => g.has_cuda);
          const cpuOnlyTorch = Boolean(
            cudaGpu && runtimes?.python_packages?.torch && !runtimes?.python_packages?.cuda_torch
          );
          if (!cpuOnlyTorch) return null;
          return (
            <div className="p-4 rounded-xl bg-brand/10 border border-brand/30 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-start gap-2.5 min-w-0">
                <AlertTriangle className="w-4 h-4 text-brand shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-content">
                    CUDA GPU available ({cudaGpu?.name}), but Python PyTorch is CPU-only
                  </div>
                  <p className="text-2xs text-content-secondary mt-0.5">
                    Neural cloning sidecars will run on CPU (~10× slower) until CUDA PyTorch wheels are installed via Runtime Setup.
                  </p>
                </div>
              </div>
              {onOpenRuntimeSetup && (
                <button
                  type="button"
                  onClick={onOpenRuntimeSetup}
                  className="vf-btn vf-btn-primary h-8 text-2xs shrink-0"
                >
                  Open Runtime Setup
                </button>
              )}
            </div>
          );
        })()}

          <div className="bg-surface border border-line rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-line bg-app flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-content tracking-wider flex items-center space-x-2">
              <Activity className="w-4 h-4 text-brand" />
              <span>Registered Speech Synthesis Engines</span>
            </h2>
              <span className="text-2xs font-mono text-content-muted hidden sm:inline">
              Live host &amp; sidecar telemetry
            </span>
          </div>

            <div className="divide-y divide-line">
            {registeredEngines.map((engineId) => {
              const baseDesc = ENGINE_DESCRIPTORS[engineId] || {
                name: engineId,
                category: 'Synthesis Engine',
                description: 'Speech generation engine registered in kernel.',
                statusBadge: {
                  label: 'Online',
                  bg: 'bg-success/10',
                  text: 'text-success',
                  border: 'border-success/30',
                },
              };

              let statusBadge = baseDesc.statusBadge;
              let isReady = true;
              if (engineId === 'kokoro' && runtimes) {
                isReady = runtimes.kokoro_sidecar.running;
                statusBadge = isReady
                ? { label: 'Sidecar live (:8880)', bg: 'bg-success/10', text: 'text-success', border: 'border-success/30' }
                  : runtimes.python_packages.kokoro
                  ? { label: 'Installed (stopped)', bg: 'bg-brand/10', text: 'text-brand', border: 'border-brand/30' }
                  : { label: 'Not installed', bg: 'bg-danger/10', text: 'text-danger', border: 'border-danger/30' };
              } else if (engineId === 'piper-tts' && runtimes) {
                isReady = runtimes.piper_cli_available && hasAnyPiperWeights;
                statusBadge = isReady
                ? { label: 'Runtime & model ready', bg: 'bg-success/10', text: 'text-success', border: 'border-success/30' }
                  : !runtimes.piper_cli_available
                  ? { label: 'Piper CLI missing', bg: 'bg-danger/10', text: 'text-danger', border: 'border-danger/30' }
                  : { label: 'Weights missing', bg: 'bg-brand/10', text: 'text-brand', border: 'border-brand/30' };
              } else if (engineId === 'qwen3-tts' && runtimes) {
                isReady = true;
                statusBadge = runtimes.neural_sidecar.running
                ? { label: 'Sidecar live (:9000)', bg: 'bg-success/10', text: 'text-success', border: 'border-success/30' }
                  : runtimes.python_packages.omnivoice
                  ? { label: 'OmniVoice ready (stopped)', bg: 'bg-brand/10', text: 'text-brand', border: 'border-brand/30' }
                  : { label: 'Rust native mode', bg: 'bg-info/10', text: 'text-info', border: 'border-info/30' };
              }

              const ref = ENGINE_REFERENCE_MAP[engineId];
              const fit = assessEngineSystemFit(engineId, hardware);
              const isPrimaryFlagship = engineId === 'qwen3-tts' && fit.score >= 82;
              const isExpanded = expandedEngines.has(engineId);

              return (
                <div key={engineId} className="px-4 py-3.5 space-y-2.5 hover:bg-elevated transition-colors">
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div className="flex items-start space-x-3 min-w-0 flex-1">
                      {isReady ? (
                        <CheckCircle2 className="w-4 h-4 text-success flex-shrink-0 mt-0.5" />
                      ) : (
                        <AlertTriangle className="w-4 h-4 text-brand flex-shrink-0 mt-0.5" />
                      )}
                      <div className="space-y-1 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="text-xs font-mono font-bold text-content truncate">{ref?.name || baseDesc.name}</span>
                          {isPrimaryFlagship && (
                            <span className="text-2xs font-mono font-semibold px-1.5 py-0.5 rounded bg-brand/15 text-brand border border-brand/30 whitespace-nowrap shrink-0">
                              Recommended
                            </span>
                          )}
                          <span className={`text-2xs font-mono font-medium px-1.5 py-0.5 rounded border whitespace-nowrap shrink-0 ${getFitBadgeClasses(fit.tier)}`}>
                            {fit.label}
                          </span>
                          {ref && (
                            <span className="text-2xs font-mono text-content-muted whitespace-nowrap">
                              {ref.footprint}
                            </span>
                          )}
                        </div>
                          <p className="text-2xs text-content-secondary line-clamp-1">
                          {ref?.description || baseDesc.description}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center flex-wrap gap-2 flex-shrink-0">
                    {engineId === 'kokoro' && runtimes && !runtimes.kokoro_sidecar.running && (
                      runtimes.python_packages.kokoro ? (
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => handleStartSidecar('kokoro', 8880)}
                          className="inline-flex items-center space-x-1 text-2xs font-mono px-2 py-1 rounded bg-success/15 hover:bg-success/25 text-success border border-success/40"
                        >
                          {busyAction === 'start-kokoro' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                          <span>Start Kokoro</span>
                        </button>
                      ) : runtimes.python_available && (
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => handleInstallRuntime('kokoro')}
                          className="inline-flex items-center space-x-1 text-2xs font-mono px-2 py-1 rounded bg-brand/15 hover:bg-brand/25 text-brand border border-brand/40"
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
                        className="inline-flex items-center space-x-1 text-2xs font-mono px-2 py-1 rounded bg-success/15 hover:bg-success/25 text-success border border-success/40"
                      >
                        {busyAction === 'install-piper' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                        <span>Install Native Piper</span>
                      </button>
                    )}
                    {engineId === 'qwen3-tts' && runtimes && !runtimes.neural_sidecar.running && runtimes.python_packages.omnivoice && (
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => handleStartSidecar('omnivoice', 9000)}
                        className="inline-flex items-center space-x-1 text-2xs font-mono px-2 py-1 rounded bg-brand/15 hover:bg-brand/25 text-brand border border-brand/40"
                      >
                        {busyAction === 'start-omnivoice' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                        <span>Start OmniVoice</span>
                      </button>
                    )}
                    {baseDesc.action && onNavigateTab && (
                      <button
                        onClick={() => onNavigateTab(baseDesc.action!.tab)}
                        className="text-2xs font-mono px-2 py-1 rounded bg-elevated hover:bg-line text-brand border border-brand/30 hover:border-brand transition-colors"
                      >
                        {baseDesc.action.label}
                      </button>
                    )}
                    <span
                    className={`text-2xs font-mono font-bold px-2 py-0.5 rounded border ${statusBadge.bg} ${statusBadge.text} ${statusBadge.border}`}
                    >
                      {statusBadge.label}
                    </span>
                    {ref && (
                      <button
                        type="button"
                        onClick={() => toggleEngineDetails(engineId)}
                        className="inline-flex items-center space-x-1 text-2xs font-mono px-2 py-1 rounded bg-app hover:bg-elevated text-content-secondary hover:text-content border border-line"
                      >
                        <span>{isExpanded ? 'Less' : 'More'}</span>
                        {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                      </button>
                    )}
                    </div>
                  </div>

                  {ref && isExpanded && (
                    <div className="ml-7 space-y-2.5 bg-app border border-raised rounded-lg p-3 text-2xs">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs font-mono text-content-secondary">
                        <span>System Check: <span className="text-content">{fit.reason}</span></span>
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
                            className="inline-flex items-center space-x-1 text-info hover:text-info"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>Official Docs</span>
                          </a>
                        )}
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                        <div className="space-y-1">
                          <div className="text-2xs font-mono text-success">Pros</div>
                          {ref.pros.map((p) => (
                            <div key={p} className="flex items-start space-x-1 text-content-secondary">
                              <Check className="w-3 h-3 text-success mt-0.5 shrink-0" />
                              <span>{p}</span>
                            </div>
                          ))}
                        </div>
                        <div className="space-y-1">
                          <div className="text-2xs font-mono text-brand">Cons</div>
                          {ref.cons.map((c) => (
                            <div key={c} className="flex items-start space-x-1 text-content-secondary">
                              <span className="font-mono font-bold text-brand shrink-0">−</span>
                              <span>{c}</span>
                            </div>
                          ))}
                        </div>
                        <div className="space-y-1">
                          <div className="text-2xs font-mono text-info">Best For</div>
                          {ref.bestFor.map((b) => (
                            <div key={b} className="text-content-secondary">• {b}</div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {actionNotice && (
            <div className={`px-4 py-2.5 border-t border-line text-xs font-mono ${actionNotice.isError ? 'bg-danger/30 text-danger' : 'bg-success/30 text-success'}`}>
              {actionNotice.text}
            </div>
          )}
        </div>

        {/* Software Release & Enterprise Self-Update Card */}
        <div className="vf-panel-flat p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start space-x-3">
            <div className="p-2 rounded-lg bg-brand/10 border border-brand/30 text-brand shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-content">
                  Software Updates &amp; Integrity
                </span>
                <span className="text-2xs font-mono vf-tnum px-1.5 py-0.5 rounded bg-app text-content-secondary border border-line">
                  v{updateInfo?.current_version || __APP_VERSION__}
                </span>
                {updateInfo?.update_available && updateInfo.latest_version && (
                  <span className="text-2xs font-medium px-2 py-0.5 rounded bg-brand/15 text-brand border border-brand/35">
                    v{updateInfo.latest_version} available
                  </span>
                )}
              </div>
              <p className="text-2xs text-content-secondary mt-1">
                {updateInfo?.update_hint ||
                  'Automatic signed updates with SHA-256 verification and atomic executable swap.'}
              </p>
            </div>
          </div>

          {onOpenUpdates && (
            <button
              type="button"
              onClick={onOpenUpdates}
              className="vf-btn shrink-0 self-start sm:self-auto"
            >
              <ArrowUpCircle className="w-4 h-4 text-brand" />
              <span>{updateInfo?.update_available ? `Update to v${updateInfo.latest_version}` : 'Check Updates'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
