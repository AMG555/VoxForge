import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Download,
  CheckCircle2,
  AlertCircle,
  Trash2,
  RefreshCw,
  Play,
  Loader2,
  Terminal,
  ExternalLink,
  ShieldCheck,
  Check,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Search,
} from 'lucide-react';
import { CatalogItem, HardwareProfile, InstallProgress, RuntimeStatusResponse } from '../../types';
import { ScreenHeader } from '../common/ScreenHeader';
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

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const magnitude = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** magnitude;
  return `${value >= 100 || magnitude === 0 ? Math.round(value) : value.toFixed(1)} ${units[magnitude]}`;
};

const formatEta = (seconds: number): string => {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
};

export const ModelCatalog: React.FC = () => {
  const dispatch = useAppDispatch();
  const [models, setModels] = useState<CatalogItem[]>([]);
  const [hostHardware, setHostHardware] = useState<HardwareProfile | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeStatusResponse | null>(null);
  const [filterType, setFilterType] = useState<string>('all');
  const [filterLang, setFilterLang] = useState<string>('all');
  const [filterQuality, setFilterQuality] = useState<'all' | 'studio' | 'compact'>('all');
  const [sortBy, setSortBy] = useState<'max_quality' | 'best_fit' | 'quality_rank' | 'lightest' | 'name_az'>('max_quality');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [installedOnly, setInstalledOnly] = useState<boolean>(false);
  const [bestFitOnly, setBestFitOnly] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installProgress, setInstallProgress] = useState<Record<string, InstallProgress>>({});
  const cancelledPollsRef = useRef<Set<string>>(new Set());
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
      if (!unmountedRef.current) setRuntimes(data);
    } catch {
      // Non-fatal in offline dev
    }
  };

  const fetchModels = async () => {
    setLoading(true);
    try {
      const type = filterType === 'all' ? undefined : filterType;
      // Runtime probing spawns `python -c` and can take seconds on hosts with
      // torch installed. It must not gate the catalog: 40ms of model data was
      // hidden behind a 6s host probe, so the grid stayed blank on first visit.
      const payload = await api.getCatalogDetails(type, installedOnly);
      if (unmountedRef.current) return;
      setModels(payload.models || []);
      if (payload.hardware) {
        setHostHardware(payload.hardware);
      }
    } catch {
      // Offline fallback curated catalog
      if (!unmountedRef.current) setModels([]);
    } finally {
      if (!unmountedRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    fetchModels();
  }, [filterType, installedOnly]);

  useEffect(() => {
    fetchRuntimes();
  }, []);

  const visibleModels = useMemo(() => {
    return models
      .filter((model) => {
        if (bestFitOnly && model.system_fit?.tier !== 'optimal' && model.system_fit?.tier !== 'good') {
          return false;
        }
        const q = searchQuery.trim().toLowerCase();
        if (
          q &&
          !model.name.toLowerCase().includes(q) &&
          !model.id.toLowerCase().includes(q) &&
          !model.description.toLowerCase().includes(q) &&
          !model.supported_languages.some((l) => l.toLowerCase().includes(q))
        ) {
          return false;
        }
        if (filterLang !== 'all') {
          const langs = model.supported_languages.map((l) => l.toLowerCase());
          const isWildcard = langs.includes('*');
          if (filterLang === 'multilingual' && !isWildcard) return false;
          if (filterLang === 'indic') {
            const hasIndic = isWildcard || langs.some((l) => /^(ml|hi|ta|te|kn|bn|mr|gu|pa|or|as)\b/.test(l));
            if (!hasIndic) return false;
          } else if (filterLang === 'european') {
            const hasEu = isWildcard || langs.some((l) => /^(es|fr|de|en|it|pt)\b/.test(l));
            if (!hasEu) return false;
          } else if (filterLang !== 'multilingual') {
            const hasExact = isWildcard || langs.some((l) => l.startsWith(filterLang));
            if (!hasExact) return false;
          }
        }
        if (filterQuality === 'studio') {
          if (model.quality_tier !== 'studio_flagship' && model.quality_tier !== 'high_quality') {
            return false;
          }
        } else if (filterQuality === 'compact') {
          if (model.quality_tier !== 'compact_edge' && model.quality_tier !== 'standard') {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => {
        const fitA = a.system_fit?.score ?? 0;
        const fitB = b.system_fit?.score ?? 0;
        const rankA = a.quality_rank ?? 70;
        const rankB = b.quality_rank ?? 70;
        if (sortBy === 'best_fit') return fitB - fitA || rankB - rankA;
        if (sortBy === 'quality_rank') return rankB - rankA || fitB - fitA;
        if (sortBy === 'lightest') return a.size_bytes - b.size_bytes;
        if (sortBy === 'name_az') return a.name.localeCompare(b.name);
        // 'max_quality': reward studio flagships compatible with hardware cleanly
        const compositeA = fitA + rankA * 1.15;
        const compositeB = fitB + rankB * 1.15;
        return compositeB - compositeA || rankB - rankA;
      });
  }, [models, bestFitOnly, searchQuery, filterLang, filterQuality, sortBy]);

  const resetFilters = () => {
    setSearchQuery('');
    setFilterLang('all');
    setFilterQuality('all');
    setBestFitOnly(false);
    setInstalledOnly(false);
    setSortBy('max_quality');
  };

  const handleInstallRuntime = async (pkg: 'kokoro' | 'piper' | 'whisper' | 'chatterbox' | 'kitten' | 'canto' | 'indicf5' | 'demucs') => {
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

  const handleStartSidecar = async (backend: 'auto' | 'omnivoice' | 'indicf5' | 'kokoro', port: number) => {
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

  /**
   * Poll the server until the install leaves the "working" phases. The download
   * itself runs server-side, so navigating away or closing the panel cannot kill
   * it — only the progress display stops updating.
   */
  const trackInstall = async (id: string) => {
    cancelledPollsRef.current.delete(id);
    while (!unmountedRef.current && !cancelledPollsRef.current.has(id)) {
      let progress: InstallProgress | null = null;
      try {
        progress = await api.getInstallProgress(id);
      } catch {
        // A transient poll failure is not an install failure; try again.
        await new Promise((resolve) => setTimeout(resolve, 1200));
        continue;
      }
      if (unmountedRef.current || cancelledPollsRef.current.has(id)) return;
      if (!progress) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        continue;
      }
      setInstallProgress((prev) => ({ ...prev, [id]: progress as InstallProgress }));
      if (progress.phase === 'installed') {
        setInstallingId((current) => (current === id ? null : current));
        await fetchModels();
        setMessage({ text: `Model '${id}' installed successfully and ready!`, type: 'success' });
        return;
      }
      if (progress.phase === 'failed') {
        setInstallingId((current) => (current === id ? null : current));
        setMessage({ text: progress.message || `Failed to install '${id}'`, type: 'error' });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  };

  const handleInstall = async (id: string) => {
    setInstallingId(id);
    setMessage(null);
    setInstallProgress((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      // Background mode returns in milliseconds and keeps downloading even if the
      // panel closes; progress then comes from `/v1/catalog/installs/{id}`.
      const res = await api.installModel(id, { background: true });
      const accepted = res as { progress?: InstallProgress | null };
      if (accepted.progress) {
        setInstallProgress((prev) => ({ ...prev, [id]: accepted.progress as InstallProgress }));
      }
      await trackInstall(id);
    } catch (err: any) {
      setInstallingId((current) => (current === id ? null : current));
      setMessage({ text: err?.message || `Failed to install '${id}'`, type: 'error' });
    }
  };

  // An install may already be running (started here before a reload, or from
  // another tab). Pick those up instead of pretending nothing is happening.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const installs = await api.listInstalls();
        if (cancelled || unmountedRef.current) return;
        const active = installs.filter(
          (entry) => entry.phase === 'queued' || entry.phase === 'downloading' || entry.phase === 'verifying'
        );
        if (active.length === 0) return;
        setInstallProgress((prev) => {
          const next = { ...prev };
          for (const entry of active) next[entry.model_id] = entry;
          return next;
        });
        setInstallingId(active[0].model_id);
        for (const entry of active) void trackInstall(entry.model_id);
      } catch {
        // No tracked installs, or the server is older than this endpoint.
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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

  const fitDotColor = (tier?: string): string => {
    if (tier === 'optimal') return 'bg-success';
    if (tier === 'good') return 'bg-content-secondary';
    if (tier === 'insufficient') return 'bg-danger';
    return 'bg-caution';
  };

  const qualityLabel = (tier?: string): string | null => {
    if (tier === 'studio_flagship') return 'Studio flagship';
    if (tier === 'high_quality') return 'High quality';
    if (tier === 'compact_edge') return 'Compact · lower nuance';
    return null;
  };

  const activeFilterCount =
    (filterType !== 'all' ? 1 : 0) +
    (filterLang !== 'all' ? 1 : 0) +
    (filterQuality !== 'all' ? 1 : 0) +
    (bestFitOnly ? 1 : 0) +
    (installedOnly ? 1 : 0) +
    (searchQuery.trim() ? 1 : 0);

  return (
    <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
      <ScreenHeader
        title="Model catalog"
        description="Open-weights speech engines, host fit, and local weights."
        actions={
          <button onClick={fetchModels} disabled={loading} className="vf-btn">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        }
      />

      <div className="max-w-[1200px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-5 pb-32 space-y-4">
        {/* Status message */}
        {message && (
          <div
            role="status"
            className={`px-3 py-2 rounded-md border text-xs flex items-start gap-2 ${
              message.type === 'error'
                ? 'vf-tint-danger'
                : 'bg-elevated border-line text-content-secondary'
            }`}
          >
            {message.type === 'success' ? (
              <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-success" />
            ) : message.type === 'info' ? (
              <Loader2 className={`w-3.5 h-3.5 mt-0.5 flex-shrink-0 ${runtimeBusy ? 'animate-spin' : ''}`} />
            ) : (
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
            )}
            <span className="min-w-0">{message.text}</span>
          </div>
        )}

        {/* Local runtimes */}
        {runtimes && (() => {
          const cudaGpu = hostHardware?.gpus?.find((g) => g.has_cuda);
          const cpuOnlyTorch = Boolean(
            cudaGpu && runtimes.python_packages.torch && !runtimes.python_packages.cuda_torch
          );
          return (
            <section className="vf-panel overflow-hidden text-xs">
              <div className="vf-panel-header">
                <div className="flex items-center gap-2 min-w-0">
                  <Terminal className="w-3.5 h-3.5 text-content-muted shrink-0" />
                  <span className="truncate">Local runtimes</span>
                  <span className="text-2xs font-normal font-mono text-content-muted truncate hidden sm:inline">
                    {runtimes.python_executable || 'Python not detected'}
                  </span>
                </div>
                <span className="text-2xs font-normal font-mono vf-tnum text-content-muted shrink-0">
                  {runtimes.installed_model_files.length === 0
                    ? 'No weights installed'
                    : `${runtimes.installed_model_files.length} weight file${runtimes.installed_model_files.length === 1 ? '' : 's'}`}
                </span>
              </div>

              {cpuOnlyTorch && (
                <div className="px-4 py-2.5 bg-elevated border-b border-line flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 text-content-secondary min-w-0">
                    <AlertTriangle className="w-3.5 h-3.5 text-caution shrink-0" />
                    <span>
                      <strong className="text-content font-medium">CPU-only PyTorch detected</strong> while {cudaGpu?.name} is present — sidecar inference runs ~10× slower until CUDA wheels are installed.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => dispatch(setWizardOpen(true))}
                    className="vf-btn h-7 text-2xs shrink-0"
                  >
                    Enable GPU CUDA
                  </button>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-line">
                {/* OmniVoice */}
                <div className="p-3.5 flex flex-col justify-between gap-3 min-w-0">
                  <div className="min-w-0">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span className="font-medium text-content truncate">OmniVoice sidecar</span>
                      <span className="vf-status shrink-0">
                        <span
                          className={`vf-status-dot ${
                            runtimes.neural_sidecar.running
                              ? 'bg-success'
                              : runtimes.python_packages.omnivoice
                              ? 'bg-caution'
                              : 'bg-content-muted'
                          }`}
                        />
                        <span className="font-mono vf-tnum">
                          {runtimes.neural_sidecar.running ? 'Running :9000' : runtimes.python_packages.omnivoice ? 'Stopped' : 'Not installed'}
                        </span>
                      </span>
                    </div>
                    <p className="text-2xs text-content-muted mt-1.5 leading-relaxed">
                      600+ language cloning with OmniVoice, refinement presets, and Whisper transcription.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!runtimes.neural_sidecar.running && runtimes.python_packages.omnivoice && (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleStartSidecar('omnivoice', 9000)}
                        className="vf-btn h-7 text-2xs"
                      >
                        {runtimeBusy === 'start-omnivoice' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3 fill-current" />}
                        <span>Start OmniVoice</span>
                      </button>
                    )}
                    {!runtimes.neural_sidecar.running && runtimes.python_packages.indicf5 && (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleStartSidecar('indicf5', 9000)}
                        className="vf-btn h-7 text-2xs"
                        title="Start Aditya02/IndicF5 (11 Indic languages, CPU/GPU)"
                      >
                        {runtimeBusy === 'start-indicf5' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                        <span>Start IndicF5</span>
                      </button>
                    )}
                    {!runtimes.python_packages.indicf5 && runtimes.python_available && (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleInstallRuntime('indicf5')}
                        className="vf-btn h-7 text-2xs"
                        title="Install transformers/accelerate for Aditya02/IndicF5 Indic cloning"
                      >
                        {runtimeBusy === 'install-indicf5' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                        <span>IndicF5</span>
                      </button>
                    )}
                    {(!runtimes.python_packages.whisper || !runtimes.python_packages.faster_whisper) && runtimes.python_available && (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleInstallRuntime('whisper')}
                        className="vf-btn h-7 text-2xs"
                        title="Install openai-whisper + faster-whisper for fast reference transcription"
                      >
                        {runtimeBusy === 'install-whisper' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                        <span>Whisper</span>
                      </button>
                    )}
                    {!runtimes.python_packages.demucs && runtimes.python_available && (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleInstallRuntime('demucs')}
                        className="vf-btn h-7 text-2xs"
                        title="Optional two-stem Demucs vocal isolator for music-heavy reference clips"
                      >
                        {runtimeBusy === 'install-demucs' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                        <span>Demucs</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Kokoro */}
                <div className="p-3.5 flex flex-col justify-between gap-3 min-w-0">
                  <div className="min-w-0">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span className="font-medium text-content truncate">Kokoro-82M sidecar</span>
                      <span className="vf-status shrink-0">
                        <span
                          className={`vf-status-dot ${
                            runtimes.kokoro_sidecar.running
                              ? 'bg-success'
                              : runtimes.python_packages.kokoro
                              ? 'bg-caution'
                              : 'bg-content-muted'
                          }`}
                        />
                        <span className="font-mono vf-tnum">
                          {runtimes.kokoro_sidecar.running ? 'Running :8880' : runtimes.python_packages.kokoro ? 'Stopped' : 'Not installed'}
                        </span>
                      </span>
                    </div>
                    <p className="text-2xs text-content-muted mt-1.5 leading-relaxed">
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
                          className="vf-btn h-7 text-2xs"
                        >
                          {runtimeBusy === 'start-kokoro' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                          <span>Start Kokoro</span>
                        </button>
                      ) : runtimes.python_available && (
                        <button
                          type="button"
                          disabled={runtimeBusy !== null}
                          onClick={() => handleInstallRuntime('kokoro')}
                          className="vf-btn h-7 text-2xs"
                        >
                          {runtimeBusy === 'install-kokoro' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                          <span>Install Kokoro</span>
                        </button>
                      )
                    )}
                  </div>
                </div>

                {/* Piper */}
                <div className="p-3.5 flex flex-col justify-between gap-3 min-w-0">
                  <div className="min-w-0">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span className="font-medium text-content truncate">Piper local ONNX CLI</span>
                      <span className="vf-status shrink-0">
                        <span className={`vf-status-dot ${runtimes.piper_cli_available ? 'bg-success' : 'bg-content-muted'}`} />
                        <span>{runtimes.piper_cli_available ? 'Ready' : 'CLI missing'}</span>
                      </span>
                    </div>
                    <p className="text-2xs text-content-muted mt-1.5 leading-relaxed">
                      Zero-Python native ONNX runtime for local .onnx voices.
                    </p>
                  </div>
                  {!runtimes.piper_cli_available ? (
                    <button
                      type="button"
                      disabled={runtimeBusy !== null}
                      onClick={() => handleInstallRuntime('piper')}
                      className="vf-btn h-7 text-2xs self-start"
                    >
                      {runtimeBusy === 'install-piper' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                      <span>Install native Piper</span>
                    </button>
                  ) : (
                    <div className="text-2xs text-content-muted">Native binary active</div>
                  )}
                </div>
              </div>
            </section>
          );
        })()}

        {/* Host hardware summary */}
        {hostHardware && (
          <section className="vf-panel overflow-hidden">
            <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-line">
              <div className="px-3.5 py-2.5 min-w-0">
                <div className="vf-label">CPU</div>
                <div className="text-xs text-content mt-0.5 truncate">{hostHardware.cpu_brand}</div>
                <div className="text-2xs font-mono vf-tnum text-content-muted">{hostHardware.cpu_logical_threads} threads</div>
              </div>
              <div className="px-3.5 py-2.5 min-w-0">
                <div className="vf-label">Memory</div>
                <div className="text-xs font-mono vf-tnum text-content mt-0.5">{(hostHardware.total_memory_mb / 1024).toFixed(1)} GB</div>
                <div className="text-2xs text-content-muted">System RAM</div>
              </div>
              <div className="px-3.5 py-2.5 min-w-0">
                <div className="vf-label">GPU</div>
                <div className="text-xs text-content mt-0.5 truncate">
                  {hostHardware.gpus.length > 0 ? hostHardware.gpus[0].name : 'CPU-only host'}
                </div>
                <div className="text-2xs font-mono vf-tnum text-content-muted">
                  {hostHardware.gpus.length > 0 ? `${(hostHardware.gpus[0].vram_mb / 1024).toFixed(1)} GB VRAM` : 'No accelerator'}
                </div>
              </div>
              <div className="px-3.5 py-2.5 min-w-0">
                <div className="vf-label">Assigned tier</div>
                <div className="text-xs font-mono text-content mt-0.5 truncate">{hostHardware.assigned_tier.replace(/_/g, ' ')}</div>
                <div className="text-2xs text-content-muted">Model fit target</div>
              </div>
            </div>
            <div className="px-3.5 py-2 border-t border-line text-2xs text-content-muted leading-relaxed">
              <span className="text-content-secondary font-medium">Quality guidance — </span>
              {hostHardware.gpus.some((g) => g.has_cuda || g.has_mps)
                ? 'Use OmniVoice 600+ (GPU FP16) for universal cloning, IndicF5 for Indian languages, and Kokoro-82M / Whisper Small for local studio output. Compact edge weights reduce realism.'
                : 'CPU-only host: IndicF5 (11 Indic languages), Kokoro-82M (English/CJK), and Piper Medium deliver the highest fidelity without CUDA. Avoid X-low checkpoints for production narration.'}
            </div>
          </section>
        )}

        {/* Filter toolbar — one compact instrument bar */}
        <section className="vf-panel px-3 py-2.5 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="vf-segment" role="tablist" aria-label="Model domain">
              {(['all', 'tts', 'asr', 'vad'] as const).map((type) => (
                <button
                  key={type}
                  role="tab"
                  aria-selected={filterType === type}
                  onClick={() => setFilterType(type)}
                  className="vf-segment-item font-mono uppercase text-2xs"
                >
                  {type === 'all' ? 'All' : type}
                </button>
              ))}
            </div>

            <div className="relative flex-1 min-w-[180px] max-w-sm ml-auto">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-content-muted pointer-events-none" />
              <input
                type="text"
                aria-label="Search models"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search name, ID, or language…"
                className="vf-input h-8 pl-8 pr-3 text-xs"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-line">
            <select
              aria-label="Filter models by language"
              value={filterLang}
              onChange={(e) => setFilterLang(e.target.value)}
              className="vf-input h-7 w-auto px-2 text-2xs text-content-secondary cursor-pointer"
            >
              <option value="all" className="bg-surface text-content">Language: All</option>
              <option value="multilingual" className="bg-surface text-content">Multilingual (*)</option>
              <option value="indic" className="bg-surface text-content">Indic (ml/hi/ta/te/kn)</option>
              <option value="en" className="bg-surface text-content">English (en)</option>
              <option value="zh" className="bg-surface text-content">Chinese / Cantonese</option>
              <option value="european" className="bg-surface text-content">European (es/fr/de)</option>
              <option value="ja" className="bg-surface text-content">Japanese (ja)</option>
            </select>

            <select
              aria-label="Filter models by quality tier"
              value={filterQuality}
              onChange={(e) => setFilterQuality(e.target.value as 'all' | 'studio' | 'compact')}
              className="vf-input h-7 w-auto px-2 text-2xs text-content-secondary cursor-pointer"
            >
              <option value="all" className="bg-surface text-content">Quality: All</option>
              <option value="studio" className="bg-surface text-content">Studio &amp; high quality</option>
              <option value="compact" className="bg-surface text-content">Compact / edge</option>
            </select>

            <select
              aria-label="Sort models"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as any)}
              className="vf-input h-7 w-auto px-2 text-2xs text-content-secondary cursor-pointer"
            >
              <option value="max_quality" className="bg-surface text-content">Sort: Max quality + fit</option>
              <option value="best_fit" className="bg-surface text-content">Sort: Hardware fit</option>
              <option value="quality_rank" className="bg-surface text-content">Sort: Acoustic fidelity</option>
              <option value="lightest" className="bg-surface text-content">Sort: Smallest footprint</option>
              <option value="name_az" className="bg-surface text-content">Sort: Name (A–Z)</option>
            </select>

            <label className="inline-flex items-center gap-1.5 text-2xs text-content-secondary cursor-pointer select-none px-1">
              <input
                type="checkbox"
                checked={bestFitOnly}
                onChange={(e) => setBestFitOnly(e.target.checked)}
                className="w-3.5 h-3.5 cursor-pointer"
              />
              <span>Hardware compatible</span>
            </label>

            <label className="inline-flex items-center gap-1.5 text-2xs text-content-secondary cursor-pointer select-none px-1">
              <input
                type="checkbox"
                checked={installedOnly}
                onChange={(e) => setInstalledOnly(e.target.checked)}
                className="w-3.5 h-3.5 cursor-pointer"
              />
              <span>Installed only</span>
            </label>

            <div className="ml-auto flex items-center gap-2">
              {activeFilterCount > 0 && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="vf-btn-quiet h-7 text-2xs rounded-md border border-transparent"
                >
                  Clear {activeFilterCount} filter{activeFilterCount === 1 ? '' : 's'}
                </button>
              )}
              <span className="text-2xs font-mono vf-tnum text-content-muted">
                {visibleModels.length}/{models.length}
              </span>
            </div>
          </div>
        </section>

        {/* Loading skeleton */}
        {loading && models.length === 0 && (
          <div className="vf-panel-flat overflow-hidden" aria-busy="true" aria-live="polite">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="px-4 py-3.5 border-b border-line last:border-b-0 animate-pulse flex items-center gap-4">
                <div className="flex-1 space-y-2">
                  <div className="h-3 w-48 rounded bg-elevated" />
                  <div className="h-2.5 w-72 max-w-full rounded bg-elevated" />
                </div>
                <div className="hidden sm:block h-3 w-24 rounded bg-elevated" />
                <div className="h-7 w-24 rounded bg-elevated" />
              </div>
            ))}
          </div>
        )}

        {/* Empty states */}
        {!loading && models.length === 0 && (
          <div className="vf-panel-flat py-14 px-6 text-center">
            {installedOnly ? (
              <>
                <h2 className="text-sm font-semibold text-content">No installed models yet</h2>
                <p className="text-xs text-content-secondary mt-1 max-w-md mx-auto">
                  The local weight store is empty. Browse the full catalog, or clear the “Installed only” filter.
                </p>
                <button onClick={() => setInstalledOnly(false)} className="vf-btn vf-btn-primary mt-4">
                  Show all models
                </button>
              </>
            ) : (
              <>
                <h2 className="text-sm font-semibold text-content">No models loaded</h2>
                <p className="text-xs text-content-secondary mt-1 max-w-md mx-auto">
                  The catalog is served by the local VoxForge backend. Start the server, or open runtime setup to install a neural engine, then refresh.
                </p>
                <button onClick={fetchModels} className="vf-btn vf-btn-primary mt-4">
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              </>
            )}
          </div>
        )}

        {!loading && models.length > 0 && visibleModels.length === 0 && (
          <div className="vf-panel-flat py-14 px-6 text-center">
            <h2 className="text-sm font-semibold text-content">No models match these filters</h2>
            <p className="text-xs text-content-secondary mt-1 max-w-md mx-auto">
              {models.length} model{models.length === 1 ? '' : 's'} available, but none pass the active language, quality, hardware, or search filter.
            </p>
            <button onClick={resetFilters} className="vf-btn vf-btn-primary mt-4">
              Clear filters
            </button>
          </div>
        )}

        {/* Models list — one dense tabular panel */}
        {visibleModels.length > 0 && (
          <section className="vf-panel-flat overflow-hidden">
            <div className="hidden md:grid grid-cols-12 gap-3 px-4 h-9 items-center border-b border-line bg-ink-900 vf-label">
              <div className="col-span-5">Model</div>
              <div className="col-span-2">Fit</div>
              <div className="col-span-2">Footprint</div>
              <div className="col-span-3 text-right">Status</div>
            </div>

            <div className="divide-y divide-line">
              {visibleModels.map((model) => {
                const isInstalled = model.status?.toLowerCase() === 'installed';
                const isInstalling = installingId === model.id;
                const progress = installProgress[model.id];
                const isWorking =
                  !!progress &&
                  (progress.phase === 'queued' ||
                    progress.phase === 'downloading' ||
                    progress.phase === 'verifying');
                const isExpanded = expandedIds.has(model.id);
                const sizeMb = Math.round(model.size_bytes / (1024 * 1024));
                const fit = model.system_fit;
                const vramRecommended = (model.min_vram_mb ?? 0) > 0
                  ? `${((model.min_vram_mb ?? 0) / 1024).toFixed(1)} GB VRAM`
                  : 'CPU ready';
                const quality = qualityLabel(model.quality_tier);

                return (
                  <div key={model.id} className="group">
                    <div className="grid grid-cols-1 md:grid-cols-12 gap-2 md:gap-3 px-4 py-3 items-start hover:bg-elevated/40 transition-colors">
                      {/* Model identity */}
                      <div className="md:col-span-5 min-w-0">
                        <div className="flex items-center gap-2 min-w-0">
                          <h2 className="text-xs font-semibold text-content truncate">{model.name}</h2>
                          {model.sha256 && (
                            <span title={`Pinned SHA-256: ${model.sha256}`} className="inline-flex items-center gap-1 text-2xs text-content-muted shrink-0">
                              <ShieldCheck className="w-3 h-3" />
                              <span>Verified</span>
                            </span>
                          )}
                        </div>
                        <div className="text-2xs font-mono text-content-muted truncate mt-0.5">
                          {model.id}
                          <span className="text-line-strong mx-1.5">/</span>
                          {model.model_type} · {model.format}
                          {model.license ? ` · ${model.license}` : ''}
                        </div>
                        <p className="text-2xs text-content-secondary leading-relaxed line-clamp-2 mt-1">
                          {model.description}
                        </p>
                        {isExpanded && (
                          <div className="mt-3 pt-3 border-t border-line space-y-2 text-2xs">
                            {fit?.reason && (
                              <p className="text-content-secondary leading-relaxed">{fit.reason}</p>
                            )}
                            {model.runtime_requirement && (
                              <div className="text-content-muted">
                                Runtime: <span className="text-content">{RUNTIME_LABELS[model.runtime_requirement] || model.runtime_requirement}</span>
                              </div>
                            )}
                            {model.pros && model.pros.length > 0 && (
                              <div className="space-y-1 pt-0.5">
                                {model.pros.map((p) => (
                                  <div key={p} className="flex items-start gap-1.5 text-content-secondary">
                                    <Check className="w-3 h-3 mt-0.5 shrink-0 text-success" />
                                    <span>{p}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                            {model.cons && model.cons.length > 0 && (
                              <div className="space-y-1">
                                {model.cons.map((c) => (
                                  <div key={c} className="flex items-start gap-1.5 text-content-muted">
                                    <span className="font-mono shrink-0">−</span>
                                    <span>{c}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                              <span className="font-mono text-content-muted">
                                Languages: {model.supported_languages.slice(0, 8).join(', ')}{model.supported_languages.length > 8 ? ` +${model.supported_languages.length - 8}` : ''}
                              </span>
                              {(model.docs_url || model.license_url) && (
                                <div className="flex items-center gap-3 shrink-0">
                                  {model.license_url && (
                                    <a
                                      href={model.license_url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      onClick={(e) => {
                                        if (isTauriRuntime()) {
                                          e.preventDefault();
                                          void openExternalUrl(model.license_url!);
                                        }
                                      }}
                                      className="inline-flex items-center gap-1 text-content-secondary hover:text-content"
                                    >
                                      <ShieldCheck className="w-3 h-3" />
                                      <span>License</span>
                                    </a>
                                  )}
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
                                      className="inline-flex items-center gap-1 text-content-secondary hover:text-content"
                                    >
                                      <ExternalLink className="w-3 h-3" />
                                      <span>Docs</span>
                                    </a>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Fit + quality */}
                      <div className="md:col-span-2 min-w-0 space-y-0.5">
                        {fit ? (
                          <span className="vf-status text-content-secondary">
                            <span className={`vf-status-dot ${fitDotColor(fit.tier)}`} />
                            <span className="truncate">{fit.label}</span>
                          </span>
                        ) : (
                          <span className="vf-status text-content-muted">Unrated</span>
                        )}
                        {quality && (
                          <div className="text-2xs text-content-muted truncate pl-3">{quality}</div>
                        )}
                      </div>

                      {/* Footprint */}
                      <div className="md:col-span-2 min-w-0 text-2xs font-mono vf-tnum text-content-secondary">
                        <div>{sizeMb} MB</div>
                        <div className="text-content-muted">
                          {(model.min_ram_mb / 1024).toFixed(0)} GB RAM · {vramRecommended}
                        </div>
                      </div>

                      {/* Status + action */}
                      <div className="md:col-span-3 flex flex-col items-start md:items-end gap-1.5 min-w-0 w-full">
                        {isInstalled ? (
                          <div className="flex items-center gap-2 max-w-full">
                            <span className="vf-status text-content-secondary min-w-0">
                              <span className="vf-status-dot bg-success" />
                              <span className="truncate">{model.local_path || 'Ready'}</span>
                            </span>
                            <button
                              onClick={() => handleUninstall(model.id)}
                              className={`p-1 rounded transition-colors shrink-0 ${
                                confirmUninstallId === model.id
                                  ? 'text-danger bg-danger/15'
                                  : 'text-content-muted hover:text-danger hover:bg-elevated'
                              }`}
                              title={confirmUninstallId === model.id ? 'Click again to confirm uninstall' : 'Uninstall local weights'}
                              aria-label="Uninstall model"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : isWorking && progress ? (
                          <div
                            className="w-full space-y-1 vf-tnum"
                            role="status"
                            aria-live="polite"
                            title={progress.message || undefined}
                          >
                            <div className="flex items-center justify-between text-2xs font-mono">
                              <span className="text-content-secondary">
                                {progress.phase === 'verifying'
                                  ? 'Verifying checksum'
                                  : progress.phase === 'queued'
                                    ? 'Queued'
                                    : `Downloading ${formatBytes(progress.bytes_downloaded)}${
                                        progress.total_bytes ? ` / ${formatBytes(progress.total_bytes)}` : ''
                                      }`}
                              </span>
                              <span className="text-content">
                                {progress.percent != null ? `${Math.round(progress.percent)}%` : '…'}
                              </span>
                            </div>
                            <div className="w-full h-1 rounded-full bg-elevated overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-[width] duration-500 ease-out ${
                                  progress.phase === 'verifying' ? 'bg-content-secondary animate-pulse' : 'bg-brand'
                                }`}
                                style={{ width: `${Math.max(4, progress.percent ?? 4)}%` }}
                              />
                            </div>
                            <div className="flex items-center justify-between text-2xs font-mono text-content-muted">
                              <span>
                                {progress.bytes_per_sec > 0
                                  ? `${formatBytes(progress.bytes_per_sec)}/s`
                                  : progress.bytes_downloaded > 0 && progress.phase === 'downloading'
                                    ? 'stalled'
                                    : 'starting…'}
                              </span>
                              <span>{progress.eta_secs != null ? `${formatEta(progress.eta_secs)} left` : ''}</span>
                            </div>
                          </div>
                        ) : (
                          <button
                            onClick={() => handleInstall(model.id)}
                            disabled={isInstalling}
                            className="vf-btn h-7 px-2.5 text-2xs"
                          >
                            {isInstalling ? (
                              <>
                                <RefreshCw className="w-3 h-3 animate-spin" />
                                <span>Starting…</span>
                              </>
                            ) : (
                              <>
                                <Download className="w-3 h-3" />
                                <span>Install</span>
                              </>
                            )}
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => toggleExpanded(model.id)}
                          aria-expanded={isExpanded}
                          className="vf-btn-quiet inline-flex items-center gap-1 h-6 px-1.5 rounded text-2xs"
                        >
                          <span>{isExpanded ? 'Less' : 'Details'}</span>
                          {isExpanded ? (
                            <ChevronUp className="w-3 h-3" />
                          ) : (
                            <ChevronDown className="w-3 h-3" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
