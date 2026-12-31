import { NodeType, PipelineDefinition, PipelineEdge, PipelineNode } from '../types';
import { api } from './api';
import {
  MAX_IMPORTED_EDGES,
  MAX_IMPORTED_NODES,
  MAX_STICKY_NOTES,
  makeLocalId,
} from '../utils/workflowLimits.ts';

export interface StickyNoteData {
  id: string;
  title: string;
  content: string;
  color: 'amber' | 'sky' | 'emerald' | 'purple' | 'rose';
  position: { x: number; y: number };
  width?: number;
  height?: number;
}

export interface StoredWorkflow extends PipelineDefinition {
  tags?: string[];
  category?: 'Podcast' | 'Dialogue' | 'Comms' | 'Video Dubbing' | 'General';
  sticky_notes?: StickyNoteData[];
  is_active?: boolean;
  /** Server-assigned UUID once this workflow is saved to `/v1/pipelines`. */
  server_id?: string;
}

export interface WorkflowPushResult {
  workflow: StoredWorkflow;
  synced: boolean;
  error?: string;
}

export interface WorkflowSyncResult {
  synced: number;
  pushed: number;
  failed: number;
  error?: string;
}

const STORAGE_KEY = 'voxforge_workflows_v2';
const ACTIVE_ID_KEY = 'voxforge_active_workflow_id';
const OPEN_TABS_KEY = 'voxforge_open_tabs_v2';
const SYNC_PUSH_CONCURRENCY = 4;
const pushInFlight = new Map<string, Promise<WorkflowPushResult>>();
let syncInFlight: Promise<WorkflowSyncResult> | null = null;

const WORKFLOW_CATEGORIES: ReadonlySet<string> = new Set([
  'Podcast',
  'Dialogue',
  'Comms',
  'Video Dubbing',
  'General',
]);

const SUPPORTED_NODE_TYPES: ReadonlySet<string> = new Set<NodeType>([
  'text_input',
  'character_voice',
  'speaker_parser',
  'voice_assigner',
  'synthesizer',
  'audio_filter',
  'audio_merge',
  'output_sink',
  'asr_transcriber',
  'diarization',
  'document_chunker',
  'audio_time_stretch',
  'audio_mux',
  'watermark',
  'voice_conversion',
]);

