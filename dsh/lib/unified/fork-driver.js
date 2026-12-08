// The host's branch orchestration (#36, ADR 0004).
//
// A branch keeps the turn it forks at: the new DSH session inherits the source
// log through that turn, the provider session is forked at the same cut, and
// the source session is left completely unchanged. The two halves are eager
// and ordered — DSH first, then the provider adapter — so a provider failure
// can be cleaned up rather than discovered on the child's first turn.
//
// The cut is the retained turn's LAST CHAIN ENTRY (its `turn/end` sequence),
// never the user message: cutting on the user message would drop the retained
// turn's answer. That rule is shared with `turnBoundariesOf`, the same reader
// the projection uses.
//
// Link is the provider-session mapping (ADR 0002, orthogonal to the lease):
//   - a linked source forks normally;
//   - an unlinked source is refused with `unlinked-session` unless the caller
//     explicitly chooses to seed the child from the DSH-side context;
//   - when the adapter fork fails and the DSH child cannot be removed, the
//     child is returned `unlinked` with a warning — never disguised as a
//     forkable session. A later explicit seed may repair it.
//
// Divergence has exactly one owner (#42). This module only calls the injected
// predicate; it never defines or re-derives detection rules.

import { SessionError, asSessionError, messageOf, unsupported } from './contract.js'
import { turnBoundariesOf } from './session-projection.js'

/**
 * The cut for one turn: the `turn/end` sequence (the retained turn's last
 * chain entry). `null` when the turn is absent or still open — DSH refuses a
 * boundary inside an open turn and a branch needs a completed turn.
 */
export function cutSeqOf(events, turnId) {
  if (typeof turnId !== 'string') return null
  const match = /^turn-(\d+)$/.exec(turnId)
  if (!match) return null
  const turnNumber = Number(match[1])
  const boundary = turnBoundariesOf(events ?? []).find((candidate) => candidate.turn === turnNumber)
  if (!boundary || boundary.endSeq === null) return null
  return { atSeq: boundary.endSeq }
}

const keepTask = (_sessionId, task) => task()

/**
 * @param {object} options
 * @param {object} options.host - the DSH adapter:
 *   sessionFacts(sessionId) -> null | { provider?, cwd?, lease?, running?, blank? },
 *   eventsOf(sessionId) -> object[] | null,
 *   forkSession(sessionId, { atSeq, turnId }) -> { sessionId },
 *   archiveSession(sessionId) -> void.
 *   `sessionFacts`/`forkSession` are required; `eventsOf` is required to find
 *   the cut, and `archiveSession` to clean up a failed adapter fork.
 * @param {string} [options.provider] - the provider/preset name.
 * @param {object} [options.registry] - the authoritative host registry; the
 *   child's lineage and the source's branch ledger live there.
 * @param {(sessionId: string, task: () => Promise<any>) => Promise<any>} [options.serialize]
 *   - the same single-writer queue the send half uses.
 * @param {(sessionId: string) => string|null} [options.linkOf] - the source's
 *   link fact; absent means `linked` (a DSH-native session).
 * @param {(sessionId: string) => string|null} [options.leaseOf]
 * @param {(sessionId: string, cut: object) => Promise<object|null>} [options.divergenceOf]
 *   - the shared #42 predicate; a truthy result refuses the branch.
 * @param {(sessionId: string, input: object) => Promise<void>} [options.adapterFork]
 *   - the provider-side fork. A DSH-native provider omits it: its provider
 *     session is created by the DSH fork itself.
 * @param {() => number} [options.now]
 * @returns {object} a SessionDriver carrying `fork` and `forkAnchors`.
 */
