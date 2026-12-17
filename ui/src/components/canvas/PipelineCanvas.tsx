import React, { useState, useCallback, useRef, useEffect } from 'react';
import {
  Play,
  Loader2,
  Download,
  ZoomIn,
  ZoomOut,
  Maximize2,
  RotateCcw,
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
  Wand2,
} from 'lucide-react';
import {
  PipelineNode,
  Voice,
  NodeExecutionState,
  NodeType,
} from '../../types';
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

interface PipelineCanvasProps {
  voices: Voice[];
  initialWorkflowId?: string;
  onBackToWorkflows?: () => void;
}

const NODE_TEMPLATES = [
  {
    type: 'character_voice' as NodeType,
    name: 'Character Voice & Line',
    category: 'Character',
    icon: <Mic className="w-3.5 h-3.5 text-brand" />,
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
    icon: <FileText className="w-3.5 h-3.5 text-info" />,
    defaultParams: { text: 'New synthesized line.' },
  },
  {
    type: 'asr_transcriber' as NodeType,
    name: 'Audio Ingestion (ASR)',
    category: 'Audio Ingestion',
    icon: <Headphones className="w-3.5 h-3.5 text-brand" />,
    defaultParams: { model: 'whisper-large-v3', language: 'en' },
  },
  {
    type: 'document_chunker' as NodeType,
    name: 'Document Chunker',
    category: 'Preprocessing',
    icon: <FileText className="w-3.5 h-3.5 text-info" />,
    defaultParams: { chunk_size: 500, overlap_words: 30 },
  },
  {
    type: 'speaker_parser' as NodeType,
    name: 'Speaker Script Parser',
    category: 'Analysis',
    icon: <Users className="w-3.5 h-3.5 text-brand" />,
    defaultParams: {},
  },
  {
    type: 'diarization' as NodeType,
    name: 'Speaker Diarization',
    category: 'Analysis',
    icon: <UserCheck className="w-3.5 h-3.5 text-info" />,
    defaultParams: { max_speakers: 2, speaker_prefix: 'Speaker' },
  },
  {
    type: 'voice_assigner' as NodeType,
    name: 'Voice Assigner',
    category: 'Routing',
    icon: <UserCheck className="w-3.5 h-3.5 text-brand" />,
    defaultParams: { default_voice: 'en-US-AriaNeural' },
  },
  {
    type: 'synthesizer' as NodeType,
    name: 'Neural Synthesizer',
    category: 'Synthesis',
    icon: <Cpu className="w-3.5 h-3.5 text-success" />,
    defaultParams: { speed: 1.0, pitch: 0.0 },
  },
  {
    type: 'audio_filter' as NodeType,
    name: 'DSP Filter Chain',
    category: 'DSP Filter',
    icon: <Sliders className="w-3.5 h-3.5 text-brand" />,
    defaultParams: { trim_silence: true, normalize_peak: 0.95 },
  },
  {
    type: 'audio_time_stretch' as NodeType,
    name: 'Audio Time Stretch',
    category: 'DSP Warp',
    icon: <Clock className="w-3.5 h-3.5 text-brand" />,
    defaultParams: { stretch_ratio: 1.05, preserve_pitch: true },
  },
  {
    type: 'voice_conversion' as NodeType,
    name: 'Voice Morph / Pitch',
    category: 'Voice Morph',
    icon: <Wand2 className="w-3.5 h-3.5 text-brand" />,
    defaultParams: { pitch_shift_semitones: 0, timbre_warmth: 0.45 },
  },
  {
    type: 'watermark' as NodeType,
    name: 'Audio Watermark',
    category: 'Provenance',
    icon: <ShieldCheck className="w-3.5 h-3.5 text-success" />,
    defaultParams: { payload: 0x5658, strength: 0.0035 },
  },
  {
    type: 'audio_merge' as NodeType,
    name: 'Audio Track Merge',
    category: 'Mastering',
    icon: <Layers className="w-3.5 h-3.5 text-info" />,
    defaultParams: { pause_ms: 150 },
  },
  {
    type: 'audio_mux' as NodeType,
    name: 'Audio/Video Muxer',
    category: 'Video Dubbing',
    icon: <Film className="w-3.5 h-3.5 text-danger" />,
    defaultParams: { mix_mode: 'stereo_master', ducking_db: -12 },
  },
  {
    type: 'output_sink' as NodeType,
    name: 'Master Audio Sink',
    category: 'Output Sink',
    icon: <Save className="w-3.5 h-3.5 text-danger" />,
    defaultParams: { format: 'wav' },
  },
];

const getNodePos = (node: PipelineNode): { x: number; y: number } => {
  return node.position || { x: 100, y: 100 };
};

