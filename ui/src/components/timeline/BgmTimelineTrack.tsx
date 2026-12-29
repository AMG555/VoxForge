import React, { useMemo, useRef, useState } from 'react';
import { Music2, Pause, Play, Repeat, Trash2, Volume2, VolumeX } from 'lucide-react';
import { computeBgmEnvelope, type TimeRange } from '../../services/subtitleService';
import type { TimelineVoiceOverSettings } from '../../services/timelineStorage';

export interface BgmTimelineTrackProps {
  consoleWidthPx: number;
  zoomPxPerSec: number;
  totalDurationSec: number;
  voiceOver: TimelineVoiceOverSettings;
  bgmDurationSec: number | null;
  bgmPeaks: number[];
  voiceRanges: TimeRange[];
  isActiveNow: boolean;
  isLivePreviewing: boolean;
  onToggleLivePreview: () => void;
  onUpdateState: (patch: Partial<TimelineVoiceOverSettings>) => void;
  onRemoveBgm: () => void;
}

const LANE_HEIGHT_PX = 68;

/**
 * Dedicated Music Bed timeline lane aligned to the master ruler.
 * Shows decoded waveform bars (looped when enabled), a live SVG ducking + fade
 * envelope matching Web Audio & OfflineAudioContext renders 1:1, and supports
 * horizontal drag to reposition `bgmOffsetSec`.
 */
