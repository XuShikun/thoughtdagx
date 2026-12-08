// Cross-context edge grammar (ADR 0006, #33).
//
// The stroke is the depth, and the gesture that draws the edge is the only
// place depth is chosen:
//   plain drag   session turn → canvas node   dotted, full reference
//   Alt+drag     session turn → canvas node   dashed, single-turn reference
//   drag         canvas node/material → pending turn   dotted, injection
//   branch       session turn → session turn  solid, same managed context
//
// This module is pure: it resolves no nodes and reads no store. `SessionCanvas`
// hands it endpoint facts and the turn indices it needs for depth dedupe, then
// applies the returned edge and absorbed removals to the canvas document.
//
// A frame is never an endpoint. An edge points at a node, and that node carries
// its session/frame identity; that is why rebinding a session does not rewrite
// the grammar, only the node id.

import type { TurnSnapshot } from './contract';
import type { CanvasEdgeRef, CanvasEdgeStroke } from './canvas-document';

export type CanvasNodeKind = 'canvas-node' | 'material';

export type EdgeEndpoint =
  | { nodeId: string; kind: 'frame'; sessionId: string }
  | {
    nodeId: string;
    kind: 'session-turn';
    sessionId: string;
    turnId: string;
    index: number;
    /** The provider turn status; a canvas Pending turn is always `pending`. */
    status: TurnSnapshot['status'];
    /** The optimistic node the composer created, not yet named by the host. */
    pending: boolean;
  }
  | { nodeId: string; kind: 'canvas-node' }
  | { nodeId: string; kind: 'material' };

export type EdgeRejectionReason =
  | 'same-node'
  | 'frame-endpoint'
  | 'source-not-completed'
  | 'pending-source'
  | 'target-not-pending'
  | 'invalid-target'
  | 'same-mechanism'
  | 'not-same-context'
  | 'duplicate'
  | 'already-included'
  | 'semantic-cycle'
  | 'read-only'
  /** The target session is a read-only link: only its home canvas may inject. */
  | 'read-only-link';

export interface EdgeGestureOptions {
  /** Alt was held when the drag started: a single-turn reference. */
  alt?: boolean;
  /** Only an explicit branch passes this; manual gestures never make solid. */
  stroke?: 'solid';
  existing?: readonly CanvasEdgeRef[];
  /** Session turn node id → 1-based turn index, used for depth absorption. */
  turnIndex?: (nodeId: string) => number | undefined;
  /** The node plus its upstream structural canvas nodes, used to refuse an
   *  injection that would feed a session content derived from that session. */
  upstreamIds?: (nodeId: string) => readonly string[] | undefined;
  now?: () => string;
}

export type EdgeGestureResult =
  | { ok: true; edge: CanvasEdgeRef; absorbed: string[] }
  | { ok: false; reason: EdgeRejectionReason };

const isSessionTurn = (
  endpoint: EdgeEndpoint,
): endpoint is Extract<EdgeEndpoint, { kind: 'session-turn' }> => endpoint.kind === 'session-turn';

/** Edge ids are deterministic, which makes "same edge already exists" a fact
 *  rather than a heuristic. */
export function edgeIdFor(
  kind: CanvasEdgeRef['kind'],
  source: string,
  target: string,
  depth: 'full' | undefined,
): string {
  return depth
    ? `ctx-edge:${kind}:full:${source}->${target}`
    : `ctx-edge:${kind}:${source}->${target}`;
}

/** Resolve one drag gesture into the edge it means, or the reason it cannot
 *  exist. Never mutates; `absorbed` names the ancestor references a deeper
 *  full reference replaces. */
