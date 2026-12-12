import React, { useEffect, useRef, useState } from 'react';
import { Activity, BarChart2 } from 'lucide-react';

interface AudioVisualizerProps {
  audioElement: HTMLAudioElement | null;
  isPlaying?: boolean;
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
 * unmount still closes the context instead of leaking it (repeatedly opening the
 * Voice Lab used to pile up AudioContexts until the browser refused new ones).
 */
const sourceMap = new WeakMap<HTMLAudioElement, VisualizerEntry>();

export const AudioVisualizer: React.FC<AudioVisualizerProps> = ({ audioElement, isPlaying }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<'bars' | 'wave'>('bars');
  const animFrameId = useRef<number | null>(null);

  // Acquire (or reuse) the analyser for this audio element.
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
        const AudioCtxClass = window.AudioContext || (window as any).webkitAudioContext;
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
      // The element may already be connected, or the context was blocked.
      console.warn('Audio visualizer could not attach to the audio element', e);
    }

    const entry = acquired;
    return () => {
      if (!entry) return;
      entry.refs -= 1;
      if (entry.refs > 0) return;
      // Defer the close by a tick so a StrictMode remount can cancel it.
      entry.closeTimer = setTimeout(() => {
        if (entry.refs <= 0) {
          audioElement.removeEventListener('play', entry.resumeCtx);
          audioElement.removeEventListener('playing', entry.resumeCtx);
          entry.ctx.close().catch((e) => console.warn('Failed to close audio context', e));
          sourceMap.delete(audioElement);
        }
      }, 0);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioElement]);

  // Browsers start contexts suspended until a user gesture; resume while playing.
  useEffect(() => {
    if (!audioElement || !isPlaying) return;
    const entry = sourceMap.get(audioElement);
    if (entry && entry.ctx.state === 'suspended') {
      entry.ctx.resume().catch((e) => console.warn('Failed to resume audio context', e));
    }
  }, [audioElement, isPlaying]);

  // Render loop.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return;

    const analyserNode = audioElement ? sourceMap.get(audioElement)?.analyser ?? null : null;
    const bufferLength = analyserNode ? analyserNode.frequencyBinCount : 64;
    const dataArray = new Uint8Array(bufferLength);

    const render = () => {
      const width = canvas.width;
      const height = canvas.height;

      ctx2d.clearRect(0, 0, width, height);

      // Background grid line
      ctx2d.strokeStyle = '#1E293B';
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(0, height / 2);
      ctx2d.lineTo(width, height / 2);
      ctx2d.stroke();

      if (analyserNode && isPlaying) {
        animFrameId.current = requestAnimationFrame(render);
        if (mode === 'bars') {
          analyserNode.getByteFrequencyData(dataArray);
          const barWidth = (width / bufferLength) * 2.2;
          let x = 0;

          // One gradient per frame instead of one per bar.
          const gradient = ctx2d.createLinearGradient(0, height, 0, 0);
          gradient.addColorStop(0, '#D97706');
          gradient.addColorStop(0.65, '#F5A623');
          gradient.addColorStop(1, '#FDE68A');
          ctx2d.fillStyle = gradient;

          for (let i = 0; i < bufferLength; i++) {
            const barHeight = (dataArray[i] / 255) * height * 0.9;
            ctx2d.fillRect(x, height - barHeight, barWidth - 1, barHeight);
            x += barWidth;
          }
        } else {
          analyserNode.getByteTimeDomainData(dataArray);
          ctx2d.lineWidth = 1.75;
          ctx2d.strokeStyle = '#F5A623';
          ctx2d.beginPath();

          const sliceWidth = (width * 1.0) / bufferLength;
          let x = 0;

          for (let i = 0; i < bufferLength; i++) {
            const v = dataArray[i] / 128.0;
            const y = (v * height) / 2;

            if (i === 0) {
              ctx2d.moveTo(x, y);
            } else {
              ctx2d.lineTo(x, y);
            }
            x += sliceWidth;
          }
          ctx2d.lineTo(width, height / 2);
          ctx2d.stroke();
        }
      } else {
        // Calibrated zero-signal baseline ticks
        ctx2d.strokeStyle = 'rgba(148, 163, 184, 0.14)';
        ctx2d.lineWidth = 1;
        ctx2d.beginPath();
        ctx2d.moveTo(0, height - 10);
        ctx2d.lineTo(width, height - 10);
        const step = Math.max(16, Math.floor(width / 24));
        for (let tx = step; tx < width; tx += step) {
          ctx2d.moveTo(tx, height - 14);
          ctx2d.lineTo(tx, height - 6);
        }
        ctx2d.stroke();
      }
    };

    render();

    return () => {
      if (animFrameId.current) {
        cancelAnimationFrame(animFrameId.current);
      }
    };
  }, [audioElement, isPlaying, mode]);

  return (
    <div className="relative bg-surface border border-line rounded-lg px-3 py-2.5 overflow-hidden">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-2xs font-mono tracking-wider text-content-secondary flex items-center gap-1.5">
          <span className={`w-1.5 h-1.5 rounded-full ${isPlaying ? 'bg-success animate-pulse' : 'bg-content-muted'}`} />
          Audio Monitor
        </span>
        <div className="flex items-center space-x-1 bg-elevated p-0.5 rounded border border-line">
          <button
            onClick={() => setMode('bars')}
            className={`px-1.5 py-0.5 rounded text-2xs flex items-center gap-1 transition-colors ${
              mode === 'bars' ? 'bg-brand text-ink-1000 font-semibold' : 'text-content-secondary hover:text-content'
            }`}
            title="Frequency Spectrum"
          >
            <BarChart2 className="w-3 h-3" />
            <span>FFT</span>
          </button>
          <button
            onClick={() => setMode('wave')}
            className={`px-1.5 py-0.5 rounded text-2xs flex items-center gap-1 transition-colors ${
              mode === 'wave' ? 'bg-brand text-ink-1000 font-semibold' : 'text-content-secondary hover:text-content'
            }`}
            title="Oscilloscope Waveform"
          >
            <Activity className="w-3 h-3" />
            <span>Wave</span>
          </button>
        </div>
      </div>
      <canvas
        ref={canvasRef}
        width={480}
        height={56}
        className="w-full h-14 rounded bg-app border border-line"
      />
    </div>
  );
};
