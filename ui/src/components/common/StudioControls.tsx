import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Download, Pause, Play, RotateCcw, Search, Star, Volume2, VolumeX } from 'lucide-react';
import { formatTimecode } from '../../utils/voiceHelpers';

// ---------------------------------------------------------------------------
// StudioSwitch — tactile hardware toggle (replaces raw white HTML checkboxes)
// ---------------------------------------------------------------------------
export interface StudioSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: React.ReactNode;
  description?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  id?: string;
  className?: string;
  'aria-label'?: string;
}

export const StudioSwitch: React.FC<StudioSwitchProps> = ({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  size = 'md',
  id,
  className = '',
  'aria-label': ariaLabel,
}) => {
  const autoId = useId();
  const switchId = id || autoId;
  const trackCls = size === 'sm' ? 'w-7 h-4' : 'w-8 h-[18px]';
  const thumbCls =
    size === 'sm'
      ? `w-2.5 h-2.5 ${checked ? 'translate-x-3.5 bg-ink-1000' : 'translate-x-0.5 bg-content-muted'}`
      : `w-3 h-3 ${checked ? 'translate-x-4 bg-ink-1000' : 'translate-x-0.5 bg-content-muted'}`;

  return (
    <div className={`inline-flex items-center gap-2 ${disabled ? 'opacity-50 pointer-events-none' : ''} ${className}`}>
      <button
        id={switchId}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel || (typeof label === 'string' ? label : undefined)}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex shrink-0 items-center rounded border transition-colors duration-150 focus-visible:outline-none ${trackCls} ${
          checked
            ? 'bg-brand border-brand'
            : 'bg-well border-line-strong hover:border-content-muted'
        }`}
      >
        <span
          className={`pointer-events-none inline-block rounded-[2px] transition-transform duration-150 ${thumbCls}`}
        />
      </button>
      {(label || description) && (
        <label htmlFor={switchId} className="cursor-pointer select-none min-w-0">
          {label && (
            <span className="block text-xs font-medium text-content-secondary leading-tight">
              {label}
            </span>
          )}
          {description && (
            <span className="block text-2xs text-content-muted leading-tight mt-0.5">{description}</span>
          )}
        </label>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// StudioFader — machined precision slider with center detent + dblclick reset
// ---------------------------------------------------------------------------
export interface StudioFaderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  onChange: (value: number) => void;
  label?: string;
  valueDisplay?: string;
  disabled?: boolean;
  compact?: boolean;
  className?: string;
  'aria-label'?: string;
}

export const StudioFader: React.FC<StudioFaderProps> = ({
  value,
  min,
  max,
  step = 0.01,
  defaultValue,
  onChange,
  label,
  valueDisplay,
  disabled = false,
  compact = false,
  className = '',
  'aria-label': ariaLabel,
}) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const labelId = useId();

  const clampAndStep = (raw: number) => {
    const clamped = Math.min(max, Math.max(min, raw));
    const precision = step >= 1 ? 0 : Math.min(4, (String(step).split('.')[1] || '').length);
    const snapped = Math.round((clamped - min) / step) * step + min;
    return Number(Math.min(max, Math.max(min, snapped)).toFixed(precision));
  };

  const ratio = max > min ? (value - min) / (max - min) : 0;
  const clampedRatio = Math.min(1, Math.max(0, ratio));
  const isBipolar = min < 0 && max > 0;
  const zeroRatio = isBipolar ? (0 - min) / (max - min) : 0;

  const fillLeft = isBipolar ? Math.min(zeroRatio, clampedRatio) * 100 : 0;
  const fillWidth = isBipolar
    ? Math.abs(clampedRatio - zeroRatio) * 100
    : clampedRatio * 100;

  const updateFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el || disabled) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const norm = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onChange(clampAndStep(min + norm * (max - min)));
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    const mult = e.shiftKey ? 5 : 1;
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = value + step * mult;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = value - step * mult;
    else if (e.key === 'PageUp') next = value + step * 10;
    else if (e.key === 'PageDown') next = value - step * 10;
    else if (e.key === 'Home') next = min;
    else if (e.key === 'End') next = max;
    if (next !== null) {
      e.preventDefault();
      onChange(clampAndStep(next));
    }
  };

  return (
    <div className={`${disabled ? 'opacity-45 pointer-events-none' : ''} ${className}`}>
      {(label || valueDisplay !== undefined) && (
        <div className={`flex items-center justify-between gap-2 ${compact ? 'mb-0.5' : 'mb-1.5'}`}>
          {label ? (
            <span id={labelId} className="text-xs font-medium text-content-secondary truncate">
              {label}
            </span>
          ) : (
            <span />
          )}
          {valueDisplay !== undefined && (
            <span className="text-2xs font-mono text-brand vf-tnum shrink-0">{valueDisplay}</span>
          )}
        </div>
      )}

      <div
        ref={trackRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-labelledby={label ? labelId : undefined}
        aria-label={ariaLabel || label || 'Parameter slider'}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-disabled={disabled}
        onKeyDown={handleKeyDown}
        onDoubleClick={() => {
          if (defaultValue !== undefined && !disabled) {
            onChange(clampAndStep(defaultValue));
          }
        }}
        onPointerDown={(e) => {
          if (disabled) return;
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          updateFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) {
            updateFromClientX(e.clientX);
          }
        }}
        onPointerUp={(e) => {
          if (draggingRef.current) {
            draggingRef.current = false;
            try {
              e.currentTarget.releasePointerCapture(e.pointerId);
            } catch {
              // ignore release errors
            }
          }
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
        title={defaultValue !== undefined ? 'Drag to adjust, double-click to reset' : undefined}
        className={`relative flex items-center cursor-pointer select-none touch-none ${
          compact ? 'h-4' : 'h-5'
        }`}
      >
        {/* Calibrated channel rail */}
        <div className="relative w-full h-[3px] rounded-sm bg-well border border-line overflow-visible">
          {isBipolar && (
            <span
              className="absolute top-[-3px] bottom-[-3px] w-px bg-line-strong pointer-events-none"
              style={{ left: `${zeroRatio * 100}%` }}
              aria-hidden
            />
          )}
          <div
            className="absolute top-0 bottom-0 bg-brand rounded-sm pointer-events-none"
            style={{ left: `${fillLeft}%`, width: `${fillWidth}%` }}
          />
        </div>

        {/* Machined fader cap */}
        <div
          className={`pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 rounded-[3px] border border-ink-1000 bg-content shadow-elev1 transition-transform ${
            compact ? 'w-2 h-3' : 'w-2.5 h-3.5'
          }`}
          style={{ left: `${clampedRatio * 100}%` }}
        >
          <span className="block w-px h-1.5 mx-auto mt-[3px] bg-ink-1000/60" />
        </div>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// StudioSelect — searchable / accessible listbox replacing raw OS <select>
// ---------------------------------------------------------------------------
export interface StudioSelectOption<T extends string = string> {
  value: T;
  label: string;
  sublabel?: string;
  badge?: string;
  keywords?: string;
  favorite?: boolean;
}

export interface StudioSelectProps<T extends string = string> {
  value: T;
  onChange: (value: T) => void;
  options: StudioSelectOption<T>[];
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  id?: string;
  className?: string;
  menuClassName?: string;
  'aria-label'?: string;
  renderLeading?: React.ReactNode;
}

export function StudioSelect<T extends string = string>({
  value,
  onChange,
  options,
  placeholder = 'Select…',
  searchable,
  searchPlaceholder = 'Filter options…',
  disabled = false,
  size = 'md',
  id,
  className = '',
  menuClassName = '',
  'aria-label': ariaLabel,
  renderLeading,
}: StudioSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [menuPosition, setMenuPosition] = useState<{
    left: number;
    width: number;
    maxHeight: number;
    placement: 'top' | 'bottom';
    top?: number;
    bottom?: number;
  } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();

  const shouldSearch = searchable ?? options.length > 8;
  const selected = useMemo(
    () => options.find((o) => o.value === value) || null,
    [options, value]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => {
      return (
        o.label.toLowerCase().includes(q) ||
        o.value.toLowerCase().includes(q) ||
        (o.sublabel && o.sublabel.toLowerCase().includes(q)) ||
        (o.keywords && o.keywords.toLowerCase().includes(q)) ||
        (o.favorite && 'favorite starred'.includes(q))
      );
    });
  }, [options, query]);

  const updateMenuPosition = useCallback(() => {
    const trigger = containerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const margin = 8;
    const gap = 4;
    const width = Math.min(Math.max(rect.width, 210), Math.max(120, viewportW - margin * 2));
    const left = Math.min(Math.max(rect.left, margin), Math.max(margin, viewportW - width - margin));
    const spaceBelow = viewportH - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const placeAbove = spaceBelow < 280 && spaceAbove > spaceBelow;
    const maxHeight = Math.min(320, Math.max(120, placeAbove ? spaceAbove : spaceBelow));
    const next = placeAbove
      ? { left, width, maxHeight, placement: 'top' as const, bottom: viewportH - rect.top + gap }
      : { left, width, maxHeight, placement: 'bottom' as const, top: rect.bottom + gap };
    setMenuPosition((prev) => {
      if (
        prev &&
        prev.left === next.left &&
        prev.width === next.width &&
        prev.maxHeight === next.maxHeight &&
        prev.placement === next.placement &&
        prev.top === next.top &&
        prev.bottom === next.bottom
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPosition(null);
      return;
    }
    updateMenuPosition();
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      updateMenuPosition();
    };
    window.addEventListener('resize', updateMenuPosition);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', updateMenuPosition);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const selIdx = Math.max(0, filtered.findIndex((o) => o.value === value));
    setHighlightIdx(selIdx);
    if (shouldSearch) {
      const focusTimer = window.setTimeout(() => searchInputRef.current?.focus(), 10);
      return () => window.clearTimeout(focusTimer);
    }
  }, [open, shouldSearch]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectOption = useCallback(
    (opt: StudioSelectOption<T>) => {
      onChange(opt.value);
      setOpen(false);
      setQuery('');
    },
    [onChange]
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const inTrigger = containerRef.current?.contains(target) ?? false;
      const inMenu = menuRef.current?.contains(target) ?? false;
      if (!inTrigger && !inMenu) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((i) => (filtered.length === 0 ? 0 : (i + 1) % filtered.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((i) => (filtered.length === 0 ? 0 : (i - 1 + filtered.length) % filtered.length));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const target = filtered[highlightIdx];
        if (target) selectOption(target);
      } else if (e.key === 'Tab') {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, filtered, highlightIdx, selectOption]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setOpen(true);
      }
    }
  };

  const heightCls = size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3 text-xs';

  return (
    <div ref={containerRef} className={`relative ${className}`} onKeyDown={handleKeyDown}>
      <button
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        onClick={() => {
          if (!disabled) {
            setQuery('');
            setOpen((v) => !v);
          }
        }}
        className={`w-full flex items-center justify-between gap-2 rounded-md border bg-well text-left transition-colors ${heightCls} ${
          open ? 'border-brand ring-1 ring-brand/25 text-content' : 'border-line hover:border-line-strong text-content'
        } ${disabled ? 'opacity-45 cursor-not-allowed' : 'cursor-pointer'}`}
      >
        <span className="flex items-center gap-2 min-w-0 flex-1">
          {renderLeading && <span className="shrink-0">{renderLeading}</span>}
          {selected?.favorite && <span className="sr-only">Favorite voice: </span>}
          <span className={`truncate ${selected ? 'text-content' : 'text-content-muted'}`}>
            {selected ? selected.label : placeholder}
          </span>
        </span>
        <span className="flex items-center gap-1.5 shrink-0">
          {selected?.favorite && (
            <Star
              className="w-3 h-3 text-brand shrink-0"
              fill="currentColor"
              aria-hidden
            />
          )}
          {selected?.badge && (
            <span className="text-2xs font-mono text-content-muted">{selected.badge}</span>
          )}
          <ChevronDown
            className={`w-3.5 h-3.5 text-content-muted transition-transform duration-150 ${
              open ? 'rotate-180 text-brand' : ''
            }`}
          />
        </span>
      </button>

      {open && menuPosition && createPortal(
        <div
          ref={menuRef}
          style={{
            position: 'fixed',
            left: `${menuPosition.left}px`,
            width: `${menuPosition.width}px`,
            maxHeight: `${menuPosition.maxHeight}px`,
            ...(menuPosition.placement === 'top'
              ? { bottom: `${menuPosition.bottom ?? 0}px` }
              : { top: `${menuPosition.top ?? 0}px` }),
          }}
          className={`z-[100] flex flex-col rounded-md border border-line-strong bg-surface shadow-elev2 overflow-hidden ${menuClassName}`}
        >
          {shouldSearch && (
            <div className="p-1.5 border-b border-line bg-ink-900/70 shrink-0">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-content-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setHighlightIdx(0);
                  }}
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                  className="w-full h-7 pl-7 pr-2 rounded bg-well border border-line text-xs text-content placeholder:text-content-muted focus:outline-none focus:border-brand"
                />
              </div>
            </div>
          )}

          <ul
            id={listboxId}
            role="listbox"
            className="flex-1 min-h-0 max-h-60 overflow-y-auto py-1 vf-scroll"
          >
            {filtered.length === 0 ? (
              <li className="px-3 py-3 text-xs text-content-muted text-center">No matching options</li>
            ) : (
              filtered.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === highlightIdx;
                return (
                  <li
                    key={opt.value}
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setHighlightIdx(idx)}
                    onClick={() => selectOption(opt)}
                    className={`flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-elevated text-content font-medium'
                        : isHighlighted
                        ? 'bg-elevated/60 text-content'
                        : 'text-content-secondary'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {opt.favorite && (
                          <Star
                            className="w-3 h-3 text-brand shrink-0"
                            fill="currentColor"
                            aria-hidden
                          />
                        )}
                        <span className="truncate">{opt.label}</span>
                        {opt.favorite && <span className="sr-only">, favorite</span>}
                        {opt.badge && (
                          <span className="text-2xs font-mono text-content-muted shrink-0">
                            {opt.badge}
                          </span>
                        )}
                      </div>
                      {opt.sublabel && (
                        <div className="text-2xs text-content-muted truncate">{opt.sublabel}</div>
                      )}
                    </div>
                    {isSelected && <Check className="w-3.5 h-3.5 text-brand shrink-0" />}
                  </li>
                );
              })
            )}
          </ul>
        </div>,
        document.body
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// VuMeter — calibrated segmented dBFS level meter with peak hold indicator
// ---------------------------------------------------------------------------
export interface VuMeterProps {
  level: number; // normalized 0..1 linear amplitude or normalized meter drive
  segments?: number;
  label?: string;
  showDbScale?: boolean;
  className?: string;
}