const STICKY_COLORS: ReadonlySet<string> = new Set([
  'amber',
  'sky',
  'emerald',
  'purple',
  'rose',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteOr(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function normalizeWorkflowCategory(raw: unknown): NonNullable<StoredWorkflow['category']> {
  if (typeof raw !== 'string') return 'General';
  const trimmed = raw.trim();
  if (trimmed === 'Radio') return 'Comms';
  return WORKFLOW_CATEGORIES.has(trimmed)
    ? (trimmed as NonNullable<StoredWorkflow['category']>)
    : 'General';
}

function sanitizeServerStickyNotes(raw: unknown): StickyNoteData[] {
  if (!Array.isArray(raw)) return [];
  const notes: StickyNoteData[] = [];
  const usedIds = new Set<string>();
  raw.slice(0, MAX_STICKY_NOTES).forEach((entry, idx) => {
    if (!isRecord(entry)) return;
    const rawId = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : '';
    const id = rawId && !usedIds.has(rawId) ? rawId : makeLocalId('note');
    usedIds.add(id);
    const pos = isRecord(entry.position) ? entry.position : null;
    const color =
      typeof entry.color === 'string' && STICKY_COLORS.has(entry.color)
        ? (entry.color as StickyNoteData['color'])
        : 'amber';
    const note: StickyNoteData = {
      id,
      title:
        typeof entry.title === 'string' && entry.title.trim()
          ? entry.title.trim().slice(0, 120)
          : 'Workflow Note',
      content: typeof entry.content === 'string' ? entry.content.slice(0, 4000) : '',
      color,
      position: {
        x: finiteOr(pos?.x, 80 + idx * 40),
        y: finiteOr(pos?.y, 320 + idx * 40),
      },
    };
    if (Number.isFinite(Number(entry.width))) {
      note.width = Math.min(600, Math.max(180, Math.round(Number(entry.width))));
    }
    if (Number.isFinite(Number(entry.height))) {
      note.height = Math.min(800, Math.max(120, Math.round(Number(entry.height))));
    }
    notes.push(note);
  });
  return notes;
}

function buildServerPayload(workflow: StoredWorkflow): PipelineDefinition {
  return {
    id: workflow.server_id || workflow.id,
    name: workflow.name.trim(),
    ...(workflow.description ? { description: workflow.description } : {}),
    ...(workflow.category ? { category: workflow.category } : {}),
    tags: Array.isArray(workflow.tags) ? workflow.tags : [],
    sticky_notes: Array.isArray(workflow.sticky_notes) ? workflow.sticky_notes : [],
    nodes: workflow.nodes.map((node) => ({
      id: node.id,
      name: node.name,
      node_type: node.node_type,
      params: node.params ?? {},
      ...(node.position ? { position: node.position } : {}),
    })),
    edges: workflow.edges.map((edge) => ({
      id: edge.id,
      from_node: edge.from_node,
      to_node: edge.to_node,
      ...(edge.from_port ? { from_port: edge.from_port } : {}),
      ...(edge.to_port ? { to_port: edge.to_port } : {}),
    })),
    created_at: workflow.created_at,
    updated_at: workflow.updated_at,
  };
}

function convertServerPipeline(
  pipeline: PipelineDefinition,
  localId: string,
  existing?: StoredWorkflow
): StoredWorkflow | null {
  if (!isRecord(pipeline) || typeof pipeline.id !== 'string' || !pipeline.id.trim()) return null;
  const rawNodes = Array.isArray(pipeline.nodes) ? pipeline.nodes : [];
  if (rawNodes.length === 0) return null;

  const localDisabled = new Map<string, boolean>();
  existing?.nodes.forEach((node) => {
    if (node.disabled) localDisabled.set(node.id, true);
  });

  const nodes: PipelineNode[] = [];
  const usedNodeIds = new Set<string>();
  rawNodes.slice(0, MAX_IMPORTED_NODES).forEach((raw, idx) => {
    if (!isRecord(raw)) return;
    const nodeType = raw.node_type;
    if (typeof nodeType !== 'string' || !SUPPORTED_NODE_TYPES.has(nodeType)) return;
    const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    if (!rawId || usedNodeIds.has(rawId)) return;
    usedNodeIds.add(rawId);
    const pos = isRecord(raw.position) ? raw.position : null;
    const node: PipelineNode = {
      id: rawId,
      name:
        typeof raw.name === 'string' && raw.name.trim()
          ? raw.name.trim().slice(0, 120)
          : nodeType.replace(/_/g, ' '),
      node_type: nodeType as NodeType,
      params: isRecord(raw.params) ? raw.params : {},
      position: {
        x: finiteOr(pos?.x, 80 + (idx % 5) * 300),
        y: finiteOr(pos?.y, 120 + Math.floor(idx / 5) * 180),
      },
    };
    if (localDisabled.get(node.id)) node.disabled = true;
    nodes.push(node);
  });
  if (nodes.length === 0) return null;

  const rawEdges = Array.isArray(pipeline.edges) ? pipeline.edges : [];
  const edges: PipelineEdge[] = [];
  const usedEdgeIds = new Set<string>();
  const seenPairs = new Set<string>();
  rawEdges.slice(0, MAX_IMPORTED_EDGES).forEach((raw) => {
    if (!isRecord(raw)) return;
    if (typeof raw.from_node !== 'string' || typeof raw.to_node !== 'string') return;
    if (!usedNodeIds.has(raw.from_node) || !usedNodeIds.has(raw.to_node)) return;
    if (raw.from_node === raw.to_node) return;
    const pairKey = `${raw.from_node}->${raw.to_node}`;
    if (seenPairs.has(pairKey)) return;
    seenPairs.add(pairKey);
    const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    const id = rawId && !usedEdgeIds.has(rawId) ? rawId : makeLocalId('edge');
    usedEdgeIds.add(id);
    const edge: PipelineEdge = {
      id,
      from_node: raw.from_node,
      to_node: raw.to_node,
    };
    if (typeof raw.from_port === 'string') edge.from_port = raw.from_port;
    if (typeof raw.to_port === 'string') edge.to_port = raw.to_port;
    edges.push(edge);
  });

  const now = new Date().toISOString();
  const rawTags = Array.isArray(pipeline.tags) ? pipeline.tags : [];
  const seenTags = new Set<string>();
  const tags = rawTags
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim().slice(0, 40))
    .filter((tag) => {
      if (!tag) return false;
      const key = tag.toLowerCase();
      if (seenTags.has(key)) return false;
      seenTags.add(key);
      return true;
    })
    .slice(0, 20);

  return {
    id: localId,
    server_id: pipeline.id,
    name:
      typeof pipeline.name === 'string' && pipeline.name.trim()
        ? pipeline.name.trim().slice(0, 200)
        : existing?.name || 'Untitled Workflow',
    ...(typeof pipeline.description === 'string' && pipeline.description.trim()
      ? { description: pipeline.description.trim().slice(0, 4000) }
      : {}),
    category: normalizeWorkflowCategory(pipeline.category ?? existing?.category),
    tags: tags.length > 0 ? tags : existing?.tags ?? [],
    nodes,
    edges,
    sticky_notes: sanitizeServerStickyNotes(pipeline.sticky_notes),
    created_at:
      typeof pipeline.created_at === 'string' && pipeline.created_at.trim()
        ? pipeline.created_at
        : existing?.created_at || now,
    updated_at:
      typeof pipeline.updated_at === 'string' && pipeline.updated_at.trim()
        ? pipeline.updated_at
        : now,
  };
}

function makeStorageId(prefix: string): string {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${randomPart}`;
}

const DEFAULT_PRESETS: StoredWorkflow[] = [
  {
    id: 'preset-narrative',
    name: 'Narrative Dialogue Pipeline',
    category: 'Dialogue',
    tags: ['fiction', 'dialogue', 'audiobook'],
    nodes: [
      {
        id: 'node-1',
        name: 'Input Script',
        node_type: 'text_input',
        params: {
          text: "Captain: We have cleared asteroid belt alpha.\nNav: Coordinates aligned, sir.",
        },
        position: { x: 60, y: 120 },
      },
      {
        id: 'node-2',
        name: 'Speaker Parser',
        node_type: 'speaker_parser',
        params: {},
        position: { x: 380, y: 120 },
      },
      {
        id: 'node-3',
        name: 'Voice Allocation',
        node_type: 'voice_assigner',
        params: {
          default_voice: 'en-US-AriaNeural',
          speaker_map: {
            Captain: 'en-US-GuyNeural',
            Nav: 'en-US-AriaNeural',
          },
        },
        position: { x: 700, y: 120 },
      },
      {
        id: 'node-4',
        name: 'Speech Synthesizer',
        node_type: 'synthesizer',
        params: {},
        position: { x: 1020, y: 120 },
      },
      {
        id: 'node-5',
        name: 'Audio Merge',
        node_type: 'audio_merge',
        params: { pause_ms: 180 },
        position: { x: 1340, y: 120 },
      },
      {
        id: 'node-6',
        name: 'Master Output',
        node_type: 'output_sink',
        params: {},
        position: { x: 1660, y: 120 },
      },
    ],
    edges: [
      { id: 'e1', from_node: 'node-1', to_node: 'node-2' },
      { id: 'e2', from_node: 'node-2', to_node: 'node-3' },
      { id: 'e3', from_node: 'node-3', to_node: 'node-4' },
      { id: 'e4', from_node: 'node-4', to_node: 'node-5' },
      { id: 'e5', from_node: 'node-5', to_node: 'node-6' },
    ],
    sticky_notes: [
      {
        id: 'sn-1',
        title: 'Dialogue Flow',
        content: 'Parses speaker names automatically and joins speech segments with a short pause.',
        color: 'sky',
        position: { x: 60, y: 320 },
        width: 280,
      },
    ],
    created_at: new Date('2026-01-01').toISOString(),
    updated_at: new Date().toISOString(),
  },
  {
    id: 'preset-podcast',
    name: 'Multi-Speaker Podcast',
    category: 'Podcast',
    tags: ['podcast', 'interview', 'mastering'],
    nodes: [
      {
        id: 'p-1',
        name: 'Podcast Interview Script',
        node_type: 'text_input',
        params: {
          text: "Host: Welcome back to Quantum Wave! Today we dive into multi-voice neural speech synthesis in high-concurrency environments.\nGuest: Thanks for having me, Alex! Combining distinct voices on a single directed canvas is a massive leap for studio production.\nHost: Absolutely. With natural inter-speaker pauses and dynamic audio mastering, creators can build full podcast episodes in seconds.",
        },
        position: { x: 60, y: 120 },
      },
      {
        id: 'p-2',
        name: 'Speaker Script Parser',
        node_type: 'speaker_parser',
        params: {},
        position: { x: 380, y: 120 },
      },
      {
        id: 'p-3',
        name: 'Podcast Voice Assigner',
        node_type: 'voice_assigner',
        params: {
          default_voice: 'en-US-JennyNeural',
          speaker_map: {
            Host: 'en-US-JennyNeural',
            Guest: 'en-US-GuyNeural',
          },
        },
        position: { x: 700, y: 120 },
      },
      {
        id: 'p-4',
        name: 'Neural Synthesizer',
        node_type: 'synthesizer',
        params: { speed: 1.0, pitch: 0.0 },
        position: { x: 1020, y: 120 },
      },
      {
        id: 'p-5',
        name: 'Studio DSP Mastering',
        node_type: 'audio_filter',
        params: {
          normalize_peak: 0.95,
          silence_trim: { threshold_dbfs: -45, padding_ms: 30 },
          eq: { low_gain_db: 1.5, mid_gain_db: 2.0, high_gain_db: 1.5 },
          compressor: {
            threshold_dbfs: -16.0,
            ratio: 3.0,
            attack_ms: 15,
            release_ms: 100,
            makeup_gain_db: 2.0,
          },
          limiter: { ceiling_dbfs: -0.5 },
        },
        position: { x: 1340, y: 120 },
      },
      {
        id: 'p-6',
        name: 'Master Audio Merge',
        node_type: 'audio_merge',
        params: { pause_ms: 160 },
        position: { x: 1660, y: 120 },
      },
      {
        id: 'p-7',
        name: 'Broadcast Master Sink',
        node_type: 'output_sink',
        params: {},
        position: { x: 1980, y: 120 },
      },
    ],
    edges: [
      { id: 'pe1', from_node: 'p-1', to_node: 'p-2' },
      { id: 'pe2', from_node: 'p-2', to_node: 'p-3' },
      { id: 'pe3', from_node: 'p-3', to_node: 'p-4' },
      { id: 'pe4', from_node: 'p-4', to_node: 'p-5' },
      { id: 'pe5', from_node: 'p-5', to_node: 'p-6' },
      { id: 'pe6', from_node: 'p-6', to_node: 'p-7' },
    ],
    sticky_notes: [
      {
        id: 'sn-2',
        title: 'Studio Mastering Node',
        content: 'Applies parametric EQ, multi-band compression and true-peak brickwall limiting before final audio merge.',
        color: 'emerald',
        position: { x: 1340, y: 320 },
        width: 300,
      },
    ],
    created_at: new Date('2026-01-01').toISOString(),
    updated_at: new Date().toISOString(),
  },
  {
    id: 'preset-character-dialogue',
    name: 'Multi-Character Voice Pipeline',
    category: 'Dialogue',
    tags: ['gaming', 'animation', 'character'],
    nodes: [
      {
        id: 'char-1',
        name: 'Captain Miller',
        node_type: 'character_voice',
        params: {
          character_name: 'Captain Miller',
          voice_id: 'en-US-GuyNeural',
          text: 'All flight decks, initiate pre-burn diagnostics. We break orbit in forty seconds.',
          speed: 0.98,
          pitch: 0,
        },
        position: { x: 60, y: 60 },
      },
      {
        id: 'char-2',
        name: 'Science Officer Nova',
        node_type: 'character_voice',
        params: {
          character_name: 'Science Officer Nova',
          voice_id: 'en-US-AriaNeural',
          text: 'Telemetry confirmed, Captain. Gravitational sensors are nominal and corridor is clear.',
          speed: 1.05,
          pitch: 1,
        },
        position: { x: 60, y: 260 },
      },
      {
        id: 'char-3',
        name: 'AI Co-pilot Vector',
        node_type: 'character_voice',
        params: {
          character_name: 'AI Co-pilot Vector',
          voice_id: 'en-US-JennyNeural',
          text: 'Neural jump drive primed. Synchronizing audio channels to master broadcast.',
          speed: 1.1,
          pitch: 2,
        },
        position: { x: 60, y: 460 },
      },
      {
        id: 'char-synth',
        name: 'Neural Synthesizer',
        node_type: 'synthesizer',
        params: { speed: 1.0, pitch: 0.0 },
        position: { x: 420, y: 260 },
      },
      {
        id: 'char-filter',
        name: 'Studio DSP Mastering',
        node_type: 'audio_filter',
        params: {
          normalize_peak: 0.95,
          silence_trim: { threshold_dbfs: -45, padding_ms: 30 },
          eq: { low_gain_db: 1.0, mid_gain_db: 0.5, high_gain_db: 2.0 },
          compressor: {
            threshold_dbfs: -16.0,
            ratio: 3.0,
            attack_ms: 15,
            release_ms: 100,
            makeup_gain_db: 2.0,
          },
          limiter: { ceiling_dbfs: -0.5 },
        },
        position: { x: 740, y: 260 },
      },
      {
        id: 'char-merge',
        name: 'Audio Merge',
        node_type: 'audio_merge',
        params: { pause_ms: 220 },
        position: { x: 1060, y: 260 },
      },
      {
        id: 'char-sink',
        name: 'Master Broadcast Sink',
        node_type: 'output_sink',
        params: {},
        position: { x: 1380, y: 260 },
      },
    ],
    edges: [
      { id: 'che-1', from_node: 'char-1', to_node: 'char-synth' },
      { id: 'che-2', from_node: 'char-2', to_node: 'char-synth' },
      { id: 'che-3', from_node: 'char-3', to_node: 'char-synth' },
      { id: 'che-4', from_node: 'char-synth', to_node: 'char-filter' },
      { id: 'che-5', from_node: 'char-filter', to_node: 'char-merge' },
      { id: 'che-6', from_node: 'char-merge', to_node: 'char-sink' },
    ],
    sticky_notes: [
      {
        id: 'sn-3',
        title: 'Voice Character Cast',
        content: 'Individual character lines converge into the neural synthesizer and dynamic DSP chain.',
        color: 'purple',
        position: { x: 60, y: 640 },
        width: 320,
      },
    ],
    created_at: new Date('2026-01-01').toISOString(),
    updated_at: new Date().toISOString(),
  },
  {
    id: 'preset-dubbing',
    name: 'Dubbing Script Pipeline',
    category: 'Video Dubbing',
    tags: ['dubbing', 'asr', 'time-stretch'],
    nodes: [
      {
        id: 'dub-1',
        name: 'Script / Transcript Input',
        node_type: 'text_input',
        params: {
          text: 'Narrator: Welcome to this dubbed studio scene.\nGuest: Timing and vocal tone are synchronized automatically.',
        },
        position: { x: 60, y: 120 },
      },
      {
        id: 'dub-2',
        name: 'ASR Transcriber',
        node_type: 'asr_transcriber',
        params: { model: 'whisper-base', word_timestamps: true },
        position: { x: 380, y: 120 },
      },
      {
        id: 'dub-3',
        name: 'Speaker Label Rotation',
        node_type: 'diarization',
        params: { max_speakers: 2, speaker_prefix: 'Speaker' },
        position: { x: 700, y: 120 },
      },
      {
        id: 'dub-4',
        name: 'Voice Profile Assigner',
        node_type: 'voice_assigner',
        params: {
          default_voice: 'en-US-AriaNeural',
          speaker_map: { Narrator: 'en-US-AriaNeural', Guest: 'en-US-GuyNeural' },
        },
        position: { x: 1020, y: 120 },
      },
      {
        id: 'dub-5',
        name: 'Neural Synthesizer',
        node_type: 'synthesizer',
        params: { speed: 1.0, pitch: 0.0 },
        position: { x: 1340, y: 120 },
      },
      {
        id: 'dub-6',
        name: 'Audio Time Stretch',
        node_type: 'audio_time_stretch',
        params: { stretch_ratio: 1.0 },
        position: { x: 1660, y: 120 },
      },
      {
        id: 'dub-7',
        name: 'Background Audio Mixer',
        node_type: 'audio_mux',
        params: { voice_volume: 1.0, background_volume: 0.15, ducking: true },
        position: { x: 1980, y: 120 },
      },
      {
        id: 'dub-8',
        name: 'Master Dub Sink',
        node_type: 'output_sink',
        params: {},
        position: { x: 2300, y: 120 },
      },
    ],
    edges: [
      { id: 'de1', from_node: 'dub-1', to_node: 'dub-2' },
      { id: 'de2', from_node: 'dub-2', to_node: 'dub-3' },
      { id: 'de3', from_node: 'dub-3', to_node: 'dub-4' },
      { id: 'de4', from_node: 'dub-4', to_node: 'dub-5' },
      { id: 'de5', from_node: 'dub-5', to_node: 'dub-6' },
      { id: 'de6', from_node: 'dub-6', to_node: 'dub-7' },
      { id: 'de7', from_node: 'dub-7', to_node: 'dub-8' },
    ],
    sticky_notes: [],
    created_at: new Date('2026-01-01').toISOString(),
    updated_at: new Date().toISOString(),
  },
];

/** Deep-clones preset entries so callers can never mutate the module constant. */
function clonePresets(presets: StoredWorkflow[] = DEFAULT_PRESETS): StoredWorkflow[] {
  return JSON.parse(JSON.stringify(presets)) as StoredWorkflow[];
}

export class WorkflowStorage {
  static getWorkflows(): StoredWorkflow[] {
    if (typeof window === 'undefined') return clonePresets();
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        const seeded = clonePresets();
        this.saveWorkflows(seeded);
        return seeded;
      }
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Presets are seeded exactly once. Re-adding "missing" defaults on every
        // read resurrected workflows the user explicitly deleted.
        return parsed;
      }
      return clonePresets();
    } catch (e) {
      console.error('Failed reading workflows from localStorage', e);
      return clonePresets();
    }
  }

  static saveWorkflows(workflows: StoredWorkflow[]) {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(workflows));
    } catch (e) {
      console.error('Failed saving workflows to localStorage', e);
    }
  }

  static getActiveWorkflowId(): string {
    if (typeof window === 'undefined') return DEFAULT_PRESETS[0].id;
    try {
      return localStorage.getItem(ACTIVE_ID_KEY) || DEFAULT_PRESETS[0].id;
    } catch (e) {
      console.error('Failed reading active workflow id', e);
      return DEFAULT_PRESETS[0].id;
    }
  }

  static setActiveWorkflowId(id: string) {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(ACTIVE_ID_KEY, id);
    } catch (e) {
      console.error('Failed persisting active workflow id', e);
    }
    this.addOpenTab(id);
  }

  static getActiveWorkflow(): StoredWorkflow {
    const list = this.getWorkflows();
    const activeId = this.getActiveWorkflowId();
    return list.find((w) => w.id === activeId) || list[0] || clonePresets()[0];
  }

  static saveWorkflow(workflow: StoredWorkflow): StoredWorkflow {
    const list = this.getWorkflows();
    const updated = {
      ...workflow,
      updated_at: new Date().toISOString(),
    };
    const index = list.findIndex((w) => w.id === workflow.id);
    if (index >= 0) {
      list[index] = updated;
    } else {
      list.unshift(updated);
    }
    this.saveWorkflows(list);
    return updated;
  }

  /**
   * Persist a workflow to the server pipeline library. Concurrent calls for the
   * same local workflow share one request so a double-clicked Run/Save cannot
   * mint duplicate server records for an unlinked workflow.
   */
  static async pushWorkflow(workflow: StoredWorkflow): Promise<WorkflowPushResult> {
    const inFlight = pushInFlight.get(workflow.id);
    if (inFlight) return inFlight;
    const pending = this.pushWorkflowInner(workflow);
    pushInFlight.set(workflow.id, pending);
    try {
      return await pending;
    } finally {
      if (pushInFlight.get(workflow.id) === pending) {
        pushInFlight.delete(workflow.id);
      }
    }
  }

  private static async pushWorkflowInner(workflow: StoredWorkflow): Promise<WorkflowPushResult> {
    try {
      const saved = await api.savePipeline(buildServerPayload(workflow));
      const list = this.getWorkflows();
      const index = list.findIndex((w) => w.id === workflow.id);
      if (index < 0) {
        const linked: StoredWorkflow = {
          ...workflow,
          server_id: saved.id,
          created_at: saved.created_at || workflow.created_at,
          // The server owns the library timestamp; trusting it avoids clock-skew
          // pushes where a client clock ahead/behind keeps re-syncing forever.
          updated_at: saved.updated_at || workflow.updated_at,
        };
        return { workflow: linked, synced: true };
      }
      const current = list[index];
      const linked: StoredWorkflow = {
        ...current,
        server_id: saved.id,
        created_at: saved.created_at || current.created_at,
        updated_at: saved.updated_at || current.updated_at,
      };
      list[index] = linked;
      this.saveWorkflows(list);
      return { workflow: linked, synced: true };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Server unreachable';
      console.warn(`Failed to sync workflow "${workflow.name}" to server:`, err);
      return { workflow, synced: false, error: message };
    }
  }

  /**
   * Pull workflows saved in the server library and merge them with local
   * storage. Server-newer definitions replace linked local copies (preserving
   * local IDs and per-node disabled flags); local-newer edits are pushed back.
   */
  static syncFromServer(): Promise<WorkflowSyncResult> {
    if (syncInFlight) return syncInFlight;
    let pending: Promise<WorkflowSyncResult>;
    pending = this.syncFromServerInner().finally(() => {
      if (syncInFlight === pending) syncInFlight = null;
    });
    syncInFlight = pending;
    return pending;
  }

  private static async syncFromServerInner(): Promise<WorkflowSyncResult> {
    let remote: PipelineDefinition[];
    try {
      remote = await api.listPipelines();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Server unreachable';
      console.warn('Failed to sync workflows from server:', err);
      return { synced: 0, pushed: 0, failed: 0, error: message };
    }

    const list = this.getWorkflows();
    let synced = 0;
    let pushed = 0;
    let failed = 0;
    let listChanged = false;
    const errors: string[] = [];
    const toPush: StoredWorkflow[] = [];
    const matchedServerIds = new Set<string>();

    for (const remotePipeline of remote) {
      if (!isRecord(remotePipeline) || typeof remotePipeline.id !== 'string') continue;
      const serverId = remotePipeline.id;
      const index = list.findIndex((w) => w.server_id === serverId || w.id === serverId);
      if (index >= 0) {
        matchedServerIds.add(serverId);
        const local = list[index];
        const localMs = Date.parse(local.updated_at || '');
        const remoteMs = Date.parse(remotePipeline.updated_at || '');
        const remoteIsNewer =
          !local.server_id || (Number.isFinite(remoteMs) && (!Number.isFinite(localMs) || remoteMs > localMs));

        if (remoteIsNewer) {
          const converted = convertServerPipeline(remotePipeline, local.id, local);
          if (converted) {
            list[index] = converted;
            synced++;
            listChanged = true;
          } else if (!local.server_id) {
            list[index] = { ...local, server_id: serverId };
            listChanged = true;
          }
        } else {
          const linked = local.server_id
            ? local
            : { ...local, server_id: serverId };
          if (!local.server_id) {
            list[index] = linked;
            listChanged = true;
          }
          if (Number.isFinite(localMs) && Number.isFinite(remoteMs) && localMs > remoteMs + 1000) {
            toPush.push(linked);
          }
        }
      } else {
        const converted = convertServerPipeline(remotePipeline, serverId);
        if (converted) {
          list.push(converted);
          synced++;
          listChanged = true;
        }
      }
    }

    // The server library can be reset (or its data directory changed). A local
    // workflow that still carries a server_id but is missing remotely should be
    // re-created instead of silently becoming unsynced.
    for (const local of list) {
      if (local.server_id && !matchedServerIds.has(local.server_id)) {
        toPush.push(local);
      }
    }

    if (listChanged) this.saveWorkflows(list);

    if (toPush.length > 0) {
      // Push with a bounded worker pool so a backlog of dirty workflows does
      // not serialize into one round-trip per workflow. Results stay indexed
      // by `toPush` so counts and the surfaced error remain deterministic.
      const results: Array<WorkflowPushResult | undefined> = new Array(toPush.length);
      let nextIndex = 0;
      const workerCount = Math.min(SYNC_PUSH_CONCURRENCY, toPush.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (true) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= toPush.length) return;
            results[index] = await this.pushWorkflow(toPush[index]);
          }
        })
      );
      for (const result of results) {
        if (!result) continue;
        if (result.synced) {
          pushed++;
        } else {
          failed++;
          if (result.error) errors.push(result.error);
        }
      }
    }

    return {
      synced,
      pushed,
      failed,
      ...(errors.length > 0 ? { error: errors[0] } : {}),
    };
  }

  /**
   * Delete a workflow locally and, when it has a server copy, best-effort
   * remove it from `/v1/pipelines`. Local deletion still succeeds offline; the
   * returned `error` tells the UI that the server copy remains.
   */
  static async deleteWorkflowSynced(id: string): Promise<{ deleted: boolean; error?: string }> {
    const list = this.getWorkflows();
    if (list.length <= 1) {
      return { deleted: false, error: 'Cannot delete the last remaining workflow.' };
    }
    const target = list.find((w) => w.id === id);
    if (!target) return { deleted: false, error: 'Workflow not found.' };
    const serverId = target.server_id || (UUID_RE.test(target.id) ? target.id : undefined);
    let serverError: string | undefined;
    if (serverId) {
      try {
        await api.deletePipeline(serverId);
      } catch (err: unknown) {
        serverError = err instanceof Error ? err.message : 'Server unreachable';
        console.warn(`Failed to delete workflow "${target.name}" on server:`, err);
      }
    }
    const deleted = this.deleteWorkflow(id);
    return serverError ? { deleted, error: serverError } : { deleted };
  }

  static createWorkflow(name = 'Untitled Workflow', category: StoredWorkflow['category'] = 'General'): StoredWorkflow {
    const freshId = makeStorageId('wf');
    const initialNodeId = makeStorageId('node');
    const newWorkflow: StoredWorkflow = {
      id: freshId,
      name,
      category,
      tags: ['custom'],
      nodes: [
        {
          id: initialNodeId,
          name: 'Script Input',
          node_type: 'text_input',
          params: { text: 'Host: Welcome to the studio!\nGuest: Great to be here.' },
          position: { x: 80, y: 120 },
        },
      ],
      edges: [],
      sticky_notes: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const list = this.getWorkflows();
    list.unshift(newWorkflow);
    this.saveWorkflows(list);
    this.setActiveWorkflowId(freshId);
    return newWorkflow;
  }

  static duplicateWorkflow(id: string): StoredWorkflow {
    const list = this.getWorkflows();
    const source = list.find((w) => w.id === id) || this.getActiveWorkflow();
    const freshId = makeStorageId('wf');
    const duplicated: StoredWorkflow = {
      ...(JSON.parse(JSON.stringify(source)) as StoredWorkflow),
      id: freshId,
      name: `${source.name} (Copy)`,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    // A duplicate is a new pipeline; it must not update the source's server record.
    delete duplicated.server_id;

    list.unshift(duplicated);
    this.saveWorkflows(list);
    this.setActiveWorkflowId(freshId);
    return duplicated;
  }

  static renameWorkflow(id: string, name: string): StoredWorkflow | null {
    const list = this.getWorkflows();
    const target = list.find((w) => w.id === id);
    if (!target) return null;
    target.name = name.trim();
    target.updated_at = new Date().toISOString();
    this.saveWorkflows(list);
    return target;
  }

  static deleteWorkflow(id: string): boolean {
    let list = this.getWorkflows();
    if (list.length <= 1) return false; // Prevent deleting the only workflow
    list = list.filter((w) => w.id !== id);
    this.saveWorkflows(list);
    this.removeOpenTab(id);
    if (this.getActiveWorkflowId() === id) {
      this.setActiveWorkflowId(list[0].id);
    }
    return true;
  }

  // Open Tabs State (like in n8n / VSCode)
  static getOpenTabs(): string[] {
    if (typeof window === 'undefined') return [DEFAULT_PRESETS[0].id];
    try {
      const raw = localStorage.getItem(OPEN_TABS_KEY);
      if (!raw) return [this.getActiveWorkflowId()];
      const tabs = JSON.parse(raw);
      return Array.isArray(tabs) && tabs.length > 0 ? tabs : [this.getActiveWorkflowId()];
    } catch (e) {
      console.error('Failed reading open tabs', e);
      return [this.getActiveWorkflowId()];
    }
  }

  static saveOpenTabs(tabs: string[]) {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(OPEN_TABS_KEY, JSON.stringify(tabs));
    } catch (e) {
      console.error('Failed saving open tabs', e);
    }
  }

  static addOpenTab(id: string) {
    const tabs = this.getOpenTabs();
    if (!tabs.includes(id)) {
      tabs.push(id);
      this.saveOpenTabs(tabs);
    }
  }

  static removeOpenTab(id: string) {
    let tabs = this.getOpenTabs().filter((t) => t !== id);
    if (tabs.length === 0) {
      tabs = [this.getWorkflows()[0]?.id || DEFAULT_PRESETS[0].id];
    }
    this.saveOpenTabs(tabs);
  }

  static exportWorkflowJson(workflow: StoredWorkflow) {
    const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(workflow, null, 2));
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute('href', dataStr);
    downloadAnchor.setAttribute('download', `${workflow.name.toLowerCase().replace(/\s+/g, '-')}.voxforge.json`);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
  }
}
