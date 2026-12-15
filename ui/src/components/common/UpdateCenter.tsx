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
} from 'lucide-react';
import { SystemUpdateApplyResult, SystemUpdateInfo } from '../../types';
import { api, getApiBaseUrl } from '../../services/api';

interface UpdateCenterProps {
  isOpen: boolean;
  onClose: () => void;
  updateInfo: SystemUpdateInfo | null;
  onRefresh: (force?: boolean) => Promise<void>;
  isChecking: boolean;
  autoStartUpdate?: boolean;
}

export const UpdateCenter: React.FC<UpdateCenterProps> = ({
  isOpen,
  onClose,
  updateInfo,
  onRefresh,
  isChecking,
  autoStartUpdate = false,
}) => {
  const [isApplying, setIsApplying] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);
  const [restartPhase, setRestartPhase] = useState<string | null>(null);
  const [applyResult, setApplyResult] = useState<SystemUpdateApplyResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const autoTriggeredRef = useRef(false);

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

  useEffect(() => {
    if (!isOpen) {
      autoTriggeredRef.current = false;
    }
  }, [isOpen]);

  const handleApplyAndRestart = useCallback(async () => {
    if (isApplying || isRestarting) return;
    setErrorMsg(null);
    setApplyResult(null);
    setIsApplying(true);
    setRestartPhase(
      `Downloading, verifying & installing v${updateInfo?.latest_version || 'latest'} — will restart automatically…`
    );
    try {
      const res = await api.applySystemUpdate(true);
      setApplyResult(res);
      if (res.restarting) {
        setIsRestarting(true);
        setRestartPhase(`Update installed — restarting VoxForge v${res.new_version} automatically…`);
        startHealthReconnectPoll();
      } else if (res.restart_required) {
        setIsRestarting(true);
        setRestartPhase('Launching updated VoxForge build automatically…');
        await api.restartSystemServer();
        startHealthReconnectPoll();
      }
    } catch (err: any) {
      setRestartPhase(null);
      setIsRestarting(false);
      setErrorMsg(err?.message || 'Failed installing software update');
    } finally {
      setIsApplying(false);
    }
  }, [isApplying, isRestarting, startHealthReconnectPoll, updateInfo?.latest_version]);

  useEffect(() => {
    if (
      isOpen &&
      autoStartUpdate &&
      !autoTriggeredRef.current &&
      updateInfo?.update_available &&
      updateInfo?.can_self_update &&
      !isApplying &&
      !isRestarting
    ) {
      autoTriggeredRef.current = true;
      void handleApplyAndRestart();
    }
  }, [
    isOpen,
    autoStartUpdate,
    updateInfo?.update_available,
    updateInfo?.can_self_update,
    isApplying,
    isRestarting,
    handleApplyAndRestart,
  ]);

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
    setIsRestarting(true);
    setRestartPhase('Restarting VoxForge automatically…');
    try {
      await api.restartSystemServer();
      startHealthReconnectPoll();
    } catch (err: any) {
      setIsRestarting(false);
      setRestartPhase(null);
      setErrorMsg(err?.message || 'Automatic restart failed; please reopen VoxForge manually.');
    }
  };

  const installedVersion = updateInfo?.current_version || __APP_VERSION__;
  const latestVersion = updateInfo?.latest_version || installedVersion;
  const hasUpdate = Boolean(updateInfo?.update_available);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/75 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Software update manager"
    >
      <div className="w-full max-w-xl bg-surface border border-line rounded-xl shadow-2xl overflow-hidden text-content vf-modal-enter">
        {/* Header */}
        <div className="px-5 py-4 bg-app border-b border-line flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-lg bg-brand/10 border border-brand/30 text-brand">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-content">
                Software Updates
              </h2>
              <p className="text-2xs text-content-secondary">
                Automatic signed updates with SHA-256 verification
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors"
            aria-label="Close software update manager"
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
                  hasUpdate ? 'text-brand' : 'text-success'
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

          {errorMsg && (
            <div className="bg-danger/10 border border-danger/30 rounded-lg p-3 flex items-start space-x-2 text-xs font-mono text-danger">
              <AlertTriangle className="w-4 h-4 text-danger shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {updateInfo?.error && (
            <div className="bg-brand/10 border border-brand/30 rounded-lg p-3 flex items-start space-x-2 text-xs font-mono text-brand">
              <AlertTriangle className="w-4 h-4 text-brand shrink-0 mt-0.5" />
              <span>{updateInfo.error}</span>
            </div>
          )}

          {(isApplying || isRestarting || applyResult) && (
            <div className="bg-success/10 border border-success/30 rounded-lg p-3.5 space-y-2">
              <div className="flex items-center space-x-2 text-xs font-mono font-bold text-success">
                {isApplying || isRestarting ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                )}
                <span>{restartPhase || applyResult?.message}</span>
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
                  className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded bg-success hover:bg-success text-ink-1000 text-xs font-mono font-bold transition-colors"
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
              <span className="text-success text-2xs">Signed &amp; Verified</span>
            </div>
            {updateInfo?.checksum_sha256 && (
              <div className="text-2xs font-mono text-content-muted bg-surface px-2.5 py-1.5 rounded border border-line break-all">
                SHA-256: <span className="text-success">{updateInfo.checksum_sha256}</span>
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
            onClick={() => onRefresh(true)}
            disabled={isChecking || isApplying || isRestarting}
            className="vf-btn"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-brand ${isChecking ? 'animate-spin' : ''}`} />
            <span>{isChecking ? 'Checking…' : 'Check Now'}</span>
          </button>

          <div className="flex items-center space-x-2">
            {hasUpdate && updateInfo?.can_self_update && !applyResult && (
              <button
                type="button"
                onClick={handleApplyAndRestart}
                disabled={isApplying || isRestarting}
                className="vf-btn vf-btn-primary"
              >
                {isApplying || isRestarting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>
                  {isApplying || isRestarting
                    ? 'Updating & Restarting…'
                    : `Update & Restart (v${latestVersion})`}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="vf-btn vf-btn-quiet"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
