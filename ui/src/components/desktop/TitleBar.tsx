import React from 'react';
import { Minus, Square, X, Cpu } from 'lucide-react';
import {
  closeDesktopWindow,
  minimizeDesktopWindow,
  toggleMaximizeDesktopWindow,
} from '../../services/desktopBridge';
import { useAppDispatch, useAppSelector } from '../../store';
import { useGetSetupStatusQuery } from '../../store/setupApi';
import { setWizardOpen } from '../../store/setupSlice';

export const TitleBar: React.FC = () => {
  const dispatch = useAppDispatch();
  const { isDesktop, desktopVersion } = useAppSelector((s) => s.setup);
  const { data: setupStatus } = useGetSetupStatusQuery(undefined, {
    skip: !isDesktop,
  });

  if (!isDesktop) return null;

  const activeProfile = setupStatus?.config?.runtime_profile || 'rust_core';
  const profileLabel =
    activeProfile === 'full_cloning'
      ? 'Rust + Full Sidecar'
      : activeProfile === 'core_neural' && setupStatus?.managed_venv_ready
        ? 'Rust + Neural Sidecar'
        : activeProfile === 'remote'
          ? 'Remote Server'
          : 'Native Rust Core';

  return (
    <div
      data-tauri-drag-region
      className="h-9 bg-ink-1000 border-b border-raised flex items-center justify-between pl-3 pr-0 select-none shrink-0 z-50"
    >
      <div data-tauri-drag-region className="flex items-center space-x-2.5 min-w-0">
        <span className="inline-flex items-center justify-center w-5 h-5 rounded bg-brand text-app font-bold text-2xs">
          VF
        </span>
        <span data-tauri-drag-region className="text-xs font-semibold text-content tracking-tight">
          VoxForge
        </span>
          <span className="text-2xs font-mono text-content-muted">v{desktopVersion}</span>
        <button
          type="button"
          onClick={() => dispatch(setWizardOpen(true))}
          className="inline-flex items-center space-x-1.5 px-2 py-0.5 rounded bg-surface hover:bg-elevated border border-line text-2xs font-mono text-success transition-colors"
          title="Runtime & Optional AI Extensions Setup"
        >
          <Cpu className="w-3 h-3" />
          <span>{profileLabel}</span>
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