export const VuMeter: React.FC<VuMeterProps> = ({
  level,
  segments = 18,
  label,
  showDbScale = false,
  className = '',
}) => {
  const clamped = Math.min(1, Math.max(0, level));
  const activeCount = Math.round(clamped * segments);
  const dbText = clamped < 0.005 ? '-inf dB' : `${Math.round(20 * Math.log10(clamped))} dB`;

  return (
    <div className={`flex flex-col gap-1 ${className}`}>
      <div className="flex items-center gap-1.5">
        {label && <span className="text-2xs font-mono text-content-muted shrink-0">{label}</span>}
        <div
          className="flex-1 flex items-center gap-[2px] h-2.5 bg-well px-1 py-0.5 rounded-[3px] border border-line"
          role="meter"
          aria-label={label || 'Signal level'}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(clamped * 100)}
        >
          {Array.from({ length: segments }).map((_, i) => {
            const pct = (i + 1) / segments;
            const lit = i < activeCount;
            let colorCls = 'bg-elevated';
            if (lit) {
              if (pct > 0.88) colorCls = 'bg-danger';
              else if (pct > 0.72) colorCls = 'bg-brand';
              else colorCls = 'bg-success';
            }
            return <span key={i} className={`flex-1 h-full rounded-[1px] transition-colors duration-75 ${colorCls}`} />;
          })}
        </div>
        <span className="text-2xs font-mono text-content-muted vf-tnum w-14 whitespace-nowrap text-right shrink-0">
          {dbText}
        </span>
      </div>
      {showDbScale && (
        <div className="flex justify-between text-2xs font-mono text-content-muted/70 px-1 vf-tnum select-none">
          <span>-48</span>
          <span>-24</span>
          <span>-12</span>
          <span>-6</span>
          <span>0 dBFS</span>
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// StudioAudioDeck — unified transport deck replacing raw HTML <audio controls>
// ---------------------------------------------------------------------------
export interface StudioAudioDeckProps {
  audioElement: HTMLAudioElement | null;
  src: string | null;
  isPlaying?: boolean;
  label?: string;
  meta?: string;
  downloadName?: string;
  actions?: React.ReactNode;
  compact?: boolean;
  className?: string;
}

const RATES = [0.75, 1, 1.25, 1.5];

export const StudioAudioDeck: React.FC<StudioAudioDeckProps> = ({
  audioElement,
  src,
  isPlaying: externalIsPlaying,
  label,
  meta,
  downloadName,
  actions,
  compact = false,
  className = '',
}) => {
  const [internalPlaying, setInternalPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rate, setRate] = useState(1);
  const [muted, setMuted] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);

  const isPlaying = externalIsPlaying ?? internalPlaying;

  useEffect(() => {
    if (!audioElement) {
      setCurrentTime(0);
      setDuration(0);
      setInternalPlaying(false);
      return;
    }

    const sync = () => {
      setCurrentTime(Number.isFinite(audioElement.currentTime) ? audioElement.currentTime : 0);
      setDuration(
        Number.isFinite(audioElement.duration) && audioElement.duration > 0 ? audioElement.duration : 0
      );
      setInternalPlaying(!audioElement.paused && !audioElement.ended);
      setMuted(audioElement.muted);
    };

    sync();
    audioElement.addEventListener('timeupdate', sync);
    audioElement.addEventListener('durationchange', sync);
    audioElement.addEventListener('loadedmetadata', sync);
    audioElement.addEventListener('play', sync);
    audioElement.addEventListener('pause', sync);
    audioElement.addEventListener('ended', sync);
    return () => {
      audioElement.removeEventListener('timeupdate', sync);
      audioElement.removeEventListener('durationchange', sync);
      audioElement.removeEventListener('loadedmetadata', sync);
      audioElement.removeEventListener('play', sync);
      audioElement.removeEventListener('pause', sync);
      audioElement.removeEventListener('ended', sync);
    };
  }, [audioElement, src]);

  const togglePlay = () => {
    if (!audioElement || !src) return;
    if (!audioElement.paused && !audioElement.ended) {
      audioElement.pause();
    } else {
      if (audioElement.ended) audioElement.currentTime = 0;
      audioElement.play().catch((err) => console.warn('Playback blocked:', err));
    }
  };

  const resetToStart = () => {
    if (!audioElement) return;
    audioElement.currentTime = 0;
    setCurrentTime(0);
  };

  const cycleRate = () => {
    const next = RATES[(RATES.indexOf(rate) + 1) % RATES.length];
    setRate(next);
    if (audioElement) audioElement.playbackRate = next;
  };

  const toggleMute = () => {
    if (!audioElement) return;
    audioElement.muted = !audioElement.muted;
    setMuted(audioElement.muted);
  };

  const seekAtClientX = (clientX: number) => {
    if (!audioElement || !barRef.current || duration <= 0) return;
    const rect = barRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    audioElement.currentTime = pct * duration;
    setCurrentTime(audioElement.currentTime);
  };

  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  return (
    <div
      className={`flex flex-wrap items-center gap-2.5 ${
        compact ? '' : 'px-3 py-2 rounded-md bg-well border border-line'
      } ${className}`}
    >
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={togglePlay}
          disabled={!src}
          aria-label={isPlaying ? 'Pause audio' : 'Play audio'}
          className="vf-btn vf-btn-primary h-7 w-7 p-0"
        >
          {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
        </button>
        <button
          type="button"
          onClick={resetToStart}
          disabled={!src}
          aria-label="Return to start"
          title="Return to 00:00"
          className="vf-icon-btn w-7 h-7"
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex-1 min-w-[140px] flex flex-col gap-1">
        {(label || meta) && (
          <div className="flex items-center justify-between gap-2 text-2xs">
            <span className="text-content-secondary font-medium truncate">{label}</span>
            {meta && <span className="font-mono text-content-muted shrink-0">{meta}</span>}
          </div>
        )}
        <div className="flex items-center gap-2">
          <div
            ref={barRef}
            role="slider"
            tabIndex={src ? 0 : -1}
            aria-label="Playback position"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration * 100) / 100}
            aria-valuenow={Math.round(currentTime * 100) / 100}
            onPointerDown={(e) => {
              if (!src) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              seekAtClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (e.buttons === 1 && src) seekAtClientX(e.clientX);
            }}
            onKeyDown={(e) => {
              if (!audioElement || duration <= 0) return;
              if (e.key === 'ArrowRight') {
                e.preventDefault();
                audioElement.currentTime = Math.min(duration, audioElement.currentTime + 2);
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                audioElement.currentTime = Math.max(0, audioElement.currentTime - 2);
              }
            }}
            className={`relative flex-1 h-2 bg-surface-2 rounded-sm border border-line overflow-hidden ${
              src ? 'cursor-pointer' : 'opacity-40'
            }`}
          >
            <div
              className="absolute inset-y-0 left-0 bg-brand transition-[width] duration-75"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <span className="text-2xs font-mono text-content-secondary vf-tnum shrink-0">
            {formatTimecode(currentTime)} / {formatTimecode(duration)}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={cycleRate}
          disabled={!src}
          title="Playback speed"
          aria-label={`Playback speed ${rate}x`}
          className="vf-btn h-7 px-2 text-2xs font-mono vf-tnum"
        >
          {rate.toFixed(rate === 1 ? 0 : 2)}x
        </button>
        <button
          type="button"
          onClick={toggleMute}
          disabled={!src}
          aria-label={muted ? 'Unmute' : 'Mute'}
          title={muted ? 'Unmute' : 'Mute'}
          className="vf-icon-btn w-7 h-7"
        >
          {muted ? <VolumeX className="w-3.5 h-3.5 text-danger" /> : <Volume2 className="w-3.5 h-3.5" />}
        </button>
        {src && downloadName && (
          <a
            href={src}
            download={downloadName}
            aria-label={`Download ${downloadName}`}
            title={`Download ${downloadName}`}
            className="vf-icon-btn w-7 h-7"
          >
            <Download className="w-3.5 h-3.5" />
          </a>
        )}
        {actions}
      </div>
    </div>
  );
};
