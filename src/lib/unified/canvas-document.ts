// The versioned canvas document: the only thing the canvas persists about a
// session frame.
//
// ADR 0005 draws the line: the host owns every session fact, and the canvas
// document owns only canvas-owned display state — `sessionId`, `turnId`,
// `index`, layout, collapse. Provider ids, provider anchors, and turn content
// never enter this document. The schema below is that boundary in code: it
// rebuilds each object from the allowed keys, so an injected anchor cannot
// survive a parse.
//
// One document per canvas under a `dsh-unified-canvas:` key. Legacy thoughtdag
// keys are never read or migrated; `cleanupLegacyCanvasStorage` is the explicit
// opt-in removal.

import type { Rect } from './projection';

export const CANVAS_DOCUMENT_SCHEMA_VERSION = 1;
export const CANVAS_DOCUMENT_KEY_PREFIX = 'dsh-unified-canvas:canvas:';

export interface CanvasPosition {
  x: number;
  y: number;
}

/** The turn a branch child hangs from (#36). The node id is the source turn's
 *  canvas node, not its host turn id: the source turn may have been sent from
 *  the composer and keep its pending-derived node id. Storing the node id makes
 *  the solid line survive a reload without re-deriving the mapping. */
export interface CanvasBranchSource {
  sessionId: string;
  turnId: string;
  turnNodeId: string;
  /** `redo` drops turn N and later; `branch` (the default) keeps turn N. The
   *  line starts at N−1 for a redo and at N for a branch (#37, ADR 0004). */
  kind?: 'branch' | 'redo';
}

export interface CanvasFrameRef {
  frameId: string;
  sessionId: string;
  position: CanvasPosition;
  collapsed: boolean;
  /** Present when this frame is a branch child: where its solid line starts. */
  branchSource?: CanvasBranchSource;
  /** Turns at or below this index are inherited from the source and are not
   *  drawn: the child frame shows only its own new turns (#36). */
  inheritedThroughIndex?: number;
}

/** The three strokes are the whole cross-context grammar: solid is the same
 *  managed context, dashed a single-turn reference, dotted a full reference or
 *  an injection (ADR 0006). A stroke never changes after the edge is drawn. */
export type CanvasEdgeStroke = 'solid' | 'dashed' | 'dotted';

/** Direction and target decide reference vs injection; the stroke only says
 *  how much context travels. */
export type CanvasEdgeKind = 'reference' | 'injection' | 'continuation';

/** One cross-context edge. Endpoints are node ids, never frame ids: the node
 *  carries its session/frame identity, so a rebind or a moved node does not
 *  rewrite the edge. `contextDepth` is present for a full reference or an
 *  injection (both dotted); an absent depth is a single-turn (dashed)
 *  reference or a continuation (solid). */
export interface CanvasEdgeRef {
  edgeId: string;
  source: string;
  target: string;
  stroke: CanvasEdgeStroke;
  kind: CanvasEdgeKind;
  contextDepth?: 'full';
  /** Position of this injection in the pending turn's staged order. Absent =
   *  the edge's document order. Reordering chips writes it; depth never
   *  changes (#34). */
  contextOrder?: number;
  createdAt: string;
}

/** A turn's node identity, never its content. `position`/`collapsed` are
 *  display state; everything else is re-derived from the host. */
export interface CanvasTurnRef {
  nodeId: string;
  frameId: string;
  sessionId: string;
  turnId: string;
  index: number;
  position?: CanvasPosition;
  collapsed?: boolean;
}

/** What a staged or frozen source is. A `file` is a pointer (a path), never
 *  copied content; the rest name a node or a session turn by id. */
export type CanvasSourceKind = 'session-turn' | 'canvas-node' | 'note' | 'file' | 'link';

/** One explicitly staged source on a pending turn. Edge-drawn injections are
 *  recorded on the edge itself; this array carries only items that have no
 *  edge (today: a bare file path typed into the composer). It holds refs and
 *  order, never content (ADR 0005), and sits beside `pendingTurns` rather
 *  than inside a pending ref so that ref's #32 shape stays unchanged. */
