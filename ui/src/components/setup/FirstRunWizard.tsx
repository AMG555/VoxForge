import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  FolderOpen,
  Globe,
  HardDrive,
  Loader2,
  Search,
  Terminal,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { extractApiError, getApiBaseUrl, getServerToken, setApiBaseUrl } from '../../services/api';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { StudioSwitch } from '../common/StudioControls';
import {
  isTauriRuntime,
  pickPythonExecutableDialog,
  pickRuntimeDirectoryDialog,
} from '../../services/desktopBridge';
import { useAppDispatch, useAppSelector } from '../../store';
import {
  useCancelSetupInstallMutation,
  useGetInstallProgressQuery,
  useGetSetupStatusQuery,
  useInstallNativePiperMutation,
  useProbePythonMutation,
  useSaveSetupConfigMutation,
  useStartSetupInstallMutation,
  useTestRemoteServerMutation,
} from '../../store/setupApi';
import {
  setCustomPythonDraft,
  setDetailsExpanded,
  setOptionsExpanded,
  setRemoteExpanded,
  setRemoteUrlDraft,
  setRuntimeDirDraft,
  setSelectedProfile,
  setTelemetryOptIn,
  setWizardOpen,
} from '../../store/setupSlice';

function formatGb(bytes: number): string {
  if (!bytes || bytes <= 0) return 'Unknown';
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

export const FirstRunWizard: React.FC = () => {
  const dispatch = useAppDispatch();
  const {
    isWizardOpen,
    selectedProfile,
    runtimeDirDraft,
    customPythonDraft,
    optionsExpanded,
    detailsExpanded,
    remoteExpanded,
    remoteUrlDraft,
    telemetryOptIn,
  } = useAppSelector((s) => s.setup);

  const { data: status, refetch: refetchStatus } = useGetSetupStatusQuery();
  const [saveConfig, { isLoading: isSavingConfig }] = useSaveSetupConfigMutation();
  const [startInstall, { isLoading: isStartingInstall }] = useStartSetupInstallMutation();
  const [cancelInstall, { isLoading: isCancelling }] = useCancelSetupInstallMutation();
  const [installNativePiper, { isLoading: isInstallingPiper }] = useInstallNativePiperMutation();
  const [probePython, { isLoading: isProbingPython }] = useProbePythonMutation();
  const [testRemote, { isLoading: isTestingRemote }] = useTestRemoteServerMutation();

  const [isEditingPath, setIsEditingPath] = useState(false);
  const [showInstalledPath, setShowInstalledPath] = useState(false);
  const [nativePiperMsg, setNativePiperMsg] = useState<string | null>(null);
  const [pythonProbeMsg, setPythonProbeMsg] = useState<string | null>(null);
  const [remoteTestResult, setRemoteTestResult] = useState<{
    reachable: boolean;
    message: string;
  } | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [licenseAcknowledged, setLicenseAcknowledged] = useState(false);
  const [hasTrackedJob, setHasTrackedJob] = useState(false);
  const [trackedJobId, setTrackedJobId] = useState<string | null>(null);
  const [progressDismissed, setProgressDismissed] = useState(false);
  const dismissRef = useRef<() => void>(() => {});
  const dialogRef = useDialogFocus<HTMLDivElement>(isWizardOpen);
  const { data: progress } = useGetInstallProgressQuery(undefined, {
    skip: !isWizardOpen,
    pollingInterval: hasTrackedJob ? 800 : 2500,
  });

  useEffect(() => {
    if (!status) return;
    if (!runtimeDirDraft && status.config.runtime_dir) {
      dispatch(setRuntimeDirDraft(status.config.runtime_dir));
    }
    if (!customPythonDraft && status.config.custom_python) {
      dispatch(setCustomPythonDraft(status.config.custom_python));
    }
  }, [status, runtimeDirDraft, customPythonDraft, dispatch]);

  useEffect(() => {
    if (progress?.status === 'running') {
      setHasTrackedJob(true);
    } else if (
      hasTrackedJob &&
      (progress?.status === 'completed' ||
        progress?.status === 'failed' ||
        progress?.status === 'cancelled')
    ) {
      refetchStatus();
    }
  }, [progress?.status, hasTrackedJob, refetchStatus]);

  useEffect(() => {
    if (!isWizardOpen) return;
    // Reopening the wizard after sending an install to the background should
    // bring the live progress back rather than the profile chooser.
    setProgressDismissed(false);
  }, [isWizardOpen]);

  // Pre-select the runtime profile that is actually configured (and, when
  // already installed, let the wizard show "Finish setup" for it) instead of
  // falling back to rust_core on every reopen.
  const profileSyncedRef = useRef(false);
  useEffect(() => {
    if (!isWizardOpen) {
      profileSyncedRef.current = false;
      return;
    }
    if (profileSyncedRef.current || !status) return;
    profileSyncedRef.current = true;
    const configured = status.config.runtime_profile;
    if (configured === 'core_neural' || configured === 'full_cloning') {
      dispatch(setSelectedProfile(configured));
    }
  }, [isWizardOpen, status, dispatch]);

  // Dismissal is persisted, so this must run before the early return below.
  useEffect(() => {
    if (!isWizardOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && progress?.status !== 'running') {
        event.stopPropagation();
        void dismissRef.current?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isWizardOpen, progress?.status]);

  const isRunning = progress?.status === 'running';
  const progressMatchesTracked =
    !trackedJobId || !progress?.job_id || progress.job_id === trackedJobId;
  const showProgressScreen =
    !progressDismissed &&
    progressMatchesTracked &&
    (hasTrackedJob || isRunning);

  const pytorchLabel = status?.installed_packages.cuda_torch
    ? 'PyTorch (CUDA)'
    : status?.installed_packages.torch
    ? 'PyTorch (CPU-only)'
    : null;
  const gpuDesc = (() => {
    const gpuName = status?.hardware.gpus?.[0]?.name;
    if (gpuName) {
      return status?.installed_packages.torch && !status?.installed_packages.cuda_torch
        ? `${gpuName} (host GPU · CPU-only PyTorch active)`
        : gpuName;
    }
    return status?.hardware.cpu_brand
      ? `${status.hardware.cpu_brand} (${status.hardware.cpu_logical_threads} threads)`
      : 'Native Rust Hardware Engine';
  })();

  const handleChooseRuntimeFolder = async () => {
    if (isTauriRuntime()) {
      const picked = await pickRuntimeDirectoryDialog(runtimeDirDraft || undefined);
      if (picked) {
        dispatch(setRuntimeDirDraft(picked));
      }
      return;
    }
    setIsEditingPath((v) => !v);
  };

  const handleChoosePythonFile = async () => {
    const picked = await pickPythonExecutableDialog();
    if (picked) {
      dispatch(setCustomPythonDraft(picked));
      const res = await probePython({ path: picked })
        .unwrap()
        .catch((err) => {
          setPythonProbeMsg(extractApiError(err?.data, err?.message || 'Interpreter probe failed.'));
          return null;
        });
      if (res) {
        setPythonProbeMsg(
          res.valid
            ? `Verified ${res.version} at ${res.path}`
            : res.error || 'Invalid interpreter selected.'
        );
      }
    }
  };

  const handleSelectQuickPython = async (path: string) => {
    dispatch(setCustomPythonDraft(path));
    const res = await probePython({ path })
      .unwrap()
      .catch((err) => {
        setPythonProbeMsg(extractApiError(err?.data, err?.message || 'Interpreter probe failed.'));
        return null;
      });
    if (res) {
      setPythonProbeMsg(
        res.valid
          ? `Selected ${res.version} (${path})`
          : res.error || 'Interpreter probe failed.'
      );
    }
  };

  const handleLaunchRustCore = async () => {
    setInstallError(null);
    try {
      await saveConfig({
        setup_completed: true,
        runtime_profile: 'rust_core',
        runtime_dir: runtimeDirDraft || status?.default_runtime_dir,
        telemetry_opt_in: telemetryOptIn,
      }).unwrap();
      dispatch(setWizardOpen(false));
    } catch (err: any) {
      setInstallError(extractApiError(err?.data, err?.message || 'Failed saving configuration'));
    }
  };

  const handleStartInstall = async () => {
    if (selectedProfile === 'rust_core') {
      await handleLaunchRustCore();
      return;
    }
    if (selectedProfile === 'full_cloning' && !licenseAcknowledged) {
      setInstallError(
        'Acknowledge OmniVoice\u2019s CC-BY-NC (non-commercial) weight license terms before installing Full Voice Cloning.'
      );
      return;
    }
    setInstallError(null);
    setProgressDismissed(false);
    try {
      const job = await startInstall({
        profile: selectedProfile,
        runtime_dir: runtimeDirDraft || status?.default_runtime_dir || '',
        custom_python: customPythonDraft || undefined,
        telemetry_opt_in: telemetryOptIn,
        acknowledge_license: selectedProfile === 'full_cloning' ? licenseAcknowledged : false,
      }).unwrap();
      // Only enter the progress screen after the server accepted the job; a
      // rejected start must leave the user on the chooser with the error shown.
      setTrackedJobId(job?.job_id ?? null);
      setHasTrackedJob(true);
    } catch (err: any) {
      setHasTrackedJob(false);
      setTrackedJobId(null);
      setProgressDismissed(true);
      setInstallError(extractApiError(err?.data, err?.message || 'Failed starting runtime installer'));
    }
  };

  const handleTestRemote = async () => {
    if (!remoteUrlDraft.trim()) return;
    setRemoteTestResult(null);
    try {
      const res = await testRemote({ url: remoteUrlDraft.trim() }).unwrap();
      setRemoteTestResult({
        reachable: res.reachable,
        message: res.reachable
          ? `Connected to VoxForge v${res.version || __APP_VERSION__} at ${res.url}`
          : res.error || 'Remote host unreachable',
      });
    } catch (err: any) {
      setRemoteTestResult({
        reachable: false,
        message: extractApiError(err?.data, err?.message || 'Invalid remote URL'),
      });
    }
  };

  const handleUseRemoteServer = async () => {
    const clean = remoteUrlDraft.trim().replace(/\/+$/, '');
    if (!clean) return;
    setInstallError(null);
    let parsedRemote: URL;
    try {
      parsedRemote = new URL(clean);
    } catch {
      setInstallError('Enter a valid remote server URL (http:// or https://).');
      return;
    }
    if (parsedRemote.protocol !== 'http:' && parsedRemote.protocol !== 'https:') {
      setInstallError('Remote server URL must start with http:// or https://.');
      return;
    }
    // Bind a legacy unbound token to the current (local) origin before changing
    // the base URL, so the subsequent config save cannot leak it to the remote.
    getServerToken();
    const previousRemote = localStorage.getItem('voxforge_remote_url');
    const previousBase = getApiBaseUrl();
    localStorage.setItem('voxforge_remote_url', clean);
    setApiBaseUrl(clean);
    try {
      await saveConfig({
        setup_completed: true,
        runtime_profile: 'remote',
        remote_server_url: clean,
      }).unwrap();
    } catch (err: any) {
      // Roll back both the storage key and the in-memory base URL so a failed
      // save does not silently point this session at an unconfigured remote.
      if (previousRemote === null) localStorage.removeItem('voxforge_remote_url');
      else localStorage.setItem('voxforge_remote_url', previousRemote);
      setApiBaseUrl(previousBase);
      console.error('Failed to persist remote-server setup', err);
      setInstallError(extractApiError(err?.data, err?.message || 'Failed saving configuration'));
      return;
    }
    dispatch(setWizardOpen(false));
    window.location.reload();
  };

  const handleFinishProgress = () => {
    setHasTrackedJob(false);
    setTrackedJobId(null);
    setProgressDismissed(true);
    dispatch(setWizardOpen(false));
  };

  /**
   * Closing the wizard used to leave `setup_completed` false, so the same dialog
   * reopened on every launch even though a runtime was already installed. A
   * dismissal is a decision: record it (keeping whatever profile is configured)
   * and stop asking.
   */
  const handleDismiss = async () => {
    setHasTrackedJob(false);
    setTrackedJobId(null);
    dispatch(setWizardOpen(false));
    try {
      await saveConfig({
        setup_completed: true,
        runtime_profile: status?.config.runtime_profile || 'rust_core',
        runtime_dir: runtimeDirDraft || status?.config.runtime_dir || undefined,
        telemetry_opt_in: telemetryOptIn,
      }).unwrap();
    } catch (err) {
      // The profile still works for this session; the wizard will offer itself
      // again next launch because nothing was persisted, which is the honest
      // outcome when the server rejected the config write.
      console.error('Could not persist setup completion after dismissing the wizard', err);
    }
  };
  dismissRef.current = handleDismiss;

  // Everything the installer would provision is already on disk: say so instead
  // of offering to install it again. Only VoxForge-managed artifacts count —
  // packages in an unrelated system Python are not this install.
  const alreadyInstalled = Boolean(
    status &&
      (status.managed_venv_ready ||
        status.piper_native_installed ||
        (status.installed_model_files?.length ?? 0) > 0)
  );

  const handleFinishInstalled = async () => {
    setInstallError(null);
    try {
      await saveConfig({
        setup_completed: true,
        runtime_profile:
          status?.config.runtime_profile && status.config.runtime_profile !== 'rust_core'
            ? status.config.runtime_profile
            : selectedProfile,
        runtime_dir: runtimeDirDraft || status?.config.runtime_dir || undefined,
        telemetry_opt_in: telemetryOptIn,
      }).unwrap();
      dispatch(setWizardOpen(false));
    } catch (err: any) {
      setInstallError(extractApiError(err?.data, err?.message || 'Failed saving configuration'));
    }
  };

  if (!isWizardOpen) return null;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-ink-1000/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="voxforge-setup-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isRunning) void handleDismiss();
      }}
    >
    <div className="w-full max-w-2xl bg-surface border border-line-strong rounded-lg shadow-xl overflow-hidden my-auto">
      <div className="px-5 py-4 border-b border-line flex items-center justify-between bg-surface">
          <div className="flex items-center space-x-3">
            <div className="w-8 h-8 rounded-md bg-elevated border border-line flex items-center justify-center text-content-secondary">
              {showProgressScreen ? (
                <Loader2 className={`w-4 h-4 ${isRunning ? 'animate-spin' : ''}`} />
              ) : (
                <Download className="w-4 h-4" />
              )}
            </div>
            <div>
              <h2 id="voxforge-setup-title" className="text-base font-bold text-content">
                {showProgressScreen
                  ? isRunning
                    ? 'Installing optional Python AI sidecar...'
                    : progress?.status === 'completed'
                      ? 'Optional Python AI sidecar ready'
                      : progress?.status === 'cancelled'
                        ? 'Runtime installation cancelled'
                        : 'Runtime installation interrupted'
                  : 'Choose how you want to use VoxForge'}
              </h2>
                <p className="text-xs text-content-secondary">
                {showProgressScreen
                  ? 'Isolated Python 3.11 + PyTorch sidecar environment (local, no global installs).'
                  : 'Pick a setup option below. You can change or add extensions anytime in Runtime Setup.'}
              </p>
            </div>
          </div>

          {!isRunning && (
            <button
              type="button"
              onClick={() => void handleDismiss()}
              className="p-1.5 rounded text-content-muted hover:text-content hover:bg-elevated transition-colors"
              aria-label="Close setup wizard"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="p-6 space-y-5 max-h-[80vh] overflow-y-auto">
          {!showProgressScreen ? (
            <>
              {status?.python_warning && (
                <div
                  role="alert"
                  className="bg-danger/10 border border-danger/30 rounded-lg px-3.5 py-2.5 text-xs text-danger space-y-1"
                >
                  <div className="font-medium">Managed Python runtime needs attention</div>
                  <p className="text-2xs leading-relaxed">{status.python_warning}</p>
                  <p className="text-2xs text-content-secondary">
                    Re-run the Full Voice Cloning setup below to repair the managed environment.
                  </p>
                </div>
              )}

              {alreadyInstalled && !status?.python_warning && (
                <div className="bg-well border border-line rounded-lg px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5 min-w-0">
                    <div className="text-xs font-medium text-content flex items-center space-x-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
                      <span>
                        {status?.managed_venv_ready
                          ? 'AI voice environment already installed'
                          : status?.piper_native_installed
                            ? 'Offline Piper runtime already installed'
                            : 'Model weights already installed'}
                        {pytorchLabel && (
                          <span
                            className={`font-normal ${
                              pytorchLabel === 'PyTorch (CPU-only)'
                                ? 'text-caution'
                                : 'text-content-muted'
                            }`}
                          >
                            {' '}
                            · {pytorchLabel}
                          </span>
                        )}
                      </span>
                    </div>
                    {showInstalledPath && (
                      <p className="text-2xs font-mono text-content-muted break-all pt-0.5">
                        {status?.managed_venv_python || status?.config.runtime_dir}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowInstalledPath((v) => !v)}
                    className="vf-btn-quiet h-7 px-2 rounded text-2xs shrink-0"
                  >
                    {showInstalledPath ? 'Hide path' : 'Show path'}
                  </button>
                </div>
              )}

              {/* Standalone Native Piper Binary Banner (no Python required; shown when native Piper is not installed yet) */}
              {!status?.piper_native_installed && (
              <div className="bg-well border border-line rounded-md p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-content flex items-center space-x-1.5">
                    <Zap className="w-3.5 h-3.5 text-content-muted" />
                    <span>Native Core Engine Ready</span>
                  </div>
                    <p className="text-2xs text-content-secondary">
                    Edge-TTS (130+ langs incl. Cantonese), Broadcast DSP &amp; cross-lingual Tone Match run in Rust. Install native Piper C++ (~22 MB) for offline ONNX synthesis without Python. Neural cloning requires an optional Python sidecar.
                  </p>
                  {nativePiperMsg && (
                    <p className="text-2xs font-mono text-content-secondary pt-1">{nativePiperMsg}</p>
                  )}
                </div>
                <button
                  type="button"
                  disabled={isInstallingPiper}
                  onClick={async () => {
                    setNativePiperMsg(null);
                    setInstallError(null);
                    try {
                      const res = await installNativePiper().unwrap();
                      setNativePiperMsg(res.message);
                      await refetchStatus();
                    } catch (err: any) {
                      setInstallError(extractApiError(err?.data, err?.message || 'Native Piper install failed'));
                    }
                  }}
                  className="vf-btn h-8 px-3 text-xs shrink-0 disabled:opacity-50"
                >
                  {isInstallingPiper && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>
                    {isInstallingPiper
                      ? 'Downloading Piper…'
                      : 'Install Native Piper'}
                  </span>
                </button>
              </div>
              )}

              {/* 3 Runtime Tier Choices */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {[
                  {
                    id: 'rust_core' as const,
                    title: 'Quick Start (No Setup)',
                    badge: '0 GB · Built-in',
                    desc: 'Ready right away with no downloads: 130+ online voices, mastering DSP, and optional Tone Match. Offline cloning needs a Python sidecar.',
                    icon: Zap,
                    accent: 'text-content',
                  },
                  {
                    id: 'core_neural' as const,
                    title: 'Offline Studio Voices',
                    badge: '~1.4 GB · Py 3.11',
                    desc: 'Isolated Python 3.11 environment with Kokoro-82M offline voices, Piper ONNX, and Whisper transcription.',
                    icon: Terminal,
                    accent: 'text-content-secondary',
                  },
                  {
                    id: 'full_cloning' as const,
                    title: 'Full Voice Cloning',
                    badge: '~4.5 GB · PyTorch',
                    desc: 'Everything in Offline Studio Voices plus OmniVoice 600+ language voice cloning and Demucs vocal isolation.',
                    icon: Cpu,
                    accent: 'text-content-muted',
                  },
                ].map((opt) => {
                  const Icon = opt.icon;
                  const active = selectedProfile === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        dispatch(setSelectedProfile(opt.id));
                        if (opt.id !== 'full_cloning') setLicenseAcknowledged(false);
                      }}
                      className={`text-left p-3.5 rounded-lg border transition-all flex flex-col justify-between space-y-2 ${
                        active
                          ? 'bg-elevated border-brand/70'
                          : 'bg-well border-line hover:border-line-strong'
                      }`}
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <Icon className={`w-4 h-4 ${active ? 'text-brand' : opt.accent}`} />
                          <span className="text-2xs font-mono text-content-muted whitespace-nowrap">
                            {opt.badge}
                          </span>
                        </div>
                        <div className="text-xs font-semibold text-content">{opt.title}</div>
                          <p className="text-2xs text-content-secondary leading-relaxed">{opt.desc}</p>
                      </div>
                    </button>
                  );
                })}
              </div>

              {selectedProfile === 'full_cloning' &&
                !(alreadyInstalled && status?.config.runtime_profile === 'full_cloning') && (
                <div className="p-3.5 rounded-lg bg-caution/10 border border-caution/30 space-y-2 text-xs">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-caution shrink-0 mt-0.5" />
                    <div className="space-y-1 min-w-0">
                      <div className="font-semibold text-content">OmniVoice weight license</div>
                      <p className="text-2xs text-content-secondary leading-relaxed">
                        {status?.profiles.find((p) => p.id === 'full_cloning')?.license_notice ||
                          'Full Voice Cloning installs omnivoice==0.2.1. OmniVoice code is Apache-2.0 but its model weights are CC-BY-NC (non-commercial). VoxForge does not bundle the weights; downloading and using them is governed by the upstream terms at https://huggingface.co/k2-fsa/OmniVoice.'}
                      </p>
                    </div>
                  </div>
                  <label className="flex items-start gap-2 text-2xs text-content-secondary cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={licenseAcknowledged}
                      onChange={(event) => setLicenseAcknowledged(event.target.checked)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0"
                      style={{ accentColor: 'var(--vf-amber)' }}
                      data-testid="full-cloning-license-ack"
                    />
                    <span>
                      I have reviewed OmniVoice&apos;s CC-BY-NC weight license and understand the weights are non-commercial.
                    </span>
                  </label>
                </div>
              )}

              {selectedProfile === 'full_cloning' &&
                alreadyInstalled &&
                status?.config.runtime_profile === 'full_cloning' && (
                  <p className="text-2xs text-content-muted px-1">
                    OmniVoice weights use a non-commercial CC-BY-NC license. To reinstall, open Options below and confirm the license.
                  </p>
                )}

              {/* App Environment & Hardware Summary Card */}
              <div className="bg-elevated border border-line rounded-lg p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex items-center space-x-2">
                      <FolderOpen className="w-3.5 h-3.5 text-content-muted shrink-0" />
                      <span className="text-xs font-semibold text-content">App environment</span>
                        <span className="text-2xs text-content-muted">
                        Isolated Python runtime & AI libraries
                      </span>
                    </div>
                    {isEditingPath ? (
                      <input
                        type="text"
                        value={runtimeDirDraft}
                        onChange={(e) => dispatch(setRuntimeDirDraft(e.target.value))}
                        className="vf-input w-full h-8 px-2.5 text-xs font-mono"
                      />
                    ) : (
                      <div
                        className="text-xs font-mono text-content-secondary truncate"
                        title={runtimeDirDraft || status?.default_runtime_dir || undefined}
                      >
                        {runtimeDirDraft || status?.default_runtime_dir || 'Detecting...'}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-content-secondary pt-0.5">
                      <span className="inline-flex items-center space-x-1">
                        <HardDrive className="w-3 h-3 text-content-muted" />
                        <span>
                          {status
                            ? status.disk_available_bytes > 0
                              ? `${formatGb(status.disk_available_bytes)} free on drive`
                              : 'Disk space unavailable'
                            : 'Checking disk...'}
                        </span>
                      </span>
                      <span className="inline-flex items-center space-x-1">
                        <Cpu className="w-3 h-3 text-content-muted" />
                        <span>{gpuDesc}</span>
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleChooseRuntimeFolder}
                    className="vf-btn h-8 px-3 text-xs shrink-0"
                  >
                    Change...
                  </button>
                </div>
              </div>

              {/* Primary CTA + Options button row */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <button
                  type="button"
                  onClick={
                    alreadyInstalled &&
                    selectedProfile !== 'rust_core' &&
                    selectedProfile === status?.config.runtime_profile
                      ? () => void handleFinishInstalled()
                      : handleStartInstall
                  }
                  disabled={
                    isSavingConfig ||
                    isStartingInstall ||
                    (selectedProfile === 'full_cloning' &&
                      !licenseAcknowledged &&
                      !(alreadyInstalled && selectedProfile === status?.config.runtime_profile))
                  }
                  className="vf-btn vf-btn-primary h-9 px-4 text-xs disabled:opacity-50"
                >
                  {(isSavingConfig || isStartingInstall) && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  )}
                  <span>
                    {selectedProfile === 'rust_core'
                      ? 'Continue with Quick Start'
                      : alreadyInstalled && selectedProfile === status?.config.runtime_profile
                        ? 'Finish setup'
                        : selectedProfile === 'full_cloning'
                          ? 'Install Full Voice Cloning'
                          : 'Install Offline Studio Voices'}
                  </span>
                </button>

                <div className="flex flex-wrap items-center gap-2">
                  {selectedProfile !== 'rust_core' && (
                    <button
                      type="button"
                      onClick={handleLaunchRustCore}
                      className="vf-btn h-9 px-3 text-xs"
                    >
                      Skip for now
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => dispatch(setOptionsExpanded(!optionsExpanded))}
                    className="vf-btn h-9 px-3 text-xs"
                  >
                    <span>Options</span>
                    {optionsExpanded ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>

              {installError && (
                <div className="p-3 rounded-lg bg-danger/10 border border-danger/30 text-xs text-danger">
                  {installError}
                </div>
              )}

              {/* Collapsible Python Interpreter & Options drawer */}
              {optionsExpanded && (
                <div className="bg-elevated border border-line rounded-lg p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-xs font-semibold text-content">Python Interpreter</div>
                        <p className="text-2xs text-content-secondary">
                        Leave blank to use VoxForge managed Python 3.11 via uv, or reuse an existing interpreter.
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => refetchStatus()}
                      className="vf-btn h-8 px-3 text-xs"
                    >
                      <Search className="w-3.5 h-3.5 text-content-muted" />
                      <span>Quick search</span>
                    </button>
                    {isTauriRuntime() && (
                      <button
                        type="button"
                        onClick={handleChoosePythonFile}
                        disabled={isProbingPython}
                        className="vf-btn h-8 px-3 text-xs"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-content-muted" />
                        <span>Choose interpreter</span>
                      </button>
                    )}
                  </div>

                  {status?.discovered_pythons && status.discovered_pythons.length > 0 && (
                    <div className="space-y-1.5">
                      {status.discovered_pythons.map((py) => (
                        <button
                          key={py.path}
                          type="button"
                          onClick={() => handleSelectQuickPython(py.path)}
                          className={`w-full text-left px-3 py-2 rounded border text-xs font-mono flex items-center justify-between ${
                            customPythonDraft === py.path
                              ? 'bg-elevated border-line-strong text-content'
                              : 'bg-app border-line text-content-secondary hover:text-content'
                          }`}
                        >
                          <span className="truncate">{py.path}</span>
                            <span className="text-2xs text-content-muted shrink-0 ml-2">
                            {py.version}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  {pythonProbeMsg && (
                    <div className="text-2xs font-mono text-content-secondary bg-well border border-line rounded px-2.5 py-1.5">
                      {pythonProbeMsg}
                    </div>
                  )}

                  <div className="pt-1 space-y-2.5">
                    <StudioSwitch
                      size="sm"
                      checked={telemetryOptIn}
                      onChange={(checked) => dispatch(setTelemetryOptIn(checked))}
                      label="Save local hardware & setup failure diagnostics for troubleshooting"
                    />
                    {alreadyInstalled && selectedProfile !== 'rust_core' && (
                      <div className="pt-2 border-t border-line flex flex-wrap items-center justify-between gap-2.5">
                        {selectedProfile === 'full_cloning' &&
                          status?.config.runtime_profile === 'full_cloning' && (
                            <label className="flex items-start gap-2 text-2xs text-content-secondary cursor-pointer select-none min-w-0 flex-1">
                              <input
                                type="checkbox"
                                checked={licenseAcknowledged}
                                onChange={(event) => setLicenseAcknowledged(event.target.checked)}
                                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                style={{ accentColor: 'var(--vf-amber)' }}
                                data-testid="full-cloning-reinstall-license-ack"
                              />
                              <span>
                                Confirm OmniVoice CC-BY-NC (non-commercial) license to reinstall.
                              </span>
                            </label>
                          )}
                        <button
                          type="button"
                          onClick={handleStartInstall}
                          disabled={
                            isSavingConfig ||
                            isStartingInstall ||
                            (selectedProfile === 'full_cloning' && !licenseAcknowledged)
                          }
                          title={
                            selectedProfile === 'full_cloning' && !licenseAcknowledged
                              ? 'Confirm the OmniVoice license before reinstalling'
                              : undefined
                          }
                          className="vf-btn h-8 px-3 text-xs disabled:opacity-50 shrink-0"
                        >
                          Reinstall sidecar
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Remote server fallback toggle */}
              <div className="pt-1 border-t border-raised">
                <button
                  type="button"
                  onClick={() => dispatch(setRemoteExpanded(!remoteExpanded))}
                  className="text-xs text-content-secondary hover:text-content inline-flex items-center space-x-1.5"
                >
                  <Globe className="w-3.5 h-3.5 text-content-muted" />
                  <span>Use VoxForge on another computer instead</span>
                  {remoteExpanded ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </button>

                {remoteExpanded && (
                  <div className="mt-3 p-3.5 rounded-lg bg-elevated border border-line space-y-2.5">
                    <div className="flex items-center space-x-2">
                      <input
                        type="url"
                        value={remoteUrlDraft}
                        onChange={(e) => dispatch(setRemoteUrlDraft(e.target.value))}
                        placeholder="http://192.168.1.50:8080"
                        className="vf-input flex-1 h-8 px-3 text-xs font-mono"
                      />
                      <button
                        type="button"
                        onClick={handleTestRemote}
                        disabled={isTestingRemote || !remoteUrlDraft.trim()}
                        className="vf-btn h-8 px-3 text-xs"
                      >
                        {isTestingRemote ? 'Testing...' : 'Test'}
                      </button>
                      <button
                        type="button"
                        onClick={handleUseRemoteServer}
                        disabled={!remoteUrlDraft.trim()}
                        className="vf-btn vf-btn-primary h-8 px-3 text-xs"
                      >
                        Connect
                      </button>
                    </div>
                    {remoteTestResult && (
                      <p
                      className={`text-2xs font-mono ${
                          remoteTestResult.reachable ? 'text-success' : 'text-danger'
                        }`}
                      >
                        {remoteTestResult.message}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </>
          ) : (
            /* Live Installer Progress View (streamed install steps + details + Cancel) */
            <div className="space-y-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs font-mono">
                  <span className="text-content-secondary">{progress?.percent ?? 0}%</span>
                    <span className="text-content-muted">{progress?.elapsed_secs ?? 0}s elapsed</span>
                </div>
                  <div className="w-full h-2 rounded-full bg-elevated overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      progress?.status === 'failed'
                        ? 'bg-danger'
                        : progress?.status === 'cancelled'
                          ? 'bg-content-muted'
                          : 'bg-brand'
                    }`}
                    style={{ width: `${Math.max(4, progress?.percent ?? 5)}%` }}
                  />
                </div>
              </div>

                <div className="bg-elevated border border-line rounded-lg divide-y divide-raised">
                {(progress?.steps || []).map((step) => (
                  <div key={step.id} className="px-4 py-2.5 flex items-center justify-between">
                    <div className="flex items-center space-x-3">
                      {step.status === 'done' && (
                        <CheckCircle2 className="w-4 h-4 text-success shrink-0" />
                      )}
                      {step.status === 'running' && (
                        <Loader2 className="w-4 h-4 text-content-secondary animate-spin shrink-0" />
                      )}
                      {step.status === 'failed' && (
                        <XCircle className="w-4 h-4 text-danger shrink-0" />
                      )}
                      {step.status === 'cancelled' && (
                        <XCircle className="w-4 h-4 text-content-secondary shrink-0" />
                      )}
                      {step.status === 'pending' && (
                        <span className="w-4 h-4 rounded-full border border-line-strong inline-block shrink-0" />
                      )}
                      <div>
                        <div className="text-xs font-medium text-content">{step.label}</div>
                        {step.detail && (
                          <div className="text-2xs font-mono text-content-muted truncate max-w-md">
                            {step.detail}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => dispatch(setDetailsExpanded(!detailsExpanded))}
                  className="text-xs font-mono text-content-secondary hover:text-content inline-flex items-center space-x-1.5"
                >
                  <Terminal className="w-3.5 h-3.5" />
                  <span>Details</span>
                  {detailsExpanded ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </button>

                <div className="flex items-center space-x-2">
                  {isRunning ? (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          dispatch(setWizardOpen(false));
                        }}
                        className="vf-btn h-8 px-3 text-xs"
                      >
                        Run in background
                      </button>
                      <button
                        type="button"
                        onClick={() => cancelInstall()}
                        disabled={isCancelling}
                        className="vf-btn vf-tint-danger h-8 px-3 text-xs"
                      >
                        {isCancelling ? 'Cancelling...' : 'Cancel'}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setHasTrackedJob(false);
                          setProgressDismissed(true);
                        }}
                        className="vf-btn h-8 px-3 text-xs"
                      >
                        Back
                      </button>
                      <button
                        type="button"
                        onClick={handleFinishProgress}
                        className="vf-btn vf-btn-primary h-8 px-4 text-xs"
                      >
                        Open VoxForge Studio
                      </button>
                    </>
                  )}
                </div>
              </div>

              {detailsExpanded && (
                <pre className="p-3 rounded-lg bg-ink-1000 border border-raised text-2xs font-mono text-content-secondary max-h-48 overflow-y-auto whitespace-pre-wrap">
                  {(progress?.logs || []).join('\n') || 'Waiting for installer output...'}
                </pre>
              )}

              {progress?.error && (
                <div role="alert" className="p-3 rounded-lg bg-danger/10 border border-danger/30 text-xs text-danger">
                  {progress.error}
                </div>
              )}
              {installError && !progress?.error && (
                <div role="alert" className="p-3 rounded-lg bg-danger/10 border border-danger/30 text-xs text-danger">
                  {installError}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
