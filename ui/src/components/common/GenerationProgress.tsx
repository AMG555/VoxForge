import React from 'react';
import { Loader2, Square } from 'lucide-react';

export interface GenerationProgressProps {
  /** Short heading, e.g. "Rendering dub". */
  title: string;
  /** Human-readable current pipeline stage (also used as aria-valuetext). */
  stageLabel: string;
  /** Optional current item detail, e.g. line 2 of 4 · Maya. */
  detail?: string;
  /** Number of completed units (lines, clips, chapters). */
  completed: number;
  /** Total units in this render. */
  total: number;
  /** 0-100 pipeline progress. */
  percent: number;
  elapsedSecs: number;
  /** Plural unit for the count, e.g. "lines", "clips", "chapters". */
  unitLabel: string;
  onCancel?: () => void;
  cancelLabel?: string;
  testId?: string;
  barTestId?: string;
  className?: string;
}

/**
 * Shared, prominent generation progress panel used by Dubbing, Audiobooks, and
 * the Stories & Podcasts timeline. Exposes a real ARIA progressbar with a
 * monotonic percent, stage text, count, elapsed time, and optional cancel.
 */
export const GenerationProgress: React.FC<GenerationProgressProps> = ({
  title,
  stageLabel,
  detail,
  completed,
  total,
  percent,
  elapsedSecs,
  unitLabel,
  onCancel,
  cancelLabel = 'Cancel render',
  testId = 'generation-progress',
  barTestId,
  className = '',
}) => {
  const clampedPercent = Number.isFinite(percent)
    ? Math.max(0, Math.min(100, Math.round(percent)))
    : 0;
  const safeTotal = Math.max(0, total);
  const safeCompleted = Math.max(0, Math.min(safeTotal, completed));
  const countLabel = `${safeCompleted}/${safeTotal} ${unitLabel}`;
  const valueText = `${stageLabel} — ${countLabel} (${clampedPercent}%)`;

  return (
    <section
      className={`rounded-lg border border-brand/40 bg-surface overflow-hidden ${className}`}
      data-testid={testId}
      aria-busy="true"
    >
      <div className="px-3.5 py-3 space-y-2.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-content">
              <Loader2 className="w-3.5 h-3.5 text-brand animate-spin shrink-0" />
              <span className="truncate">{title}</span>
            </div>
            <p
              className="text-2xs text-content-secondary mt-0.5 break-words"
              role="status"
              aria-live="polite"
            >
              {detail || stageLabel}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span
              className="text-xs font-mono font-semibold text-content vf-tnum"
              data-testid={testId ? `${testId}-percent` : undefined}
            >
              {clampedPercent}%
            </span>
            {onCancel && (
              <button
                type="button"
                onClick={onCancel}
                className="vf-btn vf-tint-danger h-7 px-2.5 text-2xs"
                title={cancelLabel}
                data-testid={testId ? `${testId}-cancel` : undefined}
              >
                <Square className="w-3 h-3 fill-current" />
                <span>{cancelLabel}</span>
              </button>
            )}
          </div>
        </div>

        <div
          role="progressbar"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={clampedPercent}
          aria-valuetext={valueText}
          className="relative h-2 rounded-full bg-well border border-line overflow-hidden"
          data-testid={barTestId || (testId ? `${testId}-bar` : undefined)}
        >
          <div
            className="relative h-full rounded-full bg-brand vf-progress-fill transition-[width] duration-300"
            style={{ width: `${clampedPercent}%` }}
          />
          <div className="vf-progress-scan pointer-events-none absolute inset-0" aria-hidden="true" />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-2xs font-mono text-content-muted vf-tnum">
          <span className="min-w-0 break-words">{stageLabel}</span>
          <span className="shrink-0">
            {countLabel} · {elapsedSecs}s elapsed
          </span>
        </div>
      </div>
    </section>
  );
};
