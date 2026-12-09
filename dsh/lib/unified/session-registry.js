// The authoritative host-side session registry (ADR 0005, #26).
//
// Two DSH storage domains under `$DSH_HOME/storages`, opened through
// `ctx.storageDomain`:
//
//   canvas_sessions  `single` layout, metadata: provider + provider session,
//                    import source and generation, home canvas, converted
//                    canvas, lease/lock/divergence facts, lineage, import
//                    state, orphan/tombstone, and the low-frequency
//                    branch/rewind/subagent ledger.
//   canvas_turns     `per-record` layout, one document per DSH session: the
//                    turn refs (DSH turnId → provider position), the rewind
//                    and fork anchors, and the checkpoint owner.
//
// Writes are lifecycle-scoped: a turn anchor rewrites only that session's
// turn document; nothing here records per-turn timestamps or counters. A
// corrupt turn document reads as absent (its record is moved aside by the
// storage layer); a corrupt or future-version metadata unit fails the open,
// the registry degrades to `unregistered`, and it never overwrites the
// medium. An orphaned record keeps its anchors and lineage until an explicit
// `forget`.
//
// One DSH host process owns `$DSH_HOME`; the JSON backend is last-write-wins
// and does not coordinate across hosts, so this registry assumes a single
// host writer. A breaking schema change declares a NEW domain name and copies
// records; it never rewrites an existing domain in place.

import { z } from 'zod'
import {
  SessionError,
  createSessionQueue,
  importSourceOf,
  messageOf,
  registrySetAside,
  sessionState,
} from './contract.js'

/** Domain name for authoritative session metadata. Breaking schema changes
 *  declare a NEW name and copy records; they never rewrite this one in place. */
export const SESSIONS_DOMAIN = 'canvas_sessions'
/** Domain name for the per-session turn-anchor documents. */
export const TURNS_DOMAIN = 'canvas_turns'

/**
 * Format versions. `compatibleVersions` lists older stamps the current
 * schemas still accept; every field added since those versions carries a
 * default, so an old record parses into the current shape without a rewrite.
 */
const DOMAIN_VERSION = 1
// v0 is the pre-release draft: its records carry only the fields it knew.
// Every field added since then defaults, so the current schemas accept the
// old stamp without rewriting it on read.
const COMPATIBLE_VERSIONS = [0]

const nullableString = z.string().nullable().default(null)

const importSource = z.object({
  provider: z.string(),
  providerSessionId: z.string(),
  title: z.string().nullable().default(null),
  cwd: z.string().nullable().default(null),
  /** The provider's last main-chain entry at import time. Divergence (#42)
   *  compares the source's current leaf against it. */
  leaf: nullableString,
})

const lineage = z.object({
  parentSessionId: z.string(),
  cutTurnId: z.string(),
  kind: z.enum(['branch', 'redo', 'import']),
})

const branchRecord = z.object({
  childSessionId: z.string(),
  cutTurnId: z.string(),
  kind: z.enum(['branch', 'redo']),
  at: z.number().finite().optional(),
})

const rewindRecord = z.object({
  turnId: z.string(),
  files: z.array(z.string()).default([]),
  skipped: z.array(z.string()).default([]),
  outcome: z.enum(['applied', 'partial', 'failed']).default('applied'),
  at: z.number().finite().optional(),
})

/** One redo recipe (#37). `complete` means fork and rewind both finished;
 *  `partial` keeps the child and records which step did not. The record is
 *  keyed by the source turn, so a retry updates it instead of appending a
 *  second account of the same operation. */
const redoRecord = z.object({
  sourceTurnRef: z.object({
    sessionId: z.string(),
    turnId: z.string(),
  }),
  childSessionId: nullableString,
  status: z.enum(['complete', 'partial']).default('partial'),
  skippedLinks: z.array(z.string()).default([]),
  failedStep: z.enum(['fork', 'rewind']).nullable().default(null),
  affectedFiles: z.array(z.string()).default([]),
  at: z.number().finite().optional(),
})

/** ADR 0008's run record: `running`/`approval` are active, the rest terminal.
 *  `parentSessionId` repeats the ledger's session key so a record exported on
 *  its own still names its owner (#47). Timestamps are epoch milliseconds. */
