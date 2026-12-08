import React, { useState, useEffect, useRef } from 'react';
import {
  Download,
  CheckCircle2,
  Cpu,
  HardDrive,
  Filter,
  AlertCircle,
  RefreshCw,
  Layers,
  Trash2,
  Play,
  Loader2,
  Terminal,
  ExternalLink,
  Sparkles,
  Check,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { CatalogItem, HardwareProfile, RuntimeStatusResponse } from '../../types';
import { ScreenHeader } from '../common/ScreenHeader';
import { getFitBadgeClasses } from '../../services/engineMetadata';
import { isTauriRuntime, openExternalUrl } from '../../services/desktopBridge';
import { api } from '../../services/api';
import { useAppDispatch } from '../../store';
import { setWizardOpen } from '../../store/setupSlice';

const RUNTIME_LABELS: Record<string, string> = {
  native_piper_cli: 'Zero-Python Native C++',
  python_kokoro: 'Optional Kokoro Sidecar',
  python_sidecar: 'Optional Python Sidecar',
  onnx_runtime: 'ONNX Weights',
};

export const ModelCatalog: React.FC = () => {
  const dispatch = useAppDispatch();
  const [models, setModels] = useState<CatalogItem[]>([]);
  const [hostHardware, setHostHardware] = useState<HardwareProfile | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeStatusResponse | null>(null);
  const [filterType, setFilterType] = useState<string>('all');
  const [installedOnly, setInstalledOnly] = useState<boolean>(false);
  const [bestFitOnly, setBestFitOnly] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'info' | 'error' } | null>(null);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const fetchRuntimes = async () => {
    try {
      const data = await api.getRuntimeStatus();
      setRuntimes(data);
    } catch {
      // Non-fatal in offline dev
    }
  };

  const fetchModels = async () => {
    setLoading(true);
    try {
      const type = filterType === 'all' ? undefined : filterType;
      const [payload] = await Promise.all([api.getCatalogDetails(type, installedOnly), fetchRuntimes()]);
      setModels(payload.models || []);
      if (payload.hardware) {
        setHostHardware(payload.hardware);
      }
    } catch {
      // Offline fallback curated catalog
      setModels([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchModels();
  }, [filterType, installedOnly]);

  const handleInstallRuntime = async (pkg: 'kokoro' | 'piper' | 'whisper' | 'chatterbox' | 'kitten' | 'canto') => {
    setRuntimeBusy(`install-${pkg}`);
    setMessage(null);
    try {
      const res =
        pkg === 'piper'
          ? await api.installNativeRuntime('piper')
          : await api.installRuntimePackage(pkg);
      setMessage({ text: res.message, type: 'success' });
      await fetchRuntimes();
    } catch (err: any) {
      setMessage({ text: err?.message || `Failed to install '${pkg}' runtime`, type: 'error' });
    } finally {
      setRuntimeBusy(null);
    }
  };

  const handleStartSidecar = async (backend: 'auto' | 'omnivoice' | 'kokoro', port: number) => {
    setRuntimeBusy(`start-${backend}`);
    setMessage({
      text: `Starting neural sidecar (${backend}) on :${port} — initializing runtime…`,
      type: 'info',
    });
    try {
      const res = await api.startSidecar(backend, port);
      await fetchRuntimes();
      if (unmountedRef.current) return;

      if (res.status === 'already_running') {
        setMessage({ text: `Neural sidecar (${backend}) is live on :${port}!`, type: 'success' });
        return;
      }

      setMessage({ text: res.message, type: 'info' });
      // Poll readiness every 2.5s up to ~60s (cold PyTorch/CUDA & first weight warm-up can exceed 25s)
      for (let attempt = 1; attempt <= 24; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        if (unmountedRef.current) return;
        try {
          const status = await api.getRuntimeStatus();
          if (unmountedRef.current) return;
          setRuntimes(status);
          const isReady = backend === 'kokoro'
            ? status.kokoro_sidecar.running
            : status.neural_sidecar.running;
          if (isReady) {
            setMessage({ text: `Neural sidecar (${backend}) is live on :${port}!`, type: 'success' });
            return;
          }
        } catch {
          // Ignore transient poll errors while loading
        }
      }
      if (!unmountedRef.current) {
        setMessage({
          text: `Sidecar (${backend}) is still warming up weights in the background — click Refresh in a moment or inspect neural_sidecar_${port}.log.`,
          type: 'info',
        });
      }
    } catch (err: any) {
      if (!unmountedRef.current) {
        setMessage({ text: err?.message || `Failed to start ${backend} sidecar`, type: 'error' });
      }
    } finally {
      if (!unmountedRef.current) {
        setRuntimeBusy(null);
      }
    }
  };

  const handleInstall = async (id: string) => {
    setInstallingId(id);
    setMessage(null);
    try {
      const res = await api.installModel(id);
      setModels((prev) =>
        prev.map((m) =>
          m.id === id
            ? {
                ...m,
                status: 'installed',
                local_path: res.local_path || `models/${id}.onnx`,
              }
            : m
        )
      );
      setMessage({ text: `Model '${id}' installed successfully and ready!`, type: 'success' });
      await fetchModels();
    } catch (err: any) {
      setMessage({ text: err.message || `Failed to install '${id}'`, type: 'error' });
    } finally {
      setInstallingId(null);
    }
  };

  const handleUninstall = async (id: string) => {
    if (confirmUninstallId !== id) {
      setConfirmUninstallId(id);
      setMessage({ text: `Click uninstall again on '${id}' to confirm deleting local weights.`, type: 'success' });
      return;
    }
    setConfirmUninstallId(null);
    try {
      await api.uninstallModel(id);
      setModels((prev) =>
        prev.map((m) => (m.id === id ? { ...m, status: 'available', local_path: undefined } : m))
      );
      setMessage({ text: `Model '${id}' uninstalled successfully.`, type: 'success' });
      await fetchModels();
    } catch (err: any) {
      setMessage({ text: err.message || `Failed to uninstall '${id}'`, type: 'error' });
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
      <ScreenHeader
      title="Model Catalog & Neural Weights"
      description="Browse open-weights neural speech engines, verify host requirements, and manage local models."
      icon={<Layers className="w-5 h-5 text-brand" />}
      actions={
        <button onClick={fetchModels} disabled={loading} className="vf-btn">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
            }
            />

            <div className="max-w-[1200px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 pb-36 space-y-6">

        {/* Status Message */}
        {message && (
          <div
            className={`p-3 rounded text-xs flex items-center space-x-2 ${
              message.type === 'success'
                ? 'bg-success/10 text-success border border-success/20'
                : message.type === 'info'
                ? 'bg-info/10 text-info border border-info/25'
                : 'bg-danger/10 text-danger border border-danger/20'
            }`}
          >
            {message.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            ) : message.type === 'info' ? (
              <Loader2 className={`w-4 h-4 flex-shrink-0 ${runtimeBusy ? 'animate-spin' : ''}`} />
            ) : (
              <AlertCircle className="w-4 h-4 flex-shrink-0" />
            )}
            <span>{message.text}</span>
          </div>
        )}

        {/* Host Runtimes & Inference Sidecars */}
        {runtimes && (() => {
          const cudaGpu = hostHardware?.gpus?.find((g) => g.has_cuda);
          const cpuOnlyTorch = Boolean(
            cudaGpu && runtimes.python_packages.torch && !runtimes.python_packages.cuda_torch
          );
          return (
          <div className="vf-panel-flat overflow-hidden">
            <div className="px-4 py-3 border-b border-line bg-ink-900 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-content">
                <Terminal className="w-4 h-4 text-brand" />
                <span>Local Neural Runtimes &amp; Sidecars</span>
                <span className="text-2xs font-mono font-normal text-content-muted">
                  ({runtimes.python_executable || 'Python not detected'})
                </span>
              </div>
              <span className="text-2xs font-mono vf-tnum text-content-muted">
                {runtimes.installed_model_files.length} local weight file(s)
              </span>
            </div>

            {cpuOnlyTorch && (
              <div className="px-4 py-2.5 bg-brand/10 border-b border-line flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 text-content-secondary min-w-0">
                  <AlertTriangle className="w-4 h-4 text-brand shrink-0" />
                  <span>
                    <strong className="text-content">CPU-only PyTorch detected</strong> while {cudaGpu?.name} is present — sidecar inference runs ~10× slower until CUDA wheels are installed.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => dispatch(setWizardOpen(true))}
                  className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                >
                  Enable GPU CUDA
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-line text-xs">
              <div className="p-4 flex flex-col justify-between space-y-3 min-w-0">
                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="font-semibold text-content truncate" title="OmniVoice + Whisper Sidecar">OmniVoice Sidecar</span>
                    <span className={`inline-flex items-center gap-1.5 text-2xs font-medium shrink-0 ${
                      runtimes.neural_sidecar.running
                        ? 'text-success'
                        : runtimes.python_packages.omnivoice
                        ? 'text-brand'
                        : 'text-content-muted'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${
                        runtimes.neural_sidecar.running
                          ? 'bg-success'
                          : runtimes.python_packages.omnivoice
                          ? 'bg-brand'
                          : 'bg-content-muted'
                      }`} />
                      <span className="font-mono vf-tnum">
                        {runtimes.neural_sidecar.running ? 'Running :9000' : runtimes.python_packages.omnivoice ? 'Stopped' : 'Not installed'}
                      </span>
                    </span>
                  </div>
                  <p className="text-2xs text-content-secondary mt-1.5 leading-relaxed">
                    646-language cloning, refinement presets, &amp; Whisper auto-transcribe.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {!runtimes.neural_sidecar.running && runtimes.python_packages.omnivoice && (
                    <button
                      type="button"
                      disabled={runtimeBusy !== null}
                      onClick={() => handleStartSidecar('omnivoice', 9000)}
                      className="vf-btn vf-btn-primary flex-1 justify-center h-8 text-2xs"
                    >
                      {runtimeBusy === 'start-omnivoice' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                      <span>Start Sidecar (:9000)</span>
                    </button>
                  )}
                  {!runtimes.python_packages.whisper && runtimes.python_available && (
                    <button
                      type="button"
                      disabled={runtimeBusy !== null}
                      onClick={() => handleInstallRuntime('whisper')}
                      className="vf-btn h-8 text-2xs"
                    >
                      {runtimeBusy === 'install-whisper' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                      <span>Install Whisper</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="p-4 flex flex-col justify-between space-y-3 min-w-0">
                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="font-semibold text-content truncate">Kokoro-82M Sidecar</span>
                    <span className={`inline-flex items-center gap-1.5 text-2xs font-medium shrink-0 ${
                      runtimes.kokoro_sidecar.running
                        ? 'text-success'
                        : runtimes.python_packages.kokoro
                        ? 'text-brand'
                        : 'text-content-muted'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${
                        runtimes.kokoro_sidecar.running
                          ? 'bg-success'
                          : runtimes.python_packages.kokoro
                          ? 'bg-brand'
                          : 'bg-content-muted'
                      }`} />
                      <span className="font-mono vf-tnum">
                        {runtimes.kokoro_sidecar.running ? 'Running :8880' : runtimes.python_packages.kokoro ? 'Stopped' : 'Not installed'}
                      </span>
                    </span>
                  </div>
                  <p className="text-2xs text-content-secondary mt-1.5 leading-relaxed">
                    Fast 82M English voices (Heart, Bella, Sarah, Adam).
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {!runtimes.kokoro_sidecar.running && (
                    runtimes.python_packages.kokoro ? (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleStartSidecar('kokoro', 8880)}
                        className="vf-btn flex-1 justify-center h-8 text-2xs text-success border-success/40"
                      >
                        {runtimeBusy === 'start-kokoro' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                        <span>Start Kokoro (:8880)</span>
                      </button>
                    ) : runtimes.python_available && (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleInstallRuntime('kokoro')}
                        className="vf-btn flex-1 justify-center h-8 text-2xs"
                      >
                        {runtimeBusy === 'install-kokoro' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                        <span>Install Kokoro</span>
                      </button>
                    )
                  )}
                </div>
              </div>

              <div className="p-4 flex flex-col justify-between space-y-3 min-w-0">
                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="font-semibold text-content truncate">Piper Local ONNX CLI</span>
                    <span className={`inline-flex items-center gap-1.5 text-2xs font-medium shrink-0 ${
                      runtimes.piper_cli_available ? 'text-success' : 'text-content-muted'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${runtimes.piper_cli_available ? 'bg-success' : 'bg-danger'}`} />
                      <span>{runtimes.piper_cli_available ? 'Ready' : 'CLI missing'}</span>
                    </span>
                  </div>
                  <p className="text-2xs text-content-secondary mt-1.5 leading-relaxed">
                    Zero-Python native ONNX runtime for local .onnx voices.
                  </p>
                </div>
                {!runtimes.piper_cli_available ? (
                  <button
                    type="button"
                    disabled={runtimeBusy !== null}
                    onClick={() => handleInstallRuntime('piper')}
                    className="vf-btn justify-center h-8 text-2xs"
                  >
                    {runtimeBusy === 'install-piper' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                    <span>Install Native Piper</span>
                  </button>
                ) : (
                  <div className="h-8 flex items-center text-2xs text-content-muted">
                    Zero-Python native binary active
                  </div>
                )}
              </div>
            </div>
          </div>
          );
        })()}

        {/* Host Hardware Fit Telemetry Banner */}
        {hostHardware && (
          <div className="bg-surface border border-line rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-content-secondary">
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5 text-brand" />
                <span>{hostHardware.cpu_brand} <span className="font-mono vf-tnum text-content-muted">({hostHardware.cpu_logical_threads}t)</span></span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <HardDrive className="w-3.5 h-3.5 text-success" />
                <span className="font-mono vf-tnum">{(hostHardware.total_memory_mb / 1024).toFixed(1)} GB RAM</span>
              </span>
              <span>
                GPU:{' '}
                <strong className="text-content font-medium">
                  {hostHardware.gpus.length > 0
                    ? `${hostHardware.gpus[0].name} (${(hostHardware.gpus[0].vram_mb / 1024).toFixed(1)} GB)`
                    : 'CPU-Only Host'}
                </strong>
              </span>
            </div>
            <span className="text-2xs font-mono text-content-muted vf-tnum">
              Sorted by fit · {hostHardware.assigned_tier.replace(/_/g, ' ')}
            </span>
          </div>
        )}

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4 bg-surface p-3 rounded-lg border border-line">
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <Filter className="w-3.5 h-3.5 text-brand" />
            <span className="text-xs font-mono text-content-secondary">Domain:</span>
            {(['all', 'tts', 'asr', 'vad'] as const).map((type) => (
              <button
                key={type}
                onClick={() => setFilterType(type)}
                className={`px-2.5 py-1 rounded text-xs font-mono transition-colors ${
                  filterType === type
                    ? 'bg-brand/20 text-brand border border-brand/40'
                    : 'text-content-secondary hover:text-content hover:bg-elevated'
                }`}
              >
                {type}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3 sm:gap-4">
            <label className="flex items-center space-x-2 text-xs text-content-secondary cursor-pointer select-none">
              <input
                type="checkbox"
                checked={bestFitOnly}
                onChange={(e) => setBestFitOnly(e.target.checked)}
                className="w-3.5 h-3.5 rounded bg-elevated border-line accent-emerald-500 cursor-pointer"
              />
              <span>Recommended for my system</span>
            </label>

              <label className="flex items-center space-x-2 text-xs text-content-secondary cursor-pointer select-none">
              <input
                type="checkbox"
                checked={installedOnly}
                onChange={(e) => setInstalledOnly(e.target.checked)}
                className="w-3.5 h-3.5 rounded bg-elevated border-line accent-amber-500 cursor-pointer"
              />
              <span>Show installed models only</span>
            </label>
          </div>
        </div>

          {/* Empty state (offline / no catalog) */}
          {!loading && models.length === 0 && (
            <div className="vf-panel-flat py-16 px-6 text-center">
              <div className="mx-auto w-12 h-12 rounded-xl bg-elevated border border-line flex items-center justify-center mb-4">
                <Layers className="w-6 h-6 text-content-muted" />
              </div>
                <h2 className="text-base font-semibold text-content">No models loaded</h2>
                  <p className="text-sm text-content-secondary mt-1 max-w-md mx-auto">
                    The catalog is served by the local VoxForge backend. Start the server, or open runtime setup to
                    install a neural engine, then refresh.
                  </p>
                    <div className="flex items-center justify-center gap-2 mt-5">
                      <button onClick={fetchModels} className="vf-btn vf-btn-primary">
                        <RefreshCw className="w-4 h-4" />
                        <span>Retry</span>
                        </button>
                        </div>
                        </div>
                        )}

        {/* Models Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 items-start">
          {models
            .filter((model) =>
              !bestFitOnly ||
              model.system_fit?.tier === 'optimal' ||
              model.system_fit?.tier === 'good'
            )
            .map((model) => {
            const isInstalled = model.status?.toLowerCase() === 'installed';
            const isInstalling = installingId === model.id;
            const sizeMb = Math.round(model.size_bytes / (1024 * 1024));
            const fit = model.system_fit;
            const vramRecommended = (model.min_vram_mb ?? 0) > 0
              ? `${((model.min_vram_mb ?? 0) / 1024).toFixed(1)} GB VRAM`
              : 'CPU Ready';

            return (
              <div
                key={model.id}
                className="bg-surface rounded-lg border border-line p-5 flex flex-col justify-between hover:border-line-strong transition-colors group"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-2xs font-mono text-content-muted uppercase tracking-wider truncate">
                        {model.model_type} · {model.format}{model.license ? ` · ${model.license}` : ''}
                      </div>
                      <h2 className="font-semibold text-sm text-content mt-1 group-hover:text-brand transition-colors">
                        {model.name}
                      </h2>
                      <div className="text-2xs font-mono text-content-muted mt-0.5 truncate">{model.id}</div>
                    </div>

                    {isInstalled ? (
                      <span className="inline-flex items-center gap-1 text-2xs font-medium text-success shrink-0">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Ready</span>
                      </span>
                    ) : (
                      <span className="text-2xs text-content-muted shrink-0">
                        Available
                      </span>
                    )}
                  </div>

                  {/* Compact System Fit Pill + Primary Summary */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
                    {fit && (
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border font-medium ${getFitBadgeClasses(fit.tier)}`}>
                        {fit.tier === 'optimal' || fit.tier === 'good' ? (
                          <Sparkles className="w-3 h-3" />
                        ) : (
                          <AlertTriangle className="w-3 h-3" />
                        )}
                        <span>{fit.label}</span>
                      </span>
                    )}
                    <span className="font-mono vf-tnum text-content-muted">
                      {sizeMb} MB · {(model.min_ram_mb / 1024).toFixed(0)}GB RAM · {vramRecommended}
                    </span>
                  </div>

                  <p className="text-xs text-content-secondary leading-relaxed line-clamp-2">
                    {model.description}
                  </p>

                  {expandedIds.has(model.id) && (
                    <div className="space-y-2.5 pt-3 border-t border-line text-2xs">
                      {fit?.reason && (
                        <p className="text-content-secondary leading-relaxed">{fit.reason}</p>
                      )}
                      {model.runtime_requirement && (
                        <div className="text-content-muted">
                          Runtime: <span className="text-content">{RUNTIME_LABELS[model.runtime_requirement] || model.runtime_requirement}</span>
                        </div>
                      )}
                      {((model.pros && model.pros.length > 0) || (model.cons && model.cons.length > 0)) && (
                        <div className="space-y-1 pt-1">
                          {model.pros?.map((p) => (
                            <div key={p} className="flex items-start gap-1.5 text-success/90">
                              <Check className="w-3 h-3 mt-0.5 shrink-0" />
                              <span>{p}</span>
                            </div>
                          ))}
                          {model.cons?.map((c) => (
                            <div key={c} className="flex items-start gap-1.5 text-brand/85">
                              <span className="font-mono font-bold shrink-0">−</span>
                              <span>{c}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <span className="font-mono text-content-muted truncate">
                          Langs: {model.supported_languages.slice(0, 6).join(', ')}{model.supported_languages.length > 6 ? '…' : ''}
                        </span>
                        {model.docs_url && (
                          <a
                            href={model.docs_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => {
                              if (isTauriRuntime()) {
                                e.preventDefault();
                                void openExternalUrl(model.docs_url!);
                              }
                            }}
                            className="inline-flex items-center gap-1 text-info hover:underline shrink-0"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>Docs</span>
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                  <div className="mt-4 pt-3 border-t border-line flex items-center justify-between gap-2">
                  <div className="flex-1 min-w-0">
                    {isInstalled ? (
                      <div className="flex items-center justify-between">
                        <div className="text-2xs font-mono text-success/90 flex items-center space-x-1.5 min-w-0">
                          <CheckCircle2 className="w-3.5 h-3.5 text-success flex-shrink-0" />
                          <span className="truncate">{model.local_path || 'Ready'}</span>
                        </div>
                        <button
                          onClick={() => handleUninstall(model.id)}
                          className={`p-1.5 rounded transition-colors ${
                            confirmUninstallId === model.id
                              ? 'text-danger bg-danger/20'
                              : 'text-content-muted hover:text-danger hover:bg-danger/10'
                          }`}
                          title={confirmUninstallId === model.id ? 'Click again to confirm uninstall' : 'Uninstall local weights'}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => handleInstall(model.id)}
                        disabled={isInstalling}
                        className="w-full flex items-center justify-center space-x-1.5 py-1.5 px-3 rounded bg-brand/10 hover:bg-brand/20 text-brand border border-brand/30 font-mono text-xs font-semibold transition-colors disabled:opacity-50"
                      >
                        {isInstalling ? (
                          <>
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            <span>Installing...</span>
                          </>
                        ) : (
                          <>
                            <Download className="w-3.5 h-3.5" />
                            <span>Install ({sizeMb} MB)</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => toggleExpanded(model.id)}
                    className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded bg-app hover:bg-elevated text-content-secondary hover:text-content border border-line text-2xs font-mono shrink-0"
                  >
                    <span>{expandedIds.has(model.id) ? 'Less' : 'More'}</span>
                    {expandedIds.has(model.id) ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
