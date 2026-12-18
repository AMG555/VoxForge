import React, { useEffect, useRef, useState } from 'react';
import { Activity, BarChart2 } from 'lucide-react';
import { decodePeakEnvelope, formatTimecode } from '../../utils/voiceHelpers';

interface AudioVisualizerProps {
  audioElement: HTMLAudioElement | null;
  isPlaying?: boolean;
  label?: string;
}

interface VisualizerEntry {
  analyser: AnalyserNode;
  ctx: AudioContext;
  refs: number;
  closeTimer: ReturnType<typeof setTimeout> | null;
  resumeCtx: () => void;
}

/**
 * One shared entry per <audio> element, because createMediaElementSource may only
 * be called once per element. Entries are reference-counted so a StrictMode
 * double-mount does not close a context that is about to be reused, while a real
 * unmount still closes the context cleanly.
 */
const sourceMap = new WeakMap<HTMLAudioElement, VisualizerEntry>();

interface ThemeColors {
  line: string;
  amber: string;
  amberStrong: string;
  text: string;
  muted: string;
}

function readThemeColors(): ThemeColors {
  const s = getComputedStyle(document.documentElement);
  return {
    line: s.getPropertyValue('--vf-line').trim() || '#26262a',
    amber: s.getPropertyValue('--vf-amber').trim() || '#f5a524',
    amberStrong: s.getPropertyValue('--vf-amber-strong').trim() || '#ffbc58',
    text: s.getPropertyValue('--vf-text').trim() || '#f2f2f3',
    muted: s.getPropertyValue('--vf-text-muted').trim() || '#8f8f98',
  };
}

