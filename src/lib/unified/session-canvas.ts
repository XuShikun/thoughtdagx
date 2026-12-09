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

import type { EdgeChange, NodeChange } from '@xyflow/react';
import type {
  ApprovalRequest,
  BindToCanvasResult,
  ForkResult,
  ModelOption,
  PermissionMode,
  RedoPreview,
  RedoResult,
  RewindPreview,
  RewindResult,
  RuntimeState,
  SessionProvider,
  SessionSnapshot,
  SubagentRun,
  TurnSnapshot,
} from './contract';
import { SessionError, asSessionError, modelRoute } from './contract';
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
  addCanvasEdge,
  addFrame,
  canvasDocumentKey,
  emptyCanvasDocument,
  frozenSourcesOf,
  moveFrame,
  parseCanvasDocument,
  readCanvasDocument,
  removeCanvasEdge,
  removeCanvasEdges,
  removeCanvasEdgesTouching,
  removeFrozenSources,
  removePendingTurnRef,
  replaceFrozenSources,
  replaceStagedSources,
  saveCanvasDocument,
  setCanvasEdgeContextOrders,
  setFrameCollapsed,
  stagedSourcesOf,
  unbindSession,
  upsertPendingTurnRef,
  upsertTurnRef,
  type CanvasBranchSource,
  type CanvasDocument,
  type CanvasDocumentStorage,
  type CanvasEdgeRef,
  type CanvasFrameRef,
  type CanvasFrozenSourceRef,
  type CanvasPendingTurnRef,
  type CanvasPosition,
  type CanvasStagedSourceRef,
  type CanvasTurnRef,
} from './canvas-document';
import {
  compileTurnPayload,
  isSensitivePath,
  stagedSourceDetail,
  type CanvasSourceFacts,
  type PayloadEstimate,
  type PayloadOmitReason,
  type StagedSource,
  type StagedSourceKind,
  type StagedSessionTurnSource,
} from './payload';
import {
  edgeForGesture,
  parseSessionTurnNodeId,
  strokeOfEdge,
  type CanvasNodeKind,
  type EdgeEndpoint,
  type EdgeRejectionReason,
} from './canvas-edges';
import type {
  CrossContextSessionReference,
} from './session-reference-resolver';
import {
  buildDispatchInstruction,
  isActiveRun,
  subagentBadgeFor,
  subagentRunsForSource,
  type SubagentBadgeProjection,
} from './subagent';
import { reconfigureBlankFrame, type NewSessionDraft } from './new-session';
import {
  buildTurnTimeline,
  turnMapSummary,
  type TurnMapSummary,
  type TurnTimelineEntry,
} from './turn-detail';
import {
  compactionsForTurn,
  frameCompactionHeader,
  frameUsageHeader,
  turnUsageDisplay,
  usageDensityOf,
  usageRows,
  type CompactionEntry,
  type FrameCompactionHeader,
  type FrameUsageHeader,
  type TurnUsageDisplay,
  type UsageDensity,
  type UsageRow,
} from './usage';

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

/** Why the composer cannot send right now; the UI localizes each code. */
export type SendDisabledReason =
  | 'read-only'
  /** This frame is a read-only link: another canvas is its home (#39). */
  | 'read-only-link'
  /** No canvas owns this session; an explicit "make home" is required (#39). */
  | 'no-home'
  | 'lease-conflict'
  /** The source moved past the import baseline: pick one of the two exits
   *  before writing (#42). */
  | 'divergence'
  | 'converted'
  | 'lifecycle'
  | 'unsupported'
  /** A redo child whose file rewind is still partial: keep the current files
   *  (which seeds the draft) or retry before the child can continue (#37). */
  | 'redo-pending';

/** Why "convert to canvas" cannot start (#44). A running turn is the only
 *  live blocker; a locked source converts because conversion never writes to
 *  the provider. */
export type ConvertDisabledReason =
  | 'read-only'
  | 'read-only-link'
  | 'no-home'
  | 'lifecycle'
  | 'converted'
  | 'running'
  | 'unsupported';

/** Why "run as subagent" cannot start (#47). The semantic-cycle gate is the
 *  only entry: any other rejection keeps the ordinary injection grammar. */
export type SubagentDispatchReason =
  | 'read-only'
  | 'read-only-link'
  | 'lease-conflict'
  | 'divergence'
  | 'lifecycle'
  | 'unsupported'
  | 'turn-in-progress'
  | 'invalid-target'
  | 'not-semantic-cycle'
  | EdgeRejectionReason;

export type BeginSubagentDispatchResult =
  | { ok: true; sessionId: string; nodeId: string }
  | { ok: false; reason: SubagentDispatchReason };

/** Why retrying a settled run cannot pre-fill the composer (#48). */
export type RetrySubagentReason =
  | 'not-found'
  | 'active'
  | 'read-only'
  | 'read-only-link'
  | 'turn-in-progress'
  | 'source-missing'
  | 'unsupported';

export type RetrySubagentResult =
  | { ok: true; sessionId: string; nodeId: string }
  | { ok: false; reason: RetrySubagentReason };

/** Where a run's Agent card lives, for the badge and the run record (#48). */
export interface SubagentRunNavigation {
  sessionId: string;
  turnId: string;
  nodeId: string;
}

/** A badge/run-record reveal. The token distinguishes a repeated reveal of
 *  the same run, so a card the person folded re-expands (#48). */
export interface SubagentFocus {
  runId: string;
  token: number;
}

/** Why "open in session" cannot reach a DSH session view (#46). */
export type OpenSessionDisabledReason =
  | 'orphaned'
  | 'unregistered'
  | 'tombstone'
  | 'unavailable';

/** One pending turn shown beside a frame that cannot take it (#32, #46).
 *  A demoted home keeps the node and states the read-only reason; the person
 *  can remove it here, and the canvas never replays it. */
export interface SessionPendingTurnView {
  nodeId: string;
  index: number;
  question: string;
  canRemove: boolean;
  readOnlyReason?: SendDisabledReason;
}

/** One staged item on the unsent turn, as the composer's chip list sees it.
 *  `omittedReason` marks a source the payload will leave out (and why);
 *  `sensitivePath` warns about a bare `@path` without blocking it (#34). */
export interface SessionStagedChip {
  sourceId: string;
  kind: StagedSourceKind;
  /** The source-specific name (session label, node title, file name, host).
   *  The composer localizes the kind and turn wording around it. */
  detail?: string;
  turnIndex?: number;
  sensitivePath?: string;
  omittedReason?: PayloadOmitReason;
  fileStateStale?: boolean;
  /** A redo re-derived this item from the original turn's frozen refs; the
   *  chip says "from turn N" and can be removed individually (#37). */
  fromTurnIndex?: number;
}

/** Why a completed turn cannot be redone here. The UI localizes each code. */
export type RedoDisabledReason =
  | 'read-only'
  /** This frame is a read-only link: another canvas is its home (#39). */
  | 'read-only-link'
  /** No canvas owns this session; an explicit "make home" is required (#39). */
  | 'no-home'
  | 'lease-conflict'
  /** The source moved past the import baseline (#42). */
  | 'divergence'
  | 'lifecycle'
  | 'unsupported'
  | 'not-completed'
  | 'turn-in-progress'
  | 'missing-anchor'
  | 'inherited-no-checkpoint'
  | 'missing-checkpoint';

/** Why a completed turn's files cannot be restored in place (#38). It is the
 *  same gate as redo minus the branch half, so the codes are shared. */
export type RestoreDisabledReason = RedoDisabledReason;

/** Whether this canvas is the session's home. `none` is a session with no
 *  home: it can only be written after an explicit "make home". */
export type FrameHomeState = 'home' | 'link' | 'none';

/** Why "make home" is unavailable; the UI localizes each code (#39). */
export type MakeHomeDisabledReason =
  | 'read-only'
  | 'lease-conflict'
  | 'running'
  | 'pending'
  | 'lifecycle'
  | 'unsupported';

/** The pending gate after a partial redo: the child exists, but the files were
 *  only partly restored. Retry the rewind or keep the current files (#37). */
export interface RedoPartialState {
  turnId: string;
  childSessionId: string | null;
  affectedFiles: string[];
  skippedLinks: string[];
}

/** The gate a redo child shows while its source turn's rewind is partial.
 *  Until the person keeps the current files or completes the retry, the child
 *  cannot take a turn: its working tree is not the one its prefix describes. */
export interface FrameRedoGate {
  sourceSessionId: string;
  sourceTurnId: string;
  affectedFiles: string[];
  skippedLinks: string[];
}

/** The host's partial redo account for a source turn, if any. The host is
 *  authoritative, so a reload keeps showing the gate. */
export function partialRedoFor(
  frame: FrameProjection,
  turnId?: string,
): RedoPartialState | undefined {
  const record = (frame.redos ?? []).find(
    (entry) => entry.status === 'partial'
      && entry.sourceTurnRef.sessionId === frame.sessionId
      && (turnId === undefined || entry.sourceTurnRef.turnId === turnId),
  );
  if (!record) return undefined;
  return {
    turnId: record.sourceTurnRef.turnId,
    childSessionId: record.childSessionId,
    affectedFiles: [...record.affectedFiles],
    skippedLinks: [...record.skippedLinks],
  };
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
  /** A sidebar locate highlighted this frame (#43). */
  located?: boolean;
  /** Current `provider/model` and canvas permission mode (#31). */
  model?: string;
  permissionMode?: PermissionMode;
  /** The model group for this frame's provider; empty until loaded. */
  models: ModelOption[];
  /** Both switches survive the first turn; provider/cwd stay locked. */
  canSwitchModel: boolean;
  canSwitchPermission: boolean;
  /** Last switch failure, shown in the frame's switch popover. */
  configError?: string;
  collapsed: boolean;
  turnCount: number;
  summary: string;
  canConfigure: boolean;
  /** A send is in flight from this canvas. */
  sending: boolean;
  /** Last send/cancel failure, shown inline until the next attempt. */
  sendError?: string;
  canSend: boolean;
  /** The concrete blocker when `canSend` is false. */
  sendDisabledReason?: SendDisabledReason;
  /** The frame reserves and renders its composer. */
  showComposer: boolean;
  hasRunningTurn: boolean;
  runningTurnId?: string;
  /** Unsent turns a frame removal would discard (the confirm names the count). */
  pendingCount: number;
  /** Each pending turn with the reason it is stuck and its removal action
   *  (#46). A read-only link keeps them; the canvas never replays them. */
  pendingTurns: SessionPendingTurnView[];
  /** Drop a pending node the person no longer wants. Local to this canvas:
   *  it sends nothing and never reaches the provider (#46). */
  onRemovePendingTurn?: (sessionId: string, nodeId: string) => void;
  /** Pending approval observations for the frame reminder chip (#46). */
  approvals: ApprovalRequest[];
  canUnbind: boolean;
  /** An orphaned registry record can be re-imported or explicitly forgotten
   *  (#46). Both are home-canvas actions. */
  canReimport: boolean;
  canForget: boolean;
  onReimport?: (sessionId: string) => void;
  onForget?: (sessionId: string) => void;
  /** The native DSH session view is reachable, and why not when it is not. */
  canOpenSession: boolean;
  openSessionDisabledReason?: OpenSessionDisabledReason;
  /** Open the native DSH session view for this frame (#46). */
  onOpenSession?: (sessionId: string) => void;
  /** Where the session is homed (#39). `home` owns every write action;
   *  `link`/`none` are read-only. */
  homeState: FrameHomeState;
  homeCanvasId?: string | null;
  /** The home canvas's display name, when the app can resolve it. */
  homeCanvasLabel?: string;
  /** This session was converted to canvas compiled context (#44): its frame
   *  stays as the source marker, but it no longer follows a runtime. */
  converted: boolean;
  /** The canvas the conversion was recorded from; absent until converted. */
  convertedCanvasId?: string;
  /** An explicit in-place conversion is offered (and legal) for this frame. */
  canConvert: boolean;
  /** The concrete blocker when `canConvert` is false. */
  convertDisabledReason?: ConvertDisabledReason;
  /** A conversion request is in flight. */
  converting: boolean;
  onConvert?: (sessionId: string) => void;
  /** An explicit "make home" is offered (and legal) for this frame. */
  canMakeHome: boolean;
  /** The concrete blocker when `canMakeHome` is false. */
  makeHomeDisabledReason?: MakeHomeDisabledReason;
  /** Last migration failure, shown inline until the next attempt. */
  makeHomeError?: string;
  onMakeHome?: (sessionId: string) => void;
  onOpenHomeCanvas?: (canvasId: string) => void;
  /** Import lock/divergence facts and the explicit exits (#42). */
  lockReason?: FrameProjection['lockReason'];
  divergence?: FrameProjection['divergence'];
  /** The import generation this frame was created from. The re-import exit
   *  names generation + 1. */
  generation?: FrameProjection['generation'];
  canRecheck: boolean;
  /** Only an `unverified` lock can be force-unlocked (with a second
   *  confirmation and the risk copy in the frame, #42). */
  canForceUnlock: boolean;
  canIgnoreExternalTurns: boolean;
  canImportGeneration: boolean;
  onRecheck?: (sessionId: string, force: boolean) => void;
  onIgnoreExternalTurns?: (sessionId: string) => void;
  onImportGeneration?: (sessionId: string) => void;
  /** This frame is a branch/redo child: its provider and cwd are inherited from
   *  the source session and locked. The header says so; no selector is offered. */
  inheritedLock: boolean;
  /** The turn from which a later redo undid this session's file changes. The
   *  frame shows the stale banner until the person unbinds it (#37). */
  fileStateStaleFromTurnId?: string;
  /** The host recorded a partial redo: the child was kept but the file rewind
   *  did not finish. The frame offers a retry or an explicit keep (#37). */
  redoPartial?: RedoPartialState;
  /** This frame is the kept child of a partial redo. It shows the gate and
   *  cannot take a turn until the person keeps the current files or retries. */
  redoGate?: FrameRedoGate;
  /** The unsent draft's question. A redo draft arrives prefilled with the
   *  original question; editing it never edits the sent turn in place. */
  draftQuestion?: string;
  /** Items staged on the frame's unsent turn, in payload order. Only a draft
   *  can be staged into; a sent turn is frozen (#34). */
  stagedChips: SessionStagedChip[];
  /** Display-only payload estimate; the canvas never truncates or blocks. */
  estimatePayload?: (sessionId: string, question: string) => PayloadEstimate;
  /** Latest completed turn's context footprint, or the unreported fact. */
  usage: FrameUsageHeader;
  /** Latest completed compaction, if the provider reports compaction. */
  compaction: FrameCompactionHeader;
  onToggleCollapse?: (sessionId: string) => void;
  onConfigure?: (sessionId: string) => void;
  /** Open the redo entry for a partial gate's turn (#37). */
  onRedo?: (sessionId: string, turnId: string) => void;
  /** Keep the current files after a partial redo: seed the kept child's draft
   *  from the original turn without restoring anything further (#37). */
  onKeepRedo?: (sessionId: string, turnId: string) => void;
  /** The composer's first keystroke creates the pending turn an injection can
   *  target before the question is sent (#33). */
  onCompose?: (sessionId: string) => void;
  /** The composer was emptied before send: drop the unused pending node. */
  onDiscardDraft?: (sessionId: string) => void;
  onSend?: (sessionId: string, question: string) => void;
  onCancel?: (sessionId: string, turnId: string) => void;
  onUnbind?: (sessionId: string) => void;
  onSetModel?: (sessionId: string, model: string) => void;
  onSetPermissionMode?: (sessionId: string, mode: string) => void;
  /** Remove a staged item from the unsent turn. */
  onUnstageSource?: (sessionId: string, sourceId: string) => void;
  /** Move a staged item one place up (`-1`) or down (`1`). */
  onMoveStagedSource?: (sessionId: string, sourceId: string, delta: -1 | 1) => void;
  /** Stage a local file by absolute path; content is never copied. */
  onStageFilePath?: (sessionId: string, path: string) => void;
}

/** The turn-detail block this ticket owns (#45). Timeline, approval and status
 *  blocks belong to #46; the card itself renders none of this. */
export interface SessionTurnDetailData {
  usage: TurnUsageDisplay;
  /** Rows for the current density; an absent `tokens` is unreported. */
  usageRows: UsageRow[];
  compactions: CompactionEntry[];
  /** A between-turn compaction is attached here; the card shows a tick. */
  compactedBefore: boolean;
}

