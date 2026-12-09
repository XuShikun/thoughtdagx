// The same-session branch return through a subagent (#47, ADR 0008).
//
// A branch that references an owned agent session and would otherwise inject
// back into that session is dispatched instead. The dispatch turn is a normal
// user turn: this driver does not create or send it. The canvas pre-fills the
// turn with a branch reference and the person sends it; this driver owns the
// run the turn starts.
//
// Facts the driver owns:
//   - one active run per session (`running`/`approval`); a second dispatch
//     answers `turn-in-progress`. Different sessions run in parallel;
//   - a run holds the session runtime for its whole life. The native path
//     shares the parent runtime (no extra slot); the host-fork fallback
//     acquires its own runtime key, so it occupies one slot (ADR 0011);
//   - the default timeout is 30 minutes. On expiry the run is `timeout`; a
//     user cancel is `cancelled`; both are terminal;
//   - retry is a new dispatch turn, so it is a new run. The old record stays;
//   - a host restart reconciles every active run to `interrupted` so a badge
//     never stays "running".
//
// The driver is provider-agnostic. `native` and `fallback` are injected
// runners; the host supplies whichever adapters it has. With neither, the
// action is `unsupported` and the capability stays false, exactly like the
// redo driver's injected rewind primitive.

import { randomUUID } from 'node:crypto'
import { SessionError, asSessionError, messageOf } from './contract.js'

export const DEFAULT_SUBAGENT_TIMEOUT_MS = 30 * 60 * 1000
export const ACTIVE_SUBAGENT_STATUSES = Object.freeze(['running', 'approval'])
const ACTIVE = new Set(ACTIVE_SUBAGENT_STATUSES)
/** The runner may only report a terminal status. A record can never settle
 *  back into `running`/`approval`, and an unknown string is not a status. */
export const TERMINAL_SUBAGENT_STATUSES = Object.freeze([
  'completed',
  'empty',
  'failed',
  'permission',
  'cancelled',
  'timeout',
  'interrupted',
])
const TERMINAL = new Set(TERMINAL_SUBAGENT_STATUSES)
const LIFECYCLE_END = new Set(['converted', 'tombstone', 'orphaned', 'unregistered', 'unavailable'])

export const isActiveSubagentStatus = (status) => ACTIVE.has(status)

/** The read-only canvas tool the subagent uses to load the branch. The name
 *  is part of the dispatch instruction's semantics and of the tool contract. */
export const CANVAS_BRANCH_TOOL = 'get_canvas_branch'

/** A run is empty when the runner produced no report. An explicit terminal
 *  status from the runner wins; an active or unknown string is ignored, so the
 *  closed vocabulary cannot be widened at runtime. */
function settleStatus(explicit, result) {
  if (typeof explicit === 'string' && TERMINAL.has(explicit)) return explicit
  if (typeof result === 'string' && result.trim() !== '') return 'completed'
  return 'empty'
}

/** A runner failure is classified into the closed run vocabulary. Permission
 *  denials are a distinct terminal state because the person needs to see the
 *  approval record rather than a generic failure. */
function classifyError(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const text = `${code} ${messageOf(error)}`.toLowerCase()
  if (code === 'permission' || code === 'permission-denied' || text.includes('permission denied')) {
    return 'permission'
  }
  return 'failed'
}

