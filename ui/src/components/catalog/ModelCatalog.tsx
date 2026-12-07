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

const RUNTIME_LABELS: Record<string, string> = {
  native_piper_cli: 'Zero-Python Native C++',
  python_kokoro: 'Optional Kokoro Sidecar',
  python_sidecar: 'Optional Python Sidecar',
  onnx_runtime: 'ONNX Weights',
};

export const ModelCatalog: React.FC = () => {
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
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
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
    setMessage(null);
    try {
      const res = await api.startSidecar(backend, port);
      setMessage({ text: res.message, type: 'success' });
      // Poll readiness every 2.5s up to ~25s and stop early once backend responds healthy
      for (let attempt = 1; attempt <= 10; attempt++) {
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
          text: `Sidecar (${backend}) still loading weights (first-time download is ~2.4 GB) or exited early — click Refresh shortly or inspect neural_sidecar_${port}.log.`,
          type: 'error',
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
                : 'bg-danger/10 text-danger border border-danger/20'
            }`}
          >
            {message.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 flex-shrink-0" />
            )}
            <span>{message.text}</span>
          </div>
        )}

        {/* Host Runtimes & Inference Sidecars */}
        {runtimes && (
          <div className="bg-surface border border-line rounded-lg p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center space-x-2 text-xs font-mono font-bold text-content">
                <Terminal className="w-4 h-4 text-brand" />
                <span>Local Neural Runtimes & Sidecars ({runtimes.python_executable || 'Python not detected'})</span>
              </div>
                <span className="text-2xs font-mono text-content-secondary">
                {runtimes.installed_model_files.length} local weight file(s) in models/
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div className="p-3 rounded-lg bg-app border border-line flex flex-col justify-between space-y-2.5">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-content">OmniVoice + Whisper Sidecar</span>
                    <span className={`text-2xs font-mono px-1.5 py-0.5 rounded border whitespace-nowrap shrink-0 ${
                      runtimes.neural_sidecar.running
                        ? 'bg-success/10 text-success border-success/30'
                        : runtimes.python_packages.omnivoice
                        ? 'bg-brand/10 text-brand border-brand/30'
                        : 'bg-slate-800 text-slate-400 border-slate-700'
                    }`}>
                      {runtimes.neural_sidecar.running ? 'Running :9000' : runtimes.python_packages.omnivoice ? 'Installed' : 'Missing'}
                    </span>
                  </div>
                    <p className="text-2xs text-content-secondary mt-1">
                    Enables 646-language cloning, refinement steps, &amp; Auto-Transcribe Whisper ASR.
                  </p>
                </div>
                <div className="flex items-center space-x-2">
                  {!runtimes.neural_sidecar.running && runtimes.python_packages.omnivoice && (
                    <button
                      type="button"
                      disabled={runtimeBusy !== null}
                      onClick={() => handleStartSidecar('omnivoice', 9000)}
                      className="flex-1 inline-flex items-center justify-center space-x-1.5 px-2.5 py-1.5 rounded bg-success/15 hover:bg-success/25 text-success border border-success/40 font-mono text-2xs"
                    >
                      {runtimeBusy === 'start-omnivoice' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                      <span>Start Sidecar (:9000)</span>
                    </button>
                  )}
                  {!runtimes.python_packages.whisper && runtimes.python_available && (
                    <button
                      type="button"
                      disabled={runtimeBusy !== null}
                      onClick={() => handleInstallRuntime('whisper')}
                      className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded bg-brand/15 hover:bg-brand/25 text-brand border border-brand/40 font-mono text-2xs"
                    >
                      {runtimeBusy === 'install-whisper' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                      <span>Install Whisper</span>
                    </button>
                  )}
                </div>
              </div>

                <div className="p-3 rounded-lg bg-app border border-line flex flex-col justify-between space-y-2.5">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-content">Kokoro-82M Sidecar</span>
                    <span className={`text-2xs font-mono px-1.5 py-0.5 rounded border whitespace-nowrap shrink-0 ${
                      runtimes.kokoro_sidecar.running
                        ? 'bg-success/10 text-success border-success/30'
                        : runtimes.python_packages.kokoro
                        ? 'bg-brand/10 text-brand border-brand/30'
                        : 'bg-danger/10 text-danger border-danger/30'
                    }`}>
                      {runtimes.kokoro_sidecar.running ? 'Running :8880' : runtimes.python_packages.kokoro ? 'Installed' : 'Not installed'}
                    </span>
                  </div>
                  <p className="text-2xs text-content-secondary mt-1">
                    Required for Kokoro voices (Heart, Bella, Sarah, Adam).
                  </p>
                </div>
                <div className="flex items-center space-x-2">
                  {!runtimes.kokoro_sidecar.running && (
                    runtimes.python_packages.kokoro ? (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleStartSidecar('kokoro', 8880)}
                        className="flex-1 inline-flex items-center justify-center space-x-1.5 px-2.5 py-1.5 rounded bg-success/15 hover:bg-success/25 text-success border border-success/40 font-mono text-2xs"
                      >
                        {runtimeBusy === 'start-kokoro' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                        <span>Start Kokoro (:8880)</span>
                      </button>
                    ) : runtimes.python_available && (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleInstallRuntime('kokoro')}
                        className="flex-1 inline-flex items-center justify-center space-x-1.5 px-2.5 py-1.5 rounded bg-brand/15 hover:bg-brand/25 text-brand border border-brand/40 font-mono text-2xs"
                      >
                        {runtimeBusy === 'install-kokoro' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                        <span>Install Kokoro Package</span>
                      </button>
                    )
                  )}
                </div>
              </div>

                <div className="p-3 rounded-lg bg-app border border-line flex flex-col justify-between space-y-2.5">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-content">Piper Local ONNX CLI</span>
                    <span className={`text-2xs font-mono px-1.5 py-0.5 rounded border whitespace-nowrap shrink-0 ${
                      runtimes.piper_cli_available
                        ? 'bg-success/10 text-success border-success/30'
                        : 'bg-danger/10 text-danger border-danger/30'
                    }`}>
                      {runtimes.piper_cli_available ? 'CLI ready' : 'CLI missing'}
                    </span>
                  </div>
                  <p className="text-2xs text-content-secondary mt-1">
                    Required alongside downloaded `.onnx` voice weights for Piper voices.
                  </p>
                </div>
                {!runtimes.piper_cli_available ? (
                  <button
                    type="button"
                    disabled={runtimeBusy !== null}
                    onClick={() => handleInstallRuntime('piper')}
                    className="inline-flex items-center justify-center space-x-1.5 px-2.5 py-1.5 rounded bg-success/15 hover:bg-success/25 text-success border border-success/40 font-mono text-2xs"
                  >
                    {runtimeBusy === 'install-piper' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                    <span>Install Native Piper (No Python)</span>
                  </button>
                ) : (
                  <div className="px-2.5 py-1.5 rounded bg-surface border border-line text-content-muted font-mono text-2xs text-center">
                    Zero-Python native binary active
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Host Hardware Fit Telemetry Banner */}
        {hostHardware && (
          <div className="bg-surface border border-line rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs font-mono">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-content-secondary">
              <span className="inline-flex items-center space-x-1.5">
                <Cpu className="w-3.5 h-3.5 text-brand" />
                <span>{hostHardware.cpu_brand} ({hostHardware.cpu_logical_threads} threads)</span>
              </span>
              <span className="inline-flex items-center space-x-1.5">
                <HardDrive className="w-3.5 h-3.5 text-success" />
                <span>{(hostHardware.total_memory_mb / 1024).toFixed(1)} GB RAM</span>
              </span>
              <span>
                GPU:{' '}
                <strong className="text-info">
                  {hostHardware.gpus.length > 0
                    ? `${hostHardware.gpus[0].name} (${(hostHardware.gpus[0].vram_mb / 1024).toFixed(1)} GB VRAM)`
                    : 'CPU-Only Host'}
                </strong>
              </span>
            </div>
              <span className="text-2xs px-2 py-0.5 rounded bg-success/10 text-success border border-success/30">
              Models sorted best fit first ({hostHardware.assigned_tier})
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
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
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
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-2xs font-mono px-2 py-0.5 rounded font-bold bg-elevated text-brand border border-line">
                          {model.model_type}
                        </span>
                          <span className="text-2xs font-mono text-content-muted">
                          {model.format}
                        </span>
                        {model.license && (
                          <span className="text-2xs font-mono px-1.5 py-0.5 rounded bg-app text-content-secondary border border-line">
                            {model.license}
                          </span>
                        )}
                      </div>
                      <h2 className="font-bold text-sm text-content mt-2 group-hover:text-brand transition-colors">
                        {model.name}
                      </h2>
                        <div className="text-2xs font-mono text-content-muted mt-0.5">{model.id}</div>
                    </div>

                    {isInstalled ? (
                      <span className="flex items-center space-x-1 text-2xs font-mono px-2 py-0.5 rounded bg-success/10 text-success border border-success/20 shrink-0">
                        <CheckCircle2 className="w-3 h-3" />
                        <span>Ready</span>
                      </span>
                    ) : (
                      <span className="text-2xs font-mono px-2 py-0.5 rounded bg-elevated text-content-secondary border border-line shrink-0">
                        AVAILABLE
                      </span>
                    )}
                  </div>

                  {/* Compact System Fit Pill + Primary Summary */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-2xs font-mono">
                    {fit && (
                      <span className={`inline-flex items-center space-x-1 px-2 py-0.5 rounded border font-semibold ${getFitBadgeClasses(fit.tier)}`}>
                        {fit.tier === 'optimal' || fit.tier === 'good' ? (
                          <Sparkles className="w-3 h-3" />
                        ) : (
                          <AlertTriangle className="w-3 h-3" />
                        )}
                        <span>{fit.label} · {fit.score}/100</span>
                      </span>
                    )}
                    <span className="text-content-secondary">
                      {sizeMb} MB · {(model.min_ram_mb / 1024).toFixed(1)}GB RAM · {vramRecommended}
                    </span>
                  </div>

                    <p className="text-xs text-content-secondary leading-relaxed line-clamp-2">
                    {model.description}
                  </p>

                  {expandedIds.has(model.id) && (
                    <div className="space-y-3 pt-2 border-t border-raised">
                      {fit?.reason && (
                        <p className="text-2xs text-content-secondary leading-snug">{fit.reason}</p>
                      )}
                      {model.runtime_requirement && (
                        <div className="text-2xs font-mono text-content-secondary">
                          Runtime: <span className="text-content">{RUNTIME_LABELS[model.runtime_requirement] || model.runtime_requirement}</span>
                        </div>
                      )}
                      {model.best_for && model.best_for.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {model.best_for.map((use) => (
                            <span
                              key={use}
                              className="text-2xs px-2 py-0.5 rounded bg-app text-content-secondary border border-line"
                            >
                              {use}
                            </span>
                          ))}
                        </div>
                      )}
                      {((model.pros && model.pros.length > 0) || (model.cons && model.cons.length > 0)) && (
                        <div className="grid grid-cols-1 gap-1 bg-app border border-raised rounded p-2.5 text-2xs">
                          {model.pros?.map((p) => (
                            <div key={p} className="flex items-start space-x-1.5 text-success/90">
                              <Check className="w-3 h-3 mt-0.5 shrink-0" />
                              <span>{p}</span>
                            </div>
                          ))}
                          {model.cons?.map((c) => (
                            <div key={c} className="flex items-start space-x-1.5 text-brand/80">
                              <span className="font-mono font-bold shrink-0">−</span>
                              <span>{c}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="flex flex-wrap gap-1">
                        {model.supported_languages.map((lang) => (
                          <span
                            key={lang}
                            className="text-2xs font-mono px-1.5 py-0.5 rounded bg-elevated text-content-secondary"
                          >
                            {lang}
                          </span>
                        ))}
                      </div>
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
                          className="w-full inline-flex items-center justify-center space-x-1.5 py-1.5 px-3 rounded bg-app hover:bg-elevated text-info hover:text-info border border-line font-mono text-2xs transition-colors"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>Official Docs &amp; Model Card</span>
                        </a>
                      )}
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