export interface SessionTurnData {
  stepKind: 'session-turn';
  sessionId: string;
  turnId: string;
  index: number;
  /** This turn belongs to a converted session: it is canvas content now and
   *  carries ordinary node styling, not an agent-turn signature (#44). */
  converted: boolean;
  status: TurnProjection['status'];
  question?: string;
  answer?: string;
  tools: SessionToolView[];
  transientText?: string;
  transientThinking?: string;
  /** Reasoning the provider made durable; detail only, never the map (#46). */
  thinking?: string;
  /** The A timeline the detail panel shows by default (#46). */
  timeline: TurnTimelineEntry[];
  /** The map-tier card: question, short answer, tool/file/token/cost facts,
   *  and the approval reminder. Never carries thinking or output text. */
  map: TurnMapSummary;
  /** The read-only approval record for this turn, pending or resolved. */
  approval?: ApprovalRequest;
  /** The runs this turn dispatched (#47). A turn can carry more than one only
   *  if a host retained a retry on the same turn; normally one. */
  subagentRuns?: SubagentRun[];
  /** The host refused the dispatch after the turn was sent; the turn stays,
   *  the Agent card cannot. */
  subagentError?: string;
  /** Read by the detail panel, never by the turn card's Q&A body. */
  detail: SessionTurnDetailData;
  /** A completed turn can be branched: the child keeps this turn and later. */
  canBranch: boolean;
  /** A completed turn with a child-native file checkpoint can be redone: the
   *  child drops this turn and later, and this turn's files are restored. */
  canRedo: boolean;
  /** The concrete blocker when `canRedo` is false. */
  redoDisabledReason?: RedoDisabledReason;
  /** A completed turn on an owned session can have its files restored in place
   *  (#38): no fork, no new session, the conversation stays put. */
  canRestore: boolean;
  /** The concrete blocker when `canRestore` is false. */
  restoreDisabledReason?: RestoreDisabledReason;
  onOpenDetail?: (sessionId: string, turnId: string) => void;
  onBranch?: (sessionId: string, turnId: string) => void;
  onRedo?: (sessionId: string, turnId: string) => void;
  onRestoreFiles?: (sessionId: string, turnId: string) => void;
  /** Editing a sent query opens the redo entry, prefilled with the original
   *  question; the sent turn is never edited in place (#37). */
  onEditQuestion?: (sessionId: string, turnId: string) => void;
  /** Open the DSH session view without changing the canvas (#46). */
  onOpenSession?: (sessionId: string) => void;
  canOpenSession: boolean;
  openSessionDisabledReason?: OpenSessionDisabledReason;
  /** Cancel a running subagent from its Agent card (#47). */
  onCancelSubagent?: (sessionId: string, runId: string) => void;
  /** Retry a settled run: a new dispatch turn, pre-filled in this session's
   *  composer. Only the Agent card offers it (#48). */
  onRetrySubagent?: (sessionId: string, runId: string) => void;
  /** Whether retry may be offered for a run: the session can take a new turn
   *  and the source branch is still on the canvas. The card hides the action
   *  rather than offering a click that the action would refuse (#48). */
  canRetrySubagent?: (runId: string) => boolean;
  /** The run a badge or run-record click asked to reveal. The Agent card
   *  expands again when the token changes (#48). */
  focusedSubagentRunId?: string;
  subagentFocusToken?: number;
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

/** The React-Flow edge the unified controller owns. The stroke rides the
 *  style, the grammar rides `data`; there is deliberately no depth toggle. */
export interface SessionFlowEdge {
  id: string;
  type: 'unified';
  source: string;
  target: string;
  sourceHandle: string;
  targetHandle: string;
  style: Record<string, unknown>;
  markerEnd: { type: 'arrowclosed'; color: string; width: number; height: number };
  data: {
    stroke: CanvasEdgeRef['stroke'];
    kind: CanvasEdgeRef['kind'];
    contextDepth?: 'full';
    onDeleteEdge?: (edgeId: string) => void;
  };
  selected?: boolean;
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
  /** Resolve a project canvas node's kind for edge validation. Session ids are
   *  recognised by prefix without asking. Unknown nodes read as canvas nodes. */
  nodeKind?: (nodeId: string) => CanvasNodeKind | 'frame' | undefined;
  /** Resolve the facts a project canvas node contributes to a staged payload.
   *  Content is read at freeze time; the canvas document only keeps refs. */
  resolveCanvasSource?: (nodeId: string) => CanvasSourceFacts | undefined;
  /** Called once a send is submitted with the canvas nodes that went into
   *  its staged context. The app freezes them: a sent source is read-only
   *  until explicitly unfrozen (#32). */
  onFreezeSources?: (nodeIds: string[], at: string) => void;
  /** Open the read-only turn detail (usage/compaction, #45). */
  onOpenDetail?: (sessionId: string, turnId: string) => void;
  /** Open the branch dialog for one completed turn (#36). The dialog calls
   *  `canvas.branch`; the canvas never owns React dialog state. */
  onBranch?: (sessionId: string, turnId: string) => void;
  /** Open the redo dialog for one completed turn (#37). The dialog owns the
   *  dry-run, the writer acknowledgment and the partial gate. */
  onRedo?: (sessionId: string, turnId: string) => void;
  /** Open the standalone file restore dialog for one completed turn (#38). */
  onRestoreFiles?: (sessionId: string, turnId: string) => void;
  /** Keep the partly-restored files after a partial redo (#37). */
  onKeepRedo?: (sessionId: string, turnId: string) => void;
  /** The node plus its upstream structural canvas nodes. The grammar uses this
   *  closure to refuse an injection that would feed a session content derived
   *  from that same session (#35). */
  upstreamOf?: (nodeId: string) => readonly string[];
  /** Resolve a canvas id to its display name for the read-only-link banner. */
  canvasLabelOf?: (canvasId: string) => string | undefined;
  /** Switch the app to another canvas; the link banner's "open home" uses it. */
  onOpenHomeCanvas?: (canvasId: string) => void;
  /** Open the DSH session view (#46). The app owns the native navigation; the
   *  canvas only names the session, so the browser tab title never changes. */
  onOpenSession?: (sessionId: string) => void;
  /** The localized dispatch template. Retry uses it so the pre-filled turn
   *  follows the UI language; absent, the English template is the default. */
  dispatchInstructionOf?: (sourceBranchNodeId: string) => string;
}

/** Either half of a frame's members: a host turn the canvas has seen, or a
 *  pending turn the host has not named yet. Layout treats them alike. */
type CanvasLayoutRef = CanvasTurnRef | CanvasPendingTurnRef;

interface TurnLayout {
  turn: TurnProjection;
  ref: CanvasLayoutRef;
  position: CanvasPosition;
  size: { width: number; height: number };
}

/** `session-frame:<sessionId>` is stable for the life of a session, and a
 *  cwd rebind keeps the existing frame id (ADR 0010). */
export function frameNodeId(sessionId: string): string {
  return `session-frame:${sessionId}`;
}

/** A located frame is highlighted for roughly two seconds (#43). The card
 *  remains clickable meanwhile; the highlight is a view fact, not a gate. */
export const LOCATE_HIGHLIGHT_MS = 2000;

export class SessionCanvas {
  readonly canvasId: string;
  private readonly provider: SessionProvider | null;
  private readonly storage: CanvasDocumentStorage | null;
  private placement: () => CanvasPosition;
  private onToggleCollapse: ((sessionId: string) => void) | undefined;
  private onConfigure: ((sessionId: string) => void) | undefined;
  private onFreezeSources: ((nodeIds: string[], at: string) => void) | undefined;
  private onOpenDetail: ((sessionId: string, turnId: string) => void) | undefined;
  private onBranch: ((sessionId: string, turnId: string) => void) | undefined;
  private onRedo: ((sessionId: string, turnId: string) => void) | undefined;
  private onRestoreFiles: ((sessionId: string, turnId: string) => void) | undefined;
  private onKeepRedo: ((sessionId: string, turnId: string) => void) | undefined;
  private nodeKind: ((nodeId: string) => CanvasNodeKind | 'frame' | undefined) | undefined;
  private resolveCanvasSource: ((nodeId: string) => CanvasSourceFacts | undefined) | undefined;
  private upstreamOf: ((nodeId: string) => readonly string[]) | undefined;
  private canvasLabelOf: ((canvasId: string) => string | undefined) | undefined;
  private onOpenHomeCanvas: ((canvasId: string) => void) | undefined;
  private onOpenSession: ((sessionId: string) => void) | undefined;
  private usageDensity: UsageDensity;

  private projection = new SessionProjection();
  private doc: CanvasDocument;
  private listeners = new Set<() => void>();
  private version = 0;

  private disposed = false;
  /** The document has been read at least once; `loading` dedupes concurrent
   *  reads for actions that may run before the mount effect's load(). */
  private loaded = false;
  private loading: Promise<void> | null = null;
  /** Frames a locate action highlighted, and the timers that clear them. */
  private readonly located = new Set<string>();
  private readonly locateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Another tab owns this canvas, or the stored document is unreadable. */
  private readOnly = false;
  /** Why the canvas is read-only; `null` while it is the writer. */
  private readOnlyCause: 'tab' | 'document' | null = null;
  private releaseLock: (() => void) | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private commitTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly streams = new Map<string, { stop: () => void }>();
  private readonly selected = new Set<string>();
  private readonly selectedEdges = new Set<string>();
  /** Drag positions not yet committed to the document. */
  private readonly pendingPositions = new Map<string, CanvasPosition>();
  /** sessionId -> the pending node a send is waiting on. */
  private readonly sending = new Map<string, { pendingTurnId: string }>();
  /** Sessions whose in-place conversion is in flight (#44). */
  private readonly converting = new Set<string>();
  private readonly sendErrors = new Map<string, string>();
  /** Dispatch failures keyed by the dispatch turn: the turn was sent, but the
   *  host refused or failed to start the run (#47). */
  private readonly dispatchErrors = new Map<string, string>();
  /** provider route -> its model group; fetched once per canvas lifetime. */
  private readonly modelsByProvider = new Map<string, ModelOption[]>();
  private readonly modelsLoading = new Set<string>();
  private readonly configErrors = new Map<string, string>();
  private readonly makeHomeErrors = new Map<string, string>();
  private dispatchInstructionOf: ((sourceBranchNodeId: string) => string) | undefined;
  /** The run a badge/run-record click revealed, plus a token so a repeated
   *  click re-expands a card the person collapsed (#48). Display state only. */
  private subagentFocus: SubagentFocus | null = null;
  private subagentFocusToken = 0;

  constructor(options: SessionCanvasOptions) {
    this.canvasId = options.canvasId;
    this.provider = options.provider;
    this.storage = options.storage;
    this.placement = options.placement ?? (() => ({ x: 120, y: 120 }));
    this.onToggleCollapse = options.onToggleCollapse;
    this.onConfigure = options.onConfigure;
    this.onFreezeSources = options.onFreezeSources;
    this.onOpenDetail = options.onOpenDetail;
    this.onBranch = options.onBranch;
    this.onRedo = options.onRedo;
    this.onRestoreFiles = options.onRestoreFiles;
    this.onKeepRedo = options.onKeepRedo;
    this.nodeKind = options.nodeKind;
    this.resolveCanvasSource = options.resolveCanvasSource;
    this.upstreamOf = options.upstreamOf;
    this.canvasLabelOf = options.canvasLabelOf;
    this.onOpenHomeCanvas = options.onOpenHomeCanvas;
    this.onOpenSession = options.onOpenSession;
    this.dispatchInstructionOf = options.dispatchInstructionOf;
    // Density is DSH's preference, advertised on the boot global; the canvas
    // never grows a setting of its own (ADR 0009).
    this.usageDensity = injectedUsageDensity();
    this.doc = emptyCanvasDocument(options.canvasId);
  }

  get enabled(): boolean {
    return this.provider !== null && this.storage !== null;
  }

  /** False when another tab owns the canvas or its document is unreadable. */
  get writable(): boolean {
    return !this.readOnly;
  }

  /** Why this tab cannot write the canvas document, or `null` when it can. */
  get readOnlyReason(): 'tab' | 'document' | null {
    return this.readOnly ? this.readOnlyCause ?? 'tab' : null;
  }

  /** Latest React callbacks, synced after render so the controller never
   *  reads values that were only meaningful during a previous render. */
  setCallbacks(callbacks: {
    placement?: () => CanvasPosition;
    onToggleCollapse?: (sessionId: string) => void;
    onConfigure?: (sessionId: string) => void;
    onFreezeSources?: (nodeIds: string[], at: string) => void;
    onOpenDetail?: (sessionId: string, turnId: string) => void;
    onBranch?: (sessionId: string, turnId: string) => void;
    onRedo?: (sessionId: string, turnId: string) => void;
    onRestoreFiles?: (sessionId: string, turnId: string) => void;
    onKeepRedo?: (sessionId: string, turnId: string) => void;
    nodeKind?: (nodeId: string) => CanvasNodeKind | 'frame' | undefined;
    resolveCanvasSource?: (nodeId: string) => CanvasSourceFacts | undefined;
    upstreamOf?: (nodeId: string) => readonly string[];
    canvasLabelOf?: (canvasId: string) => string | undefined;
    onOpenHomeCanvas?: (canvasId: string) => void;
    onOpenSession?: (sessionId: string) => void;
    dispatchInstructionOf?: (sourceBranchNodeId: string) => string;
  }): void {
    if (callbacks.placement) this.placement = callbacks.placement;
    if (callbacks.nodeKind) this.nodeKind = callbacks.nodeKind;
    this.resolveCanvasSource = callbacks.resolveCanvasSource;
    this.upstreamOf = callbacks.upstreamOf;
    this.onToggleCollapse = callbacks.onToggleCollapse;
    this.onConfigure = callbacks.onConfigure;
    this.onFreezeSources = callbacks.onFreezeSources;
    this.onOpenDetail = callbacks.onOpenDetail;
    this.onBranch = callbacks.onBranch;
    this.onRedo = callbacks.onRedo;
    this.onRestoreFiles = callbacks.onRestoreFiles;
    this.onKeepRedo = callbacks.onKeepRedo;
    if (callbacks.canvasLabelOf) this.canvasLabelOf = callbacks.canvasLabelOf;
    if (callbacks.onOpenHomeCanvas) this.onOpenHomeCanvas = callbacks.onOpenHomeCanvas;
    this.onOpenSession = callbacks.onOpenSession;
    this.dispatchInstructionOf = callbacks.dispatchInstructionOf;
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
    if (this.loading) return this.loading;
    const running = this.loadDocument();
    this.loading = running;
    return running.finally(() => {
      if (this.loading === running) this.loading = null;
      this.loaded = true;
    });
  }

