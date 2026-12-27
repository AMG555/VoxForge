export const MAX_IMPORTED_NODES = 500;
export const MAX_IMPORTED_EDGES = 2000;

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
    return { kind: 'nodes', nodes: parsed, edges: [] };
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