export interface CanvasStagedSourceRef {
  /** The pending turn these sources belong to. */
  turnNodeId: string;
  /** Target session, so unbinding that session drops the staged refs. */
  sessionId: string;
  kind: CanvasSourceKind;
  sourceId: string;
  order: number;
  sourceNodeId?: string;
  sourceSessionId?: string;
  sourceTurnId?: string;
  /** `file` only: the absolute path injected as a bare `@path`. */
  path?: string;
  /** `file` only: the display name. */
  name?: string;
  /** A redo re-derived this item from turn N's frozen refs; the chip says so
   *  and can still be removed individually (#37). */
  fromTurnIndex?: number;
}

/** A source a sent turn carried. Its minimal shape is the ADR 0012 contract:
 *  source kind, source id, the session/turn or node identity, and `frozenAt`.
 *  It sits beside the turn ref it belongs to (`turnNodeId` is stable across
 *  the pending → turn bind) so redo can re-derive the payload instead of
 *  re-sending a stored copy. */
export interface CanvasFrozenSourceRef {
  turnNodeId: string;
  frameId: string;
  sessionId: string;
  frozenAt: string;
  order: number;
  sourceKind: CanvasSourceKind;
  sourceId: string;
  sourceSessionId?: string;
  sourceTurnId?: string;
  sourceNodeId?: string;
}

/** A turn the composer created but the host has not named yet. The question
 *  is the one exception to "no turn content": the pending node cannot be
 *  re-derived from a host that does not know it yet, and a reload must show
 *  what the person typed. `turnId` doubles as the send idempotency key.
 *  `submittedAt` is set immediately before the prompt: only such a pending
 *  turn is resumed on reconnect, so an unsent draft is never fired by a
 *  reload. Staged and frozen source refs live beside this array, never inside
 *  the pending ref (#34). */
export interface CanvasDispatchSourceRef {
  /** The canvas branch node the subagent runs against. The dispatch turn
   *  carries this reference only; the branch payload is read through the
   *  read-only canvas tool (#47, ADR 0008). */
  sourceBranchNodeId: string;
}

export interface CanvasPendingTurnRef {
  nodeId: string;
  frameId: string;
  sessionId: string;
  turnId: string;
  index: number;
  question: string;
  position?: CanvasPosition;
  submittedAt?: string;
  /** Set on a draft created by "run as subagent". The send path freezes the
   *  branch and its upstream and starts the run after the host names the
   *  turn; a reload keeps the intent instead of treating it as a normal
   *  question (#47). */
  dispatchSource?: CanvasDispatchSourceRef;
}

export interface CanvasDocument {
  schemaVersion: number;
  canvasId: string;
  frames: CanvasFrameRef[];
  turns: CanvasTurnRef[];
  pendingTurns: CanvasPendingTurnRef[];
  /** Cross-context edges are the only record of a reference or injection:
   *  no canvas node stores a reference list (ADR 0006). */
  edges: CanvasEdgeRef[];
  /** Explicit staged refs (those with no edge), beside the pending refs. */
  stagedSources: CanvasStagedSourceRef[];
  /** Sources already sent, beside the turn refs they belong to (#34). */
  frozenSources: CanvasFrozenSourceRef[];
}

export interface CanvasFrameInput {
  frameId: string;
  sessionId: string;
  position: CanvasPosition;
  collapsed?: boolean;
  branchSource?: CanvasBranchSource;
  inheritedThroughIndex?: number;
}

export interface CanvasTurnRefInput {
  nodeId: string;
  frameId: string;
  sessionId: string;
  turnId: string;
  index: number;
  position?: CanvasPosition;
  collapsed?: boolean;
}

export interface CanvasPendingTurnRefInput {
  nodeId: string;
  frameId: string;
  sessionId: string;
  turnId: string;
  index: number;
  question: string;
  position?: CanvasPosition;
  submittedAt?: string;
  dispatchSource?: CanvasDispatchSourceRef;
}

