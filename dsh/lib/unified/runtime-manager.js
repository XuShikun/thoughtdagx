// The host's runtime lifecycle (ADR 0011, #30).
//
// A provider runtime is the process (or resolved agent) that runs one
// session's turns. It is expensive, so the canvas starts it lazily on the
// first turn, keeps it while turns/approvals/subagents are running, releases it
// after ten idle minutes, and never runs more than `capacity` at once.
//
// The manager is the only owner of those facts. It knows nothing about DSH or
// the Claude Agent SDK: the injected `factory.start(sessionId, options)` builds
// a runtime, and the runtime exposes the four verbs a turn needs
// (`nextTurnIndex`, `prompt`, `interrupt`, `abort`) plus `onTurnEnd`.
//
// Rules the tickets pin down:
//   - the first start is new; every later start of the same session is a
//     `resume`;
//   - every start/resume passes `enableFileCheckpointing: true`;
//   - a runtime is idle only when it has no running turn, no held approval and
//     no running subagent; idle time restarts when the last of those ends;
//   - at the cap, the least-recently-used idle runtime is evicted first; when
//     none is idle the caller queues (it is never rejected because of the cap);
//   - an SDK below 0.3.334 is refused with `unsupported-sdk-version`; there is
//     no silent downgrade.
//
// The clock and the sweep are injected so S2 can prove the timing without
// sleeping. Production passes the real clock and turns the sweep on.

import { SessionError, messageOf } from './contract.js'

export const MIN_CLAUDE_SDK_VERSION = '0.3.334'
export const DEFAULT_CAPACITY = 4
export const DEFAULT_IDLE_MS = 10 * 60 * 1000

/** Numeric semantic-version comparison; a prerelease is compared by its
 *  numeric core, which is what the SDK gate cares about. */