/**
 * @param {object} options
 * @param {object} options.registry - the host registry; needs
 *   `recordSubagentRun(sessionId, record)`, `get(sessionId)` and `records()`.
 * @param {object} options.runtimes - the runtime manager (`hold`/`unhold`/
 *   `acquire`/`release`). Required: a running subagent must keep its runtime.
 * @param {(sessionId: string) => string|null} [options.leaseOf]
 * @param {(sessionId: string) => string|null} [options.stateOf]
 * @param {(sessionId: string) => Promise<object|null>|object|null} [options.divergenceOf]
 *   - the shared #42 check; awaited, like the send/fork drivers.
 * @param {object|Function|null} [options.native] - the provider's native Agent
 *   runner: `{ available?: boolean, run(ctx) }` or a function.
 * @param {object|Function|null} [options.fallback] - the host-fork runner with
 *   the same shape; it gets its own runtime key.
 * @param {(ctx: object) => Promise<string|null>} [options.resolvePayload] -
 *   the read-only canvas tool's data source. It receives the run and the
 *   branch id; by default the tool returns the payload sent with the dispatch.
 *   The payload is never carried by the dispatch turn.
 * @param {() => number} [options.clock]
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.setTimer]
 * @param {Function} [options.clearTimer]
 * @param {() => string} [options.newId]
 * @param {(sessionId: string) => void} [options.onChange] - a run changed;
 *   the host broadcasts a payload-free refresh.
 * @param {object} [options.logger]
 */