export function emptyCanvasDocument(canvasId: string): CanvasDocument {
  return {
    schemaVersion: CANVAS_DOCUMENT_SCHEMA_VERSION,
    canvasId,
    frames: [],
    turns: [],
    pendingTurns: [],
    edges: [],
    stagedSources: [],
    frozenSources: [],
  };
}

export function canvasDocumentKey(canvasId: string): string {
  return `${CANVAS_DOCUMENT_KEY_PREFIX}${canvasId}`;
}

/** Parse and normalize a document. An absent, foreign or future-version
 *  document reads as `null` rather than being guessed at; unknown fields are
 *  dropped, which is how provider ids and anchors stay out of canvas data. */
export function parseCanvasDocument(raw: unknown): CanvasDocument | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion !== CANVAS_DOCUMENT_SCHEMA_VERSION) return null;
  if (typeof value.canvasId !== 'string' || value.canvasId.length === 0) return null;
  if (value.frames !== undefined && !Array.isArray(value.frames)) return null;
  if (value.turns !== undefined && !Array.isArray(value.turns)) return null;
  if (value.pendingTurns !== undefined && !Array.isArray(value.pendingTurns)) return null;
  if (value.edges !== undefined && !Array.isArray(value.edges)) return null;
  if (value.stagedSources !== undefined && !Array.isArray(value.stagedSources)) return null;
  if (value.frozenSources !== undefined && !Array.isArray(value.frozenSources)) return null;

  const frames: CanvasFrameRef[] = [];
  for (const frame of (value.frames as unknown[] | undefined) ?? []) {
    const ref = parseFrameRef(frame);
    if (ref) frames.push(ref);
  }
  const turns: CanvasTurnRef[] = [];
  for (const turn of (value.turns as unknown[] | undefined) ?? []) {
    const ref = parseTurnRef(turn);
    if (ref) turns.push(ref);
  }
  const pendingTurns: CanvasPendingTurnRef[] = [];
  for (const turn of (value.pendingTurns as unknown[] | undefined) ?? []) {
    const ref = parsePendingTurnRef(turn);
    if (ref) pendingTurns.push(ref);
  }
  const edges: CanvasEdgeRef[] = [];
  for (const edge of (value.edges as unknown[] | undefined) ?? []) {
    const ref = parseEdgeRef(edge);
    if (ref) edges.push(ref);
  }
  const stagedSources: CanvasStagedSourceRef[] = [];
  for (const source of (value.stagedSources as unknown[] | undefined) ?? []) {
    const ref = parseStagedSourceRef(source);
    if (ref) stagedSources.push(ref);
  }
  const frozenSources: CanvasFrozenSourceRef[] = [];
  for (const source of (value.frozenSources as unknown[] | undefined) ?? []) {
    const ref = parseFrozenSourceRef(source);
    if (ref) frozenSources.push(ref);
  }

  return {
    schemaVersion: CANVAS_DOCUMENT_SCHEMA_VERSION,
    canvasId: value.canvasId,
    frames,
    turns,
    pendingTurns,
    edges,
    stagedSources,
    frozenSources,
  };
}

function parseFrameRef(raw: unknown): CanvasFrameRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.frameId !== 'string' || typeof value.sessionId !== 'string') return null;
  const position = parsePosition(value.position);
  if (!position) return null;
  const ref: CanvasFrameRef = {
    frameId: value.frameId,
    sessionId: value.sessionId,
    position,
    collapsed: value.collapsed === true,
  };
  const branchSource = parseBranchSource(value.branchSource);
  if (branchSource) ref.branchSource = branchSource;
  if (typeof value.inheritedThroughIndex === 'number' && Number.isInteger(value.inheritedThroughIndex)) {
    ref.inheritedThroughIndex = value.inheritedThroughIndex;
  }
  return ref;
}

/** Rebuild a branch source from its allowed keys only: a frame is display
 *  state, and a stray provider anchor must not survive a round trip. */
