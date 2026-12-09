// The import core (#40, ADR 0003): one-time takeover of an external provider
// session.
//
// An import is not a mirror. The host creates a new DSH session under a
// deterministic id, seeds the provider transcript into it once at creation,
// links the provider session, and makes the DSH session the sole writer from
// then on. Nothing here ever writes back to, or deletes, the provider session.
//
// The driver is pure orchestration over four injected collaborators:
//
//   source    reads a provider transcript by session id (or answers
//             `source-unreadable` before anything is created);
//   host      resolves a registered workspace, creates the seeded DSH session
//             under the id it is given, and attaches it to that workspace;
//   registry  persists the import record: source facts, generation, lease,
//             the `reserved → created → attached → ready` step, and anchors;
//   liveness  the writer check from #27 (live / unknown / none).
//
// Steps are persisted as they complete. A failed or interrupted import
// resumes from its last completed step on the next call with the same
// generation: the deterministic id makes creation idempotent, and no step is
// ever rolled back.

import { createHash } from 'node:crypto'
import { SessionError, asSessionError, createSessionQueue } from './contract.js'
import { isSyntheticUserLine } from './transcript-lines.js'

export { isSyntheticUserLine } from './transcript-lines.js'

/** The deterministic DSH session id for one import generation. */
export function importSessionId(provider, providerSessionId, generation = 0) {
  const digest = createHash('sha256')
    .update(`${provider}\0${providerSessionId}\0${generation}`)
    .digest('hex')
  return `session-import-${digest.slice(0, 32)}`
}

/**
 * The seed turns of a provider transcript: synthetic user rows dropped, DSH
 * turn ids assigned by position after filtering (`turn-1`, `turn-2`, …), so
 * the same transcript always seeds the same ids.
 */
export function filterSeedTurns(turns) {
  const kept = (Array.isArray(turns) ? turns : []).filter(
    (turn) => turn && typeof turn === 'object' && !isSyntheticUserLine(turn.question),
  )
  return kept.map((turn, position) => ({
    turnId: `turn-${position + 1}`,
    question: typeof turn.question === 'string' ? turn.question : '',
    answer: typeof turn.answer === 'string' ? turn.answer : '',
    providerTurnId: turn.providerTurnId ?? null,
    providerIndex: Number.isInteger(turn.providerIndex) ? turn.providerIndex : position,
    rewind: turn.rewind ?? null,
    fork: turn.fork ?? null,
  }))
}

const SOURCE_KEY = (provider, providerSessionId) => `${provider}\0${providerSessionId}`

function generationOf(input) {
  const generation = input.generation ?? 0
  if (!Number.isInteger(generation) || generation < 0) {
    throw new SessionError('bad-request', 'generation must be a non-negative integer', { generation })
  }
  return generation
}

/**
 * Create the import driver.
 *
 * @param {object} options
 * @param {{ read: (request: object) => Promise<object> }} options.source
 * @param {object} options.host - `resolveWorkspace`, `createImportedSession`,
 *   `attachWorkspace`, and optionally `importedSessionExists`.
 * @param {object} options.registry - the session registry.
 * @param {{ checkSource: (input: object) => Promise<object> }} options.liveness
 * @param {string} [options.provider] - the default provider id.
 * @param {object} [options.logger]
 */
