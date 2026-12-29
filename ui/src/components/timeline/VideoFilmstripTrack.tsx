import React, { useEffect, useState } from 'react';
import { Film } from 'lucide-react';

export interface VideoFilmstripTrackProps {
  consoleWidthPx: number;
  zoomPxPerSec: number;
  totalDurationSec: number;
  videoPreviewUrl: string;
  videoFileName: string;
  onSeek: (timeSec: number) => void;
}

const LANE_HEIGHT_PX = 46;
const MAX_THUMBS = 16;

interface FilmstripData {
  durationSec: number;
  frames: Array<{ timeSec: number; dataUrl: string }>;
}

/**
 * Lightweight local video thumbnail filmstrip extracted via offscreen `<video>`
 * and `<canvas>` (zero upload, zero FFmpeg). Clicking or dragging scrubs playhead.
 */
export const VideoFilmstripTrack: React.FC<VideoFilmstripTrackProps> = ({
  consoleWidthPx,
  zoomPxPerSec,
  totalDurationSec,
  videoPreviewUrl,
  videoFileName,
  onSeek,
}) => {
  const [strip, setStrip] = useState<FilmstripData | null>(null);
  const [scrubbing, setScrubbing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setStrip(null);

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    video.src = videoPreviewUrl;

    const extract = async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error('timeout')), 4000);
          video.onloadedmetadata = () => {
            window.clearTimeout(timer);
            resolve();
          };
          video.onerror = () => {
            window.clearTimeout(timer);
            reject(new Error('decode'));
          };
        });
        if (cancelled) return;
        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
        if (duration <= 0) return;
        const thumbCount = Math.max(4, Math.min(MAX_THUMBS, Math.round(duration * 1.5)));
        const canvas = document.createElement('canvas');
        canvas.width = 128;
        canvas.height = 72;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const frames: Array<{ timeSec: number; dataUrl: string }> = [];
        for (let i = 0; i < thumbCount; i++) {
          if (cancelled) return;
          const t = Math.min(
            Math.max(0, duration - 0.05),
            (duration * (i + 0.5)) / thumbCount
          );
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(() => resolve(), 1000);
            video.onseeked = () => {
              window.clearTimeout(timer);
              resolve();
            };
            try {
              video.currentTime = t;
            } catch {
              window.clearTimeout(timer);
              resolve();
            }
          });
          if (cancelled) return;
          try {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            frames.push({
              timeSec: t,
              dataUrl: canvas.toDataURL('image/jpeg', 0.55),
            });
          } catch {
            // Skip unreadable frame without aborting filmstrip.
          }
        }
        if (!cancelled) {
          setStrip({ durationSec: duration, frames });
        }
      } catch {
        // Unsupported codec preview should never block audio timeline editing.
      } finally {
        video.src = '';
        video.load();
      }
    };

    void extract();
    return () => {
      cancelled = true;
      video.src = '';
    };
  }, [videoPreviewUrl]);

  const laneWidthPx = Math.max(100, totalDurationSec * zoomPxPerSec);
  const videoWidthPx = Math.min(
    laneWidthPx,
    Math.max(24, (strip?.durationSec ?? Math.min(4, totalDurationSec)) * zoomPxPerSec)
  );

  const seekFromEvent = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const next = Math.max(0, Math.min(totalDurationSec, (e.clientX - rect.left) / zoomPxPerSec));
    onSeek(Math.round(next * 20) / 20);
  };

  return (
    <div
      data-testid="video-filmstrip-track"
      className="flex border-b border-line bg-ink-950/75"
      style={{ minHeight: `${LANE_HEIGHT_PX}px` }}
    >
      <div
        className="sticky left-0 z-10 shrink-0 border-r border-line bg-surface/95 px-3 py-1.5 flex items-center justify-between gap-2"
        style={{ width: `${consoleWidthPx}px` }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <Film className="w-3.5 h-3.5 text-brand shrink-0" />
          <div className="min-w-0">
            <div className="text-2xs font-medium text-content truncate">Video Ref</div>
            <div className="text-2xs font-mono text-content-muted truncate" title={videoFileName}>
              {videoFileName}
            </div>
          </div>
        </div>
        {strip && (
          <span className="text-2xs font-mono text-content-muted vf-tnum shrink-0">
            {strip.durationSec.toFixed(1)}s
          </span>
        )}
      </div>

      <div
        className="relative flex-1 cursor-ew-resize select-none overflow-hidden"
        style={{ width: `${laneWidthPx}px`, height: `${LANE_HEIGHT_PX}px` }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setScrubbing(true);
          seekFromEvent(e);
        }}
        onPointerMove={(e) => {
          if (scrubbing) seekFromEvent(e);
        }}
        onPointerUp={() => setScrubbing(false)}
        onPointerCancel={() => setScrubbing(false)}
        title="Click or drag along filmstrip to scrub playhead"
      >
        <div
          className="absolute top-1 bottom-1 left-0 flex overflow-hidden rounded-sm border border-line-strong bg-black"
          style={{ width: `${videoWidthPx}px` }}
        >
          {strip && strip.frames.length > 0 ? (
            strip.frames.map((frame, idx) => (
              <img
                key={`${idx}-${frame.timeSec}`}
                src={frame.dataUrl}
                alt=""
                draggable={false}
                className="h-full flex-1 min-w-0 object-cover opacity-85 border-r border-black/40 last:border-r-0 pointer-events-none"
              />
            ))
          ) : (
            <div className="w-full h-full flex items-center justify-center text-2xs font-mono text-content-muted">
              Loading video frames…
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