function parseBranchSource(raw: unknown): CanvasBranchSource | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.sessionId !== 'string'
    || typeof value.turnId !== 'string'
    || typeof value.turnNodeId !== 'string'
  ) {
    return undefined;
  }
  const source: CanvasBranchSource = {
    sessionId: value.sessionId,
    turnId: value.turnId,
    turnNodeId: value.turnNodeId,
  };
  if (value.kind === 'redo') source.kind = 'redo';
  else if (value.kind === 'branch') source.kind = 'branch';
  return source;
}

function parseTurnRef(raw: unknown): CanvasTurnRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.nodeId !== 'string'
    || typeof value.frameId !== 'string'
    || typeof value.sessionId !== 'string'
    || typeof value.turnId !== 'string'
    || typeof value.index !== 'number'
  ) {
    return null;
  }
  const position = parsePosition(value.position);
  const ref: CanvasTurnRef = {
    nodeId: value.nodeId,
    frameId: value.frameId,
    sessionId: value.sessionId,
    turnId: value.turnId,
    index: value.index,
  };
  if (position) ref.position = position;
  if (value.collapsed === true) ref.collapsed = true;
  return ref;
}

function parsePendingTurnRef(raw: unknown): CanvasPendingTurnRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.nodeId !== 'string'
    || typeof value.frameId !== 'string'
    || typeof value.sessionId !== 'string'
    || typeof value.turnId !== 'string'
    || typeof value.index !== 'number'
    || typeof value.question !== 'string'
  ) {
    return null;
  }
  const ref: CanvasPendingTurnRef = {
    nodeId: value.nodeId,
    frameId: value.frameId,
    sessionId: value.sessionId,
    turnId: value.turnId,
    index: value.index,
    question: value.question,
  };
  const position = parsePosition(value.position);
  if (position) ref.position = position;
  if (typeof value.submittedAt === 'string' && value.submittedAt !== '') ref.submittedAt = value.submittedAt;
  const dispatchSource = value.dispatchSource as Record<string, unknown> | undefined;
  if (dispatchSource
    && typeof dispatchSource.sourceBranchNodeId === 'string'
    && dispatchSource.sourceBranchNodeId !== '') {
    ref.dispatchSource = { sourceBranchNodeId: dispatchSource.sourceBranchNodeId };
  }
  return ref;
}

const SOURCE_KINDS = new Set<CanvasSourceKind>(['session-turn', 'canvas-node', 'note', 'file', 'link']);

/** A staged ref is rebuilt from its allowed keys only. Content (a note body,
 *  a fetched page) never lives here. */
function parseStagedSourceRef(raw: unknown): CanvasStagedSourceRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.turnNodeId !== 'string'
    || typeof value.sessionId !== 'string'
    || typeof value.kind !== 'string'
    || !SOURCE_KINDS.has(value.kind as CanvasSourceKind)
    || typeof value.sourceId !== 'string'
    || typeof value.order !== 'number'
  ) {
    return null;
  }
  const ref: CanvasStagedSourceRef = {
    turnNodeId: value.turnNodeId,
    sessionId: value.sessionId,
    kind: value.kind as CanvasSourceKind,
    sourceId: value.sourceId,
    order: value.order,
  };
  if (typeof value.sourceNodeId === 'string') ref.sourceNodeId = value.sourceNodeId;
  if (typeof value.sourceSessionId === 'string') ref.sourceSessionId = value.sourceSessionId;
  if (typeof value.sourceTurnId === 'string') ref.sourceTurnId = value.sourceTurnId;
  if (typeof value.path === 'string') ref.path = value.path;
  if (typeof value.name === 'string') ref.name = value.name;
  if (typeof value.fromTurnIndex === 'number' && Number.isInteger(value.fromTurnIndex)) {
    ref.fromTurnIndex = value.fromTurnIndex;
  }
  return ref;
}

