import React, { useEffect, useRef, useState } from 'react';
import {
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
  Sparkles,
  Terminal,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { extractApiError, setApiBaseUrl } from '../../services/api';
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
  const [nativePiperMsg, setNativePiperMsg] = useState<string | null>(null);
  const [pythonProbeMsg, setPythonProbeMsg] = useState<string | null>(null);
  const [remoteTestResult, setRemoteTestResult] = useState<{
    reachable: boolean;
    message: string;
  } | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [hasTrackedJob, setHasTrackedJob] = useState(false);
  const [progressDismissed, setProgressDismissed] = useState(false);
  const dismissRef = useRef<() => void>(() => {});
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
  const showProgressScreen =
    !progressDismissed &&
    (hasTrackedJob || isRunning || progress?.status === 'completed');

  const gpuDesc =
    status?.hardware.gpus?.[0]?.name ||
    (status?.hardware.cpu_brand
      ? `${status.hardware.cpu_brand} (${status.hardware.cpu_logical_threads} threads)`
      : 'Native Rust Hardware Engine');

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
    setInstallError(null);
    setHasTrackedJob(true);
    setProgressDismissed(false);
    try {
      await startInstall({
        profile: selectedProfile,
        runtime_dir: runtimeDirDraft || status?.default_runtime_dir || '',
        custom_python: customPythonDraft || undefined,
        telemetry_opt_in: telemetryOptIn,
      }).unwrap();
    } catch (err: any) {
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
    localStorage.setItem('voxforge_remote_url', clean);
    setApiBaseUrl(clean);
    try {
      await saveConfig({
        setup_completed: true,
        runtime_profile: 'remote',
        remote_server_url: clean,
      }).unwrap();
    } catch (err: any) {
      // Do not reload on a failed save: the wizard would return on the next load
      // (setup never marked complete) and the remote would look configured when it
      // is not. Surface the failure so the user can retry or correct the URL.
      console.error('Failed to persist remote-server setup', err);
      setInstallError(extractApiError(err?.data, err?.message || 'Failed saving configuration'));
      return;
    }
    dispatch(setWizardOpen(false));
    window.location.reload();
  };

  const handleFinishProgress = () => {
    setHasTrackedJob(false);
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
    className="fixed inset-0 z-50 bg-ink-1000 backdrop-blur-md flex items-center justify-center p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="voxforge-setup-title"
    >
    <div className="w-full max-w-2xl bg-ink-900 border border-line rounded-xl shadow-2xl overflow-hidden my-auto">
      <div className="px-6 py-4 border-b border-raised flex items-center justify-between bg-app">
          <div className="flex items-center space-x-3">
            <div className="w-8 h-8 rounded-lg bg-brand/15 border border-brand/30 flex items-center justify-center text-brand">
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
                  : 'VoxForge Runtime & Optional AI Extensions'}
              </h2>
                <p className="text-xs text-content-secondary">
                {showProgressScreen
                  ? 'Isolated Python 3.11 + PyTorch sidecar setup via uv.'
                  : 'Core VoxForge runs 100% natively in Rust (zero Python). Add native Piper or optional PyTorch sidecars below.'}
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
              {alreadyInstalled && (
                <div className="bg-success/10 border border-success/30 rounded-lg p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-0.5 min-w-0">
                    <div className="text-xs font-semibold text-success flex items-center space-x-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Runtime already installed</span>
                    </div>
                    <p className="text-2xs text-content-secondary break-all">
                      {status?.managed_venv_python || status?.config.runtime_dir}
                      {status?.installed_packages.torch ? ' · PyTorch detected' : ''}
                      {status?.installed_packages.cuda_torch ? ' · CUDA' : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleFinishInstalled()}
                    disabled={isSavingConfig}
                    className="px-3 py-1.5 rounded-lg bg-success/20 hover:bg-success/30 border border-success/40 text-success text-xs font-semibold shrink-0 disabled:opacity-50"
                  >
                    Finish setup
                  </button>
                </div>
              )}

              {/* Standalone Zero-Python Piper Native Binary Banner */}
              <div className="bg-success/10 border border-success/30 rounded-lg p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-success flex items-center space-x-1.5">
                    <Zap className="w-3.5 h-3.5" />
                    <span>Zero-Python Native Engine Ready</span>
                  </div>
                    <p className="text-2xs text-content-secondary">
                    Edge-TTS (130+ langs incl. Cantonese), Broadcast DSP &amp; Acoustic Cloning run directly in Rust. Install native Piper C++ (~22 MB) for offline ONNX synthesis with zero Python.
                  </p>
                  {nativePiperMsg && (
                    <p className="text-2xs font-mono text-success pt-1">{nativePiperMsg}</p>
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
                    } catch (err: any) {
                      setInstallError(extractApiError(err?.data, err?.message || 'Native Piper install failed'));
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg bg-success hover:bg-success text-app text-xs font-semibold shrink-0 disabled:opacity-50"
                >
                  {isInstallingPiper ? 'Downloading Piper...' : 'Install Native Piper'}
                </button>
              </div>

              {/* 3 Runtime Tier Choices */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {[
                  {
                    id: 'rust_core' as const,
                    title: 'Native Rust Core',
                    badge: '0 GB · Native',
                    desc: 'Edge-TTS (130+ langs), native Piper ONNX, DSP mastering & acoustic voice cloning with zero Python.',
                    icon: Zap,
                    accent: 'text-success',
                  },
                  {
                    id: 'core_neural' as const,
                    title: 'Optional Kokoro + Whisper',
                    badge: '~1.4 GB · Python',
                    desc: 'Optional uv Python 3.11 + Kokoro-82M + Whisper ASR + KittenTTS / Canto-TTS support.',
                    icon: Sparkles,
                    accent: 'text-brand',
                  },
                  {
                    id: 'full_cloning' as const,
                    title: 'Full PyTorch Sidecar',
                    badge: '~4.5 GB · PyTorch',
                    desc: 'Optional PyTorch stack for OmniVoice 600+ Lang, Demucs vocal isolation, and heavy GPU cloning.',
                    icon: Cpu,
                    accent: 'text-info',
                  },
                ].map((opt) => {
                  const Icon = opt.icon;
                  const active = selectedProfile === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => dispatch(setSelectedProfile(opt.id))}
                      className={`text-left p-3.5 rounded-lg border transition-all flex flex-col justify-between space-y-2 ${
                        active
                          ? 'bg-surface-2 border-brand ring-1 ring-brand/40'
                          : 'bg-elevated border-line hover:border-line-strong'
                      }`}
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <Icon className={`w-4 h-4 ${opt.accent}`} />
                          <span className="text-2xs font-mono px-1.5 py-0.5 rounded bg-app text-content-secondary border border-line">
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

              {/* App Environment & Hardware Summary Card */}
              <div className="bg-elevated border border-line rounded-lg p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex items-center space-x-2">
                      <FolderOpen className="w-3.5 h-3.5 text-brand shrink-0" />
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
                        className="w-full bg-app border border-line-strong rounded px-2.5 py-1.5 text-xs font-mono text-content"
                      />
                    ) : (
                      <div className="text-xs font-mono text-content-secondary break-all">
                        {runtimeDirDraft || status?.default_runtime_dir || 'Detecting...'}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-content-secondary pt-0.5">
                      <span className="inline-flex items-center space-x-1">
                        <HardDrive className="w-3 h-3 text-success" />
                        <span>
                          {status
                            ? status.disk_available_bytes > 0
                              ? `${formatGb(status.disk_available_bytes)} free on drive`
                              : 'Disk space unavailable'
                            : 'Checking disk...'}
                        </span>
                      </span>
                      <span className="inline-flex items-center space-x-1">
                        <Cpu className="w-3 h-3 text-info" />
                        <span>{gpuDesc}</span>
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleChooseRuntimeFolder}
                    className="px-3 py-1.5 rounded bg-elevated hover:bg-line border border-line-strong text-xs font-medium text-content shrink-0"
                  >
                    Change...
                  </button>
                </div>
              </div>

              {/* Primary CTA + Options button row */}
              <div className="flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={handleStartInstall}
                  disabled={isSavingConfig || isStartingInstall}
                  className="px-5 py-2.5 rounded-lg bg-brand hover:bg-brand text-app font-semibold text-xs inline-flex items-center space-x-2 transition-colors disabled:opacity-50"
                >
                  {(isSavingConfig || isStartingInstall) && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  )}
                  <span>
                    {selectedProfile === 'rust_core'
                      ? 'Continue with Native Rust Core'
                      : alreadyInstalled
                        ? 'Reinstall Python sidecar'
                        : 'Install Optional Python Sidecar'}
                  </span>
                </button>

                <div className="flex items-center space-x-2">
                  {selectedProfile !== 'rust_core' && (
                    <button
                      type="button"
                      onClick={handleLaunchRustCore}
                      className="px-3 py-2 rounded-lg bg-elevated hover:bg-line border border-line text-xs text-content-secondary transition-colors"
                    >
                      Skip for now (Rust Core)
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => dispatch(setOptionsExpanded(!optionsExpanded))}
                    className="px-3 py-2 rounded-lg bg-elevated hover:bg-line border border-line-strong text-xs font-medium text-content inline-flex items-center space-x-1.5"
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
                      className="px-2.5 py-1.5 rounded bg-elevated hover:bg-line border border-line-strong text-xs text-content inline-flex items-center space-x-1.5"
                    >
                      <Search className="w-3.5 h-3.5 text-brand" />
                      <span>Quick search</span>
                    </button>
                    {isTauriRuntime() && (
                      <button
                        type="button"
                        onClick={handleChoosePythonFile}
                        disabled={isProbingPython}
                        className="px-2.5 py-1.5 rounded bg-elevated hover:bg-line border border-line-strong text-xs text-content inline-flex items-center space-x-1.5"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-info" />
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
                              ? 'bg-brand/10 border-brand/40 text-content'
                              : 'bg-app border-line text-content-secondary hover:text-content'
                          }`}
                        >
                          <span className="truncate">{py.path}</span>
                            <span className="text-2xs text-success shrink-0 ml-2">
                            {py.version}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  {pythonProbeMsg && (
                    <div className="text-2xs font-mono text-success bg-success/10 border border-success/30 rounded px-2.5 py-1.5">
                      {pythonProbeMsg}
                    </div>
                  )}

                  <label className="flex items-center space-x-2 text-xs text-content-secondary pt-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={telemetryOptIn}
                      onChange={(e) => dispatch(setTelemetryOptIn(e.target.checked))}
                      className="rounded border-line-strong bg-app"
                    />
                    <span>Save local hardware & setup failure diagnostics for troubleshooting</span>
                  </label>
                </div>
              )}

              {/* Remote server fallback toggle */}
              <div className="pt-1 border-t border-raised">
                <button
                  type="button"
                  onClick={() => dispatch(setRemoteExpanded(!remoteExpanded))}
                  className="text-xs text-content-secondary hover:text-content inline-flex items-center space-x-1.5"
                >
                  <Globe className="w-3.5 h-3.5 text-info" />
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
                        className="flex-1 bg-app border border-line-strong rounded px-3 py-1.5 text-xs font-mono text-content"
                      />
                      <button
                        type="button"
                        onClick={handleTestRemote}
                        disabled={isTestingRemote || !remoteUrlDraft.trim()}
                        className="px-3 py-1.5 rounded bg-elevated hover:bg-line border border-line-strong text-xs text-content"
                      >
                        {isTestingRemote ? 'Testing...' : 'Test'}
                      </button>
                      <button
                        type="button"
                        onClick={handleUseRemoteServer}
                        disabled={!remoteUrlDraft.trim()}
                        className="px-3 py-1.5 rounded bg-info hover:bg-info text-xs font-semibold text-content"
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
                          ? 'bg-brand'
                          : 'bg-info'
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
                        <Loader2 className="w-4 h-4 text-info animate-spin shrink-0" />
                      )}
                      {step.status === 'failed' && (
                        <XCircle className="w-4 h-4 text-danger shrink-0" />
                      )}
                      {step.status === 'cancelled' && (
                        <XCircle className="w-4 h-4 text-brand shrink-0" />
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
                        className="px-3.5 py-1.5 rounded bg-elevated hover:bg-line border border-line-strong text-xs text-content"
                      >
                        Run in background
                      </button>
                      <button
                        type="button"
                        onClick={() => cancelInstall()}
                        disabled={isCancelling}
                        className="px-3.5 py-1.5 rounded bg-danger/20 hover:bg-danger/30 border border-danger/40 text-xs font-semibold text-danger"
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
                        className="px-3.5 py-1.5 rounded bg-elevated hover:bg-line border border-line-strong text-xs text-content"
                      >
                        Back
                      </button>
                      <button
                        type="button"
                        onClick={handleFinishProgress}
                        className="px-4 py-1.5 rounded bg-brand hover:bg-brand text-app text-xs font-semibold"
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
                <div className="p-3 rounded-lg bg-danger/10 border border-danger/30 text-xs text-danger">
                  {progress.error}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
