// The send/cancel half of a provider driver (#30, ADR 0010/0011).
//
// The projection driver reads turns; this driver starts them. It is the only
// writer that turns a canvas question into a host turn, and it owns the four
// facts the ticket names:
//
//   - one in-flight turn per session. A second send answers `turn-in-progress`
//     unless the provider declares `queueTurns`, in which case it waits for the
//     running turn and then starts;
//   - the pending node id is the idempotency key. Re-sending the same key
//     returns the same host turn id and never prompts twice;
//   - cancel calls the runtime's `interrupt()` and keeps the runtime alive. It
//     never aborts; `releaseRuntime` is the teardown path and does abort. In
//     both cases the in-flight promise settles so the host never hangs;
//   - the runtime is acquired lazily, so the first send of a session is what
//     starts it (through the shared per-session queue, ADR 0010).
//
// The driver has no provider knowledge: the runtime the manager hands it is
// the provider-specific executor, and `onTurnEnd` is how a durable turn end
// comes back to free the in-flight slot and the idle clock.

import { randomUUID } from 'node:crypto'
import { SessionError, asSessionError, createSessionQueue } from './contract.js'

/** How many completed idempotency keys one session remembers. The canvas
 *  generates one key per pending node, so a small ring is ample; #32 owns
 *  persisting a pending turn across a reload. */
const IDEMPOTENCY_MEMORY = 64

/**
 * @param {object} options
 * @param {object} options.runtimes - the runtime manager.
 * @param {string} [options.provider]
 * @param {(sessionId: string, task: () => Promise<any>) => Promise<any>} [options.serialize]
 *   - the driver's single writer queue. The blank and send halves must share
 *     one instance (ADR 0010).
 * @param {() => object} [options.capabilities] - this driver's optional
 *   surfaces; `queueTurns` changes the second-send behaviour.
 * @param {(sessionId: string) => string|null} [options.leaseOf]
 * @param {(sessionId: string, input: object) => Promise<void>} [options.preflight]
 *   - the send/fork check point (#42): divergence and a proven live writer.
 *   It runs once inside the session queue, before a turn is started, and must
 *   not change the lease.
 * @param {() => string} [options.requestId] - the host prompt's request id;
 *   DSH stamps it on the user message so the turn can be claimed exactly.
 * @param {(index: number) => string} [options.turnIdOf]
 */
