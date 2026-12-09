// The canvas-side projection of one DSH session into one frame.
//
// A frame is a pure function of the host's `SessionSnapshot` plus the
// `ClientEvent` stream: DSH is the only writer, and the canvas persists none of
// it. The projection owns the three rules the ticket names:
//
//   - reconcile by `(sessionId, turnId)`: a DSH turn is appended, a turn the
//     host no longer has becomes an `unavailable` placeholder, never deleted;
//   - `revision` is monotonic per session: duplicates and out-of-order events
//     are ignored, so a node is never created twice;
//   - a partial stream is transient: only a durable snapshot or an `end` makes
//     a turn terminal.
//
// Turn order is `index` (DSH turn number), never arrival order.

import type {
  ApprovalRequest,
  ClientEvent,
  CompactionRecord,
  Lease,
  Link,
  RedoRecord,
  RuntimeState,
  SessionCapabilities,
  SessionSnapshot,
  SubagentRun,
  ToolRecord,
  TurnAnchor,
  TurnSnapshot,
  TurnTokenUsage,
} from './contract';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const FRAME_PADDING = 24;
export const FRAME_HEADER_HEIGHT = 44;
export const FRAME_MIN_WIDTH = 320;

export interface TurnProjection {
  turnId: string;
  index: number;
  status: TurnSnapshot['status'];
  question?: string;
  answer?: string;
  /** Durable reasoning, shown only in the detail timeline (#46). */
  thinking?: string;
  tools: ToolRecord[];
  usage?: TurnTokenUsage;
  compaction?: CompactionRecord;
  approval?: ApprovalRequest;
  /** Subagent runs dispatched by this turn (#47). A retry is a new turn, so
   *  the old run stays on the old card. */
  subagentRuns?: SubagentRun[];
  /** The host's two anchors and checkpoint owner (#37). Absent means the
   *  frame cannot judge this turn redoable; redo never guesses. */
  anchor?: TurnAnchor;
  /** Streaming text, shown only while the turn has no durable answer. */
  transientText?: string;
  transientThinking?: string;
}

export interface FrameProjection {
  sessionId: string;
  provider: string;
  title?: string;
  cwd?: string;
  /** Import facts (#42): present only for a takeover. */
  providerSessionId?: string;
  generation?: number;
  /** Why an observed session is read-only, and the source leaf that moved. */
  lockReason?: SessionSnapshot['lockReason'];
  divergence?: SessionSnapshot['divergence'];
  /** Current `provider/model` route and canvas permission mode (#31). Both
   *  stay switchable after the first turn; provider/cwd stay locked. */
  model?: string;
  permissionMode?: SessionSnapshot['permissionMode'];
  status: SessionSnapshot['status'];
  /** Host runtime lifecycle; absent means no runtime has been started. */
  runtime?: RuntimeState;
  lease: Lease;
  link: Link;
  /** The one canvas that may write this session. `null` means no home;
   *  `undefined` means the provider did not report the fact (#39). */
  homeCanvasId?: string | null;
  /** The canvas that converted this session (#44). Conversion clears the home
   *  but the source marker stays for the registry generation gate. */
  convertedCanvasId?: string;
  /** Monotonic projection cursor: the last revision applied. */
  cursor: number;
  capabilities: SessionCapabilities;
  collapsed: boolean;
  /** Host approval observations (#46). A pending one keeps the frame in the
   *  `approval` status and drives the reminders; resolved ones stay as the
   *  audit record on their turn. */
  approvals: ApprovalRequest[];
  /** Every subagent run the host retains for this session (#47). The run is
   *  also attached to its dispatch turn; this list keeps a run whose turn is
   *  no longer in the projection from disappearing. */
  subagentRuns?: SubagentRun[];
  turns: TurnProjection[];
  /** Every compaction the host has reported, in durable order. A turn's own
   *  compaction is mirrored on the turn; between-turn records live here only. */
  compactions: CompactionRecord[];
  /** The turn from which a later redo undid this session's files. The frame
   *  shows the stale banner and only an explicit user unbind clears it (#37). */
  fileStateStaleFromTurnId?: string | null;
  /** The host's one-account-per-turn redo records. */
  redos?: RedoRecord[];
}

/** An optimistic turn the canvas created on send, before the host has named
 *  the real turn. Its node id is kept when the send resolves (#30). */
export const PENDING_TURN_PREFIX = 'pending-';

