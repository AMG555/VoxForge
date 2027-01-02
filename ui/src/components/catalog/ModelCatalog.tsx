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
  Layers,
  Lock,
  Cloud,
  HardDrive,
  Mic,
} from 'lucide-react';
import { CatalogItem, HardwareProfile, InstallProgress, LicenseRisk, MaxSetupPlan, RuntimeStatusResponse } from '../../types';
import { ScreenHeader } from '../common/ScreenHeader';
import { StudioSelect, StudioSwitch } from '../common/StudioControls';
import { ConsentModal } from '../common/ConsentModal';
import { isTauriRuntime, openExternalUrl } from '../../services/desktopBridge';
import { api } from '../../services/api';
import { useAppDispatch, useAppSelector } from '../../store';
import { setWizardOpen } from '../../store/setupSlice';
import { setUiMode } from '../../store/uiSlice';
import { getLicenseChipInfo } from '../../services/engineMetadata';
import {
  installFooterStatus,
  installHeadline,
  isActiveInstallPhase,
  isInstallWorking,
} from '../../utils/catalogProgress';

const RUNTIME_LABELS: Record<string, string> = {
  native_piper_cli: 'Native C++ (No Python Required)',
  python_kokoro: 'Optional Kokoro Sidecar',
  python_sidecar: 'Optional Python Sidecar',
  isolated_python_sidecar: 'Optional Isolated Python Sidecar',
  onnx_runtime: 'ONNX Weights',
};

const MAX_SETUP_ROLE_LABELS: Record<string, string> = {
  tts: 'Primary TTS',
  asr: 'Transcription',
  vad: 'Voice activity',
  baseline: 'Piper fallback',
  extra: 'Extra capacity',
};