function parseFrozenSourceRef(raw: unknown): CanvasFrozenSourceRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.turnNodeId !== 'string'
    || typeof value.frameId !== 'string'
    || typeof value.sessionId !== 'string'
    || typeof value.frozenAt !== 'string'
    || typeof value.order !== 'number'
    || typeof value.sourceKind !== 'string'
    || !SOURCE_KINDS.has(value.sourceKind as CanvasSourceKind)
    || typeof value.sourceId !== 'string'
  ) {
    return null;
  }
  const ref: CanvasFrozenSourceRef = {
    turnNodeId: value.turnNodeId,
    frameId: value.frameId,
    sessionId: value.sessionId,
    frozenAt: value.frozenAt,
    order: value.order,
    sourceKind: value.sourceKind as CanvasSourceKind,
    sourceId: value.sourceId,
  };
  if (typeof value.sourceSessionId === 'string') ref.sourceSessionId = value.sourceSessionId;
  if (typeof value.sourceTurnId === 'string') ref.sourceTurnId = value.sourceTurnId;
  if (typeof value.sourceNodeId === 'string') ref.sourceNodeId = value.sourceNodeId;
  return ref;
}

const EDGE_STROKES = new Set<CanvasEdgeStroke>(['solid', 'dashed', 'dotted']);
const EDGE_KINDS = new Set<CanvasEdgeKind>(['reference', 'injection', 'continuation']);

/** An edge is rebuilt from its allowed keys like every other ref: a foreign
 *  field (an anchor, a cached payload) cannot survive a save/load round trip. */
function parseEdgeRef(raw: unknown): CanvasEdgeRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.edgeId !== 'string'
    || typeof value.source !== 'string'
    || typeof value.target !== 'string'
    || typeof value.stroke !== 'string'
    || !EDGE_STROKES.has(value.stroke as CanvasEdgeStroke)
    || typeof value.kind !== 'string'
    || !EDGE_KINDS.has(value.kind as CanvasEdgeKind)
  ) {
    return null;
  }
  const ref: CanvasEdgeRef = {
    edgeId: value.edgeId,
    source: value.source,
    target: value.target,
    stroke: value.stroke as CanvasEdgeStroke,
    kind: value.kind as CanvasEdgeKind,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
  };
  if (value.contextDepth === 'full') ref.contextDepth = 'full';
  if (typeof value.contextOrder === 'number') ref.contextOrder = value.contextOrder;
  return ref;
}

function parsePosition(raw: unknown): CanvasPosition | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.x !== 'number' || typeof value.y !== 'number') return null;
  return { x: value.x, y: value.y };
}

/** Add a frame, or update the display state of the one already bound to the
 *  session. Provider, cwd and title are deliberately not accepted: they are
 *  host facts, re-derived on every load. */
export function addFrame(doc: CanvasDocument, input: CanvasFrameInput): CanvasDocument {
  const frames = doc.frames.slice();
  const index = frames.findIndex((frame) => frame.sessionId === input.sessionId);
  const position = { x: input.position.x, y: input.position.y };
  if (index === -1) {
    const ref: CanvasFrameRef = {
      frameId: input.frameId,
      sessionId: input.sessionId,
      position,
      collapsed: input.collapsed === true,
    };
    if (input.branchSource) ref.branchSource = input.branchSource;
    if (input.inheritedThroughIndex !== undefined) ref.inheritedThroughIndex = input.inheritedThroughIndex;
    frames.push(ref);
  } else {
    // A branch fact is set at attach and never rewritten by a later move.
    frames[index] = {
      ...frames[index],
      frameId: frames[index].frameId,
      sessionId: input.sessionId,
      position,
      collapsed: input.collapsed ?? frames[index].collapsed,
      ...(input.branchSource ? { branchSource: input.branchSource } : {}),
      ...(input.inheritedThroughIndex !== undefined
        ? { inheritedThroughIndex: input.inheritedThroughIndex }
        : {}),
    };
  }
  return { ...doc, frames };
}

export function setFrameCollapsed(doc: CanvasDocument, sessionId: string, collapsed: boolean): CanvasDocument {
  return {
    ...doc,
    frames: doc.frames.map((frame) => (frame.sessionId === sessionId ? { ...frame, collapsed } : frame)),
  };
}

