import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  X,
  RefreshCw,
  Download,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  RotateCcw,
  Loader2,
  Check,
} from 'lucide-react';
import {
  SystemUpdateApplyResult,
  SystemUpdateInfo,
  SystemUpdateProgress,
} from '../../types';
import { api, getApiBaseUrl } from '../../services/api';
import { useDialogFocus } from '../../hooks/useDialogFocus';

interface UpdateCenterProps {
  isOpen: boolean;
  onClose: () => void;
  updateInfo: SystemUpdateInfo | null;
  onRefresh: (force?: boolean) => Promise<void>;
  isChecking: boolean;
  refreshError?: string | null;
}

const UPDATE_STAGES = [
  { key: 'download', label: 'Download' },
  { key: 'verify', label: 'Verify' },
  { key: 'install', label: 'Install' },
  { key: 'restart', label: 'Restart' },
] as const;

const UPDATE_STAGE_BY_PHASE: Record<string, number> = {
  checking: 0,
  downloading: 0,
  verifying: 1,
  installing: 2,
  restarting: 3,
};

const UPDATE_PHASE_LABEL: Record<string, string> = {
  checking: 'Preparing update',
  downloading: 'Downloading package',
  verifying: 'Verifying integrity',
  installing: 'Installing build',
  restarting: 'Restarting VoxForge',
};

const UPDATE_PROGRESS_POLL_MS = 300;

