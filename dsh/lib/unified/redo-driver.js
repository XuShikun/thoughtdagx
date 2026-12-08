// The host's redo orchestration (#37, ADR 0004).
//
// Redo drops turn N and everything after it by creating a new session, then
// restores the files turn N touched to their state before its user message.
// The provider contract keeps `fork`, `previewRewind` and `applyRewind` as
// separate primitives; this driver composes them into the one recipe the
// canvas calls, because only the host can bind the two dry-runs to one
// confirmation token and own the partial record.
//
// Order and failure rules (ADR 0004, #23 §12):
//   - preflight: owned, both anchors, a child-native checkpoint, no in-flight
//     turn, unchanged cwd, shared-cwd writer, divergence;
//   - N ≥ 2 forks before N (at turn N−1's last chain entry); N = 1 mints an
//     empty child with the same provider and cwd;
//   - fork failure leaves the files untouched and writes no record;
//   - a rewind failure or any skipped link keeps the child, records `partial`
//     and returns it — there is no automatic rollback;
//   - the old session is never mutated. It is marked file-state stale from N
//     so its frame can say the files no longer match the conversation.
//
// The file-rewind primitive is injected (`rewind.preview`, `rewind.apply`);
// this module never invents one. Divergence has one owner (#42), and the
// shared-cwd writer check is the #27 detector; both are consumed here.

import { SessionError, asSessionError, messageOf, unsupported } from './contract.js'
import { cutSeqOf } from './fork-driver.js'

const keepTask = (_sessionId, task) => task()

/** The lifecycle statuses the canvas renders without write actions (#38). A
 *  direct bridge call must see the same refusal the client's gate enforces. */
const NON_LIVE_STATUS = new Set([
  'tombstone', 'unregistered', 'unavailable', 'archived', 'converted', 'orphaned',
])

/** `turn-12` → 12, or null when the id is not a DSH turn id. */
function turnNumberOf(turnId) {
  if (typeof turnId !== 'string') return null
  const match = /^turn-(\d+)$/.exec(turnId)
  return match ? Number(match[1]) : null
}

/** A stable operation token over the turn and the previewed file set. The
 *  second dry-run recomputes it; a different value means the preview the
 *  person confirmed is no longer true. */
function tokenOf(sessionId, turnId, files, skipped) {
  return hashToken('redo', sessionId, turnId, files, skipped)
}

/** The standalone restore's token. A distinct prefix keeps a redo's
 *  confirmation from being replayed as a file restore (#38). */
function rewindTokenOf(sessionId, turnId, files, skipped) {
  return hashToken('restore', sessionId, turnId, files, skipped)
}

function hashToken(kind, sessionId, turnId, files, skipped) {
  const canonical = JSON.stringify({
    sessionId,
    turnId,
    files: [...(files ?? [])].sort(),
    skipped: [...(skipped ?? [])].sort(),
  })
  let hash = 5381
  for (let index = 0; index < canonical.length; index++) {
    hash = ((hash << 5) + hash + canonical.charCodeAt(index)) | 0
  }
  return `${kind}-${(hash >>> 0).toString(36)}`
}

