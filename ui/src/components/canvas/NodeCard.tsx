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
  Loader2,
  AlertCircle,
  EyeOff,
  Eye,
  Headphones,
  Clock,
  Film,
  ShieldCheck,
  ArrowRightLeft,
} from 'lucide-react';
import { PipelineNode, NodeExecutionState } from '../../types';
import { formatStageOutput } from '../../utils/pipelineTelemetry';

interface NodeCardProps {
  node: PipelineNode;
  isSelected: boolean;
  isConnectingTarget?: boolean;
  executionState?: NodeExecutionState;
  /** Name of the browser-uploaded AudioMux bed, when one is loaded. */
  backgroundAudioName?: string | null;
  onSelect: (id: string, isMulti?: boolean) => void;
  onDelete: (id: string) => void;
  onDuplicate?: (id: string) => void;
  onPointerDown?: (e: React.PointerEvent, id: string) => void;
  onConnectStart?: (nodeId: string, e: React.PointerEvent) => void;
  onConnectEnd?: (nodeId: string) => void;
  onToggleDisable?: (id: string) => void;
  style?: React.CSSProperties;
}

const nodeIcons: Record<string, React.ReactNode> = {
  character_voice: <Mic className="w-4 h-4 text-content-secondary" />,
  text_input: <FileText className="w-4 h-4 text-content-secondary" />,
  speaker_parser: <Users className="w-4 h-4 text-content-secondary" />,
  voice_assigner: <UserCheck className="w-4 h-4 text-content-secondary" />,
  audio_merge: <Layers className="w-4 h-4 text-content-secondary" />,
  synthesizer: <Cpu className="w-4 h-4 text-content-secondary" />,
  audio_filter: <Sliders className="w-4 h-4 text-content-secondary" />,
  document_chunker: <FileText className="w-4 h-4 text-content-secondary" />,
  asr_transcriber: <Headphones className="w-4 h-4 text-content-secondary" />,
  diarization: <Users className="w-4 h-4 text-content-secondary" />,
  output_sink: <Save className="w-4 h-4 text-content-secondary" />,
  audio_time_stretch: <Clock className="w-4 h-4 text-content-secondary" />,
  audio_mux: <Film className="w-4 h-4 text-content-secondary" />,
  watermark: <ShieldCheck className="w-4 h-4 text-content-secondary" />,
  voice_conversion: <ArrowRightLeft className="w-4 h-4 text-content-secondary" />,
};

const nodeCategoryLabels: Record<string, string> = {
  character_voice: 'Voice Input',
  text_input: 'Script Input',
  speaker_parser: 'Parsing',
  voice_assigner: 'Routing',
  audio_merge: 'Assembly',
  synthesizer: 'TTS Engine',
  audio_filter: 'Mastering',
  document_chunker: 'Preprocess',
  asr_transcriber: 'Transcription',
  diarization: 'Transcription',
  output_sink: 'Output',
  audio_time_stretch: 'Time & Pitch',
  audio_mux: 'Encoding',
  watermark: 'Provenance',
  voice_conversion: 'DSP Morph',
};

