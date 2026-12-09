// The single contract between the canvas and its host (ADR 0002).
//
// The canvas depends on an injected `SessionProvider`; a host implements a
// `SessionDriver` per provider. Provider-native ids, anchors and process
// lifetimes never cross this boundary: everything is keyed by DSH `sessionId`
// and host-derived `turnId`. Client events are the ceiling of the vocabulary;
// provider-specific payloads travel in `raw` until the vocabulary is versioned.
//
// This module is client-side on purpose. It has no import from `dsh/` — the
// host half lives behind the bridge the host injects.

export type Lease = 'owned' | 'observed';
export type Link = 'linked' | 'unlinked';

/** The canvas's three permission selections. They map to DSH presets in the
 *  host (`ask` → `workspace-write`); the canvas never interprets them as an
 *  OS-level sandbox. */
export type PermissionMode = 'ask' | 'auto' | 'allow';

/** The host route naming: `provider/model`, the same name the LLM registry
 *  uses. A bare model id belongs to the frame's provider. */
export function modelRoute(provider: string, model: string): string {
  return model.includes('/') ? model : `${provider}/${model}`;
}

/** The model half of a route, for matching a selector's option id. */
export function modelIdOf(route: string | undefined): string {
  if (!route) return '';
  const slash = route.indexOf('/');
  return slash === -1 ? route : route.slice(slash + 1);
}

/** Declared optional surfaces. A missing/false capability means the action is
 *  reported as `unsupported`, not silently emulated. */
export const CAPABILITIES = [
  'rewindFiles',
  'forkAnchors',
  'nativeSubagent',
  'blankReconfigure',
  'blankDiscard',
  'modelSwitch',
  'permissionSwitch',
  'leaseAdopt',
  'externalSessionDiscovery',
  // The provider accepts a second send while a turn is running (it queues the
  // turn) instead of answering `turn-in-progress` (#30).
  'queueTurns',
  // The provider reports per-turn token usage. When declared, a turn without
  // usage is "unreported"; when absent, the usage block stays absent (#45).
  'turnUsage',
  // The provider reports compaction lifecycle events (#45).
  'compaction',
] as const;

export type Capability = (typeof CAPABILITIES)[number];
export type SessionCapabilities = Partial<Record<Capability, boolean>>;

/** The client-facing SessionProvider surface (ADR 0002, #5). */
export const SESSION_ACTIONS = [
  'create',
  'read',
  'events',
  'send',
  'cancelTurn',
  'cancelSubagent',
  'fork',
  'previewRewind',
  'applyRewind',
  'previewRedo',
  'redo',
  'reconfigureBlankSession',
  'discardBlankSession',
  'dispatchSubagent',
  'importSession',
  'releaseRuntime',
  'convertSession',
  'setModel',
  'setPermissionMode',
  'acquireLease',
  'discoverSources',
] as const;

export type SessionAction = (typeof SESSION_ACTIONS)[number];

/** Everything the host bridge exposes. It is the provider surface plus the
 *  canvas/import/workspace actions the host owns. */
export const BRIDGE_ACTIONS = [
  ...SESSION_ACTIONS,
  'subscribe',
  'scanExternalSessions',
  'importGeneration',
  'recheckAndTakeOver',
  'ignoreExternalTurns',
  'bindToCanvas',
  'openSession',
  'forgetSession',
  'approvals',
  'openHomeCanvas',
  'migrateHome',
  'focusFrame',
  'registerWorkspace',
  'listWorkspaces',
  'pickDirectory',
  'releaseCanvas',
  'listModels',
  'generateCanvas',
] as const;

export type BridgeAction = (typeof BRIDGE_ACTIONS)[number];

/** The closed error vocabulary. `invalid-state` carries a `reason` detail
 *  (see INVALID_STATE_REASONS); every code maps to one HTTP status at the
 *  bridge so callers can react without parsing prose. */