const subagentRecord = z.object({
  runId: z.string(),
  parentSessionId: nullableString,
  sourceBranchNodeId: z.string(),
  providerAgentId: nullableString,
  toolUseId: nullableString,
  dispatchTurnId: nullableString,
  status: z.enum([
    'running',
    'approval',
    'completed',
    'empty',
    'failed',
    'permission',
    'cancelled',
    'timeout',
    'interrupted',
  ]).default('running'),
  startedAt: z.number().finite().nullable().default(null),
  endedAt: z.number().finite().nullable().default(null),
  result: nullableString,
  usage: z.record(z.string(), z.unknown()).nullable().default(null),
  sidechainPath: nullableString,
  error: nullableString,
  /** How the run executed: the provider's native Agent tool, or the host
   *  fork fallback that takes its own runtime slot. */
  mode: z.enum(['native', 'fallback']).nullable().default(null),
  at: z.number().finite().optional(),
})

/** One authoritative session record. Lifecycle-only: no per-turn counters or
 *  timestamps live here (those belong to the turn document). */
export const sessionRecord = z.object({
  sessionId: z.string(),
  provider: nullableString,
  providerSessionId: nullableString,
  /** The provider-session mapping (ADR 0002). `unlinked` is the honest fact
   *  for a half-built branch whose adapter fork failed and whose DSH child
   *  could not be removed; such a session may be seeded later but is never
   *  presented as forkable (#36). */
  link: z.enum(['linked', 'unlinked']).default('linked'),
  /** Minted by the canvas's new-session dialog. Only these may be discarded
   *  while blank; imports/observed sessions answer `not-canvas-created`. */
  canvasCreated: z.boolean().default(false),
  importSource: importSource.nullable().default(null),
  generation: z.number().int().nonnegative().default(0),
  importState: z.enum(['reserved', 'created', 'attached', 'ready']).nullable().default(null),
  homeCanvasId: nullableString,
  converted: z.object({ canvasId: z.string() }).nullable().default(null),
  lineage: lineage.nullable().default(null),
  /** ADR 0002 lease; `observed` covers a locked import. */
  lease: z.enum(['owned', 'observed']).default('owned'),
  /** Why an observed session may not be written (`source-busy`,
   *  `unverified`, `user-override`); null when observed without a lock fact. */
  lockReason: z.enum(['source-busy', 'unverified', 'user-override']).nullable().default(null),
  /** The provider leaf passed our last write anchor. */
  divergence: z.object({
    providerLeaf: z.string(),
    anchorLeaf: z.string(),
  }).nullable().default(null),
  /** The DSH session no longer exists; anchors and lineage are retained
   *  until an explicit `forget`. */
  orphaned: z.boolean().default(false),
  /** The session's home frame shows its last projection, read-only. */
  tombstone: z.boolean().default(false),
  branches: z.array(branchRecord).default([]),
  rewinds: z.array(rewindRecord).default([]),
  redos: z.array(redoRecord).default([]),
  /** The turn from which this session's file changes were undone by a later
   *  redo. The conversation stays; the frame shows the stale banner and the
   *  user unbinds explicitly (#37, ADR 0004). */
  fileStateStaleFromTurnId: nullableString,
  subagentRuns: z.array(subagentRecord).default([]),
})

/** One turn's provider-native positions. `providerTurnId`/`providerIndex` are
 *  the provider's own location; `rewind` is the user-message uuid used by
 *  file rewind and `fork` the last chain entry used as the fork cut. */
export const turnAnchor = z.object({
  providerTurnId: nullableString,
  providerIndex: z.number().int().nonnegative().nullable().default(null),
  rewind: nullableString,
  fork: nullableString,
  checkpointOwner: z.enum(['child-native', 'inherited']).nullable().default(null),
})

/** One per-session turn document, keyed by DSH session id. */
export const turnRecord = z.object({
  sessionId: z.string(),
  turns: z.record(z.string(), turnAnchor).default({}),
})

