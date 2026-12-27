import type { InstallProgress } from '../types';

export type InstallProgressLike = Pick<
  InstallProgress,
  'phase' | 'bytes_downloaded' | 'bytes_per_sec' | 'message'
> &
  Partial<Pick<InstallProgress, 'stalled' | 'percent' | 'total_bytes' | 'eta_secs'>>;

/** Phases where an install still owns its files and should be shown as active. */
export function isActiveInstallPhase(phase: string | null | undefined): boolean {
  return (
    phase === 'queued' ||
    phase === 'downloading' ||
    phase === 'assembling' ||
    phase === 'verifying'
  );
}

export function isInstallWorking(progress: InstallProgress | null | undefined): boolean {
  return Boolean(progress) && isActiveInstallPhase(progress?.phase);
}

/**
 * Honest one-line phase label. This replaces treating every non-terminal phase
 * as "downloading", which used to show "Queued / Verifying" rows as stalled
 * transfers.
 */
export function installPhaseLabel(progress: InstallProgressLike): string {
  switch (progress.phase) {
    case 'queued':
      return 'Queued';
    case 'assembling':
      return 'Assembling ranges';
    case 'verifying':
      return 'Verifying checksum';
    case 'downloading':
      return 'Downloading';
    case 'installed':
      return 'Installed';
    case 'failed':
      return 'Failed';
    default:
      return progress.phase || 'Preparing';
  }
}

/**
 * Secondary status text. Stalled is only reported when the server explicitly
 * flagged a real idle interval; a zero rate while a new connection warms up or
 * during assembly is not a stall.
 */
export function installFooterStatus(
  progress: InstallProgressLike,
  formatBytes: (bytes: number) => string
): string {
  if (progress.phase === 'queued') return 'Waiting in queue';
  if (progress.phase === 'assembling') {
    return progress.message && progress.message.toLowerCase().includes('assembl')
      ? progress.message
      : 'Assembling downloaded ranges';
  }
  if (progress.phase === 'verifying') return 'Verifying checksum';
  if (progress.phase !== 'downloading') return progress.message || '';

  if (progress.stalled === true) return 'stalled';
  if (progress.bytes_per_sec > 0) return `${formatBytes(progress.bytes_per_sec)}/s`;
  if (progress.bytes_downloaded > 0) return 'receiving…';
  return 'starting…';
}

/** Progress headline including transferred bytes while downloading. */
export function installHeadline(
  progress: InstallProgressLike,
  formatBytes: (bytes: number) => string
): string {
  if (progress.phase === 'downloading') {
    const downloaded = formatBytes(progress.bytes_downloaded);
    return progress.total_bytes
      ? `Downloading ${downloaded} / ${formatBytes(progress.total_bytes)}`
      : `Downloading ${downloaded}`;
  }
  return installPhaseLabel(progress);
}