export function createTurnDriver({
  runtimes,
  provider = 'claude',
  serialize = createSessionQueue(),
  capabilities = () => ({}),
  leaseOf = () => null,
  preflight = null,
  requestId = () => `td-${randomUUID()}`,
  turnIdOf = (index) => `turn-${index}`,
} = {}) {
  if (!runtimes) throw new TypeError('createTurnDriver needs a runtime manager')

  /** sessionId -> the one turn currently being prompted. */
  const inflight = new Map()
  /** sessionId -> Map(pending node id -> host turn id). */
  const idempotent = new Map()

  function remember(sessionId, key, turnId) {
    if (!key) return
    let keys = idempotent.get(sessionId)
    if (!keys) {
      keys = new Map()
      idempotent.set(sessionId, keys)
    }
    keys.delete(key)
    keys.set(key, turnId)
    while (keys.size > IDEMPOTENCY_MEMORY) {
      keys.delete(keys.keys().next().value)
    }
  }

  function recall(sessionId, key) {
    if (!key) return null
    return idempotent.get(sessionId)?.get(key) ?? null
  }

  function forget(sessionId, key) {
    if (!key) return
    const keys = idempotent.get(sessionId)
    keys?.delete(key)
    if (keys && keys.size === 0) idempotent.delete(sessionId)
  }

  function queueTurns() {
    return capabilities()?.queueTurns === true
  }

  const turnInProgress = (sessionId, current) => new SessionError(
    'turn-in-progress',
    `session ${sessionId} already has a running turn`,
    { sessionId, turnId: current.turnId },
  )

  async function send(sessionId, input = {}) {
    if (typeof input.question !== 'string' || input.question.trim() === '') {
      throw new SessionError('bad-request', 'send needs a question', { sessionId })
    }
    if (leaseOf(sessionId) === 'observed') {
      throw new SessionError('lease-conflict', `session ${sessionId} is observed by another canvas`, { sessionId })
    }
    const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey !== ''
      ? input.idempotencyKey
      : null
    // A retried pending node returns the turn it already started, even while
    // that turn is still running.
    const known = recall(sessionId, key)
    if (known) return { turnId: known }

    return serialize(sessionId, async () => {
      if (leaseOf(sessionId) === 'observed') {
        throw new SessionError('lease-conflict', `session ${sessionId} is observed by another canvas`, { sessionId })
      }
      const duplicate = recall(sessionId, key)
      if (duplicate) return { turnId: duplicate }

      // Divergence (#42) and a later proven holder are checked here, inside
      // the single writer queue and before any runtime is acquired. The check
      // never changes the lease: an acquisition is an explicit recheck.
      if (typeof preflight === 'function') {
        try {
          await preflight(sessionId, input)
        } catch (error) {
          throw asSessionError(error)
        }
      }

      let current = inflight.get(sessionId)
      if (current) {
        if (!queueTurns()) throw turnInProgress(sessionId, current)
        // The turn queue is the driver's, not the manager's: waiting here
        // holds this session's writer, while cancel/release stay free.
        await current.done
        current = inflight.get(sessionId)
        if (current) throw turnInProgress(sessionId, current)
      }

      let runtime
      try {
        runtime = await runtimes.acquire(sessionId)
      } catch (error) {
        throw asSessionError(error)
      }

      let index
      try {
        index = await runtime.nextTurnIndex()
      } catch (error) {
        throw asSessionError(error)
      }
      if (typeof index !== 'number' || !Number.isFinite(index)) {
        throw new SessionError('internal', `the runtime did not name the next turn of ${sessionId}`, { sessionId })
      }
      const turnId = turnIdOf(index)
      const promptId = requestId()

      let settle
      const done = new Promise((resolve) => { settle = resolve })
      // A cancel or release must settle the send even when the runtime's own
      // prompt promise never resolves after the interrupt.
      let closePrompt
      const promptClosed = new Promise((resolve) => { closePrompt = resolve })
      const entry = { turnId, runtime, done, closePrompt: () => closePrompt({ closed: true }), finish: null }

      let unsubscribe = null
      entry.finish = (outcome) => {
        if (inflight.get(sessionId) !== entry) return
        inflight.delete(sessionId)
        try { unsubscribe?.() } catch { /* an already-disposed subscription */ }
        unsubscribe = null
        runtimes.endTurn(sessionId)
        settle(outcome ?? 'completed')
      }

      // Subscribe before prompting: a fast turn may end before the prompt
      // promise resolves, and the slot must still be freed. The request id
      // lets a runtime that queued behind another turn claim the real index.
      if (typeof runtime.onTurnEnd === 'function') {
        try {
          unsubscribe = runtime.onTurnEnd(index, (outcome) => entry.finish(outcome), promptId)
        } catch {
          unsubscribe = null
        }
      }

      inflight.set(sessionId, entry)
      runtimes.beginTurn(sessionId)
      remember(sessionId, key, turnId)
      try {
        // The compiled payload is what the model must see: staged context
        // blocks, `[Question]`, then the question. When the canvas sends no
        // staged items the payload equals the question (#34).
        const text = typeof input.payload === 'string' && input.payload !== ''
          ? input.payload
          : input.question
        const prompted = runtime.prompt({
          requestId: promptId,
          text,
          content: [{ type: 'text', text }],
          payload: input.payload,
          stagedContext: input.stagedContext,
          images: input.images,
        })
        const claimed = await Promise.race([prompted, promptClosed])
        // Cancelled or released while the prompt was pending: the send is
        // settled with the turn that was started, and the prompt is abandoned.
        if (claimed?.closed === true) return { turnId: entry.turnId }
        // A prompt queued behind the person's own turn may not be the turn
        // the boundary predicted. The claimed index is authoritative.
        const claimedIndex = typeof claimed?.turnIndex === 'number' ? claimed.turnIndex : index
        const claimedId = turnIdOf(claimedIndex)
        if (claimedId !== entry.turnId) {
          entry.turnId = claimedId
          if (inflight.get(sessionId) === entry) remember(sessionId, key, claimedId)
        }
      } catch (error) {
        if (inflight.get(sessionId) === entry) {
          forget(sessionId, key)
          entry.finish('failed')
        }
        throw asSessionError(error)
      }
      return { turnId: entry.turnId }
    })
  }

  async function cancelTurn(sessionId, turnId) {
    const entry = inflight.get(sessionId)
    if (!entry || entry.turnId !== turnId) {
      throw new SessionError('invalid-state', `no running turn ${turnId} on ${sessionId}`, { sessionId, turnId })
    }
    // Interrupt, never abort: the runtime (and its context) stays alive for the
    // next turn. Settling in `finally` is what the host promise depends on.
    try {
      await entry.runtime.interrupt?.({ reason: 'user' })
    } finally {
      entry.closePrompt()
      entry.finish('cancelled')
    }
  }

  /** Teardown: the frame/canvas closed, the session was archived/converted, or
   *  the host is shutting down. The running turn is settled first, then the
   *  manager aborts the runtime and frees its slot. The DSH session survives;
   *  the next send resumes it. */
  async function releaseRuntime(sessionId) {
    const entry = inflight.get(sessionId)
    if (entry) {
      entry.closePrompt()
      entry.finish('interrupted')
    }
    await runtimes.release(sessionId, 'released')
  }

  /** The turn currently running on a session, or null. The canvas cannot see
   *  this and the durable log may not have the row yet, so home migration asks
   *  the driver rather than the projection (#39). */
  function runningTurnOf(sessionId) {
    return inflight.get(sessionId)?.turnId ?? null
  }

  return {
    provider,
    serialize,
    send,
    cancelTurn,
    releaseRuntime,
    runningTurnOf,
    /** Surface for the merged driver's capabilities. */
    queueTurns,
  }
}
