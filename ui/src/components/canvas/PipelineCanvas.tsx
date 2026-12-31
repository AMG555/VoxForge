import React, { useState, useCallback, useRef, useEffect, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  Play,
  Loader2,
  Download,
  ZoomIn,
  ZoomOut,
  Maximize2,
  Plus,
  Move,
  Sliders,
  Cpu,
  Layers,
  FileText,
  Users,
  UserCheck,
  Save,
  Copy,
  Clipboard,
  Trash2,
  Edit2,
  Check,
  CheckSquare,
  X,
  AlertCircle,
  CheckCircle2,
  MoreHorizontal,
  Mic,
  StickyNote,
  Undo2,
  Redo2,
  FolderOpen,
  Headphones,
  Clock,
  Film,
  HelpCircle,
  LayoutGrid,
  ArrowLeft,
  Search,
  Upload,
  Square,
  ShieldCheck,
  ArrowRightLeft,
} from 'lucide-react';
import {
  PipelineNode,
  Voice,
  NodeExecutionState,
  NodeType,
  StageOutputSummary,
} from '../../types';
import { normalizeStageOutput } from '../../utils/pipelineTelemetry';
import { NodeCard } from './NodeCard';
import { NodeInspector } from './NodeInspector';
import { CanvasMiniMap } from './CanvasMiniMap';
import { ExecutionTimelineDrawer } from './ExecutionTimelineDrawer';
import { StickyNoteCard } from './StickyNoteCard';
import {
  WorkflowManagerModal,
} from './WorkflowManagerModal';
import {
  WorkflowStorage,
  StoredWorkflow,
  StickyNoteData,
} from '../../services/workflowStorage';
import { api, isAbortError } from '../../services/api';
import {
  loadRenderedAudio,
  renderedAudioDataFingerprint,
  renderedAudioTextFingerprint,
  saveRenderedAudio,
  stableStringify,
} from '../../services/renderedAudioCache';
import {
  assertSupportedNodeTypes,
  buildImportedWorkflow,
  parsePipelineClipboardJson,
  ParsedPipelineClipboard,
} from '../../utils/pipelineImport';
import { makeLocalId } from '../../utils/workflowLimits';
import { useDialogFocus } from '../../hooks/useDialogFocus';

interface PipelineCanvasProps {
  voices: Voice[];
  initialWorkflowId?: string;
  onBackToWorkflows?: () => void;
  /**
   * Registers a leave guard for in-app tab navigation. The guard returns true
   * when navigation may proceed (after asking to save dirty edits).
   */
  onLeaveGuardChange?: (guard: (() => boolean) | null) => void;
}

const PIPELINE_CACHE_PREFIX = 'pipeline:';

function pipelineUsesAsrAudio(nodes: Array<{ node_type: string }>): boolean {
  return nodes.some((n) => n.node_type === 'asr_transcriber');
}

function pipelineUsesBackgroundAudio(nodes: Array<{ node_type: string }>): boolean {
  return nodes.some((n) => n.node_type === 'audio_mux');
}

/**
 * Hash an uploaded audio payload once when it changes; returns null while the
 * digest is pending or when no audio is loaded.
 */
function useAudioDigest(dataUrl: string | null): string | null {
  const [hashed, setHashed] = useState<{ source: string; digest: string } | null>(null);
  useEffect(() => {
    if (!dataUrl) return;
    let cancelled = false;
    void renderedAudioDataFingerprint(dataUrl).then((digest) => {
      if (!cancelled) setHashed({ source: dataUrl, digest });
    });
    return () => {
      cancelled = true;
    };
  }, [dataUrl]);
  return dataUrl && hashed?.source === dataUrl ? hashed.digest : null;
}

/** Strip disabled nodes by bridging direct edges across bypassed steps. */
function buildExecutablePipeline(workflow: StoredWorkflow): {
  activeNodes: PipelineNode[];
  activeEdges: StoredWorkflow['edges'];
  disabledNodes: PipelineNode[];
} {
  const activeNodes = workflow.nodes.filter((n) => !n.disabled);
  const disabledNodes = workflow.nodes.filter((n) => n.disabled);
  const activeIds = new Set(activeNodes.map((n) => n.id));
  const disabledIds = new Set(disabledNodes.map((n) => n.id));
  let bridgedEdges = workflow.edges.map((e) => ({ ...e }));
  for (const dId of disabledIds) {
    const incoming = bridgedEdges.filter((e) => e.to_node === dId);
    const outgoing = bridgedEdges.filter((e) => e.from_node === dId);
    const remaining = bridgedEdges.filter((e) => e.from_node !== dId && e.to_node !== dId);
    incoming.forEach((inc) => {
      outgoing.forEach((out) => {
        if (inc.from_node !== out.to_node) {
          remaining.push({
            id: `${inc.id}-${out.id}`,
            from_node: inc.from_node,
            to_node: out.to_node,
          });
        }
      });
    });
    bridgedEdges = remaining;
  }
  const activeEdges = bridgedEdges.filter(
    (e) => activeIds.has(e.from_node) && activeIds.has(e.to_node)
  );
  return { activeNodes, activeEdges, disabledNodes };
}

/**
 * Execution-relevant slice of a workflow: ignores node positions and UI
 * metadata. Uploaded audio is represented by its content digest and only
 * included when the active graph has a node that consumes it, so cache keys
 * stay small and drag/edit renders do not re-hash multi-megabyte payloads.
 */
function pipelineCachePayload(
  workflow: StoredWorkflow,
  inputAudioDigest: string | null,
  backgroundAudioDigest: string | null
): unknown {
  const activeNodes = workflow.nodes.filter((n) => !n.disabled);
  const usesInputAudio = pipelineUsesAsrAudio(activeNodes);
  const usesBackgroundAudio = pipelineUsesBackgroundAudio(activeNodes);
  return {
    kind: 'pipeline',
    nodes: activeNodes.map((n) => ({
      id: n.id,
      name: n.name,
      node_type: n.node_type,
      params: n.params ?? {},
    })),
    edges: workflow.edges
      .map((e) => ({ from_node: e.from_node, to_node: e.to_node }))
      .sort((a, b) =>
        `${a.from_node}->${a.to_node}`.localeCompare(`${b.from_node}->${b.to_node}`)
      ),
    input_audio_sha256: usesInputAudio ? inputAudioDigest : null,
    background_audio_sha256: usesBackgroundAudio ? backgroundAudioDigest : null,
  };
}

function serializePipelineCachePayload(
  workflow: StoredWorkflow,
  inputAudioDigest: string | null,
  backgroundAudioDigest: string | null
): string {
  return stableStringify(
    pipelineCachePayload(workflow, inputAudioDigest, backgroundAudioDigest)
  );
}

type ParsedCachedStage = {
  node_id: string;
  latency_ms: number;
  output?: StageOutputSummary;
};

function parseCachedStages(raw: unknown): ParsedCachedStage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (stage): stage is { node_id: string; latency_ms: number; output?: unknown } =>
        typeof stage === 'object' &&
        stage !== null &&
        typeof (stage as { node_id?: unknown }).node_id === 'string' &&
        typeof (stage as { latency_ms?: unknown }).latency_ms === 'number' &&
        Number.isFinite((stage as { latency_ms: number }).latency_ms)
    )
    .map((stage) => {
      const output = normalizeStageOutput(stage.output);
      return {
        node_id: stage.node_id,
        latency_ms: stage.latency_ms,
        ...(output ? { output } : {}),
      };
    });
}

const NODE_TEMPLATES = [
  {
    type: 'character_voice' as NodeType,
    name: 'Character Voice & Line',
    category: 'Character',
    description: 'Single spoken line with speaker voice, speed & pitch',
    icon: <Mic className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: {
      character_name: 'Speaker',
      voice_id: 'en-US-AriaNeural',
      text: 'Enter spoken dialogue here...',
      speed: 1.0,
      pitch: 0,
    },
  },
  {
    type: 'text_input' as NodeType,
    name: 'Text Script Input',
    category: 'Ingestion',
    description: 'Paste plain text or multi-speaker script ("Host: ...")',
    icon: <FileText className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { text: 'New synthesized line.' },
  },
  {
    type: 'asr_transcriber' as NodeType,
    name: 'Audio Transcription (ASR)',
    category: 'Audio Ingestion',
    description: 'Transcribe speech audio into text using local Whisper',
    icon: <Headphones className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { model: 'whisper-base', language: 'en' },
  },
  {
    type: 'document_chunker' as NodeType,
    name: 'Document Chunker',
    category: 'Preprocessing',
    description: 'Split a script line-by-line into speaker segments',
    icon: <FileText className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { default_speaker: 'Narrator' },
  },
  {
    type: 'speaker_parser' as NodeType,
    name: 'Speaker Script Parser',
    category: 'Analysis',
    description: 'Detect speaker names from "Name: line" script format',
    icon: <Users className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: {},
  },
  {
    type: 'diarization' as NodeType,
    name: 'Speaker Label Rotation',
    category: 'Analysis',
    description: 'Assign placeholder speaker labels round-robin to unlabeled lines',
    icon: <UserCheck className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { max_speakers: 2, speaker_prefix: 'Speaker' },
  },
  {
    type: 'voice_assigner' as NodeType,
    name: 'Voice Assigner',
    category: 'Routing',
    description: 'Map each detected speaker to a voice or clone',
    icon: <UserCheck className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { default_voice: 'en-US-AriaNeural' },
  },
  {
    type: 'synthesizer' as NodeType,
    name: 'Speech Synthesizer',
    category: 'Synthesis',
    description: 'Render assigned dialogue lines into audio segments',
    icon: <Cpu className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { speed: 1.0, pitch: 0.0 },
  },
  {
    type: 'audio_filter' as NodeType,
    name: 'Mastering & EQ',
    category: 'DSP Filter',
    description: 'Trim silence, apply EQ, compression & peak normalize',
    icon: <Sliders className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { trim_silence: true, normalize_peak: 0.95 },
  },
  {
    type: 'audio_time_stretch' as NodeType,
    name: 'Audio Time Stretch',
    category: 'DSP Warp',
    description: 'Speed up or slow down audio while preserving pitch (WSOLA)',
    icon: <Clock className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { stretch_ratio: 1.05 },
  },
  {
    type: 'voice_conversion' as NodeType,
    name: 'DSP Voice Morph / Pitch',
    category: 'DSP Morph',
    description: 'DSP pitch shift + harmonic warmth (not neural speaker conversion)',
    icon: <ArrowRightLeft className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { pitch_shift_semitones: 0, timbre_warmth: 0.45 },
  },
  {
    type: 'watermark' as NodeType,
    name: 'Audio Watermark',
    category: 'Provenance',
    description: 'Embed spread-spectrum ownership signature into WAV',
    icon: <ShieldCheck className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { payload: 0x5658, strength: 0.0035 },
  },
  {
    type: 'audio_merge' as NodeType,
    name: 'Audio Track Merge',
    category: 'Mastering',
    description: 'Join segments in order with a fixed pause gap',
    icon: <Layers className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { pause_ms: 150 },
  },
  {
    type: 'audio_mux' as NodeType,
    name: 'Background Audio Mixer',
    category: 'Video Dubbing',
    description: 'Mix voice with an uploaded or server-local WAV background and ducking',
    icon: <Film className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { voice_volume: 1.0, background_volume: 0.15, ducking: true },
  },
  {
    type: 'output_sink' as NodeType,
    name: 'Master Audio Output',
    category: 'Output Sink',
    description: 'Export final rendered audio file (WAV)',
    icon: <Save className="w-3.5 h-3.5 text-content-muted" />,
    defaultParams: { format: 'wav' },
  },
];

const getNodePos = (node: PipelineNode): { x: number; y: number } => {
  return node.position || { x: 100, y: 100 };
};

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.5;
const NODE_WIDTH = 256;
const NODE_HEIGHT = 140;
const STICKY_NOTE_DEFAULT_HEIGHT = 170;
const QUICK_ADD_WIDTH = 288;
const QUICK_ADD_MAX_HEIGHT = 420;

function clampZoom(value: number): number {
  return Math.min(Math.max(Number(value.toFixed(3)), MIN_ZOOM), MAX_ZOOM);
}

function getCanvasContentBounds(
  nodes: PipelineNode[],
  notes: StickyNoteData[] = []
): { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number } | null {
  if (nodes.length === 0 && notes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  nodes.forEach((node) => {
    const pos = getNodePos(node);
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x + NODE_WIDTH + 4);
    maxY = Math.max(maxY, pos.y + NODE_HEIGHT);
  });
  notes.forEach((note) => {
    minX = Math.min(minX, note.position.x);
    minY = Math.min(minY, note.position.y);
    maxX = Math.max(maxX, note.position.x + (note.width || 260));
    maxY = Math.max(maxY, note.position.y + STICKY_NOTE_DEFAULT_HEIGHT);
  });

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

function computeQuickAddLayout(pos: { clientX: number; clientY: number }): {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
} {
  const margin = 8;
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const width = Math.min(QUICK_ADD_WIDTH, Math.max(220, vw - margin * 2));
  const left = Math.min(
    Math.max(pos.clientX - 16, margin),
    Math.max(margin, vw - width - margin)
  );
  const spaceBelow = vh - pos.clientY - 12 - margin;
  const spaceAbove = pos.clientY - 12 - margin;
  const openUp = spaceBelow < 280 && spaceAbove > spaceBelow;
  const available = Math.max(
    140,
    Math.min(QUICK_ADD_MAX_HEIGHT, Math.max(140, openUp ? spaceAbove : spaceBelow))
  );
  const rawTop = openUp ? pos.clientY - 12 - available : pos.clientY + 12;
  const top = Math.max(margin, Math.min(rawTop, vh - available - margin));
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    maxHeight: Math.round(available),
  };
}

