// Frozen sources (#32): a node whose content has been sent into a session
// turn is read-only until the person explicitly unfreezes it. `frozenAt` is
// an ISO timestamp, and it is a setting — the history slice copies it from
// the live canvas, so undo/redo can neither unfreeze nor re-freeze a source.

import type { ThoughtNode } from '../types';

export const isFrozenSource = (data: { frozenAt?: string }): boolean =>
  typeof data.frozenAt === 'string' && data.frozenAt !== '';

/** Freeze the named nodes. Already-frozen nodes keep their original stamp:
 *  a second send does not rewrite when the content first left the canvas. */
export function freezeSourceNodes(
  nodes: ThoughtNode[],
  nodeIds: Iterable<string>,
  at: string,
): ThoughtNode[] {
  const ids = nodeIds instanceof Set ? nodeIds : new Set(nodeIds);
  let changed = false;
  const next = nodes.map((node) => {
    if (!ids.has(node.id) || isFrozenSource(node.data)) return node;
    changed = true;
    return { ...node, data: { ...node.data, frozenAt: at } };
  });
  return changed ? next : nodes;
}

/** Explicit unfreeze, the only way back to editable. */
export function unfreezeSourceNodes(nodes: ThoughtNode[], nodeIds: Iterable<string>): ThoughtNode[] {
  const ids = nodeIds instanceof Set ? nodeIds : new Set(nodeIds);
  let changed = false;
  const next = nodes.map((node) => {
    if (!ids.has(node.id) || !isFrozenSource(node.data)) return node;
    changed = true;
    return { ...node, data: { ...node.data, frozenAt: undefined } };
  });
  return changed ? next : nodes;
}