  /** Attach/locate may run before the mount effect's load(); both wait for the
   *  document so an addFrame is never overwritten by a late read. */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loading) return this.loading;
    await this.load();
  }

  private async loadDocument(): Promise<void> {
    this.disposed = false;
    try {
      const acquired = await this.acquireDocumentLock();
      const read = this.storage
        ? await readCanvasDocument(this.storage, this.canvasId)
        : { state: 'absent' as const, document: null };
      // A corrupt or future-version document is set aside, not overwritten:
      // the canvas stays readable but stops writing until it is repaired.
      const invalid = read.state === 'invalid';
      this.readOnly = !acquired || invalid;
      this.readOnlyCause = invalid ? 'document' : acquired ? null : 'tab';
      this.doc = read.document ?? emptyCanvasDocument(this.canvasId);
      this.notify();
      await Promise.all(this.doc.frames.map((frame) => this.refresh(frame.sessionId)));
      // Pending turns are canvas optimism: a reload must bring them back, and
      // the ones already handed to the host are re-driven with the same
      // idempotency key so the host returns the turn it already started (#32).
      this.seedPendingTurns();
      this.notify();
      await this.resumeSubmittedTurns();
    } catch (error) {
      console.warn('[session-canvas] load failed', error);
    }
  }

  /** One writing tab per canvas (ADR 0005). Where Web Locks is unavailable
   *  (plain web builds, tests) the tab is the writer. A second tab asks with
   *  `ifAvailable` and stays read-only; an explicit `takeOver` steals the lock,
   *  which rejects the previous writer's request and turns it read-only. */
  private async acquireDocumentLock(
    options: { ifAvailable?: boolean; steal?: boolean } = {},
  ): Promise<boolean> {
    if (this.releaseLock) return true;
    if (typeof navigator === 'undefined' || !navigator.locks) return true;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const acquired = await new Promise<boolean>((resolve) => {
      const request = navigator.locks.request(
        `thoughtdag:canvas:${this.canvasId}`,
        options.steal ? { steal: true } : { ifAvailable: options.ifAvailable ?? true },
        async (lock) => {
          if (!lock) {
            resolve(false);
            return;
          }
          resolve(true);
          await held;
        },
      );
      // A steal rejects the previous holder's request. The holder never wrote
      // through the rejection, so it simply stops writing and says why.
      void request.catch(() => {
        if (this.disposed || this.releaseLock !== release) return;
        this.releaseLock = null;
        this.readOnly = true;
        this.readOnlyCause = 'tab';
        this.notify();
      });
    });
    if (acquired) {
      this.releaseLock = release;
      // The lock can end without dispose (another tab's explicit takeover).
      // Keep the tab readable but stop it writing.
      void held.then(() => {
        if (this.disposed || this.releaseLock !== release) return;
        this.releaseLock = null;
        this.readOnly = true;
        this.readOnlyCause = 'tab';
        this.notify();
      });
    }
    return acquired;
  }

  /** Explicitly take the canvas over from another tab. The request steals the
   *  lock, so the previous writer stops immediately, then reloads the document
   *  because that writer may have changed it. */
  async takeOver(): Promise<boolean> {
    if (this.disposed || !this.enabled || this.writable) return this.writable;
    if (this.readOnlyCause === 'document') return false;
    const acquired = await this.acquireDocumentLock({ steal: true });
    if (!acquired) return false;
    this.readOnly = false;
    this.readOnlyCause = null;
    await this.load();
    return this.writable;
  }

  dispose(): void {
    this.disposed = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.commitTimer) clearTimeout(this.commitTimer);
    this.saveTimer = null;
    this.commitTimer = null;
    for (const timer of this.locateTimers.values()) clearTimeout(timer);
    this.locateTimers.clear();
    this.located.clear();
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

  /** Highlight a frame after a sidebar locate (#43). The default holds for
   *  about two seconds; a click may end it early without hiding the frame. */
  locate(sessionId: string, ms: number = LOCATE_HIGHLIGHT_MS): void {
    if (this.disposed) return;
    const previous = this.locateTimers.get(sessionId);
    if (previous !== undefined) clearTimeout(previous);
    this.located.add(sessionId);
    const timer = setTimeout(() => {
      this.locateTimers.delete(sessionId);
      this.located.delete(sessionId);
      this.notify();
    }, Math.max(0, ms));
    this.locateTimers.set(sessionId, timer);
    this.notify();
  }

  isLocated(sessionId: string): boolean {
    return this.located.has(sessionId);
  }

  /** Session node ids currently on the canvas; used to split node changes
   *  between the project store and this layer. */
  owns(nodeId: string): boolean {
    return nodeId.startsWith('session-frame:') || nodeId.startsWith('session-turn:');
  }

  /** Cross-context edges the unified layer owns; split edge changes the same
   *  way node changes are split. */
  ownsEdge(edgeId: string): boolean {
    return edgeId.startsWith('ctx-edge:');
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
      // A branch child draws only its own new turns; the prefix it inherits
      // from the source stays in the source frame (#36).
      const ownTurns = this.ownTurnsOf(frame);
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
          located: this.located.has(frame.sessionId),
          model: frame.model,
          permissionMode: frame.permissionMode,
          models: this.modelsByProvider.get(frame.provider) ?? [],
          canSwitchModel: this.canSwitchModel(frame),
          canSwitchPermission: this.canSwitchPermission(frame),
          configError: this.configErrors.get(frame.sessionId),
          collapsed: frame.collapsed,
          turnCount: ownTurns.length,
          summary: sessionSummary({ ...frame, turns: ownTurns }),
          inheritedLock: frameRef.branchSource !== undefined,
          canConfigure: this.canConfigure(frame.sessionId),
          sending: this.sending.has(frame.sessionId),
          sendError: this.sendErrors.get(frame.sessionId),
          canSend: this.canSend(frame),
          sendDisabledReason: this.sendDisabledReason(frame),
          showComposer: composer,
          hasRunningTurn: runningTurn !== undefined,
          // The host can only interrupt a turn it has named; a pending node is
          // still local optimism and must not become a cancel target.
          runningTurnId: runningTurn?.status === 'running' && this.isHome(frame)
            ? runningTurn.turnId
            : undefined,
          pendingCount: this.pendingCount(frame.sessionId),
          pendingTurns: this.pendingTurnViews(frame),
          onRemovePendingTurn: this.handleRemovePendingTurn,
          approvals: this.pendingApprovalsOf(frame),
          canUnbind: this.writable,
          canReimport: this.canReimport(frame),
          canForget: this.canForget(frame),
          onReimport: this.handleReimport,
          onForget: this.handleForget,
          canOpenSession: this.canOpenSession(frame),
          openSessionDisabledReason: this.openSessionDisabledReasonOf(frame),
          onOpenSession: this.handleOpenSession,
          homeState: this.homeStateOf(frame),
          homeCanvasId: frame.homeCanvasId,
          homeCanvasLabel: frame.homeCanvasId
            ? this.canvasLabelOf?.(frame.homeCanvasId) ?? frame.homeCanvasId
            : undefined,
          converted: frame.status === 'converted',
          convertedCanvasId: frame.convertedCanvasId,
          canConvert: this.canConvert(frame),
          convertDisabledReason: this.convertDisabledReason(frame),
          converting: this.converting.has(frame.sessionId),
          onConvert: this.handleConvert,
          canMakeHome: this.canMakeHome(frame),
          makeHomeDisabledReason: this.makeHomeDisabledReason(frame),
          makeHomeError: this.makeHomeErrors.get(frame.sessionId),
          onMakeHome: this.handleMakeHome,
          onOpenHomeCanvas: this.handleOpenHomeCanvas,
          lockReason: frame.lockReason ?? null,
          divergence: frame.divergence ?? null,
          generation: frame.generation,
          canRecheck: this.canRecheck(frame),
          canForceUnlock: this.canForceUnlock(frame),
          canIgnoreExternalTurns: this.canIgnoreExternalTurns(frame),
          canImportGeneration: this.canImportGeneration(frame),
          onRecheck: this.handleRecheck,
          onIgnoreExternalTurns: this.handleIgnoreExternalTurns,
          onImportGeneration: this.handleImportGeneration,
          fileStateStaleFromTurnId: frame.fileStateStaleFromTurnId ?? undefined,
          redoPartial: partialRedoFor(frame),
          redoGate: this.redoGateOf(frame),
          draftQuestion: this.draftOf(frame.sessionId)?.question || undefined,
          stagedChips: this.stagedChipsFor(frame.sessionId),
          estimatePayload: this.estimatePayload,
          usage: frameUsageHeader(frame.turns, frame.capabilities),
          compaction: frameCompactionHeader(frame.compactions, frame.capabilities),
          onToggleCollapse: this.onToggleCollapse,
          onConfigure: this.onConfigure,
          /** The partial gate's retry reopens the redo entry for that turn. */
          onRedo: this.onRedo,
          onKeepRedo: this.onKeepRedo,
          onCompose: this.handleCompose,
          onDiscardDraft: this.handleDiscardDraft,
          onSend: this.handleSend,
          onCancel: this.handleCancel,
          onUnbind: this.handleUnbind,
          onSetModel: this.handleSetModel,
          onSetPermissionMode: this.handleSetPermissionMode,
          onUnstageSource: this.handleUnstageSource,
          onMoveStagedSource: this.handleMoveStagedSource,
          onStageFilePath: this.handleStageFilePath,
        },
        selected: this.selected.has(frameRef.frameId),
        draggable: true,
        zIndex: -1,
      });
      if (frame.collapsed) continue;
      for (const entry of layout) {
        const compactions = compactionsForTurn(entry.turn.turnId, frame.compactions);
        const redoReason = this.redoDisabledReason(frame, entry.turn);
        const restoreReason = this.restoreDisabledReason(frame, entry.turn);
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
            // Conversion keeps the retained DSH source as the turn's
            // projection (ADR 0005; no canvas copy of turn content). The node
            // is ordinary canvas content for layout and edges; only its write
            // actions are gone (#44).
            converted: frame.status === 'converted',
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
            thinking: entry.turn.thinking,
            timeline: buildTurnTimeline({
              question: entry.turn.question,
              thinking: entry.turn.thinking,
              answer: entry.turn.answer,
              tools: entry.turn.tools,
              approval: entry.turn.approval,
            }, compactions),
            map: turnMapSummary({
              question: entry.turn.question,
              answer: entry.turn.answer,
              tools: entry.turn.tools,
              usage: entry.turn.usage,
              approval: entry.turn.approval,
            }),
            approval: entry.turn.approval,
            subagentRuns: entry.turn.subagentRuns,
            subagentError: entry.turn.subagentRuns?.length
              ? undefined
              : this.dispatchErrors.get(entry.turn.turnId),
            onCancelSubagent: this.handleCancelSubagent,
            onRetrySubagent: this.handleRetrySubagent,
            canRetrySubagent: (runId: string) => this.canRetrySubagent(frame.sessionId, runId),
            ...(this.subagentFocus
              && entry.turn.subagentRuns?.some((run) => run.runId === this.subagentFocus?.runId)
              ? {
                focusedSubagentRunId: this.subagentFocus.runId,
                subagentFocusToken: this.subagentFocus.token,
              }
              : {}),
            onOpenSession: this.handleOpenSession,
            canOpenSession: this.canOpenSession(frame),
            openSessionDisabledReason: this.openSessionDisabledReasonOf(frame),
            detail: (() => {
              const usage = turnUsageDisplay(entry.turn.usage, frame.capabilities);
              return {
                usage,
                usageRows: usage.usage ? usageRows(usage.usage, this.usageDensity) : [],
                compactions,
                compactedBefore: compactions.some((compaction) => compaction.betweenTurns),
              };
            })(),
            canBranch: this.canBranchTurn(frame, entry.turn),
            canRedo: redoReason === undefined,
            redoDisabledReason: redoReason,
            canRestore: restoreReason === undefined,
            restoreDisabledReason: restoreReason,
            onOpenDetail: this.onOpenDetail,
            onBranch: this.onBranch,
            onRedo: this.onRedo,
            onRestoreFiles: this.onRestoreFiles,
            onEditQuestion: this.onRedo,
          },
          selected: this.selected.has(entry.ref.nodeId),
          draggable: true,
        });
      }
    }
    return out;
  }

  /** The document's cross-context edges as React Flow edges. Edges into a
   *  collapsed frame's turns are skipped: their endpoint is not rendered. */
  edges(): SessionFlowEdge[] {
    const visible = new Set<string>();
    for (const frame of this.projection.frames()) {
      if (frame.collapsed) continue;
      for (const ref of this.layoutRefsOf(frame.sessionId)) {
        if (frame.turns.some((turn) => turn.turnId === ref.turnId)) visible.add(ref.nodeId);
      }
    }
    const out: SessionFlowEdge[] = [];
    for (const edge of this.doc.edges) {
      const source = this.resolveEndpoint(edge.source);
      const target = this.resolveEndpoint(edge.target);
      if (!source || !target) continue;
      if (source.kind === 'frame' || target.kind === 'frame') continue;
      if (source.kind === 'session-turn' && !visible.has(edge.source)) continue;
      if (target.kind === 'session-turn' && !visible.has(edge.target)) continue;
      const stroke = strokeOfEdge(edge);
      const style = stroke === 'dotted'
        ? { stroke: 'var(--color-accent)', strokeWidth: 3, strokeDasharray: '0.5 5', strokeLinecap: 'round' }
        : stroke === 'dashed'
          ? { stroke: 'var(--color-accent)', strokeWidth: 2, strokeDasharray: '8 4' }
          : { stroke: 'var(--color-accent)', strokeWidth: 2 };
      out.push({
        id: edge.edgeId,
        type: 'unified',
        source: edge.source,
        target: edge.target,
        // A reference leaves the turn's right port; an injection leaves a
        // canvas node's ordinary bottom port.
        sourceHandle: source.kind === 'session-turn' ? 'reference' : 'continue',
        // Only a pending turn accepts an injection; a continuation enters a
        // turn from the top like the within-frame grammar.
        targetHandle: target.kind === 'session-turn'
          ? (target.pending ? 'inject' : 'top')
          : 'top',
        style,
        markerEnd: { type: 'arrowclosed' as const, color: 'var(--color-accent)', width: 16, height: 16 },
        data: {
          stroke,
          kind: edge.kind,
          ...(edge.contextDepth ? { contextDepth: edge.contextDepth } : {}),
          onDeleteEdge: this.handleDeleteEdge,
        },
        selected: this.selectedEdges.has(edge.edgeId),
      });
    }
    return out;
  }

  // ---- cross-context edges ------------------------------------------------

  /** Resolve one drag/click gesture into an edge, or refuse it with a reason
   *  the UI can localize. Depth is chosen here and never changed afterwards. */
  connectNodes(
    sourceId: string,
    targetId: string,
    options?: { alt?: boolean; stroke?: 'solid' },
  ): { ok: true; edge: CanvasEdgeRef } | { ok: false; reason: EdgeRejectionReason } {
    if (!this.writable) return { ok: false, reason: 'read-only' };
    const source = this.resolveEndpoint(sourceId);
    const target = this.resolveEndpoint(targetId);
    if (!source || !target) return { ok: false, reason: 'invalid-target' };
    const result = edgeForGesture(source, target, {
      alt: options?.alt,
      stroke: options?.stroke,
      existing: this.doc.edges,
      turnIndex: (nodeId) => this.turnIndexOfNode(nodeId),
      upstreamIds: this.upstreamOf,
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    // An injection writes the target session's pending turn, so it needs that
    // session's home canvas, not just a writable document (#39).
    if (result.edge.kind === 'injection' && target.kind === 'session-turn') {
      const frame = this.projection.frame(target.sessionId);
      if (!frame || !this.isHome(frame)) return { ok: false, reason: 'read-only-link' };
    }
    this.doc = addCanvasEdge(this.doc, result.edge);
    if (result.absorbed.length > 0) {
      this.doc = removeCanvasEdges(this.doc, result.absorbed);
      for (const edgeId of result.absorbed) this.selectedEdges.delete(edgeId);
    }
    this.saveSoon();
    this.notify();
    return { ok: true, edge: result.edge };
  }

  /** The explicit alternative to an injection the grammar refused as a
   *  semantic cycle (#47, ADR 0008). It does not send anything: it verifies
   *  that this is exactly a cycle, then pre-fills the target's draft with the
   *  branch reference and the mandatory dispatch semantics. The person still
   *  sends the turn. */
  beginSubagentDispatch(
    sourceId: string,
    targetId: string,
    options?: { instruction?: string },
  ): BeginSubagentDispatchResult {
    if (!this.writable) return { ok: false, reason: 'read-only' };
    const provider = this.provider;
    if (!provider
      || typeof provider.dispatchSubagent !== 'function'
      || provider.capabilities?.().nativeSubagent !== true) {
      return { ok: false, reason: 'unsupported' };
    }
    const source = this.resolveEndpoint(sourceId);
    const target = this.resolveEndpoint(targetId);
    if (!source || !target || target.kind !== 'session-turn' || !target.pending) {
      return { ok: false, reason: 'invalid-target' };
    }
    const frame = this.projection.frame(target.sessionId);
    if (!frame) return { ok: false, reason: 'invalid-target' };
    if (!this.isHome(frame)) return { ok: false, reason: 'read-only-link' };
    // Only the semantic cycle is dispatchable. A material-only source, a
    // duplicate, or any other rejection keeps the ordinary injection path or
    // its existing reason; none of them silently becomes a subagent run.
    const gate = edgeForGesture(source, target, {
      existing: this.doc.edges,
      turnIndex: (nodeId) => this.turnIndexOfNode(nodeId),
      upstreamIds: this.upstreamOf,
    });
    if (gate.ok) return { ok: false, reason: 'not-semantic-cycle' };
    if (gate.reason !== 'semantic-cycle') return { ok: false, reason: gate.reason };
    if (frame.lease !== 'owned') return { ok: false, reason: 'lease-conflict' };
    if (frame.divergence) return { ok: false, reason: 'divergence' };
    if (!this.canSend(frame)) {
      return {
        ok: false,
        reason: this.sendable(frame) ? 'turn-in-progress' : 'lifecycle',
      };
    }

    const draft = this.prefillDispatchDraft(target.sessionId, sourceId, options?.instruction);
    if (!draft) return { ok: false, reason: 'turn-in-progress' };
    return { ok: true, sessionId: target.sessionId, nodeId: draft.nodeId };
  }

  /** Write the dispatch intent into the session's one unsent draft: the
   *  branch reference, the mandatory instruction and the dispatch source.
   *  The person still sends it. Shared by the semantic-cycle entry and
   *  retry (#47/#48). */
  private prefillDispatchDraft(
    sessionId: string,
    sourceBranchNodeId: string,
    instruction?: string,
  ): { nodeId: string } | undefined {
    const draft = this.composeTurn(sessionId);
    if (!draft) return undefined;
    const ref = this.doc.pendingTurns.find((turn) => turn.nodeId === draft.nodeId);
    if (!ref) return undefined;
    const text = instruction?.trim()
      || this.dispatchInstructionOf?.(sourceBranchNodeId)
      || buildDispatchInstruction({ sourceBranchNodeId });
    const question = ref.question.trim()
      ? `${ref.question.trim()}\n\n${text}`
      : text;
    this.doc = upsertPendingTurnRef(this.doc, {
      nodeId: ref.nodeId,
      frameId: ref.frameId,
      sessionId: ref.sessionId,
      turnId: ref.turnId,
      index: ref.index,
      question,
      ...(ref.position ? { position: ref.position } : {}),
      dispatchSource: { sourceBranchNodeId },
    });
    // The pending node's question changes, so replace the projection entry
    // with the same turn id; its identity (and any drawn edges) stays.
    this.projection.removePendingTurn(ref.sessionId, ref.turnId);
    this.projection.addPendingTurn(ref.sessionId, {
      turnId: ref.turnId,
      index: ref.index,
      question,
    });
    this.saveSoon();
    this.notify();
    return { nodeId: ref.nodeId };
  }

  /** Every reference edge feeding one of these project canvas nodes, with
   *  the DSH turn facts it carries (#35). The project prompt builder reads
   *  this through `session-reference-resolver`; depth comes from the edge, ancestry
   *  from the DSH session's turn sequence — never from canvas structure. */
  referenceSourcesInto(targetNodeIds: readonly string[]): CrossContextSessionReference[] {
    const targets = new Set(targetNodeIds);
    if (targets.size === 0) return [];
    const refs: CrossContextSessionReference[] = [];
    for (const [position, edge] of this.doc.edges.entries()) {
      if (edge.kind !== 'reference' || !targets.has(edge.target)) continue;
      // contextOrder is the reference layer's reordering fact (ADR 0007);
      // document position is its default creation order.
      const source = this.sessionReferenceSourceOfEdge(edge, edge.contextOrder ?? position);
      if (!source) continue;
      refs.push({
        edgeId: edge.edgeId,
        sourceNodeId: edge.source,
        targetNodeId: edge.target,
        depth: edge.contextDepth === 'full' ? 'full' : 'single',
        source,
      });
    }
    return refs;
  }

  private sessionReferenceSourceOfEdge(
    edge: CanvasEdgeRef,
    order: number,
  ): StagedSessionTurnSource | undefined {
    const nodeId = edge.source;
    const parsed = parseSessionTurnNodeId(nodeId);
    if (!parsed) return undefined;
    const endpoint = this.resolveEndpoint(nodeId);
    if (!endpoint || endpoint.kind !== 'session-turn') return undefined;
    const frame = this.projection.frame(parsed.sessionId);
    const turnId = endpoint.turnId;
    const position = frame?.turns.findIndex((turn) => turn.turnId === turnId) ?? -1;
    // Depth is an edge fact, so an edge whose source is temporarily absent
    // still reports the depth it was drawn with.
    const depth: 'full' | 'single' = edge.contextDepth === 'full' ? 'full' : 'single';
    if (!frame || position === -1) {
      return {
        kind: 'session-turn',
        sourceId: `turn:${parsed.sessionId}:${turnId}`,
        order,
        sessionId: parsed.sessionId,
        turnIndex: endpoint.index,
        depth,
        turns: [],
        status: endpoint.status,
      };
    }
    const sourceTurn = frame.turns[position];
    const completedBefore = frame.turns
      .slice(0, position)
      .filter((turn) => turn.status === 'completed');
    const chain = depth === 'full'
      ? frame.turns
        .slice(0, position + 1)
        .filter((turn) => turn.status === 'completed' || turn.turnId === turnId)
      : [sourceTurn];
    return {
      kind: 'session-turn',
      sourceId: `turn:${parsed.sessionId}:${turnId}`,
      order,
      sessionId: parsed.sessionId,
      label: frame.title,
      turnIndex: sourceTurn.index,
      depth,
      turns: chain.map((turn) => ({
        turnId: turn.turnId,
        question: turn.question ?? '',
        answer: turn.answer,
      })),
      ...(depth === 'single'
        ? {
          trail: completedBefore
            .map((turn) => (turn.question ?? '').replace(/\s+/g, ' ').trim())
            .filter((question) => question !== ''),
        }
        : {}),
      status: endpoint.status,
      archived: frame.status === 'archived',
    };
  }

  removeEdge(edgeId: string): void {
    this.selectedEdges.delete(edgeId);
    this.doc = removeCanvasEdge(this.doc, edgeId);
    this.saveSoon();
    this.notify();
  }

  /** React Flow reports selection and deletion for the unified edges it was
   *  handed; only ids this layer owns are accepted. */
  applyEdgeChanges(changes: EdgeChange[]): void {
    let changed = false;
    for (const change of changes) {
      if (!('id' in change) || !this.ownsEdge(change.id)) continue;
      if (change.type === 'select') {
        if (change.selected) this.selectedEdges.add(change.id);
        else this.selectedEdges.delete(change.id);
        changed = true;
        continue;
      }
      if (change.type === 'remove') {
        this.doc = removeCanvasEdge(this.doc, change.id);
        this.selectedEdges.delete(change.id);
        changed = true;
      }
    }
    if (!changed) return;
    this.saveSoon();
    this.notify();
  }

  selectedEdgeIds(): string[] {
    return [...this.selectedEdges];
  }

  deleteSelectedEdges(): void {
    if (this.selectedEdges.size === 0) return;
    this.doc = removeCanvasEdges(this.doc, this.selectedEdges);
    this.selectedEdges.clear();
    this.saveSoon();
    this.notify();
  }

  /** Drop every edge whose canvas-node endpoint is gone. Session endpoints
   *  are checked against the projection/document; a collapsed frame keeps its
   *  edges, an unbound or discarded turn does not. */
  pruneDangling(liveCanvasNodeIds: Iterable<string>): void {
    const live = new Set(liveCanvasNodeIds);
    const doomed: string[] = [];
    for (const edge of this.doc.edges) {
      if (this.danglingEndpoint(edge.source, live) || this.danglingEndpoint(edge.target, live)) {
        doomed.push(edge.edgeId);
      }
    }
    if (doomed.length === 0) return;
    this.doc = removeCanvasEdges(this.doc, doomed);
    for (const edgeId of doomed) this.selectedEdges.delete(edgeId);
    this.saveSoon();
    this.notify();
  }

  private danglingEndpoint(nodeId: string, live: Set<string>): boolean {
    if (nodeId.startsWith('session-frame:')) return true;
    if (nodeId.startsWith('session-turn:')) return this.resolveEndpoint(nodeId) === undefined;
    if (this.nodeKind?.(nodeId) === 'frame') return true;
    return !live.has(nodeId);
  }

  private turnIndexOfNode(nodeId: string): number | undefined {
    const endpoint = this.resolveEndpoint(nodeId);
    return endpoint?.kind === 'session-turn' && !endpoint.pending ? endpoint.index : undefined;
  }

  /** The endpoint facts the grammar needs. Frames are identified by prefix so
   *  a frame can never be mistaken for a node; project canvas nodes fall back
   *  to the injected kind resolver. */
  private resolveEndpoint(nodeId: string): EdgeEndpoint | undefined {
    if (nodeId.startsWith('session-frame:')) {
      return { nodeId, kind: 'frame', sessionId: nodeId.slice('session-frame:'.length) };
    }
    const parsed = parseSessionTurnNodeId(nodeId);
    if (parsed) {
      const frame = this.projection.frame(parsed.sessionId);
      const pendingRef = this.doc.pendingTurns.find((turn) => turn.nodeId === nodeId);
      const turn = frame?.turns.find((candidate) => candidate.turnId === parsed.turnId);
      if (turn) {
        return {
          nodeId,
          kind: 'session-turn',
          sessionId: parsed.sessionId,
          turnId: turn.turnId,
          index: turn.index,
          status: turn.status,
          pending: turn.status === 'pending' && (isPendingTurn(turn.turnId) || pendingRef !== undefined),
        };
      }
      if (pendingRef) {
        return {
          nodeId,
          kind: 'session-turn',
          sessionId: parsed.sessionId,
          turnId: pendingRef.turnId,
          index: pendingRef.index,
          status: 'pending',
          pending: true,
        };
      }
      // A turn sent from the composer keeps the pending-prefixed node id the
      // person drew into. The node id therefore no longer spells the host's
      // turn id; the document ref is the mapping back to it (#33).
      const ref = this.doc.turns.find((candidate) => candidate.nodeId === nodeId);
      if (ref) {
        const live = frame?.turns.find((candidate) => candidate.turnId === ref.turnId);
        return {
          nodeId,
          kind: 'session-turn',
          sessionId: parsed.sessionId,
          turnId: ref.turnId,
          index: live?.index ?? ref.index,
          status: live?.status ?? 'unavailable',
          pending: false,
        };
      }
      return undefined;
    }
    const kind = this.nodeKind?.(nodeId) ?? 'canvas-node';
    if (kind === 'frame') return { nodeId, kind: 'frame', sessionId: '' };
    return { nodeId, kind };
  }

  private readonly handleDeleteEdge = (edgeId: string): void => {
    this.removeEdge(edgeId);
  };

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

  /** Bring an existing DSH session onto this canvas (#43). The host only
   *  binds placement: no DSH session is created and no transcript is seeded.
   *  A session already homed elsewhere is returned for the caller to follow;
   *  a repeat on this canvas is an idempotent refresh. */
  async bindSession(
    sessionId: string,
    input: { position?: CanvasPosition; provider?: string | null } = {},
  ): Promise<BindToCanvasResult> {
    if (!this.provider || typeof this.provider.bindToCanvas !== 'function') {
      throw new SessionError('unsupported', 'this host cannot bind sessions from the sidebar');
    }
    await this.ensureLoaded();
    const bound = await this.provider.bindToCanvas(sessionId, this.canvasId, input.provider ?? null);
    if (bound.homeCanvasId !== null && bound.homeCanvasId !== this.canvasId) return bound;
    if (!this.doc.frames.some((frame) => frame.sessionId === sessionId)) {
      this.doc = addFrame(this.doc, {
        frameId: frameNodeId(sessionId),
        sessionId,
        position: input.position ?? this.placement(),
      });
      this.saveSoon();
      this.notify();
    }
    await this.refresh(sessionId);
    return bound;
  }

  /** Explicitly move home to this canvas for a session whose home canvas this
   *  browser does not hold (#43). The sidebar's missing-home exit calls this;
   *  unlike binding, it is the explicit `migrateHome` the host validates. */
  async migrateHome(sessionId: string, input: { position?: CanvasPosition } = {}): Promise<void> {
    if (!this.provider || typeof this.provider.migrateHome !== 'function') {
      throw new SessionError('unsupported', 'this host cannot move a session home');
    }
    await this.ensureLoaded();
    await this.provider.migrateHome(sessionId, this.canvasId);
    if (!this.doc.frames.some((frame) => frame.sessionId === sessionId)) {
      this.doc = addFrame(this.doc, {
        frameId: frameNodeId(sessionId),
        sessionId,
        position: input.position ?? this.placement(),
      });
      this.saveSoon();
      this.notify();
    }
    await this.refresh(sessionId);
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

  // ---- branch (#36) -------------------------------------------------------

  /** A completed turn in an owned, linked canvas can be branched. An unlinked
   *  source still offers the action: the dialog asks for the explicit seed
   *  choice instead of the canvas deciding for the person. */
  canBranchTurn(frame: FrameProjection, turn: TurnProjection): boolean {
    return Boolean(
      this.provider
      && typeof this.provider.fork === 'function'
      && this.canWriteFrame(frame)
      && frame.lease === 'owned'
      && !frame.divergence
      && frame.capabilities.forkAnchors === true
      && !LIFECYCLE_STATUS.has(frame.status)
      // The host fixes "no in-flight turn" as a fork precondition (#23 §12);
      // offering the action while a later turn runs would only dead-end.
      && !frame.turns.some((candidate) => candidate.status === 'running' || candidate.status === 'pending')
      && turn.status === 'completed',
    );
  }

  /** Branch from one turn: the host forks DSH and then the provider, and the
   *  child frame appears beside the source turn. The child draws only its own
   *  turns; the inherited prefix stays where it is. One solid line is drawn
   *  from the source turn to the child's first own turn once that turn exists
   *  (#36). */
  async branch(
    sessionId: string,
    turnId: string,
    options: { seed?: 'dsh-context'; position?: CanvasPosition } = {},
  ): Promise<ForkResult> {
    const provider = this.provider;
    if (!provider || typeof provider.fork !== 'function') {
      throw new SessionError('unsupported', 'this provider cannot branch');
    }
    if (!this.writable) {
      throw new SessionError('invalid-state', 'the canvas is read-only', { reason: 'unregistered' });
    }
    const frame = this.projection.frame(sessionId);
    if (frame && !this.isHome(frame)) {
      throw new SessionError('invalid-state', 'this frame is a read-only link', {
        sessionId,
        reason: 'read-only-link',
      });
    }
    const frameRef = this.doc.frames.find((candidate) => candidate.sessionId === sessionId);
    const turn = frame?.turns.find((candidate) => candidate.turnId === turnId);
    if (!frame || !frameRef || !turn) {
      throw new SessionError('not-found', `no such turn: ${sessionId}/${turnId}`, { sessionId, turnId });
    }
    if (turn.status !== 'completed') {
      throw new SessionError('invalid-state', `turn ${turnId} is not completed`, { sessionId, turnId });
    }
    if (frame.lease !== 'owned') {
      throw new SessionError('lease-conflict', `session ${sessionId} is ${frame.lease}`, {
        sessionId,
        lease: frame.lease,
      });
    }
    // The client gate mirrors the host's: no provider link means refusal,
    // unless the person explicitly chose the DSH-side seed.
    if (frame.link !== 'linked' && options.seed !== 'dsh-context') {
      throw new SessionError('unlinked-session', `session ${sessionId} has no provider link`, {
        sessionId,
        link: frame.link,
      });
    }

    const sourceNodeId = this.doc.turns.find(
      (ref) => ref.sessionId === sessionId && ref.turnId === turnId,
    )?.nodeId ?? `session-turn:${sessionId}:${turnId}`;
    const branchSource: CanvasBranchSource = { sessionId, turnId, turnNodeId: sourceNodeId };
    let result: ForkResult;
    try {
      result = await provider.fork(
        sessionId,
        { kind: 'keep', turnId },
        { seed: options.seed, canvasId: this.canvasId },
      );
    } catch (error) {
      // A fork is a divergence check point too: the host persisted the
      // mismatch before refusing, so refresh to expose both exits (#42).
      if (asSessionError(error).code === 'divergence') await this.refresh(sessionId).catch(() => {});
      throw error;
    }
    this.doc = addFrame(this.doc, {
      frameId: frameNodeId(result.sessionId),
      sessionId: result.sessionId,
      position: options.position ?? this.branchPlacement(sourceNodeId),
      branchSource,
      // The child's log starts with the same turns as the source through the
      // cut. Those are inherited, not redrawn.
      inheritedThroughIndex: turn.index,
    });
    this.saveSoon();
    this.notify();
    await this.refresh(result.sessionId);
    return result;
  }

  /** Repair an unlinked half-built child (#36): fork a seeded replacement
   *  from the frame's own branch source, then take the broken frame off this
   *  canvas. The broken session stays in the registry and the DSH sidebar —
   *  the canvas neither hides nor disguises it — but it stops hanging here. */
  async repairBranch(sessionId: string): Promise<ForkResult> {
    const frameRef = this.doc.frames.find((candidate) => candidate.sessionId === sessionId);
    const frame = this.projection.frame(sessionId);
    if (!frameRef || !frame) {
      throw new SessionError('not-found', `no such frame: ${sessionId}`, { sessionId });
    }
    const source = frameRef.branchSource;
    if (!source) {
      throw new SessionError('invalid-state', `session ${sessionId} is not a branch child`, {
        sessionId,
        reason: 'not-a-branch-child',
      });
    }
    if (frame.link === 'linked') {
      throw new SessionError('invalid-state', `session ${sessionId} already has a provider link`, {
        sessionId,
        reason: 'branch-child-linked',
      });
    }
    // A child with turns of its own is no longer the half-built state: a
    // replacement would fork at the original cut and lose those turns.
    if (this.ownTurnsOf(frame).length > 0) {
      throw new SessionError('invalid-state', `session ${sessionId} already has its own turns`, {
        sessionId,
        reason: 'branch-child-has-turns',
      });
    }
    const result = await this.branch(source.sessionId, source.turnId, {
      seed: 'dsh-context',
      position: frameRef.position,
    });
    await this.unbind(sessionId);
    return result;
  }

  /** Place a child frame to the right of the source turn it hangs from. */
  private branchPlacement(sourceNodeId: string): CanvasPosition {
    const source = this.doc.turns.find((turn) => turn.nodeId === sourceNodeId)
      ?? this.doc.pendingTurns.find((turn) => turn.nodeId === sourceNodeId);
    if (!source?.position) return this.placement();
    return { x: source.position.x + SESSION_TURN_WIDTH + SESSION_TURN_GAP * 4, y: source.position.y };
  }

  /** Turns at or below a child's inherited index belong to the source prefix
   *  and are never drawn in the child frame. */
  private ownTurnsOf(frame: FrameProjection): TurnProjection[] {
    const inherited = this.inheritedIndex(frame.sessionId);
    return inherited === undefined ? frame.turns : frame.turns.filter((turn) => turn.index > inherited);
  }

  private inheritedIndex(sessionId: string): number | undefined {
    return this.doc.frames.find((frame) => frame.sessionId === sessionId)?.inheritedThroughIndex;
  }

  private isInheritedTurn(sessionId: string, index: number): boolean {
    const inherited = this.inheritedIndex(sessionId);
    return inherited !== undefined && index <= inherited;
  }

  /** Draw the branch's one solid line, once the child has a bound own turn.
   *  A pending node is not a turn yet, and a continuation never targets one;
   *  the line appears with the first turn the host names. */
  private ensureBranchEdge(sessionId: string): void {
    const branch = this.doc.frames.find((frame) => frame.sessionId === sessionId)?.branchSource;
    if (!branch) return;
    const own = this.doc.turns
      .filter((ref) => ref.sessionId === sessionId && !this.isInheritedTurn(sessionId, ref.index))
      .sort((left, right) => left.index - right.index)[0];
    if (!own) return;
    const source = this.resolveEndpoint(branch.turnNodeId);
    const target = this.resolveEndpoint(own.nodeId);
    if (source?.kind !== 'session-turn' || source.pending) return;
    if (target?.kind !== 'session-turn' || target.pending) return;
    if (this.doc.edges.some((edge) => (
      edge.kind === 'continuation' && edge.source === branch.turnNodeId && edge.target === own.nodeId
    ))) {
      return;
    }
    this.connectNodes(branch.turnNodeId, own.nodeId, { stroke: 'solid' });
  }

  // ---- redo (#37) ---------------------------------------------------------

  /** Why this turn cannot be redone, or `undefined` when it can. The host
   *  repeats the preflight; this is the cheap gate that keeps a doomed request
   *  (and an action the person cannot complete) off the wire. */
  redoDisabledReason(frame: FrameProjection, turn: TurnProjection): RedoDisabledReason | undefined {
    if (!this.provider
      || typeof this.provider.previewRedo !== 'function'
      || typeof this.provider.redo !== 'function') {
      return 'unsupported';
    }
    return this.fileActionDisabledReason(frame, turn);
  }

  /** Why a completed turn's files cannot be restored in place (#38), or
   *  `undefined` when they can. This shares the redo gate's ownership and
   *  checkpoint rules; it does not require the fork half of the recipe. */
  restoreDisabledReason(
    frame: FrameProjection,
    turn: TurnProjection,
  ): RestoreDisabledReason | undefined {
    if (!this.provider
      || typeof this.provider.previewRewind !== 'function'
      || typeof this.provider.applyRewind !== 'function') {
      return 'unsupported';
    }
    return this.fileActionDisabledReason(frame, turn);
  }

  /** The gate both file-mutating actions share. */
  private fileActionDisabledReason(
    frame: FrameProjection,
    turn: TurnProjection,
  ): RedoDisabledReason | undefined {
    if (!this.writable) return 'read-only';
    if (!this.isHome(frame)) return frame.homeCanvasId === null ? 'no-home' : 'read-only-link';
    if (LIFECYCLE_STATUS.has(frame.status)) return 'lifecycle';
    // The source moved past the import baseline: every write would act on a
    // session the source no longer matches (#42).
    if (frame.divergence) return 'divergence';
    if (frame.lease !== 'owned') return 'lease-conflict';
    if (frame.capabilities.rewindFiles !== true) return 'unsupported';
    if (turn.status !== 'completed') return 'not-completed';
    // A running turn has no settled boundary. A pending turn is canvas
    // optimism and does not block redo (ADR 0004); a send that is already
    // under way does, because the host is about to name a turn.
    if (this.sending.has(frame.sessionId)
      || frame.turns.some((candidate) => candidate.status === 'running')) {
      return 'turn-in-progress';
    }
    // Both anchors are required. A missing anchor disables the action; it never
    // degrades into a file-less branch (ADR 0004).
    if (!turn.anchor || typeof turn.anchor.rewind !== 'string' || turn.anchor.rewind === '') {
      return 'missing-anchor';
    }
    if (turn.anchor.checkpointOwner === 'inherited') return 'inherited-no-checkpoint';
    if (turn.anchor.checkpointOwner !== 'child-native') return 'missing-checkpoint';
    return undefined;
  }

  /** The redo dry-run: the affected files, the writer fact and the token the
   *  dialog confirms. The host still owns the second dry-run. */
  async previewRedo(sessionId: string, turnId: string): Promise<RedoPreview> {
    const provider = this.provider;
    const frame = this.projection.frame(sessionId);
    const turn = frame?.turns.find((candidate) => candidate.turnId === turnId);
    if (!provider || !frame || !turn) {
      throw new SessionError('not-found', `no such turn: ${sessionId}/${turnId}`, { sessionId, turnId });
    }
    const reason = this.redoDisabledReason(frame, turn);
    if (reason) throw this.redoGateError(reason, sessionId, turnId);
    return provider.previewRedo(sessionId, turnId);
  }

  /** Run the host's redo recipe (fork or empty child + source rewind). On
   *  success the child frame appears and its composer opens a draft prefilled
   *  with the original question and the original turn's frozen sources
   *  re-derived onto the child (#37). A partial result still keeps the child;
   *  the dialog owns the retry/keep gate. */
  async redo(
    sessionId: string,
    turnId: string,
    options: {
      token: string;
      acknowledgeWriter?: boolean;
      retryRewind?: boolean;
      position?: CanvasPosition;
    },
  ): Promise<RedoResult> {
    const provider = this.provider;
    const frame = this.projection.frame(sessionId);
    const turn = frame?.turns.find((candidate) => candidate.turnId === turnId);
    if (!provider || !frame || !turn) {
      throw new SessionError('not-found', `no such turn: ${sessionId}/${turnId}`, { sessionId, turnId });
    }
    const reason = this.redoDisabledReason(frame, turn);
    if (reason) throw this.redoGateError(reason, sessionId, turnId);

    const result = await provider.redo(sessionId, {
      turnId,
      token: options.token,
      ...(options.acknowledgeWriter === true ? { acknowledgeWriter: true } : {}),
      ...(options.retryRewind === true ? { retryRewind: true } : {}),
      canvasId: this.canvasId,
    });

    const childId = result.childSessionId;
    if (!this.doc.frames.some((candidate) => candidate.sessionId === childId)) {
      const sourceNodeId = this.turnNodeIdOf(sessionId, turnId);
      // The solid line starts at turn N−1 (the retained prefix). When N−1 is
      // not drawn — turn 1, or an inherited prefix — there is no node to hang
      // a line from; naming the source frame keeps `ensureBranchEdge` from
      // drawing a continuation that would claim the dropped turn as context.
      const cutNodeId = this.redoCutNodeId(sessionId, turn);
      const branchSource: CanvasBranchSource = {
        sessionId,
        turnId,
        turnNodeId: cutNodeId ?? frameNodeId(sessionId),
        kind: 'redo',
      };
      this.doc = addFrame(this.doc, {
        frameId: frameNodeId(childId),
        sessionId: childId,
        position: options.position ?? this.branchPlacement(cutNodeId ?? sourceNodeId),
        branchSource,
        inheritedThroughIndex: result.cutIndex,
      });
      this.saveSoon();
      this.notify();
    }

    await Promise.all([this.refresh(childId), this.refresh(sessionId)]);
    // A partial result leaves the child without a draft on purpose: the gate
    // must be resolved first. `keepRedoFiles` seeds it when the person keeps
    // the current files; a completed retry seeds it here.
    if (result.status === 'complete') await this.seedRedoDraft(childId, sessionId, turnId, turn);
    return result;
  }

  /** Continue a partial redo's child. The host skips the fork and runs only the
   *  rewind; the token is the one from the dialog's latest preview. */
  retryRedo(
    sessionId: string,
    turnId: string,
    token: string,
    options: { acknowledgeWriter?: boolean; position?: CanvasPosition } = {},
  ): Promise<RedoResult> {
    return this.redo(sessionId, turnId, { ...options, token, retryRewind: true });
  }

  // ---- standalone file restore (#38) --------------------------------------

  /** The restore dry-run: which files this turn's user message touched, the
   *  writer fact and the token the dialog confirms. The host repeats every
   *  check; this keeps a request the person cannot complete off the wire. */
  async previewRestore(sessionId: string, turnId: string): Promise<RewindPreview> {
    const provider = this.provider;
    const frame = this.projection.frame(sessionId);
    const turn = frame?.turns.find((candidate) => candidate.turnId === turnId);
    if (!provider || !frame || !turn) {
      throw new SessionError('not-found', `no such turn: ${sessionId}/${turnId}`, { sessionId, turnId });
    }
    const reason = this.restoreDisabledReason(frame, turn);
    if (reason) throw this.restoreGateError(reason, sessionId, turnId);
    return provider.previewRewind(sessionId, turnId);
  }

  /** Restore the files a completed turn wrote to their state before its user
   *  message (#38). This is the advanced repair action: it never forks, never
   *  creates a session and never rewrites the conversation. Only the working
   *  tree moves; the host marks the frame stale so the mismatch is visible. */
  async restoreFiles(
    sessionId: string,
    turnId: string,
    options: { token: string; acknowledgeWriter?: boolean },
  ): Promise<RewindResult> {
    const provider = this.provider;
    const frame = this.projection.frame(sessionId);
    const turn = frame?.turns.find((candidate) => candidate.turnId === turnId);
    if (!provider || !frame || !turn) {
      throw new SessionError('not-found', `no such turn: ${sessionId}/${turnId}`, { sessionId, turnId });
    }
    const reason = this.restoreDisabledReason(frame, turn);
    if (reason) throw this.restoreGateError(reason, sessionId, turnId);
    let result: RewindResult;
    try {
      result = await provider.applyRewind(sessionId, turnId, {
        token: options.token,
        ...(options.acknowledgeWriter === true ? { acknowledgeWriter: true } : {}),
      });
    } catch (failure) {
      // A failed apply may still have written some files and marked the frame
      // stale; re-read before surfacing the diagnosable error.
      await this.refresh(sessionId).catch(() => {});
      throw failure;
    }
    // The log did not move, but the stale marker and the turn's file facts did.
    await this.refresh(sessionId);
    return result;
  }

  /** Keep the current files after a partial redo: open the kept child's draft
   *  from the original turn without restoring anything further. The host
   *  record stays partial — the files really were only partly rewound. */
  async keepRedoFiles(sessionId: string, turnId: string): Promise<void> {
    const frame = this.projection.frame(sessionId);
    const turn = frame?.turns.find((candidate) => candidate.turnId === turnId);
    const partial = frame ? partialRedoFor(frame, turnId) : undefined;
    if (!turn || !partial?.childSessionId) return;
    await this.refresh(partial.childSessionId);
    await this.seedRedoDraft(partial.childSessionId, sessionId, turnId, turn);
  }

  /** A kept redo child whose source turn's rewind is still partial cannot take
   *  a turn until the person chooses: its working tree does not match the
   *  prefix it inherited. A seeded draft (the keep action) or any own turn
   *  ends the gate. */
  private redoGateOf(frame: FrameProjection): FrameRedoGate | undefined {
    const ref = this.doc.frames.find((candidate) => candidate.sessionId === frame.sessionId);
    const branch = ref?.branchSource;
    if (!branch || branch.kind !== 'redo') return undefined;
    if (this.ownTurnsOf(frame).length > 0) return undefined;
    const source = this.projection.frame(branch.sessionId);
    if (!source) return undefined;
    const partial = partialRedoFor(source, branch.turnId);
    if (!partial) return undefined;
    return {
      sourceSessionId: branch.sessionId,
      sourceTurnId: branch.turnId,
      affectedFiles: partial.affectedFiles,
      skippedLinks: partial.skippedLinks,
    };
  }

  /** A disabled redo as the contract's error vocabulary expresses it. The UI
   *  gate reasons are local; the wire codes stay closed. */
  private redoGateError(
    reason: RedoDisabledReason,
    sessionId: string,
    turnId: string,
  ): SessionError {
    const detail = { sessionId, turnId };
    switch (reason) {
      case 'unsupported':
        return new SessionError('unsupported', 'this provider cannot redo', detail);
      case 'read-only':
        return new SessionError('invalid-state', 'the canvas is read-only', {
          ...detail,
          reason: 'unregistered',
        });
      case 'lease-conflict':
        return new SessionError('lease-conflict', `session ${sessionId} is not owned`, detail);
      case 'divergence':
        return new SessionError(
          'divergence',
          `session ${sessionId} moved past its import baseline`,
          detail,
        );
      case 'turn-in-progress':
        return new SessionError('turn-in-progress', 'a turn is already in flight', detail);
      case 'inherited-no-checkpoint':
        return new SessionError(
          'inherited-no-checkpoint',
          `turn ${turnId} inherits its file checkpoint from an earlier session`,
          detail,
        );
      case 'missing-anchor':
      case 'missing-checkpoint':
        return new SessionError(
          'invalid-state',
          `redo is unavailable for ${sessionId}/${turnId}: ${reason}`,
          { ...detail, reason },
        );
      case 'lifecycle':
      case 'not-completed':
      default:
        return new SessionError(
          'invalid-state',
          `redo is unavailable for ${sessionId}/${turnId}: ${reason}`,
          detail,
        );
    }
  }

  /** A disabled restore in the contract's error vocabulary (#38). It maps to
   *  the reason codes the host's standalone preflight uses, so the dialog can
   *  localize the same way. */
  private restoreGateError(
    reason: RestoreDisabledReason,
    sessionId: string,
    turnId: string,
  ): SessionError {
    const detail = { sessionId, turnId };
    switch (reason) {
      case 'unsupported':
        return new SessionError('unsupported', 'this provider cannot restore files', detail);
      case 'read-only':
        // A read-only tab or link is not an unregistered corpus; do not
        // borrow the redo switch's reason code here (#38).
        return new SessionError('invalid-state', 'the canvas is read-only', detail);
      case 'lease-conflict':
        return new SessionError('lease-conflict', `session ${sessionId} is not owned`, detail);
      case 'divergence':
        return new SessionError(
          'divergence',
          `session ${sessionId} moved past its import baseline`,
          detail,
        );
      case 'turn-in-progress':
        return new SessionError('turn-in-progress', 'a turn is already in flight', detail);
      case 'inherited-no-checkpoint':
        return new SessionError(
          'inherited-no-checkpoint',
          `turn ${turnId} inherits its file checkpoint from an earlier session`,
          detail,
        );
      case 'lifecycle':
        return new SessionError(
          'invalid-state',
          `file restore is unavailable for ${sessionId}/${turnId}: the session is no longer live`,
          { ...detail, reason: 'not-live' },
        );
      case 'missing-anchor':
      case 'missing-checkpoint':
      case 'not-completed':
        return new SessionError(
          'invalid-state',
          `file restore is unavailable for ${sessionId}/${turnId}: ${reason}`,
          { ...detail, reason },
        );
      default:
        return new SessionError(
          'invalid-state',
          `file restore is unavailable for ${sessionId}/${turnId}: ${reason}`,
          detail,
        );
    }
  }

  private turnNodeIdOf(sessionId: string, turnId: string): string {
    return this.doc.turns.find(
      (ref) => ref.sessionId === sessionId && ref.turnId === turnId,
    )?.nodeId ?? `session-turn:${sessionId}:${turnId}`;
  }

  /** The retained prefix's last turn node: turn N−1. Absent for turn 1. */
  private redoCutNodeId(sessionId: string, turn: TurnProjection): string | undefined {
    return this.doc.turns.find(
      (ref) => ref.sessionId === sessionId && ref.index === turn.index - 1,
    )?.nodeId;
  }

  /** Open the child's composer with the original question and a re-derived
   *  staged set. The frozen refs name the original sources; the compiler reads
   *  each one again, so an invalid item is dropped with a reason instead of
   *  re-sending stale content. Nothing is sent: the person edits and sends. */
  private async seedRedoDraft(
    childId: string,
    sourceSessionId: string,
    sourceTurnId: string,
    turn: TurnProjection,
  ): Promise<void> {
    const frame = this.projection.frame(childId);
    const frameRef = this.doc.frames.find((candidate) => candidate.sessionId === childId);
    if (!frame || !frameRef) return;
    const existing = this.draftOf(childId);
    if (existing) return;

    const pendingTurnId = `${PENDING_TURN_PREFIX}${uniqueId()}`;
    const nodeId = `session-turn:${childId}:${pendingTurnId}`;
    const index = this.nextTurnIndex(childId);
    const question = turn.question ?? '';
    this.doc = upsertPendingTurnRef(this.doc, {
      nodeId,
      frameId: frameRef.frameId,
      sessionId: childId,
      turnId: pendingTurnId,
      index,
      question,
    });
    this.projection.addPendingTurn(childId, { turnId: pendingTurnId, index, question });

    const sourceNodeId = this.turnNodeIdOf(sourceSessionId, sourceTurnId);
    const staged: CanvasStagedSourceRef[] = frozenSourcesOf(this.doc, sourceNodeId)
      .map((ref) => this.redoStagedRef(ref, childId, nodeId, turn.index));
    if (staged.length > 0) {
      this.doc = replaceStagedSources(this.doc, nodeId, staged);
    }
    this.saveSoon();
    this.notify();
  }

  /** A frozen ref re-pointed at the child's draft. `fromTurnIndex` is display
   *  provenance only; the payload is re-compiled from the source it names. */
  private redoStagedRef(
    ref: CanvasFrozenSourceRef,
    childId: string,
    nodeId: string,
    fromTurnIndex: number,
  ): CanvasStagedSourceRef {
    const staged: CanvasStagedSourceRef = {
      turnNodeId: nodeId,
      sessionId: childId,
      kind: ref.sourceKind,
      sourceId: ref.sourceId,
      order: ref.order,
      fromTurnIndex,
    };
    if (ref.sourceNodeId) staged.sourceNodeId = ref.sourceNodeId;
    if (ref.sourceSessionId) staged.sourceSessionId = ref.sourceSessionId;
    if (ref.sourceTurnId) staged.sourceTurnId = ref.sourceTurnId;
    if (ref.sourceKind === 'file') {
      const path = ref.sourceId.startsWith('file:') ? ref.sourceId.slice('file:'.length) : undefined;
      if (path) {
        staged.path = path;
        staged.name = basename(path);
      }
    }
    return staged;
  }

  setCollapsed(sessionId: string, collapsed: boolean): void {
    this.projection.setCollapsed(sessionId, collapsed);
    this.doc = setFrameCollapsed(this.doc, sessionId, collapsed);
    this.saveSoon();
    this.notify();
  }

  /** Where this session is homed relative to the canvas looking at it (#39).
   *  `undefined` is a provider that did not report the fact; the canvas treats
   *  that as its own so older hosts stay writable. */
  homeStateOf(frame: FrameProjection): FrameHomeState {
    if (frame.homeCanvasId === undefined || frame.homeCanvasId === this.canvasId) return 'home';
    return frame.homeCanvasId === null ? 'none' : 'link';
  }

  /** The home canvas exclusively owns stage/inject/send/fork/config (#39). */
  private isHome(frame: FrameProjection): boolean {
    return this.homeStateOf(frame) === 'home';
  }

  /** Why the native DSH session view cannot be reached (#46). A read-only
   *  link still names a live session, so only lifecycle ends block the jump. */
  openSessionDisabledReasonOf(frame: FrameProjection): OpenSessionDisabledReason | undefined {
    if (!this.onOpenSession) return undefined;
    switch (frame.status) {
      case 'orphaned': return 'orphaned';
      case 'unregistered': return 'unregistered';
      case 'tombstone': return 'tombstone';
      case 'unavailable': return 'unavailable';
      default: return undefined;
    }
  }

  canOpenSession(frame: FrameProjection): boolean {
    return this.onOpenSession !== undefined && this.openSessionDisabledReasonOf(frame) === undefined;
  }

  /** Pending approvals the host currently observes, pending only: a resolved
   *  record stays on its turn as audit, not as a frame reminder (#46). */
  pendingApprovalsOf(frame: FrameProjection): ApprovalRequest[] {
    const merged = new Map<string, ApprovalRequest>();
    for (const request of frame.approvals ?? []) merged.set(request.id, request);
    for (const turn of frame.turns) {
      if (turn.approval) merged.set(turn.approval.id, turn.approval);
    }
    return [...merged.values()].filter((request) => request.decision === undefined);
  }

  /** The pending nodes this canvas holds for a frame, each with the concrete
   *  reason it cannot be sent and its local removal action (#46). */
  pendingTurnViews(frame: FrameProjection): SessionPendingTurnView[] {
    const reason = this.sendDisabledReason(frame);
    return this.doc.pendingTurns
      .filter((ref) => ref.sessionId === frame.sessionId)
      .sort((left, right) => left.index - right.index)
      .map((ref) => ({
        nodeId: ref.nodeId,
        index: ref.index,
        question: ref.question,
        canRemove: this.writable,
        ...(reason ? { readOnlyReason: reason } : {}),
      }));
  }

  /** An orphaned record keeps enough registry facts to re-import generation
   *  + 1. Unregistered may not; the action is hidden when the source is
   *  unknown (#46). */
  canReimport(frame: FrameProjection): boolean {
    if (!this.provider || typeof this.provider.importGeneration !== 'function') return false;
    if (!this.writable || !this.isHome(frame)) return false;
    if (frame.status !== 'orphaned' && frame.status !== 'unregistered') return false;
    return typeof frame.providerSessionId === 'string' && frame.providerSessionId !== '';
  }

  /** The only metadata deletion; an explicit user action on an orphaned
   *  record. The DSH log is never touched (#46). */
  canForget(frame: FrameProjection): boolean {
    return Boolean(this.provider && typeof this.provider.forgetSession === 'function')
      && this.writable
      && this.isHome(frame)
      && frame.status === 'orphaned';
  }

  /** Follow the frame to the native DSH session view. The canvas state is
   *  untouched and no browser tab title changes: the app owns navigation. */
  openSessionInSession(sessionId: string): void {
    const frame = this.projection.frame(sessionId);
    if (!frame || !this.canOpenSession(frame)) return;
    this.onOpenSession?.(sessionId);
  }

  private readonly handleOpenSession = (sessionId: string): void => {
    this.openSessionInSession(sessionId);
  };

  private readonly handleReimport = (sessionId: string): void => {
    void this.reimportSession(sessionId).catch(() => {});
  };

  private readonly handleForget = (sessionId: string): void => {
    void this.forgetSession(sessionId).catch(() => {});
  };

  private readonly handleRemovePendingTurn = (sessionId: string, nodeId: string): void => {
    void this.removePendingTurn(sessionId, nodeId).catch(() => {});
  };

  /** Every write action needs both the tab lock and the session's home. */
  private canWriteFrame(frame: FrameProjection): boolean {
    return this.writable && this.isHome(frame);
  }

  /** Why "make home" is unavailable, or `undefined` when it is legal. The
   *  host repeats the lease/lock/running checks; the pending turn is canvas
   *  optimism the host cannot see (#39). */
  makeHomeDisabledReason(frame: FrameProjection): MakeHomeDisabledReason | undefined {
    if (!this.provider || typeof this.provider.migrateHome !== 'function') return 'unsupported';
    if (!this.writable) return 'read-only';
    if (LIFECYCLE_STATUS.has(frame.status)) return 'lifecycle';
    if (frame.lease !== 'owned') return 'lease-conflict';
    if (this.sending.has(frame.sessionId)
      || frame.turns.some((turn) => turn.status === 'running')) {
      return 'running';
    }
    if (this.doc.pendingTurns.some((turn) => turn.sessionId === frame.sessionId)
      || frame.turns.some((turn) => turn.status === 'pending')) {
      return 'pending';
    }
    return undefined;
  }

  /** A link (or a session with no home) may ask to become the home. */
  canMakeHome(frame: FrameProjection): boolean {
    return frame.homeCanvasId !== undefined
      && frame.homeCanvasId !== this.canvasId
      && this.makeHomeDisabledReason(frame) === undefined;
  }

  /** Explicit "make home": the old home becomes a read-only link. */
  async makeHome(sessionId: string): Promise<void> {
    const frame = this.projection.frame(sessionId);
    if (!frame || !this.provider || typeof this.provider.migrateHome !== 'function') return;
    const reason = this.makeHomeDisabledReason(frame);
    if (reason) {
      this.makeHomeErrors.set(sessionId, reason);
      this.notify();
      return;
    }
    try {
      this.makeHomeErrors.delete(sessionId);
      await this.provider.migrateHome(sessionId, this.canvasId);
      await this.refresh(sessionId);
    } catch (error) {
      this.makeHomeErrors.set(sessionId, asSessionError(error).message);
      this.notify();
    }
  }

  // ---- import lock and divergence (#42) -----------------------------------

  /** The recovery actions are writes owned by the session's home canvas. */
  private canManageImport(frame: FrameProjection): boolean {
    return Boolean(this.provider && this.canWriteFrame(frame) && !LIFECYCLE_STATUS.has(frame.status));
  }

  /** Resolve a frame and its provider for one recovery action. Recovery is a
   *  write owned by the session's home canvas; an absent method hides the
   *  action rather than pretending it exists. */
  private requireImportAction(
    sessionId: string,
    method: 'recheckAndTakeOver' | 'ignoreExternalTurns' | 'importGeneration',
    unsupportedMessage: string,
  ): { provider: SessionProvider; frame: FrameProjection } {
    const provider = this.provider;
    if (!provider || typeof provider[method] !== 'function') {
      throw new SessionError('unsupported', unsupportedMessage);
    }
    const frame = this.projection.frame(sessionId);
    if (!frame) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId });
    if (!this.canWriteFrame(frame)) {
      throw new SessionError('invalid-state', 'this canvas cannot write this session', {
        sessionId,
        reason: this.isHome(frame) ? 'unregistered' : 'read-only-link',
      });
    }
    return { provider, frame };
  }

  /** Run one recovery action and surface its failure on the frame. */
  private async runImportAction(sessionId: string, action: () => Promise<void>): Promise<void> {
    try {
      this.sendErrors.delete(sessionId);
      await action();
    } catch (error) {
      this.sendErrors.set(sessionId, asSessionError(error).message);
      this.notify();
      throw error;
    }
  }

  /** A locked (observed) import offers an explicit recheck. A divergent one
   *  must first choose one of its two exits; recheck refuses it. */
  canRecheck(frame: FrameProjection): boolean {
    return this.canManageImport(frame)
      && typeof this.provider?.recheckAndTakeOver === 'function'
      && !frame.divergence
      && frame.lease !== 'owned';
  }

  /** Force is offered only for an `unverified` lock; `source-busy` has no
   *  force path, and the host refuses one anyway. */
  canForceUnlock(frame: FrameProjection): boolean {
    return this.canRecheck(frame) && frame.lockReason === 'unverified';
  }

  canIgnoreExternalTurns(frame: FrameProjection): boolean {
    return this.canManageImport(frame)
      && typeof this.provider?.ignoreExternalTurns === 'function'
      && Boolean(frame.divergence);
  }

  canImportGeneration(frame: FrameProjection): boolean {
    return this.canManageImport(frame)
      && typeof this.provider?.importGeneration === 'function'
      && Boolean(frame.divergence)
      && typeof frame.providerSessionId === 'string'
      && frame.providerSessionId !== '';
  }

  async recheckAndTakeOver(sessionId: string, force = false): Promise<void> {
    const { provider } = this.requireImportAction(
      sessionId,
      'recheckAndTakeOver',
      'this provider cannot recheck an import',
    );
    await this.runImportAction(sessionId, async () => {
      await provider.recheckAndTakeOver!(sessionId, { force });
      await this.refresh(sessionId);
    });
  }

  /** The divergence exit that keeps this DSH session: the baseline advances
   *  to the source's current leaf and the external turns are ignored. */
  async ignoreExternalTurns(sessionId: string): Promise<void> {
    const { provider } = this.requireImportAction(
      sessionId,
      'ignoreExternalTurns',
      'this provider cannot ignore external turns',
    );
    await this.runImportAction(sessionId, async () => {
      await provider.ignoreExternalTurns!(sessionId);
      await this.refresh(sessionId);
    });
  }

  /** The other divergence exit: open generation + 1 beside the old frame.
   *  The old session is retained untouched (its own divergence stays). */
  async importGeneration(sessionId: string): Promise<void> {
    const { provider, frame } = this.requireImportAction(
      sessionId,
      'importGeneration',
      'this provider cannot import a generation',
    );
    if (!frame.providerSessionId) {
      throw new SessionError('invalid-state', `session ${sessionId} is not an import`, {
        sessionId,
        reason: 'not-imported',
      });
    }
    const frameRef = this.doc.frames.find((candidate) => candidate.sessionId === sessionId);
    await this.runImportAction(sessionId, async () => {
      const result = await provider.importGeneration!({
        provider: frame.provider,
        providerSessionId: frame.providerSessionId!,
        ...(typeof frame.generation === 'number' ? { generation: frame.generation + 1 } : {}),
        ...(frame.cwd ? { cwd: frame.cwd } : {}),
        ...(frame.title ? { title: frame.title } : {}),
        canvasId: this.canvasId,
      });
      const exists = this.doc.frames.some((candidate) => candidate.sessionId === result.sessionId);
      if (!exists) {
        this.doc = addFrame(this.doc, {
          frameId: frameNodeId(result.sessionId),
          sessionId: result.sessionId,
          position: frameRef
            ? { x: frameRef.position.x + FRAME_MIN_WIDTH + 48, y: frameRef.position.y }
            : this.placement(),
        });
        this.saveSoon();
        this.notify();
      }
      await this.refresh(result.sessionId);
    });
  }

  /** Re-import an orphaned (or repaired unregistered) record from the source
   *  its registry facts still name. The new generation sits beside the old
   *  frame; the old projection is retained (#46). */
  async reimportSession(sessionId: string): Promise<void> {
    const provider = this.provider;
    const frame = this.projection.frame(sessionId);
    if (!provider || typeof provider.importGeneration !== 'function') {
      throw new SessionError('unsupported', 'this provider cannot import a generation');
    }
    if (!frame) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId });
    if (!this.canReimport(frame)) {
      throw new SessionError('invalid-state', 'this canvas cannot re-import this session', {
        sessionId,
        reason: this.isHome(frame) ? 'read-only' : 'read-only-link',
      });
    }
    const frameRef = this.doc.frames.find((candidate) => candidate.sessionId === sessionId);
    await this.runImportAction(sessionId, async () => {
      const result = await provider.importGeneration!({
        provider: frame.provider,
        providerSessionId: frame.providerSessionId!,
        ...(typeof frame.generation === 'number' ? { generation: frame.generation + 1 } : {}),
        ...(frame.cwd ? { cwd: frame.cwd } : {}),
        ...(frame.title ? { title: frame.title } : {}),
        canvasId: this.canvasId,
      });
      const exists = this.doc.frames.some((candidate) => candidate.sessionId === result.sessionId);
      if (!exists) {
        this.doc = addFrame(this.doc, {
          frameId: frameNodeId(result.sessionId),
          sessionId: result.sessionId,
          position: frameRef
            ? { x: frameRef.position.x + FRAME_MIN_WIDTH + 48, y: frameRef.position.y }
            : this.placement(),
        });
        this.saveSoon();
        this.notify();
      }
      await this.refresh(result.sessionId);
    });
  }

  /** Forget an orphaned record: the explicit metadata deletion, then the frame
   *  and its nodes leave this canvas. The DSH log (already gone) is never
   *  touched (#46). */
  async forgetSession(sessionId: string): Promise<void> {
    const provider = this.provider;
    const frame = this.projection.frame(sessionId);
    if (!provider || typeof provider.forgetSession !== 'function') {
      throw new SessionError('unsupported', 'this provider cannot forget a session');
    }
    if (!frame) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId });
    if (!this.canForget(frame)) {
      throw new SessionError('invalid-state', 'this canvas cannot forget this session', {
        sessionId,
        reason: this.isHome(frame) ? 'read-only' : 'read-only-link',
      });
    }
    await this.runImportAction(sessionId, async () => {
      await provider.forgetSession!(sessionId);
    });
    await this.unbind(sessionId);
  }

  /** Remove one pending turn from this canvas. The node was never a host
   *  fact, so removal is a local document edit: a read-only link may do it,
   *  and the canvas never re-drives the turn afterwards (#46). */
  async removePendingTurn(sessionId: string, nodeId: string): Promise<void> {
    const ref = this.doc.pendingTurns.find(
      (candidate) => candidate.nodeId === nodeId && candidate.sessionId === sessionId,
    );
    if (!ref) return;
    this.projection.removePendingTurn(sessionId, ref.turnId);
    this.doc = removePendingTurnRef(this.doc, nodeId);
    this.doc = removeFrozenSources(this.doc, nodeId);
    // The node is gone; its edges must go with it.
    this.doc = removeCanvasEdgesTouching(this.doc, (candidate) => candidate === nodeId);
    this.sendErrors.delete(sessionId);
    await this.flush();
    this.notify();
  }

  canConfigure(sessionId: string): boolean {
    const frame = this.projection.frame(sessionId);
    return Boolean(
      frame
      && frame.status === 'blank'
      && frame.turns.length === 0
      && frame.capabilities.blankReconfigure === true
      && this.canWriteFrame(frame),
    );
  }

  /** Model and permission stay switchable after the first turn (ADR 0010).
   *  Both are optional provider surfaces: an absent method or capability hides
   *  the entry instead of pretending the switch exists (#31). */
  canSwitchModel(frame: FrameProjection): boolean {
    return Boolean(
      this.provider
      && this.canWriteFrame(frame)
      && frame.lease === 'owned'
      && typeof this.provider.setModel === 'function'
      && frame.capabilities.modelSwitch === true
      && !LIFECYCLE_STATUS.has(frame.status),
    );
  }

  canSwitchPermission(frame: FrameProjection): boolean {
    return Boolean(
      this.provider
      && this.canWriteFrame(frame)
      && frame.lease === 'owned'
      && typeof this.provider.setPermissionMode === 'function'
      && frame.capabilities.permissionSwitch === true
      && !LIFECYCLE_STATUS.has(frame.status),
    );
  }

  /** Load the current provider's model group. Snapshots are the refresh
   *  signal, so a live runtime's newer catalog reaches a mounted canvas; only
   *  an in-flight fetch is deduped. The canvas lists only this group; DSH's
   *  native view keeps the global picker. */
  private ensureModels(provider: string): void {
    if (!this.provider || typeof this.provider.listModels !== 'function') return;
    if (this.modelsLoading.has(provider)) return;
    this.modelsLoading.add(provider);
    void this.provider.listModels(provider)
      .then((models) => {
        this.modelsByProvider.set(provider, models);
        this.modelsLoading.delete(provider);
        this.notify();
      })
      .catch((error) => {
        // An empty group leaves the switch usable: the person can still type
        // nothing, but the host's current model stays visible.
        console.warn('[session-canvas] model catalog failed', provider, error);
        this.modelsByProvider.set(provider, []);
        this.modelsLoading.delete(provider);
        this.notify();
      });
  }

  /** Switch the session's model. The host owns validation; the canvas only
   *  gates on the declared capability and reports the failure inline. */
  async setModel(sessionId: string, model: string): Promise<void> {
    const frame = this.projection.frame(sessionId);
    if (!this.provider || !frame || !model) return;
    if (!this.canSwitchModel(frame) || typeof this.provider.setModel !== 'function') {
      this.configErrors.set(sessionId, 'unsupported');
      this.notify();
      return;
    }
    try {
      this.configErrors.delete(sessionId);
      await this.provider.setModel(sessionId, modelRoute(frame.provider, model));
      await this.refresh(sessionId);
    } catch (error) {
      this.configErrors.set(sessionId, asSessionError(error).message);
      this.notify();
    }
  }

  async setPermissionMode(sessionId: string, mode: string): Promise<void> {
    const frame = this.projection.frame(sessionId);
    if (!this.provider || !frame || !mode) return;
    if (!this.canSwitchPermission(frame) || typeof this.provider.setPermissionMode !== 'function') {
      this.configErrors.set(sessionId, 'unsupported');
      this.notify();
      return;
    }
    try {
      this.configErrors.delete(sessionId);
      await this.provider.setPermissionMode(sessionId, mode);
      await this.refresh(sessionId);
    } catch (error) {
      this.configErrors.set(sessionId, asSessionError(error).message);
      this.notify();
    }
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
    return this.sendable(frame)
      && this.canWriteFrame(frame)
      && frame.lease === 'owned'
      // A moved source blocks writes until the person chooses an exit (#42).
      && !frame.divergence
      // A kept child of a partial redo has a working tree that does not match
      // its inherited prefix. It cannot take a turn until the gate is resolved.
      && this.redoGateOf(frame) === undefined;
  }

  /** `canSend` as a reason the composer can state. Checked in the order the
   *  blocker is most useful: the tab, the frame's home, the session's
   *  lifecycle, then its lease. */
  sendDisabledReason(frame: FrameProjection): SendDisabledReason | undefined {
    if (!this.provider || typeof this.provider.send !== 'function') return 'unsupported';
    if (!this.writable) return 'read-only';
    // Conversion clears the home, so the converted fact must be named before
    // the placement check; otherwise the composer would say "no home".
    if (frame.status === 'converted') return 'converted';
    if (!this.isHome(frame)) return frame.homeCanvasId === null ? 'no-home' : 'read-only-link';
    if (!this.sendable(frame)) return 'lifecycle';
    if (frame.divergence) return 'divergence';
    if (frame.lease !== 'owned') return 'lease-conflict';
    if (this.redoGateOf(frame)) return 'redo-pending';
    return undefined;
  }

  /** Whether this frame may be converted in place (#44). */
  canConvert(frame: FrameProjection): boolean {
    return this.convertDisabledReason(frame) === undefined;
  }

  /** `canConvert` as a reason the frame can state. A locked source is legal:
   *  conversion is a canvas operation and writes nothing to the provider. */
  convertDisabledReason(frame: FrameProjection): ConvertDisabledReason | undefined {
    if (!this.provider || typeof this.provider.convertSession !== 'function') return 'unsupported';
    if (!this.writable) return 'read-only';
    if (frame.status === 'converted') return 'converted';
    if (LIFECYCLE_STATUS.has(frame.status)) return 'lifecycle';
    if (!this.isHome(frame)) return frame.homeCanvasId === null ? 'no-home' : 'read-only-link';
    // A running turn (or a send about to name one) is the one live blocker:
    // the host refuses to pull a runtime out from under a write.
    if (this.converting.has(frame.sessionId)
      || this.sending.has(frame.sessionId)
      || frame.turns.some((turn) => turn.status === 'running')) {
      return 'running';
    }
    return undefined;
  }

  private hasComposer(frame: FrameProjection): boolean {
    return this.sendable(frame) && this.isHome(frame);
  }

  private readonly handleCompose = (sessionId: string): void => {
    this.composeTurn(sessionId);
  };

  private readonly handleDiscardDraft = (sessionId: string): void => {
    this.discardDraft(sessionId);
  };

  private readonly handleSend = (sessionId: string, question: string): void => {
    void this.sendTurn(sessionId, question);
  };

  private readonly handleCancel = (sessionId: string, turnId: string): void => {
    void this.cancelTurn(sessionId, turnId);
  };

  private readonly handleCancelSubagent = (sessionId: string, runId: string): void => {
    void this.cancelSubagent(sessionId, runId);
  };

  private readonly handleRetrySubagent = (sessionId: string, runId: string): void => {
    this.retrySubagent(sessionId, runId);
  };

  private readonly handleUnbind = (sessionId: string): void => {
    void this.unbind(sessionId);
  };

  private readonly handleConvert = (sessionId: string): void => {
    void this.convertSession(sessionId).catch(() => {});
  };

  private readonly handleMakeHome = (sessionId: string): void => {
    void this.makeHome(sessionId);
  };

  private readonly handleRecheck = (sessionId: string, force: boolean): void => {
    void this.recheckAndTakeOver(sessionId, force).catch(() => {});
  };

  private readonly handleIgnoreExternalTurns = (sessionId: string): void => {
    void this.ignoreExternalTurns(sessionId).catch(() => {});
  };

  private readonly handleImportGeneration = (sessionId: string): void => {
    void this.importGeneration(sessionId).catch(() => {});
  };

  private readonly handleOpenHomeCanvas = (canvasId: string): void => {
    this.onOpenHomeCanvas?.(canvasId);
  };

  private readonly handleSetModel = (sessionId: string, model: string): void => {
    void this.setModel(sessionId, model);
  };

  private readonly handleSetPermissionMode = (sessionId: string, mode: string): void => {
    void this.setPermissionMode(sessionId, mode);
  };

  private readonly handleUnstageSource = (sessionId: string, sourceId: string): void => {
    this.unstageSource(sessionId, sourceId);
  };

  private readonly handleMoveStagedSource = (sessionId: string, sourceId: string, delta: -1 | 1): void => {
    this.moveStagedSource(sessionId, sourceId, delta);
  };

  private readonly handleStageFilePath = (sessionId: string, path: string): void => {
    this.stageFilePath(sessionId, path);
  };

  /** Stage a local file by absolute path on the frame's unsent turn. Only the
   *  pointer is kept; the file's content is never read or copied (#34). */
  stageFilePath(sessionId: string, path: string): void {
    const trimmed = path.trim();
    const frame = this.projection.frame(sessionId);
    if (!trimmed || !frame || !this.canWriteFrame(frame)) return;
    const created = this.composeTurn(sessionId);
    if (!created) return;
    const draft = this.draftOf(sessionId);
    if (!draft) return;
    const sourceId = `file:${trimmed}`;
    const staged = stagedSourcesOf(this.doc, draft.nodeId);
    if (staged.some((ref) => ref.sourceId === sourceId)) return;
    const order = this.nextStagedOrder(draft.nodeId, staged);
    this.doc = replaceStagedSources(this.doc, draft.nodeId, [
      ...staged,
      {
        turnNodeId: draft.nodeId,
        sessionId,
        kind: 'file',
        sourceId,
        order,
        path: trimmed,
        name: basename(trimmed),
      },
    ]);
    this.saveSoon();
    this.notify();
  }

  /** Remove a staged item. An edge-sourced item loses the edge; an explicit
   *  file ref is dropped from the pending turn's staged list. */
  unstageSource(sessionId: string, sourceId: string): void {
    const draft = this.draftOf(sessionId);
    const frame = this.projection.frame(sessionId);
    if (!draft || !frame || !this.canWriteFrame(frame)) return;
    const doomed: string[] = [];
    for (const [position, edge] of this.doc.edges.entries()) {
      if (edge.kind !== 'injection' || edge.target !== draft.nodeId) continue;
      const source = this.stagedSourceOfNode(edge.source, edge.contextOrder ?? position);
      if (source?.sourceId === sourceId) doomed.push(edge.edgeId);
    }
    let doc = removeCanvasEdges(this.doc, doomed);
    for (const edgeId of doomed) this.selectedEdges.delete(edgeId);
    const staged = stagedSourcesOf(doc, draft.nodeId);
    const remaining = staged.filter((ref) => ref.sourceId !== sourceId);
    if (remaining.length !== staged.length) {
      doc = replaceStagedSources(doc, draft.nodeId, remaining);
    }
    if (doc === this.doc) return;
    this.doc = doc;
    this.saveSoon();
    this.notify();
  }

  /** Reorder staged items. Only the shared order fields change; edge depth,
   *  kinds and sources stay untouched (#34). */
  moveStagedSource(sessionId: string, sourceId: string, delta: -1 | 1): void {
    const draft = this.draftOf(sessionId);
    const frame = this.projection.frame(sessionId);
    if (!draft || !frame || !this.canWriteFrame(frame)) return;
    const entries: {
      sourceId: string;
      edgeId?: string;
      staged?: CanvasStagedSourceRef;
      order: number;
    }[] = [];
    for (const [position, edge] of this.doc.edges.entries()) {
      if (edge.kind !== 'injection' || edge.target !== draft.nodeId) continue;
      const source = this.stagedSourceOfNode(edge.source, edge.contextOrder ?? position);
      if (!source) continue;
      entries.push({ sourceId: source.sourceId, edgeId: edge.edgeId, order: edge.contextOrder ?? position });
    }
    for (const [position, ref] of stagedSourcesOf(this.doc, draft.nodeId).entries()) {
      entries.push({ sourceId: ref.sourceId, staged: ref, order: ref.order ?? position });
    }
    entries.sort((left, right) => left.order - right.order || left.sourceId.localeCompare(right.sourceId));
    const index = entries.findIndex((entry) => entry.sourceId === sourceId);
    const target = index + delta;
    if (index === -1 || target < 0 || target >= entries.length) return;
    [entries[index], entries[target]] = [entries[target], entries[index]];
    const edgeOrders = new Map<string, number>();
    const staged: CanvasStagedSourceRef[] = [];
    entries.forEach((entry, order) => {
      if (entry.edgeId) edgeOrders.set(entry.edgeId, order);
      if (entry.staged) staged.push({ ...entry.staged, order });
    });
    let doc = setCanvasEdgeContextOrders(this.doc, edgeOrders);
    doc = replaceStagedSources(doc, draft.nodeId, staged);
    this.doc = doc;
    this.saveSoon();
    this.notify();
  }

  /** The display estimate, recomputed from the live staged items. Never
   *  truncates: it is a readout, not a budget (#34). */
  estimatePayload = (sessionId: string, question: string): PayloadEstimate => {
    const draft = this.draftOf(sessionId);
    const sources = draft ? this.collectStagedSources(draft.nodeId) : [];
    return compileTurnPayload(sources, question).estimate;
  };

  /** The node ids a pending turn carries: injection edges into it plus every
   *  source the caller named. Freezing is by node id, independent of whether
   *  the payload compiler can read the node's facts. */
  private injectionSources(pendingNodeId: string, explicit?: readonly string[]): string[] {
    const sources = new Set(explicit ?? []);
    for (const edge of this.doc.edges) {
      if (edge.kind === 'injection' && edge.target === pendingNodeId) sources.add(edge.source);
    }
    return [...sources];
  }

  private draftOf(sessionId: string): CanvasPendingTurnRef | undefined {
    return this.doc.pendingTurns.find(
      (turn) => turn.sessionId === sessionId && turn.submittedAt === undefined,
    );
  }

  private nextStagedOrder(pendingNodeId: string, staged: readonly CanvasStagedSourceRef[]): number {
    let order = -1;
    for (const [position, edge] of this.doc.edges.entries()) {
      if (edge.kind === 'injection' && edge.target === pendingNodeId) {
        order = Math.max(order, edge.contextOrder ?? position);
      }
    }
    for (const ref of staged) order = Math.max(order, ref.order);
    return order + 1;
  }

  /** Every source an unsent turn would carry, in staged order. Injection
   *  edges into the draft come first, then explicitly staged file refs and
   *  caller-named sources. */
  private collectStagedSources(
    pendingNodeId: string,
    explicit?: readonly string[],
  ): StagedSource[] {
    const sources: StagedSource[] = [];
    const seen = new Set<string>();
    let nextOrder = 0;
    for (const [position, edge] of this.doc.edges.entries()) {
      if (edge.kind !== 'injection' || edge.target !== pendingNodeId) continue;
      if (seen.has(edge.source)) continue;
      seen.add(edge.source);
      const order = edge.contextOrder ?? position;
      nextOrder = Math.max(nextOrder, order + 1);
      const source = this.stagedSourceOfNode(edge.source, order);
      if (source) sources.push(source);
    }
    for (const ref of stagedSourcesOf(this.doc, pendingNodeId)) {
      if (ref.kind === 'file') {
        const source = this.fileSourceFromStagedRef(ref, nextOrder);
        nextOrder = Math.max(nextOrder, ref.order + 1);
        if (source) sources.push(source);
        continue;
      }
      // A redo draft re-points a frozen session-turn ref at the source turn;
      // the node id is re-derived from the session/turn identity, not stored.
      const nodeId = ref.kind === 'session-turn' && ref.sourceSessionId && ref.sourceTurnId
        ? `session-turn:${ref.sourceSessionId}:${ref.sourceTurnId}`
        : ref.sourceNodeId ?? ref.sourceId;
      const source = this.stagedSourceOfNode(nodeId, ref.order);
      if (source) {
        sources.push(source);
        continue;
      }
      // A redo draft keeps a doomed item visible rather than silently
      // shrinking: the chip says the source is no longer usable (#37).
      if (ref.kind === 'session-turn' && ref.fromTurnIndex !== undefined) {
        sources.push({
          kind: 'session-turn',
          sourceId: ref.sourceId,
          order: ref.order,
          sessionId: ref.sourceSessionId ?? '',
          turnIndex: ref.fromTurnIndex,
          depth: 'full',
          turns: [],
          status: 'unavailable',
        });
      }
    }
    for (const nodeId of explicit ?? []) {
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      const source = this.stagedSourceOfNode(nodeId, nextOrder++);
      if (source) sources.push(source);
    }
    return sources;
  }

  private fileSourceFromStagedRef(
    ref: Pick<CanvasStagedSourceRef, 'kind' | 'sourceId' | 'order' | 'path' | 'name' | 'sourceNodeId'>,
    fallbackOrder: number,
  ): StagedSource | undefined {
    if (ref.sourceNodeId) {
      const facts = this.resolveCanvasSource?.(ref.sourceNodeId);
      if (facts?.kind === 'file') return this.sourceFromFacts(facts, ref.order);
    }
    const path = ref.path ?? (ref.sourceId.startsWith('file:') ? ref.sourceId.slice('file:'.length) : undefined);
    if (!path) return undefined;
    return {
      kind: 'file',
      sourceId: ref.sourceId,
      order: ref.order ?? fallbackOrder,
      name: ref.name ?? basename(path),
      path,
    };
  }

  /** A canvas node or session turn as a staged source. A session turn in a
   *  lifecycle state the payload refuses is still returned: the chip states
   *  why it is left out, rather than the item silently vanishing. */
  private stagedSourceOfNode(nodeId: string, order: number): StagedSource | undefined {
    if (nodeId.startsWith('session-frame:')) return undefined;
    const parsed = parseSessionTurnNodeId(nodeId);
    if (parsed) {
      const endpoint = this.resolveEndpoint(nodeId);
      if (!endpoint || endpoint.kind !== 'session-turn') return undefined;
      const frame = this.projection.frame(parsed.sessionId);
      const turnId = endpoint.turnId;
      const position = frame?.turns.findIndex((turn) => turn.turnId === turnId) ?? -1;
      if (!frame || position === -1) {
        return {
          kind: 'session-turn',
          sourceId: `turn:${parsed.sessionId}:${turnId}`,
          order,
          sessionId: parsed.sessionId,
          turnIndex: endpoint.index,
          depth: 'full',
          turns: [],
          status: endpoint.status,
        };
      }
      const chain = frame.turns
        .slice(0, position + 1)
        .filter((turn) => turn.status === 'completed' || turn.turnId === turnId);
      return {
        kind: 'session-turn',
        sourceId: `turn:${parsed.sessionId}:${turnId}`,
        order,
        sessionId: parsed.sessionId,
        label: frame.title,
        turnIndex: frame.turns[position].index,
        depth: 'full',
        turns: chain.map((turn) => ({
          turnId: turn.turnId,
          question: turn.question ?? '',
          answer: turn.answer,
        })),
        status: endpoint.status,
        archived: frame.status === 'archived',
      };
    }
    const facts = this.resolveCanvasSource?.(nodeId);
    if (!facts) return undefined;
    return this.sourceFromFacts(facts, order);
  }

  private sourceFromFacts(facts: CanvasSourceFacts, order: number): StagedSource | undefined {
    if (facts.kind === 'file') {
      return {
        kind: 'file',
        sourceId: facts.path ? `file:${facts.path}` : `file:${facts.nodeId}`,
        order,
        nodeId: facts.nodeId,
        name: facts.name,
        path: facts.path,
        fingerprint: facts.fingerprint,
        archived: facts.archived,
      };
    }
    if (facts.kind === 'note') {
      return {
        kind: 'note',
        sourceId: `note:${facts.nodeId}`,
        order,
        nodeId: facts.nodeId,
        text: facts.text,
        archived: facts.archived,
      };
    }
    if (facts.kind === 'link') {
      return {
        kind: 'link',
        sourceId: `link:${facts.nodeId}`,
        order,
        nodeId: facts.nodeId,
        url: facts.url,
        capturedAt: facts.capturedAt,
        text: facts.text,
        archived: facts.archived,
      };
    }
    return {
      kind: 'canvas-node',
      sourceId: `node:${facts.nodeId}`,
      order,
      nodeId: facts.nodeId,
      title: facts.title,
      question: facts.question,
      answer: facts.answer,
      trail: facts.trail,
      archived: facts.archived,
    };
  }

  /** A persisted frozen ref back into the source facts a retry compiles from.
   *  The ref names the source; its content is re-read from that source. */
  private stagedSourceFromFrozen(ref: CanvasFrozenSourceRef): StagedSource | undefined {
    if (ref.sourceKind === 'file' && !ref.sourceNodeId) {
      const path = ref.sourceId.startsWith('file:') ? ref.sourceId.slice('file:'.length) : undefined;
      if (!path) return undefined;
      return this.fileSourceFromStagedRef(
        { kind: 'file', sourceId: ref.sourceId, order: ref.order, path, name: basename(path) },
        ref.order,
      );
    }
    if (ref.sourceKind === 'session-turn') {
      if (!ref.sourceSessionId || !ref.sourceTurnId) return undefined;
      return this.stagedSourceOfNode(
        `session-turn:${ref.sourceSessionId}:${ref.sourceTurnId}`,
        ref.order,
      );
    }
    if (!ref.sourceNodeId) return undefined;
    const facts = this.resolveCanvasSource?.(ref.sourceNodeId);
    if (!facts || facts.kind !== ref.sourceKind) return undefined;
    return this.sourceFromFacts(facts, ref.order);
  }

  private stagedChipsFor(sessionId: string): SessionStagedChip[] {
    const draft = this.draftOf(sessionId);
    if (!draft) return [];
    const sources = this.collectStagedSources(draft.nodeId);
    if (sources.length === 0) return [];
    const compilation = compileTurnPayload(sources, '');
    const omitted = new Map(compilation.omitted.map((entry) => [entry.sourceId, entry.reason]));
    // Redo provenance rides the staged ref: which original turn each item was
    // re-derived from (#37).
    const origins = new Map(
      stagedSourcesOf(this.doc, draft.nodeId)
        .filter((ref) => typeof ref.fromTurnIndex === 'number')
        .map((ref) => [ref.sourceId, ref.fromTurnIndex as number]),
    );
    const seen = new Set<string>();
    const chips: SessionStagedChip[] = [];
    for (const source of [...sources].sort(
      (left, right) => left.order - right.order || left.sourceId.localeCompare(right.sourceId),
    )) {
      if (seen.has(source.sourceId)) continue;
      seen.add(source.sourceId);
      const { detail, turnIndex } = stagedSourceDetail(source);
      const chip: SessionStagedChip = {
        sourceId: source.sourceId,
        kind: source.kind,
        ...(detail ? { detail } : {}),
        ...(turnIndex !== undefined ? { turnIndex } : {}),
      };
      const reason = omitted.get(source.sourceId);
      if (reason) chip.omittedReason = reason;
      const fromTurnIndex = origins.get(source.sourceId);
      if (fromTurnIndex !== undefined) chip.fromTurnIndex = fromTurnIndex;
      if (source.kind === 'file' && source.path && isSensitivePath(source.path)) {
        chip.sensitivePath = source.path;
      }
      if (source.kind === 'session-turn' && source.fileStateStale) chip.fileStateStale = true;
      chips.push(chip);
    }
    return chips;
  }

  /** The composer's first keystroke creates the optimistic pending node, so a
   *  canvas node can be dragged into it before the question is sent (#33).
   *  Only one unsent draft exists per frame; a submitted pending turn, or one
   *  already in flight, is not a compose target. */
  composeTurn(sessionId: string): { nodeId: string } | undefined {
    const frame = this.projection.frame(sessionId);
    const frameRef = this.doc.frames.find((candidate) => candidate.sessionId === sessionId);
    if (!this.provider || !frame || !frameRef || !this.canWriteFrame(frame) || !this.canSend(frame)) return undefined;
    const existing = this.doc.pendingTurns.find(
      (turn) => turn.sessionId === sessionId && turn.submittedAt === undefined,
    );
    if (existing) return { nodeId: existing.nodeId };
    if (this.doc.pendingTurns.some((turn) => turn.sessionId === sessionId)) return undefined;
    const pendingTurnId = `${PENDING_TURN_PREFIX}${uniqueId()}`;
    const nodeId = `session-turn:${sessionId}:${pendingTurnId}`;
    const index = this.nextTurnIndex(sessionId);
    this.doc = upsertPendingTurnRef(this.doc, {
      nodeId,
      frameId: frameRef.frameId,
      sessionId,
      turnId: pendingTurnId,
      index,
      question: '',
    });
    this.projection.addPendingTurn(sessionId, { turnId: pendingTurnId, index, question: '' });
    this.saveSoon();
    this.notify();
    return { nodeId };
  }

  /** An emptied composer no longer has a question to send. Drop the draft
   *  node so an abandoned attempt does not persist as an empty pending turn.
   *  If the person already drew an injection into it, keep the node: the
   *  drawn context is real work and must not disappear silently. */
  discardDraft(sessionId: string): void {
    const draft = this.doc.pendingTurns.find(
      (turn) => turn.sessionId === sessionId && turn.submittedAt === undefined,
    );
    if (!draft) return;
    const carriesEdge = this.doc.edges.some(
      (edge) => edge.source === draft.nodeId || edge.target === draft.nodeId,
    );
    if (carriesEdge) return;
    this.doc = removePendingTurnRef(this.doc, draft.nodeId);
    this.projection.removePendingTurn(sessionId, draft.turnId);
    this.saveSoon();
    this.notify();
  }

  /** Send one question. The canvas owns the optimistic pending node: it is
   *  inserted immediately with a stable node id, then renamed to the host's
   *  turn id once the send resolves, so the node the person is looking at is
   *  the node the stream updates (#30). A composed draft is reused rather
   *  than replaced, so injection edges drawn into it survive the send. */
  async sendTurn(
    sessionId: string,
    question: string,
    options?: { sourceIds?: string[] },
  ): Promise<void> {
    const text = question.trim();
    const frame = this.projection.frame(sessionId);
    if (!text || !this.provider || !frame) return;
    if (this.sending.has(sessionId)) {
      this.sendErrors.set(sessionId, 'turn-in-progress');
      this.notify();
      return;
    }
    if (!this.canSend(frame)) {
      if (!this.isHome(frame)) this.sendErrors.set(sessionId, 'read-only-link');
      else this.sendErrors.set(sessionId, frame.lease === 'owned' ? 'session-not-writable' : 'lease-conflict');
      this.notify();
      return;
    }

    const frameRef = this.doc.frames.find((candidate) => candidate.sessionId === sessionId);
    if (!frameRef) return;

    const previousRuntime = frame.runtime;
    // Only a cold or released session resumes; a live runtime serves the next
    // turn without a spawn, so the frame must not flash "Resuming…".
    const startingRuntime = previousRuntime === undefined || previousRuntime === 'released';
    // Reuse the composed draft so the node (and every injection edge drawn
    // into it) keeps its identity across the send.
    const draft = this.doc.pendingTurns.find(
      (turn) => turn.sessionId === sessionId && turn.submittedAt === undefined,
    );
    // A dispatch draft carries only the branch reference (ADR 0008). It has
    // no compiled payload and no staged material; the branch is frozen and
    // the run starts after the host names the turn.
    const dispatchSource = draft?.dispatchSource;
    const pendingTurnId = draft?.turnId ?? `${PENDING_TURN_PREFIX}${uniqueId()}`;
    const pendingNodeId = draft?.nodeId ?? `session-turn:${sessionId}:${pendingTurnId}`;
    const index = draft?.index ?? this.nextTurnIndex(sessionId);
    const submittedAt = new Date().toISOString();
    this.doc = upsertPendingTurnRef(this.doc, {
      nodeId: pendingNodeId,
      frameId: frameRef.frameId,
      sessionId,
      turnId: pendingTurnId,
      index,
      question: text,
      // Written before the prompt: only a submitted pending turn is resumed.
      submittedAt,
      ...(dispatchSource ? { dispatchSource } : {}),
    });
    // Compile and freeze what this turn carries before the host can read it:
    // from here the sources are read-only until explicitly unfrozen. The
    // compiled payload is derived from the frozen refs on a retry, so later
    // upstream edits cannot change an already sent turn (#34).
    const stagedSources = dispatchSource
      ? []
      : this.collectStagedSources(pendingNodeId, options?.sourceIds);
    const compilation = compileTurnPayload(stagedSources, text);
    const payload = dispatchSource ? undefined : compilation.payload;
    const included = new Set(compilation.included);
    const frozenRefs: CanvasFrozenSourceRef[] = stagedSources
      .filter((source) => included.has(source.sourceId))
      .map((source) => ({
        turnNodeId: pendingNodeId,
        frameId: frameRef.frameId,
        sessionId,
        frozenAt: submittedAt,
        order: source.order,
        sourceKind: source.kind,
        sourceId: source.sourceId,
        ...(source.kind === 'session-turn'
          ? {
            sourceSessionId: source.sessionId,
            sourceTurnId: source.turns[source.turns.length - 1]?.turnId
              ?? source.sourceId.slice(`turn:${source.sessionId}:`.length),
          }
          : {}),
        ...('nodeId' in source && source.nodeId ? { sourceNodeId: source.nodeId } : {}),
      }));
    this.doc = replaceFrozenSources(this.doc, pendingNodeId, frozenRefs);
    if (dispatchSource) {
      // After dispatch the branch and everything upstream of it are frozen:
      // changing either needs a new branch (ADR 0008).
      this.onFreezeSources?.(
        this.branchClosureOf(dispatchSource.sourceBranchNodeId),
        submittedAt,
      );
    } else {
      // Freeze the node ids that actually entered the payload, plus named
      // nodes the app cannot resolve yet: a named source is still a source the
      // person staged (#32), while a resolved source the compiler refused
      // (archived, not completed) must stay editable.
      const freezeNodeIds = this.injectionSources(pendingNodeId, options?.sourceIds)
        .filter((nodeId) => {
          const source = this.stagedSourceOfNode(nodeId, 0);
          return source === undefined || included.has(source.sourceId);
        });
      if (freezeNodeIds.length > 0) {
        this.onFreezeSources?.(freezeNodeIds, submittedAt);
      }
    }
    // `addPendingTurn` appends, so replace the composed projection entry
    // rather than leaving two nodes for one pending turn.
    if (draft) this.projection.removePendingTurn(sessionId, pendingTurnId);
    this.projection.addPendingTurn(sessionId, { turnId: pendingTurnId, index, question: text });
    if (startingRuntime) this.projection.setRuntime(sessionId, 'starting');
    this.sending.set(sessionId, { pendingTurnId });
    this.sendErrors.delete(sessionId);
    this.notify();
    // Durable write BEFORE the host is prompted: a reload that lands mid-send
    // still has the node and the idempotency key (#32). flush never throws.
    await this.flush();

    try {
      const result = await this.provider.send(sessionId, {
        question: text,
        idempotencyKey: pendingTurnId,
        payload,
      });
      // Start the run before the bind: the pending ref still carries the
      // dispatch source, so a reload in this window resumes the same turn and
      // the host's turn-id idempotency keeps it one run (#47).
      if (dispatchSource) {
        await this.dispatchRun(
          sessionId,
          dispatchSource.sourceBranchNodeId,
          result.turnId,
          text,
          { refresh: false },
        );
      }
      this.bindPendingTurn(sessionId, pendingTurnId, pendingNodeId, result.turnId);
      this.projection.setRuntime(sessionId, 'live');
      // The bind moves the pending node into `turns`; write it with the frozen
      // refs at once so a reload can always redo or adopt the sent turn.
      await this.flush();
      if (dispatchSource) await this.refresh(sessionId).catch(() => {});
    } catch (error) {
      this.projection.removePendingTurn(sessionId, pendingTurnId);
      this.projection.setRuntime(sessionId, previousRuntime);
      this.doc = removePendingTurnRef(this.doc, pendingNodeId);
      this.doc = removeFrozenSources(this.doc, pendingNodeId);
      // The node the person drew into is gone; its edges must go with it.
      this.doc = removeCanvasEdgesTouching(this.doc, (nodeId) => nodeId === pendingNodeId);
      // The composer maps known codes to localized copy, so a refused send
      // stores the code itself; anything else keeps the host's message.
      const failure = asSessionError(error);
      this.sendErrors.set(
        sessionId,
        failure.code === 'divergence'
          ? 'divergence'
          : failure.code === 'turn-in-progress' ? 'turn-in-progress' : failure.message,
      );
      // The send was the first place to notice a moved source; the host has
      // persisted the mismatch, so pull it in to render the two exits instead
      // of leaving the frame stale with only an error line (#42).
      if (failure.code === 'divergence') await this.refresh(sessionId).catch(() => {});
      this.saveSoon();
    } finally {
      this.sending.delete(sessionId);
      this.notify();
    }
  }

  /** The branch node and its structural upstream, in walk order. This is the
   *  closure that is frozen after dispatch and the payload the subagent reads;
   *  both use one list so the read and the freeze cannot drift apart. */
  private branchClosureOf(sourceBranchNodeId: string): string[] {
    const upstream = this.upstreamOf?.(sourceBranchNodeId);
    const nodeIds = upstream && upstream.length > 0 ? upstream : [sourceBranchNodeId];
    return [...new Set(nodeIds)];
  }

  /** Compile the branch exactly as an injection into the session would carry
   *  it, but without a question: the dispatch turn carries the instruction,
   *  the subagent's canvas tool carries these bytes. `undefined` when nothing
   *  in the closure resolves to a source. */
  private compileBranchPayload(sourceBranchNodeId: string): string | undefined {
    const sources = this.branchClosureOf(sourceBranchNodeId)
      .map((nodeId, order) => this.stagedSourceOfNode(nodeId, order))
      .filter((source): source is StagedSource => source !== undefined);
    if (sources.length === 0) return undefined;
    const compilation = compileTurnPayload(sources, '');
    return compilation.included.length > 0 ? compilation.payload : undefined;
  }

  /** Start the run for a dispatch turn the host named. The turn is already
   *  sent: a refusal here is shown on the turn (`subagentError`), never by
   *  resending the question. The host treats the turn id as the dispatch's
   *  idempotency key, so a reload cannot start a second run. */
  private async dispatchRun(
    sessionId: string,
    sourceBranchNodeId: string,
    dispatchTurnId: string,
    instruction: string,
    options?: { refresh?: boolean },
  ): Promise<void> {
    const provider = this.provider;
    if (!provider || typeof provider.dispatchSubagent !== 'function') {
      this.dispatchErrors.set(dispatchTurnId, 'unsupported');
      this.notify();
      return;
    }
    // The payload rides the dispatch, not the turn: the session's history
    // stays clean and the subagent still gets the exact branch bytes.
    const payload = this.compileBranchPayload(sourceBranchNodeId);
    try {
      await provider.dispatchSubagent(sessionId, {
        sourceBranchNodeId,
        dispatchTurnId,
        instruction,
        ...(payload !== undefined ? { payload } : {}),
      });
      this.dispatchErrors.delete(dispatchTurnId);
    } catch (error) {
      this.dispatchErrors.set(dispatchTurnId, asSessionError(error).message);
    }
    // The run ledger is a host fact: read it instead of inventing a record on
    // this side. A failure before a run exists leaves the error on the turn.
    if (options?.refresh !== false) await this.refresh(sessionId).catch(() => {});
    this.notify();
  }

  /** The host named the pending turn: the projection node keeps its place,
   *  and the document moves the same node id from `pendingTurns` to `turns`.
   *  A real turn that already arrived on the stream is merged by the
   *  projection, so a reconnect never shows the turn twice. */
  private bindPendingTurn(
    sessionId: string,
    pendingTurnId: string,
    pendingNodeId: string,
    turnId: string,
  ): void {
    this.projection.bindPendingTurn(sessionId, pendingTurnId, turnId);
    const ref = this.doc.pendingTurns.find((turn) => turn.nodeId === pendingNodeId);
    this.doc = removePendingTurnRef(this.doc, pendingNodeId);
    if (!ref) return;
    // Unbinding the frame while the send was in flight discards the turn too:
    // re-adding its ref would leave a turn with no frame to live in (#32).
    if (!this.doc.frames.some((frame) => frame.sessionId === sessionId && frame.frameId === ref.frameId)) {
      return;
    }
    // The host turn may have arrived on the stream while the send was in
    // flight, and ensureTurnRefs already gave it a ref. The pending node is
    // the one the person is looking at, so its node id wins and the
    // duplicate ref is dropped rather than rendering the turn twice.
    this.doc = {
      ...this.doc,
      turns: this.doc.turns.filter(
        (turn) => !(turn.sessionId === sessionId && turn.turnId === turnId),
      ),
    };
    this.doc = upsertTurnRef(this.doc, {
      nodeId: pendingNodeId,
      frameId: ref.frameId,
      sessionId,
      turnId,
      index: ref.index,
      position: ref.position,
    });
  }

  async cancelTurn(sessionId: string, turnId: string): Promise<void> {
    if (!this.provider || typeof this.provider.cancelTurn !== 'function') return;
    const frame = this.projection.frame(sessionId);
    if (!frame || !this.canWriteFrame(frame)) return;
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

  /** Stop a running subagent. The dispatch turn keeps its question and the
   *  Agent card keeps the terminal `cancelled` record (#47). */
  async cancelSubagent(sessionId: string, runId: string): Promise<void> {
    if (!this.provider || typeof this.provider.cancelSubagent !== 'function') return;
    const frame = this.projection.frame(sessionId);
    if (!frame || !this.canWriteFrame(frame)) return;
    try {
      await this.provider.cancelSubagent(sessionId, runId);
    } catch (error) {
      this.sendErrors.set(sessionId, asSessionError(error).message);
    }
    // Cancellation is a host ledger fact: re-read rather than patching the
    // run locally, so the stable status comes from the host.
    await this.refresh(sessionId).catch(() => {});
    this.notify();
  }

  // ---- subagent runs (#48) ------------------------------------------------

  /** Every projected run, grouped by source branch and deduped by run id.
   *  The frames are the only source; an unbound session keeps its runs in the
   *  host registry but projects no badge here. */
  private runsBySource(): Map<string, SubagentRun[]> {
    const bySource = new Map<string, Map<string, SubagentRun>>();
    for (const frame of this.projection.frames()) {
      for (const run of frame.subagentRuns ?? []) {
        let runs = bySource.get(run.sourceBranchNodeId);
        if (!runs) {
          runs = new Map();
          bySource.set(run.sourceBranchNodeId, runs);
        }
        // The same record can reach two frames only through a host bug; the
        // run id is still the identity the card and the list key on.
        runs.set(run.runId, run);
      }
    }
    const out = new Map<string, SubagentRun[]>();
    for (const [source, runs] of bySource) out.set(source, [...runs.values()]);
    return out;
  }

  /** All runs the host ledger holds for one source branch, newest-first. */
  subagentRunsOfSource(sourceBranchNodeId: string): SubagentRun[] {
    return subagentRunsForSource(
      this.runsBySource().get(sourceBranchNodeId) ?? [],
      sourceBranchNodeId,
    );
  }

  /** The source branch's badge projection: current run, total and the
   *  newest-first list. This is derived on every read, never persisted. */
  subagentBadgeOf(sourceBranchNodeId: string): SubagentBadgeProjection | undefined {
    return subagentBadgeFor(sourceBranchNodeId, this.subagentRunsOfSource(sourceBranchNodeId));
  }

  /** Every projected source branch's badge in one pass. The canvas node
   *  layer injects these as transient node data; the run ledger itself is
   *  never written into the canvas document (#48). */
  subagentBadges(): Map<string, SubagentBadgeProjection> {
    const badges = new Map<string, SubagentBadgeProjection>();
    for (const [sourceBranchNodeId, runs] of this.runsBySource()) {
      const badge = subagentBadgeFor(sourceBranchNodeId, runs);
      if (badge) badges.set(sourceBranchNodeId, badge);
    }
    return badges;
  }

  private findSubagentRun(runId: string): { frame: FrameProjection; run: SubagentRun } | undefined {
    for (const frame of this.projection.frames()) {
      const run = (frame.subagentRuns ?? []).find((candidate) => candidate.runId === runId);
      if (run) return { frame, run };
    }
    return undefined;
  }

  /** Where this run's Agent card is, or `undefined` when it has no dispatch
   *  turn or that turn is no longer in the projection (#48). The badge then
   *  opens the run record instead of a dead jump. */
  subagentNavigationOf(runId: string): SubagentRunNavigation | undefined {
    const found = this.findSubagentRun(runId);
    if (!found) return undefined;
    const { frame, run } = found;
    const turnId = run.dispatchTurnId;
    if (turnId === null) return undefined;
    const turn = frame.turns.find((candidate) => candidate.turnId === turnId);
    // The projection keeps a turn the host stopped reporting as an
    // `unavailable` placeholder; it is readable history, not a live target.
    if (!turn || turn.status === 'unavailable') return undefined;
    return {
      sessionId: frame.sessionId,
      turnId,
      nodeId: this.turnNodeIdOf(frame.sessionId, turnId),
    };
  }

  /** Jump to a run's dispatch turn and expand its Agent card. A collapsed
   *  frame is expanded first: its turn nodes are not rendered otherwise.
   *  Returns `undefined` when the run has no usable dispatch turn. */
  revealSubagentRun(runId: string): SubagentRunNavigation | undefined {
    const target = this.subagentNavigationOf(runId);
    if (!target) return undefined;
    const frameRef = this.doc.frames.find((frame) => frame.sessionId === target.sessionId);
    if (frameRef?.collapsed) {
      this.projection.setCollapsed(target.sessionId, false);
      this.doc = setFrameCollapsed(this.doc, target.sessionId, false);
      this.saveSoon();
    }
    this.subagentFocus = { runId, token: ++this.subagentFocusToken };
    this.notify();
    return target;
  }

  /** Whether the Agent card may offer retry for this run. The card and the
   *  action share one gate, so the button never invites a refusal (#48). */
  canRetrySubagent(sessionId: string, runId: string): boolean {
    return this.retryTarget(sessionId, runId).ok;
  }

  /** The gate behind `retrySubagent` and `canRetrySubagent`. */
  private retryTarget(sessionId: string, runId: string):
    | { ok: true; run: SubagentRun }
    | { ok: false; reason: RetrySubagentReason } {
    if (!this.provider || typeof this.provider.dispatchSubagent !== 'function') {
      return { ok: false, reason: 'unsupported' };
    }
    const frame = this.projection.frame(sessionId);
    if (!frame) return { ok: false, reason: 'not-found' };
    const run = (frame.subagentRuns ?? []).find((candidate) => candidate.runId === runId);
    if (!run) return { ok: false, reason: 'not-found' };
    // A retry is a second foreground run; the one-active-run rule would refuse
    // it anyway. The card shows cancel, not retry, while a run is active.
    if (isActiveRun(run)) return { ok: false, reason: 'active' };
    if (!this.writable) return { ok: false, reason: 'read-only' };
    if (!this.isHome(frame)) return { ok: false, reason: 'read-only-link' };
    if (!this.canSend(frame)) return { ok: false, reason: 'turn-in-progress' };
    // The subagent reads the branch payload through the canvas tool, so a
    // branch the person deleted has nothing to read. The host ledger keeps
    // the run; only the retry is gone (#48).
    if (!this.sourceBranchPresent(run.sourceBranchNodeId)) {
      return { ok: false, reason: 'source-missing' };
    }
    return { ok: true, run };
  }

  /** An absent resolver cannot answer; an `undefined` kind means the node is
   *  no longer on the canvas. */
  private sourceBranchPresent(sourceBranchNodeId: string): boolean {
    return this.nodeKind === undefined || this.nodeKind(sourceBranchNodeId) !== undefined;
  }

  /** Retry a settled run: a new dispatch turn, pre-filled in the run's own
   *  session composer. The run is the authority for the branch; the host
   *  treats the new turn id as the new dispatch's idempotency key (#48). */
  retrySubagent(sessionId: string, runId: string): RetrySubagentResult {
    const target = this.retryTarget(sessionId, runId);
    if (!target.ok) return { ok: false, reason: target.reason };
    const draft = this.prefillDispatchDraft(sessionId, target.run.sourceBranchNodeId);
    if (!draft) return { ok: false, reason: 'turn-in-progress' };
    return { ok: true, sessionId, nodeId: draft.nodeId };
  }

  /** Unsent turns a frame removal would discard. */
  pendingCount(sessionId: string): number {
    return this.doc.pendingTurns.filter((turn) => turn.sessionId === sessionId).length;
  }

  private nextTurnIndex(sessionId: string): number {
    // A branch child's first own turn follows the inherited prefix, so the
    // baseline is the inherited index rather than one (#36).
    const baseline = this.inheritedIndex(sessionId) ?? 0;
    return this.doc.turns
      .concat(this.doc.pendingTurns)
      .filter((turn) => turn.sessionId === sessionId)
      .reduce((max, turn) => Math.max(max, turn.index), baseline) + 1;
  }

  /** Convert one session in place to canvas compiled context (#44). The host
   *  writes the fact, clears the home, sets `lease: observed` and releases the
   *  runtime; the canvas keeps the frame, every turn ref and every pending
   *  ref (with its staged context). After the re-read no live event is
   *  followed: a converted session produces no new usage or compaction. */
  async convertSession(sessionId: string): Promise<void> {
    const frame = this.projection.frame(sessionId);
    if (!frame) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId });
    const reason = this.convertDisabledReason(frame);
    if (reason) {
      const code = reason === 'unsupported'
        ? 'unsupported'
        : reason === 'running'
          ? 'turn-in-progress'
          : 'invalid-state';
      throw new SessionError(code, `session ${sessionId} cannot be converted: ${reason}`, {
        sessionId,
        reason,
      });
    }
    const provider = this.provider;
    if (!provider) throw new SessionError('unsupported', 'no session provider');
    this.converting.add(sessionId);
    this.sendErrors.delete(sessionId);
    this.notify();
    try {
      await provider.convertSession(sessionId, this.canvasId);
      if (this.disposed) return;
      // The converted fact and the cleared home are host facts: re-read
      // instead of patching the projection from local optimism.
      await this.refresh(sessionId);
      // Historical content stays readable; the stream would only add new
      // usage/compaction events, so conversion is where it ends.
      this.stopFollowing(sessionId);
    } catch (error) {
      this.sendErrors.set(sessionId, asSessionError(error).message);
      throw error;
    } finally {
      this.converting.delete(sessionId);
      this.notify();
    }
  }

  /** Unbind a session frame: remove the frame, its turn refs and its pending
   *  turns from this canvas, then release the runtime immediately (ADR 0011).
   *  The DSH session is not touched: it stays in the registry and sidebar,
   *  and binding it again re-reads it from the host. */
  async unbind(sessionId: string): Promise<void> {
    const frameRef = this.doc.frames.find((frame) => frame.sessionId === sessionId);
    if (!frameRef) return;
    // Unbinding from the home canvas is the explicit unbind: the session
    // survives but loses its home. Removing a link never touches the home.
    const frame = this.projection.frame(sessionId);
    const clearsHome = frame !== undefined && this.isHome(frame);
    this.stopFollowing(sessionId);
    this.projection.remove(sessionId);
    this.doc = unbindSession(this.doc, sessionId);
    // Unbinding removes the session's edges from the document; a stale
    // selection would otherwise survive to delete an unrelated edge.
    const liveEdges = new Set(this.doc.edges.map((edge) => edge.edgeId));
    for (const edgeId of [...this.selectedEdges]) {
      if (!liveEdges.has(edgeId)) this.selectedEdges.delete(edgeId);
    }
    this.sending.delete(sessionId);
    this.sendErrors.delete(sessionId);
    this.selected.delete(frameRef.frameId);
    const turnPrefix = `session-turn:${sessionId}:`;
    for (const id of [...this.selected]) if (id.startsWith(turnPrefix)) this.selected.delete(id);
    for (const id of [...this.pendingPositions.keys()]) {
      if (id === frameRef.frameId || id.startsWith(turnPrefix)) this.pendingPositions.delete(id);
    }
    const provider = this.provider;
    const released = provider && typeof provider.releaseRuntime === 'function'
      ? Promise.resolve(provider.releaseRuntime(sessionId)).catch(() => {})
      : Promise.resolve();
    // The host validates the migration; a failed clear leaves the frame gone
    // locally and reports nothing here (the session stays homed and can be
    // repaired by "make home" from another canvas).
    const cleared = clearsHome && provider && typeof provider.migrateHome === 'function'
      ? Promise.resolve(provider.migrateHome(sessionId, null)).catch((error) => {
        console.warn('[session-canvas] clearing the home failed', sessionId, error);
      })
      : Promise.resolve();
    await Promise.all([this.flush(), released, cleared]);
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
      const turns = this.layoutRefsOf(frameRef.sessionId);
      if (turns.length === 0) {
        const pending = this.pendingPositions.get(frameRef.frameId);
        if (pending) this.doc = moveFrame(this.doc, frameRef.sessionId, pending);
      }
    }
    for (const turn of this.doc.turns) {
      const pending = this.pendingPositions.get(turn.nodeId);
      if (pending) this.doc = upsertTurnRef(this.doc, { ...turn, position: pending });
    }
    for (const turn of this.doc.pendingTurns) {
      const pending = this.pendingPositions.get(turn.nodeId);
      if (pending) this.doc = upsertPendingTurnRef(this.doc, { ...turn, position: pending });
    }
    this.pendingPositions.clear();
    this.saveSoon();
    this.notify();
  }

  // ---- internals ----------------------------------------------------------

  private moveFrameBy(frameRef: CanvasFrameRef, next: CanvasPosition): void {
    const frame = this.projection.frame(frameRef.sessionId);
    const turns = this.layoutRefsOf(frameRef.sessionId);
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

  /** Every member of a frame in turn order: host-bound turns and pending
   *  turns share the same vertical grammar. */
  private layoutRefsOf(sessionId: string): CanvasLayoutRef[] {
    return [...this.doc.turns, ...this.doc.pendingTurns]
      .filter((turn) => turn.sessionId === sessionId)
      .sort((left, right) => left.index - right.index);
  }

  private turnLayout(frame: FrameProjection, frameRef: CanvasFrameRef): TurnLayout[] {
    const refs = this.layoutRefsOf(frame.sessionId);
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

  private positionOf(turn: CanvasLayoutRef, frame: FrameProjection, frameRef: CanvasFrameRef): CanvasPosition {
    const pending = this.pendingPositions.get(turn.nodeId);
    if (pending) return pending;
    if (turn.position) return turn.position;
    const ordered = this.layoutRefsOf(turn.sessionId);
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
    // A converted session is canvas content now: it has no live stream to
    // follow, and a reload or any later refresh must not re-open one (#44).
    if (snapshot.status !== 'converted') this.follow(snapshot);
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
    this.ensureModels(snapshot.provider);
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
      // The inherited prefix is part of the source frame's history, not this
      // child's: it never becomes a node here (#36).
      if (this.isInheritedTurn(sessionId, turn.index)) continue;
      // A pending node is already a document ref; it moves from
      // `pendingTurns` to `turns` only when the host names its turn.
      if (existing.has(turn.turnId) || isPendingTurn(turn.turnId)) continue;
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
    this.ensureBranchEdge(sessionId);
  }

  /** Rebuild the projection's pending turns from the document after a load.
   *  A frame the host could not be read for still gets its pending node, so
   *  the person's typed question never disappears. */
  private seedPendingTurns(): void {
    for (const ref of this.doc.pendingTurns) {
      const frame = this.projection.frame(ref.sessionId);
      if (!frame) continue;
      if (frame.turns.some((turn) => turn.turnId === ref.turnId)) continue;
      this.projection.addPendingTurn(ref.sessionId, {
        turnId: ref.turnId,
        index: ref.index,
        question: ref.question,
      });
    }
  }

  /** Re-drive every pending turn that was already handed to the host before
   *  the reload. First try to recognise the turn the host already produced;
   *  only when it has none does the canvas prompt again, with the pending id
   *  as the idempotency key — never a duplicate. A session that became
   *  locked, converted or unavailable keeps its pending node and is not
   *  prompted; the composer states why. */
  private async resumeSubmittedTurns(): Promise<void> {
    if (!this.provider || typeof this.provider.send !== 'function' || this.disposed) return;
    const resumed = new Set<string>();
    const refs = this.doc.pendingTurns
      .filter((ref) => typeof ref.submittedAt === 'string' && ref.submittedAt !== '')
      .sort((left, right) => left.index - right.index);
    for (const ref of refs) {
      if (this.disposed) return;
      // One in-flight turn per session; a second submitted pending node would
      // have to wait for the first anyway.
      if (resumed.has(ref.sessionId)) continue;
      const frame = this.projection.frame(ref.sessionId);
      if (!frame) continue;
      resumed.add(ref.sessionId);
      if (this.adoptProducedTurn(ref, frame)) continue;
      if (!this.canSend(frame) || this.sending.has(ref.sessionId)) continue;
      await this.resumePendingTurn(ref, frame);
    }
  }

  /** The host may already hold this turn: the send landed before the reload,
   *  or the host restarted and lost only its in-memory idempotency table. A
   *  host turn at the pending ref's index with the same question is that
   *  turn, so the pending node id is bound to it instead of prompting again.
   *  This also works for a session that is now locked or converted. */
  private adoptProducedTurn(ref: CanvasPendingTurnRef, frame: FrameProjection): boolean {
    const question = ref.question.trim();
    const produced = frame.turns.find((turn) =>
      turn.turnId !== ref.turnId
      && turn.index === ref.index
      && (turn.question ?? '').trim() === question);
    if (!produced) return false;
    this.bindPendingTurn(ref.sessionId, ref.turnId, ref.nodeId, produced.turnId);
    // Persist the bind at once: a second reload must not re-drive the ref.
    void this.flush();
    return true;
  }

  private async resumePendingTurn(ref: CanvasPendingTurnRef, frame: FrameProjection): Promise<void> {
    const provider = this.provider;
    if (!provider || typeof provider.send !== 'function') return;
    const previousRuntime = frame.runtime;
    if (previousRuntime === undefined || previousRuntime === 'released') {
      this.projection.setRuntime(ref.sessionId, 'starting');
    }
    this.sending.set(ref.sessionId, { pendingTurnId: ref.turnId });
    this.sendErrors.delete(ref.sessionId);
    // A dispatch turn carries only the branch reference; a normal turn
    // re-derives its payload from the frozen source refs, never from the live
    // staged items, so a later edit cannot change an already sent turn (#34).
    const dispatchSource = ref.dispatchSource;
    const frozen = dispatchSource ? [] : frozenSourcesOf(this.doc, ref.nodeId);
    const sources = dispatchSource
      ? []
      : frozen.length > 0
        ? frozen
          .map((source) => this.stagedSourceFromFrozen(source))
          .filter((source): source is StagedSource => source !== undefined)
        : this.collectStagedSources(ref.nodeId);
    const payload = dispatchSource
      ? undefined
      : compileTurnPayload(sources, ref.question).payload;
    this.notify();
    try {
      const result = await provider.send(ref.sessionId, {
        question: ref.question,
        idempotencyKey: ref.turnId,
        payload,
      });
      if (this.disposed) return;
      // Start the run before the bind: the pending ref still carries the
      // dispatch source, so a reload in this window resumes the same turn and
      // the host's turn-id idempotency keeps it one run (#47).
      if (dispatchSource) {
        await this.dispatchRun(
          ref.sessionId,
          dispatchSource.sourceBranchNodeId,
          result.turnId,
          ref.question,
          { refresh: false },
        );
      }
      this.bindPendingTurn(ref.sessionId, ref.turnId, ref.nodeId, result.turnId);
      this.projection.setRuntime(ref.sessionId, 'live');
      // The bind moves the node out of `pendingTurns`; write that at once so
      // a second reload does not re-drive an already-bound turn.
      void this.flush();
      if (dispatchSource) await this.refresh(ref.sessionId).catch(() => {});
    } catch (error) {
      if (this.disposed) return;
      // The pending node is not discarded: the session may be temporarily
      // unreachable, and the question stays until the person or a retry
      // resolves it.
      this.projection.setRuntime(ref.sessionId, previousRuntime);
      const failure = asSessionError(error);
      this.sendErrors.set(
        ref.sessionId,
        failure.code === 'turn-in-progress' ? 'turn-in-progress' : failure.message,
      );
      this.saveSoon();
    } finally {
      this.sending.delete(ref.sessionId);
      this.notify();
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
        || projected.status === 'unavailable'
        || projected.status === 'converted') return;
      const since = projected.cursor;
      let ended = false;
      try {
        for await (const event of this.provider.events(sessionId, since)) {
          if (stopped() || this.disposed) return;
          // A home migration or an approval observation is a host fact, not a
          // turn event: re-read the snapshot so the frame becomes a link (or
          // home) or shows the approval reminder immediately (#39, #46).
          if (event.type === 'home' || event.type === 'refresh') {
            await this.refresh(sessionId);
            if (stopped() || this.disposed) return;
            continue;
          }
          this.projection.applyEvent(sessionId, event);
          this.ensureTurnRefs(sessionId);
          this.notify();
          // Usage is snapshot content, not a client event (one durable row is
          // one revision). A completed turn therefore refreshes once so the
          // detail footer has the provider's numbers without a reload (#45).
          if (event.type === 'end') {
            await this.refresh(sessionId);
            if (stopped() || this.disposed) return;
          }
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

/** The host advertises DSH's `performanceUsage` on the same boot global as the
 *  mount prefix. A plain web build has no host, so the DSH default applies. */
function injectedUsageDensity(): UsageDensity {
  const advertisement = (globalThis as {
    __DSH_UNIFIED_CANVAS__?: { performanceUsage?: unknown };
  }).__DSH_UNIFIED_CANVAS__;
  return usageDensityOf(advertisement?.performanceUsage);
}

/** The last path segment, for a staged file's display name. */
function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return (index === -1 ? trimmed : trimmed.slice(index + 1)) || trimmed;
}

/** The collapsed frame's one line: its title, else the first question. */
export function sessionSummary(frame: FrameProjection): string {
  if (frame.title) return frame.title;
  const question = frame.turns.find((turn) => turn.question)?.question;
  if (question) return question;
  return frame.turns[0]?.question ?? '';
}