export function edgeForGesture(
  source: EdgeEndpoint,
  target: EdgeEndpoint,
  options: EdgeGestureOptions = {},
): EdgeGestureResult {
  const existing = options.existing ?? [];
  const now = options.now ?? (() => new Date().toISOString());

  if (source.kind === 'frame' || target.kind === 'frame') {
    return { ok: false, reason: 'frame-endpoint' };
  }
  if (source.nodeId === target.nodeId) return { ok: false, reason: 'same-node' };

  // An explicit solid is a continuation (branch), never a manual reference.
  if (options.stroke === 'solid') {
    return continuationEdge(source, target, existing, now);
  }

  if (isSessionTurn(source)) {
    if (source.pending) return { ok: false, reason: 'pending-source' };
    if (source.status !== 'completed') return { ok: false, reason: 'source-not-completed' };
    if (target.kind === 'material') return { ok: false, reason: 'invalid-target' };
    if (target.kind === 'canvas-node') {
      return referenceEdge(source, target, options.alt === true, existing, options.turnIndex, now);
    }
    if (isSessionTurn(target)) {
      // ADR 0007: a session turn may be injected directly into another
      // session's pending turn, always at full depth. Within one session the
      // solid chain already carries it, so a second wire would duplicate it.
      if (!target.pending) return { ok: false, reason: 'invalid-target' };
      if (target.sessionId === source.sessionId) return { ok: false, reason: 'same-mechanism' };
      return directInjectionEdge(source, target, existing, now);
    }
  }

  if (source.kind === 'canvas-node' || source.kind === 'material') {
    if (isSessionTurn(target)) {
      if (!target.pending) return { ok: false, reason: 'target-not-pending' };
      return injectionEdge(source, target, existing, now, options.upstreamIds);
    }
    // Canvas → canvas is the project canvas's own mainline/reference grammar.
    return { ok: false, reason: 'same-mechanism' };
  }

  return { ok: false, reason: 'invalid-target' };
}

function referenceEdge(
  source: Extract<EdgeEndpoint, { kind: 'session-turn' }>,
  target: Extract<EdgeEndpoint, { kind: 'canvas-node' }>,
  singleTurn: boolean,
  existing: readonly CanvasEdgeRef[],
  turnIndex: ((nodeId: string) => number | undefined) | undefined,
  now: () => string,
): EdgeGestureResult {
  const depth: 'full' | undefined = singleTurn ? undefined : 'full';
  const edgeId = edgeIdFor('reference', source.nodeId, target.nodeId, depth);
  const sameTarget = existing.filter((edge) => (
    edge.kind === 'reference'
    && edge.target === target.nodeId
    && sessionOfTurnNode(edge.source) === source.sessionId
  ));
  if (sameTarget.some((edge) => edge.edgeId === edgeId)) {
    return { ok: false, reason: 'duplicate' };
  }

  const indexOf = (edge: CanvasEdgeRef): number | undefined => turnIndex?.(edge.source);
  const isFull = (edge: CanvasEdgeRef): boolean => edge.contextDepth === 'full';

  // A full reference from this turn or a later one already contains this
  // turn's answer; that covers both a new full reference (a later full one is
  // deeper) and a new single-turn reference.
  const includedByDeeper = sameTarget.some((edge) => {
    if (!isFull(edge)) return false;
    const index = indexOf(edge);
    return index !== undefined && index >= source.index;
  });
  if (includedByDeeper) return { ok: false, reason: 'already-included' };

  // A deeper full reference absorbs reference edges from ancestors and from
  // this same turn. A single-turn reference absorbs nothing.
  const absorbed = singleTurn ? [] : sameTarget.filter((edge) => {
    const index = indexOf(edge);
    return index !== undefined && index <= source.index;
  }).map((edge) => edge.edgeId);

  const edge: CanvasEdgeRef = {
    edgeId,
    source: source.nodeId,
    target: target.nodeId,
    stroke: singleTurn ? 'dashed' : 'dotted',
    kind: 'reference',
    createdAt: now(),
  };
  if (depth) edge.contextDepth = depth;
  return { ok: true, edge, absorbed };
}

function injectionEdge(
  source: Extract<EdgeEndpoint, { kind: 'canvas-node' | 'material' }>,
  target: Extract<EdgeEndpoint, { kind: 'session-turn' }>,
  existing: readonly CanvasEdgeRef[],
  now: () => string,
  upstreamIds: ((nodeId: string) => readonly string[] | undefined) | undefined,
): EdgeGestureResult {
  const edge = injectionEdgeFor(source.nodeId, target.nodeId, existing, now);
  if (!edge) return { ok: false, reason: 'duplicate' };
  // Semantic cycle: the node's upstream closure already draws content from
  // the target session, so injecting it back would feed the session its own
  // output. A closure of materials only is not a cycle.
  if (upstreamIds) {
    const closure = new Set<string>([source.nodeId, ...(upstreamIds(source.nodeId) ?? [])]);
    const cyclic = existing.some((existingEdge) => (
      existingEdge.kind === 'reference'
      && closure.has(existingEdge.target)
      && sessionOfTurnNode(existingEdge.source) === target.sessionId
    ));
    if (cyclic) return { ok: false, reason: 'semantic-cycle' };
  }
  return { ok: true, edge, absorbed: [] };
}

