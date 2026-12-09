// The host half of the SessionProvider/SessionDriver contract (ADR 0002).
//
// This file is the JavaScript twin of src/lib/unified/contract.ts: the client
// bundle cannot import it (it must stay free of the host), so the two lists
// are asserted equal by the S1/S2 tests. Keep them in the same order.

export const CAPABILITIES = Object.freeze([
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
])

export const SESSION_ACTIONS = Object.freeze([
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
])

export const BRIDGE_ACTIONS = Object.freeze([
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
])

export const ERROR_CODES = Object.freeze([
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
  // and answers `home-conflict` instead; the retry stays for a future atomic
  // backend. Import duplicates are idempotent success (`reused: true`).
  'conflict',
  'source-unreadable',
  'source-busy',
  'unverified',
  'unsupported-sdk-version',
  'not-found',
  'bad-request',
  'unauthorized-host',
  'internal',
])

/**
 * A set-aside registry refuses writes until the canvas is re-imported. The
 * canvas degrades read-only; nothing is overwritten (ADR 0005).
 */
export function registrySetAside() {
  return new SessionError('invalid-state', 'the session registry is set aside; re-import is required', {
    reason: 'unregistered',
  })
}

/**
 * The frame/session display state derived from a registry record. It is the
 * host-side reading of the state vocabulary in ADR 0005; `null` means no
 * record, and a set-aside registry reports `unregistered` above this. A homed
 * orphan reports `tombstone` (its frame), while the record keeps the separate
 * `orphaned` fact for `get`.
 */
export function sessionState(record) {
  if (!record) return null
  if (record.tombstone) return 'tombstone'
  if (record.orphaned) return 'orphaned'
  // Conversion is final and outranks the lease states: a converted session is
  // retained as the source but is no longer a live conversation (#44).
  if (record.converted) return 'converted'
  if (record.divergence) return 'divergence'
  if (record.lease === 'observed') return record.lockReason ? 'locked' : 'observed'
  return 'owned'
}

/**
 * The provider source of a session record. Old records may carry the provider
 * facts only under `importSource`; the top-level fields win. `providerSessionId`
 * is null when the record is not an import.
 */
export function importSourceOf(record) {
  if (!record) return null
  const providerSessionId = record.providerSessionId ?? record.importSource?.providerSessionId ?? null
  return {
    provider: record.provider ?? record.importSource?.provider ?? null,
    providerSessionId: typeof providerSessionId === 'string' && providerSessionId !== ''
      ? providerSessionId
      : null,
    cwd: record.importSource?.cwd ?? undefined,
  }
}

/** Reasons carried in `SessionError.detail.reason` under `invalid-state`. */
export const INVALID_STATE_REASONS = Object.freeze([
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
])

const ERROR_SET = new Set(ERROR_CODES)

/** Which declared capability gates each optional action. A driver that
 *  implements the method but does not declare the capability still answers
 *  `unsupported`: capabilities are the contract, the method is the wiring. */
export const ACTION_CAPABILITY = Object.freeze({
  fork: 'forkAnchors',
  previewRewind: 'rewindFiles',
  applyRewind: 'rewindFiles',
  // Redo is the composed recipe over fork + rewind; without the file primitive
  // it answers `unsupported` rather than silently forking without a rewind.
  previewRedo: 'rewindFiles',
  redo: 'rewindFiles',
  reconfigureBlankSession: 'blankReconfigure',
  discardBlankSession: 'blankDiscard',
  dispatchSubagent: 'nativeSubagent',
  cancelSubagent: 'nativeSubagent',
  setModel: 'modelSwitch',
  setPermissionMode: 'permissionSwitch',
  acquireLease: 'leaseAdopt',
  discoverSources: 'externalSessionDiscovery',
})