/** The `canvas_sessions` declaration: single layout, lifecycle rewrites. */
export const sessionsDomainSpec = Object.freeze({
  name: SESSIONS_DOMAIN,
  version: DOMAIN_VERSION,
  compatibleVersions: COMPATIBLE_VERSIONS,
  layout: 'single',
  tables: { sessions: { valueSchema: sessionRecord } },
})

/** The `canvas_turns` declaration: one document per session, a corrupt
 *  document is moved aside and reads as absent instead of failing the open. */
export const turnsDomainSpec = Object.freeze({
  name: TURNS_DOMAIN,
  version: DOMAIN_VERSION,
  compatibleVersions: COMPATIBLE_VERSIONS,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: { turns: { valueSchema: turnRecord } },
})

/**
 * Open the authoritative registry over an injected `ctx.storageDomain`.
 *
 * A failed metadata open is terminal for the process: the registry reports
 * `unregistered`, reads return nothing, and writes reject without touching
 * the medium (never overwrite a corrupt registry). A failed turn-domain open
 * only costs anchors.
 *
 * @param {object} options
 * @param {object} options.storageDomain - The DSH domain facility (`ctx.storageDomain`).
 * @param {object} [options.logger] - Cordis-style logger; defaults to console.
 * @returns {Promise<object>} the registry handle.
 */
