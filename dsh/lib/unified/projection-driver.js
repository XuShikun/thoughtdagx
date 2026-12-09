// The DSH session driver's read half: snapshot + event stream (#29).
//
// The blank driver (#28) owns create/reconfigure/discard; this driver owns
// `read` and `events`, so the canvas can project one session into one frame.
// It is assembled in index.js with the blank driver into the production
// `claude` driver; S2 exercises it over a fake host with real DSH row shapes.
//
// Two rules live here rather than in the projection:
//   - a session whose DSH log is gone is a tombstone, and a set-aside registry
//     is `unregistered`; neither invents an empty live session;
//   - `events(sessionId, since)` replays the durable log above `since` and then
//     follows live rows. The client's revision gate makes a replay/live race
//     idempotent, so this side does not need a second dedupe.

import { SessionError, asSessionError } from './contract.js'
import { DshEventNormalizer, projectDshEvents } from './session-projection.js'

const LIFECYCLE_STATUS = new Set(['tombstone', 'unregistered', 'archived', 'converted', 'orphaned'])

/**
 * @param {object} options
 * @param {object} options.host - DSH adapter:
 *   sessionFacts(sessionId) -> object | null,
 *   events(sessionId) -> object[] | null,
 *   subscribeEvents(sessionId, onEvent) -> unsubscribe (optional).
 * @param {string} [options.provider]
 * @param {object} [options.capabilities] - declared optional surface.
 * @param {(sessionId: string) => string|null} [options.stateOf] - registry state.
 * @param {() => string} [options.registryStatus] - 'ok' | 'unregistered'.
 * @param {(sessionId: string) => string|null} [options.leaseOf]
 * @param {(sessionId: string) => string|null} [options.linkOf]
 * @param {(sessionId: string) => string|null} [options.runtimeOf] - the
 *   lifecycle fact from the runtime manager; `released` stays off the snapshot
 *   so a session that never started a turn looks blank, not released.
 */