/**
 * The host-side driver contract, one per provider (ADR 0002). It is the
 * provider surface plus the three hooks the host owns:
 *   - normalizeEvent(sessionId, raw) → a ClientEvent, or null when the raw
 *     provider event is outside the client vocabulary (provider payloads
 *     belong in `raw`, never in a new event type);
 *   - saveAnchor/loadAnchor(sessionId, turnId, anchor) → the link ledger's
 *     rewind (user-message uuid) and fork (last chain entry) anchors;
 *   - serialize(sessionId, task) → every write to one session runs in order
 *     (createSessionQueue below), while different sessions run concurrently.
 *
 * The provider surface is required for the core actions; the optional actions
 * mirror `SessionProvider` (a missing method answers `unsupported`, and an
 * undeclared capability gates it even when the method exists).
 *
 * @typedef {object} SessionDriver
 * @property {string} provider
 * @property {(sessionId?: string) => object} capabilities
 * @property {(input: object) => Promise<{ sessionId: string, warning?: string }>} create
 * @property {(sessionId: string) => Promise<object>} read
 * @property {(sessionId: string, since?: number) => AsyncIterable<object>} events
 * @property {(sessionId: string, input: object) => Promise<{ turnId: string }>} send
 * @property {(sessionId: string, turnId: string) => Promise<void>} cancelTurn
 * @property {(sessionId: string, cut: object, input?: object) => Promise<{ sessionId: string, link?: 'linked' | 'unlinked', warning?: string }>} fork
 * @property {(sessionId: string, turnId: string) => Promise<object>} previewRewind
 * @property {(sessionId: string, turnId: string, input: { token: string, acknowledgeWriter?: boolean }) => Promise<object>} applyRewind
 * @property {(sessionId: string, turnId: string) => Promise<object>} previewRedo
 * @property {(sessionId: string, input: object) => Promise<object>} redo
 * @property {(sessionId: string, input: object) => Promise<{ sessionId: string, warning?: string }>} reconfigureBlankSession
 * @property {(sessionId: string) => Promise<void>} discardBlankSession
 * @property {(sessionId: string, input: object) => Promise<{ runId: string }>} dispatchSubagent
 * @property {(sessionId: string, runId: string) => Promise<void>} cancelSubagent
 * @property {(input: object) => Promise<{ sessionId: string, generation: number, providerSessionId: string, reused: boolean }>} importSession
 * @property {(sessionId: string) => Promise<void>} releaseRuntime
 * @property {(sessionId: string, model: string) => Promise<void>} [setModel]
 * @property {(sessionId: string, mode: string) => Promise<void>} [setPermissionMode]
 * @property {(sessionId: string, lease: string) => Promise<{ lease: string }>} [acquireLease]
 * @property {() => Promise<object[]>} [discoverSources]
 * @property {(sessionId: string, raw: unknown) => object | null} normalizeEvent
 * @property {(sessionId: string, turnId: string, anchor: object) => Promise<void>} saveAnchor
 * @property {(sessionId: string, turnId: string) => Promise<object | undefined>} loadAnchor
 * @property {(sessionId: string, task: () => Promise<any>) => Promise<any>} serialize
 */

/** The one carrier of a contract failure. `detail` is for diagnostics; the
 *  `code` is the stable part callers branch on. */
export class SessionError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = 'SessionError'
    this.code = code
    this.detail = detail
  }
}

export function isSessionError(error) {
  return error instanceof SessionError
}

/** The human-readable half of anything thrown; the code arrives separately
 *  through `asSessionError`. */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

export function unsupported(action, message = `unsupported action: ${action}`) {
  return new SessionError('unsupported', message, { action })
}

/** Coerce anything thrown into the closed vocabulary. An error that already
 *  names one of our codes (a fake registry, a driver) keeps it. */
export function asSessionError(error) {
  if (error instanceof SessionError) return error
  const code = typeof error?.code === 'string' && ERROR_SET.has(error.code) ? error.code : 'internal'
  const message = error instanceof Error ? error.message : String(error)
  return new SessionError(code, message)
}

const STATUS_BY_CODE = Object.freeze({
  'bad-request': 400,
  'not-found': 404,
  'unauthorized-host': 403,
  'unsupported': 501,
  'unsupported-sdk-version': 501,
  'internal': 500,
  'workspace-unregistered': 422,
  'source-unreadable': 422,
  'lease-conflict': 409,
  'turn-in-progress': 409,
  'invalid-state': 409,
  'unlinked-session': 409,
  'home-conflict': 409,
  'conflict': 409,
  'divergence': 409,
  'cwd-busy': 409,
  'cwd-changed': 409,
  'inherited-no-checkpoint': 409,
  'partial': 409,
  'source-busy': 409,
  'unverified': 409,
})

export function statusForError(error) {
  const normalized = asSessionError(error)
  return STATUS_BY_CODE[normalized.code] ?? 500
}

/** Same-session writes queue here, in order; different sessions do not wait.
 *  A driver owns one queue and routes every mutating call through it. */
export function createSessionQueue() {
  const tails = new Map()
  return function serialize(sessionId, task) {
    const previous = tails.get(sessionId) ?? Promise.resolve()
    const run = previous.then(() => task(), () => task())
    const settled = run.then(() => {}, () => {})
    tails.set(sessionId, settled)
    settled.then(() => {
      if (tails.get(sessionId) === settled) tails.delete(sessionId)
    })
    return run
  }
}
