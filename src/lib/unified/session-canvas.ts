// The canvas-side session layer: projection + versioned document + the
// provider, glued into React Flow nodes (#29).
//
// This module owns the lifetime the pure pieces deliberately avoid: one
// controller per canvas that loads its document, reads each bound session,
// follows its event stream, and lays turns out inside the frame. Positions and
// collapse are canvas display state, so they live in the document; everything
// else is re-derived from the host on every load.
//
// Session nodes are not project nodes: they are appended to React Flow's view
// and never enter the project store, so a reload always re-reads the session
// instead of trusting a snapshot in canvas data (ADR 0005).

import type { NodeChange } from '@xyflow/react';
import type {
  RuntimeState,
  SessionProvider,
  SessionSnapshot,
  TurnSnapshot,
} from './contract';
import { SessionError, asSessionError } from './contract';
import {
  FRAME_HEADER_HEIGHT,
  FRAME_MIN_WIDTH,
  FRAME_PADDING,
  PENDING_TURN_PREFIX,
  SessionProjection,
  deriveFrameBounds,
  isPendingTurn,
  type FrameProjection,
  type Rect,
  type TurnProjection,
} from './projection';
import {
  addFrame,
  canvasDocumentKey,
  emptyCanvasDocument,
  moveFrame,
  parseCanvasDocument,
  readCanvasDocument,
  saveCanvasDocument,
  setFrameCollapsed,
  upsertTurnRef,
  type CanvasDocument,
  type CanvasDocumentStorage,
  type CanvasFrameRef,
  type CanvasPosition,
  type CanvasTurnRef,
} from './canvas-document';
import { reconfigureBlankFrame, type NewSessionDraft } from './new-session';

export const SESSION_TURN_WIDTH = 420;
export const SESSION_TURN_HEIGHT = 184;
export const SESSION_TURN_GAP = 16;
/** The footer that holds the composer; the frame reserves it below its turns. */
export const SESSION_COMPOSER_HEIGHT = 72;

const LIFECYCLE_STATUS = new Set<SessionSnapshot['status']>([
  'tombstone',
  'unregistered',
  'unavailable',
  'archived',
  'converted',
  'orphaned',
]);

const FRAME_LAYOUT = {
  padding: FRAME_PADDING,
  headerHeight: FRAME_HEADER_HEIGHT,
  minWidth: FRAME_MIN_WIDTH,
} as const;
const TURN_STRIDE = SESSION_TURN_HEIGHT + SESSION_TURN_GAP;

/** The position of a turn directly below `position`. */
const turnBelow = (position: CanvasPosition): CanvasPosition =>
  ({ x: position.x, y: position.y + TURN_STRIDE });

export interface SessionToolView {
  id: string;
  name: string;
  status: string;
  result?: string;
}

export interface SessionFrameData {
  stepKind: 'session-frame';
  sessionId: string;
  frameId: string;
  provider: string;
  cwd?: string;
  title?: string;
  status: FrameProjection['status'];
  runtime?: RuntimeState;
  collapsed: boolean;
  turnCount: number;
  summary: string;
  canConfigure: boolean;
  /** A send is in flight from this canvas. */
  sending: boolean;
  /** Last send/cancel failure, shown inline until the next attempt. */
  sendError?: string;
  canSend: boolean;
  /** The frame reserves and renders its composer. */
  showComposer: boolean;
  hasRunningTurn: boolean;
  runningTurnId?: string;
  onToggleCollapse?: (sessionId: string) => void;
  onConfigure?: (sessionId: string) => void;
  onSend?: (sessionId: string, question: string) => void;
  onCancel?: (sessionId: string, turnId: string) => void;
}

export interface SessionTurnData {
  stepKind: 'session-turn';
  sessionId: string;
  turnId: string;
  index: number;
  status: TurnProjection['status'];
  question?: string;
  answer?: string;
  tools: SessionToolView[];
  transientText?: string;
  transientThinking?: string;
}

export type SessionNodeData = SessionFrameData | SessionTurnData;

export interface SessionFlowNode {
  id: string;
  type: 'thought';
  position: CanvasPosition;
  style: { width: number; height: number };
  data: SessionNodeData;
  selected?: boolean;
  draggable?: boolean;
  zIndex?: number;
}