export function createProjectionDriver({
  host,
  provider = 'claude',
  capabilities = {},
  stateOf = () => null,
  registryStatus = () => 'ok',
  leaseOf = () => null,
  linkOf = () => null,
  runtimeOf = () => null,
  // The registry's turn document (rewind/fork anchors and checkpoint owner).
  // Redo and branch gate on it; without it the turns simply carry no anchor.
  anchorOf = () => undefined,
  // The old session's redo facts: the stale marker and the one-account-per-turn
  // redo records (#37).
  staleFromOf = () => null,
  redosOf = () => [],
  // The one canvas that owns the session (#39). Only wired hosts report it; a
  // host without the hook leaves the fact off, which clients read as "this
  // canvas is home" for compatibility with older providers.
  homeCanvasOf = null,
  // The canvas that converted this session in place (#44). The registry fact
  // outlives the cleared home; a converted frame reads as ordinary canvas
  // content, not as a lifecycle error.
  convertedOf = () => null,
  // Registry placement changes are broadcast to every open canvas as a
  // payload-free `home` event; the client re-reads the snapshot (#39).
  subscribeHome = null,
  // Import facts (#42): the lock reason, the recorded divergence, and the
  // source/generation the recovery actions name. They are registry facts, not
  // DSH rows, so the projection reads them only here.
  lockReasonOf = () => null,
  divergenceFactOf = () => null,
  providerSessionIdOf = () => null,
  generationOf = () => null,
  // Approval observations (#46): the hub's pending/resolved records. They are
  // host facts outside the DSH log, merged into the snapshot and signalled on
  // the live stream as a payload-free refresh.
  approvalsOf = () => [],
  subscribeApproval = null,
  // Subagent runs (#47): the registry's run ledger. The snapshot carries the
  // session list plus each dispatch turn's own runs; a change is signalled by
  // the same payload-free refresh as an approval.
  subagentRunsOf = () => [],
  subscribeSubagent = null,
} = {}) {
  if (!host) throw new TypeError('createProjectionDriver needs a host adapter')

  function withHome(snapshot, sessionId) {
    if (typeof homeCanvasOf === 'function') {
      const home = homeCanvasOf(sessionId)
      if (home !== undefined) snapshot.homeCanvasId = home ?? null
    }
    return snapshot
  }

  /** Registry facts that classify a takeover. `locked`/`divergence` are not
   *  DSH lifecycle ends, so they only replace a live status; a tombstone or
   *  converted session keeps its lifecycle answer. */
  function withImportFacts(snapshot, sessionId, state) {
    snapshot.lockReason = lockReasonOf(sessionId) ?? null
    snapshot.divergence = divergenceFactOf(sessionId) ?? null
    const providerSessionId = providerSessionIdOf(sessionId)
    if (typeof providerSessionId === 'string' && providerSessionId !== '') {
      snapshot.providerSessionId = providerSessionId
    }
    const generation = generationOf(sessionId)
    if (Number.isInteger(generation)) snapshot.generation = generation
    const converted = convertedOf(sessionId)
    if (converted && typeof converted.canvasId === 'string' && converted.canvasId !== '') {
      snapshot.convertedCanvasId = converted.canvasId
    }
    if (!LIFECYCLE_STATUS.has(snapshot.status)) {
      if (state === 'divergence') snapshot.status = 'divergence'
      else if (state === 'locked') snapshot.status = 'locked'
    }
    return snapshot
  }

  function lifecycleSnapshot(sessionId, status) {
    return withImportFacts(withHome({
      sessionId,
      provider,
      lease: leaseOf(sessionId) ?? 'owned',
      link: linkOf(sessionId) ?? 'linked',
      status,
      cursor: 0,
      capabilities: {},
      turns: [],
    }, sessionId), sessionId, stateOf(sessionId))
  }

  async function read(sessionId) {
    if (typeof host.sessionFacts !== 'function') {
      throw new SessionError('unsupported', 'this host cannot read sessions', { action: 'read' })
    }
    const facts = await host.sessionFacts(sessionId)
    const events = typeof host.events === 'function' ? await host.events(sessionId) : null
    const state = stateOf(sessionId)
    const registry = registryStatus()

    if (!facts && !events) {
      // No DSH log: the registry alone can say whether the frame is a
      // tombstone or an unregistered corpus. Otherwise the session is simply
      // not there; guessing would turn a typo into an empty frame.
      if (registry === 'unregistered') return lifecycleSnapshot(sessionId, 'unregistered')
      if (state === 'tombstone') return lifecycleSnapshot(sessionId, 'tombstone')
      throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
    }

    const projected = projectDshEvents(events ?? [], {
      ...(facts ?? {}),
      sessionId,
      provider: facts?.provider ?? provider,
      capabilities: facts?.capabilities ?? capabilities,
      lease: facts?.lease ?? leaseOf(sessionId) ?? 'owned',
      link: facts?.link ?? linkOf(sessionId) ?? 'linked',
    }).snapshot

    if (state && LIFECYCLE_STATUS.has(state)) projected.status = state
    if (registry === 'unregistered') projected.status = 'unregistered'
    const runtime = runtimeOf(sessionId)
    if (runtime && runtime !== 'released') projected.runtime = runtime
    // Anchors are host facts, not provider events: the frame needs the
    // checkpoint owner to decide whether a turn is redoable.
    projected.turns = projected.turns.map((turn) => {
      const anchor = anchorOf(sessionId, turn.turnId)
      return anchor ? { ...turn, anchor } : turn
    })
    const staleFrom = staleFromOf(sessionId)
    if (staleFrom) projected.fileStateStaleFromTurnId = staleFrom
    const redos = redosOf(sessionId)
    if (Array.isArray(redos) && redos.length > 0) projected.redos = redos
    // Approvals are host observations, not durable rows: attach each to its
    // turn so a reload shows the same reminder the live stream carried, and
    // keep the pending status ahead of an idle log (#46).
    const approvals = approvalsOf(sessionId)
    if (Array.isArray(approvals) && approvals.length > 0) {
      const byTurn = new Map()
      for (const request of approvals) {
        if (request?.turnId) byTurn.set(request.turnId, request)
      }
      projected.turns = projected.turns.map((turn) => {
        const approval = byTurn.get(turn.turnId)
        return approval ? { ...turn, approval } : turn
      })
      projected.approvals = approvals
      if (!LIFECYCLE_STATUS.has(projected.status)
        && approvals.some((request) => request.decision === undefined)) {
        projected.status = 'approval'
      }
    }
    // A subagent run is anchored to the dispatch turn, but the run ledger is a
    // registry fact: a reloaded canvas still needs it even when the turn is a
    // pending node or already fell out of the durable log.
    const runs = subagentRunsOf(sessionId)
    if (Array.isArray(runs) && runs.length > 0) {
      const byTurn = new Map()
      for (const run of runs) {
        if (!run?.dispatchTurnId) continue
        const list = byTurn.get(run.dispatchTurnId) ?? []
        list.push(run)
        byTurn.set(run.dispatchTurnId, list)
      }
      projected.turns = projected.turns.map((turn) => {
        const attached = byTurn.get(turn.turnId)
        return attached ? { ...turn, subagentRuns: attached } : turn
      })
      projected.subagentRuns = runs
    }
    return withImportFacts(withHome(projected, sessionId), sessionId, state)
  }

  async function* events(sessionId, since = 0) {
    const base = typeof since === 'number' && Number.isFinite(since) ? since : 0
    const normalizer = new DshEventNormalizer()
    let lastRevision = base

    // Subscribe before replaying the durable log. Rows emitted between the
    // replay's last read and the subscribe would otherwise be lost; they are
    // buffered raw and normalized only after the replay, so the shared
    // normalizer state still sees durable events in order.
    const listensHome = typeof subscribeHome === 'function'
    const listensApproval = typeof subscribeApproval === 'function'
    const listensSubagent = typeof subscribeSubagent === 'function'
    const queue = (typeof host.subscribeEvents === 'function'
      || listensHome
      || listensApproval
      || listensSubagent)
      ? createEventQueue()
      : null
    let unsubscribe = null
    let unsubscribeHome = null
    let unsubscribeApproval = null
    let unsubscribeSubagent = null
    if (queue && typeof host.subscribeEvents === 'function') {
      unsubscribe = host.subscribeEvents(sessionId, (event) => queue.push({ row: event }))
    }
    if (queue && listensHome) {
      unsubscribeHome = subscribeHome(sessionId, () => queue.push({ home: true }))
    }
    if (queue && listensApproval) {
      unsubscribeApproval = subscribeApproval(sessionId, () => queue.push({ approval: true }))
    }
    if (queue && listensSubagent) {
      unsubscribeSubagent = subscribeSubagent(sessionId, () => queue.push({ subagent: true }))
    }
    try {
      let raw = null
      try {
        raw = typeof host.events === 'function' ? await host.events(sessionId) : null
      } catch (error) {
        throw asSessionError(error)
      }
      for (const event of raw ?? []) {
        for (const projected of normalizer.normalize(event)) {
          const revision = projected.revision
          if (typeof revision === 'number' && revision <= lastRevision) continue
          if (typeof revision === 'number') lastRevision = revision
          yield projected
        }
      }

      if (!queue) return

      for (;;) {
        const next = await queue.next()
        if (next.done) break
        if (next.value?.home === true) {
          yield { type: 'home' }
          continue
        }
        // Approvals are not durable rows: the canvas re-reads the snapshot,
        // which merges the hub's current pending/resolved records (#46).
        if (next.value?.approval === true) {
          yield { type: 'refresh', reason: 'approval' }
          continue
        }
        if (next.value?.subagent === true) {
          yield { type: 'refresh', reason: 'subagent' }
          continue
        }
        for (const projected of normalizer.normalize(next.value.row)) {
          const revision = projected.revision
          if (typeof revision === 'number' && revision <= lastRevision) continue
          if (typeof revision === 'number') lastRevision = revision
          yield projected
        }
      }
    } finally {
      if (typeof unsubscribe === 'function') unsubscribe()
      else if (typeof unsubscribe?.dispose === 'function') unsubscribe.dispose()
      if (typeof unsubscribeHome === 'function') unsubscribeHome()
      else if (typeof unsubscribeHome?.dispose === 'function') unsubscribeHome.dispose()
      if (typeof unsubscribeApproval === 'function') unsubscribeApproval()
      else if (typeof unsubscribeApproval?.dispose === 'function') unsubscribeApproval.dispose()
      if (typeof unsubscribeSubagent === 'function') unsubscribeSubagent()
      else if (typeof unsubscribeSubagent?.dispose === 'function') unsubscribeSubagent.dispose()
      queue?.close()
    }
  }

  /** Stateless normalization for the contract hook; the streaming path keeps
   *  its own stateful normalizer so tool results can recover their call name. */
  function normalizeEvent(_sessionId, raw) {
    const events = new DshEventNormalizer().normalize(raw)
    return events.length === 1 ? events[0] : null
  }

  return { provider, capabilities: () => ({ ...capabilities }), read, normalizeEvent, events }
}

/** A minimal async queue: live events arrive whenever the harness emits them,
 *  while the consumer awaits the next one. `close` wakes a parked consumer. */
function createEventQueue() {
  const items = []
  let resolver = null
  let closed = false

  const push = (item) => {
    if (closed) return
    if (resolver) {
      const resolve = resolver
      resolver = null
      resolve({ value: item, done: false })
    } else {
      items.push(item)
    }
  }

  const next = () => {
    if (items.length > 0) return Promise.resolve({ value: items.shift(), done: false })
    if (closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => { resolver = resolve })
  }

  const close = () => {
    closed = true
    if (resolver) {
      const resolve = resolver
      resolver = null
      resolve({ value: undefined, done: true })
    }
  }

  return { push, next, close }
}