export const UpdateCenter: React.FC<UpdateCenterProps> = ({
  isOpen,
  onClose,
  updateInfo,
  onRefresh,
  isChecking,
  refreshError = null,
}) => {
  const [isApplying, setIsApplying] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);
  const [restartPhase, setRestartPhase] = useState<string | null>(null);
  const [applyResult, setApplyResult] = useState<SystemUpdateApplyResult | null>(null);
  const [progress, setProgress] = useState<SystemUpdateProgress | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const progressPollFailedRef = useRef(false);
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const startHealthReconnectPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
    }
    const base = getApiBaseUrl();
    const healthUrl = base ? `${base}/health` : '/health';
    const startedAt = Date.now();
    const pollReconnect = async () => {
      if (Date.now() - startedAt > 25000) {
        setIsRestarting(false);
        setProgress((prev) =>
          prev
            ? { ...prev, active: false, phase: 'installed', percent: 100, message: 'Updated build ready.' }
            : prev
        );
        setRestartPhase('Updated VoxForge instance launched. Reload window if still open.');
        return;
      }
      try {
        const r = await fetch(healthUrl, { cache: 'no-store' });
        if (r.ok) {
          setRestartPhase('Updated build online — reloading…');
          window.location.reload();
          return;
        }
      } catch {
        // Expected briefly while process swaps and boots
      }
      pollTimerRef.current = window.setTimeout(pollReconnect, 750);
    };
    pollTimerRef.current = window.setTimeout(pollReconnect, 1300);
  }, []);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
      }
    };
  }, []);

  // Poll the server-side self-update progress state while an apply/restart is
  // in flight so the UI can animate real phases (download %, verify, install,
  // restart) instead of only a static spinner.
  useEffect(() => {
    if (!isOpen || (!isApplying && !isRestarting)) return;
    let cancelled = false;
    let timer: number | null = null;
    const pollProgress = async () => {
      try {
        const snapshot = await api.getSystemUpdateProgress();
        if (!cancelled) {
          progressPollFailedRef.current = false;
          setProgress((prev) => {
            if (snapshot.active) return snapshot;
            if (snapshot.phase === 'error') return snapshot;
            if (snapshot.phase === 'installed' && (!prev || prev.phase !== 'restarting')) {
              return snapshot;
            }
            return prev ?? snapshot;
          });
        }
      } catch (e) {
        // The server intentionally goes offline during the process swap; keep
        // the last live snapshot and retry until the reconnect poll reloads.
        if (!cancelled && !progressPollFailedRef.current) {
          progressPollFailedRef.current = true;
          console.warn('Update progress poll failed; server may be restarting', e);
        }
      }
      if (!cancelled) {
        timer = window.setTimeout(pollProgress, UPDATE_PROGRESS_POLL_MS);
      }
    };
    void pollProgress();
    return () => {
      cancelled = true;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };
  }, [isOpen, isApplying, isRestarting]);

  const handleApplyAndRestart = useCallback(async () => {
    if (isApplying || isRestarting || !updateInfo?.asset_url || !updateInfo?.checksum_sha256) return;
    const initialMessage = `Downloading, verifying & installing v${
      updateInfo?.latest_version || 'latest'
    } — will restart automatically…`;
    progressPollFailedRef.current = false;
    setErrorMsg(null);
    setCheckError(null);
    setApplyResult(null);
    setIsApplying(true);
    setRestartPhase(initialMessage);
    setProgress({
      active: true,
      phase: 'checking',
      version: updateInfo?.latest_version ?? null,
      asset_name: updateInfo?.asset_name || 'voxforge',
      bytes_downloaded: 0,
      total_bytes: updateInfo?.asset_size_bytes ?? null,
      percent: null,
      message: initialMessage,
      error: null,
      updated_at: new Date().toISOString(),
    });
    try {
      const res = await api.applySystemUpdate(true);
      setApplyResult(res);
      if (res.restarting) {
        setIsRestarting(true);
        const restartMessage = `Update installed — restarting VoxForge v${res.new_version} automatically…`;
        setRestartPhase(restartMessage);
        setProgress((prev) => ({
          active: true,
          phase: 'restarting',
          version: res.new_version,
          asset_name: res.asset_name || prev?.asset_name || 'voxforge',
          bytes_downloaded: prev?.total_bytes ?? prev?.bytes_downloaded ?? 0,
          total_bytes: prev?.total_bytes ?? null,
          percent: 100,
          message: restartMessage,
          error: null,
          updated_at: new Date().toISOString(),
        }));
        startHealthReconnectPoll();
      } else if (res.restart_required) {
        setIsRestarting(true);
        const restartMessage = 'Launching updated VoxForge build automatically…';
        setRestartPhase(restartMessage);
        setProgress((prev) => ({
          active: true,
          phase: 'restarting',
          version: res.new_version,
          asset_name: res.asset_name || prev?.asset_name || 'voxforge',
          bytes_downloaded: prev?.total_bytes ?? prev?.bytes_downloaded ?? 0,
          total_bytes: prev?.total_bytes ?? null,
          percent: 100,
          message: restartMessage,
          error: null,
          updated_at: new Date().toISOString(),
        }));
        await api.restartSystemServer();
        startHealthReconnectPoll();
      } else {
        // Applied but no restart was needed/started: do not leave the initial
        // "downloading…" string behind as a success card.
        setRestartPhase(null);
        setIsRestarting(false);
      }
    } catch (err: any) {
      const message = err?.message || 'Failed installing software update';
      setRestartPhase(null);
      setIsRestarting(false);
      setProgress((prev) =>
        prev
          ? { ...prev, active: false, phase: 'error', error: message, message: 'Update failed.' }
          : null
      );
      setErrorMsg(message);
    } finally {
      setIsApplying(false);
    }
  }, [
    isApplying,
    isRestarting,
    startHealthReconnectPoll,
    updateInfo?.asset_size_bytes,
    updateInfo?.asset_name,
    updateInfo?.asset_url,
    updateInfo?.checksum_sha256,
    updateInfo?.latest_version,
  ]);

  const handleCheckNow = async () => {
    setCheckError(null);
    setErrorMsg(null);
    setApplyResult(null);
    setRestartPhase(null);
    setProgress(null);
    try {
      await onRefresh(true);
    } catch (err: any) {
      setCheckError(err?.message || 'Could not check for software updates');
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    // Escape is the standard dismiss for this app's dialogs (API docs, command
    // palette, pronunciation lexicon). The update manager was the outlier.
    // Blocked while an update/restart is in flight so a stray key press cannot
    // hide progress the state machine is still driving.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (isApplying || isRestarting) return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isApplying, isRestarting, onClose]);

  if (!isOpen) return null;

  const handleRestartFallback = async () => {
    if (isRestarting) return;
    setErrorMsg(null);
    setCheckError(null);
    setIsRestarting(true);
    const restartMessage = 'Restarting VoxForge automatically…';
    setRestartPhase(restartMessage);
    setProgress((prev) => ({
      active: true,
      phase: 'restarting',
      version: updateInfo?.latest_version ?? prev?.version ?? null,
      asset_name: updateInfo?.asset_name || prev?.asset_name || 'voxforge',
      bytes_downloaded: prev?.bytes_downloaded ?? 0,
      total_bytes: prev?.total_bytes ?? null,
      percent: 100,
      message: restartMessage,
      error: null,
      updated_at: new Date().toISOString(),
    }));
    try {
      await api.restartSystemServer();
      startHealthReconnectPoll();
    } catch (err: any) {
      setIsRestarting(false);
      setRestartPhase(null);
      setProgress((prev) =>
        prev
          ? { ...prev, active: false, phase: 'error', error: err?.message || null }
          : prev
      );
      setErrorMsg(err?.message || 'Automatic restart failed; please reopen VoxForge manually.');
    }
  };

  const installedVersion = updateInfo?.current_version || __APP_VERSION__;
  const latestVersion = updateInfo?.latest_version || installedVersion;
  const hasUpdate = Boolean(updateInfo?.update_available);

  const isUpdatingActive = isApplying || isRestarting;
  const requestClose = () => {
    if (isUpdatingActive) return;
    onClose();
  };
  const liveProgress =
    isUpdatingActive && progress && progress.phase !== 'error' ? progress : null;
  const currentPhase = liveProgress?.phase || (isRestarting ? 'restarting' : 'checking');
  const activeStage = UPDATE_STAGE_BY_PHASE[currentPhase] ?? 0;
  const phaseLabel = UPDATE_PHASE_LABEL[currentPhase] || 'Updating VoxForge';
  const statusMessage = liveProgress?.message || restartPhase || 'Updating VoxForge…';
  const rawPercent = liveProgress?.percent;
  const progressPercent =
    typeof rawPercent === 'number' && Number.isFinite(rawPercent)
      ? Math.max(0, Math.min(100, rawPercent))
      : null;
  const showSuccessCard =
    !isUpdatingActive && !errorMsg && Boolean(applyResult || restartPhase);
  const successMessage =
    restartPhase || applyResult?.message || 'Update installed successfully.';

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/75 backdrop-blur-sm p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Software update manager"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isUpdatingActive) requestClose();
      }}
    >
      <div className="w-full max-w-xl bg-surface border border-line-strong rounded-lg shadow-xl overflow-hidden text-content vf-modal-enter">
        {/* Header */}
        <div className="px-5 py-4 bg-app border-b border-line flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-md bg-elevated border border-line text-content-secondary">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-content">
                Software Updates
              </h2>
              <p className="text-2xs text-content-secondary">
                SHA-256 verified updates (unsigned unless a signing cert is configured)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={requestClose}
            disabled={isUpdatingActive}
            className="p-1.5 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            aria-label="Close software update manager"
            title={isUpdatingActive ? 'Update in progress — wait for completion' : 'Close'}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
          <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-line bg-app border border-line rounded-lg">
            <div className="p-3">
              <div className="text-2xs text-content-muted">Installed</div>
              <div className="text-base font-semibold font-mono vf-tnum text-content mt-1">
                v{installedVersion}
              </div>
              <div className="text-2xs font-mono text-content-secondary mt-0.5">
                {updateInfo ? `${updateInfo.platform}/${updateInfo.arch}` : 'detecting...'}
              </div>
            </div>

            <div className="p-3">
              <div className="text-2xs text-content-muted">Available Version</div>
              <div
                className={`text-base font-semibold font-mono vf-tnum mt-1 ${
                  hasUpdate ? 'text-content' : 'text-content-secondary'
                }`}
              >
                {updateInfo?.latest_version ? `v${latestVersion}` : 'Unavailable'}
              </div>
              <div className="text-2xs text-content-secondary mt-0.5">
                {updateInfo?.check_status || 'pending'}
              </div>
            </div>

            <div className="p-3 min-w-0">
              <div className="text-2xs text-content-muted">Install Mode</div>
              <div className="text-xs font-medium text-content mt-1.5 truncate">
                {updateInfo?.install_mode || 'standalone_binary'}
              </div>
              <div className="text-2xs text-content-muted truncate mt-0.5" title={updateInfo?.executable_path}>
                {updateInfo?.can_self_update ? '1-click auto-update ready' : 'Managed / Dev build'}
              </div>
            </div>
          </div>

          {(checkError || refreshError) && (
            <div
              role="alert"
              className="bg-danger/10 border border-danger/30 rounded-lg p-3 flex items-start space-x-2 text-xs font-mono text-danger"
            >
              <AlertTriangle className="w-4 h-4 text-danger shrink-0 mt-0.5" />
              <span>Update check failed: {checkError || refreshError}</span>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="bg-danger/10 border border-danger/30 rounded-lg p-3 flex items-start space-x-2 text-xs font-mono text-danger"
            >
              <AlertTriangle className="w-4 h-4 text-danger shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {updateInfo?.error && (
            <div className="bg-well border border-line rounded-lg p-3 flex items-start space-x-2 text-xs font-mono text-content-secondary">
              <AlertTriangle className="w-4 h-4 text-caution shrink-0 mt-0.5" />
              <span>{updateInfo.error}</span>
            </div>
          )}

          {liveProgress && (
            <div
              className="relative overflow-hidden bg-well border border-line rounded-lg p-3.5 space-y-3"
              role="status"
              aria-live="polite"
              aria-busy="true"
            >
              <div className="vf-update-scan absolute inset-0" aria-hidden="true" />
              <div className="relative flex items-start space-x-3">
                <div className="relative shrink-0">
                  <span
                    className="absolute inset-0 rounded-full bg-brand/20 vf-update-halo"
                    aria-hidden="true"
                  />
                  <div className="relative w-9 h-9 rounded-full border border-line-strong bg-surface flex items-center justify-center text-brand">
                    {currentPhase === 'restarting' ? (
                      <RotateCcw className="w-4 h-4 animate-spin" />
                    ) : currentPhase === 'verifying' ? (
                      <ShieldCheck className="w-4 h-4 animate-pulse" />
                    ) : currentPhase === 'downloading' || currentPhase === 'installing' ? (
                      <Download className="w-4 h-4 animate-pulse" />
                    ) : (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    )}
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-2xs font-mono uppercase tracking-wider text-content-secondary">
                      {phaseLabel}
                    </span>
                    <span className="text-2xs font-mono vf-tnum text-content">
                      {progressPercent != null
                        ? `${Math.round(progressPercent)}%`
                        : 'In progress'}
                    </span>
                  </div>
                  <div className="mt-0.5 text-xs font-mono font-bold text-content flex items-start gap-1.5">
                    <span className="min-w-0 break-words">{statusMessage}</span>
                    <span className="vf-update-dots mt-1.5 shrink-0" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                  </div>
                  {currentPhase === 'restarting' && (
                    <div className="mt-1 text-2xs font-mono text-content-secondary">
                      Waiting for the updated server to answer — this window reloads automatically.
                    </div>
                  )}
                </div>
              </div>

              <div
                className="relative h-2 rounded-full bg-ink-1000/70 border border-line overflow-hidden"
                role="progressbar"
                aria-label="Software update progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPercent != null ? Math.round(progressPercent) : undefined}
                aria-valuetext={progressPercent != null ? `${Math.round(progressPercent)}%` : phaseLabel}
              >
                {progressPercent != null ? (
                  <div
                    className="h-full rounded-full bg-brand vf-update-bar transition-[width] duration-300 ease-out"
                    style={{ width: `${Math.max(4, progressPercent)}%` }}
                  />
                ) : (
                  <div className="h-full w-1/3 rounded-full bg-brand vf-update-sweep" />
                )}
              </div>

              <ol className="relative grid grid-cols-4 gap-1.5" aria-label="Update stages">
                {UPDATE_STAGES.map((stage, idx) => {
                  const state =
                    idx < activeStage ? 'done' : idx === activeStage ? 'active' : 'pending';
                  return (
                    <li key={stage.key} className="space-y-1.5">
                      <div
                        className={`relative h-1 rounded-full overflow-hidden ${
                          state === 'done'
                            ? 'bg-brand'
                            : state === 'active'
                            ? 'bg-elevated'
                            : 'bg-elevated'
                        }`}
                      >
                        {state === 'active' && (
                          <div className="absolute inset-y-0 left-0 w-1/2 rounded-full bg-brand vf-update-sweep" />
                        )}
                      </div>
                      <div
                        className={`flex items-center space-x-1 text-2xs font-mono ${
                          state === 'done'
                            ? 'text-content-secondary'
                            : state === 'active'
                            ? 'text-content'
                            : 'text-content-muted/70'
                        }`}
                      >
                        {state === 'done' ? (
                          <Check className="w-2.5 h-2.5 shrink-0" />
                        ) : state === 'active' ? (
                          <Loader2 className="w-2.5 h-2.5 shrink-0 animate-spin text-content-muted" />
                        ) : (
                          <span className="w-1.5 h-1.5 rounded-full bg-content-muted/30 shrink-0" />
                        )}
                        <span className="truncate">{stage.label}</span>
                      </div>
                    </li>
                  );
                })}
              </ol>

              {applyResult?.sha256 && (
                <div
                  className="relative text-2xs font-mono text-content-secondary truncate"
                  title={applyResult.sha256}
                >
                  SHA-256 Verified:{' '}
                  <span className="text-content">{applyResult.sha256.slice(0, 16)}…</span>
                </div>
              )}
            </div>
          )}

          {showSuccessCard && (
            <div className="bg-well border border-line rounded-lg p-3.5 space-y-2">
              <div className="flex items-center space-x-2 text-xs font-mono font-semibold text-content">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-success" />
                <span>{successMessage}</span>
              </div>
              {applyResult?.sha256 && (
                <div className="text-2xs font-mono text-content-secondary truncate" title={applyResult.sha256}>
                  SHA-256 Verified: <span className="text-content">{applyResult.sha256.slice(0, 16)}…</span>
                </div>
              )}
              {applyResult?.restart_required && !applyResult.restarting && !isRestarting && (
                <button
                  type="button"
                  onClick={handleRestartFallback}
                  className="vf-btn vf-btn-primary h-8 px-3 text-xs font-mono"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Restart Now</span>
                </button>
              )}
            </div>
          )}

          {/* Package & Integrity Summary */}
          <div className="bg-app border border-line rounded-lg p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs font-mono">
              <span className="text-content-secondary text-2xs">Update Package</span>
              {updateInfo?.asset_size_bytes ? (
                <span className="text-content-secondary text-2xs">
                  {(updateInfo.asset_size_bytes / (1024 * 1024)).toFixed(2)} MB
                </span>
              ) : null}
            </div>
            <div className="flex items-center justify-between font-mono text-xs">
              <span className="text-content font-semibold">{updateInfo?.asset_name || 'voxforge'}</span>
              <span className="text-content-secondary text-2xs">
                {updateInfo?.checksum_sha256 ? 'SHA-256 Verified' : 'Checksum Pending'}
              </span>
            </div>
            {updateInfo?.checksum_sha256 && (
              <div className="text-2xs font-mono text-content-muted bg-surface px-2.5 py-1.5 rounded border border-line break-all">
                SHA-256: <span className="text-content">{updateInfo.checksum_sha256}</span>
              </div>
            )}
          </div>

          {updateInfo?.release_notes && (
            <div className="bg-app border border-line rounded-lg p-3.5 space-y-1.5">
              <div className="text-2xs font-mono text-content-secondary">What&apos;s New</div>
              <pre className="text-2xs font-mono text-content-secondary whitespace-pre-wrap leading-relaxed max-h-32 overflow-y-auto">
                {updateInfo.release_notes}
              </pre>
            </div>
          )}

          {!updateInfo?.can_self_update && updateInfo?.update_hint && (
            <div className="bg-app border border-line rounded-lg p-3">
              <p className="text-2xs font-mono text-content-muted">{updateInfo.update_hint}</p>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-app border-t border-line flex items-center justify-between">
          <button
            type="button"
            onClick={handleCheckNow}
            disabled={isChecking || isApplying || isRestarting}
            className="vf-btn"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-content-muted ${isChecking ? 'animate-spin' : ''}`} />
            <span>{isChecking ? 'Checking…' : 'Check Now'}</span>
          </button>

          <div className="flex items-center space-x-2">
            {hasUpdate && updateInfo?.can_self_update && !applyResult && (() => {
              const packageReady = Boolean(updateInfo?.asset_url && updateInfo?.checksum_sha256);
              return (
                <button
                  type="button"
                  onClick={handleApplyAndRestart}
                  disabled={isApplying || isRestarting || !packageReady}
                  title={
                    !packageReady && !isApplying && !isRestarting
                      ? 'Release asset or SHA-256 checksum is still uploading. Click Check Now in a few minutes.'
                      : undefined
                  }
                  className="vf-btn vf-btn-primary"
                >
                  {isApplying || isRestarting || !packageReady ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {isApplying || isRestarting
                      ? progressPercent != null
                        ? `Updating & Restarting (${Math.round(progressPercent)}%)…`
                        : 'Updating & Restarting…'
                      : packageReady
                      ? `Update & Restart (v${latestVersion})`
                      : 'Waiting for release upload…'}
                  </span>
                </button>
              );
            })()}
            <button
              type="button"
              onClick={requestClose}
              disabled={isUpdatingActive}
              className="vf-btn vf-btn-quiet disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