export interface SessionCanvasOptions {
  provider: SessionProvider | null;
  storage: CanvasDocumentStorage | null;
  canvasId: string;
  /** Placement for a frame created from the dialog. */
  placement?: () => CanvasPosition;
  /** Header affordances; the canvas layer stays free of React state. */
  onToggleCollapse?: (sessionId: string) => void;
  onConfigure?: (sessionId: string) => void;
}

interface TurnLayout {
  turn: TurnProjection;
  ref: CanvasTurnRef;
  position: CanvasPosition;
  size: { width: number; height: number };
}

/** `session-frame:<sessionId>` is stable for the life of a session, and a
 *  cwd rebind keeps the existing frame id (ADR 0010). */
export function frameNodeId(sessionId: string): string {
  return `session-frame:${sessionId}`;
}

export class SessionCanvas {
  readonly canvasId: string;
  private readonly provider: SessionProvider | null;
  private readonly storage: CanvasDocumentStorage | null;
  private placement: () => CanvasPosition;
  private onToggleCollapse: ((sessionId: string) => void) | undefined;
  private onConfigure: ((sessionId: string) => void) | undefined;

  private projection = new SessionProjection();
  private doc: CanvasDocument;
  private listeners = new Set<() => void>();
  private version = 0;

  private disposed = false;
  /** Another tab owns this canvas, or the stored document is unreadable. */
  private readOnly = false;
  private releaseLock: (() => void) | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private commitTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly streams = new Map<string, { stop: () => void }>();
  private readonly selected = new Set<string>();
  /** Drag positions not yet committed to the document. */
  private readonly pendingPositions = new Map<string, CanvasPosition>();
  /** sessionId -> the pending node a send is waiting on. */
  private readonly sending = new Map<string, { pendingTurnId: string }>();
  private readonly sendErrors = new Map<string, string>();

  constructor(options: SessionCanvasOptions) {
    this.canvasId = options.canvasId;
    this.provider = options.provider;
    this.storage = options.storage;
    this.placement = options.placement ?? (() => ({ x: 120, y: 120 }));
    this.onToggleCollapse = options.onToggleCollapse;
    this.onConfigure = options.onConfigure;
    this.doc = emptyCanvasDocument(options.canvasId);
  }

  get enabled(): boolean {
    return this.provider !== null && this.storage !== null;
  }

  /** False when another tab owns the canvas or its document is unreadable. */
  get writable(): boolean {
    return !this.readOnly;
  }

