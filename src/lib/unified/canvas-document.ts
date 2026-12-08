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

export interface CanvasFrameRef {
  frameId: string;
  sessionId: string;
  position: CanvasPosition;
  collapsed: boolean;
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

/** A turn the composer created but the host has not named yet. The question
 *  is the one exception to "no turn content": the pending node cannot be
 *  re-derived from a host that does not know it yet, and a reload must show
 *  what the person typed. `turnId` doubles as the send idempotency key.
 *  `submittedAt` is set immediately before the prompt: only such a pending
 *  turn is resumed on reconnect, so an unsent draft is never fired by a
 *  reload. Staged/frozen references are #34's to persist. */
export interface CanvasPendingTurnRef {
  nodeId: string;
  frameId: string;
  sessionId: string;
  turnId: string;
  index: number;
  question: string;
  position?: CanvasPosition;
  submittedAt?: string;
}

export interface CanvasDocument {
  schemaVersion: number;
  canvasId: string;
  frames: CanvasFrameRef[];
  turns: CanvasTurnRef[];
  pendingTurns: CanvasPendingTurnRef[];
}

export interface CanvasFrameInput {
  frameId: string;
  sessionId: string;
  position: CanvasPosition;
  collapsed?: boolean;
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
}

export function emptyCanvasDocument(canvasId: string): CanvasDocument {
  return {
    schemaVersion: CANVAS_DOCUMENT_SCHEMA_VERSION,
    canvasId,
    frames: [],
    turns: [],
    pendingTurns: [],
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

  return {
    schemaVersion: CANVAS_DOCUMENT_SCHEMA_VERSION,
    canvasId: value.canvasId,
    frames,
    turns,
    pendingTurns,
  };
}

function parseFrameRef(raw: unknown): CanvasFrameRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.frameId !== 'string' || typeof value.sessionId !== 'string') return null;
  const position = parsePosition(value.position);
  if (!position) return null;
  return {
    frameId: value.frameId,
    sessionId: value.sessionId,
    position,
    collapsed: value.collapsed === true,
  };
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
    frames.push({
      frameId: input.frameId,
      sessionId: input.sessionId,
      position,
      collapsed: input.collapsed === true,
    });
  } else {
    frames[index] = {
      frameId: frames[index].frameId,
      sessionId: input.sessionId,
      position,
      collapsed: input.collapsed ?? frames[index].collapsed,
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
  };
}

/** Turning a session frame back into canvas-native layout keeps its refs but
 *  unlinks them from the session. */
export function unbindSession(doc: CanvasDocument, sessionId: string): CanvasDocument {
  return {
    ...doc,
    frames: doc.frames.filter((frame) => frame.sessionId !== sessionId),
    turns: doc.turns.filter((turn) => turn.sessionId !== sessionId),
    pendingTurns: doc.pendingTurns.filter((turn) => turn.sessionId !== sessionId),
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
  if (index === -1) pendingTurns.push(ref);
  else pendingTurns[index] = { ...pendingTurns[index], ...ref };
  return { ...doc, pendingTurns };
}

export function removePendingTurnRef(doc: CanvasDocument, nodeId: string): CanvasDocument {
  return { ...doc, pendingTurns: doc.pendingTurns.filter((turn) => turn.nodeId !== nodeId) };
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