/** Move a frame without touching the session it is bound to. */
export function moveFrame(doc: CanvasDocument, sessionId: string, position: CanvasPosition): CanvasDocument {
  return {
    ...doc,
    frames: doc.frames.map((frame) => (
      frame.sessionId === sessionId ? { ...frame, position: { x: position.x, y: position.y } } : frame
    )),
  };
}

/** A cwd change replaces the blank session but keeps the frame: every turn
 *  ref follows the new session id, and node ids, positions and edges survive. */
export function rebindSession(doc: CanvasDocument, oldSessionId: string, newSessionId: string): CanvasDocument {
  return {
    ...doc,
    frames: doc.frames.map((frame) => (
      frame.sessionId === oldSessionId ? { ...frame, sessionId: newSessionId } : frame
    )),
    turns: doc.turns.map((turn) => (
      turn.sessionId === oldSessionId ? { ...turn, sessionId: newSessionId } : turn
    )),
    pendingTurns: doc.pendingTurns.map((turn) => (
      turn.sessionId === oldSessionId ? { ...turn, sessionId: newSessionId } : turn
    )),
    // Turn node ids embed the session id, so an endpoint must follow a rebind
    // or a blank's pending edge would dangle after a cwd change.
    edges: doc.edges.map((edge) => ({
      ...edge,
      source: rebindNodeId(edge.source, oldSessionId, newSessionId),
      target: rebindNodeId(edge.target, oldSessionId, newSessionId),
    })),
    stagedSources: doc.stagedSources.map((source) => (
      source.sessionId === oldSessionId
        ? {
          ...source,
          sessionId: newSessionId,
          turnNodeId: rebindNodeId(source.turnNodeId, oldSessionId, newSessionId),
        }
        : source
    )),
    // A blank session has no sent turns, but binding state must stay
    // internally consistent if a ref ever exists.
    frozenSources: doc.frozenSources.map((source) => (
      source.sessionId === oldSessionId
        ? {
          ...source,
          sessionId: newSessionId,
          frameId: source.frameId === `session-frame:${oldSessionId}` ? `session-frame:${newSessionId}` : source.frameId,
          turnNodeId: rebindNodeId(source.turnNodeId, oldSessionId, newSessionId),
        }
        : source
    )),
  };
}

function rebindNodeId(nodeId: string, oldSessionId: string, newSessionId: string): string {
  const turnPrefix = `session-turn:${oldSessionId}:`;
  if (nodeId.startsWith(turnPrefix)) return `session-turn:${newSessionId}:${nodeId.slice(turnPrefix.length)}`;
  if (nodeId === `session-frame:${oldSessionId}`) return `session-frame:${newSessionId}`;
  return nodeId;
}

/** Turning a session frame back into canvas-native layout keeps its refs but
 *  unlinks them from the session. Every edge touching that frame's turns goes
 *  with it: an edge whose endpoint no longer exists would be a dangling line. */
export function unbindSession(doc: CanvasDocument, sessionId: string): CanvasDocument {
  const turnPrefix = `session-turn:${sessionId}:`;
  const frameId = `session-frame:${sessionId}`;
  const touchesSession = (nodeId: string): boolean => nodeId.startsWith(turnPrefix) || nodeId === frameId;
  return {
    ...doc,
    frames: doc.frames.filter((frame) => frame.sessionId !== sessionId),
    turns: doc.turns.filter((turn) => turn.sessionId !== sessionId),
    pendingTurns: doc.pendingTurns.filter((turn) => turn.sessionId !== sessionId),
    edges: doc.edges.filter((edge) => !touchesSession(edge.source) && !touchesSession(edge.target)),
    stagedSources: doc.stagedSources.filter((source) => source.sessionId !== sessionId),
    frozenSources: doc.frozenSources.filter((source) => source.sessionId !== sessionId),
  };
}

export function removeSession(doc: CanvasDocument, sessionId: string): CanvasDocument {
  return unbindSession(doc, sessionId);
}