/**
 * @param {object} options
 * @param {object} options.host - the DSH adapter:
 *   sessionFacts(sessionId) -> null | { provider?, cwd?, lease?, running?, blank? },
 *   eventsOf(sessionId) -> object[] | null,
 *   forkSession(sessionId, { atSeq, turnId }) -> { sessionId },
 *   createSession({ agentPreset?, cwd? }) -> { sessionId }.
 * @param {object|null} options.rewind - the injected file-rewind primitive:
 *   preview(sessionId, turnId) -> { files, skipped },
 *   apply(sessionId, turnId) -> { files, skipped, partial? }.
 *   It restores only the files the turn's main-conversation Write/Edit
 *   touched; bash and external changes are out of scope. A missing primitive
 *   makes `rewindFiles` false and both actions `unsupported`; the canvas never
 *   silently degrades to a file-less branch.
 * @param {string} [options.provider] - the provider/preset name.
 * @param {object} [options.registry] - the authoritative host registry.
 * @param {(sessionId: string, task: () => Promise<any>) => Promise<any>} [options.serialize]
 * @param {(sessionId: string, turnId: string) => object|undefined|Promise<object|undefined>} [options.anchorOf]
 *   - the turn document's two anchors and checkpoint owner. Defaults to the
 *     registry's `loadTurnAnchor`; without an anchor the action is disabled.
 * @param {(sessionId: string) => string|null} [options.leaseOf]
 * @param {(cwd: string) => Promise<{ state: 'live'|'unknown'|'none' }>} [options.checkCwd]
 *   - the shared #27 detector's shared-cwd check.
 * @param {(sessionId: string, cut: object) => Promise<object|null>} [options.divergenceOf]
 *   - the shared #42 predicate; a truthy result refuses the redo.
 * @param {() => number} [options.now]
 * @returns {object} a SessionDriver carrying `previewRedo`, `redo`, the
 *   underlying `previewRewind`/`applyRewind` primitives and `rewindFiles`.
 */