export function compareVersions(left, right) {
  const a = String(left).split('-')[0].split('.').map((part) => Number(part) || 0)
  const b = String(right).split('-')[0].split('.').map((part) => Number(part) || 0)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index++) {
    const x = a[index] ?? 0
    const y = b[index] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** Refuse a runtime whose SDK is older than the measured floor. `null` means
 *  the harness never named an SDK version (a DSH-native agent), so there is
 *  nothing to gate. */
export function assertSupportedSdkVersion(version, minimum = MIN_CLAUDE_SDK_VERSION) {
  if (typeof version !== 'string' || version === '') return
  if (compareVersions(version, minimum) >= 0) return
  throw new SessionError(
    'unsupported-sdk-version',
    `the Claude Agent SDK must be at least ${minimum}; found ${version}`,
    { version, minimum },
  )
}

/**
 * @param {object} options
 * @param {object} options.factory - `{ sdkVersion?(): string|null,
 *   start(sessionId, { resume, enableFileCheckpointing }): Promise<runtime> }`.
 * @param {() => number} [options.clock] - milliseconds, injected for tests.
 * @param {number} [options.capacity] - the host-wide live-runtime cap.
 * @param {number} [options.idleMs] - idle time before release.
 * @param {boolean} [options.autoSweep] - run `sweep()` on a timer.
 * @param {object} [options.logger]
 */
export function createRuntimeManager({
  factory,
  clock = Date.now,
  capacity = DEFAULT_CAPACITY,
  idleMs = DEFAULT_IDLE_MS,
  autoSweep = false,
  logger = console,
} = {}) {
  if (!factory || typeof factory.start !== 'function') {
    throw new TypeError('createRuntimeManager needs a factory with start()')
  }
  if (!Number.isInteger(capacity) || capacity < 1) {
    throw new TypeError('createRuntimeManager needs a positive capacity')
  }

  const entries = new Map()
  const queue = []
  const startedOnce = new Set()

  function obtain(sessionId) {
    let entry = entries.get(sessionId)
    if (!entry) {
      entry = {
        sessionId,
        state: 'new',
        runtime: null,
        startPromise: null,
        running: 0,
        holds: new Set(),
        lastUsed: clock(),
        cancelled: false,
        waiter: null,
        reserved: false,
        options: null,
      }
      entries.set(sessionId, entry)
    }
    return entry
  }

  const isLive = (entry) => entry.state === 'live' || entry.state === 'starting'

  function liveCount() {
    let count = 0
    for (const entry of entries.values()) {
      if (isLive(entry)) count++
    }
    return count
  }

  function isIdle(entry) {
    // A reserved slot stands for work outside this manager (an external
    // subagent process, #50). Only its holder's release frees it; no turn
    // end, hold expiry or idle sweep may.
    return entry.state === 'live' && !entry.reserved && entry.running === 0 && entry.holds.size === 0
  }

  function evictOne() {
    let victim = null
    for (const entry of entries.values()) {
      if (!isIdle(entry)) continue
      if (!victim || entry.lastUsed < victim.lastUsed) victim = entry
    }
    if (!victim) return false
    releaseEntry(victim, 'evicted')
    return true
  }

  function startEntry(entry, options = {}) {
    entry.state = 'starting'
    entry.lastUsed = clock()
    const begin = async () => {
      if (options.reserve === true) {
        // A reserved slot is capacity for a process the host starts itself
        // (#50's host-fork subagent). It has no DSH runtime and is never
        // resumed; the holder releases it when the process settles.
        if (entry.cancelled) {
          throw new SessionError('invalid-state', `runtime ${entry.sessionId} was released while starting`, {
            sessionId: entry.sessionId,
          })
        }
        entry.reserved = true
        entry.runtime = null
        entry.state = 'live'
        entry.lastUsed = clock()
        return null
      }
      const version = typeof factory.sdkVersion === 'function' ? factory.sdkVersion() : null
      assertSupportedSdkVersion(version)
      const runtime = await factory.start(entry.sessionId, {
        // A session that was released is resumed, not recreated. The first
        // start of a session has nothing to resume.
        resume: startedOnce.has(entry.sessionId) && options.resume !== false,
        enableFileCheckpointing: true,
      })
      if (!runtime || typeof runtime.prompt !== 'function') {
        throw new SessionError('internal', `the runtime factory returned no runtime for ${entry.sessionId}`, {
          sessionId: entry.sessionId,
        })
      }
      startedOnce.add(entry.sessionId)
      if (entry.cancelled) {
        await safely(() => runtime.abort?.())
        throw new SessionError('invalid-state', `runtime ${entry.sessionId} was released while starting`, {
          sessionId: entry.sessionId,
        })
      }
      entry.runtime = runtime
      entry.state = 'live'
      entry.lastUsed = clock()
      return runtime
    }
    const promise = begin().catch((error) => {
      if (entries.get(entry.sessionId) === entry && entry.state === 'starting') {
        entry.state = 'new'
        entry.runtime = null
        entries.delete(entry.sessionId)
      }
      throw error
    }).finally(() => {
      entry.startPromise = null
    })
    entry.startPromise = promise
    return promise
  }

  /** Start queued entries while the cap has room. A failed start is the
   *  queued caller's error, not a reason to stall the rest of the queue. */
  function pump() {
    while (queue.length > 0 && liveCount() < capacity) {
      const entry = queue.shift()
      if (!entry || entries.get(entry.sessionId) !== entry || entry.state !== 'queued') continue
      const waiter = entry.waiter
      entry.waiter = null
      const options = entry.options ?? {}
      entry.options = null
      const promise = startEntry(entry, options)
      promise.then(waiter.resolve, waiter.reject)
    }
  }

  function enqueue(entry, options = {}) {
    entry.state = 'queued'
    entry.options = options
    const promise = new Promise((resolve, reject) => {
      entry.waiter = { resolve, reject }
    })
    queue.push(entry)
    // A slot may have opened between the caller's check and this enqueue.
    pump()
    return promise
  }

  function releaseEntry(entry, reason) {
    const runtime = entry.runtime
    entry.runtime = null
    entry.running = 0
    entry.holds.clear()
    if (entry.state === 'starting') {
      // The start is in flight; mark it so its result is aborted and refused.
      entry.cancelled = true
    }
    if (entry.state === 'queued') {
      const waiter = entry.waiter
      entry.waiter = null
      const index = queue.indexOf(entry)
      if (index !== -1) queue.splice(index, 1)
      waiter?.reject(new SessionError('invalid-state', `runtime ${entry.sessionId} was released while queued`, {
        sessionId: entry.sessionId,
        reason,
      }))
    }
    entry.state = 'released'
    // A released session may be acquired again; its next start resumes.
    if (entries.get(entry.sessionId) === entry) entries.delete(entry.sessionId)
    if (runtime) void safely(() => runtime.abort?.(reason))
    pump()
  }

  async function acquire(sessionId, options = {}) {
    const entry = obtain(sessionId)
    if (entry.state === 'live') {
      entry.lastUsed = clock()
      return entry.runtime
    }
    if (entry.state === 'starting' && entry.startPromise) return entry.startPromise
    if (entry.state === 'queued' && entry.waiter) {
      // A second acquire of a queued session shares its wait.
      return new Promise((resolve, reject) => {
        const previous = entry.waiter
        entry.waiter = {
          resolve: (value) => { previous.resolve(value); resolve(value) },
          reject: (error) => { previous.reject(error); reject(error) },
        }
      })
    }

    // Fairness: a session that arrived while others were waiting waits too.
    if (queue.length > 0 || liveCount() >= capacity) {
      if (evictOne() && liveCount() < capacity) return startEntry(entry, options)
      return enqueue(entry, options)
    }
    return startEntry(entry, options)
  }

  /** Explicit release: abort the runtime (never interrupt), free the slot and
   *  let the queue move. It does not delete the DSH session; the next send
   *  resumes it. */
  async function release(sessionId, reason = 'released') {
    const entry = entries.get(sessionId)
    if (!entry) return
    releaseEntry(entry, reason)
  }

  async function releaseAll(reason = 'released') {
    for (const sessionId of [...entries.keys()]) {
      await release(sessionId, reason)
    }
  }

  function beginTurn(sessionId) {
    const entry = entries.get(sessionId)
    if (!entry) return
    entry.running++
    entry.lastUsed = clock()
  }

  function endTurn(sessionId) {
    const entry = entries.get(sessionId)
    if (!entry) return
    entry.running = Math.max(0, entry.running - 1)
    entry.lastUsed = clock()
    // A waiting session takes the slot the ending turn freed: evict the LRU
    // idle runtime (usually the one that just ended) instead of making it wait
    // for the ten-minute idle sweep. Releasing pumps the queue.
    if (queue.length > 0) evictOne()
  }

  /** An approval or a running subagent keeps the runtime non-idle even when
   *  no turn is running. The token makes overlapping holds idempotent. */
  function hold(sessionId, token = 'hold') {
    const entry = entries.get(sessionId)
    if (!entry) return
    entry.holds.add(token)
  }

  function unhold(sessionId, token = 'hold') {
    const entry = entries.get(sessionId)
    if (!entry) return
    entry.holds.delete(token)
    entry.lastUsed = clock()
    if (queue.length > 0) evictOne()
  }

  /** Release every idle runtime whose ten minutes are up. */
  function sweep() {
    const now = clock()
    for (const entry of [...entries.values()]) {
      if (!isIdle(entry)) continue
      if (now - entry.lastUsed < idleMs) continue
      releaseEntry(entry, 'idle')
    }
  }

  function stateOf(sessionId) {
    const entry = entries.get(sessionId)
    if (!entry) return 'released'
    return entry.state === 'new' ? 'released' : entry.state
  }

  /** The live runtimes, for a model catalog refresh (#31). Reading this never
   *  starts a runtime: an idle session has no entry to report. The caller
   *  owns asking `runtime.supportedModels()` and ignoring its failure. */
  function liveRuntimes() {
    const out = []
    for (const entry of entries.values()) {
      if (entry.state !== 'live' || !entry.runtime) continue
      out.push({ sessionId: entry.sessionId, runtime: entry.runtime })
    }
    return out
  }

  let timer = null
  if (autoSweep && idleMs > 0) {
    timer = setInterval(() => {
      try { sweep() } catch (error) { logger.warn?.(`[runtime-manager] sweep failed: ${messageOf(error)}`) }
    }, Math.max(1000, Math.min(idleMs, 30_000)))
    timer.unref?.()
  }

  function dispose() {
    if (timer) clearInterval(timer)
    timer = null
  }

  return {
    acquire,
    release,
    releaseAll,
    beginTurn,
    endTurn,
    hold,
    unhold,
    sweep,
    stateOf,
    liveRuntimes,
    activeCount: liveCount,
    dispose,
  }
}

async function safely(action) {
  try { await action() } catch { /* teardown is best effort */ }
}
