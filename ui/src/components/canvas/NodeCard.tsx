import React from 'react';
import {
  FileText,
  Users,
  UserCheck,
  Cpu,
  Sliders,
  Layers,
  Save,
  Trash2,
  Copy,
  Mic,
  Play,
  Loader2,
  CheckCircle2,
  AlertCircle,
  EyeOff,
  Eye,
  Headphones,
  Clock,
  Film,
  ShieldCheck,
  Wand2,
} from 'lucide-react';
import { PipelineNode, NodeExecutionState } from '../../types';

interface NodeCardProps {
  node: PipelineNode;
  isSelected: boolean;
  isConnectingTarget?: boolean;
  executionState?: NodeExecutionState;
  onSelect: (id: string, isMulti?: boolean) => void;
  onDelete: (id: string) => void;
  onDuplicate?: (id: string) => void;
  onPointerDown?: (e: React.PointerEvent, id: string) => void;
  onConnectStart?: (nodeId: string, e: React.PointerEvent) => void;
  onConnectEnd?: (nodeId: string) => void;
  onTestStep?: (id: string) => void;
  onToggleDisable?: (id: string) => void;
  style?: React.CSSProperties;
}

const nodeIcons: Record<string, React.ReactNode> = {
  character_voice: <Mic className="w-4 h-4 text-brand" />,
  text_input: <FileText className="w-4 h-4 text-info" />,
  speaker_parser: <Users className="w-4 h-4 text-brand" />,
  voice_assigner: <UserCheck className="w-4 h-4 text-brand" />,
  synthesizer: <Cpu className="w-4 h-4 text-success" />,
  audio_filter: <Sliders className="w-4 h-4 text-brand" />,
  audio_merge: <Layers className="w-4 h-4 text-info" />,
  output_sink: <Save className="w-4 h-4 text-danger" />,
  asr_transcriber: <Headphones className="w-4 h-4 text-brand" />,
  diarization: <UserCheck className="w-4 h-4 text-info" />,
  document_chunker: <FileText className="w-4 h-4 text-info" />,
  audio_time_stretch: <Clock className="w-4 h-4 text-brand" />,
  audio_mux: <Film className="w-4 h-4 text-danger" />,
  watermark: <ShieldCheck className="w-4 h-4 text-success" />,
  voice_conversion: <Wand2 className="w-4 h-4 text-brand" />,
};

const nodeCategoryLabels: Record<string, string> = {
  character_voice: 'Character',
  text_input: 'Ingestion',
  speaker_parser: 'Analysis',
  voice_assigner: 'Routing',
  synthesizer: 'Synthesis',
  audio_filter: 'DSP Filter',
  audio_merge: 'Mastering',
  output_sink: 'Output Sink',
  asr_transcriber: 'Audio Ingestion',
  diarization: 'Audio Analysis',
  document_chunker: 'Preprocessing',
  audio_time_stretch: 'DSP Warp',
  audio_mux: 'Video Dubbing',
  watermark: 'Provenance',
  voice_conversion: 'Voice Morph',
};