/** A session turn handed directly to another session's pending turn. It is
 *  always full depth: the payload compiler reads the source session's DSH
 *  turn sequence, never a canvas chain. */
function directInjectionEdge(
  source: Extract<EdgeEndpoint, { kind: 'session-turn' }>,
  target: Extract<EdgeEndpoint, { kind: 'session-turn' }>,
  existing: readonly CanvasEdgeRef[],
  now: () => string,
): EdgeGestureResult {
  const edge = injectionEdgeFor(source.nodeId, target.nodeId, existing, now);
  if (!edge) return { ok: false, reason: 'duplicate' };
  return { ok: true, edge, absorbed: [] };
}

/** The edge an injection always draws; null when it already exists. Both
 *  shapes (canvas content → turn, turn → turn) share the same dotted,
 *  full-depth wire (ADR 0007). */
function injectionEdgeFor(
  sourceNodeId: string,
  targetNodeId: string,
  existing: readonly CanvasEdgeRef[],
  now: () => string,
): CanvasEdgeRef | null {
  const edgeId = edgeIdFor('injection', sourceNodeId, targetNodeId, 'full');
  if (existing.some((edge) => edge.edgeId === edgeId)) return null;
  return {
    edgeId,
    source: sourceNodeId,
    target: targetNodeId,
    stroke: 'dotted',
    kind: 'injection',
    contextDepth: 'full',
    createdAt: now(),
  };
}

/** Solid exists only where one managed context continues: both endpoints are
 *  session turns. Anything else would claim a continuation that does not
 *  exist, so it is refused rather than drawn. */
function continuationEdge(
  source: EdgeEndpoint,
  target: EdgeEndpoint,
  existing: readonly CanvasEdgeRef[],
  now: () => string,
): EdgeGestureResult {
  if (!isSessionTurn(source) || !isSessionTurn(target)) {
    return { ok: false, reason: 'not-same-context' };
  }
  if (source.pending || target.pending) return { ok: false, reason: 'not-same-context' };
  const edgeId = edgeIdFor('continuation', source.nodeId, target.nodeId, undefined);
  if (existing.some((edge) => edge.edgeId === edgeId)) {
    return { ok: false, reason: 'duplicate' };
  }
  return {
    ok: true,
    edge: {
      edgeId,
      source: source.nodeId,
      target: target.nodeId,
      stroke: 'solid',
      kind: 'continuation',
      createdAt: now(),
    },
    absorbed: [],
  };
}

/** `session-turn:<sessionId>:<turnId>` — session ids are opaque but contain no
 *  colon; the turn id may, so only the first separator is consumed. */
export function parseSessionTurnNodeId(nodeId: string): { sessionId: string; turnId: string } | undefined {
  if (!nodeId.startsWith('session-turn:')) return undefined;
  const rest = nodeId.slice('session-turn:'.length);
  const colon = rest.indexOf(':');
  if (colon <= 0 || colon === rest.length - 1) return undefined;
  return { sessionId: rest.slice(0, colon), turnId: rest.slice(colon + 1) };
}

function sessionOfTurnNode(nodeId: string): string | undefined {
  return parseSessionTurnNodeId(nodeId)?.sessionId;
}

/** The visual mapping, kept separate from gesture resolution so a golden test
 *  can state the three strokes without constructing nodes. */
export function strokeOfEdge(edge: Pick<CanvasEdgeRef, 'kind' | 'contextDepth'>): CanvasEdgeStroke {
  if (edge.kind === 'continuation') return 'solid';
  if (edge.kind === 'injection') return 'dotted';
  return edge.contextDepth === 'full' ? 'dotted' : 'dashed';
}
