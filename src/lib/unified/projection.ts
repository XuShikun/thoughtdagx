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
  SessionCapabilities,
  SessionSnapshot,
  ToolRecord,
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
  tools: ToolRecord[];
  usage?: TurnTokenUsage;
  compaction?: CompactionRecord;
  approval?: ApprovalRequest;
  /** Streaming text, shown only while the turn has no durable answer. */
  transientText?: string;
  transientThinking?: string;
}

export interface FrameProjection {
  sessionId: string;
  provider: string;
  title?: string;
  cwd?: string;
  status: SessionSnapshot['status'];
  lease: Lease;
  link: Link;
  /** Monotonic projection cursor: the last revision applied. */
  cursor: number;
  capabilities: SessionCapabilities;
  collapsed: boolean;
  turns: TurnProjection[];
}

const byIndex = (left: TurnProjection, right: TurnProjection): number =>
  left.index - right.index || left.turnId.localeCompare(right.turnId);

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
      status: snapshot.status,
      lease: snapshot.lease,
      link: snapshot.link,
      cursor: snapshot.cursor,
      capabilities: snapshot.capabilities ?? {},
      collapsed: false,
      turns: [],
    };

    frame.provider = snapshot.provider || frame.provider;
    frame.title = snapshot.title ?? frame.title;
    frame.cwd = snapshot.cwd ?? frame.cwd;
    frame.lease = snapshot.lease;
    frame.link = snapshot.link;
    frame.capabilities = snapshot.capabilities ?? frame.capabilities;
    frame.cursor = Math.max(frame.cursor, snapshot.cursor);
    frame.status = snapshot.status;

    if (snapshot.status === 'tombstone' || snapshot.status === 'unregistered') {
      this.bySession.set(snapshot.sessionId, frame);
      return frame;
    }

    const previous = new Map(frame.turns.map((turn) => [turn.turnId, turn]));
    const seen = new Set<string>();
    const turns: TurnProjection[] = [];
    for (const turn of snapshot.turns) {
      seen.add(turn.turnId);
      turns.push(projectSnapshotTurn(turn, previous.get(turn.turnId)));
    }
    // Reconcile: a turn the host no longer reports is a placeholder, not a
    // deletion. Its last question/answer stays readable.
    for (const turn of frame.turns) {
      if (seen.has(turn.turnId)) continue;
      turns.push({
        ...turn,
        status: 'unavailable',
        transientText: undefined,
        transientThinking: undefined,
        approval: undefined,
      });
    }
    frame.turns = turns.sort(byIndex);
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

    const revision = event.revision;
    if (typeof revision === 'number' && revision <= frame.cursor) return frame;
    if (typeof revision === 'number') frame.cursor = revision;

    switch (event.type) {
      case 'turn': {
        const turn = this.upsertTurn(frame, event.turnId, event.index);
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
        } else {
          turn.transientThinking = `${turn.transientThinking ?? ''}${event.delta}`;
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
        frame.status = 'approval';
        break;
      }
      case 'usage': {
        const turn = this.upsertTurn(frame, event.turnId, this.nextIndex(frame));
        turn.usage = event.costUsd === undefined ? event.usage : { ...event.usage, costUsd: event.costUsd };
        break;
      }
      case 'compaction': {
        const turn = event.compaction.turnId
          ? this.upsertTurn(frame, event.compaction.turnId, this.nextIndex(frame))
          : frame.turns[frame.turns.length - 1];
        if (turn) turn.compaction = event.compaction;
        break;
      }
      case 'end': {
        const turn = this.upsertTurn(frame, event.turnId, this.nextIndex(frame));
        turn.status = event.outcome;
        if (!frame.turns.some((candidate) => candidate.status === 'running')) {
          frame.status = frame.turns.some((candidate) => candidate.approval) ? 'approval' : 'idle';
        }
        break;
      }
    }

    frame.turns.sort(byIndex);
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
    tools: (turn.tools ?? previous?.tools ?? []).map((tool) => ({ ...tool })),
    usage: turn.usage,
    compaction: turn.compaction,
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