export function createRedoDriver({
  host,
  rewind = null,
  provider = 'claude',
  registry = null,
  serialize = keepTask,
  anchorOf = (sessionId, turnId) => registry?.loadTurnAnchor?.(sessionId, turnId),
  leaseOf = () => null,
  checkCwd = null,
  divergenceOf = null,
  now = Date.now,
} = {}) {
  if (!host) throw new TypeError('createRedoDriver needs a DSH host adapter')

  const hasRewind = typeof rewind?.preview === 'function' && typeof rewind?.apply === 'function'

  function requireRewind(action) {
    if (!hasRewind) throw unsupported(action, 'this host has no file-rewind primitive')
  }

  async function factsOf(sessionId) {
    if (typeof host.sessionFacts !== 'function') throw unsupported('redo')
    const facts = await host.sessionFacts(sessionId)
    if (!facts) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
    return facts
  }

  async function readEvents(sessionId) {
    if (typeof host.eventsOf !== 'function') {
      throw unsupported('redo', 'this host cannot read the turn boundaries a redo needs')
    }
    return host.eventsOf(sessionId)
  }

  async function readAnchor(sessionId, turnId) {
    return typeof anchorOf === 'function' ? anchorOf(sessionId, turnId) : undefined
  }

  function partialRedoOf(sessionId, turnId) {
    const record = registry && typeof registry.get === 'function' ? registry.get(sessionId) : null
    return (record?.redos ?? []).find(
      (entry) => entry.sourceTurnRef?.turnId === turnId
        && entry.sourceTurnRef?.sessionId === sessionId
        && entry.status === 'partial'
        && typeof entry.childSessionId === 'string',
    ) ?? null
  }

  /** The non-live fact for a session, from the projection, the registry state
   *  or the record's own flags — whichever knows it (#38). */
  function lifecycleOf(sessionId, facts) {
    if (typeof facts?.status === 'string' && NON_LIVE_STATUS.has(facts.status)) return facts.status
    const state = typeof registry?.stateOf === 'function' ? registry.stateOf(sessionId) : null
    if (state && NON_LIVE_STATUS.has(state)) return state
    const record = registry && typeof registry.get === 'function' ? registry.get(sessionId) : null
    if (record?.converted) return 'converted'
    if (record?.tombstone) return 'tombstone'
    if (record?.orphaned) return 'orphaned'
    return null
  }

  /** Converted, tombstoned, orphaned, archived or a set-aside registry: no
   *  live conversation to fork or rewind. Both file actions refuse before any
   *  write, so the bridge cannot be used to bypass the canvas gate. */
  function assertLive(sessionId, facts) {
    const lifecycle = lifecycleOf(sessionId, facts)
    if (!lifecycle) return
    throw new SessionError('invalid-state', `session ${sessionId} is no longer a live conversation`, {
      reason: 'not-live',
      sessionId,
      lifecycle,
    })
  }

  /**
   * The ordered preflight. `preview` keeps the writer check advisory (ADR
   * 0004: a preview is always allowed) and never forks; every other caller
   * gets the refusal.
   */
  async function preflight(sessionId, turnId, { preview = false, acknowledgeWriter = false } = {}) {
    const facts = await factsOf(sessionId)
    const lease = leaseOf(sessionId) ?? facts.lease ?? 'owned'
    if (lease !== 'owned') {
      throw new SessionError('lease-conflict', `session ${sessionId} is ${lease}`, { sessionId, lease })
    }
    assertLive(sessionId, facts)

    const events = await readEvents(sessionId)
    if (events === null) {
      throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
    }
    const index = turnNumberOf(turnId)
    if (index === null || index < 1) {
      throw new SessionError('bad-request', `a redo needs a turn id: ${turnId}`, { turnId })
    }

    // Both anchors: the source turn's user-message uuid for the file rewind,
    // and (N ≥ 2) the previous turn's last chain entry for the fork cut.
    const anchor = await readAnchor(sessionId, turnId)
    if (!anchor || typeof anchor.rewind !== 'string' || anchor.rewind === '') {
      throw new SessionError(
        'invalid-state',
        `turn ${turnId} has no rewind anchor; redo is disabled rather than downgraded to a file-less branch`,
        { reason: 'missing-anchor', sessionId, turnId },
      )
    }
    const cut = index >= 2 ? cutSeqOf(events, `turn-${index - 1}`) : null
    if (index >= 2 && !cut) {
      throw new SessionError(
        'invalid-state',
        `turn ${turnId} has no fork cut: turn ${index - 1} is missing or still open`,
        { reason: 'missing-anchor', sessionId, turnId, cutTurnId: `turn-${index - 1}` },
      )
    }

    // A missing checkpoint disables the action; an inherited prefix is its
    // own reason and must never be presented as redoable.
    if (anchor.checkpointOwner === 'inherited') {
      throw new SessionError(
        'inherited-no-checkpoint',
        `turn ${turnId} inherits its file checkpoint from an earlier session; this turn has no rewindable checkpoint`,
        { sessionId, turnId },
      )
    }
    if (anchor.checkpointOwner !== 'child-native') {
      throw new SessionError(
        'invalid-state',
        `turn ${turnId} has no file checkpoint; redo cannot restore its files`,
        { reason: 'missing-checkpoint', sessionId, turnId },
      )
    }

    if (facts.running) {
      throw new SessionError('turn-in-progress', 'a turn is already running in this session', { sessionId })
    }

    // Only an imported session records the cwd it was bound to; a
    // canvas-created session has no stored expectation until the runtime
    // binding lands (#38), so this check is honest about what it can compare.
    const record = registry && typeof registry.get === 'function' ? registry.get(sessionId) : null
    const expectedCwd = record?.importSource?.cwd
    if (expectedCwd && facts.cwd && facts.cwd !== expectedCwd) {
      throw new SessionError('cwd-changed', `session ${sessionId} no longer lives in ${expectedCwd}`, {
        sessionId,
        cwd: facts.cwd,
        expectedCwd,
      })
    }

    const writer = await writerOf(facts)
    if (!preview) {
      if (writer === 'busy') {
        throw new SessionError('cwd-busy', `another writer is live in ${facts.cwd}`, {
          sessionId,
          cwd: facts.cwd,
        })
      }
      if (writer === 'unverified' && acknowledgeWriter !== true) {
        throw new SessionError('unverified', `the writer in ${facts.cwd} cannot be confirmed`, {
          sessionId,
          cwd: facts.cwd,
          requiresConfirmation: true,
        })
      }
    }

    if (typeof divergenceOf === 'function') {
      const divergence = await divergenceOf(sessionId, { turnId, atSeq: cut?.atSeq ?? null })
      if (divergence) {
        throw new SessionError('divergence', 'the provider session moved past the anchor', {
          sessionId,
          turnId,
          ...divergence,
        })
      }
    }

    return { facts, events, index, cut, anchor, record, writer }
  }

  async function previewFiles(sessionId, turnId) {
    requireRewind('previewRedo')
    const dry = await rewind.preview(sessionId, turnId)
    return { files: [...(dry?.files ?? [])], skipped: [...(dry?.skipped ?? [])] }
  }

  /** The shared-cwd fact both file actions read (#27). A preview always
   *  answers; the caller enforces it only on apply (ADR 0004). */
  async function writerOf(facts) {
    if (typeof checkCwd !== 'function' || typeof facts.cwd !== 'string' || facts.cwd === '') return 'clear'
    const liveness = await checkCwd({ cwd: facts.cwd })
    return liveness?.state === 'live' ? 'busy' : liveness?.state === 'unknown' ? 'unverified' : 'clear'
  }

  /**
   * The standalone restore's preflight (#38). It shares the redo's owned,
   * checkpoint, in-flight, cwd and writer rules but needs only the rewind
   * anchor: the action never cuts the conversation, so there is no fork cut
   * and no child session.
   */
  async function rewindPreflight(sessionId, turnId, { preview = false, acknowledgeWriter = false } = {}) {
    const facts = await factsOf(sessionId)
    const lease = leaseOf(sessionId) ?? facts.lease ?? 'owned'
    if (lease !== 'owned') {
      throw new SessionError('lease-conflict', `session ${sessionId} is ${lease}`, { sessionId, lease })
    }
    assertLive(sessionId, facts)
    const record = registry && typeof registry.get === 'function' ? registry.get(sessionId) : null

    const events = await readEvents(sessionId)
    if (events === null) {
      throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
    }
    const index = turnNumberOf(turnId)
    if (index === null || index < 1) {
      throw new SessionError('bad-request', `a file restore needs a turn id: ${turnId}`, { turnId })
    }
    // Only a completed turn has a settled boundary to restore before.
    if (!cutSeqOf(events, turnId)) {
      throw new SessionError('invalid-state', `turn ${turnId} is not completed; its files cannot be restored`, {
        reason: 'not-completed',
        sessionId,
        turnId,
      })
    }

    const anchor = await readAnchor(sessionId, turnId)
    if (!anchor || typeof anchor.rewind !== 'string' || anchor.rewind === '') {
      throw new SessionError(
        'invalid-state',
        `turn ${turnId} has no rewind anchor; file restore is disabled rather than guessed`,
        { reason: 'missing-anchor', sessionId, turnId },
      )
    }
    if (anchor.checkpointOwner === 'inherited') {
      throw new SessionError(
        'inherited-no-checkpoint',
        `turn ${turnId} inherits its file checkpoint from an earlier session; this turn has no rewindable checkpoint`,
        { sessionId, turnId },
      )
    }
    if (anchor.checkpointOwner !== 'child-native') {
      throw new SessionError(
        'invalid-state',
        `turn ${turnId} has no file checkpoint; its files cannot be restored`,
        { reason: 'missing-checkpoint', sessionId, turnId },
      )
    }

    if (facts.running) {
      throw new SessionError('turn-in-progress', 'a turn is already running in this session', { sessionId })
    }
    // Same cwd fact the redo compares; a canvas-created session has no stored
    // expectation until the runtime binding lands (#38).
    const expectedCwd = record?.importSource?.cwd
    if (expectedCwd && facts.cwd && facts.cwd !== expectedCwd) {
      throw new SessionError('cwd-changed', `session ${sessionId} no longer lives in ${expectedCwd}`, {
        sessionId,
        cwd: facts.cwd,
        expectedCwd,
      })
    }

    const writer = await writerOf(facts)
    if (!preview && writer === 'busy') {
      throw new SessionError('cwd-busy', `another writer is live in ${facts.cwd}`, {
        sessionId,
        cwd: facts.cwd,
      })
    }
    if (!preview && writer === 'unverified' && acknowledgeWriter !== true) {
      throw new SessionError('unverified', `the writer in ${facts.cwd} cannot be confirmed`, {
        sessionId,
        cwd: facts.cwd,
        requiresConfirmation: true,
      })
    }

    // No divergence check here: the redo's predicate compares against a fork
    // cut, and a standalone restore has no cut to hand it (#38). The lifecycle
    // and turn-completion checks above are this action's own boundaries.
    return { facts, events, index, anchor, record, writer }
  }

  /** One low-frequency audit entry per restore. This is not a redo record and
   *  names no child: the action never creates a session. */
  async function recordStandaloneRewind(sessionId, turnId, files, skipped, outcome) {
    if (!registry || typeof registry.recordRewind !== 'function') return
    await registry.recordRewind(sessionId, {
      turnId,
      files: [...files],
      skipped: [...skipped],
      outcome,
      at: now(),
    })
  }

  /** The files are already rewritten when this runs, so ledger and stale-marker
   *  faults must not be reported as a failed restore. The frame may lose its
   *  mismatch warning in that case; the host log/ledger remains the authority
   *  and a later read can recover. */
  async function bestEffortBookkeeping(sessionId, turnId, files, skipped, outcome) {
    try {
      await recordStandaloneRewind(sessionId, turnId, files, skipped, outcome)
    } catch {
      // Best effort: the restore itself already answered.
    }
    // A throw may have written some files even when none were reported, so a
    // failed attempt is marked stale unconditionally.
    if (files.length > 0 || skipped.length > 0 || outcome === 'failed') {
      try {
        await markStale(sessionId, turnId)
      } catch {
        // Same: bookkeeping never overrides the restore's outcome.
      }
    }
  }

  /** The child's lineage and the source's sibling entry. Written as soon as
   *  the child exists, so a crash after the fork is still accountable. */
  async function recordLineage(sessionId, childId, turnId, facts) {
    if (registry && typeof registry.put === 'function') {
      await registry.put(childId, {
        provider: facts.provider ?? provider,
        link: 'linked',
        lineage: { parentSessionId: sessionId, cutTurnId: turnId, kind: 'redo' },
      })
    }
    if (registry && typeof registry.recordBranch === 'function') {
      await registry.recordBranch(sessionId, {
        childSessionId: childId,
        cutTurnId: turnId,
        kind: 'redo',
        at: now(),
      })
    }
  }

  async function saveRedo(sessionId, turnId, patch) {
    if (!registry || typeof registry.recordRedo !== 'function') return
    await registry.recordRedo(sessionId, {
      sourceTurnRef: { sessionId, turnId },
      childSessionId: null,
      status: 'partial',
      skippedLinks: [],
      failedStep: 'rewind',
      affectedFiles: [],
      at: now(),
      ...patch,
    })
  }

  /** Mark the old session stale from N. If an earlier redo already marked an
   *  earlier turn, that earlier marker stays: the conversation is stale from
   *  the oldest rewound turn. */
  async function markStale(sessionId, turnId) {
    if (!registry || typeof registry.put !== 'function') return
    const record = registry.get(sessionId)
    const current = record?.fileStateStaleFromTurnId
    if (current && turnNumberOf(current) <= turnNumberOf(turnId)) return
    await registry.put(sessionId, { fileStateStaleFromTurnId: turnId })
  }

  async function mintChild(sessionId, facts, index, turnId, cut) {
    if (index === 1) {
      if (typeof host.createSession !== 'function') {
        throw unsupported('redo', 'this host cannot mint an empty child session')
      }
      const created = await host.createSession({
        agentPreset: facts.provider ?? provider,
        ...(facts.cwd ? { cwd: facts.cwd } : {}),
      })
      if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
        throw new SessionError('internal', 'the host minted a child without a sessionId', { sessionId })
      }
      return created.sessionId
    }
    if (typeof host.forkSession !== 'function') {
      throw unsupported('redo', 'this host cannot fork sessions')
    }
    const forked = await host.forkSession(sessionId, { atSeq: cut?.atSeq ?? null, turnId })
    if (typeof forked?.sessionId !== 'string' || forked.sessionId === '') {
      throw new SessionError('internal', 'the host forked a session without a sessionId', { sessionId })
    }
    return forked.sessionId
  }

  async function previewRedo(sessionId, turnId) {
    const pre = await preflight(sessionId, turnId, { preview: true })
    const dry = await previewFiles(sessionId, turnId)
    return {
      turnId,
      token: tokenOf(sessionId, turnId, dry.files, dry.skipped),
      files: dry.files,
      skipped: dry.skipped,
      writer: pre.writer,
      checkpointOwner: pre.anchor.checkpointOwner,
    }
  }

  async function redo(sessionId, input = {}) {
    const turnId = input.turnId
    if (typeof turnId !== 'string' || turnId === '') {
      throw new SessionError('bad-request', 'a redo needs a turnId', { sessionId })
    }
    if (typeof input.token !== 'string' || input.token === '') {
      throw new SessionError('bad-request', 'a redo needs the token from its preview', { sessionId, turnId })
    }
    requireRewind('redo')
    return serialize(sessionId, async () => {
      const existing = partialRedoOf(sessionId, turnId)
      // A retry is only meaningful for a child the first attempt already
      // created; an explicit retry with no partial record would silently fork
      // a second child, so it refuses instead.
      if (input.retryRewind === true && !existing) {
        throw new SessionError(
          'invalid-state',
          `no partial redo to retry for ${sessionId}/${turnId}`,
          { reason: 'no-partial-redo', sessionId, turnId },
        )
      }

      const pre = await preflight(sessionId, turnId, { acknowledgeWriter: input.acknowledgeWriter })

      // Dry-run #1, before any session is created. The token the person saw
      // must still describe this exact operation.
      const first = await previewFiles(sessionId, turnId)
      const firstToken = tokenOf(sessionId, turnId, first.files, first.skipped)
      if (firstToken !== input.token) {
        throw new SessionError(
          'invalid-state',
          'the redo preview changed; confirm the current files before retrying',
          {
            reason: 'token-mismatch',
            sessionId,
            turnId,
            token: firstToken,
            files: first.files,
            skipped: first.skipped,
          },
        )
      }

      let childId
      if (existing) {
        childId = existing.childSessionId
      } else {
        childId = await mintChild(sessionId, pre.facts, pre.index, turnId, pre.cut)
        await recordLineage(sessionId, childId, turnId, pre.facts)
        // The child exists now; record the partial before the second dry-run
        // so an interrupted operation is never invisible.
        await saveRedo(sessionId, turnId, {
          childSessionId: childId,
          status: 'partial',
          failedStep: 'rewind',
          affectedFiles: [],
        })
      }

      // Dry-run #2, after the child exists. The fork must not have changed
      // the working tree, but an external writer may have.
      const second = await previewFiles(sessionId, turnId)
      const secondToken = tokenOf(sessionId, turnId, second.files, second.skipped)
      if (secondToken !== firstToken) {
        await saveRedo(sessionId, turnId, {
          childSessionId: childId,
          status: 'partial',
          failedStep: 'rewind',
          // Nothing was applied, but the person still needs to see the set the
          // second dry-run found, including what could not be restored.
          affectedFiles: second.files,
          skippedLinks: second.skipped,
        })
        throw new SessionError(
          'invalid-state',
          'the file preview changed after the fork; confirm the new files before applying',
          {
            reason: 'preview-changed',
            sessionId,
            turnId,
            token: secondToken,
            files: second.files,
            skipped: second.skipped,
            childSessionId: childId,
            cutIndex: pre.index - 1,
          },
        )
      }

      let applied
      try {
        applied = await rewind.apply(sessionId, turnId)
      } catch (error) {
        // A throw is not a clean no-op: the primitive may have written some
        // files before failing, so the old conversation's files are marked
        // stale and the last dry-run's set is what the gate shows.
        await saveRedo(sessionId, turnId, {
          childSessionId: childId,
          status: 'partial',
          failedStep: 'rewind',
          affectedFiles: second.files,
          skippedLinks: second.skipped,
        })
        await markStale(sessionId, turnId)
        return {
          status: 'partial',
          turnId,
          childSessionId: childId,
          cutIndex: pre.index - 1,
          files: second.files,
          skipped: second.skipped,
          failedStep: 'rewind',
          error: messageOf(error),
        }
      }

      const files = [...(applied?.files ?? second.files)]
      const skipped = [...(applied?.skipped ?? second.skipped)]
      const partial = applied?.partial === true || skipped.length > 0
      await saveRedo(sessionId, turnId, {
        childSessionId: childId,
        status: partial ? 'partial' : 'complete',
        failedStep: partial ? 'rewind' : null,
        affectedFiles: files,
        skippedLinks: skipped,
      })
      // Files were actually touched; the old session's conversation no longer
      // describes its working tree.
      if (files.length > 0 || skipped.length > 0) await markStale(sessionId, turnId)
      return {
        status: partial ? 'partial' : 'complete',
        turnId,
        childSessionId: childId,
        cutIndex: pre.index - 1,
        files,
        skipped,
        ...(partial ? { failedStep: 'rewind' } : {}),
      }
    })
  }

  return {
    provider,

    capabilities() {
      return {
        // `rewindFiles` gates both the redo's file half and the standalone
        // restore, so it keeps requiring fork: a forkless host must not
        // advertise a redo whose child can never be minted.
        rewindFiles: hasRewind
          && typeof host.eventsOf === 'function'
          && (typeof host.forkSession === 'function' || typeof host.createSession === 'function'),
      }
    },

    // The provider primitives stay callable on their own (the contract keeps
    // them separate from the composed recipe). A standalone restore is the
    // advanced repair action (#38): it never forks and never edits the
    // conversation. The dry-run and the apply share one confirmation token, so
    // a file set that changed after the person confirmed is refused.
    async previewRewind(sessionId, turnId) {
      requireRewind('previewRewind')
      const pre = await rewindPreflight(sessionId, turnId, { preview: true })
      const dry = await previewFiles(sessionId, turnId)
      return {
        turnId,
        token: rewindTokenOf(sessionId, turnId, dry.files, dry.skipped),
        files: dry.files,
        skipped: dry.skipped,
        writer: pre.writer,
        checkpointOwner: pre.anchor.checkpointOwner,
      }
    },

    async applyRewind(sessionId, turnId, input = {}) {
      requireRewind('applyRewind')
      if (typeof input.token !== 'string' || input.token === '') {
        throw new SessionError('bad-request', 'a file restore needs the token from its preview', {
          sessionId,
          turnId,
        })
      }
      return serialize(sessionId, async () => {
        const pre = await rewindPreflight(sessionId, turnId, {
          acknowledgeWriter: input.acknowledgeWriter === true,
        })
        // Re-run the dry-run under the session's writer lock; the token binds
        // the files the person actually confirmed.
        const dry = await previewFiles(sessionId, turnId)
        const token = rewindTokenOf(sessionId, turnId, dry.files, dry.skipped)
        if (token !== input.token) {
          throw new SessionError(
            'invalid-state',
            'the file preview changed; confirm the current files before restoring',
            {
              reason: 'token-mismatch',
              sessionId,
              turnId,
              token,
              files: dry.files,
              skipped: dry.skipped,
              // The dialog refreshes these facts with the new file set, so a
              // writer that turned busy is never re-rendered as clear.
              writer: pre.writer,
              checkpointOwner: pre.anchor.checkpointOwner,
            },
          )
        }

        let applied
        try {
          applied = await rewind.apply(sessionId, turnId)
        } catch (error) {
          // A throw is not a clean no-op: the primitive may have written some
          // files, so the conversation no longer matches its working tree.
          // Bookkeeping is best effort: the original failure is what the
          // person needs to see.
          await bestEffortBookkeeping(sessionId, turnId, dry.files, dry.skipped, 'failed')
          throw asSessionError(error)
        }

        const files = [...(applied?.files ?? dry.files)]
        const skipped = [...(applied?.skipped ?? dry.skipped)]
        const partial = applied?.partial === true || skipped.length > 0
        // The files already moved. A registry/storage fault here must not turn
        // a completed restore into a reported failure; the result still says
        // what was restored.
        await bestEffortBookkeeping(
          sessionId, turnId, files, skipped, partial ? 'partial' : 'applied',
        )
        return {
          turnId,
          files,
          skipped,
          status: partial ? 'partial' : 'complete',
          ...(partial ? { partial: true } : {}),
        }
      })
    },

    previewRedo,
    redo,
  }
}