export const NodeCard: React.FC<NodeCardProps> = ({
  node,
  isSelected,
  isConnectingTarget,
  executionState,
  backgroundAudioName,
  onSelect,
  onDelete,
  onDuplicate,
  onPointerDown,
  onConnectStart,
  onConnectEnd,
  onToggleDisable,
  style,
}) => {
  const dragStartRef = React.useRef<{ x: number; y: number } | null>(null);
  const isRunning = executionState?.status === 'running';
  const isSuccess = executionState?.status === 'success';
  const isError = executionState?.status === 'error';
  const isWaiting = executionState?.status === 'waiting';
  const isDisabled = !!node.disabled;
  const stageOutputSummary = executionState?.output
    ? formatStageOutput(executionState.output)
    : null;

  let borderStyle = 'border-line hover:border-line-strong';
  let shadowStyle = 'shadow-lg';

  if (isSelected) {
    borderStyle = 'border-brand';
    shadowStyle = 'shadow-lg';
  } else if (isRunning) {
    borderStyle = 'border-brand';
    shadowStyle = 'shadow-lg';
  } else if (isSuccess) {
    borderStyle = 'border-success/70';
    shadowStyle = 'shadow-lg';
  } else if (isError) {
    borderStyle = 'border-danger';
    shadowStyle = 'shadow-lg';
  } else if (isWaiting) {
    borderStyle = 'border-line-strong border-dashed';
    shadowStyle = 'shadow-lg';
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
      className={`node-card-interactive absolute w-64 rounded-md bg-surface border cursor-grab active:cursor-grabbing select-none transition-[border-color,box-shadow,opacity] duration-150 ${borderStyle} ${shadowStyle} ${
        isDisabled ? 'opacity-40 grayscale-[40%]' : ''
      } ${isSelected ? 'ring-1 ring-brand z-30' : isRunning ? 'z-40' : 'z-20'} group/card`}
    >
      {/* Fixed shoulder Input port connector (left, exact y + 27 anchor matching edges) */}
      <div
        onPointerUp={(e) => {
          e.stopPropagation();
          onConnectEnd?.(node.id);
        }}
        className={`absolute -left-3 top-[27px] -translate-y-1/2 w-5 h-5 rounded-full bg-surface border-2 transition-all duration-150 cursor-pointer z-30 group/inport flex items-center justify-center ${
          isConnectingTarget
            ? 'border-brand scale-125'
            : 'border-line-strong hover:border-content-secondary hover:scale-110'
        }`}
        title="Input wire (orders execution; no per-port data routing)"
      >
        <div
          className={`w-1.5 h-1.5 rounded-full transition-colors ${
            isConnectingTarget ? 'bg-brand' : 'bg-line-strong group-hover/inport:bg-brand'
          }`}
        />
      </div>

      {/* Fixed shoulder Output port connector (right, exact y + 27 anchor matching edges) */}
      <div
        onPointerDown={(e) => {
          e.stopPropagation();
          onConnectStart?.(node.id, e);
        }}
        className="absolute -right-3 top-[27px] -translate-y-1/2 w-5 h-5 rounded-full bg-surface border-2 border-line-strong hover:border-content-secondary hover:scale-110 flex items-center justify-center transition-all cursor-crosshair z-30 group/outport"
        title="Output wire (orders execution; no per-port data routing)"
      >
        <div className="w-1.5 h-1.5 rounded-full bg-line-strong group-hover/outport:bg-content-secondary transition-colors" />
      </div>

      {/* Card Header */}
      <div className="flex items-center justify-between h-[54px] px-3 py-2 border-b border-line bg-well rounded-t-md">
        <div className="flex items-center space-x-2 min-w-0">
          <div className="p-1 rounded bg-elevated border border-line shrink-0">
            {nodeIcons[node.node_type] || <Cpu className="w-4 h-4 text-content-muted" />}
          </div>
          <div className="min-w-0">
            <span className="text-2xs font-mono text-content-muted block truncate">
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
                <span className="text-2xs font-mono px-1 rounded bg-elevated text-content-muted border border-line font-semibold shrink-0">
                  Bypass
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Quick action controls */}
        <div className="flex items-center space-x-0.5">
          {/* Disable/Enable Toggle */}
          {onToggleDisable && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleDisable(node.id);
              }}
              className={`p-1 rounded hover:bg-elevated transition-colors ${
                isDisabled ? 'text-content-secondary' : 'text-content-muted hover:text-content'
              }`}
              title={isDisabled ? 'Enable node' : 'Disable node (bypass)'}
              aria-label={isDisabled ? `Enable ${node.name}` : `Disable ${node.name}`}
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
              className="text-content-muted hover:text-content p-1 rounded hover:bg-elevated transition-colors"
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
        <div className="bg-elevated border-b border-line px-3 py-1 flex items-center justify-between text-2xs font-mono text-content-secondary">
          <div className="flex items-center space-x-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-content-muted inline-block" />
            <span>Waiting in queue...</span>
          </div>
          <span className="opacity-70">Queued</span>
        </div>
      )}

      {isRunning && (
        <div className="bg-elevated border-b border-line px-3 py-1 flex items-center justify-between text-2xs font-mono text-content">
          <div className="flex items-center space-x-1.5">
            <Loader2 className="w-3 h-3 animate-spin text-brand" />
            <span>Processing...</span>
          </div>
          <span>Active</span>
        </div>
      )}

      {isSuccess && (
        <div className="bg-elevated border-b border-line px-3 py-1 text-2xs font-mono text-content-secondary space-y-0.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-success" />
              <span className="text-success">
                {executionState?.message === 'Loaded from saved render' ? 'Cached render' : 'Success'}
              </span>
            </div>
            <span>{typeof executionState?.latencyMs === 'number' ? `${executionState.latencyMs}ms` : 'Done'}</span>
          </div>
          {stageOutputSummary && (
            <div
              className="text-content-muted truncate"
              title={`Output left in pipeline context: ${stageOutputSummary}`}
            >
              {stageOutputSummary}
            </div>
          )}
        </div>
      )}

      {isError && (
        <div className="bg-danger/10 border-b border-danger/30 px-3 py-1 flex items-center justify-between text-2xs font-mono text-danger">
          <div className="flex items-center space-x-1.5">
            <AlertCircle className="w-3 h-3" />
            <span className="truncate max-w-[150px]">{executionState?.message || 'Execution Error'}</span>
          </div>
        </div>
      )}

      {/* Card Content Snippet */}
      <div className="p-3 text-xs font-mono text-content-secondary space-y-1">
        {node.node_type === 'character_voice' && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-2xs gap-2">
              <span className="font-semibold text-content truncate max-w-[120px]">
                {node.params.character_name || 'Character'}
              </span>
              <span className="text-2xs text-content-muted bg-well px-1.5 py-0.5 rounded border border-line truncate max-w-[90px]">
                {node.params.voice_id ? node.params.voice_id.split('-').slice(-1)[0] : 'Voice'}
              </span>
            </div>
            <p className="line-clamp-2 text-content-secondary font-sans text-xs italic">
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
            <span className="text-content truncate block">{node.params.default_voice || 'en-US-AriaNeural'}</span>
          </div>
        )}
        {node.node_type === 'audio_merge' && (
          <div className="text-2xs">
            <span>Pause Gap: </span>
            <span className="text-content">{node.params.pause_ms || 150}ms</span>
          </div>
        )}
        {node.node_type === 'audio_filter' && (
          <div className="text-2xs">
            <span>Peak Limit: </span>
            <span className="text-content">{((node.params.normalize_peak || 0.95) * 100).toFixed(0)}%</span>
          </div>
        )}
        {node.node_type === 'synthesizer' && (
          <div className="text-2xs text-content-secondary flex items-center justify-between gap-2">
            <span className="truncate">{node.params.voice || 'Upstream voices'}</span>
            <span className="text-content-muted shrink-0">{(node.params.speed ?? 1.0).toFixed(2)}x</span>
          </div>
        )}
        {node.node_type === 'output_sink' && (
          <div className="text-2xs flex items-center justify-between">
            <span>Output:</span>
            <span className="text-content">Master WAV</span>
          </div>
        )}
        {node.node_type === 'asr_transcriber' && (
          <div className="text-2xs flex items-center justify-between gap-2">
            <span className="truncate">{node.params.model || 'whisper-base'}</span>
            <span className="text-content-muted uppercase shrink-0">{node.params.language || 'auto'}</span>
          </div>
        )}
        {node.node_type === 'diarization' && (
          <div className="text-2xs flex items-center justify-between">
            <span>Label Rotation:</span>
            <span className="text-content">{node.params.max_speakers ?? 4} speakers</span>
          </div>
        )}
        {node.node_type === 'document_chunker' && (
          <div className="text-2xs flex items-center justify-between">
            <span>Default Speaker:</span>
            <span className="text-content truncate max-w-[110px]">{node.params.default_speaker ?? 'Narrator'}</span>
          </div>
        )}
        {node.node_type === 'audio_time_stretch' && (
          <div className="space-y-0.5 text-2xs">
            <div className="flex items-center justify-between text-content-secondary">
              <span>Stretch Ratio:</span>
              <span className="font-mono text-content">
                {(node.params.stretch_ratio ?? node.params.speed_ratio ?? 1.0).toFixed(2)}x
              </span>
            </div>
            <div className="text-content-muted font-mono">Pitch-preserving WSOLA</div>
          </div>
        )}
        {node.node_type === 'audio_mux' && (
          <div className="text-2xs space-y-0.5">
            <div className="flex items-center justify-between">
              <span>Voice / BG:</span>
              <span className="text-content">
                {(node.params.voice_volume ?? 1.0).toFixed(2)} × / {(node.params.background_volume ?? 0.15).toFixed(2)} ×
              </span>
            </div>
            <div className="text-content-muted font-mono truncate">
              {backgroundAudioName
                ? `Uploaded: ${backgroundAudioName}`
                : node.params.background_audio_path
                ? 'Server WAV background'
                : 'No background file set'}
            </div>
          </div>
        )}
        {node.node_type === 'watermark' && (
          <div className="space-y-0.5 text-2xs">
            <div className="flex items-center justify-between text-content-secondary">
              <span>Provenance:</span>
              <span className="font-mono text-content">
                0x{((node.params.payload || 0x5658) as number).toString(16).toUpperCase()} (VX)
              </span>
            </div>
            <div className="text-content-muted font-mono">
              Spread-Spectrum Invisible Embed
            </div>
          </div>
        )}
        {node.node_type === 'voice_conversion' && (
          <div className="space-y-0.5 text-2xs">
            <div className="flex items-center justify-between text-content-secondary">
              <span>Pitch Shift:</span>
              <span className="font-mono text-content">
                {node.params.pitch_shift_semitones || 0} st
              </span>
            </div>
            <div className="flex items-center justify-between text-content-muted font-mono">
              <span>Warmth:</span>
              <span>{((node.params.timbre_warmth ?? 0.45) * 100).toFixed(0)}%</span>
            </div>
            <div className="text-content-muted font-mono">
              DSP pitch + warmth · no neural voice conversion
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
