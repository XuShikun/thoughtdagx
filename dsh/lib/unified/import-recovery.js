// Import recovery: the explicit exits from a locked or divergent takeover
// (#42, ADR 0003).
//
// A locked import is a read-only snapshot. The user has exactly three explicit
// tools, and none of them run on open, on a timer, or as a side effect of
// sending:
//
//   recheckAndTakeOver  read the writer registry once; a provably idle source
//                       turns the lock into `owned`, a proven holder re-locks
//                       as `source-busy`, and an unprovable one stays
//                       `unverified`. Force is legal only for `unverified`
//                       (recorded as `user-override`); `source-busy` never is.
//   ignoreExternalTurns the divergence exit that keeps the current DSH
//                       session: advance the baseline to the source's current
//                       leaf and clear the divergence.
//   createSendPreflight the send/fork check point: divergence first, then a
//                       proven live writer. It never changes the lease — a
//                       send is not an acquisition.
//
// The generation + 1 exit lives in the import driver, next to the idempotent
// import it reuses.

import { SessionError } from './contract.js'

function sourceIdOf(record) {
  return record?.providerSessionId ?? record?.importSource?.providerSessionId ?? null
}

function requireImported(registry, sessionId) {
  const record = registry.get(sessionId)
  if (!record) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
  const providerSessionId = sourceIdOf(record)
  if (!providerSessionId) {
    throw new SessionError('invalid-state', `session ${sessionId} is not an import`, {
      sessionId,
      reason: 'not-imported',
    })
  }
  return { record, providerSessionId }
}

function divergenceError(sessionId, found) {
  return new SessionError('divergence', 'the provider session moved past the import baseline', {
    sessionId,
    ...found,
  })
}

/**
 * Create the recovery actions.
 *
 * @param {object} options
 * @param {object} options.registry - the session registry.
 * @param {{ checkSource: (input: object) => Promise<object> }} options.liveness
 * @param {object} [options.divergence] - the shared tracker.
 * @param {object} [options.logger]
 */
export function createImportRecovery({
  registry,
  liveness,
  divergence = null,
  logger = console,
} = {}) {
  if (!registry) throw new TypeError('import recovery needs a registry')
  if (!liveness || typeof liveness.checkSource !== 'function') {
    throw new TypeError('import recovery needs a liveness detector')
  }

  async function checkDivergence(sessionId, record) {
    if (divergence) return divergence.check(sessionId)
    return record?.divergence ?? null
  }

  /** Recheck the writer and apply the tri-state. An explicit force only ever
   *  applies where the lock is `unverified`; a `source-busy` lock refuses it.
   *  The function supports `(sessionId, input)` and an object form. */
  async function recheckAndTakeOver(sessionIdOrInput, maybeInput = {}) {
    const objectForm = sessionIdOrInput !== null && typeof sessionIdOrInput === 'object'
    const sessionId = objectForm ? sessionIdOrInput.sessionId : sessionIdOrInput
    const input = objectForm ? sessionIdOrInput : maybeInput
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new SessionError('bad-request', 'recheckAndTakeOver needs a session id')
    }
    const { record, providerSessionId } = requireImported(registry, sessionId)

    // Divergence blocks every exit except the two explicit ones; a recheck
    // must not silently take over a source that moved.
    const found = await checkDivergence(sessionId, record)
    if (found) throw divergenceError(sessionId, found)

    const result = await liveness.checkSource({ providerSessionId })
    const state = result?.state ?? 'unknown'
    const force = input?.force === true
    let lease
    let lockReason
    if (state === 'live') {
      if (force) {
        throw new SessionError('source-busy', 'a proven live writer cannot be force-unlocked', {
          sessionId,
          holders: result?.holders ?? [],
        })
      }
      lease = 'observed'
      lockReason = 'source-busy'
    } else if (state === 'none') {
      lease = 'owned'
      lockReason = null
    } else if (force) {
      // Only an unverified lock may be forced. A source-busy record that now
      // reads unknown is still a busy lock: the person must run a normal
      // recheck first, which records `unverified`, then force it.
      if (record.lockReason === 'source-busy') {
        throw new SessionError('source-busy', 'a source-busy lock cannot be force-unlocked', {
          sessionId,
          holders: result?.holders ?? [],
        })
      }
      lease = 'owned'
      lockReason = 'user-override'
    } else if (record.lockReason === 'user-override') {
      // A previous explicit override survives a later unprovable read; the
      // person already accepted the risk. Only a proven holder re-locks it.
      lease = 'owned'
      lockReason = 'user-override'
    } else {
      lease = 'observed'
      lockReason = 'unverified'
    }

    await registry.put(sessionId, { lease, lockReason })
    logger?.info?.(
      `[dsh-unified-canvas] rechecked ${sessionId}: writer=${state}, lease=${lease}` +
        `${lockReason ? `/${lockReason}` : ''}`,
    )
    return {
      sessionId,
      providerSessionId,
      lease,
      lockReason,
      liveness: state,
      holders: result?.holders ?? [],
      divergence: null,
    }
  }

  /** The explicit "ignore external turns" exit: the current DSH session keeps
   *  going, and the source's current leaf becomes the new comparison baseline
   *  so the same external turns are not reported again. The provider session
   *  is never modified. */
  async function ignoreExternalTurns(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new SessionError('bad-request', 'ignoreExternalTurns needs a session id')
    }
    const { record, providerSessionId } = requireImported(registry, sessionId)
    if (!record.importSource) {
      throw new SessionError('invalid-state', `session ${sessionId} has no import baseline`, {
        sessionId,
        reason: 'not-imported',
      })
    }
    // This is divergence's own exit, not a way to advance the baseline
    // speculatively: without a recorded mismatch there is nothing to ignore.
    if (!record.divergence) {
      throw new SessionError('invalid-state', `session ${sessionId} has not diverged`, {
        sessionId,
        reason: 'not-divergent',
      })
    }
    const leaf = divergence
      ? await divergence.currentLeafOf(sessionId)
      : null
    if (!leaf) {
      throw new SessionError('source-unreadable', 'the source leaf cannot be read; the external turns stay unignored', {
        sessionId,
        providerSessionId,
      })
    }
    await registry.put(sessionId, {
      divergence: null,
      importSource: { ...record.importSource, leaf },
    })
    return { sessionId, providerSessionId, divergence: null, leaf }
  }

  return { recheckAndTakeOver, ignoreExternalTurns }
}

/**
 * The send/fork check point (#42): divergence first, then a proven live
 * writer. It is deliberately read-only with respect to the registry — a send
 * never acquires or releases a lease.
 *
 * @param {object} options
 * @param {object} options.registry
 * @param {{ checkSource: (input: object) => Promise<object> }} options.liveness
 * @param {object} [options.divergence]
 * @returns {(sessionId: string) => Promise<void>}
 */
export function createSendPreflight({ registry, liveness, divergence = null } = {}) {
  if (!registry) throw new TypeError('send preflight needs a registry')
  if (!liveness || typeof liveness.checkSource !== 'function') {
    throw new TypeError('send preflight needs a liveness detector')
  }
  return async function preflight(sessionId) {
    const record = registry.get(sessionId)
    if (!record) return
    const providerSessionId = sourceIdOf(record)
    if (!providerSessionId) return
    const found = divergence
      ? await divergence.check(sessionId)
      : record.divergence ?? null
    if (found) throw divergenceError(sessionId, found)
    const result = await liveness.checkSource({ providerSessionId })
    if (result?.state === 'live') {
      throw new SessionError('source-busy', 'a proven live writer now holds the source session', {
        sessionId,
        holders: result?.holders ?? [],
      })
    }
  }
}