export const isPendingTurn = (turnId: string): boolean => turnId.startsWith(PENDING_TURN_PREFIX);

const byIndex = (left: TurnProjection, right: TurnProjection): number =>
  left.index - right.index || left.turnId.localeCompare(right.turnId);

/** Durable order when the host knows both seqs; otherwise insertion order is
 *  already log order, and a stable sort leaves it untouched. */
const sortCompactions = (records: CompactionRecord[]): CompactionRecord[] =>
  records.sort((left, right) => {
    if (typeof left.seq !== 'number' || typeof right.seq !== 'number') return 0;
    return left.seq - right.seq;
  });

const isTerminal = (status: TurnSnapshot['status']): boolean =>
  status === 'completed'
  || status === 'failed'
  || status === 'cancelled'
  || status === 'interrupted'
  || status === 'unavailable';

export class SessionProjection {
  private readonly bySession = new Map<string, FrameProjection>();

  /** Apply a full snapshot. Stale snapshots (lower cursor than already applied)
   *  are ignored so a reload cannot roll a live frame back. A tombstone or
   *  unregistered snapshot is a lifecycle fact, not content: it keeps the last
   *  projection. */
  applySnapshot(snapshot: SessionSnapshot): FrameProjection {
    const existing = this.bySession.get(snapshot.sessionId);
    // Lifecycle snapshots carry no content and a cursor of 0, yet they are
    // newer facts than whatever cursor the frame had: a session deleted while
    // open must still become a tombstone. Only content snapshots obey the
    // rollback gate.
    const lifecycle = snapshot.status === 'tombstone'
      || snapshot.status === 'unregistered'
      || snapshot.status === 'unavailable';
    if (existing && !lifecycle && snapshot.cursor < existing.cursor) return existing;

    const frame: FrameProjection = existing ?? {
      sessionId: snapshot.sessionId,
      provider: snapshot.provider,
      title: snapshot.title,
      cwd: snapshot.cwd,
      providerSessionId: snapshot.providerSessionId,
      generation: snapshot.generation,
      lockReason: snapshot.lockReason,
      divergence: snapshot.divergence,
      model: snapshot.model,
      permissionMode: snapshot.permissionMode,
      status: snapshot.status,
      runtime: snapshot.runtime,
      lease: snapshot.lease,
      link: snapshot.link,
      homeCanvasId: snapshot.homeCanvasId,
      convertedCanvasId: snapshot.convertedCanvasId,
      cursor: snapshot.cursor,
      capabilities: snapshot.capabilities ?? {},
      collapsed: false,
      approvals: [],
      turns: [],
      compactions: [],
    };

    frame.provider = snapshot.provider || frame.provider;
    frame.title = snapshot.title ?? frame.title;
    frame.cwd = snapshot.cwd ?? frame.cwd;
    frame.providerSessionId = snapshot.providerSessionId ?? frame.providerSessionId;
    frame.generation = snapshot.generation ?? frame.generation;
    frame.lockReason = snapshot.lockReason ?? null;
    frame.divergence = snapshot.divergence ?? null;
    // A switch is a durable fact: absent means the host did not report one.
    frame.model = snapshot.model;
    frame.permissionMode = snapshot.permissionMode;
    frame.lease = snapshot.lease;
    frame.link = snapshot.link;
    // A lifecycle snapshot (unavailable, tombstone) carries no placement: keep
    // the last known home instead of turning a link into a writable frame.
    if (snapshot.homeCanvasId !== undefined) frame.homeCanvasId = snapshot.homeCanvasId;
    // The converted marker is written once and never cleared; absence on a
    // later read means the provider does not report it, not that it vanished.
    if (snapshot.convertedCanvasId !== undefined) frame.convertedCanvasId = snapshot.convertedCanvasId;
    frame.capabilities = snapshot.capabilities ?? frame.capabilities;
    frame.fileStateStaleFromTurnId = snapshot.fileStateStaleFromTurnId ?? null;
    frame.redos = snapshot.redos ?? [];
    frame.cursor = Math.max(frame.cursor, snapshot.cursor);
    frame.status = snapshot.status;
    // A read without a runtime fact means the host has no runtime for it.
    frame.runtime = snapshot.runtime;

    if (snapshot.status === 'tombstone' || snapshot.status === 'unregistered') {
      this.bySession.set(snapshot.sessionId, frame);
      return frame;
    }

    const previous = new Map(frame.turns.map((turn) => [turn.turnId, turn]));
    const seen = new Set<string>();
    const turns: TurnProjection[] = [];
    // A host approval can arrive beside the turn or on it; both are the same
    // read-only record. The snapshot list is authoritative for this read.
    const approvals = snapshot.approvals ?? snapshot.turns
      .map((turn) => turn.approval)
      .filter((request): request is ApprovalRequest => request !== undefined);
    const approvalByTurn = new Map<string, ApprovalRequest>();
    for (const request of approvals) {
      if (request.turnId) approvalByTurn.set(request.turnId, request);
    }
    // Subagent runs are a host ledger keyed by the dispatch turn. The snapshot
    // list is authoritative; the turn-level list is the fallback for a host
    // that mirrors only the turn.
    const turnRuns = snapshot.turns.flatMap((turn) => turn.subagentRuns ?? []);
    const subagentRuns = snapshot.subagentRuns
      ?? (turnRuns.length > 0 ? turnRuns : frame.subagentRuns ?? []);
    const runsByTurn = new Map<string, SubagentRun[]>();
    for (const run of subagentRuns) {
      if (!run.dispatchTurnId) continue;
      const list = runsByTurn.get(run.dispatchTurnId) ?? [];
      list.push(run);
      runsByTurn.set(run.dispatchTurnId, list);
    }
    for (const turn of snapshot.turns) {
      seen.add(turn.turnId);
      const projected = projectSnapshotTurn(turn, previous.get(turn.turnId));
      const approval = approvalByTurn.get(turn.turnId) ?? turn.approval;
      if (approval) projected.approval = approval;
      const runs = runsByTurn.get(turn.turnId) ?? turn.subagentRuns;
      if (runs) projected.subagentRuns = runs;
      turns.push(projected);
    }
    frame.approvals = approvals;
    frame.subagentRuns = subagentRuns;
    // Reconcile: a turn the host no longer reports is a placeholder, not a
    // deletion. Its last question/answer stays readable. A pending turn is
    // canvas optimism, not a host fact, so it is not demoted.
    for (const turn of frame.turns) {
      if (seen.has(turn.turnId)) continue;
      if (isPendingTurn(turn.turnId)) {
        turns.push(turn);
        continue;
      }
      turns.push({
        ...turn,
        status: 'unavailable',
        transientText: undefined,
        transientThinking: undefined,
        approval: undefined,
      });
    }
    frame.turns = turns.sort(byIndex);
    // Compactions reconcile by id like turns: a record the host stops naming
    // is history, not something to delete. `snapshot.compactions` is
    // authoritative; a turn-mirrored record is the fallback for hosts that
    // predate the frame-level list.
    const compactions = new Map(frame.compactions.map((record) => [record.compactionId, record]));
    for (const turn of snapshot.turns) {
      if (turn.compaction) compactions.set(turn.compaction.compactionId, { ...turn.compaction });
    }
    for (const record of snapshot.compactions ?? []) {
      compactions.set(record.compactionId, { ...record });
    }
    frame.compactions = sortCompactions([...compactions.values()]);
    this.bySession.set(snapshot.sessionId, frame);
    return frame;
  }

