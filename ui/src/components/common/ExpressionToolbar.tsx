import React from 'react';
import { Sparkles, X, Check } from 'lucide-react';
import {
  DELIVERY_STYLE_PRESETS,
  type CueSuggestionResult,
} from '../../utils/expressionPresets';

/** Insert a cue tag at a textarea caret (wrapping selected text for `[whisper]`). */
export function insertCueIntoTextarea(
  el: HTMLTextAreaElement | null,
  currentValue: string,
  tag: string,
  onChange: (next: string) => void
): void {
  const start = el ? (el.selectionStart ?? currentValue.length) : currentValue.length;
  const end = el ? (el.selectionEnd ?? start) : start;
  const lo = Math.max(0, Math.min(currentValue.length, Math.min(start, end)));
  const hi = Math.max(lo, Math.min(currentValue.length, Math.max(start, end)));
  const before = currentValue.slice(0, lo);
  const selected = currentValue.slice(lo, hi);
  const after = currentValue.slice(hi);
  const body = tag === '[whisper]' && selected.length > 0 ? `[whisper]${selected}[/whisper]` : tag;
  const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const trail =
    after.length > 0 && !/^[\s.,!?;:\u0964\u0965\u06D4\u061F。，；：！？)\]]/.test(after) ? ' ' : '';
  const inserted = `${lead}${body}${trail}`;
  onChange(`${before}${inserted}${after}`);
  const nextCursor = before.length + inserted.length;
  if (el) {
    window.requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  }
}

interface DeliveryStyleSelectProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
  compact?: boolean;
  testId?: string;
}

export const DeliveryStyleSelect: React.FC<DeliveryStyleSelectProps> = ({
  id,
  value,
  onChange,
  ariaLabel = 'Delivery style',
  compact = false,
  testId,
}) => (
  <select
    id={id}
    value={value}
    onChange={(e) => onChange(e.target.value)}
    aria-label={ariaLabel}
    data-testid={testId}
    title={
      DELIVERY_STYLE_PRESETS.find((preset) => preset.value === value)?.description ||
      'Optional delivery style steering (Default omits modulation).'
    }
    className={`vf-input font-normal ${compact ? 'h-7 px-2 text-2xs' : 'h-8 px-2.5 text-xs'}`}
  >
    {DELIVERY_STYLE_PRESETS.map((preset) => (
      <option key={preset.value || 'default'} value={preset.value}>
        {preset.label}
      </option>
    ))}
  </select>
);

interface CueSuggestionBannerProps {
  suggestion: CueSuggestionResult;
  onApply: () => void;
  onDismiss: () => void;
  testId?: string;
}

export const CueSuggestionBanner: React.FC<CueSuggestionBannerProps> = ({
  suggestion,
  onApply,
  onDismiss,
  testId = 'cue-suggestion-banner',
}) => {
  const hasTextChanges = suggestion.changes.length > 0;
  const presetLabel = suggestion.suggestedPreset
    ? DELIVERY_STYLE_PRESETS.find((p) => p.value === suggestion.suggestedPreset)?.label ||
      suggestion.suggestedPreset
    : '';

  return (
    <div
      data-testid={testId}
      className="rounded-md border border-brand/30 bg-brand/5 px-3 py-2 text-2xs flex flex-wrap items-center justify-between gap-2"
    >
      <div className="flex items-start gap-2 min-w-0 flex-1 text-content-secondary">
        <Sparkles className="w-3.5 h-3.5 text-brand shrink-0 mt-0.5" />
        <div className="min-w-0 space-y-0.5">
          {hasTextChanges || presetLabel ? (
            <>
              <div className="text-content font-medium">
                {hasTextChanges
                  ? suggestion.changes.map((c) => c.detail).join(' · ')
                  : 'No inline tag changes needed.'}
              </div>
              {presetLabel && (
                <div className="text-content-muted">
                  Suggested delivery: <span className="text-content">{presetLabel}</span>
                </div>
              )}
            </>
          ) : (
            <span>No secret, pause, or vocal cues detected — text stays as written.</span>
          )}
        </div>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {(hasTextChanges || Boolean(presetLabel)) && (
          <button
            type="button"
            onClick={onApply}
            data-testid={`${testId}-apply`}
            className="vf-btn vf-btn-primary h-7 px-2.5 text-2xs"
          >
            <Check className="w-3 h-3" />
            <span>Apply</span>
          </button>
        )}
        <button
          type="button"
          onClick={onDismiss}
          data-testid={`${testId}-dismiss`}
          aria-label="Dismiss cue suggestions"
          className="vf-btn h-7 px-2 text-2xs"
        >
          <X className="w-3 h-3" />
          <span>Dismiss</span>
        </button>
      </div>
    </div>
  );
};