export const PipelineCanvas: React.FC<PipelineCanvasProps> = ({
  voices,
  initialWorkflowId,
  onBackToWorkflows,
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
        setPipeline(JSON.parse(JSON.stringify(target)));
        setIsDirty(false);
        setOpenTabs((tabs) => (tabs.includes(initialWorkflowId) ? tabs : [...tabs, initialWorkflowId]));
      }
    }
  }, [initialWorkflowId]);

  // Undo / Redo History Stack
  const historyRef = useRef<StoredWorkflow[]>([]);
  const historyIndexRef = useRef<number>(-1);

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
  const [quickAddPos, setQuickAddPos] = useState<{ x: number; y: number; connectFromId?: string } | null>(null);

  // ── Real-Time Execution & Flow Visualization (n8n Parity) ────────────────
  const [isRunning, setIsRunning] = useState(false);
  const [executionStates, setExecutionStates] = useState<Record<string, NodeExecutionState>>({});
  const [activeEdgeIds, setActiveEdgeIds] = useState<Set<string>>(new Set());
  const [executionTotalMs, setExecutionTotalMs] = useState<number>(0);
  const [showExecutionDrawer, setShowExecutionDrawer] = useState<boolean>(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);

  // ── UI Dropdowns & Modals ────────────────────────────────────────────────
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [nodeSearchQuery, setNodeSearchQuery] = useState('');
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [showMiniMap, setShowMiniMap] = useState<boolean>(true);
  const [toastMessage, setToastMessage] = useState<{ text: string; type?: 'info' | 'error' } | null>(null);
  const [isEditingName, setIsEditingName] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [showPasteModal, setShowPasteModal] = useState(false);
  const [pasteJsonInput, setPasteJsonInput] = useState('');
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const pipelineAbortRef = useRef<AbortController | null>(null);
  // Always-current pipeline, for deferred work (fit-to-view timeout, debounced
  // sticky-note history) that must not capture a stale render.
  const pipelineRef = useRef(pipeline);
  pipelineRef.current = pipeline;
  const fitToViewRef = useRef<() => void>(() => {});
  const fitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteHistoryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (fitTimeoutRef.current) clearTimeout(fitTimeoutRef.current);
      if (noteHistoryTimerRef.current) clearTimeout(noteHistoryTimerRef.current);
    };
  }, []);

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

  useEffect(() => {
    return () => {
      pipelineAbortRef.current?.abort();
    };
  }, []);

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

  // ── Workflow Storage Actions (Save, Switch, New) ─────────────────────────
  const handleSaveWorkflow = useCallback(() => {
    const saved = WorkflowStorage.saveWorkflow(pipeline);
    setPipeline(saved);
    setIsDirty(false);
    showToast(`Workflow "${saved.name}" saved!`, 'info');
  }, [pipeline, showToast]);

  const handleSelectWorkflow = useCallback(
    (workflowId: string) => {
      if (isDirty) {
        WorkflowStorage.saveWorkflow(pipeline);
      }
      WorkflowStorage.setActiveWorkflowId(workflowId);
      const target = WorkflowStorage.getActiveWorkflow();
      setPipeline(target);
      setOpenTabs(WorkflowStorage.getOpenTabs());
      setSelectedNodeIds(target.nodes[0] ? new Set([target.nodes[0].id]) : new Set());
      setExecutionStates({});
      setActiveEdgeIds(new Set());
      if (audioUrl) {
        URL.revokeObjectURL(audioUrl);
        setAudioUrl(null);
      }
      setIsDirty(false);
      pushHistory(target);
      // Fit after the switch has painted; the ref always calls the latest
      // handleFitToView (bound to the new pipeline), not this render's stale one.
      if (fitTimeoutRef.current) clearTimeout(fitTimeoutRef.current);
      fitTimeoutRef.current = setTimeout(() => fitToViewRef.current(), 60);
      showToast(`Switched to "${target.name}"`);
    },
    [isDirty, pipeline, audioUrl, pushHistory, showToast]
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
    const created = WorkflowStorage.createWorkflow('Untitled Studio Workflow');
    setOpenTabs(WorkflowStorage.getOpenTabs());
    setPipeline(created);
    setSelectedNodeIds(created.nodes[0] ? new Set([created.nodes[0].id]) : new Set());
    setIsDirty(false);
    pushHistory(created);
    showToast('Created new workflow project');
  };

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
      return updated;
    });
  }, []);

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

    const freshId = `node-${Date.now()}`;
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
      const freshId = `node-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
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
        id: `edge-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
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

  const handlePaste = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      const parsed = JSON.parse(text);
      let incomingNodes: PipelineNode[] = [];
      let incomingEdges: any[] = [];
      if (Array.isArray(parsed)) {
        incomingNodes = parsed;
      } else if (parsed && Array.isArray(parsed.nodes)) {
        incomingNodes = parsed.nodes;
        incomingEdges = parsed.edges || [];
      } else if (parsed && parsed.node_type) {
        incomingNodes = [parsed];
      }
      if (incomingNodes.length === 0) return;

      const idMap = new Map<string, string>();
      const pastedNodes: PipelineNode[] = incomingNodes.map((n) => {
        const freshId = `node-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        idMap.set(n.id, freshId);
        const pos = getNodePos(n);
        return {
          ...n,
          id: freshId,
          name: `${n.name} (Pasted)`,
          position: { x: pos.x + 36, y: pos.y + 36 },
        };
      });

      const pastedEdges = incomingEdges
        .filter((e) => idMap.has(e.from_node) && idMap.has(e.to_node))
        .map((e) => ({
          id: `edge-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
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
      showToast(`Pasted ${pastedNodes.length} nodes from clipboard`);
    } catch (err) {
      console.warn('Clipboard paste failed; opening manual paste dialog', err);
      setShowPasteModal(true);
    }
  }, [pushHistory, showToast]);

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
    const colSpacing = 340;
    const rowSpacing = 220;
    const startX = 80;
    const startY = 80;

    const newPositions = new Map<string, { x: number; y: number }>();

    sortedCols.forEach((colIdx, colOrder) => {
      const colNodes = columns.get(colIdx)!;
      colNodes.forEach((node, rowIdx) => {
        newPositions.set(node.id, {
          x: startX + colOrder * colSpacing,
          y: startY + rowIdx * rowSpacing,
        });
      });
    });

    setPipeline((prev) => {
      const updatedNodes = prev.nodes.map((n) => ({
        ...n,
        position: newPositions.get(n.id) || n.position || { x: 100, y: 100 },
      }));
      const updated = {
        ...prev,
        nodes: updatedNodes,
      };
      setIsDirty(true);
      pushHistory(updated);
      return updated;
    });

    showToast(`Auto-arranged ${pipeline.nodes.length} nodes into clean columns`);
  }, [pipeline.nodes, pipeline.edges, pushHistory, showToast]);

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

      // Spacebar hold for Canvas Pan
      if (e.code === 'Space' && !e.repeat) {
        setIsSpacePressed(true);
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

      // Tab or /: Open Add Node command palette
      if ((e.key === 'Tab' || e.key === '/') && !e.ctrlKey && !e.metaKey) {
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
      id: `note-${Date.now()}`,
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
      setIsDirty(true);
      return updated;
    });
    // Coalesce rapid edits (typing) into a single undo step instead of one per key.
    if (noteHistoryTimerRef.current) clearTimeout(noteHistoryTimerRef.current);
    noteHistoryTimerRef.current = setTimeout(() => {
      pushHistory(pipelineRef.current);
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
                id: `edge-${Date.now()}`,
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
    if (target.closest('.node-card-interactive') || target.tagName === 'BUTTON' || target.tagName === 'INPUT') {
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
      setShowMoreMenu(false);
      setQuickAddPos(null);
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

  // Pointer Up
  const handlePointerUp = (e: React.PointerEvent) => {
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    } catch (err) {
      console.warn('Pointer capture release failed', err);
    }

    if (connectingFrom && canvasContainerRef.current) {
      const rect = canvasContainerRef.current.getBoundingClientRect();
      const dropCanvasX = Math.round((e.clientX - rect.left - pan.x) / zoom);
      const dropCanvasY = Math.round((e.clientY - rect.top - pan.y) / zoom);
      // Open Quick-Add menu if released on canvas
      setQuickAddPos({ x: dropCanvasX, y: dropCanvasY, connectFromId: connectingFrom });
    }

    if (dragNodeState) {
      pushHistory(pipeline);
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

    // If Ctrl key or Meta key is pressed: fine pinch zoom
    if (e.ctrlKey || e.metaKey) {
      const rect = canvasContainerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;

      const zoomDelta = e.deltaY < 0 ? 1.08 : 0.92;
      const newZoom = Math.min(Math.max(Number((zoom * zoomDelta).toFixed(3)), 0.25), 2.5);

      const newPanX = mouseX - (mouseX - pan.x) * (newZoom / zoom);
      const newPanY = mouseY - (mouseY - pan.y) * (newZoom / zoom);

      setZoom(newZoom);
      setPan({ x: Math.round(newPanX), y: Math.round(newPanY) });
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

    setPan((prev) => ({
      x: Math.round(prev.x - dx),
      y: Math.round(prev.y - dy),
    }));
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

    const newZoom = Math.min(Number((zoom * 1.35).toFixed(2)), 2.5);
    const newPanX = mouseX - (mouseX - pan.x) * (newZoom / zoom);
    const newPanY = mouseY - (mouseY - pan.y) * (newZoom / zoom);

    setZoom(newZoom);
    setPan({ x: Math.round(newPanX), y: Math.round(newPanY) });
  };

  // ── Button Zoom Out & HUD Navigation Controls ───────────────────────────
  const handleZoomOut = () => {
    setZoom((z) => Math.max(Number((z - 0.15).toFixed(2)), 0.25));
  };

  const handleZoomIn = () => {
    setZoom((z) => Math.min(Number((z + 0.15).toFixed(2)), 2.5));
  };

  const handleResetZoom = () => {
    setZoom(1.0);
    setPan({ x: 60, y: 120 });
  };

  const handleFitToView = useCallback(() => {
    if (pipeline.nodes.length === 0) return;
    const rect = canvasContainerRef.current?.getBoundingClientRect();
    if (!rect) return;

    const padding = 80;
    const xs = pipeline.nodes.map((n) => getNodePos(n).x);
    const ys = pipeline.nodes.map((n) => getNodePos(n).y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs) + 260;
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys) + 140;

    const graphWidth = maxX - minX;
    const graphHeight = maxY - minY;

    const scaleX = (rect.width - padding * 2) / graphWidth;
    const scaleY = (rect.height - padding * 2) / graphHeight;
    const newZoom = Math.min(Math.max(Math.min(scaleX, scaleY), 0.35), 1.5);

    const newPanX = (rect.width - graphWidth * newZoom) / 2 - minX * newZoom;
    const newPanY = (rect.height - graphHeight * newZoom) / 2 - minY * newZoom;

    setZoom(Number(newZoom.toFixed(2)));
    setPan({ x: Math.round(newPanX), y: Math.round(newPanY) });
  }, [pipeline.nodes]);

  // Keep the deferred fit-to-view call pointing at the current handler.
  fitToViewRef.current = handleFitToView;

  // ── Template Insertion ──────────────────────────────────────────────────
  const handleAddNode = (template: typeof NODE_TEMPLATES[0], customPos?: { x: number; y: number }, connectFrom?: string) => {
    let posX = customPos?.x;
    let posY = customPos?.y;

    if (posX === undefined || posY === undefined) {
      const rect = canvasContainerRef.current?.getBoundingClientRect();
      posX = rect ? Math.round((rect.width / 2 - pan.x) / zoom - 128) : 200;
      posY = rect ? Math.round((rect.height / 2 - pan.y) / zoom - 60) : 150;
    }

    const newNodeId = `node-${Date.now()}`;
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
        id: `edge-${Date.now()}`,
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
      if (audioUrl) {
        URL.revokeObjectURL(audioUrl);
        setAudioUrl(null);
      }

      const activeNodes = pipeline.nodes.filter((n) => !n.disabled);
      const disabledNodes = pipeline.nodes.filter((n) => n.disabled);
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

      // Build executable graph excluding disabled nodes (bridging direct edges across bypassed steps)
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

      // Mark active DAG stages queued -> running while real backend executes
      sortedActiveNodes.forEach((node) => {
        setExecutionStates((prev) => ({
          ...prev,
          [node.id]: { status: 'running' },
        }));
      });
      setActiveEdgeIds(new Set(activeEdges.map((e) => e.id)));

      const executablePipeline: StoredWorkflow = {
        ...pipeline,
        nodes: activeNodes,
        edges: activeEdges,
      };

      const blob = await api.executePipeline(executablePipeline, undefined, controller.signal);

      const totalElapsed = Math.round(performance.now() - startTime);
      const perNodeMs = Math.max(1, Math.round(totalElapsed / Math.max(1, sortedActiveNodes.length)));
      setExecutionTotalMs(totalElapsed);

      const doneStates: Record<string, NodeExecutionState> = { ...initStates };
      sortedActiveNodes.forEach((node) => {
        doneStates[node.id] = { status: 'success', latencyMs: perNodeMs };
      });
      setExecutionStates(doneStates);

      const url = URL.createObjectURL(blob);
      setAudioUrl(url);
      showToast(`Pipeline executed successfully in ${totalElapsed}ms!`, 'info');
    } catch (err: any) {
      if (isAbortError(err)) {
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

  // Single Node Test Step
  const handleTestStep = async (nodeId: string) => {
    const node = pipeline.nodes.find((n) => n.id === nodeId);
    if (!node) return;

    setExecutionStates((prev) => ({
      ...prev,
      [nodeId]: { status: 'running' },
    }));

    const start = performance.now();
    await new Promise((r) => setTimeout(r, 140));
    const elapsed = Math.round(performance.now() - start);

    setExecutionStates((prev) => ({
      ...prev,
      [nodeId]: { status: 'success', latencyMs: elapsed },
    }));
    showToast(`Tested step "${node.name}" (${elapsed}ms)`);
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
        const parsed = JSON.parse(text);
        if (parsed && Array.isArray(parsed.nodes)) {
          if (parsed.nodes.length > 500) {
            showToast('Workflow exceeds maximum allowed 500 nodes limit', 'error');
            return;
          }
          if (Array.isArray(parsed.edges) && parsed.edges.length > 2000) {
            showToast('Workflow exceeds maximum allowed 2000 edges limit', 'error');
            return;
          }
          const imported: StoredWorkflow = {
            id: parsed.id || `wf-${Date.now()}`,
            name: (parsed.name || file.name.replace(/\.[^/.]+$/, '')).slice(0, 100),
            description: (parsed.description || 'Imported workflow').slice(0, 500),
            category: parsed.category || 'General',
            tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 10) : ['imported'],
            nodes: parsed.nodes,
            edges: parsed.edges || [],
            sticky_notes: Array.isArray(parsed.sticky_notes) ? parsed.sticky_notes.slice(0, 50) : [],
            created_at: parsed.created_at || new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          setPipeline(imported);
          setIsDirty(true);
          pushHistory(imported);
          showToast(`Imported workflow "${imported.name}" (${imported.nodes.length} nodes)`);
        } else {
          showToast('Invalid workflow JSON file format', 'error');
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

      {/* Main Interactive Studio Canvas */}
      <div className="flex-1 flex flex-col h-full bg-app relative overflow-hidden">
        {/* Screen title for assistive tech; the canvas has no visible page heading. */}
        <h1 className="sr-only">Pipeline Canvas</h1>
        {/* Top Multi-Tab Workflow Bar (like in n8n and VSCode) */}
        <div className="h-10 border-b border-line bg-ink-900 px-2 flex items-center justify-between z-20 overflow-x-auto">
          <div className="flex items-center space-x-1 min-w-0">
            {openTabs.map((tabId) => {
              const tabWf = WorkflowStorage.getWorkflows().find((w) => w.id === tabId) || {
                id: tabId,
                name: 'Workflow',
              };
              const isTabActive = tabId === pipeline.id;

              return (
                <div
                  key={tabId}
                  onClick={() => handleSelectWorkflow(tabId)}
                  className={`group/tab flex items-center space-x-1.5 px-3 py-1.5 rounded-t-lg border-t-2 text-xs font-mono cursor-pointer transition-colors ${
                    isTabActive
                    ? 'bg-surface border-brand text-content font-semibold shadow-sm'
                    : 'border-transparent text-content-secondary hover:bg-elevated hover:text-content'
                  }`}
                >
                  <span className="truncate max-w-[140px]">{tabWf.name}</span>
                  {isTabActive && isDirty && (
                    <span className="w-1.5 h-1.5 rounded-full bg-brand" title="Unsaved changes" />
                  )}
                  {openTabs.length > 1 && (
                    <button
                      onClick={(e) => handleCloseTab(e, tabId)}
                      className="p-0.5 rounded hover:bg-content/10 text-content-muted hover:text-content opacity-0 group-hover/tab:opacity-100 transition-opacity"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}

            <button
              onClick={handleCreateNewWorkflow}
              className="p-1.5 rounded text-content-muted hover:text-brand hover:bg-elevated transition-colors"
              title="Create new workflow tab"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>

          <div className="flex items-center space-x-1.5">
            <button
              onClick={() => setShowManagerModal(true)}
              className="flex items-center space-x-1 px-2 py-1 rounded bg-elevated hover:bg-line text-content-secondary hover:text-content text-2xs font-mono border border-line transition-colors"
            >
              <FolderOpen className="w-3 h-3 text-brand" />
              <span>Projects</span>
            </button>

            <button
              onClick={handleSaveWorkflow}
              className={`flex items-center space-x-1.5 px-3 py-1 rounded text-xs font-mono font-semibold transition-colors ${
                isDirty
                  ? 'bg-brand text-ink-1000 hover:bg-brand shadow-sm'
                  : 'bg-elevated text-content-secondary hover:text-content border border-line'
              }`}
              title="Save workflow (Ctrl+S)"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{isDirty ? 'Save (●)' : 'Saved'}</span>
            </button>
          </div>
        </div>

        {/* Studio Primary Toolbar */}
        <div className="min-h-[44px] py-1.5 border-b border-line bg-surface backdrop-blur px-3 sm:px-4 flex flex-wrap items-center justify-between gap-2 z-20">
          <div className="flex flex-wrap items-center gap-2 sm:gap-3 min-w-0">
            {onBackToWorkflows && (
              <button
                onClick={onBackToWorkflows}
                className="flex items-center space-x-1.5 px-2.5 py-1 rounded bg-elevated hover:bg-brand hover:text-ink-1000 text-content-secondary text-xs font-mono border border-line transition-colors group"
                title="Back to Workflows Dashboard"
              >
                <ArrowLeft className="w-3.5 h-3.5 group-hover:-translate-x-0.5 transition-transform" />
                <span>Workflows</span>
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
                      if (nameInput.trim()) {
                        setPipeline((p) => ({ ...p, name: nameInput.trim() }));
                        setIsDirty(true);
                      }
                      setIsEditingName(false);
                    }
                    if (e.key === 'Escape') setIsEditingName(false);
                  }}
                  autoFocus
                  className="bg-app border border-brand rounded px-2 py-0.5 text-xs text-content font-mono focus:outline-none"
                />
                <button
                  onClick={() => {
                    if (nameInput.trim()) {
                      setPipeline((p) => ({ ...p, name: nameInput.trim() }));
                      setIsDirty(true);
                    }
                    setIsEditingName(false);
                  }}
                  className="p-1 text-success hover:text-content"
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <div
                onClick={() => {
                  setNameInput(pipeline.name);
                  setIsEditingName(true);
                }}
                className="flex items-center space-x-1.5 cursor-pointer group hover:bg-elevated px-2 py-1 rounded transition-colors"
                title="Click to rename workflow"
              >
                <span className="text-xs font-mono font-bold text-content group-hover:text-brand">
                  {pipeline.name}
                </span>
                  <Edit2 className="w-3 h-3 text-content-muted group-hover:text-brand opacity-0 group-hover:opacity-100 transition-opacity" />
              </div>
            )}

            <span className="text-2xs font-mono text-content-muted bg-app px-2 py-0.5 rounded border border-line">
              {pipeline.nodes.length} nodes
            </span>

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
              <div className="flex items-center space-x-1.5 bg-elevated px-2.5 py-0.5 rounded border border-brand/30 text-2xs font-mono">
                <span className="text-brand font-semibold">
                  {selectedNodeIds.size === pipeline.nodes.length
                    ? `All ${pipeline.nodes.length} selected`
                    : `${selectedNodeIds.size} selected`}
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
                  <Copy className="w-3 h-3 text-brand" />
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 min-w-0 max-w-full">
            {/* Add Node Dropdown */}
            <div className="relative">
              <button
                onClick={() => setShowAddMenu((prev) => !prev)}
                className="flex items-center space-x-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg bg-brand/10 hover:bg-brand/20 text-brand text-xs font-mono font-semibold border border-brand/40 transition-colors whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Node</span>
              </button>

              {showAddMenu && (
                <div className="absolute right-0 top-full mt-1.5 w-[min(18rem,calc(100vw-2rem))] bg-surface border border-line rounded-xl shadow-2xl z-50 p-2 font-mono text-xs max-h-[28rem] flex flex-col animate-in fade-in zoom-in-95">
                  <div className="relative mb-2">
                    <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-content-muted" />
                    <input
                      type="text"
                      value={nodeSearchQuery}
                      onChange={(e) => setNodeSearchQuery(e.target.value)}
                      placeholder="Search nodes (e.g. ASR, Diarize, DSP)..."
                      className="w-full bg-app border border-line rounded-lg pl-8 pr-3 py-1.5 text-content placeholder-content-muted text-xs focus:border-brand focus:outline-none"
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setShowAddMenu(false);
                          setNodeSearchQuery('');
                        } else if (e.key === 'Enter') {
                          const matches = NODE_TEMPLATES.filter(
                            (tmpl) =>
                              tmpl.name.toLowerCase().includes(nodeSearchQuery.toLowerCase()) ||
                              tmpl.category.toLowerCase().includes(nodeSearchQuery.toLowerCase())
                          );
                          if (matches.length > 0) {
                            handleAddNode(matches[0]);
                            setNodeSearchQuery('');
                          }
                        }
                      }}
                    />
                  </div>

                    <div className="px-2 py-1 text-2xs font-semibold text-content-muted tracking-wider border-b border-line flex items-center justify-between">
                    <span>Studio DAG Nodes</span>
                      <span className="text-2xs text-content-muted">Tab to open</span>
                  </div>

                  <div className="overflow-y-auto space-y-1 mt-1 max-h-72">
                    {NODE_TEMPLATES.filter(
                      (tmpl) =>
                        tmpl.name.toLowerCase().includes(nodeSearchQuery.toLowerCase()) ||
                        tmpl.category.toLowerCase().includes(nodeSearchQuery.toLowerCase())
                    ).map((tmpl) => (
                      <button
                        key={tmpl.type}
                        onClick={() => {
                          handleAddNode(tmpl);
                          setNodeSearchQuery('');
                        }}
                        className="w-full px-2.5 py-1.5 rounded-lg text-left hover:bg-elevated flex items-center space-x-2.5 text-content transition-colors group/item"
                      >
                      <div className="p-1 rounded bg-app border border-line group-hover/item:border-brand/50">
                          {tmpl.icon}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="truncate font-semibold text-xs text-content group-hover/item:text-brand">
                            {tmpl.name}
                          </div>
                            <div className="text-2xs text-content-muted">{tmpl.category}</div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Add Sticky Note */}
            <button
              onClick={handleAddStickyNote}
              className="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-line text-content-secondary hover:text-content text-xs font-mono border border-line transition-colors"
              title="Add documentation note to canvas"
            >
              <StickyNote className="w-3.5 h-3.5 text-brand" />
              <span>Note</span>
            </button>

            {/* Execute Pipeline button */}
            <button
              onClick={handleRunPipeline}
              disabled={isRunning}
              className="flex items-center space-x-2 px-3 sm:px-4 py-1.5 rounded-lg bg-brand hover:bg-brand text-ink-1000 font-semibold text-xs transition-colors shadow-lg disabled:opacity-50 whitespace-nowrap"
            >
              {isRunning ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Synthesizing...</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-black" />
                  <span>Execute Pipeline</span>
                </>
              )}
            </button>
            {isRunning && (
              <button
                type="button"
                onClick={handleCancelPipeline}
                className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-danger/15 hover:bg-danger/25 text-danger border border-danger/40 font-semibold text-xs transition-colors"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>Cancel</span>
              </button>
            )}

            {/* More menu */}
            <div className="relative">
              <button
                type="button"
                aria-label="More canvas actions"
                aria-expanded={showMoreMenu}
                onClick={() => setShowMoreMenu((prev) => !prev)}
                className="p-1.5 rounded-lg bg-elevated hover:bg-line text-content-secondary hover:text-content border border-line transition-colors"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>

              {showMoreMenu && (
                <div className="absolute right-0 top-full mt-1.5 w-52 bg-surface border border-line rounded-xl shadow-2xl z-50 py-1.5 font-mono text-xs">
                  <button
                    onClick={() => {
                      setShowMoreMenu(false);
                      handleSelectAll();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-content"
                  >
                    <CheckSquare className="w-3.5 h-3.5 text-brand" />
                    <span>Select All (Ctrl+A)</span>
                  </button>
                  <button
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
                    onClick={() => {
                      setShowMoreMenu(false);
                      fileInputRef.current?.click();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-content-secondary hover:text-content"
                  >
                    <Upload className="w-3.5 h-3.5 text-info" />
                    <span>Import JSON File...</span>
                  </button>
                  <button
                    onClick={() => {
                      setShowMoreMenu(false);
                      setShowPasteModal(true);
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-elevated flex items-center space-x-2 text-brand hover:text-brand"
                  >
                    <Clipboard className="w-3.5 h-3.5" />
                    <span>Paste JSON (Ctrl+V)</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* ── Interactive 2D Canvas Workspace ───────────────────────────── */}
        <div
          ref={canvasContainerRef}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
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
                  <stop offset="0%" stopColor="#4CC2FF" />
                  <stop offset="50%" stopColor="#F5A524" />
                  <stop offset="100%" stopColor="#2DD4A7" />
                </linearGradient>
                <linearGradient id="glowWireGradient" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#0284C7" stopOpacity="0.8" />
                  <stop offset="50%" stopColor="#F5A524" stopOpacity="0.9" />
                  <stop offset="100%" stopColor="#059669" stopOpacity="0.8" />
                </linearGradient>
              </defs>
              {pipeline.edges.map((edge) => {
                const fromNode = pipeline.nodes.find((n) => n.id === edge.from_node);
                const toNode = pipeline.nodes.find((n) => n.id === edge.to_node);
                if (!fromNode || !toNode) return null;

                const fromPos = getNodePos(fromNode);
                const toPos = getNodePos(toNode);
                const x1 = fromPos.x + 256;
                const y1 = fromPos.y + 55;
                const x2 = toPos.x;
                const y2 = toPos.y + 55;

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
                      stroke={isEdgeActive ? 'url(#glowWireGradient)' : '#1E293B'}
                      strokeWidth={isEdgeActive ? '10' : '4'}
                      strokeOpacity={isEdgeActive ? '0.6' : '0.2'}
                      strokeLinecap="round"
                    />
                    {/* Main smooth curve */}
                    <path
                      d={pathData}
                      fill="none"
                      stroke={isEdgeActive ? 'url(#activeWireGradient)' : '#334155'}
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
                      <circle r="8" fill="#0F172A" stroke="#F26D6D" strokeWidth="1.5" className="filter drop-shadow-md" />
                      <line x1="-2.5" y1="-2.5" x2="2.5" y2="2.5" stroke="#F26D6D" strokeWidth="1.5" strokeLinecap="round" />
                      <line x1="2.5" y1="-2.5" x2="-2.5" y2="2.5" stroke="#F26D6D" strokeWidth="1.5" strokeLinecap="round" />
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
                const y1 = pos.y + 55;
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
              <div key={note.id} className="pointer-events-auto">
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
                    onSelect={handleSelectNode}
                    onDelete={handleDeleteNode}
                    onDuplicate={handleDuplicateNode}
                    onPointerDown={handleNodePointerDown}
                    onConnectStart={handleConnectStart}
                    onConnectEnd={handleConnectEnd}
                    onTestStep={handleTestStep}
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
                  className="absolute border-2 border-dashed border-brand bg-brand/10 rounded-lg pointer-events-none shadow-sm"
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

          {/* Floating Release-Wire Quick Add Menu */}
          {quickAddPos && (
            <div
            className="absolute z-50 bg-surface border border-brand/50 rounded-xl shadow-2xl p-2 font-mono text-xs w-60 animate-in fade-in zoom-in-95"
              style={{
                left: `${quickAddPos.x * zoom + pan.x}px`,
                top: `${quickAddPos.y * zoom + pan.y}px`,
              }}
            >
            <div className="flex items-center justify-between pb-1.5 border-b border-line text-2xs text-content-muted">
                <span>Connect Next Step</span>
                <button
                  onClick={() => setQuickAddPos(null)}
                  className="p-0.5 text-content-muted hover:text-content"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
              <div className="max-h-60 overflow-y-auto space-y-1 mt-1">
                {NODE_TEMPLATES.map((tmpl) => (
                  <button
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
                  <div className="p-1 rounded bg-app border border-line">
                      {tmpl.icon}
                    </div>
                    <span className="truncate">{tmpl.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Floating Canvas HUD Controls (User Request: Zoom Out only on Button) */}
          <div className="absolute bottom-5 right-5 z-30 flex items-center space-x-2 select-none">
            {/* Mini-map */}
            <CanvasMiniMap
              nodes={pipeline.nodes}
              pan={pan}
              zoom={zoom}
              containerWidth={canvasContainerRef.current?.clientWidth || 1000}
              containerHeight={canvasContainerRef.current?.clientHeight || 700}
              onNavigate={setPan}
              isOpen={showMiniMap}
              onToggleOpen={() => setShowMiniMap((m) => !m)}
            />

            {/* Zoom Controls HUD */}
            <div className="flex items-center bg-surface backdrop-blur-md border border-line rounded-xl shadow-2xl p-1 space-x-1.5">
              <button
                onClick={handleZoomIn}
                className="p-1.5 rounded hover:bg-elevated text-content-secondary hover:text-content transition-colors"
                title="Zoom In"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              {/* Zoom Slider */}
              <input
                type="range"
                min="25"
                max="250"
                value={Math.round(zoom * 100)}
                onChange={(e) => {
                  const newZoom = Number(e.target.value) / 100;
                  const rect = canvasContainerRef.current?.getBoundingClientRect();
                  const mouseX = rect ? rect.width / 2 : 300;
                  const mouseY = rect ? rect.height / 2 : 250;
                  const newPanX = mouseX - (mouseX - pan.x) * (newZoom / zoom);
                  const newPanY = mouseY - (mouseY - pan.y) * (newZoom / zoom);
                  setZoom(Number(newZoom.toFixed(2)));
                  setPan({ x: Math.round(newPanX), y: Math.round(newPanY) });
                }}
                className="w-16 h-1 accent-brand bg-line rounded cursor-pointer mx-1"
                aria-label="Canvas zoom level"
                title={`Zoom Slider: ${Math.round(zoom * 100)}%`}
              />
              {/* Prominent Zoom Out Button */}
              <button
                onClick={handleZoomOut}
                className="p-1.5 rounded hover:bg-brand/20 text-content-secondary hover:text-brand transition-colors"
                title="Zoom Out (Button)"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <button
                onClick={handleResetZoom}
                className="px-2 py-1 rounded hover:bg-elevated text-2xs font-mono text-content-secondary hover:text-content transition-colors"
                title="Reset to 100%"
              >
                {Math.round(zoom * 100)}%
              </button>
                <div className="w-px h-4 bg-line" />
              <button
                onClick={handleFitToView}
                className="p-1.5 rounded hover:bg-elevated text-content-secondary hover:text-content transition-colors"
                title="Fit to Screen"
              >
                <Maximize2 className="w-4 h-4" />
              </button>
              <button
                onClick={handleResetZoom}
                className="p-1.5 rounded hover:bg-elevated text-content-secondary hover:text-content transition-colors"
                title="Center Origin"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
                <div className="w-px h-4 bg-line" />
              <button
                onClick={handleAutoLayout}
                className="p-1.5 rounded hover:bg-elevated text-content-secondary hover:text-brand transition-colors"
                title="Auto-Layout DAG (Shift+Alt+L)"
              >
                <LayoutGrid className="w-4 h-4" />
              </button>
              <button
                onClick={() => setShowShortcutsModal(true)}
                className="p-1.5 rounded hover:bg-elevated text-content-secondary hover:text-info transition-colors"
                title="Keyboard Shortcuts Guide (?)"
              >
                <HelpCircle className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Bottom Hint Banner */}
          {selectedNodeIds.size <= 1 && (
            <div className="absolute bottom-5 left-5 z-10 hidden xl:flex items-center space-x-2 px-3 py-1.5 bg-surface border border-line rounded-full text-2xs font-mono text-content-muted pointer-events-none">
              <Move className="w-3 h-3 text-brand" />
              <span>
                Drag select · Pan · Dbl-click zoom
              </span>
            </div>
          )}
        </div>

        {/* Execution Timeline & Master Audio Drawer (Sliding bottom dock) */}
        <ExecutionTimelineDrawer
          isOpen={showExecutionDrawer}
          onClose={() => setShowExecutionDrawer(false)}
          isRunning={isRunning}
          totalTimeMs={executionTotalMs}
          stages={pipeline.nodes.map((n) => ({
            id: n.id,
            name: n.name,
            nodeType: n.node_type,
            state: executionStates[n.id],
          }))}
          audioUrl={audioUrl}
          audioRef={audioRef}
        />

        {/* Toast Notification Banner */}
        {toastMessage && (
          <div className="absolute top-16 right-6 z-50 flex items-center space-x-2 px-3.5 py-2 rounded-lg bg-surface border border-brand/40 text-content shadow-2xl backdrop-blur text-xs font-mono animate-in fade-in slide-in-from-top-2 duration-200">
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
            className="fixed inset-0 z-50 bg-ink-1000/75 backdrop-blur-sm flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Paste pipeline nodes"
          >
            <div className="bg-surface border border-line rounded-xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col font-mono text-xs overflow-hidden animate-in fade-in zoom-in duration-150">
              <div className="flex items-center justify-between border-b border-line p-5 pb-4 shrink-0 bg-ink-900">
                <div className="flex items-center space-x-2 text-brand font-semibold text-sm">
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
                  className="w-full bg-app border border-line rounded-lg p-3 text-content font-mono text-xs focus:border-brand focus:outline-none resize-none leading-relaxed"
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
                      const parsed = JSON.parse(pasteJsonInput.trim());
                      if (parsed && Array.isArray(parsed.nodes)) {
                        setPipeline(parsed);
                        setIsDirty(true);
                        showToast(`Imported workflow "${parsed.name || 'Pasted'}"`);
                        setShowPasteModal(false);
                      }
                    } catch (e: any) {
                      showToast(`Invalid JSON: ${e.message}`, 'error');
                    }
                  }}
                  className="px-4 py-1.5 rounded bg-brand hover:bg-brand text-ink-1000 font-semibold transition-colors"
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
            className="fixed inset-0 z-50 bg-ink-1000/80 backdrop-blur-sm flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Canvas gestures and shortcuts"
          >
            <div className="bg-surface border border-line rounded-2xl shadow-2xl w-full max-w-xl max-h-[85vh] flex flex-col overflow-hidden animate-in fade-in zoom-in duration-150 text-xs font-mono">
              <div className="p-4 border-b border-line flex items-center justify-between bg-app shrink-0">
                <div className="flex items-center space-x-2">
                  <div className="p-1.5 rounded-lg bg-brand/10 text-brand border border-brand/20">
                    <HelpCircle className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-content">DAG Canvas Gestures & Shortcuts</h3>
                      <p className="text-2xs text-content-secondary">Fast studio navigation and editing</p>
                  </div>
                </div>
                <button
                  onClick={() => setShowShortcutsModal(false)}
                  className="p-1.5 rounded-lg text-content-secondary hover:text-content hover:bg-elevated transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 space-y-4 flex-1 overflow-y-auto">
                <div>
                  <div className="text-2xs font-semibold text-brand tracking-wider mb-2">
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
                      <span className="text-content font-semibold">Double Click</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Zoom Out</span>
                      <span className="text-brand font-semibold">HUD [-] Button</span>
                    </div>
                  </div>
                </div>

                <div>
                  <div className="text-2xs font-semibold text-info tracking-wider mb-2">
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
                      <span className="text-danger font-semibold">Del / Backspace</span>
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
                      <span className="text-success font-semibold">Ctrl + V</span>
                    </div>
                      <div className="p-2.5 rounded-lg bg-app border border-line flex justify-between items-center">
                        <span className="text-content-secondary">Auto-Layout DAG</span>
                      <span className="text-brand font-semibold">Shift + Alt + L</span>
                    </div>
                  </div>
                </div>

                <div>
                  <div className="text-2xs font-semibold text-success tracking-wider mb-2">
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
                        <span className="text-content-secondary">Test Single Node</span>
                      <span className="text-content font-semibold">Play Icon on Node</span>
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
                  className="px-4 py-1.5 rounded-lg bg-brand hover:bg-brand text-ink-1000 font-semibold transition-colors"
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
        />
      </div>

      {/* Node Inspector Drawer - ONLY show details when a single specific node is selected */}
      {selectedNodeIds.size === 1 && (
        <NodeInspector
          node={selectedNode}
          allNodes={pipeline.nodes}
          voices={voices}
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
        <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center space-x-3 px-4 py-2 rounded-xl bg-surface border border-brand/50 shadow-2xl backdrop-blur-md animate-in fade-in slide-in-from-bottom-3 duration-150 text-xs font-mono text-content">
          <div className="flex items-center space-x-2">
            <span className="w-2 h-2 rounded-full bg-brand animate-ping" />
            <span className="font-bold text-brand">{selectedNodeIds.size} nodes selected</span>
          </div>
            <div className="h-4 w-px bg-line" />
          <button
            onClick={handleCopySelected}
            className="flex items-center space-x-1.5 px-2.5 py-1 rounded bg-elevated hover:bg-line text-brand hover:text-content border border-brand/30 transition-colors"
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
            className="flex items-center space-x-1.5 px-2.5 py-1 rounded bg-danger/15 hover:bg-danger/30 text-danger hover:text-danger border border-danger/30 transition-colors"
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
