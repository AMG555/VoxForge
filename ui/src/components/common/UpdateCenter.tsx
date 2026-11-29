import React, { useState } from 'react';
import {
  X,
  RefreshCw,
  Download,
  ShieldCheck,
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  Terminal,
  Copy,
  Check,
  RotateCcw,
} from 'lucide-react';
import { SystemUpdateApplyResult, SystemUpdateInfo } from '../../types';
import { api } from '../../services/api';

interface UpdateCenterProps {
  isOpen: boolean;
  onClose: () => void;
  updateInfo: SystemUpdateInfo | null;
  onRefresh: (force?: boolean) => Promise<void>;
  isChecking: boolean;
}

export const UpdateCenter: React.FC<UpdateCenterProps> = ({
  isOpen,
  onClose,
  updateInfo,
  onRefresh,
  isChecking,
}) => {
  const [isApplying, setIsApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<SystemUpdateApplyResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  if (!isOpen) return null;

  const isWindows = updateInfo?.platform === 'windows';
  const cliCommand = isWindows
    ? 'powershell -c "irm https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/install.ps1 | iex"'
    : 'curl -fsSL https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/install.sh | sh';

  const handleCopyCommand = () => {
    navigator.clipboard.writeText(cliCommand).catch(() => {});
    setCopiedCmd(true);
    setTimeout(() => setCopiedCmd(false), 1800);
  };

  const handleApplyUpdate = async () => {
    setErrorMsg(null);
    setApplyResult(null);
    setIsApplying(true);
    try {
      const res = await api.applySystemUpdate(false);
      setApplyResult(res);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed installing release update');
    } finally {
      setIsApplying(false);
    }
  };

  const handleRestartServer = async () => {
    setErrorMsg(null);
    try {
      await api.restartSystemServer();
      setTimeout(() => {
        window.location.reload();
      }, 2200);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Automatic restart failed; please restart the server manually.');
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
      aria-label="VoxForge Enterprise Release Manager"
    >
    <div className="w-full max-w-2xl bg-surface border border-line rounded-xl shadow-2xl overflow-hidden text-content">
        {/* Header */}
        <div className="px-5 py-4 bg-app border-b border-line flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-lg bg-brand/10 border border-brand/30 text-brand">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold tracking-wider font-mono text-content">
                Release & Auto-Update Manager
              </h2>
                <p className="text-2xs font-mono text-content-secondary">
                GitHub Releases telemetry with SHA-256 checksum verification
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors"
            aria-label="Close release manager"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
          {/* Version Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="bg-app border border-line rounded-lg p-3">
              <div className="text-2xs font-mono text-content-muted">Installed Build</div>
              <div className="text-base font-bold font-mono text-content mt-1">
                v{installedVersion}
              </div>
                <div className="text-2xs font-mono text-content-secondary mt-0.5">
                {updateInfo ? `${updateInfo.platform}/${updateInfo.arch}` : 'detecting...'}
              </div>
            </div>

              <div className="bg-app border border-line rounded-lg p-3">
                <div className="text-2xs font-mono text-content-muted">GitHub Latest</div>
              <div
                className={`text-base font-bold font-mono mt-1 ${
                  hasUpdate ? 'text-brand' : 'text-success'
                }`}
              >
                {updateInfo?.latest_version ? `v${latestVersion}` : 'Unavailable'}
              </div>
                <div className="text-2xs font-mono text-content-secondary mt-0.5">
                Status: {updateInfo?.check_status || 'pending'}
              </div>
            </div>

              <div className="bg-app border border-line rounded-lg p-3">
                <div className="text-2xs font-mono text-content-muted">Install Topology</div>
              <div className="text-xs font-bold font-mono text-info mt-1.5">
                {updateInfo?.install_mode || 'standalone_binary'}
              </div>
                <div className="text-2xs font-mono text-content-muted truncate mt-0.5" title={updateInfo?.executable_path}>
                {updateInfo?.can_self_update ? 'In-app update enabled' : 'Managed / Dev runtime'}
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

          {applyResult && (
            <div className="bg-success/10 border border-success/30 rounded-lg p-3.5 space-y-2">
              <div className="flex items-center space-x-2 text-xs font-mono font-bold text-success">
                <CheckCircle2 className="w-4 h-4" />
                <span>{applyResult.message}</span>
              </div>
              {applyResult.sha256 && (
                <div className="text-2xs font-mono text-content-secondary break-all">
                  SHA-256 Verified: <span className="text-content">{applyResult.sha256}</span>
                </div>
              )}
              {applyResult.restart_required && (
                <button
                  type="button"
                  onClick={handleRestartServer}
                  className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded bg-success hover:bg-success text-ink-1000 text-xs font-mono font-bold transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Restart Server Now</span>
                </button>
              )}
            </div>
          )}

          {/* Asset & SHA-256 Verification Details */}
          <div className="bg-app border border-line rounded-lg p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs font-mono">
              <span className="text-content-secondary text-2xs">Target Release Artifact</span>
              {updateInfo?.asset_size_bytes ? (
                <span className="text-content-secondary text-2xs">
                  {(updateInfo.asset_size_bytes / (1024 * 1024)).toFixed(2)} MB
                </span>
              ) : null}
            </div>
            <div className="flex items-center justify-between font-mono text-xs">
              <span className="text-content font-semibold">{updateInfo?.asset_name || 'voxforge'}</span>
              <a
                href={updateInfo?.release_url || 'https://github.com/AMG555/VoxForge/releases/latest'}
                target="_blank"
                rel="noopener noreferrer"
                className="text-brand hover:text-brand flex items-center space-x-1 text-2xs"
              >
                <span>Open GitHub Release</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
            {updateInfo?.checksum_sha256 && (
              <div className="text-2xs font-mono text-content-muted bg-surface px-2.5 py-1.5 rounded border border-line break-all">
                SHA-256: <span className="text-success">{updateInfo.checksum_sha256}</span>
              </div>
            )}
          </div>

          {updateInfo?.release_notes && (
            <div className="bg-app border border-line rounded-lg p-3.5 space-y-1.5">
              <div className="text-2xs font-mono text-content-secondary">Release Notes</div>
                <pre className="text-2xs font-mono text-content-secondary whitespace-pre-wrap leading-relaxed max-h-32 overflow-y-auto">
                {updateInfo.release_notes}
              </pre>
            </div>
          )}

          {/* Enterprise CLI Update Command Fallback */}
          <div className="bg-app border border-line rounded-lg p-3.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-2xs font-mono text-content-secondary flex items-center space-x-1.5">
                <Terminal className="w-3.5 h-3.5 text-brand" />
                <span>One-Line Terminal Upgrade ({isWindows ? 'PowerShell' : 'POSIX Shell'})</span>
              </span>
              <button
                type="button"
                onClick={handleCopyCommand}
                className="inline-flex items-center space-x-1 text-2xs font-mono text-brand hover:text-brand"
              >
                {copiedCmd ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                <span>{copiedCmd ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
              <code className="block text-2xs font-mono text-info bg-surface px-2.5 py-2 rounded border border-line break-all select-all">
              {cliCommand}
            </code>
              <p className="text-2xs font-mono text-content-muted">{updateInfo?.update_hint}</p>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-app border-t border-line flex items-center justify-between">
          <button
            type="button"
            onClick={() => onRefresh(true)}
            disabled={isChecking || isApplying}
            className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded bg-elevated hover:bg-line border border-line-strong text-xs font-mono text-content disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-brand ${isChecking ? 'animate-spin' : ''}`} />
            <span>{isChecking ? 'Checking...' : 'Check Now'}</span>
          </button>

          <div className="flex items-center space-x-2">
            {applyResult?.status === 'applied' && applyResult.restart_required ? (
              <button
                type="button"
                onClick={handleRestartServer}
                className="inline-flex items-center space-x-1.5 px-4 py-1.5 rounded bg-success hover:bg-success text-ink-1000 text-xs font-mono font-bold transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Restart Server Now</span>
              </button>
            ) : (
              hasUpdate &&
              updateInfo?.can_self_update && (
                <button
                  type="button"
                  onClick={handleApplyUpdate}
                  disabled={isApplying}
                  className="inline-flex items-center space-x-1.5 px-4 py-1.5 rounded bg-brand hover:bg-brand text-ink-1000 text-xs font-mono font-bold disabled:opacity-50 transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>
                    {isApplying ? 'Verifying & Installing...' : `Install Update v${latestVersion}`}
                  </span>
                </button>
              )
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded bg-elevated hover:bg-line text-xs font-mono text-content-secondary hover:text-content transition-colors"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
