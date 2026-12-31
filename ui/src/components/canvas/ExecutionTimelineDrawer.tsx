import React, { useState } from 'react';
import {
  ChevronUp,
  ChevronDown,
  CheckCircle2,
  Clock,
  Volume2,
  Activity,
  X,
  Loader2,
} from 'lucide-react';
import { NodeExecutionState } from '../../types';
import { formatStageOutput, formatDurationMs } from '../../utils/pipelineTelemetry';
import { AudioVisualizer } from '../common/AudioVisualizer';
import { StudioAudioDeck } from '../common/StudioControls';

interface ExecutionTimelineDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  isRunning: boolean;
  totalTimeMs: number;
  stages: Array<{
    id: string;
    name: string;
    nodeType: string;
    state?: NodeExecutionState;
  }>;
  audioUrl: string | null;
  audioRef: React.RefObject<HTMLAudioElement | null>;
}

export const ExecutionTimelineDrawer: React.FC<ExecutionTimelineDrawerProps> = ({
  isOpen,
  onClose,
  isRunning,
  totalTimeMs,
  stages,
  audioUrl,
  audioRef,
}) => {
  const [isExpanded, setIsExpanded] = useState(true);
  const [isPlaying, setIsPlaying] = useState(false);
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null);
  const attachAudio = (el: HTMLAudioElement | null) => {
    (audioRef as React.MutableRefObject<HTMLAudioElement | null>).current = el;
    setAudioEl(el);
  };

  if (!isOpen) return null;

  return (
    <div
      className={`shrink-0 bg-surface border-t border-line text-xs select-none transition-all duration-200 ${
        isExpanded ? 'h-48' : 'h-9'
      }`}
    >
      {/* Header bar */}
      <div
        onClick={() => setIsExpanded((prev) => !prev)}
        className="h-9 px-4 border-b border-line bg-ink-900 flex items-center justify-between cursor-pointer hover:bg-elevated/70 transition-colors"
      >
        <div className="flex items-center space-x-3 min-w-0">
          <div className="flex items-center space-x-1.5 text-content font-semibold text-xs">
            <Activity className="w-3.5 h-3.5 text-content-muted shrink-0" />
            <span className="truncate">Execution Telemetry</span>
          </div>

          <div className="flex items-center space-x-2 text-2xs text-content-secondary vf-tnum shrink-0">
            <span>·</span>
            {isRunning ? (
              <span className="flex items-center space-x-1 text-brand">
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>Executing…</span>
              </span>
            ) : (
              <span className="flex items-center space-x-1">
                <Clock className="w-3 h-3 text-content-muted" />
                <span>{formatDurationMs(totalTimeMs)}</span>
              </span>
            )}
            <span>·</span>
            <span className="flex items-center space-x-1 text-content-secondary">
              <CheckCircle2 className="w-3 h-3" />
              <span>
                {stages.filter((s) => s.state?.status === 'success').length} / {stages.length} nodes
              </span>
            </span>
          </div>
        </div>

        <div className="flex items-center space-x-1.5 shrink-0">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setIsExpanded((prev) => !prev);
            }}
            className="p-1 rounded text-content-secondary hover:text-content"
            title={isExpanded ? 'Collapse Drawer' : 'Expand Drawer'}
            aria-label={isExpanded ? 'Collapse execution telemetry' : 'Expand execution telemetry'}
          >
            {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className="p-1 rounded text-content-secondary hover:text-danger"
            title="Close Drawer"
            aria-label="Close telemetry drawer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Expanded body */}
      {isExpanded && (
        <div className="px-4 py-2.5 h-[calc(100%-2.25rem)] flex flex-col md:flex-row items-stretch gap-4 overflow-hidden">
          {/* Left: Step-by-step Gantt Timeline */}
          <div className="flex-1 overflow-y-auto divide-y divide-line/50 pr-1 vf-scroll min-w-0">
            <div className="vf-label pb-1.5">Stage progression &amp; measured latencies</div>

            {stages.map((stage, idx) => {
              const status = stage.state?.status || 'idle';
              const latency = stage.state?.latencyMs;
              const measured = typeof latency === 'number';
              const maxLatency = Math.max(
                ...stages.map((s) => (typeof s.state?.latencyMs === 'number' ? s.state.latencyMs : 0)),
                100
              );
              const barWidth = measured
                ? Math.max(8, Math.min(100, (latency! / maxLatency) * 100))
                : 0;
              const stageOutputSummary = stage.state?.output
                ? formatStageOutput(stage.state.output)
                : null;

              return (
                <div
                  key={stage.id}
                  className="flex items-center gap-3 text-xs py-1.5 px-1 hover:bg-elevated/35 transition-colors"
                  title={
                    stageOutputSummary
                      ? `${stage.name}: ${stageOutputSummary}${
                          stage.state?.message ? ` (${stage.state.message})` : ''
                        }`
                      : stage.state?.message
                  }
                >
                  <span className="w-5 text-2xs text-content-muted font-mono vf-tnum">{idx + 1}</span>

                  <div className="w-48 min-w-0">
                    <span className="text-content font-medium block truncate">{stage.name}</span>
                    <span className="text-2xs text-content-muted block truncate">
                      {stage.nodeType.replace(/_/g, ' ')}
                      {stageOutputSummary ? ` · ${stageOutputSummary}` : ''}
                    </span>
                  </div>

                  {/* Latency Progress Bar */}
                  <div className="flex-1 bg-elevated h-2 rounded-full overflow-hidden relative">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        status === 'running'
                          ? 'bg-brand w-full'
                          : status === 'success'
                          ? 'bg-success'
                          : status === 'error'
                          ? 'bg-danger'
                          : status === 'bypassed'
                          ? 'bg-raised border-dashed border border-line-strong'
                          : 'bg-line'
                      }`}
                      style={{
                        width:
                          status === 'running' || status === 'bypassed'
                            ? '100%'
                            : status === 'success' && measured
                            ? `${barWidth}%`
                            : status === 'success'
                            ? '100%'
                            : '0%',
                      }}
                    />
                  </div>

                  {/* Status readout */}
                  <div className="w-16 text-right font-mono vf-tnum">
                    {status === 'running' && (
                      <span className="text-brand text-2xs">Running…</span>
                    )}
                    {status === 'waiting' && (
                      <span className="text-content-muted text-2xs">Queued</span>
                    )}
                    {status === 'success' && (
                      <span className="text-success text-2xs font-medium">
                        {measured ? `${latency}ms` : 'Done'}
                      </span>
                    )}
                    {status === 'error' && (
                      <span className="text-danger text-2xs font-medium">Failed</span>
                    )}
                    {status === 'bypassed' && (
                      <span className="text-content-muted text-2xs">Bypassed</span>
                    )}
                    {status === 'idle' && (
                      <span className="text-content-muted text-2xs">Idle</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Right: Master Output Audio Telemetry */}
          {audioUrl && (
            <div className="md:w-96 flex flex-col gap-2 md:border-l border-line md:pl-4 shrink-0">
              <div className="flex items-center justify-between">
                <span className="vf-label flex items-center gap-1.5">
                  <Volume2 className="w-3.5 h-3.5" />
                  <span>Master Audio Output</span>
                </span>
                <span className="text-2xs text-content-muted">RIFF WAV</span>
              </div>

              <audio
                ref={attachAudio}
                src={audioUrl}
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onEnded={() => setIsPlaying(false)}
                className="hidden"
              />

              <StudioAudioDeck
                audioElement={audioEl}
                src={audioUrl}
                isPlaying={isPlaying}
                downloadName="voxforge-master-output.wav"
                compact
              />

              <div className="flex-1 min-h-0">
                <AudioVisualizer audioElement={audioEl} isPlaying={isPlaying} />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