export function upsertTurnRef(doc: CanvasDocument, input: CanvasTurnRefInput): CanvasDocument {
  const turns = doc.turns.slice();
  const index = turns.findIndex((turn) => turn.nodeId === input.nodeId);
  const ref: CanvasTurnRef = {
    nodeId: input.nodeId,
    frameId: input.frameId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    index: input.index,
  };
  if (input.position) ref.position = { x: input.position.x, y: input.position.y };
  if (input.collapsed !== undefined) ref.collapsed = input.collapsed;
  if (index === -1) turns.push(ref);
  else turns[index] = { ...turns[index], ...ref };
  return { ...doc, turns };
}

export function upsertPendingTurnRef(
  doc: CanvasDocument,
  input: CanvasPendingTurnRefInput,
): CanvasDocument {
  const pendingTurns = doc.pendingTurns.slice();
  const index = pendingTurns.findIndex((turn) => turn.nodeId === input.nodeId);
  const ref: CanvasPendingTurnRef = {
    nodeId: input.nodeId,
    frameId: input.frameId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    index: input.index,
    question: input.question,
  };
  if (input.position) ref.position = { x: input.position.x, y: input.position.y };
  if (input.submittedAt) ref.submittedAt = input.submittedAt;
  if (input.dispatchSource) ref.dispatchSource = { ...input.dispatchSource };
  if (index === -1) pendingTurns.push(ref);
  else pendingTurns[index] = { ...pendingTurns[index], ...ref };
  return { ...doc, pendingTurns };
}

/** The explicitly staged refs of one pending turn, in staged order. */
export function stagedSourcesOf(doc: CanvasDocument, turnNodeId: string): CanvasStagedSourceRef[] {
  return doc.stagedSources
    .filter((source) => source.turnNodeId === turnNodeId)
    .sort((left, right) => left.order - right.order);
}

/** Replace every explicitly staged source on one pending turn. */
export function replaceStagedSources(
  doc: CanvasDocument,
  turnNodeId: string,
  refs: readonly CanvasStagedSourceRef[],
): CanvasDocument {
  const others = doc.stagedSources.filter((source) => source.turnNodeId !== turnNodeId);
  return { ...doc, stagedSources: [...others, ...refs] };
}

/** The frozen refs one sent turn carries, in payload order. */
export function frozenSourcesOf(doc: CanvasDocument, turnNodeId: string): CanvasFrozenSourceRef[] {
  return doc.frozenSources
    .filter((source) => source.turnNodeId === turnNodeId)
    .sort((left, right) => left.order - right.order);
}

/** Replace one turn's frozen refs. A retry keeps the first freeze: the refs
 *  were written before the prompt, so re-sending must not restamp them. */
export function replaceFrozenSources(
  doc: CanvasDocument,
  turnNodeId: string,
  refs: readonly CanvasFrozenSourceRef[],
): CanvasDocument {
  const others = doc.frozenSources.filter((source) => source.turnNodeId !== turnNodeId);
  return { ...doc, frozenSources: [...others, ...refs] };
}

export function removeFrozenSources(doc: CanvasDocument, turnNodeId: string): CanvasDocument {
  return { ...doc, frozenSources: doc.frozenSources.filter((source) => source.turnNodeId !== turnNodeId) };
}

export function removePendingTurnRef(doc: CanvasDocument, nodeId: string): CanvasDocument {
  return {
    ...doc,
    pendingTurns: doc.pendingTurns.filter((turn) => turn.nodeId !== nodeId),
    stagedSources: doc.stagedSources.filter((source) => source.turnNodeId !== nodeId),
  };
}

/** Add or replace one edge by id. Replacing is only for CRUD bookkeeping;
 *  depth is never rewritten by a later gesture, so callers remove and redraw
 *  instead of editing `contextDepth`. */
export function addCanvasEdge(doc: CanvasDocument, edge: CanvasEdgeRef): CanvasDocument {
  const edges = doc.edges.slice();
  const index = edges.findIndex((candidate) => candidate.edgeId === edge.edgeId);
  if (index === -1) edges.push(edge);
  else edges[index] = edge;
  return { ...doc, edges };
}