export function createImportDriver({
  source,
  host,
  registry,
  liveness,
  // The shared divergence tracker (#42). Import compares the source's current
  // leaf with the persisted baseline before opening an existing generation;
  // a mismatch is recorded, not thrown: the caller chooses the exit.
  divergence = null,
  provider: defaultProvider = 'claude',
  logger = console,
} = {}) {
  if (!source || typeof source.read !== 'function') throw new TypeError('import driver needs a source')
  if (!host || typeof host.createImportedSession !== 'function') throw new TypeError('import driver needs a host')
  if (!registry) throw new TypeError('import driver needs a registry')
  if (!liveness || typeof liveness.checkSource !== 'function') throw new TypeError('import driver needs a liveness detector')

  // Same-source imports are single-flight; different sources run concurrently.
  // Keyed by the provider session, not the id of a generation, because the
  // writer check and the source read are the same fact for all generations.
  const serializeSource = createSessionQueue()

  function assertInput(input) {
    const provider = input?.provider ?? defaultProvider
    const providerSessionId = input?.providerSessionId
    if (typeof providerSessionId !== 'string' || providerSessionId === '') {
      throw new SessionError('bad-request', 'importSession needs a providerSessionId', { provider })
    }
    if (typeof provider !== 'string' || provider === '') {
      throw new SessionError('bad-request', 'importSession needs a provider', { providerSessionId })
    }
    return { provider, providerSessionId }
  }

  async function readSource({ provider, providerSessionId, cwd }) {
    let transcript
    try {
      transcript = await source.read({ provider, providerSessionId, cwd })
    } catch (error) {
      throw asSessionError(error)
    }
    if (!transcript || typeof transcript !== 'object') {
      throw new SessionError('source-unreadable', `the provider session ${providerSessionId} has no transcript`, {
        provider,
        providerSessionId,
      })
    }
    return transcript
  }

  async function resolveWorkspace(cwd) {
    if (typeof cwd !== 'string' || cwd === '') {
      throw new SessionError('workspace-unregistered', 'the imported session has no working directory', { cwd })
    }
    const workspace = await host.resolveWorkspace(cwd)
    if (!workspace?.workspaceId) {
      throw new SessionError('workspace-unregistered', `the working directory ${cwd} is not a registered workspace`, { cwd })
    }
    return workspace
  }

  /** The writer tri-state is a lock decision, not a refusal: a provably live
   *  source or an unprovable one still imports, as a read-only snapshot. */
  async function writerFacts({ providerSessionId }) {
    const result = await liveness.checkSource({ providerSessionId })
    const lockReason = result?.reason ?? null
    const lease = result?.state === 'none' ? 'owned' : 'observed'
    return { lease, lockReason, liveness: result?.state ?? 'unknown' }
  }

  async function persistAnchors(sessionId, turns) {
    for (const turn of turns) {
      await registry.saveTurnAnchor(sessionId, turn.turnId, {
        providerTurnId: turn.providerTurnId,
        providerIndex: turn.providerIndex,
        rewind: turn.rewind,
        fork: turn.fork,
      })
    }
  }

  async function finish({ sessionId, generation, transcript, turns, workspace, existing, writer }) {
    const state = registry.get(sessionId)?.importState ?? null
    // `reused` means this call opened what an earlier one built. A retry that
    // completes creation is not a reuse even though a reserved record existed.
    let minted = false

    if (state !== 'created' && state !== 'attached' && state !== 'ready') {
      const exists = typeof host.importedSessionExists === 'function'
        ? await host.importedSessionExists(sessionId)
        : false
      if (!exists) {
        await host.createImportedSession({
          sessionId,
          provider: transcript.provider ?? null,
          providerSessionId: transcript.providerSessionId,
          cwd: workspace.cwd,
          workspaceId: workspace.workspaceId,
          title: transcript.title ?? null,
          leaf: transcript.leaf ?? null,
          turns,
        })
        minted = true
      }
      // The anchors describe exactly the turns this creation seeded. Writing
      // them here (not in the attach step) keeps a resumed import from
      // anchoring turns the provider added after the seed.
      await persistAnchors(sessionId, turns)
      await registry.put(sessionId, { importState: 'created' })
    }

    if (state !== 'attached' && state !== 'ready') {
      await host.attachWorkspace(sessionId, workspace.workspaceId)
      await registry.put(sessionId, { importState: 'attached' })
    }

    await registry.put(sessionId, { importState: 'ready' })

    logger?.info?.(
      `[dsh-unified-canvas] imported ${transcript.providerSessionId} as ${sessionId} ` +
        `(generation ${generation}, ${turns.length} turns, ${writer.lease}${writer.lockReason ? `/${writer.lockReason}` : ''})`,
    )
    return {
      sessionId,
      generation,
      providerSessionId: transcript.providerSessionId,
      reused: Boolean(existing) && !minted,
      divergence: registry.get(sessionId)?.divergence ?? null,
    }
  }

  /** A new generation is legal only when the generation it replaces exists
   *  and is divergent or converted (ADR 0003). Deleting a session never
   *  unlocks generation + 1; the same generation still resumes in place. */
  async function assertGeneration({ provider, providerSessionId, generation }) {
    if (generation === 0) return
    const sessionId = importSessionId(provider, providerSessionId, generation)
    const target = registry.get(sessionId)
    if (target?.importState === 'ready') return
    // An interrupted generation+1 resumes in place: the eligibility was
    // already decided when it was opened, and a later cleared divergence must
    // not strand its reserved/created/attached record.
    if (target?.importState === 'reserved'
      || target?.importState === 'created'
      || target?.importState === 'attached') return
    const previousId = importSessionId(provider, providerSessionId, generation - 1)
    const previous = registry.get(previousId)
    if (!previous || previous.importState !== 'ready' || !(previous.divergence || previous.converted)) {
      throw new SessionError(
        'invalid-state',
        `generation ${generation} of ${providerSessionId} is not allowed yet`,
        {
          reason: 'generation-not-allowed',
          sessionId,
          generation,
          previousSessionId: previous?.sessionId ?? null,
        },
      )
    }
  }

  async function run({ provider, providerSessionId, generation, input }) {
    const sessionId = importSessionId(provider, providerSessionId, generation)
    const existing = registry.get(sessionId)
    if (existing?.importState === 'ready') {
      // Opening the same generation is one of the agreed check points (#42):
      // the source may have moved since the import. A mismatch is persisted
      // so the canvas can offer the two exits; it never creates a new session.
      if (divergence) await divergence.check(sessionId)
      return {
        sessionId,
        generation,
        providerSessionId,
        reused: true,
        divergence: divergence?.of?.(sessionId) ?? registry.get(sessionId)?.divergence ?? null,
      }
    }

    // A resumed import keeps the writer facts it already recorded; re-checking
    // would turn a persisted lock into a different answer mid-takeover.
    const transcript = await readSource({ provider, providerSessionId, cwd: input.cwd })
    // The target the user picked in the dialog is authoritative: the file's
    // recorded cwd can be stale, and importing into it would either fail as
    // unregistered or land in a workspace the user did not choose.
    const cwd = input.cwd ?? transcript.cwd
    const workspace = await resolveWorkspace(cwd)
    const writer = existing
      ? { lease: existing.lease, lockReason: existing.lockReason }
      : await writerFacts({ providerSessionId })
    const turns = filterSeedTurns(transcript.turns)

    await registry.put(sessionId, {
      provider,
      providerSessionId,
      link: 'linked',
      importSource: {
        provider,
        providerSessionId,
        title: transcript.title ?? input.title ?? null,
        cwd,
        leaf: transcript.leaf ?? null,
      },
      generation,
      importState: existing?.importState ?? 'reserved',
      lease: writer.lease,
      lockReason: writer.lockReason,
      // A fresh generation starts from the leaf it just read; a resumed
      // import keeps whatever a previous explicit check recorded.
      ...(existing ? {} : { divergence: null }),
    })

    return finish({
      sessionId,
      generation,
      transcript: { ...transcript, cwd },
      turns,
      workspace,
      existing,
      writer,
    })
  }

  function importSession(input = {}) {
    const { provider, providerSessionId } = assertInput(input)
    const generation = generationOf(input)
    return serializeSource(SOURCE_KEY(provider, providerSessionId), async () => {
      try {
        await assertGeneration({ provider, providerSessionId, generation })
        return await run({ provider, providerSessionId, generation, input })
      } catch (error) {
        throw asSessionError(error)
      }
    })
  }

  /** The divergence exit: open the next generation of the same source. The
   *  caller may name the generation; otherwise it is one past the highest
   *  generation this registry knows. The import driver still enforces that
   *  the previous generation is divergent or converted. */
  /** The highest-generation record of a provider session, or null. The
   *  generation lookup and the scan's imported facts must agree on which
   *  record is current. */
  function latestRecordOf(records) {
    return (Array.isArray(records) ? records : []).reduce((best, candidate) => {
      const generation = Number.isInteger(candidate?.record?.generation) ? candidate.record.generation : 0
      const bestGeneration = Number.isInteger(best?.record?.generation) ? best.record.generation : -1
      return generation > bestGeneration ? candidate : best
    }, null)
  }

  function importGeneration(input = {}) {
    const { provider, providerSessionId } = assertInput(input)
    if (input.generation !== undefined && input.generation !== null) {
      return importSession({ ...input, provider, providerSessionId })
    }
    const records = typeof registry.findByProviderSession === 'function'
      ? registry.findByProviderSession(provider, providerSessionId)
      : []
    const latest = latestRecordOf(records)
    if (!latest) {
      throw new SessionError('not-found', `no imported session for ${providerSessionId}`, {
        provider,
        providerSessionId,
      })
    }
    const generation = Number.isInteger(latest.record?.generation) ? latest.record.generation : 0
    return importSession({ ...input, provider, providerSessionId, generation: generation + 1 })
  }

  /** Facts the host already holds about one provider session: an existing
   *  import record (any state) and its highest generation. Scan is read-only,
   *  so this only reads the registry. */
  function importedFactsOf(provider, providerSessionId) {
    const records = typeof registry.findByProviderSession === 'function'
      ? registry.findByProviderSession(provider, providerSessionId)
      : []
    const latest = latestRecordOf(records)
    if (!latest) return { importedSessionId: null, importState: null, generation: null }
    return {
      importedSessionId: latest.sessionId ?? null,
      importState: latest.record?.importState ?? null,
      generation: Number.isInteger(latest.record?.generation) ? latest.record.generation : 0,
    }
  }

  /** One bulk writer check per scan; a liveness port without the bulk method
   *  falls back to one check per source. Neither ever writes. */
  async function livenessLookupOf(sessions) {
    const ids = sessions.map((session) => session.providerSessionId)
    if (typeof liveness.checkSources === 'function') {
      const answers = await liveness.checkSources(ids)
      return (id) => answers.get(id)?.state ?? 'unknown'
    }
    const answers = new Map()
    for (const id of ids) {
      const answer = await liveness.checkSource({ providerSessionId: id })
      answers.set(id, answer?.state ?? 'unknown')
    }
    return (id) => answers.get(id) ?? 'unknown'
  }

  /**
   * The upstream ancestors of `providerSessionId`, root first (#41).
   *
   * Recurse over the scan's session-level parent links, deduplicating by
   * provider session id (a resume chain can be replayed or cycle). The
   * recursion boundary is the root or a session whose import is already
   * `ready`: that session is shown as the boundary, and nothing above it is
   * brought along, because those turns are already in DSH. A recoverable
   * ancestor is included so the batch resumes it. `truncated` records that
   * the walk stopped because a parent (or the cycle) broke the chain rather
   * than reaching the root, so the dialog can say the tree is partial.
   */
  function upstreamOf(sessions, providerSessionId) {
    const byId = new Map(sessions.map((session) => [session.providerSessionId, session]))
    const seen = new Set([providerSessionId])
    const chain = []
    let truncated = false
    let current = byId.get(providerSessionId) ?? null
    while (current && current.parentProviderSessionId) {
      const parentId = current.parentProviderSessionId
      if (seen.has(parentId)) {
        truncated = true
        break
      }
      const parent = byId.get(parentId)
      if (!parent) {
        truncated = true
        break
      }
      seen.add(parentId)
      chain.push(parent)
      if (parent.importState === 'ready') break
      current = parent
    }
    return { chain: chain.reverse(), truncated }
  }

  /**
   * List provider sessions for the import dialog (#41). Read-only and
   * retryable; a per-entry failure the source recovered from is a count here,
   * while an unreadable provider directory throws `source-unreadable`.
   *
   * @param {{provider?: string, providerSessionId?: string, includeUpstream?: boolean}} [input]
   */
  async function scanExternalSessions(input = {}) {
    const provider = input.provider ?? defaultProvider
    let raw
    try {
      raw = await source.scan({ provider })
    } catch (error) {
      throw asSessionError(error)
    }
    const entries = Array.isArray(raw?.sessions) ? raw.sessions : []
    const livenessStateOf = await livenessLookupOf(entries)
    const sessions = entries.map((entry) => {
      const providerSessionId = entry.providerSessionId
      const imported = importedFactsOf(provider, providerSessionId)
      return {
        provider: entry.provider ?? provider,
        providerSessionId,
        title: entry.title ?? null,
        cwd: entry.cwd ?? null,
        updatedAt: entry.updatedAt ?? null,
        liveness: livenessStateOf(providerSessionId),
        turnCount: Number.isInteger(entry.turnCount) ? entry.turnCount : 0,
        skippedLines: Number.isInteger(entry.skippedLines) ? entry.skippedLines : 0,
        parentProviderSessionId: entry.parentProviderSessionId ?? null,
        importedSessionId: imported.importedSessionId,
        importState: imported.importState,
        generation: imported.generation,
      }
    })
    const result = {
      provider,
      sessions,
      skippedSessions: Array.isArray(raw?.skipped) ? raw.skipped.length : 0,
    }
    const includeUpstream = input.includeUpstream === true
      || input.includeUpstream === '1'
      || input.includeUpstream === 'true'
    if (includeUpstream) {
      const target = typeof input.providerSessionId === 'string' ? input.providerSessionId : ''
      if (target === '') {
        throw new SessionError('bad-request', 'includeUpstream needs a providerSessionId', { provider })
      }
      const upstream = upstreamOf(sessions, target)
      result.upstream = upstream.chain
      result.upstreamTruncated = upstream.truncated
    }
    return result
  }

  return { provider: defaultProvider, importSession, importGeneration, scanExternalSessions }
}