export function createForkDriver({
  host,
  provider = 'claude',
  registry = null,
  serialize = keepTask,
  linkOf = () => 'linked',
  leaseOf = () => null,
  divergenceOf = null,
  adapterFork = null,
  now = Date.now,
} = {}) {
  if (!host) throw new TypeError('createForkDriver needs a DSH host adapter')

  async function factsOf(sessionId) {
    if (typeof host.sessionFacts !== 'function') throw unsupported('fork')
    const facts = await host.sessionFacts(sessionId)
    if (!facts) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
    return facts
  }

  async function readEvents(sessionId) {
    if (typeof host.eventsOf !== 'function') {
      throw unsupported('fork', 'this host cannot read the turn boundaries a fork needs')
    }
    return host.eventsOf(sessionId)
  }

  /** Register the child and the sibling relation. Order does not matter to
   *  the caller; the child record carries the lineage, the source record the
   *  low-frequency branch audit entry. */
  async function recordLineage(sessionId, childId, cutTurnId, link, facts) {
    if (registry && typeof registry.put === 'function') {
      await registry.put(childId, {
        provider: facts.provider ?? provider,
        link,
        lineage: { parentSessionId: sessionId, cutTurnId, kind: 'branch' },
      })
    }
    if (registry && typeof registry.recordBranch === 'function') {
      await registry.recordBranch(sessionId, {
        childSessionId: childId,
        cutTurnId,
        kind: 'branch',
        at: now(),
      })
    }
  }

  /** Remove the DSH child a failed adapter fork left behind. Returns the
   *  cleanup failure, or null when the child is gone. */
  async function claimChild(childId) {
    try {
      if (typeof host.archiveSession !== 'function') throw new Error('this host cannot archive sessions')
      await host.archiveSession(childId)
      return null
    } catch (error) {
      return error
    }
  }

  return {
    provider,

    capabilities() {
      return { forkAnchors: typeof host.forkSession === 'function' && typeof host.eventsOf === 'function' }
    },

    async fork(sessionId, cut, options = {}) {
      if (!cut || cut.kind !== 'keep' || typeof cut.turnId !== 'string' || cut.turnId === '') {
        throw new SessionError('bad-request', 'a branch needs a keep cut with a turn id', { cut: cut ?? null })
      }
      return serialize(sessionId, async () => {
        // No provider link means there is nothing safe to fork. The default is
        // refusal; only an explicit seed choice uses the DSH-side context.
        const link = linkOf(sessionId) ?? 'linked'
        const seeded = options.seed === 'dsh-context'
        if (link !== 'linked' && !seeded) {
          throw new SessionError(
            'unlinked-session',
            `session ${sessionId} has no provider link; a branch needs one, or an explicit DSH-context seed`,
            { sessionId, link },
          )
        }

        const facts = await factsOf(sessionId)

        // Preflight, in the order the spec fixes (#23 §12): owned, anchors,
        // no in-flight turn, cwd unchanged, divergence.
        const lease = leaseOf(sessionId) ?? facts.lease ?? 'owned'
        if (lease !== 'owned') {
          throw new SessionError('lease-conflict', `session ${sessionId} is ${lease}`, { sessionId, lease })
        }
        const events = await readEvents(sessionId)
        if (events === null) {
          throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
        }
        const anchor = cutSeqOf(events, cut.turnId)
        if (!anchor) {
          throw new SessionError(
            'invalid-state',
            `turn ${cut.turnId} is missing or still open; a branch needs a completed turn`,
            { reason: 'missing-anchor', sessionId, turnId: cut.turnId },
          )
        }
        if (facts.running) {
          throw new SessionError('turn-in-progress', 'a turn is already running in this session', { sessionId })
        }
        const record = registry && typeof registry.get === 'function' ? registry.get(sessionId) : null
        const expectedCwd = record?.importSource?.cwd
        if (expectedCwd && facts.cwd && facts.cwd !== expectedCwd) {
          throw new SessionError('cwd-changed', `session ${sessionId} no longer lives in ${expectedCwd}`, {
            sessionId,
            cwd: facts.cwd,
            expectedCwd,
          })
        }
        if (typeof divergenceOf === 'function') {
          const divergence = await divergenceOf(sessionId, { turnId: cut.turnId, atSeq: anchor.atSeq })
          if (divergence) {
            throw new SessionError('divergence', 'the provider session moved past the anchor', {
              sessionId,
              cutTurnId: cut.turnId,
              ...divergence,
            })
          }
        }

        // Eager, ordered orchestration: DSH first. The child appears in the
        // sidebar (and the source is untouched) from here on.
        if (typeof host.forkSession !== 'function') throw unsupported('fork')
        const forked = await host.forkSession(sessionId, { atSeq: anchor.atSeq, turnId: cut.turnId })
        if (typeof forked?.sessionId !== 'string' || forked.sessionId === '') {
          throw new SessionError('internal', 'the host forked a session without a sessionId', { sessionId })
        }
        const childId = forked.sessionId

        // The provider adapter forks second. A seeded branch has no provider
        // relation to fork; a DSH-native provider omits the adapter fork
        // because its DSH fork already created the provider session.
        let childLink = 'linked'
        let warning
        if (!seeded && typeof adapterFork === 'function') {
          try {
            await adapterFork(sessionId, { cut, anchor, childSessionId: childId })
          } catch (error) {
            const providerError = asSessionError(error)
            const cleanupError = await claimChild(childId)
            if (!cleanupError) throw providerError
            childLink = 'unlinked'
            warning = `the provider fork failed (${messageOf(providerError)}) and the new DSH session ${childId} could not be removed (${messageOf(cleanupError)}); it stays unlinked and may be seeded later`
          }
        }

        await recordLineage(sessionId, childId, cut.turnId, childLink, facts)
        return warning
          ? { sessionId: childId, link: childLink, warning }
          : { sessionId: childId, link: childLink }
      })
    },
  }
}