export const BgmTimelineTrack: React.FC<BgmTimelineTrackProps> = ({
  consoleWidthPx,
  zoomPxPerSec,
  totalDurationSec,
  voiceOver,
  bgmDurationSec,
  bgmPeaks,
  voiceRanges,
  isActiveNow,
  isLivePreviewing,
  onToggleLivePreview,
  onUpdateState,
  onRemoveBgm,
}) => {
  const dragRef = useRef<{ startX: number; initialOffset: number } | null>(null);
  const [previewOffsetSec, setPreviewOffsetSec] = useState<number | null>(null);

  const effectiveOffset = previewOffsetSec ?? voiceOver.bgmOffsetSec;
  const laneWidthPx = Math.max(100, totalDurationSec * zoomPxPerSec);
  const rawBedDuration = bgmDurationSec && bgmDurationSec > 0 ? bgmDurationSec : Math.min(8, totalDurationSec);
  const bedEndSec = voiceOver.bgmLoop
    ? totalDurationSec
    : Math.min(totalDurationSec, effectiveOffset + rawBedDuration);

  const envelopePoints = useMemo(
    () =>
      computeBgmEnvelope({
        voiceRanges,
        totalDurationSec,
        baseGain: voiceOver.bgmMuted ? 0 : voiceOver.bgmVolume,
        duckingEnabled: voiceOver.duckingEnabled,
        duckDb: voiceOver.duckDb,
        offsetSec: effectiveOffset,
        fadeInSec: voiceOver.bgmFadeInSec,
        fadeOutSec: voiceOver.bgmFadeOutSec,
        bedEndSec,
      }),
    [
      voiceRanges,
      totalDurationSec,
      voiceOver.bgmMuted,
      voiceOver.bgmVolume,
      voiceOver.duckingEnabled,
      voiceOver.duckDb,
      effectiveOffset,
      voiceOver.bgmFadeInSec,
      voiceOver.bgmFadeOutSec,
      bedEndSec,
    ]
  );

  // Build SVG polyline & area fill paths for the ducking/fade envelope.
  const { linePath, areaPath } = useMemo(() => {
    const maxRef = Math.max(0.05, voiceOver.bgmVolume || 0.3);
    const padTop = 8;
    const usableH = LANE_HEIGHT_PX - padTop * 2;
    const toX = (sec: number) => Math.max(0, Math.min(laneWidthPx, sec * zoomPxPerSec));
    const toY = (gain: number) => {
      const ratio = Math.max(0, Math.min(1, gain / maxRef));
      return padTop + usableH * (1 - ratio);
    };
    const pts = envelopePoints.map((p) => `${toX(p.time).toFixed(1)},${toY(p.gain).toFixed(1)}`);
    const line = pts.length > 0 ? `M ${pts.join(' L ')}` : '';
    const lastX = envelopePoints.length > 0 ? toX(envelopePoints[envelopePoints.length - 1].time) : laneWidthPx;
    const firstX = envelopePoints.length > 0 ? toX(envelopePoints[0].time) : 0;
    const baseLineY = LANE_HEIGHT_PX - padTop;
    const area =
      pts.length > 0
        ? `M ${firstX.toFixed(1)},${baseLineY} L ${pts.join(' L ')} L ${lastX.toFixed(1)},${baseLineY} Z`
        : '';
    return { linePath: line, areaPath: area };
  }, [envelopePoints, laneWidthPx, zoomPxPerSec, voiceOver.bgmVolume]);

  // Repeat waveform segments across lane when loop is enabled.
  const segments = useMemo(() => {
    const segDur = Math.max(0.2, rawBedDuration);
    const list: Array<{ startSec: number; drawDur: number; idx: number }> = [];
    if (effectiveOffset >= totalDurationSec) return list;
    let cursor = effectiveOffset;
    let idx = 0;
    while (cursor < totalDurationSec && idx < 64) {
      const drawDur = Math.min(segDur, totalDurationSec - cursor);
      list.push({ startSec: cursor, drawDur, idx });
      if (!voiceOver.bgmLoop) break;
      cursor += segDur;
      idx += 1;
    }
    return list;
  }, [effectiveOffset, rawBedDuration, totalDurationSec, voiceOver.bgmLoop]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, initialOffset: voiceOver.bgmOffsetSec };
    setPreviewOffsetSec(voiceOver.bgmOffsetSec);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    const next = Math.max(
      0,
      Math.min(
        Math.max(0, totalDurationSec - 0.5),
        Math.round((dragRef.current.initialOffset + dx / zoomPxPerSec) * 10) / 10
      )
    );
    setPreviewOffsetSec(next);
  };

  const handlePointerUp = () => {
    if (!dragRef.current) return;
    const finalOffset = previewOffsetSec ?? dragRef.current.initialOffset;
    dragRef.current = null;
    setPreviewOffsetSec(null);
    if (Math.abs(finalOffset - voiceOver.bgmOffsetSec) >= 0.05) {
      onUpdateState({ bgmOffsetSec: finalOffset });
    }
  };

  return (
    <div
      data-testid="bgm-timeline-track"
      className="flex border-t border-line-strong/80 bg-ink-950/60"
      style={{ minHeight: `${LANE_HEIGHT_PX}px` }}
    >
      {/* Left console */}
      <div
        className={`sticky left-0 z-10 shrink-0 border-r border-line bg-surface/95 px-3 py-2 flex flex-col justify-between gap-1 ${
          isActiveNow ? 'border-l-2 border-l-brand' : ''
        }`}
        style={{ width: `${consoleWidthPx}px` }}
      >
        <div className="flex items-center justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <Music2 className="w-3.5 h-3.5 text-accent-teal shrink-0" />
            <span className="text-xs font-medium text-content truncate">Music Bed</span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onToggleLivePreview}
              disabled={voiceOver.bgmMuted}
              aria-label={isLivePreviewing ? 'Stop live ducked bed preview' : 'Preview ducked music bed live'}
              title={isLivePreviewing ? 'Stop live bed preview' : 'Live Web Audio ducked bed preview'}
              className={`vf-icon-btn w-5 h-5 disabled:opacity-35 ${isLivePreviewing ? 'text-brand' : ''}`}
            >
              {isLivePreviewing ? (
                <Pause className="w-3 h-3" />
              ) : (
                <Play className="w-3 h-3" />
              )}
            </button>
            <button
              type="button"
              onClick={() => onUpdateState({ bgmMuted: !voiceOver.bgmMuted })}
              aria-label={voiceOver.bgmMuted ? 'Unmute music bed' : 'Mute music bed'}
              title={voiceOver.bgmMuted ? 'Unmute music bed' : 'Mute music bed'}
              className={`vf-icon-btn w-5 h-5 ${voiceOver.bgmMuted ? 'text-danger' : ''}`}
            >
              {voiceOver.bgmMuted ? (
                <VolumeX className="w-3 h-3" />
              ) : (
                <Volume2 className="w-3 h-3" />
              )}
            </button>
            <button
              type="button"
              onClick={() => onUpdateState({ bgmLoop: !voiceOver.bgmLoop })}
              aria-label="Toggle music bed loop"
              aria-pressed={voiceOver.bgmLoop}
              title={voiceOver.bgmLoop ? 'Looping enabled' : 'Looping off'}
              className={`vf-icon-btn w-5 h-5 ${voiceOver.bgmLoop ? 'text-brand' : 'text-content-muted'}`}
            >
              <Repeat className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={onRemoveBgm}
              aria-label="Remove music bed"
              title="Remove music bed"
              className="vf-icon-btn w-5 h-5 hover:text-danger"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 text-2xs font-mono text-content-muted">
          <span className="truncate" title={voiceOver.bgmFileName || ''}>
            {voiceOver.bgmFileName || 'Bed'}
          </span>
          <span className="shrink-0 vf-tnum">
            {effectiveOffset.toFixed(1)}s · {Math.round(voiceOver.bgmVolume * 100)}%
          </span>
        </div>
      </div>

      {/* Right waveform + live ducking envelope lane */}
      <div
        className={`relative flex-1 select-none overflow-hidden ${
          previewOffsetSec !== null ? 'cursor-grabbing' : 'cursor-grab'
        } ${voiceOver.bgmMuted ? 'opacity-45' : ''}`}
        style={{ width: `${laneWidthPx}px`, height: `${LANE_HEIGHT_PX}px` }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        title="Drag horizontally to shift music bed start time"
      >
        {/* Repeated waveform regions */}
        {segments.map((seg) => {
          const leftPx = seg.startSec * zoomPxPerSec;
          const widthPx = Math.max(4, seg.drawDur * zoomPxPerSec);
          const ratio = seg.drawDur / Math.max(0.2, rawBedDuration);
          const visibleBars =
            bgmPeaks.length > 0
              ? bgmPeaks.slice(0, Math.max(4, Math.ceil(bgmPeaks.length * ratio)))
              : [];
          return (
            <div
              key={`${seg.idx}-${seg.startSec}`}
              className="absolute top-1.5 bottom-1.5 rounded-sm border border-accent-teal/35 bg-accent-teal/10 overflow-hidden"
              style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
            >
              {visibleBars.length > 0 && (
                <svg
                  className="w-full h-full pointer-events-none"
                  viewBox={`0 0 ${Math.max(1, visibleBars.length * 3)} 40`}
                  preserveAspectRatio="none"
                >
                  {visibleBars.map((peak, i) => {
                    const barH = Math.max(2, peak * 34);
                    const y = (40 - barH) / 2;
                    return (
                      <line
                        key={i}
                        x1={i * 3 + 1.5}
                        x2={i * 3 + 1.5}
                        y1={y}
                        y2={y + barH}
                        stroke="var(--vf-teal, #2dd4bf)"
                        strokeOpacity="0.45"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                      />
                    );
                  })}
                </svg>
              )}
              {seg.idx > 0 && (
                <div
                  className="absolute top-0 bottom-0 left-0 w-px bg-accent-teal/50 pointer-events-none"
                  title="Loop repeat boundary"
                />
              )}
            </div>
          );
        })}

        {/* Live SVG ducking & fade automation curve */}
        <svg
          className="absolute inset-0 w-full h-full pointer-events-none"
          viewBox={`0 0 ${laneWidthPx} ${LANE_HEIGHT_PX}`}
          preserveAspectRatio="none"
        >
          {areaPath && <path d={areaPath} fill="rgba(245, 165, 36, 0.11)" />}
          {linePath && (
            <path
              d={linePath}
              fill="none"
              stroke="rgba(245, 165, 36, 0.9)"
              strokeWidth="1.6"
              strokeDasharray={voiceOver.duckingEnabled ? undefined : '4 3'}
            />
          )}
        </svg>

        {voiceOver.duckingEnabled && (
          <span className="pointer-events-none absolute top-1 right-2 px-1.5 py-0.5 rounded bg-ink-950/80 border border-line text-2xs font-mono text-brand vf-tnum">
            Duck {voiceOver.duckDb} dB
          </span>
        )}
      </div>
    </div>
  );
};