export async function createStorageRegistry({ storageDomain, logger = console } = {}) {
  let sessionsDomain = null
  let turnsDomain = null
  let degraded = null

  if (!storageDomain || typeof storageDomain.open !== 'function') {
    degraded = new TypeError('ctx.storageDomain is not available')
    logger.error(`[dsh-unified-canvas] session registry set aside (unregistered): ${messageOf(degraded)}`)
  } else {
    try {
      sessionsDomain = await storageDomain.open(sessionsDomainSpec)
    } catch (error) {
      degraded = error
      logger.error(`[dsh-unified-canvas] session registry set aside (unregistered): ${messageOf(error)}`)
    }
  }

  if (sessionsDomain) {
    try {
      turnsDomain = await storageDomain.open(turnsDomainSpec)
    } catch (error) {
      logger.warn(`[dsh-unified-canvas] turn anchors unavailable: ${messageOf(error)}`)
    }
  }

  const sessions = sessionsDomain?.table('sessions') ?? null
  const turns = turnsDomain?.table('turns') ?? null
  // Different sessions never wait on each other; one session's turn document
  // is a read-modify-write on its own record.
  const serializeTurn = createSessionQueue()
  let metadataChain = Promise.resolve()

  function assertWritable() {
    if (degraded) throw registrySetAside()
  }

  /** Serialize metadata read-modify-write so concurrent patches do not lose
   *  each other; the domain's own chain serializes durability after this. */
  function mutateMetadata(task) {
    const run = metadataChain.then(task, task)
    metadataChain = run.then(noop, noop)
    return run
  }

  function current(sessionId) {
    return sessions?.get(sessionId) ?? null
  }

  function normalize(currentRecord, patch) {
    return sessionRecord.parse({
      ...(currentRecord ?? { sessionId: patch.sessionId }),
      ...patch,
    })
  }

  async function put(sessionId, patch = {}) {
    assertWritable()
    return mutateMetadata(async () => {
      const next = normalize(current(sessionId), { ...patch, sessionId })
      await sessions.put(sessionId, next)
      return next
    })
  }

  async function saveTurnAnchor(sessionId, turnId, anchor) {
    assertWritable()
    if (!turns) {
      logger.warn('[dsh-unified-canvas] turn anchor not saved: the turn domain is unavailable')
      return false
    }
    return serializeTurn(sessionId, async () => {
      const existing = turns.get(sessionId) ?? { sessionId, turns: {} }
      const next = turnRecord.parse({
        ...existing,
        sessionId,
        turns: {
          ...existing.turns,
          [turnId]: turnAnchor.parse(anchor),
        },
      })
      await turns.put(sessionId, next)
      return true
    })
  }

  function loadTurnAnchor(sessionId, turnId) {
    if (!turns) return undefined
    return turns.get(sessionId)?.turns?.[turnId]
  }

  /** Every anchor a session recorded, in document order. Divergence (#42)
   *  falls back to the last turn that carries a provider leaf when an old
   *  import record predates `importSource.leaf`. */
  function turnAnchorsOf(sessionId) {
    if (!turns) return []
    const document = turns.get(sessionId)
    if (!document) return []
    return Object.entries(document.turns).map(([turnId, anchor]) => ({ turnId, ...anchor }))
  }

  /** Every generation of one provider session, for the generation + 1 exit
   *  and the bridge's path-parameter resolution (#42). */
  function findByProviderSession(provider, providerSessionId) {
    if (!sessions) return []
    // Old records may carry the source facts only under `importSource`; the
    // divergence baseline already accepts them, so generation lookup must too.
    return [...sessions.entries()]
      .filter(([, record]) => {
        const source = importSourceOf(record)
        return source?.providerSessionId === providerSessionId
          && (provider === undefined || provider === null || source.provider === provider)
      })
      .map(([sessionId, record]) => ({ sessionId, record }))
  }

  /** Conditional initial binding: never steal a session already homed elsewhere. */
  async function setHomeCanvas(sessionId, canvasId) {
    assertWritable()
    return mutateMetadata(async () => {
      const record = current(sessionId)
      if (record?.homeCanvasId && record.homeCanvasId !== canvasId) {
        throw new SessionError(
          'home-conflict',
          `session ${sessionId} already belongs to ${record.homeCanvasId}`,
          { sessionId, homeCanvasId: record.homeCanvasId, requested: canvasId },
        )
      }
      const previous = record?.homeCanvasId ?? null
      const next = normalize(record, { sessionId, homeCanvasId: canvasId })
      await sessions.put(sessionId, next)
      return { previous }
    })
  }

  /** Explicit migration: the caller has decided to move the home. */
  async function moveHomeCanvas(sessionId, canvasId) {
    assertWritable()
    return mutateMetadata(async () => {
      const record = current(sessionId)
      const previous = record?.homeCanvasId ?? null
      const next = normalize(record, { sessionId, homeCanvasId: canvasId })
      await sessions.put(sessionId, next)
      return { previous }
    })
  }

  /** In-place conversion to canvas compiled context (#44). The source DSH
   *  session is retained, so the record keeps its lineage and anchors; what
   *  changes is that the home is released, the lease drops to `observed` (a
   *  converted source is never written again) and the `converted` fact points
   *  at the canvas that did it. The first canvas id is sticky: repeating the
   *  call is an idempotent no-op, never a re-home. */
  async function recordConversion(sessionId, canvasId) {
    assertWritable()
    return mutateMetadata(async () => {
      const record = current(sessionId)
      if (!record) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
      const reused = record.converted !== null && record.converted !== undefined
      if (reused) {
        return {
          converted: record.converted,
          lease: record.lease,
          homeCanvasId: record.homeCanvasId ?? null,
          reused: true,
        }
      }
      const next = sessionRecord.parse({
        ...record,
        converted: { canvasId },
        homeCanvasId: null,
        lease: 'observed',
        // A converted source is read-only for a stronger reason than the lock;
        // keeping `lockReason` would report it as `locked` instead.
        lockReason: null,
      })
      await sessions.put(sessionId, next)
      return {
        converted: next.converted,
        lease: next.lease,
        homeCanvasId: next.homeCanvasId ?? null,
        reused: false,
      }
    })
  }

  function sessionsOnCanvas(canvasId) {
    if (!sessions) return []
    return [...sessions.entries()]
      .filter(([, record]) => record.homeCanvasId === canvasId)
      .map(([sessionId]) => sessionId)
  }

  /** Append one low-frequency ledger fact to the session metadata record. */
  async function appendLedger(sessionId, field, entry) {
    assertWritable()
    return mutateMetadata(async () => {
      const record = current(sessionId)
      if (!record) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
      const next = sessionRecord.parse({ ...record, [field]: [...record[field], entry] })
      await sessions.put(sessionId, next)
      return next
    })
  }

  /** A subagent run is one record per run id. A dispatch appends it; every
   *  status/result update rewrites the same entry, so a run's history is the
   *  final record, not a pile of intermediate ones (#47). */
  async function recordSubagentRun(sessionId, entry) {
    assertWritable()
    return mutateMetadata(async () => {
      const record = current(sessionId)
      if (!record) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
      const runs = record.subagentRuns.filter((existing) => existing.runId !== entry?.runId)
      const next = sessionRecord.parse({
        ...record,
        subagentRuns: [...runs, { ...entry, parentSessionId: entry?.parentSessionId ?? sessionId }],
      })
      await sessions.put(sessionId, next)
      return next
    })
  }

  /** Every session record, for the restart reconciliation (#47). */
  function records() {
    if (!sessions) return []
    return [...sessions.entries()].map(([sessionId, record]) => ({ sessionId, record }))
  }

  /** A redo record is one account per source turn: a retry updates the
   *  existing entry (a second retry is the same operation, not a new one). */
  async function recordRedo(sessionId, entry) {
    assertWritable()
    return mutateMetadata(async () => {
      const record = current(sessionId)
      if (!record) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
      const redos = record.redos.filter(
        (existing) => existing.sourceTurnRef.sessionId !== entry?.sourceTurnRef?.sessionId
          || existing.sourceTurnRef.turnId !== entry?.sourceTurnRef?.turnId,
      )
      const next = sessionRecord.parse({ ...record, redos: [...redos, entry] })
      await sessions.put(sessionId, next)
      return next
    })
  }

  /** Reconcile the registry against the DSH sessions that still exist.
   *  A missing session is kept (`orphaned`); a home frame becomes a
   *  `tombstone`. A session that reappears has those flags cleared. Nothing is
   *  deleted: `forget` is the only removal. */
  async function reconcile(existingSessionIds) {
    assertWritable()
    const present = new Set(existingSessionIds ?? [])
    return mutateMetadata(async () => {
      const orphaned = []
      const revived = []
      for (const [sessionId, record] of sessions.entries()) {
        const exists = present.has(sessionId)
        if (!exists && !record.orphaned) {
          const next = sessionRecord.parse({ ...record, orphaned: true, tombstone: Boolean(record.homeCanvasId) })
          await sessions.put(sessionId, next)
          orphaned.push(sessionId)
        } else if (exists && (record.orphaned || record.tombstone)) {
          const next = sessionRecord.parse({ ...record, orphaned: false, tombstone: false })
          await sessions.put(sessionId, next)
          revived.push(sessionId)
        }
      }
      return { orphaned, revived }
    })
  }

  /** The ONLY deletion: removes the metadata record and every turn anchor.
   *  Called by an explicit user action, never by reconcile or a timer. */
  async function forget(sessionId) {
    assertWritable()
    const hadSession = await mutateMetadata(async () => {
      const existed = sessions.get(sessionId) !== undefined
      if (existed) await sessions.delete(sessionId)
      return existed
    })
    let hadTurns = false
    if (turns) {
      hadTurns = await serializeTurn(sessionId, async () => {
        if (turns.get(sessionId) === undefined) return false
        await turns.delete(sessionId)
        return true
      })
    }
    return hadSession || hadTurns
  }

  return {
    /** `ready` or `unregistered`; a degraded registry never overwrites. */
    get status() {
      return degraded ? 'unregistered' : 'ready'
    },
    get(sessionId) {
      return current(sessionId)
    },
    /** The frame/session state (owned…tombstone), or `unregistered` when the
     *  registry is set aside. Distinct from the `status` readiness getter. */
    stateOf(sessionId) {
      if (degraded) return 'unregistered'
      return sessionState(current(sessionId))
    },
    put,
    saveTurnAnchor,
    loadTurnAnchor,
    turnAnchorsOf,
    findByProviderSession,
    setHomeCanvas,
    moveHomeCanvas,
    recordConversion,
    sessionsOnCanvas,
    recordBranch: (sessionId, entry) => appendLedger(sessionId, 'branches', entry),
    recordRewind: (sessionId, entry) => appendLedger(sessionId, 'rewinds', entry),
    recordRedo,
    recordSubagentRun,
    records,
    reconcile,
    forget,
    async close() {
      await Promise.allSettled([sessionsDomain?.close(), turnsDomain?.close()])
    },
  }
}

const noop = () => {}
