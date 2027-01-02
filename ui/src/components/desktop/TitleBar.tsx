import React from 'react';
import { Minus, Square, X } from 'lucide-react';
import {
  closeDesktopWindow,
  minimizeDesktopWindow,
  toggleMaximizeDesktopWindow,
} from '../../services/desktopBridge';
import { Logo } from '../common/Logo';
import { useAppDispatch, useAppSelector } from '../../store';
import { useGetSetupStatusQuery } from '../../store/setupApi';
import { setWizardOpen } from '../../store/setupSlice';

export const TitleBar: React.FC = () => {
  const dispatch = useAppDispatch();
  const { isDesktop, desktopVersion } = useAppSelector((s) => s.setup);
  const sidecarPhase = useAppSelector((s) => s.ui.sidecarPhase);
  const { data: setupStatus } = useGetSetupStatusQuery(undefined, {
    skip: !isDesktop,
  });

  if (!isDesktop) return null;

  const activeProfile = setupStatus?.config?.runtime_profile || 'rust_core';
  const isSidecarProfile =
    activeProfile === 'full_cloning' ||
    (activeProfile === 'core_neural' && Boolean(setupStatus?.managed_venv_ready));
  const baseProfileLabel =
    activeProfile === 'full_cloning'
      ? 'Full Sidecar'
      : activeProfile === 'core_neural' && setupStatus?.managed_venv_ready
        ? 'Neural Sidecar'
        : activeProfile === 'remote'
          ? 'Remote Host'
          : 'Rust Core';
  const profileBadge = !isSidecarProfile
    ? {
        dotClass: 'bg-success',
        label: baseProfileLabel,
        title: 'Configure local runtime or AI acceleration',
      }
    : sidecarPhase === 'ready'
      ? {
          dotClass: 'bg-success',
          label: baseProfileLabel,
          title: 'Neural sidecar ready — click to configure',
        }
      : sidecarPhase === 'starting'
        ? {
            dotClass: 'bg-caution animate-pulse',
            label: `${baseProfileLabel} · Starting`,
            title: 'Neural sidecar starting — click to configure',
          }
        : sidecarPhase === 'error'
          ? {
              dotClass: 'bg-danger',
              label: `${baseProfileLabel} · Error`,
              title: 'Neural sidecar failed to start — click to configure',
            }
          : sidecarPhase === 'offline'
            ? {
                dotClass: 'bg-caution',
                label: `${baseProfileLabel} · Offline`,
                title: 'Sidecar installed but stopped — click to configure',
              }
            : {
                dotClass: 'bg-content-muted',
                label: baseProfileLabel,
                title: 'Checking neural sidecar status — click to configure',
              };

  return (
    <div
      data-tauri-drag-region
      className="h-9 bg-ink-1000 border-b border-line flex items-center justify-between pl-3 pr-0 select-none shrink-0 z-50"
    >
      <div data-tauri-drag-region className="flex items-center gap-2 min-w-0">
        <Logo size={18} showText={false} className="shrink-0" />
        <span data-tauri-drag-region className="text-xs font-semibold text-content tracking-tight">
          VoxForge
        </span>
        <span className="text-2xs font-mono text-content-muted vf-tnum">v{desktopVersion}</span>
        <span className="text-line-strong">·</span>
        <button
          type="button"
          onClick={() => dispatch(setWizardOpen(true))}
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md hover:bg-elevated text-2xs text-content-secondary hover:text-content transition-colors"
          title={profileBadge.title}
        >
          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${profileBadge.dotClass}`} />
          <span>{profileBadge.label}</span>
        </button>
      </div>

      <div data-tauri-drag-region className="flex-1 h-full" />

      <div className="flex items-center h-full">
        <button
          type="button"
          onClick={minimizeDesktopWindow}
          aria-label="Minimize window"
          className="h-full px-3 inline-flex items-center justify-center text-content-secondary hover:text-content hover:bg-raised transition-colors"
        >
          <Minus className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={toggleMaximizeDesktopWindow}
          aria-label="Maximize or restore window"
          className="h-full px-3 inline-flex items-center justify-center text-content-secondary hover:text-content hover:bg-raised transition-colors"
        >
          <Square className="w-3 h-3" />
        </button>
        <button
          type="button"
          onClick={closeDesktopWindow}
          aria-label="Close window"
          className="h-full px-3.5 inline-flex items-center justify-center text-content-secondary hover:text-content hover:bg-danger transition-colors"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