export function createSubagentDriver({
  registry,
  runtimes,
  leaseOf = () => null,
  stateOf = () => null,
  divergenceOf = () => null,
  native = null,
  fallback = null,
  resolvePayload = null,
  clock = Date.now,
  timeoutMs = DEFAULT_SUBAGENT_TIMEOUT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  newId = () => `run-${randomUUID()}`,
  onChange = () => {},
  logger = console,
} = {}) {
  if (!registry) {
    throw new TypeError('createSubagentDriver needs a registry')
  }
  if (!runtimes || typeof runtimes.hold !== 'function') {
    throw new TypeError('createSubagentDriver needs a runtime manager')
  }

  /** runId -> record. The registry is durable; this map is the live view. */
  const runs = new Map()
  /** sessionId -> runId of the one active run. */
  const active = new Map()
  /** runId -> timer handle. */
  const timers = new Map()
  /** runId -> the hold token (and the runtime key for a fallback). */
  const holds = new Map()

  const nativeRunner = runnerOf(native)
  const fallbackRunner = runnerOf(fallback)

  function runnerOf(candidate) {
    if (!candidate) return null
    if (typeof candidate === 'function') return { available: true, run: candidate }
    if (typeof candidate.run === 'function') {
      return {
        available: candidate.available !== false,
        run: candidate.run,
        // Keep the adapter's stop hook so a timeout or a user cancel can ask
        // the subagent process to stop, not just mark the record terminal.
        ...(typeof candidate.cancel === 'function' ? { cancel: candidate.cancel.bind(candidate) } : {}),
      }
    }
    return null
  }

  const available = () => Boolean(nativeRunner?.available || fallbackRunner?.available)

  function recordOf(runId) {
    return runs.get(runId) ?? null
  }

  function runsOf(sessionId) {
    return [...runs.values()]
      .filter((record) => record.parentSessionId === sessionId)
      .sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0))
  }

  function activeRunOf(sessionId) {
    const runId = active.get(sessionId)
    return runId ? recordOf(runId) : null
  }

  function persist(record) {
    // A legacy/in-memory registry may not keep the run ledger; the live map
    // still serves the session. The real host registry implements this.
    if (typeof registry.recordSubagentRun !== 'function') return Promise.resolve()
    return Promise.resolve(registry.recordSubagentRun(record.parentSessionId, { ...record }))
      .catch((error) => {
        logger.warn?.(`[subagent] could not persist ${record.runId}: ${messageOf(error)}`)
      })
  }

  function notify(sessionId) {
    try {
      onChange(sessionId)
    } catch (error) {
      logger.warn?.(`[subagent] refresh broadcast failed: ${messageOf(error)}`)
    }
  }

  function releaseHold(record) {
    const hold = holds.get(record.runId)
    if (!hold) return
    holds.delete(record.runId)
    try {
      runtimes.unhold(hold.key, hold.token)
      // The host fork runs under the parent agent's subagent tree; releasing
      // the parent mid-run would drain it, so the fallback holds both.
      if (hold.parent) runtimes.unhold(hold.parent, hold.token)
      // The fallback owns a runtime slot of its own; a native run only holds
      // the parent session's runtime, which stays available for the next turn.
      if (hold.own) runtimes.release(hold.key, 'subagent')
    } catch (error) {
      logger.warn?.(`[subagent] could not release ${hold.key}: ${messageOf(error)}`)
    }
  }

  function clearRunTimer(runId) {
    const timer = timers.get(runId)
    if (timer === undefined) return
    timers.delete(runId)
    try { clearTimer(timer) } catch { /* an already-cleared timer */ }
  }

  /** Finish one run exactly once. The first terminal status wins; a late
   *  runner answer after a timeout/cancel is ignored. */
  function finish(runId, status, patch = {}) {
    const record = recordOf(runId)
    if (!record || !isActiveSubagentStatus(record.status)) return record
    clearRunTimer(runId)
    if (active.get(record.parentSessionId) === runId) active.delete(record.parentSessionId)
    const next = {
      ...record,
      status,
      endedAt: clock(),
      ...(patch.result !== undefined ? { result: patch.result } : {}),
      ...(patch.usage !== undefined ? { usage: patch.usage } : {}),
      ...(patch.sidechainPath !== undefined ? { sidechainPath: patch.sidechainPath } : {}),
      ...(patch.providerAgentId !== undefined ? { providerAgentId: patch.providerAgentId } : {}),
      ...(patch.toolUseId !== undefined ? { toolUseId: patch.toolUseId } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
    }
    runs.set(runId, next)
    releaseHold(next)
    void persist(next)
    notify(next.parentSessionId)
    return next
  }

  function start(runId, record, runner, mode, payload) {
    const timeout = setTimer(() => {
      try {
        runner.cancel?.({ runId, reason: 'timeout' })
      } catch { /* best effort */ }
      finish(runId, 'timeout', { error: `the subagent exceeded the ${Math.round(timeoutMs / 60000)} minute limit` })
    }, timeoutMs)
    timers.set(runId, timeout)
    // `unref` so a pending run never keeps the host process alive on its own.
    timeout?.unref?.()

    // The adapter reads the branch through this function, like a tool call:
    // the injected resolver wins (a host store or an external source), and the
    // payload sent with the dispatch is the default. The payload is never on
    // the dispatch turn or the persisted record (ADR 0008).
    const payloadOf = resolvePayload
      ? async () => resolvePayload({
        runId,
        sessionId: record.parentSessionId,
        sourceBranchNodeId: record.sourceBranchNodeId,
        dispatchTurnId: record.dispatchTurnId,
        payload,
      })
      : async () => payload ?? null

    Promise.resolve()
      .then(() => runner.run({
        runId,
        sessionId: record.parentSessionId,
        dispatchTurnId: record.dispatchTurnId,
        input: record.input,
        mode,
        // The adapter must start the spawned subagent with these semantics
        // (ADR 0008): it is a zero-context agent, its canvas access is
        // read-only, and its own Agent tool is off so it cannot recurse. The
        // parent dispatch turn is the one that calls the Agent tool.
        agent: {
          zeroContext: true,
          readOnlyCanvas: true,
          canvasBranchTool: CANVAS_BRANCH_TOOL,
          allowAgentTool: false,
        },
        payload,
        resolvePayload: payloadOf,
      }))
      .then((answer) => {
        const status = settleStatus(answer?.status, answer?.result)
        finish(runId, status, {
          result: answer?.result ?? null,
          usage: answer?.usage ?? null,
          sidechainPath: answer?.sidechainPath ?? null,
          providerAgentId: answer?.providerAgentId ?? null,
          toolUseId: answer?.toolUseId ?? null,
          ...(status === 'failed' || status === 'permission' ? { error: answer?.error ?? null } : {}),
        })
      })
      .catch((error) => {
        const status = classifyError(error)
        finish(runId, status, { error: messageOf(error) })
      })
  }

  /** Dispatch one run for a branch. The dispatch turn is the caller's: this
   *  only starts the run and returns its id. */
  async function dispatchSubagent(sessionId, input = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new SessionError('bad-request', 'dispatchSubagent needs a session id', { sessionId })
    }
    if (typeof input.sourceBranchNodeId !== 'string' || input.sourceBranchNodeId === '') {
      throw new SessionError('bad-request', 'dispatchSubagent needs a source branch node', { sessionId })
    }
    if (leaseOf(sessionId) === 'observed') {
      throw new SessionError('lease-conflict', `session ${sessionId} is observed; a subagent needs an owned session`, {
        sessionId,
      })
    }
    const state = stateOf(sessionId)
    if (LIFECYCLE_END.has(state)) {
      throw new SessionError('invalid-state', `session ${sessionId} is ${state}; it cannot dispatch a subagent`, {
        sessionId,
        reason: 'not-live',
        state,
      })
    }
    const divergence = await divergenceOf(sessionId)
    if (divergence) {
      throw new SessionError('divergence', `session ${sessionId} moved past its import baseline`, {
        sessionId,
        ...divergence,
      })
    }
    // A reload can replay the dispatch of a turn the host already started.
    // The dispatch turn is the idempotency key: a retry is a new turn, so it
    // starts a new run; the same turn never starts a second one.
    if (typeof input.dispatchTurnId === 'string' && input.dispatchTurnId !== '') {
      const replay = runsOf(sessionId).find((record) => record.dispatchTurnId === input.dispatchTurnId)
      if (replay) return { runId: replay.runId, mode: replay.mode }
    }
    const current = activeRunOf(sessionId)
    if (current) {
      throw new SessionError('turn-in-progress', `session ${sessionId} already has an active subagent run`, {
        sessionId,
        runId: current.runId,
      })
    }
    if (!available()) {
      throw new SessionError('unsupported', 'this host has no subagent runner', { action: 'dispatchSubagent' })
    }

    const useNative = Boolean(nativeRunner?.available)
    const runner = useNative ? nativeRunner : fallbackRunner
    const runId = newId()
    // The branch payload is a dispatch argument, not a run fact: keep it off
    // the persisted record so every snapshot read stays small.
    const { payload = null, ...turnInput } = input
    const record = {
      runId,
      parentSessionId: sessionId,
      sourceBranchNodeId: input.sourceBranchNodeId,
      providerAgentId: null,
      toolUseId: null,
      dispatchTurnId: typeof input.dispatchTurnId === 'string' ? input.dispatchTurnId : null,
      status: 'running',
      startedAt: clock(),
      endedAt: null,
      result: null,
      usage: null,
      sidechainPath: null,
      error: null,
      mode: useNative ? 'native' : 'fallback',
      input: turnInput,
    }
    runs.set(runId, record)
    active.set(sessionId, runId)
    const token = `subagent:${runId}`
    if (useNative) {
      // The native Agent tool shares the parent session's process: hold it so
      // the idle sweep cannot release it mid-run, but take no extra slot.
      holds.set(runId, { key: sessionId, token, own: false })
      try { runtimes.hold(sessionId, token) } catch { /* no live runtime yet */ }
    } else {
      // The host-fork fallback runs its own process, so it takes a slot. The
      // runtime key is unique to this run and names no DSH session, so the
      // manager reserves the slot instead of starting a runtime for it. The
      // parent runtime is held too: the host fork belongs to the parent
      // agent's subagent tree and a release would drain it.
      const key = `${sessionId}:subagent:${runId}`
      holds.set(runId, { key, token, own: true, parent: sessionId })
      // Hold the parent before taking the slot. If the acquire queues, an idle
      // sweep or an eviction in that window could release the parent runtime;
      // the later hold would then silently no-op on a missing entry.
      runtimes.hold(sessionId, token)
      try {
        await runtimes.acquire(key, { reserve: true })
        runtimes.hold(key, token)
      } catch (error) {
        // A failed start is the run's failure, not the dispatch's: the caller
        // already has a run id and the Agent card shows the reason.
        finish(runId, 'failed', { error: messageOf(error) })
        void persist(recordOf(runId) ?? record)
        throw asSessionError(error)
      }
    }
    void persist(record)
    notify(sessionId)
    start(runId, record, runner, useNative ? 'native' : 'fallback', payload)
    return { runId, mode: useNative ? 'native' : 'fallback' }
  }

  /** An approval raised inside the subagent keeps the run active. The answer
   *  itself is the session composer's; this only mirrors the state. */
  function markApproval(sessionId, runId) {
    const record = recordOf(runId)
    if (!record || record.parentSessionId !== sessionId || record.status !== 'running') return record
    const next = { ...record, status: 'approval' }
    runs.set(runId, next)
    void persist(next)
    notify(sessionId)
    return next
  }

  function clearApproval(sessionId, runId) {
    const record = recordOf(runId)
    if (!record || record.parentSessionId !== sessionId || record.status !== 'approval') return record
    const next = { ...record, status: 'running' }
    runs.set(runId, next)
    void persist(next)
    notify(sessionId)
    return next
  }

  /** The person cancelled the dispatch turn. The runner is asked to stop;
   *  the record is terminal even if the runner never answers. */
  function cancelSubagent(sessionId, runId) {
    const record = recordOf(runId)
    if (!record || record.parentSessionId !== sessionId) {
      throw new SessionError('not-found', `no such subagent run: ${runId}`, { sessionId, runId })
    }
    if (!isActiveSubagentStatus(record.status)) return record
    const runner = record.mode === 'fallback' ? fallbackRunner : nativeRunner
    try { runner?.cancel?.({ runId, reason: 'user' }) } catch { /* best effort */ }
    return finish(runId, 'cancelled', { error: 'cancelled by the user' })
  }

  /** The dispatch turn was cancelled (or released): settle the run it started.
   *  A turn with no active run is not an error — the turn may have finished
   *  before the cancel arrived. */
  function cancelRunForTurn(sessionId, turnId) {
    if (typeof turnId !== 'string' || turnId === '') return null
    const record = runsOf(sessionId).find(
      (candidate) => candidate.dispatchTurnId === turnId && isActiveSubagentStatus(candidate.status),
    )
    return record ? cancelSubagent(sessionId, record.runId) : null
  }

  /** Host restart: every active run becomes `interrupted`. The dispatch turn
   *  is the record's anchor; a retry is a new turn. */
  async function reconcile() {
    const seen = new Set()
    for (const { sessionId, record } of typeof registry.records === 'function' ? registry.records() : []) {
      for (const entry of record?.subagentRuns ?? []) {
        if (seen.has(entry.runId)) continue
        seen.add(entry.runId)
        const loaded = { ...entry, parentSessionId: entry.parentSessionId ?? sessionId }
        if (isActiveSubagentStatus(loaded.status)) {
          const next = {
            ...loaded,
            status: 'interrupted',
            endedAt: clock(),
            error: loaded.error ?? 'the host restarted before the run settled',
          }
          runs.set(next.runId, next)
          await persist(next)
          notify(next.parentSessionId)
        } else {
          runs.set(loaded.runId, loaded)
        }
      }
    }
    active.clear()
    return [...runs.values()].filter((record) => record.status === 'interrupted').map((record) => record.runId)
  }

  return {
    provider: 'claude',
    /** The action is usable when either runner is configured. */
    capabilities: () => ({ nativeSubagent: available() }),
    dispatchSubagent,
    markApproval,
    clearApproval,
    cancelSubagent,
    cancelRunForTurn,
    reconcile,
    /** Read by the projection: the session's runs, oldest first. */
    runsOf,
    activeRunOf,
    available,
    timeoutMs,
  }
}
