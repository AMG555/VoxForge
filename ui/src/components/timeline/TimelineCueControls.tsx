import React from 'react';
import { Sparkles } from 'lucide-react';
import {
  PARALINGUISTIC_TAG_CHIPS,
  cueTagSlug,
  getParalinguisticTagMeta,
  splitCueTaggedText,
} from '../../utils/paralinguisticTags';

interface TimelineTagSuggestionsProps {
  id: string;
  suggestions: readonly string[];
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onPick: (tag: string) => void;
  testId?: string;
}

export function TimelineTagSuggestions({
  id,
  suggestions,
  activeIndex,
  onActiveIndexChange,
  onPick,
  testId = 'timeline-tag-suggestions',
}: TimelineTagSuggestionsProps) {
  if (suggestions.length === 0) return null;
  const safeActiveIndex = Math.max(0, Math.min(suggestions.length - 1, activeIndex));
  return (
    <div
      data-testid={testId}
      className="absolute left-0 top-full mt-1 w-[min(31rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] rounded-lg bg-surface border border-line-strong shadow-elev2 z-50 overflow-hidden"
    >
      <div className="flex items-center justify-between gap-3 px-3 py-1.5 bg-well border-b border-line text-2xs font-mono text-content-muted">
        <span className="font-semibold text-content-secondary">Emotion &amp; delivery cues</span>
        <span className="truncate">↑↓ navigate · Tab/Enter insert · Esc close</span>
      </div>
      <div
        id={id}
        role="listbox"
        aria-label="Paralinguistic tag suggestions"
        className="max-h-[17rem] overflow-y-auto vf-scroll p-1 grid grid-cols-1 sm:grid-cols-2 gap-0.5"
      >
        {suggestions.map((tag, index) => {
          const meta = getParalinguisticTagMeta(tag);
          const active = index === safeActiveIndex;
          return (
            <button
              key={tag}
              id={`${id}-option-${index}`}
              type="button"
              role="option"
              aria-selected={active}
              data-testid={`timeline-tag-${cueTagSlug(tag)}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => onActiveIndexChange(index)}
              onClick={() => onPick(tag)}
              title={`${meta.title} — click to insert`}
              className={`w-full min-w-0 flex items-center gap-2 px-2 py-1.5 rounded text-left transition-colors ${
                active
                  ? 'bg-elevated text-content ring-1 ring-brand/50'
                  : 'text-content-secondary hover:bg-elevated hover:text-content'
              }`}
            >
              <span
                className={`font-mono text-2xs shrink-0 ${
                  meta.kind === 'delivery'
                    ? 'text-brand'
                    : meta.kind === 'pause'
                    ? 'text-warning'
                    : 'text-content-secondary'
                }`}
              >
                {tag}
              </span>
              <span className="text-2xs text-content-muted truncate">{meta.description}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface TimelineCueChipRowProps {
  onInsert: (tag: string) => void;
  label?: string;
  ariaLabel?: string;
  testIdPrefix?: string;
}

export function TimelineCueChipRow({
  onInsert,
  label = 'Cues',
  ariaLabel = 'Insert emotion or delivery cue at cursor',
  testIdPrefix = 'timeline-chip',
}: TimelineCueChipRowProps) {
  return (
    <div className="flex flex-wrap items-center gap-1 min-w-0" role="group" aria-label={ariaLabel}>
      <span className="inline-flex items-center gap-1 text-2xs font-mono text-content-muted mr-1 select-none">
        <Sparkles className="w-3 h-3 text-brand/80 shrink-0" />
        {label}
      </span>
      {PARALINGUISTIC_TAG_CHIPS.map((tag) => {
        const meta = getParalinguisticTagMeta(tag);
        const toneClass =
          meta.kind === 'delivery'
            ? 'bg-brand/5 border-brand/30 text-content-secondary hover:border-brand hover:text-content'
            : meta.kind === 'pause'
            ? 'bg-well border-dashed border-line text-content-secondary hover:border-line-strong hover:text-content'
            : 'bg-surface border-line text-content-secondary hover:border-line-strong hover:bg-elevated hover:text-content';
        return (
          <button
            key={tag}
            type="button"
            data-testid={`${testIdPrefix}-${cueTagSlug(tag)}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onInsert(tag)}
            className={`px-1.5 py-0.5 rounded border text-2xs font-mono transition-colors ${toneClass}`}
            title={`${meta.title} — inserts ${tag} at the cursor`}
            aria-label={`Insert ${tag}: ${meta.description}`}
          >
            {tag}
          </button>
        );
      })}
    </div>
  );
}

export function CueTaggedText({ text }: { text: string }) {
  const parts = splitCueTaggedText(text);
  return (
    <>
      {parts.map((part, index) =>
        part.cue ? (
          <span
            key={index}
            title={getParalinguisticTagMeta(part.text).description}
            className="font-mono text-brand bg-brand/10 rounded-sm px-1 whitespace-nowrap"
          >
            {part.text}
          </span>
        ) : (
          <React.Fragment key={index}>{part.text}</React.Fragment>
        )
      )}
    </>
  );
}