  /** Apply one incremental event. Returns `null` when no frame exists yet (an
   *  event alone cannot name a provider), and the unchanged frame when the
   *  event is a duplicate, out of order, or the frame is read-only. */
  applyEvent(sessionId: string, event: ClientEvent): FrameProjection | null {
    const frame = this.bySession.get(sessionId);
    if (!frame) return null;
    if (frame.status === 'tombstone' || frame.status === 'unregistered' || frame.status === 'unavailable') return frame;

    // The payload-free `home` signal has no revision; the canvas handles it by
    // re-reading the snapshot before it ever reaches this projection.
    const revision = 'revision' in event ? event.revision : undefined;
    if (typeof revision === 'number' && revision <= frame.cursor) return frame;
    if (typeof revision === 'number') frame.cursor = revision;

    switch (event.type) {
      case 'turn': {
        const created = !frame.turns.some((candidate) => candidate.turnId === event.turnId);
        const turn = this.upsertTurn(frame, event.turnId, event.index);
        if (created) this.anchorBetweenCompactions(frame, turn.turnId);
        if (!isTerminal(turn.status)) {
          turn.status = 'running';
          frame.status = 'running';
        }
        break;
      }
      case 'text':
      case 'thinking': {
        const turn = this.upsertTurn(frame, event.turnId, this.nextIndex(frame));
        // Chunks are deltas; a durable assistant message is the same text in
        // full, so it replaces what the chunks accumulated instead of
        // duplicating it.
        if (event.type === 'text') {
          turn.transientText = event.replace
            ? event.delta
            : `${turn.transientText ?? ''}${event.delta}`;
          // A durable assistant message carries the complete reasoning; the
          // detail timeline reads it, the map summary never does (#46).
          if (event.thinking !== undefined) turn.thinking = event.thinking;
        } else {
          turn.transientThinking = `${turn.transientThinking ?? ''}${event.delta}`;
          turn.thinking = `${turn.thinking ?? ''}${event.delta}`;
        }
        break;
      }
      case 'tool': {
        const turn = this.upsertTurn(frame, event.turnId, this.nextIndex(frame));
        const index = turn.tools.findIndex((tool) => tool.id === event.call.id);
        if (index === -1) turn.tools.push({ ...event.call });
        else turn.tools[index] = { ...turn.tools[index], ...event.call };
        break;
      }
      case 'approval': {
        const turn = this.upsertTurn(frame, event.turnId, this.nextIndex(frame));
        turn.approval = event.request;
        const index = frame.approvals.findIndex((request) => request.id === event.request.id);
        if (index === -1) frame.approvals.push({ ...event.request });
        else frame.approvals[index] = { ...event.request };
        if (event.request.decision === undefined) frame.status = 'approval';
        break;
      }
      case 'usage': {
        const turn = this.upsertTurn(frame, event.turnId, this.nextIndex(frame));
        turn.usage = event.costUsd === undefined ? event.usage : { ...event.usage, costUsd: event.costUsd };
        break;
      }
      case 'compaction': {
        const record = { ...event.compaction };
        const index = frame.compactions.findIndex(
          (candidate) => candidate.compactionId === record.compactionId,
        );
        if (index === -1) frame.compactions.push(record);
        else frame.compactions[index] = record;
        frame.compactions = sortCompactions(frame.compactions);
        // Only an existing turn can own a compaction: naming a turn the host
        // has not reported must not fabricate a node. A between-turn record
        // waits for the next `turn` event, which anchors it for display.
        const turn = record.turnId
          ? frame.turns.find((candidate) => candidate.turnId === record.turnId)
          : undefined;
        if (turn) turn.compaction = record;
        break;
      }
      case 'end': {
        const turn = this.upsertTurn(frame, event.turnId, this.nextIndex(frame));
        turn.status = event.outcome;
        if (!frame.turns.some((candidate) => candidate.status === 'running')) {
          frame.status = frame.turns.some((candidate) => candidate.approval?.decision === undefined)
            ? 'approval'
            : 'idle';
        }
        break;
      }
    }

    frame.turns.sort(byIndex);
    return frame;
  }