export const NodeCard: React.FC<NodeCardProps> = ({
  node,
  isSelected,
  isConnectingTarget,
  executionState,
  onSelect,
  onDelete,
  onDuplicate,
  onPointerDown,
  onConnectStart,
  onConnectEnd,
  onTestStep,
  onToggleDisable,
  style,
}) => {
  const dragStartRef = React.useRef<{ x: number; y: number } | null>(null);
  const isRunning = executionState?.status === 'running';
  const isSuccess = executionState?.status === 'success';
  const isError = executionState?.status === 'error';
  const isWaiting = executionState?.status === 'waiting';
  const isDisabled = !!node.disabled;

  let borderStyle = 'border-line hover:border-line-strong';
  let shadowStyle = 'shadow-xl';

  if (isSelected) {
    borderStyle = 'border-brand ring-2 ring-brand/80';
    shadowStyle = 'shadow-2xl shadow-brand/30';
  } else if (isRunning) {
    borderStyle = 'border-brand ring-2 ring-brand/60 animate-pulse';
    shadowStyle = 'shadow-2xl shadow-brand/30';
  } else if (isSuccess) {
    borderStyle = 'border-success/90 ring-1 ring-success/40';
    shadowStyle = 'shadow-xl shadow-success/10';
  } else if (isError) {
    borderStyle = 'border-danger ring-2 ring-danger/40';
    shadowStyle = 'shadow-xl shadow-danger/20';
  } else if (isWaiting) {
    borderStyle = 'border-brand/80 border-dashed ring-1 ring-brand/30';
    shadowStyle = 'shadow-lg shadow-brand/10';
  }

  return (
    <div
      style={style}
      onPointerDown={(e) => {
        dragStartRef.current = { x: e.clientX, y: e.clientY };
        onPointerDown?.(e, node.id);
      }}
      onPointerUp={(e) => {
        if (isConnectingTarget) {
          e.stopPropagation();
          onConnectEnd?.(node.id);
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (dragStartRef.current) {
          const dist = Math.hypot(e.clientX - dragStartRef.current.x, e.clientY - dragStartRef.current.y);
          dragStartRef.current = null;
          if (dist > 4) {
            return;
          }
        }
        onSelect(node.id, e.shiftKey || e.ctrlKey || e.metaKey);
      }}
      className={`node-card-interactive absolute w-64 rounded-xl bg-surface border cursor-grab active:cursor-grabbing select-none transition-[border-color,box-shadow,opacity] duration-150 ${borderStyle} ${shadowStyle} ${
        isDisabled ? 'opacity-40 grayscale-[40%]' : ''
      } ${isSelected ? 'z-30' : isRunning ? 'z-40' : 'z-20'} group/card`}
    >
      {/* Explicit Selection Indicator Ring & Corner Badge (n8n Style) */}
      {isSelected && (
        <div className="absolute -inset-1.5 rounded-2xl border-2 border-brand ring-4 ring-brand/25 pointer-events-none z-50 shadow-[0_0_25px_rgba(245,158,11,0.45)]">
          <div className="absolute -top-3 -right-2 bg-brand text-ink-1000 text-2xs font-mono font-bold px-1.5 py-0.5 rounded-full shadow-md flex items-center space-x-1">
            <span>Selected</span>
          </div>
        </div>
      )}
      {/* Input port connector (left) */}
      <div
        onPointerUp={(e) => {
          e.stopPropagation();
          onConnectEnd?.(node.id);
        }}
        className={`absolute -left-3.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-surface border-2 transition-all duration-150 cursor-pointer z-30 group/inport flex items-center justify-center ${
          isConnectingTarget
            ? 'border-brand ring-4 ring-brand/40 scale-125 animate-pulse shadow-[0_0_16px_rgba(245,158,11,0.8)]'
            : 'border-info hover:border-brand hover:scale-125 shadow-lg'
        }`}
        title="Input port (drop wire here)"
      >
        <div
          className={`w-2 h-2 rounded-full transition-colors ${
            isConnectingTarget ? 'bg-brand' : 'bg-info group-hover/inport:bg-brand'
          }`}
        />
      </div>

      {/* Output port connector (right) */}
      <div
        onPointerDown={(e) => {
          e.stopPropagation();
          onConnectStart?.(node.id, e);
        }}
        className="absolute -right-3.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-surface border-2 border-success hover:border-brand hover:scale-125 flex items-center justify-center shadow-lg transition-transform cursor-crosshair z-30 group/outport"
        title="Output port (drag to connect next node)"
      >
        <div className="w-2 h-2 rounded-full bg-success group-hover/outport:bg-brand transition-colors" />
      </div>

      {/* Card Header */}
      <div className="flex items-center justify-between p-3 border-b border-line bg-app rounded-t-xl">
        <div className="flex items-center space-x-2 min-w-0">
          <div className="p-1 rounded bg-elevated border border-line shrink-0">
            {nodeIcons[node.node_type] || <Cpu className="w-4 h-4 text-gray-400" />}
          </div>
          <div className="min-w-0">
            <span className="text-2xs font-mono tracking-wider text-content-secondary block truncate">
              {nodeCategoryLabels[node.node_type] || 'Node'}
            </span>
            <div className="flex items-center space-x-1.5">
              <h2
                className={`text-xs font-semibold text-content truncate max-w-[110px] ${
                  isDisabled ? 'line-through text-content-muted' : ''
                }`}
              >
                {node.name}
              </h2>
              {isDisabled && (
                <span className="text-2xs font-mono px-1 rounded bg-brand/15 text-brand border border-brand/30 font-semibold shrink-0">
                  Bypass
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Quick action controls */}
        <div className="flex items-center space-x-0.5">
          {/* Test step play button on hover */}
          {onTestStep && !isDisabled && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onTestStep(node.id);
              }}
              disabled={isRunning}
              className="p-1 rounded text-content-secondary hover:text-brand hover:bg-elevated opacity-0 group-hover/card:opacity-100 transition-all"
              title="Test this step (single-node run)"
            >
              <Play className="w-3.5 h-3.5" />
            </button>
          )}

          {/* Disable/Enable Toggle */}
          {onToggleDisable && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleDisable(node.id);
              }}
              className={`p-1 rounded hover:bg-elevated transition-colors ${
                isDisabled ? 'text-brand' : 'text-content-muted hover:text-content opacity-0 group-hover/card:opacity-100'
              }`}
              title={isDisabled ? 'Enable node' : 'Disable node (bypass)'}
            >
              {isDisabled ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            </button>
          )}

          {onDuplicate && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDuplicate(node.id);
              }}
              className="text-content-muted hover:text-brand p-1 rounded hover:bg-elevated transition-colors"
              title="Duplicate node (Ctrl+D)"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDelete(node.id);
            }}
            className="text-content-muted hover:text-danger p-1 rounded hover:bg-elevated transition-colors"
            title="Delete node (Del)"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Execution status indicator badge */}
      {isWaiting && (
        <div className="bg-brand/10 border-b border-brand/20 px-3 py-1 flex items-center justify-between text-2xs font-mono text-brand">
          <div className="flex items-center space-x-1.5">
            <span className="w-2 h-2 rounded-full bg-brand animate-ping inline-block" />
            <span>Waiting in queue...</span>
          </div>
            <span className="text-2xs tracking-wider font-semibold opacity-70">Queued</span>
        </div>
      )}

      {isRunning && (
        <div className="bg-brand/15 border-b border-brand/30 px-3 py-1 flex items-center justify-between text-2xs font-mono text-brand">
          <div className="flex items-center space-x-1.5">
            <Loader2 className="w-3 h-3 animate-spin text-brand" />
            <span>Processing...</span>
          </div>
            <span className="text-2xs tracking-wider font-semibold">Active</span>
        </div>
      )}

      {isSuccess && (
        <div className="bg-success/10 border-b border-success/25 px-3 py-1 flex items-center justify-between text-2xs font-mono text-success">
          <div className="flex items-center space-x-1.5">
            <CheckCircle2 className="w-3 h-3 text-success" />
            <span>Success</span>
          </div>
          <span>{executionState?.latencyMs ? `${executionState.latencyMs}ms` : 'Done'}</span>
        </div>
      )}

      {isError && (
        <div className="bg-danger/15 border-b border-danger/30 px-3 py-1 flex items-center justify-between text-2xs font-mono text-danger">
          <div className="flex items-center space-x-1.5">
            <AlertCircle className="w-3 h-3 text-danger" />
            <span className="truncate max-w-[150px]">{executionState?.message || 'Execution Error'}</span>
          </div>
        </div>
      )}

      {/* Card Content Snippet */}
      <div className="p-3 text-xs font-mono text-content-secondary space-y-1">
        {node.node_type === 'character_voice' && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-2xs">
              <span className="font-semibold text-brand truncate max-w-[120px]">
                {node.params.character_name || 'Character'}
              </span>
                <span className="text-2xs text-info bg-info/50 px-1.5 py-0.5 rounded border border-info/50 truncate max-w-[90px]">
                {node.params.voice_id ? node.params.voice_id.split('-').slice(-1)[0] : 'Voice'}
              </span>
            </div>
              <p className="line-clamp-2 text-content font-sans text-xs italic">
              "{node.params.text || 'No dialogue entered'}"
            </p>
          </div>
        )}
        {node.node_type === 'text_input' && (
          <p className="line-clamp-2 text-content font-sans text-xs">
            "{node.params.text || 'No text provided'}"
          </p>
        )}
        {node.node_type === 'voice_assigner' && (
          <div className="text-2xs">
            <span>Default: </span>
            <span className="text-brand truncate block">{node.params.default_voice || 'en-US-AriaNeural'}</span>
          </div>
        )}
        {node.node_type === 'audio_merge' && (
          <div className="text-2xs">
            <span>Pause Gap: </span>
            <span className="text-info">{node.params.pause_ms || 150}ms</span>
          </div>
        )}
        {node.node_type === 'audio_filter' && (
          <div className="text-2xs">
            <span>Peak Limit: </span>
            <span className="text-success">{((node.params.normalize_peak || 0.95) * 100).toFixed(0)}%</span>
          </div>
        )}
        {node.node_type === 'synthesizer' && (
          <div className="text-2xs text-success flex items-center justify-between">
            <span>Neural Fast Path</span>
              <span className="text-2xs text-content-muted">{(node.params.speed || 1.0).toFixed(1)}x</span>
          </div>
        )}
        {node.node_type === 'output_sink' && (
          <div className="text-2xs text-danger">
            <span>Container: </span>
            <span>WAV / 24kHz</span>
          </div>
        )}
        {node.node_type === 'asr_transcriber' && (
          <div className="text-2xs text-brand">
            <span>Engine: </span>
            <span>Whisper Large-v3</span>
          </div>
        )}
        {node.node_type === 'diarization' && (
          <div className="text-2xs text-info">
            <span>Diarizer: </span>
            <span>PyAnnote Neural</span>
          </div>
        )}
        {node.node_type === 'document_chunker' && (
          <div className="text-2xs text-info">
            <span>Max Chunk: </span>
            <span>{node.params.chunk_size || 500} words</span>
          </div>
        )}
        {node.node_type === 'audio_time_stretch' && (
          <div className="space-y-0.5 text-2xs">
            <div className="flex items-center justify-between text-brand">
              <span>Stretch Ratio:</span>
                <span className="font-mono text-2xs text-brand font-bold">
                {(node.params.stretch_ratio ?? node.params.speed_ratio ?? 1.0).toFixed(2)}x
              </span>
            </div>
              <div className="flex items-center justify-between text-content-secondary text-2xs font-mono">
              <span>Pitch Mode:</span>
              <span>{node.params.preserve_pitch !== false ? 'WSOLA Lock' : 'Resample'}</span>
            </div>
          </div>
        )}
        {node.node_type === 'audio_mux' && (
          <div className="text-2xs text-danger">
            <span>Muxer: </span>
            <span>FFmpeg Stream Copy</span>
          </div>
        )}
        {node.node_type === 'watermark' && (
          <div className="space-y-0.5 text-2xs">
            <div className="flex items-center justify-between text-success">
              <span>Provenance:</span>
                <span className="font-mono text-2xs text-success font-bold">
                0x{((node.params.payload || 0x5658) as number).toString(16).toUpperCase()} (VX)
              </span>
            </div>
              <div className="text-2xs text-content-secondary font-mono">
              Spread-Spectrum Invisible Embed
            </div>
          </div>
        )}
        {node.node_type === 'voice_conversion' && (
          <div className="space-y-0.5 text-2xs">
            <div className="flex items-center justify-between text-brand">
              <span>Pitch Shift:</span>
                <span className="font-mono text-2xs text-brand font-bold">
                {node.params.pitch_shift_semitones || 0} st
              </span>
            </div>
              <div className="flex items-center justify-between text-content-secondary text-2xs font-mono">
              <span>Warmth:</span>
              <span>{((node.params.timbre_warmth || 0.5) * 100).toFixed(0)}%</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
