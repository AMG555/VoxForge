/**
 * Shared workflow limits and ID helper. Kept separate from `pipelineImport`
 * so the eagerly loaded storage service does not pull the import/validation
 * bundle into the initial UI chunk.
 */
export const MAX_IMPORTED_NODES = 500;
export const MAX_IMPORTED_EDGES = 2000;
export const MAX_STICKY_NOTES = 50;

/** Fresh collision-resistant local ID. */
export function makeLocalId(prefix: string): string {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${randomPart}`;
}