  /** Latest React callbacks, synced after render so the controller never
   *  reads values that were only meaningful during a previous render. */
  setCallbacks(callbacks: {
    placement?: () => CanvasPosition;
    onToggleCollapse?: (sessionId: string) => void;
    onConfigure?: (sessionId: string) => void;
  }): void {
    if (callbacks.placement) this.placement = callbacks.placement;
    this.onToggleCollapse = callbacks.onToggleCollapse;
    this.onConfigure = callbacks.onConfigure;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  private notify(): void {
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }

  async load(): Promise<void> {
    if (!this.enabled) return;
    this.disposed = false;
    try {
      this.readOnly = !(await this.acquireDocumentLock());
      const read = this.storage
        ? await readCanvasDocument(this.storage, this.canvasId)
        : { state: 'absent' as const, document: null };
      // A corrupt or future-version document is set aside, not overwritten:
      // the canvas stays readable but stops writing until it is repaired.
      if (read.state === 'invalid') this.readOnly = true;
      this.doc = read.document ?? emptyCanvasDocument(this.canvasId);
      this.notify();
      await Promise.all(this.doc.frames.map((frame) => this.refresh(frame.sessionId)));
    } catch (error) {
      console.warn('[session-canvas] load failed', error);
    }
  }

  /** One writing tab per canvas (ADR 0005). Where Web Locks is unavailable
   *  (plain web builds, tests) the tab is the writer. */
  private async acquireDocumentLock(): Promise<boolean> {
    if (this.releaseLock) return true;
    if (typeof navigator === 'undefined' || !navigator.locks) return true;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const acquired = await new Promise<boolean>((resolve) => {
      void navigator.locks.request(
        `thoughtdag:canvas:${this.canvasId}`,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) {
            resolve(false);
            return;
          }
          resolve(true);
          await held;
        },
      );
    });
    if (acquired) this.releaseLock = release;
    return acquired;
  }

  dispose(): void {
    this.disposed = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.commitTimer) clearTimeout(this.commitTimer);
    this.saveTimer = null;
    this.commitTimer = null;
    for (const stream of this.streams.values()) stream.stop();
    this.streams.clear();
    // Closing the canvas releases every runtime immediately (ADR 0011). The
    // DSH sessions stay; the next time this canvas opens, a send resumes them.
    if (this.provider && typeof this.provider.releaseRuntime === 'function') {
      for (const frame of this.projection.frames()) {
        void Promise.resolve(this.provider.releaseRuntime(frame.sessionId)).catch(() => {});
      }
    }
    const release = this.releaseLock;
    this.releaseLock = null;
    void this.flush().finally(() => release?.());
  }

  /** Force the pending document write now (used by tests and page teardown). */
  async persist(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await this.flush();
  }

  // ---- canvas reads -------------------------------------------------------

  frames(): FrameProjection[] {
    return this.projection.frames();
  }

  frameOf(sessionId: string): FrameProjection | undefined {
    return this.projection.frame(sessionId);
  }

  /** Session node ids currently on the canvas; used to split node changes
   *  between the project store and this layer. */
  owns(nodeId: string): boolean {
    return nodeId.startsWith('session-frame:') || nodeId.startsWith('session-turn:');
  }

  nodes(): SessionFlowNode[] {
    const out: SessionFlowNode[] = [];
    for (const frame of this.projection.frames()) {
      const frameRef = this.doc.frames.find((candidate) => candidate.sessionId === frame.sessionId);
      if (!frameRef) continue;
      const layout = this.turnLayout(frame, frameRef);
      const bounds = deriveFrameBounds(layout.map((entry) => this.rectOf(entry)), {
        ...FRAME_LAYOUT,
        collapsed: frame.collapsed,
      });
      const framePosition = layout.length > 0
        ? { x: bounds.x, y: bounds.y }
        : this.pendingPositions.get(frameRef.frameId) ?? frameRef.position;
      const runningTurn = frame.turns.find((turn) => turn.status === 'running' || turn.status === 'pending');
      const composer = !frame.collapsed && this.hasComposer(frame);
      const height = frame.collapsed
        ? FRAME_HEADER_HEIGHT
        : Math.max(bounds.height, FRAME_HEADER_HEIGHT + FRAME_PADDING + (composer ? SESSION_COMPOSER_HEIGHT : 0));
      out.push({
        id: frameRef.frameId,
        type: 'thought',
        position: framePosition,
        style: {
          width: Math.max(bounds.width, FRAME_MIN_WIDTH),
          height,
        },
        data: {
          stepKind: 'session-frame',
          sessionId: frame.sessionId,
          frameId: frameRef.frameId,
          provider: frame.provider,
          cwd: frame.cwd,
          title: frame.title,
          status: frame.status,
          runtime: frame.runtime,
          collapsed: frame.collapsed,
          turnCount: frame.turns.length,
          summary: sessionSummary(frame),
          canConfigure: this.canConfigure(frame.sessionId),
          sending: this.sending.has(frame.sessionId),
          sendError: this.sendErrors.get(frame.sessionId),
          canSend: this.canSend(frame),
          showComposer: composer,
          hasRunningTurn: runningTurn !== undefined,
          // The host can only interrupt a turn it has named; a pending node is
          // still local optimism and must not become a cancel target.
          runningTurnId: runningTurn?.status === 'running' ? runningTurn.turnId : undefined,
          onToggleCollapse: this.onToggleCollapse,
          onConfigure: this.onConfigure,
          onSend: this.handleSend,
          onCancel: this.handleCancel,
        },
        selected: this.selected.has(frameRef.frameId),
        draggable: true,
        zIndex: -1,
      });
      if (frame.collapsed) continue;
      for (const entry of layout) {
        out.push({
          id: entry.ref.nodeId,
          type: 'thought',
          position: entry.position,
          style: { width: entry.size.width, height: entry.size.height },
          data: {
            stepKind: 'session-turn',
            sessionId: frame.sessionId,
            turnId: entry.turn.turnId,
            index: entry.turn.index,
            status: entry.turn.status,
            question: entry.turn.question,
            answer: entry.turn.answer,
            tools: entry.turn.tools.map((tool) => ({
              id: tool.id,
              name: tool.name,
              status: tool.status ?? 'running',
              result: typeof tool.result === 'string' ? tool.result : undefined,
            })),
            transientText: entry.turn.transientText,
            transientThinking: entry.turn.transientThinking,
          },
          selected: this.selected.has(entry.ref.nodeId),
          draggable: true,
        });
      }
    }
    return out;
  }

  // ---- lifecycle actions --------------------------------------------------

  /** Attach a session the dialog already created. The frame is placed at the
   *  supplied spot and its content is read from the host immediately. */
  async attachCreated(
    created: { sessionId: string; warning?: string },
    input: NewSessionDraft,
    position: CanvasPosition = this.placement(),
  ): Promise<{ sessionId: string; warning?: string }> {
    this.doc = addFrame(this.doc, {
      frameId: frameNodeId(created.sessionId),
      sessionId: created.sessionId,
      position,
    });
    this.saveSoon();
    this.notify();
    await this.refresh(created.sessionId, {
      sessionId: created.sessionId,
      provider: input.provider,
      title: input.title || undefined,
      cwd: input.cwd,
      lease: 'owned',
      link: 'linked',
      status: 'blank',
      cursor: 0,
      capabilities: { blankReconfigure: true, blankDiscard: true },
      turns: [],
    });
    return created;
  }

  /** Before the first turn a blank session can be reconfigured. A provider
   *  change keeps the session id and the frame; a cwd change replaces the
   *  session and rebinds the same frame, so node ids and positions survive. */
  async reconfigure(
    sessionId: string,
    input: NewSessionDraft,
  ): Promise<{ sessionId: string; warning?: string }> {
    if (!this.provider) throw new SessionError('unsupported', 'no session provider');
    const outcome = await reconfigureBlankFrame(this.provider, this.doc, sessionId, {
      provider: input.provider,
      cwd: input.cwd,
      title: input.title.trim() || undefined,
      model: input.model,
      permissionMode: input.permissionMode,
    });
    this.doc = outcome.doc;
    this.saveSoon();
    if (outcome.rebound) {
      this.stopFollowing(sessionId);
      this.projection.remove(sessionId);
      this.notify();
      await this.refresh(outcome.result.sessionId, {
        sessionId: outcome.result.sessionId,
        provider: input.provider,
        title: input.title || undefined,
        cwd: input.cwd,
        lease: 'owned',
        link: 'linked',
        status: 'blank',
        cursor: 0,
        capabilities: { blankReconfigure: true, blankDiscard: true },
        turns: [],
      });
    } else {
      this.stopFollowing(sessionId);
      await this.refresh(sessionId);
    }
    return { sessionId: outcome.result.sessionId, warning: outcome.result.warning };
  }

  setCollapsed(sessionId: string, collapsed: boolean): void {
    this.projection.setCollapsed(sessionId, collapsed);
    this.doc = setFrameCollapsed(this.doc, sessionId, collapsed);
    this.saveSoon();
    this.notify();
  }

  canConfigure(sessionId: string): boolean {
    const frame = this.projection.frame(sessionId);
    return Boolean(
      frame
      && frame.status === 'blank'
      && frame.turns.length === 0
      && frame.capabilities.blankReconfigure === true,
    );
  }

  /** The provider can take a turn for this frame: it implements send and the
   *  session is not in a lifecycle end state. */
  private sendable(frame: FrameProjection): boolean {
    return Boolean(
      this.provider
      && typeof this.provider.send === 'function'
      && !LIFECYCLE_STATUS.has(frame.status),
    );
  }

  /** Whether the frame can take a turn right now: the canvas must be the
   *  writer and the session must be owned. The host still owns the
   *  one-in-flight rule. */
  canSend(frame: FrameProjection): boolean {
    return this.sendable(frame) && this.writable && frame.lease === 'owned';
  }

  private hasComposer(frame: FrameProjection): boolean {
    return this.sendable(frame);
  }

  private readonly handleSend = (sessionId: string, question: string): void => {
    void this.sendTurn(sessionId, question);
  };

  private readonly handleCancel = (sessionId: string, turnId: string): void => {
    void this.cancelTurn(sessionId, turnId);
  };

  /** Send one question. The canvas owns the optimistic pending node: it is
   *  inserted immediately with a stable node id, then renamed to the host's
   *  turn id once the send resolves, so the node the person is looking at is
   *  the node the stream updates (#30). */
  async sendTurn(sessionId: string, question: string): Promise<void> {
    const text = question.trim();
    const frame = this.projection.frame(sessionId);
    if (!text || !this.provider || !frame) return;
    if (this.sending.has(sessionId)) {
      this.sendErrors.set(sessionId, 'turn-in-progress');
      this.notify();
      return;
    }
    if (!this.canSend(frame)) {
      this.sendErrors.set(sessionId, frame.lease === 'owned' ? 'session-not-writable' : 'lease-conflict');
      this.notify();
      return;
    }

    const previousRuntime = frame.runtime;
    // Only a cold or released session resumes; a live runtime serves the next
    // turn without a spawn, so the frame must not flash "Resuming…".
    const startingRuntime = previousRuntime === undefined || previousRuntime === 'released';
    const pendingTurnId = `${PENDING_TURN_PREFIX}${uniqueId()}`;
    const index = frame.turns.reduce((max, turn) => Math.max(max, turn.index), 0) + 1;
    this.projection.addPendingTurn(sessionId, { turnId: pendingTurnId, index, question: text });
    if (startingRuntime) this.projection.setRuntime(sessionId, 'starting');
    this.sending.set(sessionId, { pendingTurnId });
    this.sendErrors.delete(sessionId);
    this.ensureTurnRefs(sessionId);
    this.notify();

    try {
      const result = await this.provider.send(sessionId, {
        question: text,
        idempotencyKey: pendingTurnId,
      });
      this.projection.bindPendingTurn(sessionId, pendingTurnId, result.turnId);
      this.projection.setRuntime(sessionId, 'live');
      const ref = this.doc.turns.find(
        (turn) => turn.sessionId === sessionId && turn.turnId === pendingTurnId,
      );
      if (ref) this.doc = upsertTurnRef(this.doc, { ...ref, turnId: result.turnId });
      this.saveSoon();
    } catch (error) {
      this.projection.removePendingTurn(sessionId, pendingTurnId);
      this.projection.setRuntime(sessionId, previousRuntime);
      if (this.provider) this.doc = {
        ...this.doc,
        turns: this.doc.turns.filter(
          (turn) => !(turn.sessionId === sessionId && turn.turnId === pendingTurnId),
        ),
      };
      // The composer maps known codes to localized copy, so a refused send
      // stores the code itself; anything else keeps the host's message.
      const failure = asSessionError(error);
      this.sendErrors.set(
        sessionId,
        failure.code === 'turn-in-progress' ? 'turn-in-progress' : failure.message,
      );
      this.saveSoon();
    } finally {
      this.sending.delete(sessionId);
      this.notify();
    }
  }

  async cancelTurn(sessionId: string, turnId: string): Promise<void> {
    if (!this.provider || typeof this.provider.cancelTurn !== 'function') return;
    // A pending node has no host turn to interrupt yet; the send owns it.
    if (isPendingTurn(turnId)) return;
    try {
      await this.provider.cancelTurn(sessionId, turnId);
      this.sendErrors.delete(sessionId);
    } catch (error) {
      this.sendErrors.set(sessionId, asSessionError(error).message);
    }
    this.notify();
  }

  /** Release the session's runtime immediately (frame/canvas teardown). The
   *  DSH session and its log are untouched; the next send resumes it. */
  async releaseRuntime(sessionId: string): Promise<void> {
    if (!this.provider || typeof this.provider.releaseRuntime !== 'function') return;
    try {
      await this.provider.releaseRuntime(sessionId);
      this.projection.setRuntime(sessionId, 'released');
    } catch (error) {
      this.sendErrors.set(sessionId, asSessionError(error).message);
    }
    this.notify();
  }

  // ---- React Flow changes -------------------------------------------------

  /** Apply the changes React Flow produced for session nodes. Position changes
   *  move the frame's members with the frame, exactly like a container. */
  applyChanges(changes: NodeChange[]): void {
    let changed = false;
    for (const change of changes) {
      if (!('id' in change) || !this.owns(change.id)) continue;
      if (change.type === 'select') {
        if (change.selected) this.selected.add(change.id);
        else this.selected.delete(change.id);
        changed = true;
        continue;
      }
      if (change.type !== 'position' || !change.position) continue;
      const frameRef = this.doc.frames.find((frame) => frame.frameId === change.id);
      if (frameRef) {
        this.moveFrameBy(frameRef, change.position);
        changed = true;
        continue;
      }
      this.pendingPositions.set(change.id, { x: change.position.x, y: change.position.y });
      changed = true;
    }
    if (changed) {
      this.notify();
      this.scheduleCommit();
    }
  }

  /** React Flow may only report the end of a drag for the primary node in a
   *  multi-select, so positions settle after a short idle instead of relying
   *  on a per-node drag-stop callback. */
  private scheduleCommit(): void {
    if (this.commitTimer) clearTimeout(this.commitTimer);
    this.commitTimer = setTimeout(() => {
      this.commitTimer = null;
      this.commit();
    }, 400);
  }

  /** Commit a finished drag to the document (debounced write to storage). */
  commit(): void {
    for (const frameRef of this.doc.frames) {
      const turns = this.doc.turns.filter((turn) => turn.frameId === frameRef.frameId);
      if (turns.length === 0) {
        const pending = this.pendingPositions.get(frameRef.frameId);
        if (pending) this.doc = moveFrame(this.doc, frameRef.sessionId, pending);
      }
    }
    for (const turn of this.doc.turns) {
      const pending = this.pendingPositions.get(turn.nodeId);
      if (pending) this.doc = upsertTurnRef(this.doc, { ...turn, position: pending });
    }
    this.pendingPositions.clear();
    this.saveSoon();
    this.notify();
  }

  // ---- internals ----------------------------------------------------------

  private moveFrameBy(frameRef: CanvasFrameRef, next: CanvasPosition): void {
    const frame = this.projection.frame(frameRef.sessionId);
    const turns = this.doc.turns.filter((turn) => turn.frameId === frameRef.frameId);
    if (!frame || turns.length === 0) {
      this.pendingPositions.set(frameRef.frameId, { x: next.x, y: next.y });
      return;
    }
    const layout = this.turnLayout(frame, frameRef);
    const current = deriveFrameBounds(layout.map((entry) => this.rectOf(entry)), {
      ...FRAME_LAYOUT,
      collapsed: frame.collapsed,
    });
    const dx = next.x - current.x;
    const dy = next.y - current.y;
    for (const turn of turns) {
      const position = this.positionOf(turn, frame, frameRef);
      this.pendingPositions.set(turn.nodeId, { x: position.x + dx, y: position.y + dy });
    }
  }

  private turnLayout(frame: FrameProjection, frameRef: CanvasFrameRef): TurnLayout[] {
    const refs = this.doc.turns
      .filter((turn) => turn.sessionId === frame.sessionId)
      .sort((left, right) => left.index - right.index);
    const layout: TurnLayout[] = [];
    for (const ref of refs) {
      const turn = frame.turns.find((candidate) => candidate.turnId === ref.turnId);
      if (!turn) continue;
      layout.push({
        turn,
        ref,
        position: this.positionOf(ref, frame, frameRef),
        size: { width: SESSION_TURN_WIDTH, height: SESSION_TURN_HEIGHT },
      });
    }
    return layout;
  }

  private positionOf(turn: CanvasTurnRef, frame: FrameProjection, frameRef: CanvasFrameRef): CanvasPosition {
    const pending = this.pendingPositions.get(turn.nodeId);
    if (pending) return pending;
    if (turn.position) return turn.position;
    const ordered = this.doc.turns
      .filter((candidate) => candidate.sessionId === turn.sessionId)
      .sort((left, right) => left.index - right.index);
    const order = ordered.findIndex((candidate) => candidate.nodeId === turn.nodeId);
    const previous = order > 0 ? ordered[order - 1] : null;
    if (previous) {
      return turnBelow(this.positionOf(previous, frame, frameRef));
    }
    return {
      x: frameRef.position.x + FRAME_PADDING,
      y: frameRef.position.y + FRAME_HEADER_HEIGHT + FRAME_PADDING,
    };
  }

  private rectOf(entry: TurnLayout): Rect {
    return {
      x: entry.position.x,
      y: entry.position.y,
      width: entry.size.width,
      height: entry.size.height,
    };
  }

  private async refresh(sessionId: string, fallback?: SessionSnapshot): Promise<void> {
    if (!this.provider || this.disposed) return;
    let snapshot: SessionSnapshot;
    try {
      snapshot = seedUnavailableTurns(
        await this.provider.read(sessionId),
        this.doc,
        sessionId,
      );
    } catch (error) {
      if (fallback) snapshot = fallback;
      else {
        const normalized = error instanceof SessionError ? error : null;
        if (normalized?.code === 'not-found') {
          this.markTombstone(sessionId);
          return;
        }
        // The host is unreachable: keep the frame on the canvas with its
        // known turns as unavailable placeholders instead of dropping it.
        console.warn('[session-canvas] read failed', sessionId, error);
        this.markUnavailable(sessionId);
        return;
      }
    }
    this.applySnapshot(snapshot);
    const frameRef = this.doc.frames.find((frame) => frame.sessionId === snapshot.sessionId);
    if (frameRef) this.projection.setCollapsed(sessionId, frameRef.collapsed);
    this.follow(snapshot);
  }

  /** The frame is a fact the canvas owns even when the host log is gone:
   *  insert a lifecycle-only snapshot so it renders as a tombstone instead of
   *  vanishing. */
  private markTombstone(sessionId: string): void {
    if (!this.provider) return;
    this.projection.applySnapshot({
      sessionId,
      provider: this.provider.provider,
      lease: 'owned',
      link: 'linked',
      status: 'tombstone',
      cursor: 0,
      capabilities: {},
      turns: [],
    });
    this.notify();
  }

  /** Host unreachable: the canvas keeps the layout and shows the turns it
   *  knows as unavailable, without pretending the session is live. */
  private markUnavailable(sessionId: string): void {
    if (!this.provider) return;
    const known = this.doc.turns
      .filter((turn) => turn.sessionId === sessionId)
      .map((turn) => ({ turnId: turn.turnId, index: turn.index, status: 'unavailable' as const }));
    this.projection.applySnapshot({
      sessionId,
      provider: this.provider.provider,
      lease: 'owned',
      link: 'linked',
      status: 'unavailable',
      cursor: 0,
      capabilities: {},
      turns: known,
    });
    this.notify();
  }

  private applySnapshot(snapshot: SessionSnapshot): void {
    this.projection.applySnapshot(snapshot);
    this.ensureTurnRefs(snapshot.sessionId);
    this.saveSoon();
    this.notify();
  }

  private ensureTurnRefs(sessionId: string): void {
    const frame = this.projection.frame(sessionId);
    const frameRef = this.doc.frames.find((candidate) => candidate.sessionId === sessionId);
    if (!frame || !frameRef) return;
    const existing = new Set(
      this.doc.turns.filter((turn) => turn.sessionId === sessionId).map((turn) => turn.turnId),
    );
    for (const turn of frame.turns) {
      if (existing.has(turn.turnId)) continue;
      const layout = this.turnLayout(frame, frameRef);
      const last = layout[layout.length - 1];
      const bounds = layout.length > 0
        ? deriveFrameBounds(layout.map((entry) => this.rectOf(entry)), FRAME_LAYOUT)
        : null;
      const position: CanvasPosition = last
        ? turnBelow(last.position)
        : {
          x: (bounds?.x ?? frameRef.position.x) + FRAME_PADDING,
          y: (bounds?.y ?? frameRef.position.y) + FRAME_HEADER_HEIGHT + FRAME_PADDING,
        };
      this.doc = upsertTurnRef(this.doc, {
        nodeId: `session-turn:${sessionId}:${turn.turnId}`,
        frameId: frameRef.frameId,
        sessionId,
        turnId: turn.turnId,
        index: turn.index,
        position,
      });
    }
  }

  private follow(snapshot: SessionSnapshot): void {
    if (!this.provider || this.disposed) return;
    if (this.streams.has(snapshot.sessionId)) return;
    let stopped = false;
    const stream = { stop: () => { stopped = true; } };
    this.streams.set(snapshot.sessionId, stream);
    void this.consume(snapshot.sessionId, () => stopped);
  }

  private async consume(sessionId: string, stopped: () => boolean): Promise<void> {
    if (!this.provider) return;
    for (;;) {
      const projected = this.projection.frame(sessionId);
      if (!projected) return;
      if (projected.status === 'tombstone'
        || projected.status === 'unregistered'
        || projected.status === 'unavailable') return;
      const since = projected.cursor;
      let ended = false;
      try {
        for await (const event of this.provider.events(sessionId, since)) {
          if (stopped() || this.disposed) return;
          this.projection.applyEvent(sessionId, event);
          this.ensureTurnRefs(sessionId);
          this.notify();
        }
        ended = true;
      } catch (error) {
        if (stopped() || this.disposed) return;
        if (error instanceof SessionError && error.code === 'not-found') {
          this.markTombstone(sessionId);
          return;
        }
        console.warn('[session-canvas] stream interrupted', sessionId, error);
      }
      if (stopped() || this.disposed) return;
      // A clean end can mean the host closed a deleted log or the registry
      // changed; re-read once so a lifecycle fact is not missed. Other errors
      // keep retrying the stream.
      if (ended) await this.refresh(sessionId);
      if (stopped() || this.disposed) return;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  private stopFollowing(sessionId: string): void {
    this.streams.get(sessionId)?.stop();
    this.streams.delete(sessionId);
  }

  private saveSoon(): void {
    if (!this.storage || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, 250);
  }

  private async flush(): Promise<void> {
    if (!this.storage || this.readOnly) return;
    try {
      // Re-parse on the way out: the document is the display-only boundary.
      const normalized = parseCanvasDocument(this.doc);
      if (!normalized) return;
      await saveCanvasDocument(this.storage, normalized);
    } catch (error) {
      console.warn('[session-canvas] save failed', error);
    }
  }

  /** The storage key this canvas writes; exposed for diagnostics and tests. */
  get storageKey(): string {
    return canvasDocumentKey(this.canvasId);
  }
}

/** Canvas-only turns survive a host that no longer reports them: they are
 *  seeded as `unavailable` placeholders instead of disappearing. */
function seedUnavailableTurns(
  snapshot: SessionSnapshot,
  doc: CanvasDocument,
  sessionId: string,
): SessionSnapshot {
  if (snapshot.status === 'tombstone' || snapshot.status === 'unregistered') return snapshot;
  const known = new Set(snapshot.turns.map((turn) => turn.turnId));
  const extras: TurnSnapshot[] = doc.turns
    .filter((turn) => turn.sessionId === sessionId && !known.has(turn.turnId) && !isPendingTurn(turn.turnId))
    .sort((left, right) => left.index - right.index)
    .map((turn) => ({
      turnId: turn.turnId,
      index: turn.index,
      status: 'unavailable' as const,
    }));
  if (extras.length === 0) return snapshot;
  return {
    ...snapshot,
    turns: [...snapshot.turns, ...extras].sort((left, right) => left.index - right.index),
  };
}

/** A unique pending-node suffix; Web Crypto where available, a counter-shaped
 *  fallback for older webviews and node tests. */
let pendingCounter = 0;
function uniqueId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  pendingCounter++;
  return `${Date.now().toString(36)}-${pendingCounter}`;
}

/** The collapsed frame's one line: its title, else the first question. */
export function sessionSummary(frame: FrameProjection): string {
  if (frame.title) return frame.title;
  const question = frame.turns.find((turn) => turn.question)?.question;
  if (question) return question;
  return frame.turns[0]?.question ?? '';
}