  /** A send the canvas just made, before the host names its turn. The node is
   *  rendered immediately with the question and a pending status. */
  addPendingTurn(
    sessionId: string,
    input: { turnId: string; index: number; question: string },
  ): FrameProjection | undefined {
    const frame = this.bySession.get(sessionId);
    if (!frame) return undefined;
    frame.turns.push({
      turnId: input.turnId,
      index: input.index,
      status: 'pending',
      question: input.question,
      tools: [],
    });
    frame.turns.sort(byIndex);
    return frame;
  }

  /** The host named the turn: bind the optimistic node to it, reusing a real
   *  turn that already arrived on the stream. The node id is the caller's
   *  concern, so only the turn identity changes here. */
  bindPendingTurn(sessionId: string, pendingTurnId: string, turnId: string): FrameProjection | undefined {
    const frame = this.bySession.get(sessionId);
    if (!frame) return undefined;
    const pending = frame.turns.find((turn) => turn.turnId === pendingTurnId);
    if (!pending) return frame;
    const existing = frame.turns.find((turn) => turn.turnId === turnId && turn !== pending);
    if (existing) {
      if (!existing.question && pending.question) existing.question = pending.question;
      frame.turns = frame.turns.filter((turn) => turn !== pending);
    } else {
      pending.turnId = turnId;
      // The host's turn is authoritative as soon as it starts.
      if (pending.status === 'pending') pending.status = 'running';
    }
    frame.turns.sort(byIndex);
    return frame;
  }

  removePendingTurn(sessionId: string, turnId: string): FrameProjection | undefined {
    const frame = this.bySession.get(sessionId);
    if (!frame) return undefined;
    frame.turns = frame.turns.filter((turn) => turn.turnId !== turnId);
    return frame;
  }

