// The one seam between the project canvas's prompt builder and the unified
// canvas's reference edges (#35).
//
// A bypass conversation is made of project canvas nodes, so its prompts are
// assembled by `buildContext` from project nodes and edges. The reference
// that started it, however, lives in the unified canvas document: a session
// turn → canvas node edge. This module holds one installed reader: the app
// points it at the active canvas; `partitionContext` then asks it for every
// reference into the mainline it is building.
//
// It holds that resolver reference and nothing else. Edges stay in the canvas
// document, turn content stays in the DSH projection, and the resolver is a
// pure read of the controller's current document.

import type { StagedSessionTurnSource } from './payload';

/** One cross-context reference feeding a project node: the edge, both
 *  endpoints, and the DSH turn facts the block is rendered from. */
export interface CrossContextSessionReference {
  edgeId: string;
  /** The canvas turn node the edge leaves. */
  sourceNodeId: string;
  /** The project canvas node the edge feeds. */
  targetNodeId: string;
  depth: 'full' | 'single';
  source: StagedSessionTurnSource;
}

export type SessionReferenceResolver = (
  targetNodeIds: readonly string[],
) => readonly CrossContextSessionReference[];

let resolver: SessionReferenceResolver | null = null;

/** Install (or clear, with null) the reader for the active canvas. */
export function setSessionReferenceResolver(next: SessionReferenceResolver | null): void {
  resolver = next;
}

/** References into any of these project nodes, in canvas document order.
 *  With no canvas mounted there are none — the registry never guesses. */
export function sessionReferencesFor(
  targetNodeIds: readonly string[],
): CrossContextSessionReference[] {
  if (!resolver || targetNodeIds.length === 0) return [];
  return [...resolver(targetNodeIds)];
}