export const ERROR_CODES = [
  'invalid-state',
  'lease-conflict',
  'cwd-busy',
  'divergence',
  'workspace-unregistered',
  'turn-in-progress',
  'inherited-no-checkpoint',
  'partial',
  'unsupported',
  'unlinked-session',
  'cwd-changed',
  'home-conflict',
  // Reserved for a storage-level conditional-write failure (re-read and
  // retry). The single-host JSON registry serializes conditional home writes
  // and answers `home-conflict` instead. Import duplicates are idempotent
  // success (`reused: true`), not an error.
  'conflict',
  'source-unreadable',
  'source-busy',
  'unverified',
  'unsupported-sdk-version',
  'not-found',
  'bad-request',
  'unauthorized-host',
  'internal',
] as const;

export type SessionErrorCode = (typeof ERROR_CODES)[number];

/** Reasons carried in `SessionError.detail.reason` under `invalid-state`. */
export const INVALID_STATE_REASONS = [
  'session-started',
  'not-canvas-created',
  // The registry is set aside (corrupt, foreign or future version); writes are
  // refused until the canvas is re-imported (ADR 0005, #26).
  'unregistered',
  // Redo refuses to guess (#37, ADR 0004): a missing turn anchor, a missing
  // file checkpoint, a stale confirmation token, a changed file preview, or a
  // retry that has no partial child to continue.
  'missing-anchor',
  'missing-checkpoint',
  // The session stopped being a live conversation (converted, tombstoned or
  // orphaned) or the turn never closed; a standalone file restore refuses
  // both rather than guess (#38).
  'not-live',
  'not-completed',
  'token-mismatch',
  'preview-changed',
  'no-partial-redo',
  // Import generation + 1 is legal only after divergence or conversion; a
  // deleted session does not unlock it (#42, ADR 0003).
  'generation-not-allowed',
  // A recovery action was asked of a session that is not an import (#42).
  'not-imported',
  // "Ignore external turns" is a divergence exit; without a recorded
  // divergence there is nothing to ignore (#42).
  'not-divergent',
  // Forget is the exit for an orphaned record only; a live, locked or
  // tombstoned session keeps its lineage until the frame is unbound (#46).
  'not-orphaned',
  // Conversion is in place, so only the session's home canvas may write the
  // converted fact (#44).
  'not-home',
] as const;

export type InvalidStateReason = (typeof INVALID_STATE_REASONS)[number];

const ERROR_SET = new Set<string>(ERROR_CODES);

export class SessionError extends Error {
  readonly code: SessionErrorCode;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(code: SessionErrorCode, message: string, detail?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
    this.detail = detail;
  }
}

/** The one way to express "this provider does not do that". */
export function unsupported(action: string, message = `unsupported action: ${action}`): SessionError {
  return new SessionError('unsupported', message, { action });
}

/** Coerce anything thrown into the closed vocabulary. Unknown failures stay
 *  diagnosable without pretending to be a contract reason. */