  setRuntime(sessionId: string, runtime: RuntimeState | undefined): FrameProjection | undefined {
    const frame = this.bySession.get(sessionId);
    if (frame) frame.runtime = runtime;
    return frame;
  }

  frame(sessionId: string): FrameProjection | undefined {
    return this.bySession.get(sessionId);
  }

  frames(): FrameProjection[] {
    return [...this.bySession.values()];
  }

  setCollapsed(sessionId: string, collapsed: boolean): FrameProjection | undefined {
    const frame = this.bySession.get(sessionId);
    if (frame) frame.collapsed = collapsed;
    return frame;
  }

  markTombstone(sessionId: string): FrameProjection | undefined {
    return this.markStatus(sessionId, 'tombstone');
  }

  markUnregistered(sessionId: string): FrameProjection | undefined {
    return this.markStatus(sessionId, 'unregistered');
  }

  remove(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  private markStatus(sessionId: string, status: SessionSnapshot['status']): FrameProjection | undefined {
    const frame = this.bySession.get(sessionId);
    if (frame) frame.status = status;
    return frame;
  }

  /** A change that happened between the previous turn and this new one belongs
   *  to this turn's detail. The record keeps `turnId: null`; this is placement,
   *  not a change of provider ownership. */
  private anchorBetweenCompactions(frame: FrameProjection, turnId: string): void {
    for (const record of frame.compactions) {
      if (record.turnId === null && record.nextTurnId === undefined) {
        record.nextTurnId = turnId;
      }
    }
  }

  private upsertTurn(frame: FrameProjection, turnId: string, index: number): TurnProjection {
    let turn = frame.turns.find((candidate) => candidate.turnId === turnId);
    if (!turn) {
      turn = { turnId, index, status: 'running', tools: [] };
      frame.turns.push(turn);
    }
    // Event-derived turns carry no authoritative index; re-indexing an
    // existing turn on every delta would corrupt snapshot ordering.
    return turn;
  }

  private nextIndex(frame: FrameProjection): number {
    return frame.turns.reduce((max, turn) => Math.max(max, turn.index), 0) + 1;
  }
}

function projectSnapshotTurn(turn: TurnSnapshot, previous?: TurnProjection): TurnProjection {
  return {
    turnId: turn.turnId,
    index: turn.index,
    status: turn.status,
    question: turn.question ?? previous?.question,
    answer: turn.answer,
    thinking: turn.thinking ?? previous?.thinking,
    tools: (turn.tools ?? previous?.tools ?? []).map((tool) => ({ ...tool })),
    usage: turn.usage,
    compaction: turn.compaction,
    approval: turn.approval ?? previous?.approval,
    subagentRuns: turn.subagentRuns ?? previous?.subagentRuns,
    anchor: turn.anchor,
    // A snapshot is durable content: it replaces the transient stream.
    transientText: undefined,
    transientThinking: undefined,
  };
}

export interface FrameBoundsOptions {
  padding?: number;
  headerHeight?: number;
  minWidth?: number;
  collapsed?: boolean;
}

/** Derive a session frame's rectangle from the nodes inside it. The frame is a
 *  container, not a hand-drawn annotation: its header sits above the first
 *  member, so `y` reserves `padding + headerHeight` and the height adds the
 *  same back. A collapsed frame keeps its width and only the header. */
export function deriveFrameBounds(members: readonly Rect[], options: FrameBoundsOptions = {}): Rect {
  const padding = options.padding ?? FRAME_PADDING;
  const headerHeight = options.headerHeight ?? FRAME_HEADER_HEIGHT;
  const minWidth = options.minWidth ?? FRAME_MIN_WIDTH;
  const collapsed = options.collapsed === true;

  if (members.length === 0) {
    return { x: 0, y: 0, width: minWidth, height: collapsed ? headerHeight : headerHeight + padding };
  }

  const minX = Math.min(...members.map((member) => member.x));
  const maxX = Math.max(...members.map((member) => member.x + member.width));
  const minY = Math.min(...members.map((member) => member.y));
  const maxY = Math.max(...members.map((member) => member.y + member.height));

  return {
    x: minX - padding,
    y: minY - padding - headerHeight,
    width: maxX - minX + 2 * padding,
    height: collapsed ? headerHeight : maxY - minY + 2 * padding + headerHeight,
  };
}
