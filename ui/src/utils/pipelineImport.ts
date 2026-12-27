import type { NodeType, PipelineEdge, PipelineNode } from '../types';
import type { StickyNoteData, StoredWorkflow } from '../services/workflowStorage';

export const MAX_IMPORTED_NODES = 500;
export const MAX_IMPORTED_EDGES = 2000;
export const MAX_STICKY_NOTES = 50;

const NODE_TYPES: ReadonlySet<string> = new Set<NodeType>([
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

const STICKY_COLORS = new Set<StickyNoteData['color']>([
  'amber',
  'sky',
  'emerald',
  'purple',
  'rose',
]);

const WORKFLOW_CATEGORIES = new Set<NonNullable<StoredWorkflow['category']>>([
  'Podcast',
  'Dialogue',
  'Comms',
  'Video Dubbing',
  'General',
]);

export interface ParsedPipelineClipboard {
  kind: 'workflow' | 'nodes' | 'node';
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
  workflow?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeLike(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.node_type === 'string' && value.node_type.length > 0;
}

/**
 * Strict node-type check used when inserting pasted nodes into the live canvas.
 * The generic clipboard parser stays shape-permissive; validation happens here
 * before anything reaches canvas state.
 */
export function assertSupportedNodeTypes(nodes: Array<Record<string, unknown>>): void {
  nodes.forEach((node, idx) => assertSupportedNodeType(node.node_type, `Node ${idx + 1}`));
}

function assertSupportedNodeType(nodeType: unknown, context: string): asserts nodeType is NodeType {
  if (typeof nodeType !== 'string' || !NODE_TYPES.has(nodeType)) {
    throw new Error(`${context}: unsupported node_type ${JSON.stringify(nodeType ?? null)}.`);
  }
}

/** Fresh collision-resistant local ID. */
export function makeLocalId(prefix: string): string {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${randomPart}`;
}

/**
 * Parse clipboard/file JSON into a supported pipeline payload shape instead of
 * silently ignoring anything that is not a full `{ nodes: [...] }` workflow.
 */
export function parsePipelineClipboardJson(text: string): ParsedPipelineClipboard {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err: any) {
    throw new Error(`Invalid JSON: ${err?.message || 'could not parse input'}`);
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) throw new Error('Clipboard node array is empty.');
    if (!parsed.every(isNodeLike)) {
      throw new Error('Node array must contain objects with a node_type.');
    }
    if (parsed.length > MAX_IMPORTED_NODES) {
      throw new Error(`Workflow exceeds maximum allowed ${MAX_IMPORTED_NODES} nodes limit.`);
    }
    return { kind: 'nodes', nodes: parsed as Array<Record<string, unknown>>, edges: [] };
  }

  if (isRecord(parsed) && Array.isArray(parsed.nodes)) {
    const nodes = parsed.nodes;
    if (nodes.length === 0) throw new Error('Workflow contains no nodes.');
    if (!nodes.every(isNodeLike)) {
      throw new Error('Workflow nodes must be objects with a node_type.');
    }
    if (nodes.length > MAX_IMPORTED_NODES) {
      throw new Error(`Workflow exceeds maximum allowed ${MAX_IMPORTED_NODES} nodes limit.`);
    }
    const edges = Array.isArray(parsed.edges) ? parsed.edges : [];
    if (!edges.every(isRecord)) {
      throw new Error('Workflow edges must be objects.');
    }
    if (edges.length > MAX_IMPORTED_EDGES) {
      throw new Error(`Workflow exceeds maximum allowed ${MAX_IMPORTED_EDGES} edges limit.`);
    }
    return { kind: 'workflow', nodes, edges, workflow: parsed };
  }

  if (isNodeLike(parsed)) {
    return { kind: 'node', nodes: [parsed], edges: [] };
  }

  throw new Error(
    'Unsupported JSON: expected a workflow ({ nodes: [...] }), a node array, or a single node with node_type.'
  );
}

function finiteOr(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * Validate and normalize an imported workflow record into a safe StoredWorkflow
 * with fresh workflow/node/edge IDs so imports can never overwrite existing work
 * or carry duplicate/invalid graph references into the canvas.
 */
export function buildImportedWorkflow(
  workflow: Record<string, unknown>,
  fallbackName = 'Imported Workflow'
): StoredWorkflow {
  const rawNodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  if (rawNodes.length === 0) throw new Error('Workflow contains no nodes.');
  if (rawNodes.length > MAX_IMPORTED_NODES) {
    throw new Error(`Workflow exceeds maximum allowed ${MAX_IMPORTED_NODES} nodes limit.`);
  }

  const rawEdges = Array.isArray(workflow.edges) ? workflow.edges : [];
  if (rawEdges.length > MAX_IMPORTED_EDGES) {
    throw new Error(`Workflow exceeds maximum allowed ${MAX_IMPORTED_EDGES} edges limit.`);
  }

  const idMap = new Map<string, string>();
  const usedNodeIds = new Set<string>();
  const nodes: PipelineNode[] = rawNodes.map((raw, idx) => {
    if (!isRecord(raw)) {
      throw new Error(`Node ${idx + 1} is not an object.`);
    }
    assertSupportedNodeType(raw.node_type, `Node ${idx + 1}`);
    const nodeType = raw.node_type;
    const rawId =
      typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `node-${idx + 1}`;
    const id = usedNodeIds.has(rawId) ? makeLocalId('node') : rawId;
    usedNodeIds.add(id);
    if (!idMap.has(rawId)) idMap.set(rawId, id);

    const pos = isRecord(raw.position) ? raw.position : null;
    const x = finiteOr(pos?.x, 80 + (idx % 5) * 300);
    const y = finiteOr(pos?.y, 120 + Math.floor(idx / 5) * 180);
    const name =
      typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim().slice(0, 120)
        : nodeType.replace(/_/g, ' ');
    const params = isRecord(raw.params) ? raw.params : {};

    const node: PipelineNode = {
      id,
      name,
      node_type: nodeType,
      params,
      position: { x, y },
    };
    if (raw.disabled === true) {
      node.disabled = true;
    }
    return node;
  });

  const edges: PipelineEdge[] = [];
  const usedEdgeIds = new Set<string>();
  const seenPairs = new Set<string>();
  rawEdges.forEach((raw, idx) => {
    if (!isRecord(raw)) {
      throw new Error(`Edge ${idx + 1} is not an object.`);
    }
    const from = typeof raw.from_node === 'string' ? idMap.get(raw.from_node) : undefined;
    const to = typeof raw.to_node === 'string' ? idMap.get(raw.to_node) : undefined;
    if (!from || !to) {
      throw new Error(
        `Edge ${idx + 1} references a node that does not exist in this workflow.`
      );
    }
    if (from === to) return;
    const pairKey = `${from}->${to}`;
    if (seenPairs.has(pairKey)) return;
    seenPairs.add(pairKey);

    const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    const id = rawId && !usedEdgeIds.has(rawId) ? rawId : makeLocalId('edge');
    usedEdgeIds.add(id);

    const edge: PipelineEdge = { id, from_node: from, to_node: to };
    if (typeof raw.from_port === 'string') edge.from_port = raw.from_port;
    if (typeof raw.to_port === 'string') edge.to_port = raw.to_port;
    edges.push(edge);
  });

  const rawNotes = Array.isArray(workflow.sticky_notes)
    ? workflow.sticky_notes.slice(0, MAX_STICKY_NOTES)
    : [];
  const usedNoteIds = new Set<string>();
  const stickyNotes: StickyNoteData[] = [];
  rawNotes.forEach((raw, idx) => {
    if (!isRecord(raw)) return;
    const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    const id = rawId && !usedNoteIds.has(rawId) ? rawId : makeLocalId('note');
    usedNoteIds.add(id);
    const pos = isRecord(raw.position) ? raw.position : null;
    const color =
      typeof raw.color === 'string' && STICKY_COLORS.has(raw.color as StickyNoteData['color'])
        ? (raw.color as StickyNoteData['color'])
        : 'amber';
    const note: StickyNoteData = {
      id,
      title:
        typeof raw.title === 'string' && raw.title.trim()
          ? raw.title.trim().slice(0, 120)
          : 'Workflow Note',
      content: typeof raw.content === 'string' ? raw.content.slice(0, 4000) : '',
      color,
      position: {
        x: finiteOr(pos?.x, 80 + idx * 40),
        y: finiteOr(pos?.y, 320 + idx * 40),
      },
    };
    if (Number.isFinite(Number(raw.width))) {
      note.width = Math.min(600, Math.max(180, Math.round(Number(raw.width))));
    }
    if (Number.isFinite(Number(raw.height))) {
      note.height = Math.min(800, Math.max(120, Math.round(Number(raw.height))));
    }
    stickyNotes.push(note);
  });

  const rawName =
    typeof workflow.name === 'string' && workflow.name.trim()
      ? workflow.name.trim()
      : fallbackName;
  const rawCategory = typeof workflow.category === 'string' ? workflow.category : '';
  const category = (
    rawCategory === 'Radio' ? 'Comms' : rawCategory
  ) as StoredWorkflow['category'];
  const now = new Date().toISOString();

  return {
    id: makeLocalId('wf'),
    name: rawName.slice(0, 100),
    description:
      typeof workflow.description === 'string'
        ? workflow.description.slice(0, 500)
        : 'Imported workflow',
    category:
      category && WORKFLOW_CATEGORIES.has(category as NonNullable<StoredWorkflow['category']>)
        ? category
        : 'General',
    tags: Array.isArray(workflow.tags)
      ? workflow.tags.slice(0, 10).map((tag) => String(tag).slice(0, 40))
      : ['imported'],
    nodes,
    edges,
    sticky_notes: stickyNotes,
    created_at:
      typeof workflow.created_at === 'string' && workflow.created_at.trim()
        ? workflow.created_at
        : now,
    updated_at: now,
  };
}