export function removeCanvasEdge(doc: CanvasDocument, edgeId: string): CanvasDocument {
  return { ...doc, edges: doc.edges.filter((edge) => edge.edgeId !== edgeId) };
}

/** Reorder staged injection chips: only `contextOrder` changes, never depth. */
export function setCanvasEdgeContextOrders(
  doc: CanvasDocument,
  orders: ReadonlyMap<string, number>,
): CanvasDocument {
  if (orders.size === 0) return doc;
  return {
    ...doc,
    edges: doc.edges.map((edge) => (
      orders.has(edge.edgeId) ? { ...edge, contextOrder: orders.get(edge.edgeId) } : edge
    )),
  };
}

export function removeCanvasEdges(doc: CanvasDocument, edgeIds: Iterable<string>): CanvasDocument {
  const doomed = new Set(edgeIds);
  if (doomed.size === 0) return doc;
  return { ...doc, edges: doc.edges.filter((edge) => !doomed.has(edge.edgeId)) };
}

/** Remove every edge whose either endpoint satisfies the predicate. */
export function removeCanvasEdgesTouching(
  doc: CanvasDocument,
  predicate: (nodeId: string) => boolean,
): CanvasDocument {
  return {
    ...doc,
    edges: doc.edges.filter((edge) => !predicate(edge.source) && !predicate(edge.target)),
  };
}

export function turnRefsOf(doc: CanvasDocument): CanvasTurnRef[] {
  return doc.turns;
}

export function pendingTurnRefsOf(doc: CanvasDocument): CanvasPendingTurnRef[] {
  return doc.pendingTurns;
}

/** The storage primitives the document needs; idb-keyval and the S1 memory
 *  store both satisfy this. */
export interface CanvasDocumentStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

/** Absent and unreadable are different facts: an absent document is a fresh
 *  canvas, while a corrupt or future-version one must be set aside rather than
 *  overwritten by the next save. */
export type CanvasDocumentRead =
  | { state: 'absent'; document: null }
  | { state: 'ok'; document: CanvasDocument }
  | { state: 'invalid'; document: null };

export async function readCanvasDocument(
  storage: CanvasDocumentStorage,
  canvasId: string,
): Promise<CanvasDocumentRead> {
  const raw = await storage.get(canvasDocumentKey(canvasId));
  if (raw === undefined || raw === null) return { state: 'absent', document: null };
  const document = parseCanvasDocument(raw);
  return document ? { state: 'ok', document } : { state: 'invalid', document: null };
}

export async function loadCanvasDocument(
  storage: CanvasDocumentStorage,
  canvasId: string,
): Promise<CanvasDocument | null> {
  const read = await readCanvasDocument(storage, canvasId);
  return read.document;
}

/** Validate on the way out as well as in: the stored form is exactly the
 *  schema, so no caller can smuggle an anchor into the document. */
export async function saveCanvasDocument(
  storage: CanvasDocumentStorage,
  doc: CanvasDocument,
): Promise<CanvasDocument> {
  const normalized = parseCanvasDocument(doc);
  if (!normalized) throw new Error(`invalid canvas document: ${doc.canvasId}`);
  await storage.set(canvasDocumentKey(normalized.canvasId), normalized);
  return normalized;
}

/** The old thoughtdag keys, exposed so the UI can offer cleanup only when
 *  there is something to clean. */
export async function legacyCanvasStorageKeys(storage: CanvasDocumentStorage): Promise<string[]> {
  const keys = await storage.keys();
  return keys.filter((key) => key === 'thoughtdag' || key.startsWith('thoughtdag:'));
}

/** Explicit legacy cleanup, never automatic. Only thoughtdag's old keys are
 *  touched; the new namespace and anything unrelated are left alone. */
export async function cleanupLegacyCanvasStorage(storage: CanvasDocumentStorage): Promise<string[]> {
  const legacy = await legacyCanvasStorageKeys(storage);
  for (const key of legacy) await storage.del(key);
  return legacy;
}

/** The derive helper lives here so callers can size a frame from its member
 *  rectangles without importing the projection reducer. */
export type { Rect };