export function asSessionError(error: unknown, fallback: SessionErrorCode = 'internal'): SessionError {
  if (error instanceof SessionError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return new SessionError(typeof code === 'string' && ERROR_SET.has(code) ? (code as SessionErrorCode) : fallback, message);
}

export interface NewSessionInput {
  provider: string;
  cwd: string;
  title?: string;
  canvasId?: string;
  workspaceId?: string;
  model?: string;
  permissionMode?: PermissionMode;
}

export interface TurnInput {
  /** The compiled turn payload: staged context plus the question. */
  question: string;
  /** The pending node id; the host uses it as the send idempotency key. */
  idempotencyKey?: string;
  /** Kept opaque on this side; #34 owns the compiled form. */
  payload?: string;
  stagedContext?: unknown;
  images?: unknown[];
}

export type TurnCut =
  | { kind: 'keep'; turnId: string } // branch: keep the cut turn
  | { kind: 'before'; turnId: string }; // redo: drop the cut turn and later

export interface ForkInput {
  /** The explicit choice to seed the child from DSH-side context when the
   *  source has no provider link (#36). Omitted means refusal; a linked
   *  source forks its provider session instead. */
  seed?: 'dsh-context';
  /** The canvas the child frame lands on; the host binds the child's home. */
  canvasId?: string;
}

export interface ForkResult {
  sessionId: string;
  /** `unlinked` only for a half-built child: the provider fork failed and the
   *  DSH child could not be removed. It may be seeded later, but the canvas
   *  must never present it as forkable (#36). */
  link?: Link;
  warning?: string;
}

export interface TurnUsageRoute {
  provider: string;
  model: string;
}

export interface TurnTokenUsage {
  uncachedInputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** Present only when every billed attempt named its provider and model. */
  routes?: readonly TurnUsageRoute[];
  /** Only when the host has reliable pricing; the canvas never estimates it. */
  costUsd?: number;
  raw?: unknown;
}

export interface CompactionRecord {
  compactionId: string;
  /** The turn that owned the compaction; `null` means between turns, in which
   *  case it is shown in the next turn's detail, never as a node. */
  turnId: string | null;
  trigger: string;
  beforeTokens?: number;
  afterTokens?: number;
  droppedTokens?: number;
  outcome: 'completed' | 'failed' | 'cancelled';
  error?: string;
  /** Durable host ordering for "latest completed" and between-turn anchors. */
  seq?: number;
  /** Host-derived anchor: the next turn a between-turn compaction belongs to.
   *  It is display placement, not a change of ownership (`turnId` stays null). */
  nextTurnId?: string;
}

export interface ToolRecord {
  id: string;
  name: string;
  status?: 'running' | 'completed' | 'failed' | 'cancelled';
  input?: unknown;
  result?: unknown;
  isError?: boolean;
}

/** The answer the person gave in the DSH session composer. The canvas never
 *  produces this value: it only reads the resolved record (#46). */
export type ApprovalDecision =
  | 'allowed-once'
  | 'allowed-session'
  | 'rejected'
  | 'cancelled'
  | 'answered';

export interface ApprovalRequest {
  id: string;
  turnId: string;
  tool: string;
  command?: string;
  reason?: string;
  options?: string[];
  /** Absent while the request is pending. The canvas shows the decision as
   *  an audit record; it never offers to change it. */
  decision?: ApprovalDecision;
}

/** A subagent run's closed status vocabulary (ADR 0008, #47). `running` and
 *  `approval` are active; every other status is terminal. The host reconciles
 *  an unfinished run to `interrupted` on restart, so a badge never sticks. */
export type SubagentRunStatus =
  | 'running'
  | 'approval'
  | 'completed'
  | 'empty'
  | 'failed'
  | 'permission'
  | 'cancelled'
  | 'timeout'
  | 'interrupted';

/** How the run executed. `native` is the session model's Agent tool: it
 *  shares the parent session's runtime. `fallback` is the host fork, which
 *  takes a runtime slot of its own (ADR 0011). */
export type SubagentRunMode = 'native' | 'fallback';

/** The host's durable record of one subagent dispatch. The ticket's field
 *  list is authoritative: id, parent session, source branch, provider agent
 *  id, tool-use id, status, timestamps, result, usage, sidechain path, error,
 *  and the optional dispatch turn that anchors the card. */
export interface SubagentRun {
  runId: string;
  parentSessionId: string;
  sourceBranchNodeId: string;
  providerAgentId: string | null;
  toolUseId: string | null;
  dispatchTurnId: string | null;
  status: SubagentRunStatus;
  /** Epoch milliseconds. */
  startedAt: number | null;
  endedAt: number | null;
  result: string | null;
  usage: Record<string, unknown> | null;
  /** The provider transcript sidechain under the parent session. */
  sidechainPath: string | null;
  error: string | null;
  mode: SubagentRunMode | null;
}

export function isActiveSubagentStatus(
  status: SubagentRunStatus | null | undefined,
): boolean {
  return status === 'running' || status === 'approval';
}

/** The client event vocabulary. `revision` is monotonic per session; a
 *  subscriber passes the last value it applied as `since`. */
export type ClientEvent =
  | { type: 'turn'; turnId: string; index: number; revision?: number }
  | {
    type: 'text' | 'thinking';
    turnId: string;
    delta: string;
    replace?: boolean;
    /** On a durable assistant message, the turn's complete reasoning. It is
     *  detail-panel content and never reaches the map summary (#46). */
    thinking?: string;
    revision?: number;
  }
  | { type: 'tool'; turnId: string; call: ToolRecord; raw?: unknown; revision?: number }
  | { type: 'approval'; turnId: string; request: ApprovalRequest; revision?: number }
  | { type: 'usage'; turnId: string; usage: TurnTokenUsage; costUsd?: number; revision?: number }
  | { type: 'compaction'; compaction: CompactionRecord; revision?: number }
  // The host registry's home placement changed (#39). The event carries no
  // payload: the canvas re-reads the snapshot, so placement always follows the
  // host's monotonic facts rather than a racing broadcast value.
  | { type: 'home' }
  // An approval observation changed (#46). Payload-free like `home`: the
  // canvas re-reads the snapshot, which carries the read-only record.
  // A subagent run changed (#47) follows the same rule: the payload-free
  // refresh makes the canvas re-read the run ledger.
  | { type: 'refresh'; reason?: 'approval' | 'subagent' }
  | { type: 'end'; turnId: string; outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted'; revision?: number };

export interface TurnAnchor {
  /** Provider user-message uuid used by file rewind. */
  rewind?: string;
  /** Last chain entry of the retained turn, used as a fork cut. */
  fork?: string;
  /** Which runtime owns this turn's file checkpoint. */
  checkpointOwner?: 'child-native' | 'inherited';
}

export interface TurnSnapshot {
  turnId: string;
  index: number;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unavailable';
  question?: string;
  answer?: string;
  /** Reasoning the provider made durable. Detail only (#46). */
  thinking?: string;
  tools?: ToolRecord[];
  usage?: TurnTokenUsage;
  compaction?: CompactionRecord;
  /** The read-only approval record the host observed for this turn (#46). */
  approval?: ApprovalRequest;
  /** The subagent runs dispatched by this turn (#47). A run appears on the
   *  dispatch turn's Agent card; a retry is a new turn with its own run. */
  subagentRuns?: SubagentRun[];
  anchor?: TurnAnchor;
  revision?: number;
}

/** The host-owned runtime lifecycle fact (ADR 0011). `starting` is what the
 *  frame shows as resuming; `queued` is a session waiting for a host slot. */
export type RuntimeState = 'starting' | 'queued' | 'live' | 'released';

/** One model the current session's provider advertises (#31). The canvas
 *  filters to the frame's provider; DSH's native view keeps the global list. */
export interface ModelOption {
  id: string;
  name: string;
  description?: string;
}

/** Why an imported session is read-only (#42, ADR 0003). `user-override` is
 *  an owned lock the person forced: writes are allowed, but a later proven
 *  holder blocks the next send. */
export type LockReason = 'source-busy' | 'unverified' | 'user-override';

/** The provider leaf that moved past our baseline (#42). `anchorLeaf` is the
 *  persisted import leaf, or the last turn's provider anchor for old records. */
export interface DivergenceFact {
  providerLeaf: string;
  anchorLeaf: string;
}

export interface SessionSnapshot {
  sessionId: string;
  provider: string;
  title?: string;
  cwd?: string;
  /** The provider session this DSH session took over (#42). Present only for
   *  an import; the recovery actions name it when opening a generation. */
  providerSessionId?: string;
  /** The import generation (0 for the first takeover). */
  generation?: number;
  /** Why an observed session is locked; absent when owned (#42). */
  lockReason?: LockReason | null;
  /** Set when the source moved past the import baseline (#42). */
  divergence?: DivergenceFact | null;
  /** The current `provider/model` route, when the host reports it. */
  model?: string;
  /** The current canvas permission mode. */
  permissionMode?: PermissionMode;
  lease: Lease;
  link: Link;
  /** Approval requests the host currently knows, pending or resolved (#46).
   *  They are host observations, not turn content: a canvas renders them
   *  read-only and never answers them. */
  approvals?: ApprovalRequest[];
  /** Every subagent run the host retains for this session, oldest first
   *  (#47). The dispatch turn also carries its own runs; this list keeps a
   *  run visible even when the client lost the dispatch turn's binding. */
  subagentRuns?: SubagentRun[];
  /** The one canvas this session belongs to. Only that canvas may stage,
   *  inject, send, fork or switch its configuration; every other canvas is a
   *  read-only link. `null` means no home: a canvas may take it only through
   *  an explicit "make home" migration (#39). `undefined` means a provider did
   *  not report the fact (older fakes); the canvas treats it as its own. */
  homeCanvasId?: string | null;
  /** The canvas from which this session was converted to canvas compiled
   *  context (#44). The fact outlives `homeCanvasId` (conversion clears the
   *  home) and is what the registry generation gate reads. */
  convertedCanvasId?: string;
  status: 'blank' | 'idle' | 'running' | 'approval' | 'archived' | 'converted' | 'orphaned' | 'unregistered' | 'tombstone' | 'unavailable' | 'locked' | 'divergence';
  /** Present when a runtime exists or is being acquired; absent/released for
   *  a session that has not started a turn yet. */
  runtime?: RuntimeState;
  /** Monotonic projection cursor; pass it as `since` to resume events. */
  cursor: number;
  capabilities: SessionCapabilities;
  turns: TurnSnapshot[];
  /** Compactions in durable order. A turn's own compaction is also mirrored on
   *  `TurnSnapshot.compaction`; between-turn records only live here. */
  compactions?: CompactionRecord[];
  /** The turn from which a later redo undid this session's file changes. The
   *  conversation stays; the frame says the working tree no longer matches it
   *  and only an explicit user unbind clears the marker (#37, ADR 0004). */
  fileStateStaleFromTurnId?: string | null;
  /** The host's redo accounts for this session's turns, one per source turn. */
  redos?: RedoRecord[];
}

/** The standalone file restore's dry-run (#38). The conversation does not
 *  move and no session is created; `token` binds the confirmed file set so a
 *  preview that changed under the dialog is refused instead of applied. */
export interface RewindPreview {
  turnId: string;
  token: string;
  files: string[];
  skipped: string[];
  /** Advisory like the redo preview: the apply enforces it. */
  writer: RedoWriter;
  checkpointOwner: string;
}

export interface RewindInput {
  token: string;
  /** The person accepted an unconfirmed writer in the shared cwd. */
  acknowledgeWriter?: boolean;
}

export interface RewindResult {
  turnId: string;
  files: string[];
  skipped: string[];
  status: 'complete' | 'partial';
  partial?: boolean;
}

/** The writer fact a redo preview surfaces before the person confirms. */
export type RedoWriter = 'clear' | 'busy' | 'unverified';

/** A redo's dry-run (#37). `token` binds the confirmed file set to the
 *  operation; the host re-previews after the fork and refuses when the set
 *  changed. `writer` is advisory here — `redo` enforces it. */
export interface RedoPreview {
  turnId: string;
  token: string;
  files: string[];
  skipped: string[];
  writer: RedoWriter;
  checkpointOwner?: 'child-native' | 'inherited';
}

export interface RedoInput {
  turnId: string;
  /** The token from the preview the person confirmed. */
  token: string;
  /** Explicitly accept an unverifiable shared-cwd writer (the `unverified`
   *  path). A confirmed live writer is never acknowledged away (`cwd-busy`). */
  acknowledgeWriter?: boolean;
  /** Continue a partial redo's child instead of creating another. */
  retryRewind?: boolean;
  /** The canvas the child frame lands on; the host binds the child's home. */
  canvasId?: string;
}

export type RedoStatus = 'complete' | 'partial';

/** The one redo account, keyed by its source turn. A retry updates it in
 *  place; it is never appended a second time. */
export interface RedoRecord {
  sourceTurnRef: { sessionId: string; turnId: string };
  childSessionId: string | null;
  status: RedoStatus;
  skippedLinks: string[];
  failedStep: 'fork' | 'rewind' | null;
  affectedFiles: string[];
  at?: number;
}

export interface RedoResult {
  status: RedoStatus;
  turnId: string;
  childSessionId: string;
  /** The child's inherited depth: N − 1 turns for N ≥ 2, 0 for turn 1. */
  cutIndex: number;
  files: string[];
  skipped: string[];
  /** Present when `status` is `partial`. */
  failedStep?: 'fork' | 'rewind';
  error?: string;
}

export interface BlankReconfigureInput {
  provider?: string;
  cwd?: string;
  model?: string;
  permissionMode?: PermissionMode;
  title?: string;
}

export interface BlankReconfigureResult {
  sessionId: string;
  /** Non-fatal problem on an otherwise successful action (for example, the
   *  old blank could not be archived after a cwd replacement). */
  warning?: string;
}

export interface SubagentDispatchInput {
  /** The canvas branch the subagent runs against. The turn carries only this
   *  reference; the payload is loaded by the subagent's read-only canvas
   *  tool, never serialized into the turn (ADR 0008). */
  sourceBranchNodeId: string;
  /** The branch's compiled payload, sent out of band with the dispatch and
   *  read by the subagent's canvas tool. It is never put into the dispatch
   *  turn and never stored on the run record (ADR 0008). */
  payload?: string;
  /** The turn the person sent. It anchors the Agent card and makes a retry a
   *  visibly new dispatch. */
  dispatchTurnId?: string;
  /** The pre-filled dispatch instruction. It restates the four mandatory
   *  semantics even when the person edits the wording. */
  instruction?: string;
}

export interface ImportSessionInput {
  provider: string;
  providerSessionId: string;
  generation?: number;
  cwd: string;
  title?: string;
  canvasId?: string;
}

/** Re-import the source as the next generation: the divergence exit that keeps
 *  the old session. The host accepts it only when the previous generation is
 *  divergent or converted (#42). */
export interface ImportGenerationInput {
  provider: string;
  providerSessionId: string;
  /** Defaults to the highest known generation + 1. */
  generation?: number;
  cwd?: string;
  title?: string;
  canvasId?: string;
}

export interface ImportGenerationResult {
  sessionId: string;
  generation: number;
  providerSessionId?: string;
  reused?: boolean;
  divergence?: DivergenceFact | null;
}

/** The explicit recheck applies the writer tri-state: idle → owned, proven
 *  holder → source-busy, unprovable → unverified. `force` is legal only for
 *  an `unverified` lock and records `user-override` (#42). */
export interface RecheckInput {
  force?: boolean;
}

export interface RecheckResult {
  sessionId: string;
  providerSessionId?: string;
  lease: Lease;
  lockReason: LockReason | null;
  liveness?: 'live' | 'unknown' | 'none';
  holders?: unknown[];
  divergence?: DivergenceFact | null;
}

/** The other divergence exit: advance the baseline to the source's current
 *  leaf and continue the current DSH session (#42). */
export interface IgnoreExternalTurnsResult {
  sessionId: string;
  providerSessionId?: string;
  divergence: null;
  leaf?: string;
}

export interface SourceDescriptor {
  provider: string;
  providerSessionId: string;
  /** The host emits `null` when the transcript does not carry the fact. */
  title?: string | null;
  cwd?: string | null;
  updatedAt?: string | null;
  liveness: 'live' | 'unknown' | 'none';
}

/** What a provider session's import already looks like in the host registry
 *  (#41). `ready` means a finished generation; the other states are a
 *  recoverable in-flight import that a retry resumes from its last step. */
export type ImportedSourceState = 'reserved' | 'created' | 'attached' | 'ready';

/** One scanned provider session (#41). Turn-level facts come from the same
 *  transcript parse the import seeds, so the dialog never re-parses JSONL. */
export interface ExternalSessionEntry extends SourceDescriptor {
  /** Importable turns after the synthetic-row filter. */
  turnCount: number;
  /** Non-empty lines the parser could not decode; the rest still imported. */
  skippedLines: number;
  /** The provider-level parent inferred from the resume/fork chain. */
  parentProviderSessionId: string | null;
  importedSessionId: string | null;
  importState: ImportedSourceState | null;
  generation: number | null;
}

export interface ScanExternalSessionsInput {
  provider?: string;
  /** Required when `includeUpstream` is true. */
  providerSessionId?: string;
  includeUpstream?: boolean;
}

export interface ExternalSessionScan {
  provider: string;
  sessions: ExternalSessionEntry[];
  /** Provider files that could not be read or parsed; they are omitted from
   *  `sessions` rather than failing the whole scan. */
  skippedSessions: number;
  /** Present when `includeUpstream` was requested: ancestors root-first,
   *  stopping at the root or an already-imported session. */
  upstream?: ExternalSessionEntry[];
  /** True when the walk stopped because a parent transcript was missing or a
   *  resume cycle was hit, so `upstream` is not the whole chain. */
  upstreamTruncated?: boolean;
}

/** An explicit "make home": the old home becomes a read-only link. */
export interface MigrateHomeResult {
  sessionId: string;
  canvasId: string | null;
  previous: string | null;
}

/** The in-place conversion of one session into canvas compiled context (#44).
 *  The host writes the fact, releases the runtime, clears the home and leaves
 *  the DSH session as the retained source. */
export interface ConvertSessionResult {
  sessionId: string;
  converted: { canvasId: string };
  lease: Lease;
  homeCanvasId: string | null;
  /** A repeat answers the recorded conversion instead of writing again. */
  reused?: boolean;
}

/** Canvas teardown: commented sessions keep their records (the session
 *  survives), but their `homeCanvasId` is cleared. */
export interface ReleaseCanvasResult {
  canvasId: string;
  released: string[];
  unbound?: string[];
}

/** Sidebar binding (#43): bind an existing DSH session to a canvas. Nothing is
 *  created or seeded; a repeat answers the existing home so the caller can
 *  follow it. */
export interface BindToCanvasResult {
  sessionId: string;
  /** The canvas the caller should show: the requested canvas, or the existing
   *  home when the session already belongs elsewhere. */
  canvasId: string | null;
  homeCanvasId: string | null;
  reused: boolean;
}

export interface SessionProvider {
  readonly provider: string;
  /** Static per provider; a session may narrow it in its snapshot. */
  capabilities(sessionId?: string): SessionCapabilities;

  create(input: NewSessionInput): Promise<{ sessionId: string; warning?: string }>;
  read(sessionId: string): Promise<SessionSnapshot>;
  events(sessionId: string, since?: number): AsyncIterable<ClientEvent>;
  send(sessionId: string, input: TurnInput): Promise<{ turnId: string }>;
  cancelTurn(sessionId: string, turnId: string): Promise<void>;
  fork(sessionId: string, cut: TurnCut, input?: ForkInput): Promise<ForkResult>;
  previewRewind(sessionId: string, turnId: string): Promise<RewindPreview>;
  applyRewind(sessionId: string, turnId: string, input: RewindInput): Promise<RewindResult>;
  /** The host's composed redo recipe (#37): fork/empty child + source rewind,
   *  with the two dry-runs, the partial record and the stale marker. */
  previewRedo(sessionId: string, turnId: string): Promise<RedoPreview>;
  redo(sessionId: string, input: RedoInput): Promise<RedoResult>;
  reconfigureBlankSession(sessionId: string, input: BlankReconfigureInput): Promise<BlankReconfigureResult>;
  discardBlankSession(sessionId: string): Promise<void>;
  dispatchSubagent(sessionId: string, input: SubagentDispatchInput): Promise<{ runId: string }>;
  /** Stop a running subagent. The dispatch turn itself is cancelled through
   *  `cancelTurn`; this only settles the run record. */
  cancelSubagent(sessionId: string, runId: string): Promise<void>;
  importSession(input: ImportSessionInput): Promise<{ sessionId: string; generation: number; reused?: boolean }>;
  releaseRuntime(sessionId: string): Promise<void>;
  /** Convert one session in place (#44). The host refuses a running turn and
   *  accepts a locked source: conversion is a canvas operation, not a write to
   *  the provider. */
  convertSession(sessionId: string, canvasId: string): Promise<ConvertSessionResult>;

  // ── import recovery (#42) ──
  /** The divergence exit that opens the next generation; the old session is
   *  retained. The host enforces divergence/conversion. */
  importGeneration?(input: ImportGenerationInput): Promise<ImportGenerationResult>;
  /** Explicitly re-check the source's writer and apply the tri-state. */
  recheckAndTakeOver?(sessionId: string, input?: RecheckInput): Promise<RecheckResult>;
  /** Explicitly ignore the external turns: advance the baseline and continue
   *  the current DSH session. */
  ignoreExternalTurns?(sessionId: string): Promise<IgnoreExternalTurnsResult>;

  setModel?(sessionId: string, model: string): Promise<void>;
  setPermissionMode?(sessionId: string, mode: string): Promise<void>;
  /** The model group the frame's provider advertises. The canvas filters to
   *  one provider; the native DSH view keeps its global picker. */
  listModels?(provider: string): Promise<ModelOption[]>;
  acquireLease?(sessionId: string, lease: Lease): Promise<{ lease: Lease }>;
  discoverSources?(): Promise<SourceDescriptor[]>;

  // ── canvas placement (#39) ──
  /** Explicitly make `canvasId` the home (or clear it with `null`). The host
   *  validates the lease, lock and running turn; the previous home becomes a
   *  read-only link. */
  migrateHome?(sessionId: string, canvasId: string | null): Promise<MigrateHomeResult>;
  /** A canvas is being deleted: sessions stay alive with `homeCanvasId: null`. */
  releaseCanvas?(canvasId: string): Promise<ReleaseCanvasResult>;
  /** Sidebar binding (#43): bind an existing DSH session to `canvasId` without
   *  creating or seeding anything; a repeat opens the existing home. */
  bindToCanvas?(sessionId: string, canvasId: string, provider?: string | null): Promise<BindToCanvasResult>;

  // ── canvas navigation and registry lifecycle (#46) ──
  /** Resolve the DSH session behind a frame so the canvas can open it in the
   *  native view. A missing registry record answers `state: 'unregistered'`;
   *  this never reads or seeds provider content. */
  openSession?(sessionId: string): Promise<OpenSessionResult>;
  /** The only metadata deletion: an explicit user action on an orphaned or
   *  tombstoned session. It never touches the DSH log. */
  forgetSession?(sessionId: string): Promise<boolean>;
}

/** The host's answer to `openSession` (#46). `providerSessionId` and
 *  `generation` let an orphaned frame name its re-import source. */
export interface OpenSessionResult {
  sessionId: string;
  provider: string | null;
  homeCanvasId: string | null;
  state: string | null;
  providerSessionId?: string | null;
  generation?: number | null;
}

/** The host-side contract per provider: the provider surface plus the
 *  normalization, anchor and serialization hooks the host owns. */
export interface SessionDriver extends SessionProvider {
  /** Normalize one raw provider event; `null` means "not in the vocabulary". */
  normalizeEvent(sessionId: string, raw: unknown): ClientEvent | null;
  /** Persist the two per-turn anchors through the host's link ledger. */
  saveAnchor(sessionId: string, turnId: string, anchor: TurnAnchor): Promise<void>;
  loadAnchor(sessionId: string, turnId: string): Promise<TurnAnchor | undefined>;
  /** All writes for one session go through here, in order. */
  serialize<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
}