const installedSourceLabel = (source?: string): string | null => {
  switch (source) {
    case 'huggingface_cache':
      return 'HF cache';
    case 'runtime_cache':
      return 'ready locally';
    case 'system_models_dir':
      return 'system models';
    case 'catalog':
      return 'catalog';
    default:
      return null;
  }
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

/** Missing risk metadata is treated as unverified, matching the server serde default. */
const licenseRiskOf = (item: { license_risk?: LicenseRisk }): LicenseRisk =>
  item.license_risk ?? 'unknown';

const requiresLicenseAcknowledgment = (item: { license_risk?: LicenseRisk }): boolean =>
  licenseRiskOf(item) !== 'permissive';

const licenseRiskChipLabel = (risk: LicenseRisk, license?: string): string =>
  getLicenseChipInfo(risk, license).label;

const licenseRiskChipClasses = (risk: LicenseRisk, license?: string): string => {
  const tone = getLicenseChipInfo(risk, license).tone;
  if (tone === 'success') return 'vf-chip vf-chip-success';
  if (tone === 'danger') return 'vf-chip vf-tint-danger';
  return 'vf-chip vf-chip-amber';
};

const licenseRiskDescription = (risk: LicenseRisk, license?: string): string =>
  getLicenseChipInfo(risk, license).detail;

type RuntimeLicensedPrompt =
  | {
      kind: 'runtime-install';
      pkg: 'indicf5' | 'kitten';
      name: string;
      license: string;
      licenseUrl: string;
    }
  | {
      kind: 'runtime-start';
      backend: 'omnivoice' | 'indicf5';
      port: number;
      name: string;
      license: string;
      licenseUrl: string;
    };

const RUNTIME_LICENSE_NOTICES: Record<
  'omnivoice' | 'indicf5' | 'kitten',
  { name: string; license: string; licenseUrl: string }
> = {
  omnivoice: {
    name: 'OmniVoice (k2-fsa/OmniVoice)',
    license: 'CC-BY-NC (weights) / Apache-2.0 (code); non-commercial',
    licenseUrl: 'https://huggingface.co/k2-fsa/OmniVoice',
  },
  indicf5: {
    name: 'IndicF5 (Aditya02/IndicF5 community mirror)',
    license: 'Upstream AI4Bharat/IndicF5 is MIT (gated on Hugging Face). This ungated copy is hosted by a third-party community account.',
    licenseUrl: 'https://huggingface.co/Aditya02/IndicF5',
  },
  kitten: {
    name: 'KittenTTS 2 (KittenML)',
    license: 'Stellon Labs Community License (weights)',
    licenseUrl: 'https://huggingface.co/KittenML/kitten-tts-2',
  },
};

type LicensePrompt =
  | { kind: 'model'; model: CatalogItem }
  | { kind: 'include-restricted'; ids: string[]; models: CatalogItem[] }
  | { kind: 'max-setup-install'; models: CatalogItem[] }
  | RuntimeLicensedPrompt;

export const ModelCatalog: React.FC = () => {
  const dispatch = useAppDispatch();
  const uiMode = useAppSelector((s) => s.ui.uiMode);
  const isSimpleMode = uiMode === 'simple';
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
  const [maxSetupPlan, setMaxSetupPlan] = useState<MaxSetupPlan | null>(null);
  const [maxSetupBusy, setMaxSetupBusy] = useState(false);
  const maxSetupAutoResumedRef = useRef(false);
  const [maxSetupExpanded, setMaxSetupExpanded] = useState(true);
  const [maxSetupIncludeRestricted, setMaxSetupIncludeRestricted] = useState(false);
  const [maxSetupAcknowledged, setMaxSetupAcknowledged] = useState(false);
  const [licensePrompt, setLicensePrompt] = useState<LicensePrompt | null>(null);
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

  const fetchMaxSetup = async (acknowledgeLicense: boolean = false) => {
    try {
      const plan = await api.getMaxSetupPlan(
        acknowledgeLicense ? { acknowledgeLicense: true } : undefined
      );
      if (!unmountedRef.current) {
        setMaxSetupPlan(plan);
        setMaxSetupAcknowledged(acknowledgeLicense);
      }
    } catch {
      // Older server or offline: simply hide the max-setup card.
      if (!unmountedRef.current) {
        setMaxSetupPlan(null);
        setMaxSetupAcknowledged(false);
      }
    }
  };

  useEffect(() => {
    fetchModels();
  }, [filterType, installedOnly]);

  useEffect(() => {
    fetchRuntimes();
    fetchMaxSetup(false);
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

  const runInstallRuntime = async (
    pkg: 'kokoro' | 'piper' | 'whisper' | 'chatterbox' | 'kitten' | 'canto' | 'indicf5' | 'demucs' | 'pocket',
    acknowledgeLicense: boolean
  ) => {
    setRuntimeBusy(`install-${pkg}`);
    setMessage(null);
    try {
      const res =
        pkg === 'piper'
          ? await api.installNativeRuntime('piper')
          : await api.installRuntimePackage(pkg, { acknowledgeLicense });
      setMessage({ text: res.message, type: 'success' });
      await fetchRuntimes();
    } catch (err: any) {
      setMessage({ text: err?.message || `Failed to install '${pkg}' runtime`, type: 'error' });
    } finally {
      setRuntimeBusy(null);
    }
  };

  const handleInstallRuntime = (
    pkg: 'kokoro' | 'piper' | 'whisper' | 'chatterbox' | 'kitten' | 'canto' | 'indicf5' | 'demucs' | 'pocket'
  ) => {
    if (pkg === 'indicf5' || pkg === 'kitten') {
      const notice = RUNTIME_LICENSE_NOTICES[pkg];
      setLicensePrompt({ kind: 'runtime-install', pkg, ...notice });
      return;
    }
    void runInstallRuntime(pkg, false);
  };

  const runStartSidecar = async (
    backend: 'auto' | 'omnivoice' | 'indicf5' | 'kokoro' | 'pocket',
    port: number,
    acknowledgeLicense: boolean
  ) => {
    setRuntimeBusy(`start-${backend}`);
    setMessage({
      text: `Starting neural sidecar (${backend}) on :${port} — initializing runtime…`,
      type: 'info',
    });
    try {
      const res = await api.startSidecar(backend, port, { acknowledgeLicense });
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

  const handleStartSidecar = (
    backend: 'auto' | 'omnivoice' | 'indicf5' | 'kokoro' | 'pocket',
    port: number
  ) => {
    if (backend === 'omnivoice' || backend === 'indicf5') {
      const notice = RUNTIME_LICENSE_NOTICES[backend];
      setLicensePrompt({ kind: 'runtime-start', backend, port, ...notice });
      return;
    }
    void runStartSidecar(backend, port, false);
  };

  /**
   * Poll the server until the install leaves the "working" phases. The download
   * itself runs server-side, so navigating away or closing the panel cannot kill
   * it — only the progress display stops updating.
   */
  const trackInstall = async (id: string) => {
    cancelledPollsRef.current.delete(id);
    let missingPolls = 0;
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
        // After a server restart the in-memory record is gone. Stop polling
        // instead of spinning forever, and clear the busy button.
        missingPolls += 1;
        if (missingPolls >= 5) {
          setInstallingId((current) => (current === id ? null : current));
          setMessage({
            text: `Lost track of install '${id}' (the server may have restarted). Refresh the catalog to check whether it finished.`,
            type: 'error',
          });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1200));
        continue;
      }
      missingPolls = 0;
      setInstallProgress((prev) => ({ ...prev, [id]: progress as InstallProgress }));
      if (progress.phase === 'installed') {
        setInstallingId((current) => (current === id ? null : current));
        await fetchModels();
        await fetchMaxSetup(maxSetupIncludeRestricted);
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

  const runInstallMaxSetup = async (acknowledgeLicense: boolean) => {
    if (!maxSetupPlan || maxSetupBusy) return;
    setMaxSetupBusy(true);
    setMessage(null);
    try {
      const res = await api.installMaxSetup({
        background: true,
        acknowledgeLicense,
      });
      const queued = res.queued_model_ids || [];
      const inFlight = res.skipped_in_flight_ids || [];
      const skippedRestricted = res.skipped_restricted_ids || [];
      if (res.progress && res.progress.length > 0) {
        setInstallProgress((prev) => {
          const next = { ...prev };
          for (const entry of res.progress) next[entry.model_id] = entry;
          return next;
        });
      }
      const tracked = [...queued, ...inFlight];
      if (tracked.length === 0) {
        await fetchModels();
        await fetchMaxSetup(acknowledgeLicense);
        setMessage({
          text:
            skippedRestricted.length > 0
              ? `Max setup is complete for acknowledged models; ${skippedRestricted.length} restricted model${skippedRestricted.length === 1 ? '' : 's'} remain excluded.`
              : res.skipped_installed_ids.length > 0
                ? 'Max setup is already complete — all recommended models are installed.'
                : 'Nothing left to install for this hardware tier.',
          type: 'success',
        });
        return;
      }
      let failures: string[] = [];
      const missingPolls = new Map<string, number>();
      for (;;) {
        if (unmountedRef.current) return;
        await new Promise((resolve) => setTimeout(resolve, 900));
        if (unmountedRef.current) return;
        const installs = await api.listInstalls();
        if (unmountedRef.current) return;
        const byId = new Map(installs.map((entry) => [entry.model_id, entry]));
        setInstallProgress((prev) => {
          const next = { ...prev };
          for (const id of tracked) {
            const entry = byId.get(id);
            if (entry) next[id] = entry;
          }
          return next;
        });
        failures = [];
        let pending = false;
        for (const id of tracked) {
          const entry = byId.get(id);
          if (!entry) {
            // A model can drop out of the in-memory registry if the server
            // restarts mid-run. Do not hang the max-setup loop forever.
            const misses = (missingPolls.get(id) ?? 0) + 1;
            missingPolls.set(id, misses);
            if (misses >= 8) {
              failures.push(`${id}: install state unavailable`);
            } else {
              pending = true;
            }
            continue;
          }
          missingPolls.delete(id);
          if (entry.phase === 'failed') {
            failures.push(entry.message ? `${id}: ${entry.message}` : id);
          } else if (entry.phase !== 'installed') {
            pending = true;
          }
        }
        if (!pending) break;
      }
      await fetchModels();
      await fetchMaxSetup(acknowledgeLicense);
      if (failures.length > 0) {
        setMessage({
          text: `Max setup finished with ${failures.length} failed model${failures.length === 1 ? '' : 's'}: ${failures.join('; ')}`,
          type: 'error',
        });
      } else {
        const skipped = res.skipped_installed_ids.length;
        setMessage({
          text: `Max setup ready — installed ${queued.length} model${queued.length === 1 ? '' : 's'}${
            skipped > 0 ? `, kept ${skipped} already-installed model${skipped === 1 ? '' : 's'}` : ''
          }.`,
          type: 'success',
        });
      }
    } catch (err: any) {
      if (!unmountedRef.current) {
        setMessage({ text: err?.message || 'Max setup install failed', type: 'error' });
      }
    } finally {
      if (!unmountedRef.current) setMaxSetupBusy(false);
    }
  };

  const handleInstallMaxSetup = () => {
    if (!maxSetupPlan || maxSetupBusy) return;
    const restrictedInPlan = (maxSetupPlan.items || []).filter(requiresLicenseAcknowledgment);
    if (restrictedInPlan.length > 0 && !maxSetupAcknowledged) {
      setLicensePrompt({ kind: 'max-setup-install', models: restrictedInPlan });
      return;
    }
    void runInstallMaxSetup(maxSetupAcknowledged);
  };

  const requestIncludeRestrictedMaxSetup = async () => {
    const ids = maxSetupPlan?.skipped_restricted_ids || [];
    if (ids.length === 0) return;
    let matched = ids
      .map((id) => models.find((model) => model.id === id))
      .filter((model): model is CatalogItem => Boolean(model));
    if (matched.length < ids.length) {
      try {
        const fullCatalog = await api.getCatalogDetails();
        const byId = new Map(fullCatalog.models.map((model) => [model.id, model]));
        matched = ids
          .map((id) => byId.get(id))
          .filter((model): model is CatalogItem => Boolean(model));
      } catch {
        // Fall back to whatever the current filtered catalog can show.
      }
    }
    setLicensePrompt({ kind: 'include-restricted', ids, models: matched });
  };

  const handleExcludeRestrictedMaxSetup = async () => {
    if (maxSetupBusy) return;
    setMaxSetupIncludeRestricted(false);
    setMaxSetupAcknowledged(false);
    await fetchMaxSetup(false);
  };

  const runInstallModel = async (id: string, acknowledgeLicense: boolean) => {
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
      const res = await api.installModel(id, { background: true, acknowledgeLicense });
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

  const handleInstall = (id: string) => {
    const model = models.find((item) => item.id === id);
    if (model && requiresLicenseAcknowledgment(model)) {
      setLicensePrompt({ kind: 'model', model });
      return;
    }
    void runInstallModel(id, false);
  };

  const handleLicenseConfirm = async () => {
    const prompt = licensePrompt;
    if (!prompt) return;
    if (prompt.kind === 'model') {
      setLicensePrompt(null);
      await runInstallModel(prompt.model.id, true);
      return;
    }
    if (prompt.kind === 'runtime-install') {
      setLicensePrompt(null);
      await runInstallRuntime(prompt.pkg, true);
      return;
    }
    if (prompt.kind === 'runtime-start') {
      setLicensePrompt(null);
      await runStartSidecar(prompt.backend, prompt.port, true);
      return;
    }
    if (prompt.kind === 'include-restricted') {
      setLicensePrompt(null);
      setMaxSetupIncludeRestricted(true);
      setMessage({
        text: 'Loading max setup plan with restricted models included…',
        type: 'info',
      });
      try {
        const plan = await api.getMaxSetupPlan({ acknowledgeLicense: true });
        if (unmountedRef.current) return;
        setMaxSetupPlan(plan);
        setMaxSetupAcknowledged(true);
        setMessage(null);
      } catch (err: any) {
        if (unmountedRef.current) return;
        setMaxSetupIncludeRestricted(false);
        setMaxSetupAcknowledged(false);
        setMessage({
          text: err?.message || 'Failed to load the restricted-model max setup plan',
          type: 'error',
        });
      }
      return;
    }
    if (prompt.kind === 'max-setup-install') {
      setLicensePrompt(null);
      setMaxSetupAcknowledged(true);
      setMaxSetupIncludeRestricted(true);
      await runInstallMaxSetup(true);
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
        const active = installs.filter((entry) => isActiveInstallPhase(entry.phase));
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

  // Keep the max-setup button busy after a remount while a max-setup job that
  // this tab started is still running. A single manually-installed model that
  // happens to be in the plan must not hijack the max-setup state.
  useEffect(() => {
    if (maxSetupAutoResumedRef.current || maxSetupBusy || !maxSetupPlan) return;
    const planIds = new Set((maxSetupPlan.items || []).map((entry) => entry.id));
    const hasActivePlanInstall = Object.values(installProgress).some(
      (entry) => isInstallWorking(entry) && planIds.has(entry.model_id)
    );
    if (hasActivePlanInstall) {
      maxSetupAutoResumedRef.current = true;
      setMaxSetupBusy(true);
    }
  }, [maxSetupPlan, installProgress, maxSetupBusy]);

  useEffect(() => {
    if (!maxSetupBusy || !maxSetupAutoResumedRef.current) return;
    const stillWorking = Object.values(installProgress).some((entry) =>
      isInstallWorking(entry)
    );
    if (stillWorking) return;
    maxSetupAutoResumedRef.current = false;
    setMaxSetupBusy(false);
    void fetchModels();
    void fetchMaxSetup(maxSetupIncludeRestricted);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [maxSetupBusy, installProgress]);

  const handleUninstall = async (id: string) => {
    if (confirmUninstallId !== id) {
      setConfirmUninstallId(id);
      setMessage({ text: `Click uninstall again on '${id}' to confirm removing local weights.`, type: 'info' });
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
      await fetchMaxSetup(maxSetupIncludeRestricted);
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
  const skippedRestrictedIds = maxSetupPlan?.skipped_restricted_ids || [];
  const promptRestrictedIds =
    licensePrompt?.kind === 'include-restricted'
      ? licensePrompt.ids
      : licensePrompt?.kind === 'max-setup-install'
        ? licensePrompt.models.map((model) => model.id)
        : [];

  if (isSimpleMode) {
    const offlineReady = Boolean(runtimes?.piper_cli_available || runtimes?.kokoro_sidecar?.running);
    const cloningRunning = Boolean(runtimes?.neural_sidecar?.running);
    const cloningInstalled = Boolean(runtimes?.python_packages?.omnivoice);
    const cloningReady = cloningRunning || cloningInstalled;
    return (
      <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
        <ScreenHeader
          title="Voices & features"
          description="Pick what you want to use — no technical setup required."
        />

        <div className="max-w-[920px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 pb-32 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="p-4 rounded-lg bg-surface border border-line flex flex-col justify-between gap-4">
              <div className="space-y-2">
                <div className="w-9 h-9 rounded-md bg-elevated border border-line flex items-center justify-center text-brand">
                  <Cloud className="w-4 h-4" />
                </div>
                <h3 className="text-sm font-semibold text-content">Online voices</h3>
                <p className="text-xs text-content-secondary leading-relaxed">
                  130+ natural voices ready right away with no downloads. Uses internet when you generate speech.
                </p>
              </div>
              <div className="flex items-center gap-1.5 text-xs text-success font-medium">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>Ready now</span>
              </div>
            </div>

            <div className="p-4 rounded-lg bg-surface border border-line flex flex-col justify-between gap-4">
              <div className="space-y-2">
                <div className="w-9 h-9 rounded-md bg-elevated border border-line flex items-center justify-center text-content">
                  <HardDrive className="w-4 h-4" />
                </div>
                <h3 className="text-sm font-semibold text-content">Private offline voices</h3>
                <p className="text-xs text-content-secondary leading-relaxed">
                  Generate speech completely offline on your computer without sending text anywhere.
                </p>
              </div>
              {offlineReady ? (
                <div className="flex items-center gap-1.5 text-xs text-success font-medium">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>Ready offline</span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => dispatch(setWizardOpen(true))}
                  className="vf-btn vf-btn-primary h-8 w-full justify-center text-xs"
                >
                  Set up offline voices
                </button>
              )}
            </div>

            <div className="p-4 rounded-lg bg-surface border border-line flex flex-col justify-between gap-4">
              <div className="space-y-2">
                <div className="w-9 h-9 rounded-md bg-elevated border border-line flex items-center justify-center text-content">
                  <Mic className="w-4 h-4" />
                </div>
                <h3 className="text-sm font-semibold text-content">Voice cloning</h3>
                <p className="text-xs text-content-secondary leading-relaxed">
                  Clone a voice from a short recording or audio clip directly on your computer.
                </p>
              </div>
              {cloningReady ? (
                <div className="flex items-center gap-1.5 text-xs text-success font-medium">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>{cloningRunning ? 'Active' : 'Installed · starts on demand'}</span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => dispatch(setWizardOpen(true))}
                  className="vf-btn vf-btn-primary h-8 w-full justify-center text-xs"
                >
                  Set up cloning
                </button>
              )}
            </div>
          </div>

          <div className="p-3.5 rounded-lg bg-well border border-line flex flex-wrap items-center justify-between gap-3 text-xs text-content-secondary">
            <span>Want individual models, license details, or disk sizes? Switch to Pro mode anytime.</span>
            <button
              type="button"
              onClick={() => dispatch(setUiMode('studio'))}
              className="vf-btn h-7 px-3 text-2xs shrink-0"
            >
              Switch to Pro mode
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
      <ScreenHeader
        title="Model catalog"
        description="Open-weights speech engines, host fit, and local weights."
        actions={
          <button
            type="button"
            onClick={() => {
              void fetchModels();
              void fetchRuntimes();
              void fetchMaxSetup(maxSetupIncludeRestricted);
            }}
            disabled={loading}
            className="vf-btn"
          >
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
          const sidecar = runtimes.neural_sidecar;
          const sidecarReadyOnCpu = Boolean(
            sidecar.running &&
              sidecar.ready &&
              String(sidecar.device || '').toLowerCase() === 'cpu'
          );
          const sidecarCpuFallback = Boolean(
            sidecarReadyOnCpu && sidecar.device_fallback
          );
          const sidecarOnGpu = Boolean(
            sidecar.running &&
              sidecar.ready &&
              sidecar.device &&
              !['cpu', 'unknown'].includes(String(sidecar.device).toLowerCase())
          );
          const sidecarCpuOnlyOnCudaHost = Boolean(
            cudaGpu && sidecarReadyOnCpu && !sidecarCpuFallback
          );
          const sidecarPort = (() => {
            const rawUrl = sidecar.url;
            if (!rawUrl) return '9000';
            try {
              const parsed = new URL(rawUrl);
              return parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
            } catch {
              return '9000';
            }
          })();
          const cpuOnlyTorch = Boolean(
            cudaGpu &&
              runtimes.python_packages.torch &&
              !runtimes.python_packages.cuda_torch &&
              !sidecarOnGpu &&
              !sidecarReadyOnCpu &&
              !sidecarCpuFallback
          );
          const cpuRuntimeWarning =
            cpuOnlyTorch || sidecarCpuOnlyOnCudaHost || sidecarCpuFallback;
          return (
            <section className="vf-panel overflow-hidden text-xs">
              <div className="vf-panel-header">
                <div className="flex items-center gap-2 min-w-0">
                  <Terminal className="w-3.5 h-3.5 text-content-muted shrink-0" />
                  <span className="truncate">Local runtimes</span>
                  <span
                    className="text-2xs font-normal font-mono text-content-muted truncate hidden sm:inline"
                    title={runtimes.python_executable || undefined}
                  >
                    {!runtimes.python_executable
                      ? 'Python not detected'
                      : /voxforge[\\/]runtime/i.test(runtimes.python_executable)
                      ? 'Managed Python'
                      : 'System Python'}
                  </span>
                </div>
                <span className="text-2xs font-normal font-mono vf-tnum text-content-muted shrink-0">
                  {runtimes.installed_model_files.length === 0
                    ? 'No managed weight files'
                    : `${runtimes.installed_model_files.length} managed weight file${runtimes.installed_model_files.length === 1 ? '' : 's'}`}
                </span>
              </div>

              {cpuRuntimeWarning && (
                <div className="px-4 py-2.5 bg-elevated border-b border-line flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 text-content-secondary min-w-0">
                    <AlertTriangle className="w-3.5 h-3.5 text-caution shrink-0" />
                    <span>
                      {sidecarCpuFallback ? (
                        <>
                          <strong className="text-content font-medium">Neural sidecar fell back to CPU</strong> while {cudaGpu?.name} is present
                          {sidecar.device_fallback_reason ? ` — ${sidecar.device_fallback_reason}` : ''}. Short clips still work on CPU; restart the engine or re-run Runtime Setup to retry the GPU.
                        </>
                      ) : sidecarCpuOnlyOnCudaHost ? (
                        <>
                          <strong className="text-content font-medium">Neural sidecar running on CPU</strong> while {cudaGpu?.name} is present (PyTorch {sidecar.torch_version || 'CPU build'}) — restart the engine to retry the GPU, or re-run Runtime Setup if CUDA wheels are missing.
                        </>
                      ) : (
                        <>
                          <strong className="text-content font-medium">CPU-only PyTorch detected</strong> while {cudaGpu?.name} is present — sidecar inference runs ~10× slower until CUDA wheels are installed in the managed runtime.
                        </>
                      )}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => dispatch(setWizardOpen(true))}
                    className="vf-btn h-7 text-2xs shrink-0"
                  >
                    {sidecarCpuFallback ? 'Open Runtime Setup' : 'Enable GPU CUDA'}
                  </button>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-line">
                {/* OmniVoice */}
                <div className="p-3.5 flex flex-col justify-between gap-3 min-w-0">
                  <div className="min-w-0">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span className="font-medium text-content truncate">Neural cloning sidecar</span>
                      <span className="vf-status shrink-0">
                        <span
                          className={`vf-status-dot ${
                            runtimes.neural_sidecar.running && runtimes.neural_sidecar.ready
                              ? 'bg-success'
                              : runtimes.neural_sidecar.running && runtimes.neural_sidecar.error
                              ? 'bg-danger'
                              : runtimes.neural_sidecar.running || runtimes.python_packages.omnivoice
                              ? 'bg-caution'
                              : 'bg-content-muted'
                          }`}
                        />
                        <span className="font-mono vf-tnum">
                          {runtimes.neural_sidecar.running && runtimes.neural_sidecar.ready
                            ? `Running :${sidecarPort}`
                            : runtimes.neural_sidecar.running && runtimes.neural_sidecar.error
                            ? `Error :${sidecarPort}`
                            : runtimes.neural_sidecar.running
                            ? `Loading :${sidecarPort}`
                            : runtimes.python_packages.omnivoice
                            ? 'Stopped'
                            : 'Not installed'}
                        </span>
                      </span>
                    </div>
                    <p className="text-2xs text-content-muted mt-1.5 leading-relaxed">
                      600+ language cloning with OmniVoice, refinement presets, and Whisper transcription.
                      {runtimes.neural_sidecar.running && runtimes.neural_sidecar.ready && (
                        <span className="block font-mono text-content-secondary mt-1">
                          {runtimes.neural_sidecar.device
                            ? `Device: ${String(runtimes.neural_sidecar.device).toUpperCase()}${runtimes.neural_sidecar.device_fallback ? ' (fallback)' : ''}`
                            : 'Device: unknown'}
                          {runtimes.neural_sidecar.device_name
                            ? ` · ${runtimes.neural_sidecar.device_name}`
                            : ''}
                          {runtimes.neural_sidecar.torch_version
                            ? ` · PyTorch ${runtimes.neural_sidecar.torch_version}`
                            : ''}
                          {runtimes.neural_sidecar.device_fallback
                            ? ' · GPU load failed'
                            : runtimes.neural_sidecar.cuda_available === true
                            ? ' · CUDA available'
                            : runtimes.neural_sidecar.cuda_available === false
                            ? ' · CPU-only'
                            : ''}
                        </span>
                      )}
                    </p>
                    {runtimes.neural_sidecar.running &&
                      !runtimes.neural_sidecar.ready &&
                      runtimes.neural_sidecar.error && (
                        <p className="text-2xs text-danger mt-1.5 leading-snug">
                          {runtimes.neural_sidecar.error.toLowerCase().includes('model.safetensors') ||
                          runtimes.neural_sidecar.error.toLowerCase().includes('pytorch_model.bin')
                            ? 'Cached model weights are incomplete or empty — restart the sidecar to repair and re-download.'
                            : runtimes.neural_sidecar.error}
                        </p>
                      )}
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
                        title="Install PyTorch audio deps for the inline Aditya02/IndicF5 runtime (no mirror code)"
                      >
                        {runtimeBusy === 'install-indicf5' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                        <span>IndicF5</span>
                      </button>
                    )}
                    {!runtimes.neural_sidecar.running && runtimes.python_packages.pocket && (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleStartSidecar('pocket', 9000)}
                        className="vf-btn h-7 text-2xs"
                        title="Start Kyutai Pocket TTS (CPU-first, preset voices; cloning with gated weights)"
                      >
                        {runtimeBusy === 'start-pocket' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                        <span>Start Pocket TTS</span>
                      </button>
                    )}
                    {!runtimes.python_packages.pocket && runtimes.python_available && (
                      <button
                        type="button"
                        disabled={runtimeBusy !== null}
                        onClick={() => handleInstallRuntime('pocket')}
                        className="vf-btn h-7 text-2xs"
                        title="Install optional Pocket TTS 4.0.1 (CPU-first English voices, ~219 MB)"
                      >
                        {runtimeBusy === 'install-pocket' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                        <span>+ Pocket TTS (extra)</span>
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
                      <span className="font-medium text-content truncate">Kokoro-82M (fast English)</span>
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
                      Native ONNX runtime for local .onnx voices; no Python required.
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

        {/* Compact Host Capability Strip */}
        {hostHardware && (
          <section className="vf-panel px-3.5 py-2.5 space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs font-mono vf-tnum text-content-secondary">
              <span className="text-content font-semibold truncate">{hostHardware.cpu_brand} ({hostHardware.cpu_logical_threads} threads)</span>
              <span>{(hostHardware.total_memory_mb / 1024).toFixed(1)} GB RAM</span>
              <span className="truncate">
                {hostHardware.gpus.length > 0
                  ? `${hostHardware.gpus[0].name} (${(hostHardware.gpus[0].vram_mb / 1024).toFixed(1)} GB VRAM)`
                  : 'CPU-only'}
              </span>
              <span className="vf-chip ml-auto">{hostHardware.assigned_tier.replace(/_/g, ' ').replace(/TIER(\d)/i, 'TIER $1')}</span>
            </div>
            <p className="text-2xs text-content-muted leading-snug">
              {(() => {
                const hasAccelGpu = hostHardware.gpus.some((g) => g.has_cuda || g.has_mps);
                if (!hasAccelGpu) {
                  return 'CPU host: Kokoro-82M (EN/CJK), Pocket TTS (fast English), and Piper Medium provide highest natural clarity; neural cloning needs a sidecar (OmniVoice etc.) or explicit non-neural Tone Match.';
                }
                const gpuLabel =
                  hostHardware.gpus.find((g) => g.has_cuda || g.has_mps)?.name || 'GPU';
                if (!runtimes) {
                  return `${gpuLabel} detected; checking the active Python runtime for CUDA support.`;
                }
                const sidecar = runtimes.neural_sidecar;
                const sidecarReady = sidecar.running && sidecar.ready;
                const sidecarDevice = String(sidecar.device || '').toLowerCase();
                const sidecarOnGpu =
                  sidecarReady && Boolean(sidecarDevice) && !['cpu', 'unknown'].includes(sidecarDevice);
                if (sidecarOnGpu) {
                  return 'GPU acceleration ready in the active runtime: OmniVoice 600+ (FP16, CC-BY-NC acknowledgment required), explicit opt-in IndicF5, and Kokoro-82M deliver strong cloning/synthesis options.';
                }
                if (sidecarReady && sidecarDevice === 'cpu') {
                  if (sidecar.device_fallback) {
                    const reason = String(sidecar.device_fallback_reason || '').trim();
                    return `Host GPU detected, but the neural sidecar fell back to CPU${reason ? ` (${reason})` : ''}. Restart the engine or re-run Runtime Setup; CPU inference is ~10× slower.`;
                  }
                  const cudaInstalledButInactive =
                    runtimes.python_packages.cuda_torch ||
                    sidecar.cuda_available === true ||
                    Boolean(sidecar.torch_version && !/\+cpu\b/i.test(sidecar.torch_version));
                  if (cudaInstalledButInactive) {
                    return 'Host GPU detected and CUDA PyTorch is installed, but the neural sidecar is currently running on CPU. Restart the engine to retry GPU acceleration.';
                  }
                  return 'Host GPU detected, but the neural sidecar is running on CPU with CPU-only PyTorch. Re-run Runtime Setup so Full Voice Cloning uses the isolated CUDA environment.';
                }
                if (
                  runtimes.python_packages.torch &&
                  !runtimes.python_packages.cuda_torch
                ) {
                  return 'Host GPU detected, but the active Python runtime uses CPU-only PyTorch. Re-run Runtime Setup so Full Voice Cloning uses the isolated CUDA environment.';
                }
                if (runtimes.python_packages.cuda_torch) {
                  return 'CUDA-enabled PyTorch is installed; start the neural sidecar to use GPU acceleration for cloning.';
                }
                return 'Host GPU detected, but no PyTorch runtime was found. Run Runtime Setup (Full Voice Cloning) to install the isolated CUDA sidecar environment.';
              })()}
            </p>
          </section>
        )}

        {/* Tier-aware one-click max setup */}
        {maxSetupPlan && (
          <section className="vf-panel overflow-hidden" aria-label="Max setup recommendation" data-testid="max-setup-card">
            <div className="px-3.5 py-3 flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Layers className="w-3.5 h-3.5 text-brand shrink-0" />
                  <h2 className="text-xs font-semibold text-content">Max setup</h2>
                  <span className="vf-chip font-mono text-2xs">{maxSetupPlan.tier_label}</span>
                  {maxSetupIncludeRestricted && (
                    <span className="vf-chip vf-chip-amber text-2xs">Restricted licenses included</span>
                  )}
                  <span className="text-2xs font-mono vf-tnum text-content-muted">
                    {maxSetupPlan.installed_count}/{maxSetupPlan.items.length} installed
                  </span>
                </div>
                <p className="text-2xs text-content-secondary leading-relaxed">{maxSetupPlan.summary}</p>
                {runtimes?.neural_sidecar.running &&
                  runtimes.neural_sidecar.ready &&
                  String(runtimes.neural_sidecar.backend || '').toLowerCase() === 'omnivoice' && (
                    <p className="text-2xs text-success leading-relaxed flex items-start gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>
                        OmniVoice (600+ languages) is already active on your computer — models below are optional extras.
                      </span>
                    </p>
                  )}
                <p className="text-2xs text-content-muted leading-relaxed">
                  One click installs every missing model tuned for this tier. Models already installed anywhere on this PC are kept and never downloaded again.
                </p>
                {skippedRestrictedIds.length > 0 && !maxSetupIncludeRestricted && (
                  <p className="text-2xs text-caution leading-relaxed flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>
                      Restricted or unverified-license models are excluded by default. Review their terms and acknowledge them to include them in this plan.
                    </span>
                  </p>
                )}
                {maxSetupIncludeRestricted && (
                  <p className="text-2xs text-content-secondary leading-relaxed">
                    Restricted-license models are included after your acknowledgment. Verify each upstream license before use.
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {skippedRestrictedIds.length > 0 && !maxSetupIncludeRestricted && (
                  <button
                    type="button"
                    onClick={() => void requestIncludeRestrictedMaxSetup()}
                    className="vf-btn h-7 px-2 text-2xs inline-flex items-center gap-1"
                    title="Review restricted-license models before including them"
                    data-testid="max-setup-include-restricted"
                  >
                    <AlertTriangle className="w-3 h-3 text-caution" />
                    <span>Include {skippedRestrictedIds.length} restricted</span>
                  </button>
                )}
                {maxSetupIncludeRestricted && (
                  <button
                    type="button"
                    onClick={() => void handleExcludeRestrictedMaxSetup()}
                    disabled={maxSetupBusy}
                    className="vf-btn-quiet h-7 px-2 text-2xs inline-flex items-center gap-1 rounded-md"
                    title="Return to the permissive-only max setup plan"
                    data-testid="max-setup-exclude-restricted"
                  >
                    <span>Permissive only</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setMaxSetupExpanded((value) => !value)}
                  className="vf-btn-quiet h-7 px-2 text-2xs inline-flex items-center gap-1 rounded-md"
                  aria-expanded={maxSetupExpanded}
                >
                  <span>{maxSetupExpanded ? 'Hide plan' : `Show ${maxSetupPlan.items.length} models`}</span>
                  {maxSetupExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                </button>
                <button
                  type="button"
                  onClick={handleInstallMaxSetup}
                  disabled={maxSetupBusy || maxSetupPlan.missing_count === 0}
                  className={`vf-btn h-7 px-2.5 text-2xs ${
                    maxSetupPlan.missing_count > 0 && !maxSetupBusy ? 'vf-btn-primary' : ''
                  }`}
                  data-testid="max-setup-install"
                >
                  {maxSetupBusy ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : maxSetupPlan.missing_count === 0 ? (
                    <CheckCircle2 className="w-3 h-3" />
                  ) : (
                    <Download className="w-3 h-3" />
                  )}
                  <span>
                    {maxSetupBusy
                      ? 'Installing max setup…'
                      : maxSetupPlan.missing_count === 0
                        ? 'Max setup installed'
                        : maxSetupPlan.installed_count > 0
                          ? `Install remaining ${maxSetupPlan.missing_count} · ${formatBytes(maxSetupPlan.missing_bytes)}`
                          : `Install max setup · ${formatBytes(maxSetupPlan.missing_bytes)}`}
                  </span>
                </button>
              </div>
            </div>
            {maxSetupExpanded && maxSetupPlan.items.length > 0 && (
              <div className="border-t border-line divide-y divide-line bg-ink-900/30">
                {maxSetupPlan.items.map((entry) => {
                  const isInstalled = entry.status?.toLowerCase() === 'installed';
                  const progress = installProgress[entry.id];
                  const isWorking = isInstallWorking(progress);
                  const isFailed = progress?.phase === 'failed';
                  const sourceLabel = installedSourceLabel(entry.installed_source);
                  return (
                    <div
                      key={entry.id}
                      className="px-3.5 py-2 flex items-center gap-3 text-2xs"
                      data-testid={`max-setup-item-${entry.id}`}
                    >
                      <span
                        className={`vf-status-dot shrink-0 ${
                          isInstalled
                            ? 'bg-success'
                            : isFailed
                              ? 'bg-danger'
                              : isWorking
                                ? 'bg-brand animate-pulse'
                                : 'bg-content-muted'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-content font-medium truncate">{entry.name}</span>
                          <span className="vf-chip shrink-0 hidden sm:inline">
                            {MAX_SETUP_ROLE_LABELS[entry.role] || entry.role}
                          </span>
                          {requiresLicenseAcknowledgment(entry) && (
                            <span
                              className={`${licenseRiskChipClasses(licenseRiskOf(entry), entry.license)} shrink-0`}
                              title={entry.license || 'No license declared'}
                            >
                              {licenseRiskChipLabel(licenseRiskOf(entry), entry.license)}
                            </span>
                          )}
                        </div>
                        <div className="text-content-muted truncate font-mono mt-0.5" title={entry.reason}>
                          {entry.reason}
                        </div>
                      </div>
                      <div className="text-right shrink-0 font-mono vf-tnum">
                        {isInstalled ? (
                          <span className="text-success inline-flex items-center gap-1">
                            <Check className="w-3 h-3" />
                            <span>Installed{sourceLabel ? ` · ${sourceLabel}` : ''}</span>
                          </span>
                        ) : isFailed ? (
                          <span className="text-danger">Failed</span>
                        ) : isWorking && progress ? (
                          <span className="text-content-secondary" title={progress.message || undefined}>
                            {progress.phase === 'queued'
                              ? 'Queued'
                              : progress.phase === 'assembling'
                                ? 'Assembling'
                                : progress.phase === 'verifying'
                                  ? 'Verifying'
                                  : progress.percent != null
                                    ? `${Math.round(progress.percent)}%`
                                    : 'Downloading'}
                          </span>
                        ) : (
                          <span className="text-content-muted">{formatBytes(entry.size_bytes)}</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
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
            <StudioSelect
              aria-label="Filter models by language"
              size="sm"
              searchable={false}
              value={filterLang}
              onChange={setFilterLang}
              className="w-40"
              options={[
                { value: 'all', label: 'Language: All' },
                { value: 'multilingual', label: 'Multilingual (*)' },
                { value: 'indic', label: 'Indic (ml/hi/ta/te/kn)' },
                { value: 'en', label: 'English (en)' },
                { value: 'zh', label: 'Chinese / Cantonese' },
                { value: 'european', label: 'European (es/fr/de)' },
                { value: 'ja', label: 'Japanese (ja)' },
              ]}
            />

            <StudioSelect
              aria-label="Filter models by quality tier"
              size="sm"
              searchable={false}
              value={filterQuality}
              onChange={(v) => setFilterQuality(v as 'all' | 'studio' | 'compact')}
              className="w-44"
              options={[
                { value: 'all', label: 'Quality: All' },
                { value: 'studio', label: 'Studio & high' },
                { value: 'compact', label: 'Compact / edge' },
              ]}
            />

            <StudioSelect
              aria-label="Sort models"
              size="sm"
              searchable={false}
              value={sortBy}
              onChange={(v) => setSortBy(v as any)}
              className="w-48"
              options={[
                { value: 'max_quality', label: 'Sort: Max quality + fit' },
                { value: 'best_fit', label: 'Sort: Hardware fit' },
                { value: 'quality_rank', label: 'Sort: Acoustic fidelity' },
                { value: 'lightest', label: 'Sort: Smallest footprint' },
                { value: 'name_az', label: 'Sort: Name (A-Z)' },
              ]}
            />

            <StudioSwitch
              size="sm"
              checked={bestFitOnly}
              onChange={setBestFitOnly}
              label="Hardware compatible"
            />

            <StudioSwitch
              size="sm"
              checked={installedOnly}
              onChange={setInstalledOnly}
              label="Installed only"
            />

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
                const isWorking = isInstallWorking(progress);
                const isExpanded = expandedIds.has(model.id);
                const sizeMb = Math.round(model.size_bytes / (1024 * 1024));
                const fit = model.system_fit;
                const vramRecommended = (model.min_vram_mb ?? 0) > 0
                  ? `${((model.min_vram_mb ?? 0) / 1024).toFixed(1)} GB VRAM`
                  : 'CPU ready';
                const quality = qualityLabel(model.quality_tier);
                const risk = licenseRiskOf(model);
                const needsLicenseAck = requiresLicenseAcknowledgment(model);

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
                          <span
                            className={`${licenseRiskChipClasses(risk, model.license)} shrink-0`}
                            title={`${licenseRiskDescription(risk, model.license)}${model.license ? ` — ${model.license}` : ''}`}
                          >
                            {licenseRiskChipLabel(risk, model.license)}
                          </span>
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
                          <div className="flex flex-col items-start md:items-end gap-0.5 max-w-full min-w-0 w-full md:w-auto">
                            <div className="flex items-center gap-2 max-w-full">
                              <span className="vf-status text-content-secondary">
                                <span className="vf-status-dot bg-success" />
                                <span>Installed</span>
                              </span>
                              {model.installed_source && model.installed_source !== 'catalog' ? (
                                <span
                                  className="inline-flex items-center gap-1 text-2xs font-mono text-content-muted"
                                  title={`Detected in ${installedSourceLabel(model.installed_source) || model.installed_source}; managed outside the catalog and left untouched by uninstall.`}
                                >
                                  <Lock className="w-3 h-3" />
                                  <span>{installedSourceLabel(model.installed_source) || model.installed_source}</span>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => handleUninstall(model.id)}
                                  className={`px-2 py-1 rounded text-2xs font-mono transition-colors shrink-0 inline-flex items-center gap-1 ${
                                    confirmUninstallId === model.id
                                      ? 'vf-tint-danger font-semibold'
                                      : 'text-content-muted hover:text-danger hover:bg-elevated'
                                  }`}
                                  title={confirmUninstallId === model.id ? 'Click again to confirm uninstall' : 'Uninstall local weights'}
                                  aria-label="Uninstall model"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  {confirmUninstallId === model.id && <span>Confirm</span>}
                                </button>
                              )}
                            </div>
                            {model.local_path && (
                              <span
                                className="text-2xs font-mono text-content-muted truncate max-w-[260px]"
                                title={model.local_path}
                              >
                                {model.local_path}
                              </span>
                            )}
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
                                {installHeadline(progress, formatBytes)}
                              </span>
                              <span className="text-content">
                                {progress.percent != null ? `${Math.round(progress.percent)}%` : '…'}
                              </span>
                            </div>
                            {progress.message && (
                              <div
                                className="text-2xs font-mono text-content-muted truncate"
                                title={progress.message}
                              >
                                {progress.message}
                              </div>
                            )}
                            <div className="w-full h-1 rounded-full bg-elevated overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-[width] duration-500 ease-out ${
                                  progress.phase === 'verifying' || progress.phase === 'assembling'
                                    ? 'bg-content-secondary animate-pulse'
                                    : 'bg-brand'
                                }`}
                                style={{ width: `${Math.max(4, progress.percent ?? 4)}%` }}
                              />
                            </div>
                            <div className="flex items-center justify-between text-2xs font-mono text-content-muted">
                              <span>{installFooterStatus(progress, formatBytes)}</span>
                              <span>
                                {progress.phase === 'downloading' &&
                                progress.stalled !== true &&
                                progress.eta_secs != null
                                  ? `${formatEta(progress.eta_secs)} left`
                                  : ''}
                              </span>
                            </div>
                          </div>
                        ) : (
                          <button
                            onClick={() => handleInstall(model.id)}
                            disabled={isInstalling}
                            className="vf-btn h-7 px-2.5 text-2xs"
                            title={
                              needsLicenseAck
                                ? 'Requires explicit acknowledgment of upstream license terms'
                                : undefined
                            }
                          >
                            {isInstalling ? (
                              <>
                                <RefreshCw className="w-3 h-3 animate-spin" />
                                <span>Starting…</span>
                              </>
                            ) : (
                              <>
                                {needsLicenseAck ? (
                                  <AlertTriangle className="w-3 h-3 text-caution" />
                                ) : (
                                  <Download className="w-3 h-3" />
                                )}
                                <span>{needsLicenseAck ? 'Accept license' : 'Install'}</span>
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

      <ConsentModal
        open={licensePrompt !== null}
        eyebrow="License acknowledgment required"
        title={
          licensePrompt?.kind === 'model'
            ? `Install ${licensePrompt.model.name}?`
            : licensePrompt?.kind === 'runtime-install'
              ? `Install ${licensePrompt.name} runtime?`
              : licensePrompt?.kind === 'runtime-start'
                ? `Start ${licensePrompt.name} sidecar?`
                : licensePrompt?.kind === 'include-restricted'
                  ? 'Include restricted models?'
                  : 'Review restricted models before installing'
        }
        icon={<AlertTriangle className="w-4 h-4" />}
        confirmLabel={
          licensePrompt?.kind === 'model'
            ? 'Acknowledge & install'
            : licensePrompt?.kind === 'runtime-install'
              ? 'Acknowledge & install runtime'
              : licensePrompt?.kind === 'runtime-start'
                ? 'Acknowledge & start sidecar'
                : licensePrompt?.kind === 'include-restricted'
                  ? 'Acknowledge & include'
                  : 'Acknowledge & install max setup'
        }
        checkboxLabel="I have reviewed the upstream license and terms for these models, and I understand restricted or unverified-license weights may be non-commercial or require separate permission."
        onClose={() => setLicensePrompt(null)}
        onConfirm={() => void handleLicenseConfirm()}
        testId="license-consent-modal"
      >
        {licensePrompt?.kind === 'model' && (
          <div className="space-y-2.5">
            <p>
              <span className="font-semibold text-content">{licensePrompt.model.name}</span>{' '}
              is classified as{' '}
              <span className="text-caution font-semibold">
                {licenseRiskDescription(licenseRiskOf(licensePrompt.model), licensePrompt.model.license)}
              </span>
              .
            </p>
            <div className="rounded-md bg-well border border-line p-2.5 font-mono text-2xs space-y-1">
              <div>
                <span className="text-content-muted">Model ID: </span>
                <span className="text-content">{licensePrompt.model.id}</span>
              </div>
              <div>
                <span className="text-content-muted">Upstream license: </span>
                <span className="text-content">
                  {licensePrompt.model.license || 'No license declared upstream'}
                </span>
              </div>
            </div>
            <p>
              VoxForge does not bundle these weights. Downloading them is your explicit
              action, and your use of the weights remains governed by the upstream terms.
              If commercial use matters, confirm the upstream license allows it before
              installing.
            </p>
            {licensePrompt.model.license_url && (
              <a
                href={licensePrompt.model.license_url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                  if (isTauriRuntime()) {
                    event.preventDefault();
                    void openExternalUrl(licensePrompt.model.license_url!);
                  }
                }}
                className="inline-flex items-center gap-1.5 text-content underline underline-offset-2 hover:text-caution"
              >
                <ExternalLink className="w-3 h-3" />
                <span>Read upstream license terms</span>
              </a>
            )}
          </div>
        )}
        {licensePrompt &&
          (licensePrompt.kind === 'runtime-install' || licensePrompt.kind === 'runtime-start') && (
            <div className="space-y-2.5">
              <p>
                <span className="font-semibold text-content">{licensePrompt.name}</span> is
                classified as restricted or unverified: {licensePrompt.license}.
              </p>
              <p>
                VoxForge does not bundle these artifacts. Continuing may download upstream
                packages or weights that are non-commercial or governed by separate terms. If
                commercial use matters, confirm the upstream license allows it before proceeding.
              </p>
              <a
                href={licensePrompt.licenseUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-content underline underline-offset-2 hover:text-caution"
              >
                <ExternalLink className="w-3 h-3" />
                <span>Read upstream license terms</span>
              </a>
            </div>
          )}
        {licensePrompt &&
          licensePrompt.kind !== 'model' &&
          licensePrompt.kind !== 'runtime-install' &&
          licensePrompt.kind !== 'runtime-start' && (
          <div className="space-y-2.5">
            <p>
              These models are excluded from the default max setup plan because their
              upstream license is restricted, non-commercial, conditional, or not
              declared:
            </p>
            <ul className="rounded-md bg-well border border-line divide-y divide-line text-2xs">
              {licensePrompt.models.map((model) => (
                <li key={model.id} className="px-2.5 py-2 flex flex-col gap-0.5">
                  <span className="text-content font-medium">{model.name}</span>
                  <span className="font-mono text-content-muted">
                    {model.id} · {model.license || 'No license declared upstream'} ·{' '}
                    {licenseRiskChipLabel(licenseRiskOf(model), model.license)}
                  </span>
                </li>
              ))}
              {licensePrompt.models.length < promptRestrictedIds.length && (
                <li className="px-2.5 py-2 font-mono text-content-muted">
                  +{promptRestrictedIds.length - licensePrompt.models.length} more not loaded in
                  the current catalog filter
                </li>
              )}
            </ul>
            <p>
              VoxForge will only download these weights after this explicit acknowledgment.
              Verify each upstream license before use, especially for commercial projects.
            </p>
          </div>
        )}
      </ConsentModal>
    </div>
  );
};