interface AnchoredMenuLayout {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

/**
 * Fixed-position layout for a menu anchored to a toolbar trigger. Menus are
 * portaled to document.body so canvas overlays (minimap, toast, selected
 * nodes) cannot paint over them and narrow toolbars cannot clip them.
 */
function computeAnchoredMenuLayout(
  trigger: HTMLElement | null,
  preferredWidth: number,
  maxHeightLimit: number
): AnchoredMenuLayout {
  const margin = 8;
  const gap = 6;
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const width = Math.min(preferredWidth, Math.max(200, vw - margin * 2));
  const rect = trigger?.getBoundingClientRect();
  const anchorRight = rect ? rect.right : vw - margin;
  const anchorBottom = rect ? rect.bottom : 44;
  const anchorTop = rect ? rect.top : 44;
  const left = Math.min(
    Math.max(margin, anchorRight - width),
    Math.max(margin, vw - width - margin)
  );
  const spaceBelow = vh - anchorBottom - gap - margin;
  const spaceAbove = anchorTop - gap - margin;
  const placeAbove = spaceBelow < 240 && spaceAbove > spaceBelow;
  const maxHeight = Math.max(
    140,
    Math.min(maxHeightLimit, placeAbove ? spaceAbove : spaceBelow)
  );
  if (placeAbove) {
    return {
      left: Math.round(left),
      bottom: Math.round(Math.max(margin, vh - anchorTop + gap)),
      width: Math.round(width),
      maxHeight: Math.round(maxHeight),
    };
  }
  return {
    left: Math.round(left),
    top: Math.round(Math.max(margin, anchorBottom + gap)),
    width: Math.round(width),
    maxHeight: Math.round(maxHeight),
  };
}

function useAnchoredMenuLayout(
  open: boolean,
  triggerRef: React.RefObject<HTMLElement | null>,
  preferredWidth: number,
  maxHeightLimit: number
): AnchoredMenuLayout | null {
  const [layout, setLayout] = useState<AnchoredMenuLayout | null>(null);
  const updateLayout = useCallback(() => {
    setLayout(computeAnchoredMenuLayout(triggerRef.current, preferredWidth, maxHeightLimit));
  }, [triggerRef, preferredWidth, maxHeightLimit]);

  useLayoutEffect(() => {
    if (!open) {
      setLayout(null);
      return;
    }
    updateLayout();
    window.addEventListener('resize', updateLayout);
    window.addEventListener('scroll', updateLayout, true);
    return () => {
      window.removeEventListener('resize', updateLayout);
      window.removeEventListener('scroll', updateLayout, true);
    };
  }, [open, updateLayout]);

  return layout;
}

function getPipelinePreflightIssues(
  pipeline: StoredWorkflow,
  hasInputAudio: boolean,
  hasBackgroundAudio = false
): Array<{ nodeId?: string; message: string }> {
  const issues: Array<{ nodeId?: string; message: string }> = [];
  const activeNodes = pipeline.nodes.filter((n) => !n.disabled);
  const disabledNodes = pipeline.nodes.filter((n) => n.disabled);
  if (pipeline.nodes.length === 0) {
    issues.push({ message: 'Add a node to begin' });
    return issues;
  }
  if (activeNodes.length === 0) {
    issues.push({ message: 'All nodes are bypassed' });
    return issues;
  }

  const activeIds = new Set(activeNodes.map((n) => n.id));
  // Mirror the execution graph: bypassed nodes are removed and their incoming
  // and outgoing wires are bridged.
  const disabledIds = new Set(disabledNodes.map((n) => n.id));
  let bridgedEdges = pipeline.edges.map((e) => ({ ...e }));
  for (const dId of disabledIds) {
    const incoming = bridgedEdges.filter((e) => e.to_node === dId);
    const outgoing = bridgedEdges.filter((e) => e.from_node === dId);
    const remaining = bridgedEdges.filter((e) => e.from_node !== dId && e.to_node !== dId);
    incoming.forEach((inc) => {
      outgoing.forEach((out) => {
        if (inc.from_node !== out.to_node) {
          remaining.push({
            id: `${inc.id}-${out.id}`,
            from_node: inc.from_node,
            to_node: out.to_node,
          });
        }
      });
    });
    bridgedEdges = remaining;
  }
  const activeEdges = bridgedEdges.filter(
    (e) => activeIds.has(e.from_node) && activeIds.has(e.to_node)
  );

  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  activeNodes.forEach((n) => {
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  });
  activeEdges.forEach((e) => {
    inDegree.set(e.to_node, (inDegree.get(e.to_node) || 0) + 1);
    adj.get(e.from_node)!.push(e.to_node);
  });
  const queue = activeNodes.filter((n) => (inDegree.get(n.id) || 0) === 0).map((n) => n.id);
  let visited = 0;
  while (queue.length > 0) {
    const u = queue.shift()!;
    visited += 1;
    adj.get(u)?.forEach((v) => {
      const next = (inDegree.get(v) || 1) - 1;
      inDegree.set(v, next);
      if (next === 0) queue.push(v);
    });
  }
  if (visited !== activeNodes.length) {
    issues.push({ message: 'Wires form a cycle - remove circular connections' });
  }

  const hasProducer = activeNodes.some(
    (n) => n.node_type === 'synthesizer' || n.node_type === 'character_voice'
  );
  if (!hasProducer) {
    issues.push({ message: 'No speech node to render audio' });
  }

  const hasScriptText = activeNodes.some(
    (n) =>
      (n.node_type === 'text_input' || n.node_type === 'character_voice') &&
      typeof n.params?.text === 'string' &&
      n.params.text.trim().length > 0
  );

  if (activeNodes.length > 1) {
    const connectedIds = new Set<string>();
    activeEdges.forEach((e) => {
      connectedIds.add(e.from_node);
      connectedIds.add(e.to_node);
    });
    activeNodes.forEach((n) => {
      if (!connectedIds.has(n.id)) {
        issues.push({
          nodeId: n.id,
          message: `${n.name} has no wires (runs in declaration order)`,
        });
      }
    });
  }

  activeNodes.forEach((n) => {
    if (n.node_type === 'audio_mux') {
      const bgPath = typeof n.params?.background_audio_path === 'string'
        ? n.params.background_audio_path.trim()
        : '';
      if (!bgPath && !hasBackgroundAudio) {
        issues.push({
          nodeId: n.id,
          message: `${n.name} has no background WAV uploaded or path set (will apply voice volume only)`,
        });
      }
    }
    if (n.node_type === 'asr_transcriber') {
      if (!hasInputAudio && !hasScriptText) {
        issues.push({
          nodeId: n.id,
          message: `${n.name} needs input audio or a script with text`,
        });
      }
      if (n.params?.model === 'whisper-large-v3') {
        issues.push({
          nodeId: n.id,
          message: `${n.name} uses external-only whisper-large-v3`,
        });
      }
    }
  });

  return issues;
}

export const PipelineCanvas: React.FC<PipelineCanvasProps> = ({
  voices,
  initialWorkflowId,
  onBackToWorkflows,
  onLeaveGuardChange,
}) => {
  // ── Multi-Workflow Storage & Active Project State ────────────────────────
  const [pipeline, setPipeline] = useState<StoredWorkflow>(() => {
    if (initialWorkflowId) {
      const target = WorkflowStorage.getWorkflows().find((w) => w.id === initialWorkflowId);
      if (target) return target;
    }
    return WorkflowStorage.getActiveWorkflow();
  });
  const [openTabs, setOpenTabs] = useState<string[]>(() => {
    const tabs = WorkflowStorage.getOpenTabs();
    if (initialWorkflowId && !tabs.includes(initialWorkflowId)) {
      return [...tabs, initialWorkflowId];
    }
    return tabs;
  });
  const [isDirty, setIsDirty] = useState<boolean>(false);
  const [showManagerModal, setShowManagerModal] = useState<boolean>(false);

  useEffect(() => {
    if (initialWorkflowId && initialWorkflowId !== pipeline.id) {
      const target = WorkflowStorage.getWorkflows().find((w) => w.id === initialWorkflowId);
      if (target) {
        pipelineAbortRef.current?.abort();
        pipelineAbortRef.current = null;
        const next = JSON.parse(JSON.stringify(target)) as StoredWorkflow;
        setPipeline(next);
        resetHistory(next);
        setIsDirty(false);
        setSelectedNodeIds(next.nodes[0] ? new Set([next.nodes[0].id]) : new Set());
        setExecutionStates({});
        setExecutionOrder([]);
        setExecutionTotalMs(0);
        setActiveEdgeIds(new Set());
        setAudioUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return null;
        });
        setShowExecutionDrawer(false);
        setInputAudioBase64(null);
        setInputAudioName(null);
        setBackgroundAudioBase64(null);
        setBackgroundAudioName(null);
        setOpenTabs((tabs) => (tabs.includes(initialWorkflowId) ? tabs : [...tabs, initialWorkflowId]));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialWorkflowId]);

  // Undo / Redo History Stack
  const historyRef = useRef<StoredWorkflow[]>([]);
  const historyIndexRef = useRef<number>(-1);

  const resetHistory = useCallback((workflow: StoredWorkflow) => {
    if (noteHistoryTimerRef.current) {
      clearTimeout(noteHistoryTimerRef.current);
      noteHistoryTimerRef.current = null;
    }
    pendingNoteSnapshotRef.current = null;
    const snapshot = JSON.parse(JSON.stringify(workflow)) as StoredWorkflow;
    historyRef.current = [snapshot];
    historyIndexRef.current = 0;
  }, []);

  const pushHistory = useCallback((newWorkflow: StoredWorkflow) => {
    const history = historyRef.current.slice(0, historyIndexRef.current + 1);
    const snapshot = JSON.parse(JSON.stringify(newWorkflow));
    // Ignore a snapshot identical to the current top of the stack. Several edit
    // handlers call this from inside a `setPipeline` updater, and React StrictMode
    // invokes updaters twice in development — without this guard the undo stack
    // would record every edit twice.
    const top = history[history.length - 1];
    if (top && JSON.stringify(top) === JSON.stringify(snapshot)) {
      return;
    }
    history.push(snapshot);
    if (history.length > 30) history.shift();
    historyRef.current = history;
    historyIndexRef.current = history.length - 1;
  }, []);

  const handleUndo = useCallback(() => {
    if (historyIndexRef.current > 0) {
      historyIndexRef.current -= 1;
      const prev = historyRef.current[historyIndexRef.current];
      if (prev) {
        setPipeline(JSON.parse(JSON.stringify(prev)));
        setIsDirty(true);
      }
    }
  }, []);

  const handleRedo = useCallback(() => {
    if (historyIndexRef.current < historyRef.current.length - 1) {
      historyIndexRef.current += 1;
      const next = historyRef.current[historyIndexRef.current];
      if (next) {
        setPipeline(JSON.parse(JSON.stringify(next)));
        setIsDirty(true);
      }
    }
  }, []);

  // ── Selection State (Single & Multi-Node) ────────────────────────────────
  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
  const initialSelectedIdsRef = useRef<Set<string>>(new Set());

  // ── Marquee Box Selection State (n8n Style) ──────────────────────────────
  const [isMarqueeSelecting, setIsMarqueeSelecting] = useState<boolean>(false);
  const [marqueeBox, setMarqueeBox] = useState<{
    startClientX: number;
    startClientY: number;
    startCanvasX: number;
    startCanvasY: number;
    curCanvasX: number;
    curCanvasY: number;
  } | null>(null);

  // ── 2D Viewport State (Swipe Pan & Double-Click Zoom) ───────────────────
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 60, y: 120 });
  const [zoom, setZoom] = useState<number>(1.0);
  const [isMiddlePanning, setIsMiddlePanning] = useState<boolean>(false);
  const [isSpacePressed, setIsSpacePressed] = useState<boolean>(false);
  const [panStart, setPanStart] = useState<{ x: number; y: number }>({ x: 0, y: 0 });

  // ── Multi-Node Dragging State (Synchronized + 16px Grid Snap) ────────────
  const [dragNodeState, setDragNodeState] = useState<{
    startMouseX: number;
    startMouseY: number;
    nodeStarts: Record<string, { x: number; y: number }>;
  } | null>(null);

  // ── Sticky Note Dragging State ───────────────────────────────────────────
  const [dragNoteState, setDragNoteState] = useState<{
    noteId: string;
    startMouseX: number;
    startMouseY: number;
    startX: number;
    startY: number;
  } | null>(null);

  // ── Wire Connection & Release-Wire Quick-Add State ───────────────────────
  const [connectingFrom, setConnectingFrom] = useState<string | null>(null);
  const [pointerCanvasPos, setPointerCanvasPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [quickAddPos, setQuickAddPos] = useState<{
    x: number;
    y: number;
    clientX: number;
    clientY: number;
    connectFromId?: string;
  } | null>(null);
  const [quickAddQuery, setQuickAddQuery] = useState('');

  // ── Real-Time Execution & Flow Visualization (n8n Parity) ────────────────
  const [isRunning, setIsRunning] = useState(false);
  const [executionStates, setExecutionStates] = useState<Record<string, NodeExecutionState>>({});
  const [activeEdgeIds, setActiveEdgeIds] = useState<Set<string>>(new Set());
  const [executionTotalMs, setExecutionTotalMs] = useState<number>(0);
  const [executionOrder, setExecutionOrder] = useState<string[]>([]);
  const [showExecutionDrawer, setShowExecutionDrawer] = useState<boolean>(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [inputAudioBase64, setInputAudioBase64] = useState<string | null>(null);
  const [inputAudioName, setInputAudioName] = useState<string | null>(null);
  const [backgroundAudioBase64, setBackgroundAudioBase64] = useState<string | null>(null);
  const [backgroundAudioName, setBackgroundAudioName] = useState<string | null>(null);
  const inputAudioDigest = useAudioDigest(inputAudioBase64);
  const backgroundAudioDigest = useAudioDigest(backgroundAudioBase64);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const saveInFlightRef = useRef<boolean>(false);

  // ── UI Dropdowns & Modals ────────────────────────────────────────────────
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [nodeSearchQuery, setNodeSearchQuery] = useState('');
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [showMiniMap, setShowMiniMap] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<{ text: string; type?: 'info' | 'error' } | null>(null);
  const [isEditingName, setIsEditingName] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [showPasteModal, setShowPasteModal] = useState(false);
  const [pasteJsonInput, setPasteJsonInput] = useState('');
  const pasteDialogRef = useDialogFocus<HTMLDivElement>(showPasteModal);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const shortcutsDialogRef = useDialogFocus<HTMLDivElement>(showShortcutsModal);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const backgroundAudioInputRef = useRef<HTMLInputElement | null>(null);
  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const pipelineAbortRef = useRef<AbortController | null>(null);
  const backgroundAudioAssetRef = useRef<{
    digest: string;
    id: string;
    uploadedAt: number;
  } | null>(null);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  const addMenuPanelRef = useRef<HTMLDivElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreMenuPanelRef = useRef<HTMLDivElement | null>(null);
  const quickAddRef = useRef<HTMLDivElement | null>(null);
  const addMenuLayout = useAnchoredMenuLayout(showAddMenu, addMenuRef, 288, 448);
  const moreMenuLayout = useAnchoredMenuLayout(showMoreMenu, moreMenuRef, 208, 360);
  // Always-current pipeline, for deferred work (fit-to-view timeout, debounced
  // sticky-note history) that must not capture a stale render.
  const pipelineRef = useRef(pipeline);
  pipelineRef.current = pipeline;
  const fitToViewRef = useRef<() => void>(() => {});
  const fitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteHistoryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingNoteSnapshotRef = useRef<StoredWorkflow | null>(null);
  const initialFitDoneRef = useRef(false);
  const zoomRef = useRef(zoom);
  const panRef = useRef(pan);
  zoomRef.current = zoom;
  panRef.current = pan;

  const scheduleFitToView = useCallback((delay = 60) => {
    if (fitTimeoutRef.current) clearTimeout(fitTimeoutRef.current);
    fitTimeoutRef.current = setTimeout(() => fitToViewRef.current(), delay);
  }, []);

  useEffect(() => {
    return () => {
      if (fitTimeoutRef.current) clearTimeout(fitTimeoutRef.current);
      if (noteHistoryTimerRef.current) clearTimeout(noteHistoryTimerRef.current);
    };
  }, []);

  // Close toolbar menus / connect-next-step menu on outside click.
  useEffect(() => {
    if (!showAddMenu && !showMoreMenu && !quickAddPos) return;
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (showAddMenu && !addMenuRef.current?.contains(target) && !addMenuPanelRef.current?.contains(target)) {
        setShowAddMenu(false);
        setNodeSearchQuery('');
      }
      if (showMoreMenu && !moreMenuRef.current?.contains(target) && !moreMenuPanelRef.current?.contains(target)) {
        setShowMoreMenu(false);
      }
      if (quickAddPos && !quickAddRef.current?.contains(target)) {
        setQuickAddPos(null);
        setQuickAddQuery('');
      }
    };
    document.addEventListener('pointerdown', handleOutsidePointerDown, true);
    return () => document.removeEventListener('pointerdown', handleOutsidePointerDown, true);
  }, [showAddMenu, showMoreMenu, quickAddPos]);

  const showToast = useCallback((text: string, type: 'info' | 'error' = 'info') => {
    setToastMessage({ text, type });
    setTimeout(() => {
      setToastMessage((cur) => (cur?.text === text ? null : cur));
    }, 2800);
  }, []);

  // Sync initial history
  useEffect(() => {
    if (historyRef.current.length === 0) {
      pushHistory(pipeline);
    }
  }, [pipeline, pushHistory]);

  // Clean audio URL and abort pending execution on unmount
  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  // Execution-relevant cache key for restoring a previously rendered master.
  // Serializing this small payload (no base64 audio, no positions) yields a
  // primitive dependency so dragging nodes does not re-run the restore hash.
  const restoreGraph = buildExecutablePipeline(pipeline);
  const restoreWaitingForAudioDigest =
    (pipelineUsesAsrAudio(restoreGraph.activeNodes) &&
      Boolean(inputAudioBase64) &&
      !inputAudioDigest) ||
    (pipelineUsesBackgroundAudio(restoreGraph.activeNodes) &&
      Boolean(backgroundAudioBase64) &&
      !backgroundAudioDigest);
  const restoreCachePayload =
    restoreGraph.activeNodes.length > 0 && !restoreWaitingForAudioDigest
      ? serializePipelineCachePayload(
          {
            ...pipeline,
            nodes: restoreGraph.activeNodes,
            edges: restoreGraph.activeEdges,
          },
          inputAudioDigest,
          backgroundAudioDigest
        )
      : null;

  // Restore a previously rendered master when reopening an unchanged workflow.
  useEffect(() => {
    if (isRunning || audioUrl || !restoreCachePayload) return;
    const { activeNodes } = restoreGraph;
    if (activeNodes.length === 0) return;
    let cancelled = false;
    const restore = async () => {
      const key = `${PIPELINE_CACHE_PREFIX}${await renderedAudioTextFingerprint(
        restoreCachePayload
      )}`;
      const cached = await loadRenderedAudio(key);
      if (cancelled || !cached) return;
      const meta = cached.meta || {};
      const cachedStages = parseCachedStages(meta.stages);
      const cachedLatency = new Map<string, number>();
      const cachedOutputs = new Map<string, StageOutputSummary>();
      cachedStages.forEach((stage) => {
        cachedLatency.set(stage.node_id, stage.latency_ms);
        if (stage.output) cachedOutputs.set(stage.node_id, stage.output);
      });
      const states: Record<string, NodeExecutionState> = {};
      activeNodes.forEach((node) => {
        const latency = cachedLatency.get(node.id);
        const output = cachedOutputs.get(node.id);
        states[node.id] = {
          status: 'success',
          ...(typeof latency === 'number' ? { latencyMs: latency } : {}),
          ...(output ? { output } : {}),
          message: 'Loaded from saved render',
        };
      });
      const order = Array.isArray(meta.order)
        ? (meta.order as string[]).filter((id) => activeNodes.some((n) => n.id === id))
        : activeNodes.map((n) => n.id);
      setExecutionStates(states);
      setExecutionOrder(order);
      setExecutionTotalMs(typeof meta.totalMs === 'number' ? meta.totalMs : 0);
      setShowExecutionDrawer(true);
      setAudioUrl(URL.createObjectURL(cached.blob));
    };
    void restore();
    return () => {
      cancelled = true;
    };
    // restoreGraph changes only when restoreCachePayload changes (it ignores
    // positions and UI-only metadata), so it is intentionally not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restoreCachePayload, isRunning, audioUrl]);

  useEffect(() => {
    return () => {
      pipelineAbortRef.current?.abort();
    };
  }, []);

  // Warn before closing/reloading the tab with unsaved canvas edits.
  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  // Also guard in-app navigation (sidebar, command palette, browser history)
  // so leaving the canvas cannot silently discard unsaved workflow edits.
  useEffect(() => {
    if (!onLeaveGuardChange) return;
    onLeaveGuardChange(() => {
      if (!isDirty) return true;
      const shouldSave = window.confirm(
        `Save changes to "${pipeline.name}" before leaving the canvas?`
      );
      if (!shouldSave) return false;
      const saved = WorkflowStorage.saveWorkflow(pipeline);
      void WorkflowStorage.pushWorkflow(saved);
      setIsDirty(false);
      return true;
    });
    return () => onLeaveGuardChange(null);
  }, [isDirty, onLeaveGuardChange, pipeline]);

  // Update master audio source safely
  useEffect(() => {
    if (audioRef.current && audioUrl) {
      audioRef.current.load();
    }
  }, [audioUrl]);

  const primarySelectedId =
    selectedNodeIds.size === 1
      ? Array.from(selectedNodeIds)[0]
      : selectedNodeIds.size > 0
      ? Array.from(selectedNodeIds)[selectedNodeIds.size - 1]
      : null;
  const selectedNode = pipeline.nodes.find((n) => n.id === primarySelectedId) || null;
  // Imported (or otherwise unsaved) workflows get a fresh local id before
  // they exist in WorkflowStorage's open-tab list; keep that in-progress tab
  // visible and highlighted so imports don't look like a stray project.
  const displayedTabIds = openTabs.includes(pipeline.id)
    ? openTabs
    : [...openTabs, pipeline.id];

  // ── Workflow Storage Actions (Save, Switch, New) ─────────────────────────
  const handleSaveWorkflow = useCallback(async () => {
    if (saveInFlightRef.current) return;
    saveInFlightRef.current = true;
    setIsSaving(true);
    try {
      const saved = WorkflowStorage.saveWorkflow(pipeline);
      WorkflowStorage.setActiveWorkflowId(saved.id);
      setPipeline(saved);
      resetHistory(saved);
      setOpenTabs(WorkflowStorage.getOpenTabs());
      setIsDirty(false);
      const result = await WorkflowStorage.pushWorkflow(saved);
      if (result.synced) {
        setPipeline((prev) =>
          prev.id === result.workflow.id
            ? {
                ...prev,
                server_id: result.workflow.server_id,
                created_at: result.workflow.created_at,
                updated_at: result.workflow.updated_at,
              }
            : prev
        );
        showToast(`Workflow "${saved.name}" saved & synced to server!`, 'info');
      } else {
        showToast(
          `Saved locally; server sync failed: ${result.error || 'server unreachable'}`,
          'error'
        );
      }
    } finally {
      saveInFlightRef.current = false;
      setIsSaving(false);
    }
  }, [pipeline, resetHistory, showToast]);

  const handleSelectWorkflow = useCallback(
    (workflowId: string) => {
      if (workflowId === pipeline.id) return;
      const previousName = pipeline.name;
      const hadUnsaved = isDirty;
      if (hadUnsaved) {
        // Save explicitly and tell the user instead of silently discarding or
        // hiding the write.
        const saved = WorkflowStorage.saveWorkflow(pipeline);
        void WorkflowStorage.pushWorkflow(saved);
      }
      pipelineAbortRef.current?.abort();
      pipelineAbortRef.current = null;
      WorkflowStorage.setActiveWorkflowId(workflowId);
      const target = WorkflowStorage.getActiveWorkflow();
      setPipeline(target);
      resetHistory(target);
      setOpenTabs(WorkflowStorage.getOpenTabs());
      setSelectedNodeIds(target.nodes[0] ? new Set([target.nodes[0].id]) : new Set());
      setExecutionStates({});
      setExecutionOrder([]);
      setExecutionTotalMs(0);
      setIsRunning(false);
      setActiveEdgeIds(new Set());
      setAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setShowExecutionDrawer(false);
      setInputAudioBase64(null);
      setInputAudioName(null);
      setBackgroundAudioBase64(null);
      setBackgroundAudioName(null);
      setIsDirty(false);
      setQuickAddPos(null);
      setQuickAddQuery('');
      setShowAddMenu(false);
      setShowMoreMenu(false);
      // Fit after the switch has painted; the ref always calls the latest
      // handleFitToView (bound to the new pipeline), not this render's stale one.
      scheduleFitToView();
      showToast(
        hadUnsaved
          ? `Saved "${previousName}" and switched to "${target.name}"`
          : `Switched to "${target.name}"`
      );
    },
    [isDirty, pipeline, resetHistory, scheduleFitToView, showToast]
  );

  const handleCloseTab = (e: React.MouseEvent, tabId: string) => {
    e.stopPropagation();
    WorkflowStorage.removeOpenTab(tabId);
    const updatedTabs = WorkflowStorage.getOpenTabs();
    setOpenTabs(updatedTabs);
    if (tabId === pipeline.id) {
      handleSelectWorkflow(updatedTabs[0] || 'preset-narrative');
    }
  };

  const handleCreateNewWorkflow = () => {
    const hadUnsaved = isDirty;
    if (hadUnsaved) {
      // Mirror workflow switching: persist the active project before creating
      // the next tab so dirty canvas edits are never silently dropped.
      const saved = WorkflowStorage.saveWorkflow(pipeline);
      void WorkflowStorage.pushWorkflow(saved);
    }
    const created = WorkflowStorage.createWorkflow('Untitled Studio Workflow');
    pipelineAbortRef.current?.abort();
    pipelineAbortRef.current = null;
    setOpenTabs(WorkflowStorage.getOpenTabs());
    setPipeline(created);
    resetHistory(created);
    setSelectedNodeIds(new Set());
    setExecutionStates({});
    setExecutionOrder([]);
    setExecutionTotalMs(0);
    setIsRunning(false);
    setActiveEdgeIds(new Set());
    setAudioUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setShowExecutionDrawer(false);
    setInputAudioBase64(null);
    setInputAudioName(null);
    setBackgroundAudioBase64(null);
    setBackgroundAudioName(null);
    setIsDirty(false);
    scheduleFitToView();
    showToast(
      hadUnsaved
        ? `Saved "${pipeline.name}" and created new workflow project`
        : 'Created new workflow project'
    );
  };

  const handleRenameWorkflow = useCallback(
    (rawName: string) => {
      const name = rawName.trim();
      if (!name) return;
      setPipeline((prev) => {
        if (prev.name === name) return prev;
        const updated = { ...prev, name };
        setIsDirty(true);
        pushHistory(updated);
        return updated;
      });
    },
    [pushHistory]
  );

  const handleBackToWorkflows = useCallback(() => {
    if (!onBackToWorkflows) return;
    if (isDirty) {
      const shouldSave = window.confirm(
        `Save changes to "${pipeline.name}" before leaving the canvas?`
      );
      if (!shouldSave) return;
      const saved = WorkflowStorage.saveWorkflow(pipeline);
      void WorkflowStorage.pushWorkflow(saved);
      setIsDirty(false);
    }
    pipelineAbortRef.current?.abort();
    onBackToWorkflows();
  }, [isDirty, onBackToWorkflows, pipeline]);

  // ── Node & Edge Modifications ────────────────────────────────────────────
  const handleUpdateParams = (nodeId: string, params: Record<string, any>) => {
    setPipeline((prev) => {
      const updated = {
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, params } : n)),
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });
  };

  const handleUpdateNodeName = useCallback((nodeId: string, name: string) => {
    setPipeline((prev) => {
      const updated = {
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, name } : n)),
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });
  }, [pushHistory]);

  const handleToggleDisableNode = useCallback((nodeId: string) => {
    setPipeline((prev) => {
      const updated = {
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, disabled: !n.disabled } : n)),
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });
  }, [pushHistory]);

  const handleSelectNode = useCallback((nodeId: string, isMultiToggle = false) => {
    setSelectedNodeIds((prev) => {
      if (isMultiToggle) {
        const next = new Set(prev);
        if (next.has(nodeId)) {
          next.delete(nodeId);
        } else {
          next.add(nodeId);
        }
        return next;
      }
      return new Set([nodeId]);
    });
  }, []);

  const handleSelectAll = useCallback(() => {
    if (pipeline.nodes.length === 0) return;
    const allIds = new Set(pipeline.nodes.map((n) => n.id));
    setSelectedNodeIds(allIds);
    showToast(`Selected all ${pipeline.nodes.length} nodes (Del, Ctrl+C, Ctrl+D)`, 'info');
  }, [pipeline.nodes, showToast]);

  const handleDeleteNode = useCallback((nodeId: string) => {
    setPipeline((prev) => {
      const updated = {
        ...prev,
        nodes: prev.nodes.filter((n) => n.id !== nodeId),
        edges: prev.edges.filter((e) => e.from_node !== nodeId && e.to_node !== nodeId),
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });
    setSelectedNodeIds((prev) => {
      const next = new Set(prev);
      next.delete(nodeId);
      return next;
    });
  }, [pushHistory]);

  const handleDeleteSelected = useCallback(() => {
    if (selectedNodeIds.size === 0) return;
    const count = selectedNodeIds.size;
    setPipeline((prev) => {
      const updated = {
        ...prev,
        nodes: prev.nodes.filter((n) => !selectedNodeIds.has(n.id)),
        edges: prev.edges.filter(
          (e) => !selectedNodeIds.has(e.from_node) && !selectedNodeIds.has(e.to_node)
        ),
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });
    setSelectedNodeIds(new Set());
    showToast(`Deleted ${count} selected nodes`, 'info');
  }, [selectedNodeIds, pushHistory, showToast]);

  const handleDeleteEdge = (edgeId: string) => {
    setPipeline((prev) => {
      const updated = {
        ...prev,
        edges: prev.edges.filter((e) => e.id !== edgeId),
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });
  };

  const handleDuplicateNode = useCallback((nodeId: string) => {
    const targetNode = pipeline.nodes.find((n) => n.id === nodeId);
    if (!targetNode) return;

    const freshId = makeLocalId('node');
    const pos = targetNode.position || { x: 100, y: 100 };
    const duplicatedNode: PipelineNode = {
      ...targetNode,
      id: freshId,
      name: `${targetNode.name} (Copy)`,
      position: { x: pos.x + 32, y: pos.y + 32 },
    };

    setPipeline((prev) => {
      const updated = {
        ...prev,
        nodes: [...prev.nodes, duplicatedNode],
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });
    setSelectedNodeIds(new Set([freshId]));
    showToast(`Duplicated ${targetNode.name}`);
  }, [pipeline.nodes, pushHistory, showToast]);

  const handleDuplicateSelected = useCallback(() => {
    if (selectedNodeIds.size === 0) return;
    if (selectedNodeIds.size === 1) {
      handleDuplicateNode(Array.from(selectedNodeIds)[0]);
      return;
    }

    const targetNodes = pipeline.nodes.filter((n) => selectedNodeIds.has(n.id));
    const idMap = new Map<string, string>();
    const duplicatedNodes: PipelineNode[] = [];

    targetNodes.forEach((node) => {
      const freshId = makeLocalId('node');
      idMap.set(node.id, freshId);
      const pos = getNodePos(node);
      duplicatedNodes.push({
        ...node,
        id: freshId,
        name: `${node.name} (Copy)`,
        position: { x: pos.x + 32, y: pos.y + 32 },
      });
    });

    const internalEdges = pipeline.edges
      .filter((e) => selectedNodeIds.has(e.from_node) && selectedNodeIds.has(e.to_node))
      .map((e) => ({
        id: makeLocalId('edge'),
        from_node: idMap.get(e.from_node)!,
        to_node: idMap.get(e.to_node)!,
      }));

    setPipeline((prev) => {
      const updated = {
        ...prev,
        nodes: [...prev.nodes, ...duplicatedNodes],
        edges: [...prev.edges, ...internalEdges],
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });

    setSelectedNodeIds(new Set(duplicatedNodes.map((n) => n.id)));
    showToast(`Duplicated ${duplicatedNodes.length} nodes & connections`);
  }, [selectedNodeIds, pipeline.nodes, pipeline.edges, handleDuplicateNode, pushHistory, showToast]);

  const copyToClipboard = async (text: string): Promise<boolean> => {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (err) {
        console.warn('Clipboard API copy failed; trying legacy fallback', err);
      }
    }
    const el = document.createElement('textarea');
    el.value = text;
    el.style.position = 'fixed';
    el.style.left = '-9999px';
    document.body.appendChild(el);
    el.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
      if (!copied) {
        console.warn('Legacy clipboard copy returned false');
      }
    } catch (e) {
      console.warn('Clipboard fallback copy failed', e);
    } finally {
      document.body.removeChild(el);
    }
    return copied;
  };

  const handleCopyNodeJson = useCallback(async (node: PipelineNode) => {
    const copied = await copyToClipboard(JSON.stringify(node, null, 2));
    if (copied) {
      showToast(`Node "${node.name}" JSON copied to clipboard!`);
    } else {
      showToast('Clipboard unavailable — could not copy node JSON.', 'error');
    }
  }, [showToast]);

  const handleCopySelected = useCallback(async () => {
    if (selectedNodeIds.size === 0) return;
    const subNodes = pipeline.nodes.filter((n) => selectedNodeIds.has(n.id));
    const subEdges = pipeline.edges.filter(
      (e) => selectedNodeIds.has(e.from_node) && selectedNodeIds.has(e.to_node)
    );
    const payload = {
      name: `${pipeline.name} (Selection)`,
      description: `Workflow selection with ${subNodes.length} nodes from ${pipeline.name}`,
      nodes: subNodes,
      edges: subEdges,
      created_at: new Date().toISOString(),
    };
    const jsonStr = JSON.stringify(payload, null, 2);
    const copied = await copyToClipboard(jsonStr);
    if (copied) {
      showToast(`Copied ${subNodes.length} selected nodes as workflow JSON! (Ctrl+C)`, 'info');
    } else {
      showToast('Clipboard unavailable — could not copy selected nodes.', 'error');
    }
  }, [selectedNodeIds, pipeline, showToast]);

  const applyImportedWorkflow = useCallback(
    (parsed: Record<string, any>, fallbackName = 'Pasted') => {
      const imported = buildImportedWorkflow(parsed, fallbackName);
      pipelineAbortRef.current?.abort();
      pipelineAbortRef.current = null;
      setPipeline(imported);
      resetHistory(imported);
      setSelectedNodeIds(new Set());
      setExecutionStates({});
      setExecutionOrder([]);
      setExecutionTotalMs(0);
      setIsRunning(false);
      setActiveEdgeIds(new Set());
      setAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setShowExecutionDrawer(false);
      setInputAudioBase64(null);
      setInputAudioName(null);
      setBackgroundAudioBase64(null);
      setBackgroundAudioName(null);
      setIsDirty(true);
      scheduleFitToView(80);
      showToast(`Imported workflow "${imported.name}" (${imported.nodes.length} nodes)`);
    },
    [resetHistory, scheduleFitToView, showToast]
  );

  const applyPastedNodes = useCallback(
    (incomingNodes: PipelineNode[], incomingEdges: any[], label?: string) => {
      const idMap = new Map<string, string>();
      const pastedNodes: PipelineNode[] = incomingNodes.map((n) => {
        const freshId = makeLocalId('node');
        idMap.set(n.id, freshId);
        const pos = getNodePos(n);
        return {
          ...n,
          id: freshId,
          name: `${n.name || n.node_type} (Pasted)`,
          position: { x: pos.x + 36, y: pos.y + 36 },
        };
      });

      const pastedEdges = incomingEdges
        .filter((e) => idMap.has(e.from_node) && idMap.has(e.to_node))
        .map((e) => ({
          id: makeLocalId('edge'),
          from_node: idMap.get(e.from_node)!,
          to_node: idMap.get(e.to_node)!,
        }));

      setPipeline((prev) => {
        const updated = {
          ...prev,
          nodes: [...prev.nodes, ...pastedNodes],
          edges: [...prev.edges, ...pastedEdges],
        };
        setIsDirty(true);
        pushHistory(updated);
        return updated;
      });

      setSelectedNodeIds(new Set(pastedNodes.map((n) => n.id)));
      showToast(
        `${label || 'Pasted'} ${pastedNodes.length} node${pastedNodes.length === 1 ? '' : 's'} from clipboard`
      );
    },
    [pushHistory, showToast]
  );

  const importClipboardPayload = useCallback(
    (payload: ParsedPipelineClipboard) => {
      if (payload.kind === 'workflow' && payload.workflow) {
        applyImportedWorkflow(payload.workflow, 'Pasted');
      } else {
        assertSupportedNodeTypes(payload.nodes);
        applyPastedNodes(
          payload.nodes as unknown as PipelineNode[],
          payload.edges,
          payload.kind === 'node' ? 'Pasted' : undefined
        );
      }
    },
    [applyImportedWorkflow, applyPastedNodes]
  );

  const handlePaste = useCallback(async () => {
    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch (err) {
      console.warn('Clipboard read failed; opening manual paste dialog', err);
      setShowPasteModal(true);
      return;
    }
    if (!text) return;
    try {
      const payload = parsePipelineClipboardJson(text);
      importClipboardPayload(payload);
    } catch (err: any) {
      showToast(err?.message || 'Clipboard does not contain valid pipeline JSON', 'error');
      setPasteJsonInput(text);
      setShowPasteModal(true);
    }
  }, [importClipboardPayload, showToast]);

  const handleAutoLayout = useCallback(() => {
    if (pipeline.nodes.length === 0) return;

    const inDegree = new Map<string, number>();
    const outgoing = new Map<string, string[]>();

    pipeline.nodes.forEach((n) => {
      inDegree.set(n.id, 0);
      outgoing.set(n.id, []);
    });

    pipeline.edges.forEach((e) => {
      if (inDegree.has(e.to_node)) {
        inDegree.set(e.to_node, (inDegree.get(e.to_node) || 0) + 1);
      }
      if (outgoing.has(e.from_node)) {
        outgoing.get(e.from_node)!.push(e.to_node);
      }
    });

    const colRank = new Map<string, number>();
    const queue: string[] = [];

    pipeline.nodes.forEach((n) => {
      if ((inDegree.get(n.id) || 0) === 0 || n.node_type === 'text_input') {
        colRank.set(n.id, 0);
        queue.push(n.id);
      }
    });

    const maxIterations = Math.max(1, pipeline.nodes.length * pipeline.nodes.length);
    let iterations = 0;
    while (queue.length > 0 && iterations < maxIterations) {
      iterations += 1;
      const u = queue.shift()!;
      const r = colRank.get(u) || 0;
      const targets = outgoing.get(u) || [];
      targets.forEach((v) => {
        const currentRank = colRank.get(v) || 0;
        const nextRank = Math.min(r + 1, pipeline.nodes.length);
        if (nextRank > currentRank) {
          colRank.set(v, nextRank);
          queue.push(v);
        }
      });
    }

    const columns = new Map<number, PipelineNode[]>();
    pipeline.nodes.forEach((n) => {
      const col = colRank.get(n.id) ?? (n.node_type === 'output_sink' ? 4 : 1);
      if (!columns.has(col)) columns.set(col, []);
      columns.get(col)!.push(n);
    });

    const sortedCols = Array.from(columns.keys()).sort((a, b) => a - b);
    const colSpacing = 330;
    const rowSpacing = 220;
    const bandSpacing = 250;
    const maxColsPerRow = 3;
    const startX = 80;
    const startY = 80;

    const newPositions = new Map<string, { x: number; y: number }>();

    // Wrap wide linear pipelines into readable rows of 3 columns so cards
    // stay legible (~85-100% zoom) instead of shrinking into a tiny horizontal strip.
    let currentY = startY;
    for (let bandStart = 0; bandStart < sortedCols.length; bandStart += maxColsPerRow) {
      const bandCols = sortedCols.slice(bandStart, bandStart + maxColsPerRow);
      let maxNodesInBandCol = 1;
      bandCols.forEach((colIdx, colOrder) => {
        const colNodes = columns.get(colIdx)!;
        maxNodesInBandCol = Math.max(maxNodesInBandCol, colNodes.length);
        colNodes.forEach((node, rowIdx) => {
          newPositions.set(node.id, {
            x: startX + colOrder * colSpacing,
            y: currentY + rowIdx * rowSpacing,
          });
        });
      });
      currentY += (maxNodesInBandCol - 1) * rowSpacing + bandSpacing;
    }

    setPipeline((prev) => {
      const updatedNodes = prev.nodes.map((n) => ({
        ...n,
        position: newPositions.get(n.id) || n.position || { x: 100, y: 100 },
      }));
      const updatedNotes = (prev.sticky_notes || []).map((note, idx) => ({
        ...note,
        position: {
          x: startX + (idx % maxColsPerRow) * colSpacing,
          y: currentY + Math.floor(idx / maxColsPerRow) * 200,
        },
      }));
      const updated = {
        ...prev,
        nodes: updatedNodes,
        sticky_notes: updatedNotes,
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });

    showToast(`Auto-arranged ${pipeline.nodes.length} nodes into clean rows`);
    scheduleFitToView(80);
  }, [pipeline.nodes, pipeline.edges, pushHistory, scheduleFitToView, showToast]);

  // Latest shortcut callbacks, kept in a ref so the global listener binds once
  // instead of unsubscribing/re-subscribing whenever selection or history state
  // updates these `useCallback` identities.
  const shortcutActionsRef = useRef({
    handleSaveWorkflow,
    handleSelectAll,
    handleDeleteSelected,
    handleDuplicateSelected,
    handleCopySelected,
    handlePaste,
    handleUndo,
    handleRedo,
    handleAutoLayout,
  });
  const viewportActionsRef = useRef({
    zoomIn: () => {},
    zoomOut: () => {},
    resetZoom: () => {},
    fitToView: () => {},
  });
  useEffect(() => {
    shortcutActionsRef.current = {
      handleSaveWorkflow,
      handleSelectAll,
      handleDeleteSelected,
      handleDuplicateSelected,
      handleCopySelected,
      handlePaste,
      handleUndo,
      handleRedo,
      handleAutoLayout,
    };
  });

  // Global Keyboard Shortcuts (n8n Standard)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const actions = shortcutActionsRef.current;
      const activeTag = (document.activeElement as HTMLElement)?.tagName;
      if (
        activeTag === 'INPUT' ||
        activeTag === 'TEXTAREA' ||
        activeTag === 'SELECT' ||
        (document.activeElement as HTMLElement)?.isContentEditable
      ) {
        return;
      }

      // Escape: dismiss transient canvas menus / inline editing / selection
      if (e.key === 'Escape') {
        setShowAddMenu(false);
        setNodeSearchQuery('');
        setShowMoreMenu(false);
        setQuickAddPos(null);
        setQuickAddQuery('');
        setIsEditingName(false);
        setSelectedNodeIds(new Set());
        return;
      }

      // Spacebar hold for Canvas Pan
      if (e.code === 'Space' && !e.repeat) {
        setIsSpacePressed(true);
      }

      // Zoom / fit shortcuts (n8n-style): + / -, 0 to reset, 1 or F to fit
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === '+' || e.key === '=') {
          e.preventDefault();
          viewportActionsRef.current.zoomIn();
          return;
        }
        if (e.key === '-' || e.key === '_') {
          e.preventDefault();
          viewportActionsRef.current.zoomOut();
          return;
        }
        if (e.key === '0') {
          e.preventDefault();
          viewportActionsRef.current.resetZoom();
          return;
        }
        if (e.key === '1' || e.key === 'f' || e.key === 'F') {
          e.preventDefault();
          viewportActionsRef.current.fitToView();
          return;
        }
      }

      // Save (Ctrl+S / Cmd+S)
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        actions.handleSaveWorkflow();
        return;
      }

      // Ctrl+A / Cmd+A: Select all
      if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        actions.handleSelectAll();
        return;
      }

      // Delete / Backspace: Delete selected
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        actions.handleDeleteSelected();
        return;
      }

      // Ctrl+D / Cmd+D: Duplicate selected
      if ((e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        actions.handleDuplicateSelected();
        return;
      }

      // Ctrl+C / Cmd+C: Copy selected
      if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
        actions.handleCopySelected();
        return;
      }

      // Ctrl+V / Cmd+V: Paste
      if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) {
        e.preventDefault();
        actions.handlePaste();
        return;
      }

      // Ctrl+Z: Undo
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
        e.preventDefault();
        actions.handleUndo();
        return;
      }

      // Ctrl+Y or Ctrl+Shift+Z: Redo
      if (
        ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'z' || e.key === 'Z'))
      ) {
        e.preventDefault();
        actions.handleRedo();
        return;
      }

      // Shift+Alt+L: Auto Layout
      if (e.shiftKey && e.altKey && (e.key === 'l' || e.key === 'L')) {
        e.preventDefault();
        actions.handleAutoLayout();
        return;
      }

      // ?: Open keyboard shortcuts guide
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setShowShortcutsModal((prev) => !prev);
        return;
      }

      // /: Open Add Node command palette (never hijack standard Tab focus navigation)
      if (e.key === '/' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        setShowAddMenu((prev) => !prev);
        return;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setIsSpacePressed(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, []);

  // Sticky Notes Handling
  const handleAddStickyNote = () => {
    const rect = canvasContainerRef.current?.getBoundingClientRect();
    const centerX = rect ? (rect.width / 2 - pan.x) / zoom - 140 : 200;
    const centerY = rect ? (rect.height / 2 - pan.y) / zoom - 60 : 150;

    const newNote: StickyNoteData = {
      id: makeLocalId('note'),
      title: 'Workflow Note',
      content: 'Add implementation notes, documentation, or stage instructions here.',
      color: 'amber',
      position: { x: Math.round(centerX), y: Math.round(centerY) },
      width: 280,
    };

    setPipeline((prev) => {
      const updated = {
        ...prev,
        sticky_notes: [...(prev.sticky_notes || []), newNote],
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });
    showToast('Added Sticky Note to canvas');
  };

  const handleStickyNotePointerDown = useCallback((e: React.PointerEvent, noteId: string) => {
    const target = e.target as HTMLElement;
    // Let the note's own editor and buttons work; only bare card surface drags.
    if (e.button !== 0 || target.closest('input, textarea, button, a, [contenteditable="true"]')) {
      return;
    }
    const note = pipeline.sticky_notes?.find((n) => n.id === noteId);
    if (!note) return;
    e.stopPropagation();
    setShowAddMenu(false);
    setShowMoreMenu(false);
    setQuickAddPos(null);
    setDragNoteState({
      noteId,
      startMouseX: e.clientX,
      startMouseY: e.clientY,
      startX: note.position.x,
      startY: note.position.y,
    });
  }, [pipeline.sticky_notes]);

  const handleUpdateStickyNote = (updatedNote: StickyNoteData) => {
    setPipeline((prev) => {
      const updated = {
        ...prev,
        sticky_notes: (prev.sticky_notes || []).map((n) => (n.id === updatedNote.id ? updatedNote : n)),
      };
      // Capture the produced workflow itself; reading pipelineRef.current when
      // the debounce fires could snapshot a render that predates this update.
      pendingNoteSnapshotRef.current = updated;
      setIsDirty(true);
      return updated;
    });
    // Coalesce rapid edits (typing) into a single undo step instead of one per key.
    if (noteHistoryTimerRef.current) clearTimeout(noteHistoryTimerRef.current);
    noteHistoryTimerRef.current = setTimeout(() => {
      const snapshot = pendingNoteSnapshotRef.current;
      pendingNoteSnapshotRef.current = null;
      noteHistoryTimerRef.current = null;
      if (snapshot) pushHistory(snapshot);
    }, 600);
  };

  const handleDeleteStickyNote = (noteId: string) => {
    setPipeline((prev) => {
      const updated = {
        ...prev,
        sticky_notes: (prev.sticky_notes || []).filter((n) => n.id !== noteId),
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });
  };

  // ── Wire Connections ─────────────────────────────────────────────────────
  const handleConnectStart = (nodeId: string, e: React.PointerEvent) => {
    setConnectingFrom(nodeId);
    setQuickAddPos(null);
    setQuickAddQuery('');
    setShowAddMenu(false);
    setShowMoreMenu(false);
    if (canvasContainerRef.current) {
      const rect = canvasContainerRef.current.getBoundingClientRect();
      setPointerCanvasPos({
        x: Math.round((e.clientX - rect.left - pan.x) / zoom),
        y: Math.round((e.clientY - rect.top - pan.y) / zoom),
      });
    }
  };

  const handleConnectEnd = (targetNodeId: string) => {
    if (connectingFrom && connectingFrom !== targetNodeId) {
      const exists = pipeline.edges.some(
        (e) => e.from_node === connectingFrom && e.to_node === targetNodeId
      );
      if (!exists) {
        setPipeline((prev) => {
          const updated = {
            ...prev,
            edges: [
              ...prev.edges,
              {
                id: makeLocalId('edge'),
                from_node: connectingFrom,
                to_node: targetNodeId,
              },
            ],
          };
          setIsDirty(true);
          pushHistory(updated);
          return updated;
        });
      }
    }
    setConnectingFrom(null);
  };

  // ── Marquee Box Drag Selection & Pan Handlers ────────────────────────────
  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (
      target.closest(
        '.node-card-interactive, button, input, textarea, select, a, [contenteditable="true"]'
      )
    ) {
      return;
    }

    // Middle click or Space+Click or Alt+Click: Canvas panning
    if (e.button === 1 || (e.button === 0 && (e.altKey || isSpacePressed))) {
      setIsMiddlePanning(true);
      setPanStart({ x: e.clientX - pan.x, y: e.clientY - pan.y });
      try {
        (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
      } catch (err) {
        console.warn('Pointer capture unavailable for canvas pan', err);
      }
      return;
    }

    // Left click on background: Start Marquee Selection
    if (e.button === 0) {
      try {
        (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
      } catch (err) {
        console.warn('Pointer capture unavailable for marquee select', err);
      }

      const rect = canvasContainerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const canvasX = (e.clientX - rect.left - pan.x) / zoom;
      const canvasY = (e.clientY - rect.top - pan.y) / zoom;

      setMarqueeBox({
        startClientX: e.clientX,
        startClientY: e.clientY,
        startCanvasX: canvasX,
        startCanvasY: canvasY,
        curCanvasX: canvasX,
        curCanvasY: canvasY,
      });

      initialSelectedIdsRef.current = new Set(selectedNodeIds);
      if (!e.shiftKey && !e.ctrlKey && !e.metaKey) {
        setSelectedNodeIds(new Set());
      }
      setShowAddMenu(false);
      setNodeSearchQuery('');
      setShowMoreMenu(false);
      setQuickAddPos(null);
      setQuickAddQuery('');
    }
  };

  // Node Drag Start Handler (Multi-Node Synchronized + 16px Grid Snap)
  const handleNodePointerDown = useCallback((e: React.PointerEvent, nodeId: string) => {
    e.stopPropagation();
    setShowAddMenu(false);
    setShowMoreMenu(false);

    const isModifier = e.shiftKey || e.ctrlKey || e.metaKey;
    let currentSelected = selectedNodeIds;
    if (!selectedNodeIds.has(nodeId)) {
      if (isModifier) {
        currentSelected = new Set(selectedNodeIds);
        currentSelected.add(nodeId);
      } else {
        currentSelected = new Set([nodeId]);
      }
      setSelectedNodeIds(currentSelected);
    }

    const nodeStarts: Record<string, { x: number; y: number }> = {};
    pipeline.nodes.forEach((n) => {
      if (currentSelected.has(n.id) || n.id === nodeId) {
        nodeStarts[n.id] = getNodePos(n);
      }
    });

    setDragNodeState({
      startMouseX: e.clientX,
      startMouseY: e.clientY,
      nodeStarts,
    });
  }, [pipeline.nodes, selectedNodeIds]);

  // Pointer Move (Handles Dragging, Wire Tracking, Marquee Box, or Panning)
  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (connectingFrom) {
      if (canvasContainerRef.current) {
        const rect = canvasContainerRef.current.getBoundingClientRect();
        setPointerCanvasPos({
          x: Math.round((e.clientX - rect.left - pan.x) / zoom),
          y: Math.round((e.clientY - rect.top - pan.y) / zoom),
        });
      }
    } else if (dragNodeState) {
      const dx = (e.clientX - dragNodeState.startMouseX) / zoom;
      const dy = (e.clientY - dragNodeState.startMouseY) / zoom;
      // 16px Grid Snapping
      const snapDx = Math.round(dx / 16) * 16;
      const snapDy = Math.round(dy / 16) * 16;

      setPipeline((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => {
          const startPos = dragNodeState.nodeStarts[n.id];
          if (startPos) {
            return {
              ...n,
              position: {
                x: Math.round(startPos.x + snapDx),
                y: Math.round(startPos.y + snapDy),
              },
            };
          }
          return n;
        }),
      }));
      setIsDirty(true);
    } else if (dragNoteState) {
      const dx = (e.clientX - dragNoteState.startMouseX) / zoom;
      const dy = (e.clientY - dragNoteState.startMouseY) / zoom;
      setPipeline((prev) => ({
        ...prev,
        sticky_notes: (prev.sticky_notes || []).map((n) =>
          n.id === dragNoteState.noteId
            ? {
                ...n,
                position: {
                  x: Math.round(dragNoteState.startX + dx),
                  y: Math.round(dragNoteState.startY + dy),
                },
              }
            : n
        ),
      }));
      setIsDirty(true);
    } else if (marqueeBox) {
      const rect = canvasContainerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const curX = (e.clientX - rect.left - pan.x) / zoom;
      const curY = (e.clientY - rect.top - pan.y) / zoom;

      const dist = Math.hypot(e.clientX - marqueeBox.startClientX, e.clientY - marqueeBox.startClientY);
      if (dist > 4) {
        setIsMarqueeSelecting(true);
        setMarqueeBox((prev) => (prev ? { ...prev, curCanvasX: curX, curCanvasY: curY } : null));

        // Compute AABB intersection with all nodes
        const minX = Math.min(marqueeBox.startCanvasX, curX);
        const maxX = Math.max(marqueeBox.startCanvasX, curX);
        const minY = Math.min(marqueeBox.startCanvasY, curY);
        const maxY = Math.max(marqueeBox.startCanvasY, curY);

        const intersectedIds = new Set<string>();
        pipeline.nodes.forEach((n) => {
          const pos = getNodePos(n);
          const nodeRight = pos.x + 256;
          const nodeBottom = pos.y + 135;
          if (pos.x < maxX && nodeRight > minX && pos.y < maxY && nodeBottom > minY) {
            intersectedIds.add(n.id);
          }
        });

        if (e.shiftKey || e.ctrlKey || e.metaKey) {
          setSelectedNodeIds(new Set([...Array.from(initialSelectedIdsRef.current), ...Array.from(intersectedIds)]));
        } else {
          setSelectedNodeIds(intersectedIds);
        }
      }
    } else if (isMiddlePanning) {
      setPan({
        x: e.clientX - panStart.x,
        y: e.clientY - panStart.y,
      });
    }
  };

  // Zoom around a point in canvas-container coordinates (keeps that point fixed).
  const applyZoomAt = useCallback((nextZoom: number, pivotX: number, pivotY: number) => {
    const prevZoom = zoomRef.current;
    const prevPan = panRef.current;
    const clamped = clampZoom(nextZoom);
    if (clamped === prevZoom) return;
    const ratio = clamped / prevZoom;
    const nextPan = {
      x: Math.round(pivotX - (pivotX - prevPan.x) * ratio),
      y: Math.round(pivotY - (pivotY - prevPan.y) * ratio),
    };
    zoomRef.current = clamped;
    panRef.current = nextPan;
    setZoom(clamped);
    setPan(nextPan);
  }, []);

  const zoomByStep = useCallback(
    (delta: number) => {
      const rect = canvasContainerRef.current?.getBoundingClientRect();
      const pivotX = rect ? rect.width / 2 : 0;
      const pivotY = rect ? rect.height / 2 : 0;
      applyZoomAt(zoomRef.current + delta, pivotX, pivotY);
    },
    [applyZoomAt]
  );

  // Pointer Up
  const handlePointerUp = (e: React.PointerEvent, allowQuickAdd = true) => {
    const targetEl = e.currentTarget as HTMLElement;
    if (targetEl.hasPointerCapture?.(e.pointerId)) {
      try {
        targetEl.releasePointerCapture(e.pointerId);
      } catch (err) {
        console.warn('Pointer capture release failed', err);
      }
    }

    if (connectingFrom && canvasContainerRef.current) {
      const rect = canvasContainerRef.current.getBoundingClientRect();
      const target = e.target as HTMLElement;
      const insideCanvas =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      const onControl = Boolean(target.closest('button, input, textarea, select'));
      if (allowQuickAdd && insideCanvas && !onControl) {
        const dropCanvasX = (e.clientX - rect.left - pan.x) / zoom;
        const dropCanvasY = (e.clientY - rect.top - pan.y) / zoom;
        // Keep the new node inside the visible canvas area.
        const visibleLeft = (0 - pan.x) / zoom + 16;
        const visibleRight = (rect.width - pan.x) / zoom - NODE_WIDTH - 16;
        const visibleTop = (0 - pan.y) / zoom + 16;
        const visibleBottom = (rect.height - pan.y) / zoom - NODE_HEIGHT - 16;
        const clampedX =
          visibleRight >= visibleLeft
            ? Math.min(Math.max(dropCanvasX, visibleLeft), visibleRight)
            : dropCanvasX;
        const clampedY =
          visibleBottom >= visibleTop
            ? Math.min(Math.max(dropCanvasY, visibleTop), visibleBottom)
            : dropCanvasY;
        setQuickAddPos({
          x: Math.round(clampedX),
          y: Math.round(clampedY),
          clientX: e.clientX,
          clientY: e.clientY,
          connectFromId: connectingFrom,
        });
        setQuickAddQuery('');
      }
    }

    if (dragNodeState) {
      pushHistory(pipelineRef.current);
    }

    if (dragNoteState) {
      pushHistory(pipelineRef.current);
      setDragNoteState(null);
    }

    setIsMiddlePanning(false);
    setDragNodeState(null);
    setConnectingFrom(null);
    setIsMarqueeSelecting(false);
    setMarqueeBox(null);
  };

  // ── 2D Swipe Panning (User Request: swipe up/down and side moves screen like in n8n) ─────
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    setShowAddMenu(false);
    setShowMoreMenu(false);
    setQuickAddPos(null);
    setQuickAddQuery('');

    // If Ctrl key or Meta key is pressed: fine pinch zoom
    if (e.ctrlKey || e.metaKey) {
      const rect = canvasContainerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;

      const zoomDelta = e.deltaY < 0 ? 1.08 : 0.92;
      applyZoomAt(zoomRef.current * zoomDelta, mouseX, mouseY);
      return;
    }

    // Default: 2D Swipe Navigation (trackpad two-finger swipe or mouse wheel pan)
    let dx = e.deltaX;
    let dy = e.deltaY;

    // Normalize Windows wheel lines mode (DOM_DELTA_LINE === 1)
    if (e.deltaMode === 1) {
      dx *= 28;
      dy *= 28;
    } else if (e.deltaMode === 2) {
      dx *= 400;
      dy *= 400;
    }

    // Shift + vertical wheel translates to horizontal pan
    if (e.shiftKey && Math.abs(dy) > 0 && Math.abs(dx) === 0) {
      dx = dy;
      dy = 0;
    }

    setPan((prev) => {
      const next = {
        x: Math.round(prev.x - dx),
        y: Math.round(prev.y - dy),
      };
      panRef.current = next;
      return next;
    });
  };

  // ── Double-Click Zoom In (User Request: zoom in on double tap / click) ───
  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('.node-card-interactive') || target.tagName === 'BUTTON' || target.tagName === 'INPUT') {
      return;
    }

    const rect = canvasContainerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    applyZoomAt(zoomRef.current * 1.35, mouseX, mouseY);
  };

  // ── Button Zoom & HUD Navigation Controls ───────────────────────────────
  const handleZoomOut = useCallback(() => zoomByStep(-0.15), [zoomByStep]);
  const handleZoomIn = useCallback(() => zoomByStep(0.15), [zoomByStep]);

  const handleResetZoom = useCallback(() => {
    const rect = canvasContainerRef.current?.getBoundingClientRect();
    const bounds = getCanvasContentBounds(pipeline.nodes, pipeline.sticky_notes || []);
    let nextPan = { x: 60, y: 120 };
    if (rect && bounds) {
      nextPan = {
        x: Math.round(rect.width / 2 - ((bounds.minX + bounds.maxX) / 2) * 1),
        y: Math.round(rect.height / 2 - ((bounds.minY + bounds.maxY) / 2) * 1),
      };
    }
    zoomRef.current = 1.0;
    panRef.current = nextPan;
    setZoom(1.0);
    setPan(nextPan);
  }, [pipeline.nodes, pipeline.sticky_notes]);

  const handleFitToView = useCallback((minAutoZoom = 0) => {
    const bounds = getCanvasContentBounds(pipeline.nodes, pipeline.sticky_notes || []);
    if (!bounds) return;
    const rect = canvasContainerRef.current?.getBoundingClientRect();
    if (!rect || rect.width < 40 || rect.height < 40) return;

    const padding = 56;
    const availableWidth = Math.max(120, rect.width - padding * 2);
    const availableHeight = Math.max(120, rect.height - padding * 2);
    const scaleX = availableWidth / bounds.width;
    const scaleY = availableHeight / bounds.height;
    const fitZoom = Math.min(Math.min(scaleX, scaleY), 1.0);
    const newZoom = clampZoom(minAutoZoom > 0 ? Math.max(fitZoom, minAutoZoom) : fitZoom);

    const newPanX = (rect.width - bounds.width * newZoom) / 2 - bounds.minX * newZoom;
    const newPanY = (rect.height - bounds.height * newZoom) / 2 - bounds.minY * newZoom;

    zoomRef.current = newZoom;
    panRef.current = { x: Math.round(newPanX), y: Math.round(newPanY) };
    setZoom(newZoom);
    setPan(panRef.current);
  }, [pipeline.nodes, pipeline.sticky_notes]);

  // Keep the deferred fit-to-view call pointing at the current handler.
  fitToViewRef.current = () => handleFitToView(0);
  viewportActionsRef.current = {
    zoomIn: handleZoomIn,
    zoomOut: handleZoomOut,
    resetZoom: handleResetZoom,
    fitToView: () => handleFitToView(0),
  };

  // Fit the initial workflow once the canvas has a real size (first paint).
  useEffect(() => {
    if (initialFitDoneRef.current) return;
    const container = canvasContainerRef.current;
    if (!container) return;
    let frame = 0;
    let attempts = 0;
    const attemptFit = () => {
      if (initialFitDoneRef.current) return;
      const rect = container.getBoundingClientRect();
      if ((rect.width < 40 || rect.height < 40) && attempts < 30) {
        attempts += 1;
        frame = window.requestAnimationFrame(attemptFit);
        return;
      }
      if (rect.width < 40 || rect.height < 40) return;
      initialFitDoneRef.current = true;
      handleFitToView(0);
    };
    frame = window.requestAnimationFrame(attemptFit);
    return () => window.cancelAnimationFrame(frame);
  }, [handleFitToView]);

  // Re-fit when the desktop inspector opens/closes so nodes never sit under it.
  const isInspectorOpen = selectedNodeIds.size === 1;
  const prevInspectorOpenRef = useRef(isInspectorOpen);
  useEffect(() => {
    if (prevInspectorOpenRef.current === isInspectorOpen) return;
    prevInspectorOpenRef.current = isInspectorOpen;
    if (typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches) {
      scheduleFitToView(90);
    }
  }, [isInspectorOpen, scheduleFitToView]);

  // ── Template Insertion ──────────────────────────────────────────────────
  const handleAddNode = (template: typeof NODE_TEMPLATES[0], customPos?: { x: number; y: number }, connectFrom?: string) => {
    let posX = customPos?.x;
    let posY = customPos?.y;

    if (posX === undefined || posY === undefined) {
      const rect = canvasContainerRef.current?.getBoundingClientRect();
      posX = rect ? Math.round((rect.width / 2 - pan.x) / zoom - 128) : 200;
      posY = rect ? Math.round((rect.height / 2 - pan.y) / zoom - 60) : 150;
    }

    const newNodeId = makeLocalId('node');
    const newNode: PipelineNode = {
      id: newNodeId,
      name: template.name,
      node_type: template.type,
      params: { ...template.defaultParams },
      position: { x: posX, y: posY },
    };

    let newEdges = [...pipeline.edges];
    const sourceId = connectFrom || (selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null);
    if (sourceId && pipeline.nodes.some((n) => n.id === sourceId)) {
      newEdges.push({
        id: makeLocalId('edge'),
        from_node: sourceId,
        to_node: newNodeId,
      });
    }

    setPipeline((prev) => {
      const updated = {
        ...prev,
        nodes: [...prev.nodes, newNode],
        edges: newEdges,
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });

    setSelectedNodeIds(new Set([newNodeId]));
    setShowAddMenu(false);
    setQuickAddPos(null);
  };

  const handleCancelPipeline = () => {
    if (pipelineAbortRef.current) {
      pipelineAbortRef.current.abort();
      pipelineAbortRef.current = null;
    }
  };

  // ── Real-Time Execution & Flow Visualization (Topological DAG Flow) ──────
  const handleRunPipeline = async () => {
    pipelineAbortRef.current?.abort();
    const controller = new AbortController();
    pipelineAbortRef.current = controller;
    try {
      setIsRunning(true);
      setShowExecutionDrawer(true);
      setActiveEdgeIds(new Set());
      setExecutionOrder([]);
      setExecutionTotalMs(0);
      setAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });

      const { activeNodes, activeEdges, disabledNodes } = buildExecutablePipeline(pipeline);
      const activeIds = new Set(activeNodes.map((n) => n.id));

      if (activeNodes.length === 0) {
        throw new Error('Enable at least one node before running this pipeline.');
      }

      const initStates: Record<string, NodeExecutionState> = {};

      activeNodes.forEach((n) => {
        initStates[n.id] = { status: 'waiting' };
      });
      disabledNodes.forEach((n) => {
        initStates[n.id] = { status: 'bypassed', message: 'Node bypassed' };
      });
      setExecutionStates(initStates);

      // Compute topological ordering for active nodes so animation follows true DAG flow
      const inDegree = new Map<string, number>();
      const adj = new Map<string, string[]>();
      activeNodes.forEach((n) => {
        inDegree.set(n.id, 0);
        adj.set(n.id, []);
      });
      activeEdges.forEach((e) => {
        inDegree.set(e.to_node, (inDegree.get(e.to_node) || 0) + 1);
        adj.get(e.from_node)!.push(e.to_node);
      });

      const queue: string[] = [];
      inDegree.forEach((deg, id) => {
        if (deg === 0) queue.push(id);
      });
      const topoOrder: string[] = [];
      while (queue.length > 0) {
        const u = queue.shift()!;
        topoOrder.push(u);
        adj.get(u)?.forEach((v) => {
          const newDeg = (inDegree.get(v) || 1) - 1;
          inDegree.set(v, newDeg);
          if (newDeg === 0) queue.push(v);
        });
      }
      if (topoOrder.length !== activeNodes.length) {
        throw new Error('Cycle detected in pipeline wires. Remove circular connections before running.');
      }

      const sortedActiveNodes = topoOrder
        .map((id) => activeNodes.find((n) => n.id === id))
        .filter((n): n is PipelineNode => Boolean(n));

      const startTime = performance.now();

      // The backend executes the whole graph in one request and only returns
      // measured stage timings at the end, so mark stages as queued while it runs.
      sortedActiveNodes.forEach((node) => {
        setExecutionStates((prev) => ({
          ...prev,
          [node.id]: { status: 'waiting' },
        }));
      });
      setActiveEdgeIds(new Set(activeEdges.map((e) => e.id)));

      const executablePipeline: StoredWorkflow = {
        ...pipeline,
        nodes: activeNodes,
        edges: activeEdges,
      };
      const usesInputAudio = pipelineUsesAsrAudio(activeNodes);
      const usesBackgroundAudio = pipelineUsesBackgroundAudio(activeNodes);
      let runInputDigest = usesInputAudio ? inputAudioDigest : null;
      if (usesInputAudio && inputAudioBase64 && !runInputDigest) {
        runInputDigest = await renderedAudioDataFingerprint(inputAudioBase64);
      }
      let runBackgroundDigest = usesBackgroundAudio ? backgroundAudioDigest : null;
      if (usesBackgroundAudio && backgroundAudioBase64 && !runBackgroundDigest) {
        runBackgroundDigest = await renderedAudioDataFingerprint(backgroundAudioBase64);
      }
      if (controller.signal.aborted) return;
      const cacheKey = `${PIPELINE_CACHE_PREFIX}${await renderedAudioTextFingerprint(
        serializePipelineCachePayload(executablePipeline, runInputDigest, runBackgroundDigest)
      )}`;

      // Reuse the stored master render when the executable graph and input audio
      // are unchanged; editing the graph produces a new key so old renders stay
      // available when the user undoes back.
      const cachedRender = await loadRenderedAudio(cacheKey);
      if (controller.signal.aborted) return;
      if (cachedRender) {
        const cachedMeta = cachedRender.meta || {};
        const cachedTotalMs =
          typeof cachedMeta.totalMs === 'number' ? cachedMeta.totalMs : 0;
        const cachedOrder = Array.isArray(cachedMeta.order)
          ? (cachedMeta.order as string[]).filter((id) => activeIds.has(id))
          : sortedActiveNodes.map((n) => n.id);
        const cachedStages = parseCachedStages(cachedMeta.stages);
        const cachedLatency = new Map<string, number>();
        const cachedOutputs = new Map<string, StageOutputSummary>();
        cachedStages.forEach((stage) => {
          cachedLatency.set(stage.node_id, stage.latency_ms);
          if (stage.output) cachedOutputs.set(stage.node_id, stage.output);
        });
        setExecutionOrder([
          ...cachedOrder,
          ...sortedActiveNodes.map((n) => n.id).filter((id) => !cachedOrder.includes(id)),
        ]);
        setExecutionTotalMs(cachedTotalMs);
        const cachedStates: Record<string, NodeExecutionState> = { ...initStates };
        sortedActiveNodes.forEach((node) => {
          const latency = cachedLatency.get(node.id);
          const output = cachedOutputs.get(node.id);
          cachedStates[node.id] = {
            status: 'success',
            ...(typeof latency === 'number' ? { latencyMs: latency } : {}),
            ...(output ? { output } : {}),
            message: 'Loaded from saved render',
          };
        });
        setExecutionStates(cachedStates);
        const url = URL.createObjectURL(cachedRender.blob);
        setAudioUrl(url);
        showToast('Loaded saved pipeline render — no nodes were re-executed.', 'info');
        return;
      }

      // Link brand-new local workflows to a server UUID before executing so
      // the backend's side-effect persistence records the full definition and
      // later runs update the same library entry instead of creating copies.
      let linkedPipeline = executablePipeline;
      if (!linkedPipeline.server_id) {
        const pushed = await WorkflowStorage.pushWorkflow(pipeline);
        const serverId = pushed.workflow.server_id;
        if (!pushed.synced || !serverId) {
          throw new Error(
            `Could not save workflow to the server before running: ${pushed.error || 'server unreachable'}`
          );
        }
        linkedPipeline = {
          ...executablePipeline,
          server_id: serverId,
          created_at: pushed.workflow.created_at,
          updated_at: pushed.workflow.updated_at,
        };
        const linkedId = linkedPipeline.id;
        const linkedCreatedAt = pushed.workflow.created_at;
        const linkedUpdatedAt = pushed.workflow.updated_at;
        setPipeline((prev) =>
          prev.id === linkedId
            ? {
                ...prev,
                server_id: serverId,
                created_at: linkedCreatedAt,
                updated_at: linkedUpdatedAt,
              }
            : prev
        );
      }

      let backgroundAudioAssetId: string | undefined;
      let backgroundAudioPayload: string | undefined;
      if (usesBackgroundAudio && backgroundAudioBase64) {
        const backgroundDigest =
          runBackgroundDigest || (await renderedAudioDataFingerprint(backgroundAudioBase64));
        const cached = backgroundAudioAssetRef.current;
        // Server assets live for one hour; refresh the cached ID well before
        // the TTL so repeated runs upload the selected file only once.
        const assetReusable =
          cached &&
          cached.digest === backgroundDigest &&
          Date.now() - cached.uploadedAt < 50 * 60 * 1000;
        if (assetReusable) {
          backgroundAudioAssetId = cached.id;
        } else {
          try {
            const asset = await api.uploadPipelineAsset(
              backgroundAudioBase64,
              controller.signal
            );
            backgroundAudioAssetId = asset.id;
            backgroundAudioAssetRef.current = {
              digest: backgroundDigest,
              id: asset.id,
              uploadedAt: Date.now(),
            };
          } catch (uploadErr) {
            if (isAbortError(uploadErr)) throw uploadErr;
            if (backgroundAudioAssetRef.current?.digest === backgroundDigest) {
              backgroundAudioAssetRef.current = null;
            }
            console.warn(
              'Background audio asset upload unavailable; falling back to inline base64:',
              uploadErr
            );
            backgroundAudioPayload = backgroundAudioBase64;
          }
        }
      }
      if (controller.signal.aborted) return;

      const executeOptions = {
        inputAudioBase64: usesInputAudio ? inputAudioBase64 || undefined : undefined,
        signal: controller.signal,
      };
      let execution: Awaited<ReturnType<typeof api.executePipeline>>;
      try {
        execution = await api.executePipeline(linkedPipeline, {
          ...executeOptions,
          backgroundAudioBase64: backgroundAudioPayload,
          backgroundAudioAssetId,
        });
      } catch (execErr) {
        const status =
          typeof execErr === 'object' && execErr !== null
            ? (execErr as { status?: number }).status
            : undefined;
        if (!backgroundAudioAssetId || !backgroundAudioBase64 || status !== 404) {
          throw execErr;
        }
        // The cached asset may have expired or the server data directory was
        // reset; retry once with the original base64 payload.
        if (backgroundAudioAssetRef.current?.id === backgroundAudioAssetId) {
          backgroundAudioAssetRef.current = null;
        }
        console.warn(
          'Background audio asset missing on server; retrying with inline base64:',
          execErr
        );
        execution = await api.executePipeline(linkedPipeline, {
          ...executeOptions,
          backgroundAudioBase64: backgroundAudioBase64,
        });
      }
      const { blob, telemetry } = execution;

      const totalElapsed = Math.round(performance.now() - startTime);
      const measuredLatency = new Map<string, number>();
      const measuredOutputs = new Map<string, StageOutputSummary>();
      telemetry?.stages.forEach((stage) => {
        if (activeIds.has(stage.node_id) && Number.isFinite(stage.latency_ms)) {
          measuredLatency.set(stage.node_id, stage.latency_ms);
        }
        if (activeIds.has(stage.node_id) && stage.output) {
          measuredOutputs.set(stage.node_id, stage.output);
        }
      });
      const measuredOrder = telemetry
        ? telemetry.stages
            .map((stage) => stage.node_id)
            .filter((id) => activeIds.has(id))
        : [];
      const orderedIds = [
        ...measuredOrder,
        ...sortedActiveNodes.map((n) => n.id).filter((id) => !measuredOrder.includes(id)),
      ];
      setExecutionOrder(orderedIds);
      const totalMs = telemetry ? telemetry.total_ms : totalElapsed;
      setExecutionTotalMs(totalMs);

      const doneStates: Record<string, NodeExecutionState> = { ...initStates };
      sortedActiveNodes.forEach((node) => {
        const latency = measuredLatency.get(node.id);
        const output = measuredOutputs.get(node.id);
        doneStates[node.id] = {
          status: 'success',
          ...(typeof latency === 'number' ? { latencyMs: latency } : {}),
          ...(output ? { output } : {}),
        };
      });
      setExecutionStates(doneStates);

      const url = URL.createObjectURL(blob);
      setAudioUrl(url);
      await saveRenderedAudio(cacheKey, blob, {
        totalMs,
        order: orderedIds,
        stages: telemetry?.stages ?? [],
      });
      showToast(`Pipeline executed successfully in ${totalMs}ms!`, 'info');
    } catch (err: any) {
      if (isAbortError(err)) {
        setExecutionStates((prev) => {
          const next = { ...prev };
          Object.keys(next).forEach((k) => {
            if (next[k]?.status === 'running' || next[k]?.status === 'waiting') {
              next[k] = { status: 'idle' };
            }
          });
          return next;
        });
        showToast('Pipeline execution cancelled', 'info');
      } else {
        const errMsg = err?.message || 'Pipeline execution failed';
        setExecutionStates((prev) => {
          const next = { ...prev };
          Object.keys(next).forEach((k) => {
            if (next[k]?.status === 'running' || next[k]?.status === 'waiting') {
              next[k] = { status: 'error', message: errMsg };
            }
          });
          return next;
        });
        showToast(`Pipeline Error: ${errMsg}`, 'error');
      }
    } finally {
      if (pipelineAbortRef.current === controller) {
        pipelineAbortRef.current = null;
      }
      setIsRunning(false);
      setActiveEdgeIds(new Set());
    }
  };

  const handleCloseExecutionDrawer = () => {
    audioRef.current?.pause();
    setShowExecutionDrawer(false);
  };

  const loadAudioFileAsDataUrl = (
    file: File,
    label: string,
    onLoaded: (dataUrl: string, name: string) => void
  ) => {
    const lowerName = file.name.toLowerCase();
    const looksWav = lowerName.endsWith('.wav') || lowerName.endsWith('.wave');
    const looksRawPcm = lowerName.endsWith('.pcm');
    if (!looksWav && !looksRawPcm) {
      showToast(`${label} must be a .wav (or raw 16-bit .pcm) file.`, 'error');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      showToast(`${label} exceeds the 20MB limit.`, 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!result || !result.includes(',')) {
        showToast(`Could not encode the selected ${label.toLowerCase()} file.`, 'error');
        return;
      }
      onLoaded(result, file.name);
    };
    reader.onerror = () => showToast(`Could not read the selected ${label.toLowerCase()} file.`, 'error');
    reader.onabort = () => showToast(`${label} file read was cancelled.`, 'error');
    reader.readAsDataURL(file);
  };

  const handleInputAudioFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    loadAudioFileAsDataUrl(file, 'Input audio', (dataUrl, name) => {
      setInputAudioBase64(dataUrl);
      setInputAudioName(name);
      showToast(`Loaded input audio "${name}"`);
    });
  };

  const handleClearInputAudio = () => {
    setInputAudioBase64(null);
    setInputAudioName(null);
    showToast('Cleared pipeline input audio');
  };

  const handleBackgroundAudioFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    loadAudioFileAsDataUrl(file, 'Background audio', (dataUrl, name) => {
      setBackgroundAudioBase64(dataUrl);
      setBackgroundAudioName(name);
      showToast(`Loaded background audio "${name}"`);
    });
  };

  const handleClearBackgroundAudio = () => {
    setBackgroundAudioBase64(null);
    setBackgroundAudioName(null);
    showToast('Cleared pipeline background audio');
  };

  // Handle Direct JSON File Import
  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 10 * 1024 * 1024) {
      showToast('Workflow JSON file exceeds 10MB limit', 'error');
      e.target.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const text = event.target?.result as string;
        const payload = parsePipelineClipboardJson(text);
        if (payload.kind === 'workflow' && payload.workflow) {
          applyImportedWorkflow(
            payload.workflow,
            file.name.replace(/\.[^/.]+$/, '')
          );
        } else {
          showToast(
            'JSON file must contain a workflow object with a nodes array.',
            'error'
          );
        }
      } catch (err: any) {
        showToast(`Failed to parse file: ${err?.message || 'invalid JSON'}`, 'error');
      }
    };
    reader.onerror = () => showToast('Could not read the selected workflow file', 'error');
    reader.onabort = () => showToast('Workflow file import was cancelled', 'error');
    reader.readAsText(file);
    e.target.value = '';
  };

  return (
    <div className="flex-1 flex overflow-hidden relative select-none">
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleImportFile}
        accept=".json"
        className="hidden"
      />
      <input
        type="file"
        ref={audioInputRef}
        onChange={handleInputAudioFile}
        accept=".wav,.wave,.pcm,audio/wav,audio/x-wav"
        className="hidden"
      />
      <input
        type="file"
        ref={backgroundAudioInputRef}
        onChange={handleBackgroundAudioFile}
        accept=".wav,.wave,.pcm,audio/wav,audio/x-wav"
        className="hidden"
      />

      {/* Main Interactive Studio Canvas */}
      <div className="flex-1 flex flex-col h-full bg-app relative overflow-hidden">
        {/* Screen title for assistive tech; the canvas has no visible page heading. */}
        <h1 className="sr-only">Pipeline Canvas</h1>
        {/* Consolidated Top Workflow Tab Strip + Workstation Bar */}
        <div className="h-9 border-b border-line bg-well px-2 flex items-center justify-between gap-2 z-20 overflow-x-auto vf-scroll shrink-0">
          <div className="flex items-center gap-1 min-w-0" role="tablist" aria-label="Open workflows">
            {displayedTabIds.map((tabId) => {
              const tabWf = WorkflowStorage.getWorkflows().find((w) => w.id === tabId) || {
                id: tabId,
                name: tabId === pipeline.id ? pipeline.name : 'Workflow',
              };
              const isTabActive = tabId === pipeline.id;

              return (
                <div
                  key={tabId}
                  role="tab"
                  tabIndex={0}
                  aria-selected={isTabActive}
                  onClick={() => handleSelectWorkflow(tabId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleSelectWorkflow(tabId);
                    }
                  }}
                  className={`flex items-center gap-1.5 px-2.5 h-7 rounded border text-xs font-mono cursor-pointer transition-colors ${
                    isTabActive
                      ? 'bg-surface border-line-strong text-content font-semibold'
                      : 'border-transparent text-content-secondary hover:bg-elevated hover:text-content'
                  }`}
                >
                  <span className="truncate max-w-[140px]">{tabWf.name}</span>
                  {isTabActive && isDirty && (
                    <span className="w-1.5 h-1.5 rounded-full bg-brand shrink-0" title="Unsaved changes" />
                  )}
                  {displayedTabIds.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => handleCloseTab(e, tabId)}
                      aria-label={`Close ${tabWf.name} tab`}
                      className="p-0.5 rounded hover:bg-elevated text-content-muted hover:text-content transition-colors shrink-0"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}

            <button
              type="button"
              onClick={handleCreateNewWorkflow}
              className="p-1 rounded text-content-muted hover:text-content hover:bg-elevated transition-colors shrink-0"
              title="Create new workflow tab"
              aria-label="New workflow tab"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowManagerModal(true)}
              className="vf-btn h-7 px-2 text-2xs font-mono"
            >
              <FolderOpen className="w-3 h-3 text-content-muted" />
              <span>Projects</span>
            </button>

            <button
              type="button"
              onClick={handleSaveWorkflow}
              disabled={isSaving}
              className={`vf-btn h-7 px-2.5 text-2xs font-mono ${
                isDirty ? 'vf-tint-brand' : ''
              }`}
              title="Save workflow locally and sync to /v1/pipelines (Ctrl+S)"
            >
              <Save className="w-3 h-3" />
              <span>{isSaving ? 'Saving…' : isDirty ? 'Save' : 'Saved'}</span>
            </button>
          </div>
        </div>

        {/* Studio Primary Toolbar */}
        <div className="min-h-[42px] py-1.5 border-b border-line bg-surface px-3 sm:px-4 flex flex-wrap lg:flex-nowrap items-center justify-between gap-2 z-20">
          <div className="flex flex-wrap lg:flex-nowrap items-center gap-2 min-w-0">
            {onBackToWorkflows && (
              <button
                onClick={handleBackToWorkflows}
                className="flex items-center gap-1.5 px-2 py-1 rounded bg-elevated hover:bg-line text-content-secondary hover:text-content text-xs font-mono border border-line transition-colors group shrink-0 whitespace-nowrap"
                title="Back to Workflows Dashboard"
              >
                <ArrowLeft className="w-3.5 h-3.5 group-hover:-translate-x-0.5 transition-transform shrink-0" />
                <span className="hidden 2xl:inline">Workflows</span>
              </button>
            )}

            {/* Inline Rename */}
            {isEditingName ? (
              <div className="flex items-center space-x-1">
                <input
                  type="text"
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      handleRenameWorkflow(nameInput);
                      setIsEditingName(false);
                    }
                    if (e.key === 'Escape') setIsEditingName(false);
                  }}
                  autoFocus
                  className="vf-input h-7 px-2 text-xs font-mono"
                />
                <button
                  onClick={() => {
                    handleRenameWorkflow(nameInput);
                    setIsEditingName(false);
                  }}
                  className="p-1 text-content-secondary hover:text-content"
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setNameInput(pipeline.name);
                  setIsEditingName(true);
                }}
                aria-label={`Rename workflow ${pipeline.name}`}
                className="flex items-center gap-1.5 cursor-pointer group hover:bg-elevated px-2 py-1 rounded transition-colors min-w-0"
                title="Click to rename workflow"
              >
                <span className="text-xs font-mono font-semibold text-content truncate max-w-[160px] whitespace-nowrap">
                  {pipeline.name}
                </span>
                <Edit2 className="w-3 h-3 text-content-muted opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-visible:opacity-100 transition-opacity shrink-0" />
              </button>
            )}

            <span className="text-2xs font-mono text-content-muted bg-app px-2 py-0.5 rounded border border-line whitespace-nowrap shrink-0 vf-tnum">
              {pipeline.nodes.length}n
            </span>

            {(() => {
              const issues = getPipelinePreflightIssues(
                pipeline,
                Boolean(inputAudioBase64),
                Boolean(backgroundAudioBase64)
              );
              if (issues.length === 0) {
                return (
                  <span
                    className="hidden xl:inline-flex items-center gap-1 text-2xs font-mono px-2 py-0.5 rounded border border-success/30 bg-success/10 text-success whitespace-nowrap shrink-0"
                    title="Pipeline graph checks passed"
                  >
                    <CheckCircle2 className="w-3 h-3" />
                    <span>Ready</span>
                  </span>
                );
              }
              const first = issues[0];
              return (
                <button
                  type="button"
                  onClick={() => {
                    if (first.nodeId) {
                      setSelectedNodeIds(new Set([first.nodeId]));
                    }
                    showToast(first.message, 'error');
                  }}
                  className="inline-flex items-center gap-1 text-2xs font-mono px-2 py-0.5 rounded border border-caution/40 bg-caution/10 text-caution hover:bg-caution/20 whitespace-nowrap shrink-0 transition-colors"
                  title={issues.map((i) => i.message).join('\n')}
                >
                  <AlertCircle className="w-3 h-3" />
                  <span>{issues.length} {issues.length === 1 ? 'check' : 'checks'}</span>
                </button>
              );
            })()}

            {/* Undo / Redo */}
            <div className="flex items-center space-x-0.5 border-l border-line pl-2">
              <button
                onClick={handleUndo}
                className="p-1 rounded text-content-muted hover:text-content hover:bg-elevated transition-colors"
                title="Undo (Ctrl+Z)"
              >
                <Undo2 className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={handleRedo}
                className="p-1 rounded text-content-muted hover:text-content hover:bg-elevated transition-colors"
                title="Redo (Ctrl+Y)"
              >
                <Redo2 className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Selection badge */}
            {selectedNodeIds.size > 0 && (
              <div className="flex items-center gap-1 bg-elevated px-2 py-0.5 rounded border border-line text-2xs font-mono whitespace-nowrap shrink-0 vf-tnum">
                <span className="text-content font-semibold">
                  {selectedNodeIds.size === pipeline.nodes.length
                    ? `All ${pipeline.nodes.length}`
                    : `${selectedNodeIds.size} sel`}
                </span>
                <button
                  onClick={handleDeleteSelected}
                  className="p-1 hover:bg-danger/20 text-content-secondary hover:text-danger rounded"
                  title="Delete selection (Del)"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
                <button
                  onClick={handleDuplicateSelected}
                  className="p-1 hover:bg-line text-content-secondary hover:text-content rounded"
                  title="Duplicate selection (Ctrl+D)"
                >
                  <Copy className="w-3 h-3" />
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap lg:flex-nowrap items-center justify-end gap-1.5 min-w-0 shrink-0">
            {/* Add Node Dropdown */}
            <div className="relative" ref={addMenuRef}>
              <button
                type="button"
                aria-expanded={showAddMenu}
                aria-haspopup="menu"
                onClick={() => {
                  if (showAddMenu) {
                    setShowAddMenu(false);
                    setNodeSearchQuery('');
                  } else {
                    setShowAddMenu(true);
                    setShowMoreMenu(false);
                    setQuickAddPos(null);
                    setQuickAddQuery('');
                  }
                }}
                className="vf-btn h-7 px-2.5 font-mono"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Node</span>
              </button>

              {showAddMenu && addMenuLayout && (() => {
                const query = nodeSearchQuery.trim().toLowerCase();
                const matches = NODE_TEMPLATES.filter(
                  (tmpl) =>
                    !query ||
                    tmpl.name.toLowerCase().includes(query) ||
                    tmpl.category.toLowerCase().includes(query)
                );
                return createPortal(
                  <div
                    ref={addMenuPanelRef}
                    role="menu"
                    aria-label="Add node"
                    style={{
                      position: 'fixed',
                      top: addMenuLayout.top,
                      bottom: addMenuLayout.bottom,
                      left: addMenuLayout.left,
                      width: addMenuLayout.width,
                      maxHeight: addMenuLayout.maxHeight,
                    }}
                    className="z-[80] bg-surface border border-line-strong rounded-lg shadow-xl p-2 font-mono text-xs flex flex-col overflow-hidden animate-in fade-in zoom-in-95"
                  >
                    <div className="relative mb-2 shrink-0">
                      <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-content-muted" />
                      <input
                        type="text"
                        value={nodeSearchQuery}
                        onChange={(e) => setNodeSearchQuery(e.target.value)}
                        placeholder="Search nodes (e.g. ASR, Diarize, DSP)..."
                        aria-label="Search nodes to add"
                        className="vf-input h-8 pl-8 pr-3 text-xs"
                        autoFocus
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            setShowAddMenu(false);
                            setNodeSearchQuery('');
                          } else if (e.key === 'Enter') {
                            if (matches.length > 0) {
                              handleAddNode(matches[0]);
                              setNodeSearchQuery('');
                            }
                          }
                        }}
                      />
                    </div>

                    <div className="px-2 py-1 text-2xs font-semibold text-content-muted tracking-wider border-b border-line flex items-center justify-between shrink-0">
                      <span>Studio Pipeline Nodes</span>
                      <span className="text-2xs text-content-muted">/ to open</span>
                    </div>

                    <div className="flex-1 min-h-0 overflow-y-auto space-y-1 mt-1 vf-scroll">
                      {matches.length === 0 ? (
                        <div className="px-2 py-4 text-center text-2xs text-content-muted">
                          No nodes match “{nodeSearchQuery.trim()}”
                        </div>
                      ) : (
                        matches.map((tmpl) => (
                          <button
                            type="button"
                            role="menuitem"
                            key={tmpl.type}
                            onClick={() => {
                              handleAddNode(tmpl);
                              setNodeSearchQuery('');
                            }}
                            className="w-full px-2.5 py-1.5 rounded-md text-left hover:bg-elevated flex items-center space-x-2.5 text-content transition-colors group/item"
                          >
                            <div className="p-1 rounded bg-app border border-line group-hover/item:border-line-strong">
                              {tmpl.icon}
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="truncate font-semibold text-xs text-content">
                                {tmpl.name}
                              </div>
                              <div className="text-2xs text-content-muted leading-snug">
                                {tmpl.description}
                              </div>
                            </div>
                          </button>
                        ))
                      )}
                    </div>
                  </div>,
                  document.body
                );
              })()}
            </div>

            {/* Add Sticky Note */}
            <button
              type="button"
              onClick={handleAddStickyNote}
              className="vf-btn h-7 px-2.5 font-mono"
              title="Add documentation note to canvas"
            >
              <StickyNote className="w-3.5 h-3.5 text-content-muted" />
              <span>Note</span>
            </button>

            {/* Execute Pipeline button */}
            <button
              type="button"
              onClick={handleRunPipeline}
              disabled={isRunning}
              className="vf-btn vf-btn-primary h-7 px-3.5 whitespace-nowrap"
            >
              {isRunning ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Synthesizing...</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Execute Pipeline</span>
                </>
              )}
            </button>
            {isRunning && (
              <button
                type="button"
                onClick={handleCancelPipeline}
                className="vf-btn vf-tint-danger h-7 px-3"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>Cancel</span>
              </button>
            )}

            {/* More menu */}
            <div className="relative" ref={moreMenuRef}>
              <button
                type="button"
                aria-label="More canvas actions"
                aria-expanded={showMoreMenu}
                aria-haspopup="menu"
                onClick={() => {
                  if (showMoreMenu) {
                    setShowMoreMenu(false);
                  } else {
                    setShowMoreMenu(true);
                    setShowAddMenu(false);
                    setNodeSearchQuery('');
                    setQuickAddPos(null);
                    setQuickAddQuery('');
                  }
                }}
                className="vf-icon-btn h-7 w-7 border border-line hover:border-line-strong"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>

              {showMoreMenu &&
                moreMenuLayout &&
                createPortal(
                  <div
                    ref={moreMenuPanelRef}
                    role="menu"
                    aria-label="More canvas actions"
                    style={{
                      position: 'fixed',
                      top: moreMenuLayout.top,
                      bottom: moreMenuLayout.bottom,
                      left: moreMenuLayout.left,
                      width: moreMenuLayout.width,
                      maxHeight: moreMenuLayout.maxHeight,
                    }}
                    className="z-[80] bg-surface border border-line-strong rounded-lg shadow-xl py-1.5 font-mono text-xs overflow-y-auto overflow-x-hidden overscroll-contain vf-scroll"
                  >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMoreMenu(false);
                      handleSelectAll();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-content"
                  >
                    <CheckSquare className="w-3.5 h-3.5 text-content-muted" />
                    <span>Select All (Ctrl+A)</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMoreMenu(false);
                      WorkflowStorage.exportWorkflowJson(pipeline);
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-content"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Export JSON</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMoreMenu(false);
                      fileInputRef.current?.click();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-content"
                  >
                    <Upload className="w-3.5 h-3.5 text-content-muted" />
                    <span>Import JSON File...</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMoreMenu(false);
                      setShowPasteModal(true);
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-content"
                  >
                    <Clipboard className="w-3.5 h-3.5" />
                    <span>Paste JSON (Ctrl+V)</span>
                  </button>
                  <div className="my-1 border-t border-line" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMoreMenu(false);
                      audioInputRef.current?.click();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-content"
                  >
                    <Headphones className="w-3.5 h-3.5 text-content-muted" />
                    <span>{inputAudioBase64 ? 'Replace Input Audio...' : 'Load Input Audio...'}</span>
                  </button>
                  {inputAudioBase64 && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowMoreMenu(false);
                        handleClearInputAudio();
                      }}
                      className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-danger"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>Clear Input Audio</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMoreMenu(false);
                      backgroundAudioInputRef.current?.click();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-content"
                  >
                    <Film className="w-3.5 h-3.5 text-content-muted" />
                    <span>
                      {backgroundAudioBase64 ? 'Replace Background Audio...' : 'Load Background Audio...'}
                    </span>
                  </button>
                  {backgroundAudioBase64 && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowMoreMenu(false);
                        handleClearBackgroundAudio();
                      }}
                      className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-danger"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>Clear Background Audio</span>
                    </button>
                  )}
                  </div>,
                  document.body
                )}
            </div>
          </div>
        </div>

        {/* ── Interactive 2D Canvas Workspace ───────────────────────────── */}
        <div
          ref={canvasContainerRef}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(e) => handlePointerUp(e)}
          onPointerLeave={(e) => handlePointerUp(e, false)}
          onWheel={handleWheel}
          onDoubleClick={handleDoubleClick}
          className={`flex-1 w-full h-full relative overflow-hidden select-none canvas-grid ${
            isMiddlePanning
              ? 'cursor-grabbing'
              : isSpacePressed
              ? 'cursor-grab'
              : isMarqueeSelecting
              ? 'cursor-crosshair'
              : 'cursor-default'
          }`}
          style={{
            backgroundPosition: `${pan.x}px ${pan.y}px`,
            backgroundSize: `${Math.max(16, Math.round(24 * zoom))}px ${Math.max(16, Math.round(24 * zoom))}px`,
          }}
        >
          {/* Zoom & Pan Transform Layer */}
          <div
            className="absolute inset-0 origin-top-left pointer-events-none"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            }}
          >
            {/* SVG Connection Wires Layer */}
            <svg
              className="absolute inset-0 overflow-visible pointer-events-none"
              style={{ width: '100%', height: '100%' }}
            >
              <defs>
                <linearGradient id="activeWireGradient" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#8F8F98" />
                  <stop offset="50%" stopColor="#F5A524" />
                  <stop offset="100%" stopColor="#F5A524" />
                </linearGradient>
                <linearGradient id="glowWireGradient" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#F5A524" stopOpacity="0.45" />
                  <stop offset="50%" stopColor="#F5A524" stopOpacity="0.9" />
                  <stop offset="100%" stopColor="#F5A524" stopOpacity="0.45" />
                </linearGradient>
              </defs>
              {pipeline.edges.map((edge) => {
                const fromNode = pipeline.nodes.find((n) => n.id === edge.from_node);
                const toNode = pipeline.nodes.find((n) => n.id === edge.to_node);
                if (!fromNode || !toNode) return null;

                const fromPos = getNodePos(fromNode);
                const toPos = getNodePos(toNode);
                const x1 = fromPos.x + 256;
                const y1 = fromPos.y + 27;
                const x2 = toPos.x;
                const y2 = toPos.y + 27;

                const dx = Math.max(Math.abs(x2 - x1) * 0.5, 45);
                const pathData = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                const midX = Math.round((x1 + x2) / 2);
                const midY = Math.round((y1 + y2) / 2);

                const isEdgeActive = activeEdgeIds.has(edge.id) || isRunning;

                return (
                  <g key={edge.id} className="group/wire">
                    {/* Glowing outer beam halo when active */}
                    <path
                      d={pathData}
                      fill="none"
                      stroke={isEdgeActive ? 'url(#glowWireGradient)' : '#26262A'}
                      strokeWidth={isEdgeActive ? '10' : '4'}
                      strokeOpacity={isEdgeActive ? '0.6' : '0.2'}
                      strokeLinecap="round"
                    />
                    {/* Main smooth curve */}
                    <path
                      d={pathData}
                      fill="none"
                      stroke={isEdgeActive ? 'url(#activeWireGradient)' : '#4A4A52'}
                      strokeWidth={isEdgeActive ? '3.5' : '2.5'}
                      strokeLinecap="round"
                    />
                    {/* Flowing animated dashed wire stream */}
                    {isEdgeActive && (
                      <path
                        d={pathData}
                        fill="none"
                        stroke="#F5A524"
                        strokeWidth="3.5"
                        strokeDasharray="8 6"
                        strokeLinecap="round"
                        className="animate-wire-flow opacity-95"
                      />
                    )}
                    {/* Flowing animated pulse energy packet */}
                    {isEdgeActive && (
                      <circle r="5" fill="#F5C451" className="filter drop-shadow-[0_0_6px_#F5A524]">
                        <animateMotion dur="1.4s" repeatCount="indefinite" path={pathData} />
                      </circle>
                    )}
                    {/* Wire disconnect button at midpoint (reveals smoothly on wire hover) */}
                    <g
                      transform={`translate(${midX}, ${midY})`}
                      className="cursor-pointer pointer-events-auto opacity-0 group-hover/wire:opacity-100 transition-opacity duration-150"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteEdge(edge.id);
                      }}
                    >
                      <title>Click to disconnect wire</title>
                      <circle r="14" fill="transparent" />
                      <circle r="8" fill="#1F1F22" stroke="#E5686B" strokeWidth="1.5" className="filter drop-shadow-md" />
                      <line x1="-2.5" y1="-2.5" x2="2.5" y2="2.5" stroke="#E5686B" strokeWidth="1.5" strokeLinecap="round" />
                      <line x1="2.5" y1="-2.5" x2="-2.5" y2="2.5" stroke="#E5686B" strokeWidth="1.5" strokeLinecap="round" />
                    </g>
                  </g>
                );
              })}

              {/* Active Rubberband Dragging Wire */}
              {connectingFrom && (() => {
                const fromNode = pipeline.nodes.find((n) => n.id === connectingFrom);
                if (!fromNode) return null;
                const pos = getNodePos(fromNode);
                const x1 = pos.x + 256;
                const y1 = pos.y + 27;
                const x2 = pointerCanvasPos.x;
                const y2 = pointerCanvasPos.y;
                const dx = Math.max(Math.abs(x2 - x1) * 0.5, 30);
                const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                return (
                  <path
                    d={d}
                    fill="none"
                    stroke="#F5A524"
                    strokeWidth="3.5"
                    strokeDasharray="6 4"
                    strokeLinecap="round"
                  />
                );
              })()}
            </svg>

            {/* Canvas Sticky Notes */}
            {(pipeline.sticky_notes || []).map((note) => (
              <div key={note.id} className="pointer-events-auto node-card-interactive">
                <StickyNoteCard
                  note={note}
                  onUpdate={handleUpdateStickyNote}
                  onDelete={handleDeleteStickyNote}
                  onPointerDown={handleStickyNotePointerDown}
                  style={{
                    left: `${note.position.x}px`,
                    top: `${note.position.y}px`,
                  }}
                />
              </div>
            ))}

            {/* Draggable Node Cards with n8n-Style Execution Status */}
            {pipeline.nodes.map((node) => {
              const pos = getNodePos(node);
              return (
                <div key={node.id} className="pointer-events-auto node-card-interactive">
                  <NodeCard
                    node={node}
                    isSelected={selectedNodeIds.has(node.id)}
                    isConnectingTarget={connectingFrom !== null && connectingFrom !== node.id}
                    executionState={executionStates[node.id]}
                    backgroundAudioName={backgroundAudioName}
                    onSelect={handleSelectNode}
                    onDelete={handleDeleteNode}
                    onDuplicate={handleDuplicateNode}
                    onPointerDown={handleNodePointerDown}
                    onConnectStart={handleConnectStart}
                    onConnectEnd={handleConnectEnd}
                    onToggleDisable={handleToggleDisableNode}
                    style={{
                      left: `${pos.x}px`,
                      top: `${pos.y}px`,
                    }}
                  />
                </div>
              );
            })}

            {/* Marquee Box Selection Overlay (n8n Style) */}
            {isMarqueeSelecting && marqueeBox && (() => {
              const minX = Math.min(marqueeBox.startCanvasX, marqueeBox.curCanvasX);
              const maxX = Math.max(marqueeBox.startCanvasX, marqueeBox.curCanvasX);
              const minY = Math.min(marqueeBox.startCanvasY, marqueeBox.curCanvasY);
              const maxY = Math.max(marqueeBox.startCanvasY, marqueeBox.curCanvasY);
              const w = Math.max(1, maxX - minX);
              const h = Math.max(1, maxY - minY);

              return (
                <div
                  className="absolute border border-dashed border-brand bg-brand/8 rounded-md pointer-events-none"
                  style={{
                    left: `${minX}px`,
                    top: `${minY}px`,
                    width: `${w}px`,
                    height: `${h}px`,
                  }}
                />
              );
            })()}
          </div>

          {/* Floating Release-Wire Quick Add Menu (portaled so it is never clipped) */}
          {quickAddPos && (() => {
            const layout = computeQuickAddLayout(quickAddPos);
            const query = quickAddQuery.trim().toLowerCase();
            const matches = NODE_TEMPLATES.filter(
              (tmpl) =>
                !query ||
                tmpl.name.toLowerCase().includes(query) ||
                tmpl.category.toLowerCase().includes(query)
            );
            return createPortal(
              <div
                ref={quickAddRef}
                role="dialog"
                aria-label="Connect next step"
                className="fixed z-[70] bg-surface border border-line-strong rounded-lg shadow-2xl p-2 font-mono text-xs flex flex-col animate-in fade-in zoom-in-95"
                style={{
                  left: `${layout.left}px`,
                  top: `${layout.top}px`,
                  width: `${layout.width}px`,
                  maxHeight: `${layout.maxHeight}px`,
                }}
                onPointerDown={(e) => e.stopPropagation()}
              >
                <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-line text-2xs text-content-muted shrink-0">
                  <span>Connect next step</span>
                  <button
                    type="button"
                    onClick={() => {
                      setQuickAddPos(null);
                      setQuickAddQuery('');
                    }}
                    aria-label="Close connect next step menu"
                    className="p-0.5 text-content-muted hover:text-content"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
                <div className="relative mt-1.5 mb-1.5 shrink-0">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-content-muted" />
                  <input
                    type="text"
                    value={quickAddQuery}
                    onChange={(e) => setQuickAddQuery(e.target.value)}
                    placeholder="Search steps…"
                    aria-label="Search next step"
                    className="vf-input h-8 w-full pl-8 pr-2 text-xs"
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setQuickAddPos(null);
                        setQuickAddQuery('');
                      } else if (e.key === 'Enter' && matches.length > 0) {
                        handleAddNode(
                          matches[0],
                          { x: quickAddPos.x, y: quickAddPos.y },
                          quickAddPos.connectFromId
                        );
                      }
                    }}
                  />
                </div>
                <div className="overflow-y-auto space-y-1 min-h-0 flex-1">
                  {matches.length === 0 ? (
                    <div className="px-2 py-4 text-center text-2xs text-content-muted">
                      No matching steps
                    </div>
                  ) : (
                    matches.map((tmpl) => (
                      <button
                        type="button"
                        key={tmpl.type}
                        onClick={() =>
                          handleAddNode(
                            tmpl,
                            { x: quickAddPos.x, y: quickAddPos.y },
                            quickAddPos.connectFromId
                          )
                        }
                        className="w-full text-left p-1.5 rounded hover:bg-elevated flex items-center space-x-2 text-content"
                      >
                        <div className="p-1 rounded bg-app border border-line shrink-0">
                          {tmpl.icon}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-semibold">{tmpl.name}</div>
                          <div className="text-2xs text-content-muted truncate">{tmpl.description}</div>
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </div>,
              document.body
            );
          })()}

          {/* Floating n8n-style Viewport Toolbar */}
          <div
            role="toolbar"
            aria-label="Canvas zoom and view controls"
            className="absolute bottom-3 left-3 z-30 flex items-center gap-0.5 rounded-lg border border-line-strong bg-surface/95 backdrop-blur px-1 py-1 shadow-xl"
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={handleZoomOut}
              disabled={zoom <= MIN_ZOOM + 0.001}
              className="flex items-center justify-center h-9 w-9 rounded-md hover:bg-elevated text-content-secondary hover:text-content transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              title="Zoom out (-)"
              aria-label="Zoom out"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleResetZoom}
              className="h-9 min-w-[4rem] px-2 rounded-md hover:bg-elevated text-xs font-mono font-semibold vf-tnum text-content transition-colors"
              title="Reset zoom to 100% (0)"
              aria-label={`Zoom level ${Math.round(zoom * 100)} percent. Reset to 100 percent`}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={handleZoomIn}
              disabled={zoom >= MAX_ZOOM - 0.001}
              className="flex items-center justify-center h-9 w-9 rounded-md hover:bg-elevated text-content-secondary hover:text-content transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              title="Zoom in (+)"
              aria-label="Zoom in"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <div className="w-px h-6 bg-line mx-1" />
            <button
              type="button"
              onClick={() => handleFitToView(0)}
              className="flex items-center gap-1.5 h-9 px-2.5 rounded-md hover:bg-elevated text-xs font-mono text-content-secondary hover:text-content transition-colors"
              title="Fit workflow to view (F)"
              aria-label="Fit workflow to view"
            >
              <Maximize2 className="w-4 h-4" />
              <span className="hidden sm:inline">Fit</span>
            </button>
            <button
              type="button"
              onClick={handleAutoLayout}
              className="flex items-center gap-1.5 h-9 px-2.5 rounded-md hover:bg-elevated text-xs font-mono text-content-secondary hover:text-content transition-colors"
              title="Auto-arrange nodes (Shift+Alt+L)"
              aria-label="Auto-arrange nodes"
            >
              <LayoutGrid className="w-4 h-4" />
              <span className="hidden md:inline">Arrange</span>
            </button>
          </div>

          {/* Optional Mini-Map tucked cleanly in top-right corner */}
          {showMiniMap && (
            <div className="absolute top-3 right-3 z-30 select-none">
              <CanvasMiniMap
                nodes={pipeline.nodes}
                pan={pan}
                zoom={zoom}
                containerWidth={canvasContainerRef.current?.clientWidth || 1000}
                containerHeight={canvasContainerRef.current?.clientHeight || 700}
                onNavigate={setPan}
                isOpen={showMiniMap}
                onToggleOpen={() => setShowMiniMap(false)}
              />
            </div>
          )}
        </div>

        {/* Docked Canvas Status & Viewport Controls Bar (never covers nodes) */}
        <div className="h-8 shrink-0 border-t border-line bg-ink-900 px-3 flex items-center justify-between gap-2 select-none z-20">
          <div className="flex items-center gap-2 text-2xs font-mono text-content-muted min-w-0">
            <Move className="w-3 h-3 shrink-0" />
            <span className="truncate hidden lg:inline">
              Wires order execution (shared context) · Scroll to pan · Ctrl+scroll to zoom
            </span>
            {inputAudioName && (
              <span className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 text-content-secondary max-w-[200px] shrink-0">
                <Headphones className="w-3 h-3 shrink-0" />
                <span className="truncate" title={inputAudioName}>{inputAudioName}</span>
                <button
                  type="button"
                  onClick={handleClearInputAudio}
                  aria-label="Clear pipeline input audio"
                  title="Clear input audio"
                  className="p-0.5 rounded hover:bg-elevated text-content-muted hover:text-content shrink-0"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}
            {backgroundAudioName && (
              <span className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 text-content-secondary max-w-[200px] shrink-0">
                <Film className="w-3 h-3 shrink-0" />
                <span className="truncate" title={backgroundAudioName}>{backgroundAudioName}</span>
                <button
                  type="button"
                  onClick={handleClearBackgroundAudio}
                  aria-label="Clear pipeline background audio"
                  title="Clear background audio"
                  className="p-0.5 rounded hover:bg-elevated text-content-muted hover:text-content shrink-0"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {(audioUrl || isRunning || executionOrder.length > 0) && (
              <button
                type="button"
                onClick={() => setShowExecutionDrawer((prev) => !prev)}
                className={`px-2 py-0.5 rounded text-2xs font-mono transition-colors ${
                  showExecutionDrawer
                    ? 'bg-elevated text-content'
                    : 'text-content-muted hover:text-content hover:bg-elevated'
                }`}
                title={showExecutionDrawer ? 'Hide execution telemetry' : 'Show execution telemetry'}
                aria-pressed={showExecutionDrawer}
              >
                Telemetry
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowMiniMap((m) => !m)}
              className={`px-2 py-0.5 rounded text-2xs font-mono transition-colors ${
                showMiniMap
                  ? 'bg-elevated text-content'
                  : 'text-content-muted hover:text-content hover:bg-elevated'
              }`}
              title={showMiniMap ? 'Hide Mini-map' : 'Show Mini-map'}
              aria-pressed={showMiniMap}
            >
              Map
            </button>
            <button
              type="button"
              onClick={() => setShowShortcutsModal(true)}
              className="p-1 rounded hover:bg-elevated text-content-secondary hover:text-content transition-colors"
              title="Keyboard Shortcuts Guide (?)"
              aria-label="Keyboard shortcuts"
            >
              <HelpCircle className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Execution Timeline & Master Audio Drawer (Sliding bottom dock) */}
        <ExecutionTimelineDrawer
          isOpen={showExecutionDrawer}
          onClose={handleCloseExecutionDrawer}
          isRunning={isRunning}
          totalTimeMs={executionTotalMs}
          stages={(() => {
            const nodesById = new Map(pipeline.nodes.map((n) => [n.id, n]));
            const ordered: PipelineNode[] = [];
            executionOrder.forEach((id) => {
              const node = nodesById.get(id);
              if (node) {
                ordered.push(node);
                nodesById.delete(id);
              }
            });
            nodesById.forEach((node) => ordered.push(node));
            return ordered.map((n) => ({
              id: n.id,
              name: n.name,
              nodeType: n.node_type,
              state: executionStates[n.id],
            }));
          })()}
          audioUrl={audioUrl}
          audioRef={audioRef}
        />

        {/* Toast Notification Banner */}
        {toastMessage && (
          <div className="absolute bottom-12 right-5 z-50 flex items-center space-x-2 px-3.5 py-2 rounded-md bg-surface border border-line-strong text-content shadow-xl text-xs font-mono animate-in fade-in slide-in-from-bottom-2 duration-200">
            {toastMessage.type === 'error' ? (
              <AlertCircle className="w-4 h-4 text-danger shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-success shrink-0" />
            )}
            <span>{toastMessage.text}</span>
          </div>
        )}

        {/* Paste JSON Modal */}
        {showPasteModal && (
          <div
            ref={pasteDialogRef}
            tabIndex={-1}
            className="fixed inset-0 z-50 bg-ink-1000/75 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
            role="dialog"
            aria-modal="true"
            aria-label="Paste pipeline nodes"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setShowPasteModal(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setShowPasteModal(false);
              }
            }}
          >
            <div className="bg-surface border border-line-strong rounded-lg shadow-xl w-full max-w-lg max-h-[90vh] flex flex-col font-mono text-xs overflow-hidden animate-in fade-in zoom-in duration-150">
              <div className="flex items-center justify-between border-b border-line p-5 pb-4 shrink-0 bg-ink-900">
                <div className="flex items-center space-x-2 text-content font-semibold text-sm">
                  <Clipboard className="w-4 h-4" />
                  <span>Paste Workflow or Node JSON</span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowPasteModal(false)}
                  aria-label="Close paste JSON dialog"
                  className="p-1 rounded text-content-secondary hover:text-content"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 flex-1 overflow-y-auto space-y-3">
                <p className="text-2xs text-content-secondary">
                  Paste serialized workflow or node JSON directly to instantiate into active canvas:
                </p>
                <textarea
                  aria-label="Workflow or node JSON"
                  rows={8}
                  value={pasteJsonInput}
                  onChange={(e) => setPasteJsonInput(e.target.value)}
                  placeholder="Paste JSON here..."
                  className="vf-input p-3 text-xs font-mono resize-none leading-relaxed h-auto"
                  autoFocus
                />
              </div>

                <div className="flex items-center justify-end space-x-2 p-4 border-t border-line shrink-0 bg-ink-900">
                <button
                  onClick={() => setShowPasteModal(false)}
                  className="px-3 py-1.5 rounded bg-elevated text-content-secondary hover:text-content transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    try {
                      const payload = parsePipelineClipboardJson(pasteJsonInput.trim());
                      importClipboardPayload(payload);
                      setShowPasteModal(false);
                      setPasteJsonInput('');
                    } catch (e: any) {
                      showToast(e?.message || 'Invalid pipeline JSON', 'error');
                    }
                  }}
                  className="vf-btn vf-btn-primary h-7 px-3"
                >
                  Import to Canvas
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Keyboard Shortcuts & Gestures Guide Modal */}
        {showShortcutsModal && (
          <div
            ref={shortcutsDialogRef}
            tabIndex={-1}
            className="fixed inset-0 z-50 bg-ink-1000/80 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
            role="dialog"
            aria-modal="true"
            aria-label="Canvas gestures and shortcuts"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setShowShortcutsModal(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setShowShortcutsModal(false);
              }
            }}
          >
            <div className="bg-surface border border-line-strong rounded-lg shadow-xl w-full max-w-xl max-h-[85vh] flex flex-col overflow-hidden animate-in fade-in zoom-in duration-150 text-xs font-mono">
              <div className="p-4 border-b border-line flex items-center justify-between bg-app shrink-0">
                <div className="flex items-center space-x-2">
                  <div className="p-1.5 rounded-md bg-elevated text-content-secondary border border-line">
                    <HelpCircle className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-content">Canvas Gestures & Shortcuts</h3>
                      <p className="text-2xs text-content-secondary">Fast studio navigation and editing</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowShortcutsModal(false)}
                  aria-label="Close shortcuts guide"
                  className="p-1.5 rounded-lg text-content-secondary hover:text-content hover:bg-elevated transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 space-y-4 flex-1 overflow-y-auto">
                <div>
                  <div className="text-2xs font-semibold text-content-muted uppercase tracking-wider mb-2">
                    Canvas Navigation & Viewport
                  </div>
                    <div className="grid grid-cols-2 gap-2 text-2xs">
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">2D Swipe Pan</span>
                      <span className="text-content font-semibold">Scroll / Trackpad</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Drag Pan</span>
                      <span className="text-content font-semibold">Space / Mid-Click</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Zoom In</span>
                      <span className="text-content font-semibold">+ / = · Ctrl+Scroll</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Zoom Out</span>
                      <span className="text-content font-semibold">- · Ctrl+Scroll</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Reset Zoom to 100%</span>
                      <span className="text-content font-semibold">0 · Click %</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Fit Workflow to View</span>
                      <span className="text-content font-semibold">F / 1 · Fit Button</span>
                    </div>
                  </div>
                </div>

                <div>
                  <div className="text-2xs font-semibold text-content-muted uppercase tracking-wider mb-2">
                    Node Selection & Editing
                  </div>
                    <div className="grid grid-cols-2 gap-2 text-2xs">
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Marquee Selection</span>
                      <span className="text-content font-semibold">Drag empty canvas</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Multi-Select Add</span>
                      <span className="text-content font-semibold">Shift + Drag / Click</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Select All Nodes</span>
                      <span className="text-content font-semibold">Ctrl + A</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Delete Selected</span>
                      <span className="text-content font-semibold">Del / Backspace</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Duplicate Selected</span>
                      <span className="text-content font-semibold">Ctrl + D</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Copy JSON</span>
                      <span className="text-content font-semibold">Ctrl + C</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Paste Nodes</span>
                      <span className="text-content font-semibold">Ctrl + V</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Auto-Layout Graph</span>
                      <span className="text-content font-semibold">Shift + Alt + L</span>
                    </div>
                  </div>
                </div>

                <div>
                  <div className="text-2xs font-semibold text-content-muted uppercase tracking-wider mb-2">
                    History & Workflow
                  </div>
                    <div className="grid grid-cols-2 gap-2 text-2xs">
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Undo</span>
                      <span className="text-content font-semibold">Ctrl + Z</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Redo</span>
                      <span className="text-content font-semibold">Ctrl + Y</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Wires</span>
                      <span className="text-content font-semibold">Execution order (shared context)</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Sticky Notes</span>
                      <span className="text-content font-semibold">Click Note in HUD</span>
                    </div>
                  </div>
                </div>
              </div>

                <div className="p-3 border-t border-line bg-ink-900 shrink-0 flex justify-end">
                <button
                  onClick={() => setShowShortcutsModal(false)}
                  className="vf-btn vf-btn-primary h-7 px-3"
                >
                  Got It
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Workflow & Project Manager Modal */}
        <WorkflowManagerModal
          isOpen={showManagerModal}
          onClose={() => setShowManagerModal(false)}
          activeWorkflowId={pipeline.id}
          onSelectWorkflow={handleSelectWorkflow}
          onWorkflowListChange={() => {
            setOpenTabs(WorkflowStorage.getOpenTabs());
          }}
          onNotify={(text, type) => showToast(text, type)}
        />
      </div>

      {/* Node Inspector Drawer - ONLY show details when a single specific node is selected */}
      {selectedNodeIds.size === 1 && (
        <NodeInspector
          node={selectedNode}
          allNodes={pipeline.nodes}
          voices={voices}
          executionState={selectedNode ? executionStates[selectedNode.id] : undefined}
          backgroundAudioName={backgroundAudioName}
          onPickBackgroundAudio={() => backgroundAudioInputRef.current?.click()}
          onClearBackgroundAudio={handleClearBackgroundAudio}
          onClose={() => setSelectedNodeIds(new Set())}
          onUpdateParams={handleUpdateParams}
          onUpdateName={handleUpdateNodeName}
          onDeleteNode={handleDeleteNode}
          onDuplicateNode={handleDuplicateNode}
          onCopyNodeJson={handleCopyNodeJson}
        />
      )}

      {/* Floating Multi-Node Selection Pill (n8n Style) */}
      {selectedNodeIds.size > 1 && (
        <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center space-x-2 sm:space-x-3 px-3 sm:px-4 py-2 rounded-lg bg-surface border border-line-strong shadow-xl animate-in fade-in slide-in-from-bottom-3 duration-150 text-xs font-mono text-content max-w-[calc(100vw-1rem)] overflow-x-auto vf-scroll whitespace-nowrap">
          <div className="flex items-center space-x-2">
            <span className="w-2 h-2 rounded-full bg-brand" />
            <span className="font-semibold text-content">{selectedNodeIds.size} nodes selected</span>
          </div>
            <div className="h-4 w-px bg-line" />
          <button
            onClick={handleCopySelected}
            className="flex items-center space-x-1.5 px-2.5 py-1 rounded bg-elevated hover:bg-line text-content-secondary hover:text-content border border-line transition-colors"
            title="Copy selected nodes as workflow JSON (Ctrl+C)"
          >
            <Copy className="w-3.5 h-3.5" />
            <span>Copy Workflow JSON (Ctrl+C)</span>
          </button>
          <button
            onClick={handleDuplicateSelected}
            className="flex items-center space-x-1.5 px-2.5 py-1 rounded bg-elevated hover:bg-line text-content-secondary hover:text-content border border-line transition-colors"
            title="Duplicate selected nodes (Ctrl+D)"
          >
            <Layers className="w-3.5 h-3.5" />
            <span>Duplicate (Ctrl+D)</span>
          </button>
          <button
            onClick={handleDeleteSelected}
            className="flex items-center space-x-1.5 px-2.5 py-1 rounded bg-elevated hover:bg-danger/15 text-content-secondary hover:text-danger border border-line transition-colors"
            title="Delete selected nodes (Del)"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Delete (Del)</span>
          </button>
          <button
            onClick={() => setSelectedNodeIds(new Set())}
            className="p-1 rounded text-content-muted hover:text-content hover:bg-content/10 ml-1"
            title="Clear selection (Esc)"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};