export const AudioVisualizer: React.FC<AudioVisualizerProps> = ({
  audioElement,
  isPlaying,
  label = 'Signal Monitor',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<'bars' | 'wave'>('bars');
  const [hoverTime, setHoverTime] = useState<string | null>(null);
  const animFrameId = useRef<number | null>(null);
  const peaksRef = useRef<Float32Array | null>(null);
  const [peaksTick, setPeaksTick] = useState(0);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 480, h: 64 });

  // Track exact container CSS dimensions cleanly so canvas never stretches or blurs
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSize({ w: Math.round(rect.width), h: Math.round(rect.height) });
      }
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(sync);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // Decode peak envelope using shared cache + shared decode context
  useEffect(() => {
    if (!audioElement) {
      peaksRef.current = null;
      setPeaksTick((t) => t + 1);
      return;
    }
    let cancelled = false;
    const run = async () => {
      const src = audioElement.currentSrc || audioElement.src || '';
      if (!src) {
        peaksRef.current = null;
        setPeaksTick((t) => t + 1);
        return;
      }
      const peaks = await decodePeakEnvelope(src, 128);
      if (!cancelled) {
        peaksRef.current = peaks;
        setPeaksTick((t) => t + 1);
      }
    };
    const onLoaded = () => {
      void run();
    };
    audioElement.addEventListener('loadedmetadata', onLoaded);
    audioElement.addEventListener('loadeddata', onLoaded);
    void run();
    return () => {
      cancelled = true;
      audioElement.removeEventListener('loadedmetadata', onLoaded);
      audioElement.removeEventListener('loadeddata', onLoaded);
    };
  }, [audioElement]);

  // Attach MediaElementSource once per <audio>
  useEffect(() => {
    if (!audioElement) return;
    let acquired: VisualizerEntry | null = null;
    try {
      const existing = sourceMap.get(audioElement);
      if (existing) {
        existing.refs += 1;
        if (existing.closeTimer) {
          clearTimeout(existing.closeTimer);
          existing.closeTimer = null;
        }
        acquired = existing;
      } else {
        const AudioCtxClass =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtxClass) {
          const ctx = new AudioCtxClass();
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          const source = ctx.createMediaElementSource(audioElement);
          source.connect(analyser);
          analyser.connect(ctx.destination);

          const resumeCtx = () => {
            if (ctx.state === 'suspended') {
              ctx.resume().catch((e) => console.warn('Failed to resume audio context', e));
            }
          };
          audioElement.addEventListener('play', resumeCtx);
          audioElement.addEventListener('playing', resumeCtx);

          const entry: VisualizerEntry = { analyser, ctx, refs: 1, closeTimer: null, resumeCtx };
          sourceMap.set(audioElement, entry);
          acquired = entry;
        }
      }
    } catch (e) {
      console.warn('Audio visualizer could not attach to the audio element', e);
    }

    const entry = acquired;
    return () => {
      if (!entry) return;
      entry.refs -= 1;
      if (entry.refs > 0) return;
      entry.closeTimer = setTimeout(() => {
        if (entry.refs <= 0) {
          audioElement.removeEventListener('play', entry.resumeCtx);
          audioElement.removeEventListener('playing', entry.resumeCtx);
          entry.ctx.close().catch((e) => console.warn('Failed to close audio context', e));
          sourceMap.delete(audioElement);
        }
      }, 0);
    };
  }, [audioElement]);

  useEffect(() => {
    if (!audioElement || !isPlaying) return;
    const entry = sourceMap.get(audioElement);
    if (entry && entry.ctx.state === 'suspended') {
      entry.ctx.resume().catch((e) => console.warn('Failed to resume audio context', e));
    }
  }, [audioElement, isPlaying]);

  // HiDPI Render Loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.max(120, size.w);
    const height = Math.max(44, size.h);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);

    const colors = readThemeColors();
    const analyserNode = audioElement ? sourceMap.get(audioElement)?.analyser ?? null : null;
    const bufferLength = analyserNode ? analyserNode.frequencyBinCount : 64;
    const dataArray = new Uint8Array(bufferLength);

    const render = () => {
      ctx2d.clearRect(0, 0, width, height);

      // Calibrated hairline center & -6dB reference lines
      ctx2d.strokeStyle = colors.line;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(0, Math.round(height / 2) + 0.5);
      ctx2d.lineTo(width, Math.round(height / 2) + 0.5);
      ctx2d.stroke();

      if (analyserNode && isPlaying) {
        animFrameId.current = requestAnimationFrame(render);
        if (mode === 'bars') {
          analyserNode.getByteFrequencyData(dataArray);
          const barCount = Math.min(bufferLength, Math.max(32, Math.floor(width / 5)));
          const barStep = width / barCount;
          const barWidth = Math.max(1.5, barStep - 1.5);
          const gradient = ctx2d.createLinearGradient(0, height, 0, 0);
          gradient.addColorStop(0, colors.amber);
          gradient.addColorStop(1, colors.amberStrong);
          ctx2d.fillStyle = gradient;

          for (let i = 0; i < barCount; i++) {
            const bin = Math.floor((i / barCount) * (bufferLength * 0.72));
            const barHeight = Math.max(2, (dataArray[bin] / 255) * (height - 8));
            ctx2d.fillRect(i * barStep, height - barHeight - 2, barWidth, barHeight);
          }
        } else {
          analyserNode.getByteTimeDomainData(dataArray);
          ctx2d.lineWidth = 1.5;
          ctx2d.strokeStyle = colors.amber;
          ctx2d.beginPath();
          const sliceWidth = width / bufferLength;
          let x = 0;
          for (let i = 0; i < bufferLength; i++) {
            const v = dataArray[i] / 128.0;
            const y = (v * height) / 2;
            if (i === 0) ctx2d.moveTo(x, y);
            else ctx2d.lineTo(x, y);
            x += sliceWidth;
          }
          ctx2d.lineTo(width, height / 2);
          ctx2d.stroke();
        }
      } else if (peaksRef.current && peaksRef.current.length > 0) {
        const peaks = peaksRef.current;
        const dur =
          audioElement && Number.isFinite(audioElement.duration) && audioElement.duration > 0
            ? audioElement.duration
            : 0;
        const progress =
          dur > 0 && audioElement ? Math.min(1, Math.max(0, audioElement.currentTime / dur)) : 0;
        const barW = width / peaks.length;
        const playedCutoff = Math.floor(progress * peaks.length);

        for (let i = 0; i < peaks.length; i++) {
          const amp = Math.max(0.06, peaks[i]);
          const h = Math.max(2, amp * (height - 10));
          const y = (height - h) / 2;
          ctx2d.globalAlpha = i < playedCutoff ? 0.95 : 0.3;
          ctx2d.fillStyle = i < playedCutoff ? colors.amber : colors.amberStrong;
          ctx2d.fillRect(i * barW + 0.5, y, Math.max(1.5, barW - 1.5), h);
        }
        ctx2d.globalAlpha = 1;

        if (dur > 0) {
          const px = Math.round(progress * width) + 0.5;
          ctx2d.strokeStyle = colors.text;
          ctx2d.lineWidth = 1.25;
          ctx2d.beginPath();
          ctx2d.moveTo(px, 2);
          ctx2d.lineTo(px, height - 2);
          ctx2d.stroke();
        }
      } else {
        ctx2d.strokeStyle = colors.line;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath();
        const step = Math.max(16, Math.floor(width / 24));
        for (let tx = step; tx < width; tx += step) {
          const x = Math.round(tx) + 0.5;
          ctx2d.moveTo(x, height / 2 - 4);
          ctx2d.lineTo(x, height / 2 + 4);
        }
        ctx2d.stroke();
      }
    };

    render();
    const onScrub = () => {
      if (!isPlaying) render();
    };
    audioElement?.addEventListener('timeupdate', onScrub);
    audioElement?.addEventListener('seeked', onScrub);
    audioElement?.addEventListener('ended', onScrub);

    return () => {
      audioElement?.removeEventListener('timeupdate', onScrub);
      audioElement?.removeEventListener('seeked', onScrub);
      audioElement?.removeEventListener('ended', onScrub);
      if (animFrameId.current) cancelAnimationFrame(animFrameId.current);
    };
  }, [audioElement, isPlaying, mode, peaksTick, size.w, size.h]);

  const handleCanvasSeek = (clientX: number) => {
    const canvas = canvasRef.current;
    if (!canvas || !audioElement) return;
    const dur = audioElement.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    audioElement.currentTime = pct * dur;
  };

  return (
    <div className="bg-surface border border-line rounded-md px-3 py-2 overflow-hidden">
      <div className="flex items-center justify-between mb-1.5 gap-2">
        <span className="vf-status text-content-secondary">
          <span className={`vf-status-dot ${isPlaying ? 'text-success' : 'text-content-muted'}`} />
          <span>{label}</span>
          {hoverTime && (
            <span className="text-2xs font-mono text-brand vf-tnum ml-1">{hoverTime}</span>
          )}
        </span>
        <div className="vf-segment" role="tablist" aria-label="Visualizer mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'bars'}
            onClick={() => setMode('bars')}
            className={`vf-segment-item h-5 px-2 text-2xs ${mode === 'bars' ? 'is-active' : ''}`}
            title="Frequency Spectrum"
          >
            <BarChart2 className="w-3 h-3" />
            <span>FFT</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'wave'}
            onClick={() => setMode('wave')}
            className={`vf-segment-item h-5 px-2 text-2xs ${mode === 'wave' ? 'is-active' : ''}`}
            title="Oscilloscope Waveform"
          >
            <Activity className="w-3 h-3" />
            <span>Wave</span>
          </button>
        </div>
      </div>
      <div ref={containerRef} className="w-full h-16">
        <canvas
          ref={canvasRef}
          onClick={(e) => handleCanvasSeek(e.clientX)}
          onMouseMove={(e) => {
            if (!audioElement || !Number.isFinite(audioElement.duration) || audioElement.duration <= 0) {
              setHoverTime(null);
              return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            const pct = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
            setHoverTime(formatTimecode(pct * audioElement.duration));
          }}
          onMouseLeave={() => setHoverTime(null)}
          className={`w-full h-full block rounded bg-well border border-line ${
            audioElement?.src ? 'cursor-pointer' : ''
          }`}
        />
      </div>
    </div>
  );
};
