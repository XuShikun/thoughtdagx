// The host bridge: the only HTTP surface the unified canvas speaks (#25).
//
// One route per bridge action, a Host-header fence on every one, and a single
// result/error envelope `{ ok, result } | { ok: false, error: { code, ... } }`.
// The bridge never touches a session file; it delegates to the injected
// SessionDriver(s). Actions whose driver hook is absent answer `unsupported`
// with the action name, so the surface is complete before the provider
// implementations land (#28, #30, #31, #40…). The bridge-only actions that
// later tickets own (models #31, generation #35, imports #40-#43, workspace
// pickers #28) are routed here but answer `unsupported`
// until those tickets land; #25 owns the seam, not their behaviour. The
// surface carries no approval answer action: the composer is the only writer
// (ADR 0014).

import {
  ACTION_CAPABILITY,
  SessionError,
  asSessionError,
  importSourceOf,
  registrySetAside,
  statusForError,
  unsupported,
} from './contract.js'
import { createMemoryRegistry } from './registry.js'

const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_EVENT_PAGE = 1000

// The complete action surface. Each route is the only way to reach its action;
// S2 asserts that every BRIDGE_ACTION has one.
const ROUTES = Object.freeze([
  { action: 'create', method: 'POST', pattern: /^\/sessions$/ },
  { action: 'read', method: 'GET', pattern: /^\/sessions\/(?<sessionId>[^/]+)$/ },
  { action: 'subscribe', method: 'GET', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/events$/ },
  { action: 'events', method: 'GET', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/events\/page$/ },
  { action: 'send', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/send$/ },
  { action: 'cancelTurn', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/turns\/(?<turnId>[^/]+)\/cancel$/ },
  { action: 'cancelSubagent', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/subagent\/(?<runId>[^/]+)\/cancel$/ },
  { action: 'fork', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/fork$/ },
  { action: 'previewRewind', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/rewind\/preview$/ },
  { action: 'applyRewind', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/rewind\/apply$/ },
  { action: 'previewRedo', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/redo\/preview$/ },
  { action: 'redo', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/redo$/ },
  { action: 'reconfigureBlankSession', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/blank\/reconfigure$/ },
  { action: 'discardBlankSession', method: 'DELETE', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/blank$/ },
  { action: 'dispatchSubagent', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/subagent$/ },
  { action: 'importSession', method: 'POST', pattern: /^\/imports$/ },
  { action: 'releaseRuntime', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/runtime\/release$/ },
  { action: 'convertSession', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/convert$/ },
  { action: 'setModel', method: 'PATCH', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/model$/ },
  { action: 'setPermissionMode', method: 'PATCH', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/permission$/ },
  { action: 'acquireLease', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/lease$/ },
  { action: 'discoverSources', method: 'GET', pattern: /^\/sources$/ },
  { action: 'scanExternalSessions', method: 'GET', pattern: /^\/imports\/scan$/ },
  { action: 'importGeneration', method: 'POST', pattern: /^\/imports\/(?<importId>[^/]+)\/generation$/ },
  { action: 'recheckAndTakeOver', method: 'POST', pattern: /^\/imports\/(?<importId>[^/]+)\/recheck$/ },
  { action: 'ignoreExternalTurns', method: 'POST', pattern: /^\/imports\/(?<importId>[^/]+)\/ignore$/ },
  { action: 'bindToCanvas', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/bind$/ },
  { action: 'openSession', method: 'POST', pattern: /^\/open-session$/ },
  { action: 'forgetSession', method: 'POST', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/forget$/ },
  // The sidebar reminder: a small pending-approval summary, no payloads (#46).
  { action: 'approvals', method: 'GET', pattern: /^\/approvals$/ },
  { action: 'openHomeCanvas', method: 'GET', pattern: /^\/sessions\/(?<sessionId>[^/]+)\/home-canvas$/ },
  { action: 'migrateHome', method: 'POST', pattern: /^\/migrate-home$/ },
  { action: 'focusFrame', method: 'POST', pattern: /^\/focus-frame$/ },
  { action: 'registerWorkspace', method: 'POST', pattern: /^\/workspaces\/register$/ },
  { action: 'listWorkspaces', method: 'GET', pattern: /^\/workspaces$/ },
  { action: 'pickDirectory', method: 'POST', pattern: /^\/pick-directory$/ },
  { action: 'releaseCanvas', method: 'POST', pattern: /^\/canvas\/release$/ },
  { action: 'listModels', method: 'GET', pattern: /^\/models$/ },
  { action: 'generateCanvas', method: 'POST', pattern: /^\/generate$/ },
])

const DEFAULT_TRUSTED_HOSTS = new Set(['localhost', '127.0.0.1'])

// With the registry set aside the canvas is read-only: these actions may still
// answer, everything else is refused before it can reach a driver or overwrite
// the corrupt medium (ADR 0005).
const READ_ONLY_ACTIONS = new Set([
  'read',
  'events',
  'subscribe',
  'discoverSources',
  'scanExternalSessions',
  'openSession',
  'approvals',
  'openHomeCanvas',
  'focusFrame',
  'listWorkspaces',
  'listModels',
])

export function createCanvasBridge({
  drivers = null,
  registry = createMemoryRegistry(),
  listWorkspaces = null,
  // The shared writer detector (#27). Import (#40), divergence (#42) and the
  // redo/repair preflight (#37/#38) call the same instance; the bridge itself
  // never probes on its own.
  liveness = null,
  // The model catalog (#31). Absent means this host cannot answer `listModels`
  // (the action stays in the surface and answers `unsupported`).
  modelCatalog = null,
  // The running turn of a session, from the host's per-provider turn driver
  // (#30). The canvas cannot see it and the durable log may not have the row
  // yet; home migration refuses while it is non-null (#39).
  runningOf = () => null,
  // Tell every open canvas that a session's home moved (#39). The event is a
  // payload-free refresh signal; readers re-read the authoritative snapshot.
  broadcastHome = () => {},
  // The pending-approval count per session, for the DSH sidebar badge (#46).
  // The sidebar polls this small read; it never receives request payloads.
  pendingApprovals = () => [],
} = {}) {
  const driverMap = drivers ?? {}
  const sessionProviders = new Map()

  function driverFor(sessionId, input) {
    const provider = input?.provider ?? (sessionId ? sessionProviders.get(sessionId) : undefined)
    if (provider && driverMap[provider]) return driverMap[provider]
    const values = Object.values(driverMap)
    if (values.length === 1) return values[0]
    if (values.length === 0) {
      throw new SessionError('unsupported', 'no provider driver is available', {
        reason: 'no-driver',
        sessionId: sessionId ?? null,
        provider: provider ?? null,
      })
    }
    throw new SessionError('invalid-state', `no driver for provider: ${provider ?? '(unknown)'}`, {
      reason: 'unknown-provider',
      sessionId: sessionId ?? null,
      provider: provider ?? null,
    })
  }

  function callDriver(action, driver, method, ...args) {
    const capability = ACTION_CAPABILITY[action]
    if (capability && typeof driver?.capabilities === 'function' && driver.capabilities(args[0])?.[capability] !== true) {
      throw unsupported(action)
    }
    if (typeof driver?.[method] !== 'function') throw unsupported(action)
    return driver[method](...args)
  }

  function requireSessionId(input) {
    if (typeof input?.sessionId !== 'string' || input.sessionId === '') {
      throw new SessionError('bad-request', 'the route needs a session id')
    }
    return input.sessionId
  }

  /** The host facts a create/import result already carries; import progress
   *  beyond these belongs to the import actions, not to `remember`. */
  function sessionFacts(result) {
    const facts = {}
    if (typeof result?.generation === 'number') facts.generation = result.generation
    if (typeof result?.providerSessionId === 'string') facts.providerSessionId = result.providerSessionId
    return facts
  }

  /** The import routes accept either the DSH session id or the provider
   *  session id; an existing record supplies the other half. */
  function importRecordOf(input) {
    const importId = typeof input.importId === 'string' ? input.importId : null
    const record = importId && typeof registry?.get === 'function' ? registry.get(importId) : null
    return { importId, record }
  }

  async function remember(sessionId, provider, homeCanvasId = null, facts = {}) {
    if (provider) sessionProviders.set(sessionId, provider)
    if (typeof registry?.put === 'function') {
      await registry.put(sessionId, { provider: provider ?? null, ...facts })
    }
    // Initial placement is conditional: never overwrite another canvas's home.
    // A lost conditional write (`conflict`, two canvases placing at once) is
    // retried once; the registry's write rereads under its metadata lock, and
    // a real competing home answers `home-conflict` instead.
    if (homeCanvasId && typeof registry?.setHomeCanvas === 'function') {
      try {
        await registry.setHomeCanvas(sessionId, homeCanvasId)
      } catch (error) {
        const normalized = asSessionError(error)
        if (normalized.code !== 'conflict') throw normalized
        await registry.setHomeCanvas(sessionId, homeCanvasId)
      }
    }
  }

  const handlers = {
    async create(input) {
      if (typeof input?.provider !== 'string' || input.provider === '') {
        throw new SessionError('bad-request', 'create needs a provider')
      }
      const driver = driverFor(null, input)
      const created = await callDriver('create', driver, 'create', input)
      // A session minted by the canvas is the only kind the blank actions may
      // discard; imported/observed sessions never carry this fact (#28).
      await remember(created.sessionId, input.provider, input.canvasId ?? null, {
        ...sessionFacts(created),
        canvasCreated: true,
      })
      return created
    },

    async read(input) {
      const sessionId = requireSessionId(input)
      return callDriver('read', driverFor(sessionId, input), 'read', sessionId)
    },

    async events(input) {
      const sessionId = requireSessionId(input)
      const driver = driverFor(sessionId, input)
      if (typeof driver?.events !== 'function') throw unsupported('events')
      const since = toNumber(input.since, 0)
      const limit = Math.min(Math.max(toNumber(input.limit, 200), 1), MAX_EVENT_PAGE)
      const events = []
      for await (const event of driver.events(sessionId, since)) {
        events.push(event)
        if (events.length >= limit) break
      }
      const cursor = events.reduce((max, event) => Math.max(max, toNumber(event?.revision, 0)), since)
      return { events, cursor }
    },

    async send(input) {
      const sessionId = requireSessionId(input)
      return callDriver('send', driverFor(sessionId, input), 'send', sessionId, input)
    },

    async cancelTurn(input) {
      const sessionId = requireSessionId(input)
      return callDriver('cancelTurn', driverFor(sessionId, input), 'cancelTurn', sessionId, input.turnId)
    },

    async fork(input) {
      const sessionId = requireSessionId(input)
      const driver = driverFor(sessionId, input)
      // The seed choice travels with the request; without it the driver
      // refuses an unlinked source (#36).
      const child = await callDriver('fork', driver, 'fork', sessionId, input.cut, { seed: input.seed })
      const provider = sessionProviders.get(sessionId)
        ?? input.provider
        ?? registry?.get?.(sessionId)?.provider
        ?? null
      // The child appears in the caller's canvas. Its lineage was written by
      // the driver; `remember` only adds the frame's home.
      await remember(child.sessionId, provider, input.canvasId ?? null, sessionFacts(child))
      return child
    },

    async previewRewind(input) {
      const sessionId = requireSessionId(input)
      return callDriver('previewRewind', driverFor(sessionId, input), 'previewRewind', sessionId, input.turnId)
    },

    async applyRewind(input) {
      const sessionId = requireSessionId(input)
      return callDriver('applyRewind', driverFor(sessionId, input), 'applyRewind', sessionId, input.turnId, {
        token: input.token,
        ...(input.acknowledgeWriter === true ? { acknowledgeWriter: true } : {}),
      })
    },

    async previewRedo(input) {
      const sessionId = requireSessionId(input)
      return callDriver('previewRedo', driverFor(sessionId, input), 'previewRedo', sessionId, input.turnId)
    },

    async redo(input) {
      const sessionId = requireSessionId(input)
      const driver = driverFor(sessionId, input)
      const result = await callDriver('redo', driver, 'redo', sessionId, {
        turnId: input.turnId,
        token: input.token,
        ...(input.acknowledgeWriter === true ? { acknowledgeWriter: true } : {}),
        ...(input.retryRewind === true ? { retryRewind: true } : {}),
      })
      // The child appears in the caller's canvas; its lineage and redo record
      // were written by the driver, `remember` only adds the frame's home.
      if (typeof result?.childSessionId === 'string') {
        const provider = sessionProviders.get(sessionId)
          ?? input.provider
          ?? registry?.get?.(sessionId)?.provider
          ?? null
        await remember(result.childSessionId, provider, input.canvasId ?? null)
      }
      return result
    },

    async reconfigureBlankSession(input) {
      const sessionId = requireSessionId(input)
      const result = await callDriver('reconfigureBlankSession', driverFor(sessionId, input), 'reconfigureBlankSession', sessionId, input)
      const record = registry?.get?.(sessionId)
      const provider = typeof input.provider === 'string' ? input.provider : record?.provider ?? null
      if (result?.sessionId && result.sessionId !== sessionId) {
        // A cwd change mints a replacement blank. The frame (and the home
        // canvas) moves to it; the old blank stays registered for history
        // but no longer owns a frame. Only after the replacement answered,
        // so a conflict leaves the original ownership untouched.
        const homeCanvasId = record?.homeCanvasId ?? null
        await remember(result.sessionId, provider, homeCanvasId, { canvasCreated: true })
        if (homeCanvasId && typeof registry?.moveHomeCanvas === 'function') {
          await registry.moveHomeCanvas(sessionId, null)
        }
      } else if (typeof input.provider === 'string') {
        // Same session id: the preset changed in place.
        await remember(sessionId, input.provider)
      }
      return result
    },

    async discardBlankSession(input) {
      const sessionId = requireSessionId(input)
      return callDriver('discardBlankSession', driverFor(sessionId, input), 'discardBlankSession', sessionId)
    },

    async dispatchSubagent(input) {
      const sessionId = requireSessionId(input)
      return callDriver('dispatchSubagent', driverFor(sessionId, input), 'dispatchSubagent', sessionId, input)
    },

    async cancelSubagent(input) {
      const sessionId = requireSessionId(input)
      return callDriver(
        'cancelSubagent',
        driverFor(sessionId, input),
        'cancelSubagent',
        sessionId,
        input.runId,
      )
    },

    async importSession(input) {
      const driver = driverFor(null, input)
      const created = await callDriver('importSession', driver, 'importSession', input)
      await remember(created.sessionId, input.provider ?? null, input.canvasId ?? null, sessionFacts(created))
      return created
    },

    // ── import recovery (#42) ──
    // The route's `importId` may be the DSH session id or the provider
    // session id; an existing record supplies the other half.
    async importGeneration(input) {
      const { importId, record } = importRecordOf(input)
      const providerSessionId = typeof input.providerSessionId === 'string' && input.providerSessionId !== ''
        ? input.providerSessionId
        : importSourceOf(record)?.providerSessionId ?? importId
      if (typeof providerSessionId !== 'string' || providerSessionId === '') {
        throw new SessionError('bad-request', 'importGeneration needs a provider session id')
      }
      // The driver owns "one past the newest known generation"; only an
      // explicit generation is forwarded from this layer.
      const generation = typeof input.generation === 'number' ? input.generation : undefined
      const created = await callDriver('importGeneration', driverFor(null, input), 'importGeneration', {
        ...input,
        providerSessionId,
        ...(generation === undefined ? {} : { generation }),
      })
      await remember(
        created.sessionId,
        input.provider ?? record?.provider ?? null,
        input.canvasId ?? null,
        sessionFacts(created),
      )
      return created
    },

    async recheckAndTakeOver(input) {
      const { importId, record } = importRecordOf(input)
      const sessionId = input.sessionId ?? record?.sessionId ?? importId
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new SessionError('bad-request', 'recheckAndTakeOver needs a session id')
      }
      return callDriver(
        'recheckAndTakeOver',
        driverFor(sessionId, input),
        'recheckAndTakeOver',
        sessionId,
        { force: input.force === true },
      )
    },

    async ignoreExternalTurns(input) {
      const { importId, record } = importRecordOf(input)
      const sessionId = input.sessionId ?? record?.sessionId ?? importId
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new SessionError('bad-request', 'ignoreExternalTurns needs a session id')
      }
      return callDriver('ignoreExternalTurns', driverFor(sessionId, input), 'ignoreExternalTurns', sessionId)
    },

    async releaseRuntime(input) {
      const sessionId = requireSessionId(input)
      return callDriver('releaseRuntime', driverFor(sessionId, input), 'releaseRuntime', sessionId)
    },

    /** In-place conversion (#44). It is a canvas-level fact, not a provider
     *  write: the source DSH session is retained and must not be running. The
     *  runtime is released first so no live writer outlives the conversion;
     *  the record then releases the home and drops to `observed`. Repeating
     *  the call returns the first conversion unchanged. */
    async convertSession(input) {
      const sessionId = requireSessionId(input)
      if (typeof input.canvasId !== 'string' || input.canvasId === '') {
        throw new SessionError('bad-request', 'convertSession needs a canvasId', { sessionId })
      }
      const record = registry?.get?.(sessionId) ?? null
      if (!record && registry?.status !== 'unregistered') {
        throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
      }
      if (record?.tombstone || record?.orphaned) {
        throw new SessionError('invalid-state', `session ${sessionId} cannot be converted`, {
          sessionId,
          reason: 'not-live',
          state: record.tombstone ? 'tombstone' : 'orphaned',
        })
      }
      if (record?.converted) {
        return {
          sessionId,
          converted: record.converted,
          lease: record.lease ?? 'observed',
          homeCanvasId: record.homeCanvasId ?? null,
          reused: true,
        }
      }
      // `canvasId` records provenance, not authority: the same rule as
      // make-home, checked here so another canvas cannot convert (and so
      // clear the home of) a session it does not own (#44).
      if (record?.homeCanvasId !== input.canvasId) {
        throw new SessionError('invalid-state', `session ${sessionId} does not belong to ${input.canvasId}`, {
          sessionId,
          reason: 'not-home',
          homeCanvasId: record?.homeCanvasId ?? null,
          canvasId: input.canvasId,
        })
      }
      if (typeof registry?.recordConversion !== 'function') throw unsupported('convertSession')
      const running = typeof runningOf === 'function'
        ? runningOf(sessionId, record?.provider ?? null)
        : null
      if (running) {
        throw new SessionError('turn-in-progress', `session ${sessionId} has a running turn`, {
          sessionId,
          turnId: running,
        })
      }
      // Write the fact first: once it lands the source is `observed`, so no
      // new turn can start while the runtime is torn down.
      const facts = await registry.recordConversion(sessionId, input.canvasId)
      // A missing driver is not fatal: a converted source needs no runtime.
      let driver
      try { driver = driverFor(sessionId, input) } catch { /* nothing to release */ }
      if (typeof driver?.releaseRuntime === 'function') {
        // The conversion stands even if teardown fails; ADR 0011's idle
        // timeout releases the runtime later.
        await callDriver('releaseRuntime', driver, 'releaseRuntime', sessionId).catch(() => {})
      }
      broadcastHome(sessionId)
      return { sessionId, ...facts }
    },

    async setModel(input) {
      const sessionId = requireSessionId(input)
      return callDriver('setModel', driverFor(sessionId, input), 'setModel', sessionId, input.model)
    },

    async setPermissionMode(input) {
      const sessionId = requireSessionId(input)
      return callDriver('setPermissionMode', driverFor(sessionId, input), 'setPermissionMode', sessionId, input.mode)
    },

    async acquireLease(input) {
      const sessionId = requireSessionId(input)
      return callDriver('acquireLease', driverFor(sessionId, input), 'acquireLease', sessionId, input.lease)
    },

    async discoverSources(input) {
      return callDriver('discoverSources', driverFor(null, input), 'discoverSources')
    },

    // External-session scanning (#41): a read-only listing of the provider's
    // transcripts. A driver without the hook answers `unsupported`; a
    // partially readable store is a count in the result, not an error.
    async scanExternalSessions(input) {
      return callDriver('scanExternalSessions', driverFor(null, input), 'scanExternalSessions', input)
    },

    // ── canvas navigation: host facts, not provider turns ──
    async openSession(input) {
      const sessionId = requireSessionId(input)
      const record = registry?.get?.(sessionId)
      if (record) {
        return {
          sessionId,
          provider: record.provider ?? null,
          homeCanvasId: record.homeCanvasId ?? null,
          state: registry?.stateOf?.(sessionId) ?? null,
          // An orphaned frame names its re-import source and generation; the
          // canvas never invents either (#46).
          providerSessionId: record.providerSessionId ?? null,
          generation: Number.isInteger(record.generation) ? record.generation : null,
        }
      }
      // No record is not a provider fact: whether the registry is set aside or
      // simply has no record, the session is unregistered and needs an import.
      // Never fall back to the driver and present a snapshot as a canvas fact.
      return { sessionId, provider: null, homeCanvasId: null, state: 'unregistered' }
    },

    // The explicit metadata deletion (#46). Only a person's action reaches
    // it; reconcile never deletes, and the DSH log is not touched. Forget is
    // legal only for an orphaned record: a live, locked or tombstoned session
    // keeps its lineage until its frame is unbound (ADR 0004). Answers
    // whether a record or its anchors existed.
    async forgetSession(input) {
      const sessionId = requireSessionId(input)
      if (typeof registry?.forget !== 'function') throw unsupported('forgetSession')
      const state = registry?.stateOf?.(sessionId) ?? null
      if (state === null) return false
      if (state !== 'orphaned') {
        throw new SessionError('invalid-state', 'only an orphaned session can be forgotten', {
          sessionId,
          reason: 'not-orphaned',
        })
      }
      const forgotten = await registry.forget(sessionId)
      // The placement changed for every open canvas: re-read, do not guess.
      broadcastHome(sessionId)
      return forgotten === true
    },

    // The sidebar reads which sessions are waiting on a person (#46). It is a
    // count-only read: no tool input, no turn payload, and no answer route.
    async approvals() {
      return { sessions: pendingApprovals() }
    },

    // ── sidebar binding (#43): bind an existing DSH session ──
    // The sidebar and the drag gesture name a session the harness already
    // owns. Attaching records its placement; it never creates a DSH session,
    // never seeds, and never asks for a takeover declaration. A repeat is
    // idempotent: an existing home is returned for the caller to follow.
    async bindToCanvas(input) {
      const sessionId = requireSessionId(input)
      if (typeof input.canvasId !== 'string' || input.canvasId === '') {
        throw new SessionError('bad-request', 'bindToCanvas needs a canvasId')
      }
      if (typeof registry?.put !== 'function' || typeof registry?.setHomeCanvas !== 'function') {
        throw unsupported('bindToCanvas')
      }
      const record = registry.get(sessionId)
      const home = record?.homeCanvasId ?? null
      if (home !== null) {
        // Same canvas: an idempotent repeat. Another canvas: open the existing
        // home instead of stealing it (only `migrateHome` moves a home).
        return { sessionId, canvasId: home, homeCanvasId: home, reused: true }
      }
      if (!record) {
        // A native DSH session the registry has not seen yet. Only placement
        // facts are written here; the conversation already exists.
        await registry.put(sessionId, {
          provider: typeof input.provider === 'string' && input.provider !== '' ? input.provider : null,
          link: 'linked',
        })
      }
      try {
        await registry.setHomeCanvas(sessionId, input.canvasId)
      } catch (error) {
        // A concurrent bind won the conditional write: report its home, the
        // same answer a later repeat receives.
        if (error?.code === 'home-conflict') {
          const existing = error.detail?.homeCanvasId ?? registry.get(sessionId)?.homeCanvasId ?? null
          return { sessionId, canvasId: existing, homeCanvasId: existing, reused: true }
        }
        throw error
      }
      broadcastHome(sessionId)
      return { sessionId, canvasId: input.canvasId, homeCanvasId: input.canvasId, reused: false }
    },

    async openHomeCanvas(input) {
      const sessionId = requireSessionId(input)
      const record = registry?.get?.(sessionId)
      if (!record) {
        if (registry?.stateOf?.(sessionId) === 'unregistered') {
          return { sessionId, canvasId: null, state: 'unregistered' }
        }
        throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
      }
      return { sessionId, canvasId: record.homeCanvasId ?? null, state: registry?.stateOf?.(sessionId) ?? null }
    },

    async migrateHome(input) {
      const sessionId = requireSessionId(input)
      // `null` is the explicit unbind: the session survives with no home. A
      // string is an explicit "make home" and must pass the host's checks.
      const clearing = input.canvasId === null
      if (!clearing && (typeof input.canvasId !== 'string' || input.canvasId === '')) {
        throw new SessionError('bad-request', 'migrateHome needs a canvasId or null')
      }
      if (typeof registry?.moveHomeCanvas !== 'function') throw unsupported('migrateHome')
      const record = registry?.get?.(sessionId)
      if (!record) {
        throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
      }
      if (!clearing) {
        if (record.tombstone || record.orphaned || record.converted) {
          throw new SessionError('invalid-state', `session ${sessionId} cannot become a home`, {
            sessionId,
            state: record.tombstone ? 'tombstone' : record.orphaned ? 'orphaned' : 'converted',
          })
        }
        if (record.divergence) {
          throw new SessionError('divergence', `session ${sessionId} is divergent`, { sessionId })
        }
        // A record that does not carry a lease is treated as owned, the same
        // default the projection gives it; only an explicit foreign lease or a
        // lock reason refuses the migration.
        const lease = record.lease ?? 'owned'
        if (lease !== 'owned' || record.lockReason) {
          throw new SessionError('lease-conflict', `session ${sessionId} is locked`, {
            sessionId,
            lease,
            reason: record.lockReason ?? 'locked',
          })
        }
        const running = typeof runningOf === 'function'
          ? runningOf(sessionId, record.provider ?? null)
          : null
        if (running) {
          throw new SessionError('turn-in-progress', `session ${sessionId} has a running turn`, {
            sessionId,
            turnId: running,
          })
        }
      }
      const { previous } = await registry.moveHomeCanvas(sessionId, input.canvasId)
      broadcastHome(sessionId)
      return { sessionId, canvasId: input.canvasId, previous }
    },

    async focusFrame(input) {
      const sessionId = requireSessionId(input)
      const record = registry?.get?.(sessionId)
      // A set-aside registry cannot prove absence; navigation still answers.
      if (!record && registry?.status !== 'unregistered') {
        throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
      }
      return {
        sessionId,
        frameId: typeof input.frameId === 'string' && input.frameId !== '' ? input.frameId : sessionId,
      }
    },

    /** The dialog offers only registered workspaces; this is the read side of
     *  `registerWorkspace`. It answers `unsupported` when the host has no
     *  workspace registry, so the dialog can fall back to a typed path. */
    async listWorkspaces() {
      if (typeof listWorkspaces !== 'function') throw unsupported('listWorkspaces')
      const workspaces = await listWorkspaces()
      return { workspaces: Array.isArray(workspaces) ? workspaces : [] }
    },

    /** The model group the canvas may offer for one provider. The native DSH
     *  view keeps its global selector; the canvas filters to the current
     *  session's provider so a frame never offers another runner's models. */
    async listModels(input) {
      if (!modelCatalog || typeof modelCatalog.listModels !== 'function') throw unsupported('listModels')
      let provider = typeof input?.provider === 'string' && input.provider !== '' ? input.provider : null
      if (!provider && typeof input?.sessionId === 'string' && input.sessionId !== '') {
        provider = sessionProviders.get(input.sessionId) ?? null
      }
      if (!provider) {
        const values = Object.entries(driverMap)
        provider = values.length === 1 ? values[0][1]?.provider ?? values[0][0] : null
      }
      if (!provider) {
        throw new SessionError('bad-request', 'listModels needs a provider or a known sessionId', {
          sessionId: input?.sessionId ?? null,
          provider: input?.provider ?? null,
        })
      }
      return modelCatalog.listModels(provider)
    },

    async releaseCanvas(input) {
      if (typeof input.canvasId !== 'string' || input.canvasId === '') {
        throw new SessionError('bad-request', 'releaseCanvas needs a canvasId')
      }
      const sessions = typeof registry?.sessionsOnCanvas === 'function'
        ? registry.sessionsOnCanvas(input.canvasId)
        : []
      const released = []
      const unbound = []
      for (const sessionId of sessions) {
        let driver
        try { driver = driverFor(sessionId) } catch { /* the home still clears */ }
        if (typeof driver?.releaseRuntime === 'function') {
          await driver.releaseRuntime(sessionId)
          released.push(sessionId)
        }
        // Deleting a canvas is not deleting its sessions: they survive in the
        // registry and sidebar with no home, ready for an explicit make-home.
        if (typeof registry?.moveHomeCanvas === 'function') {
          await registry.moveHomeCanvas(sessionId, null)
          unbound.push(sessionId)
          broadcastHome(sessionId)
        }
      }
      return { canvasId: input.canvasId, released, unbound }
    },
  }

  async function invoke(action, input) {
    const handler = handlers[action]
    if (typeof handler !== 'function') throw unsupported(action)
    if (registry?.status === 'unregistered' && !READ_ONLY_ACTIONS.has(action)) {
      throw registrySetAside()
    }
    return handler(input)
  }

  async function handleHttp(req, res, pathname, url, { trustedHosts = DEFAULT_TRUSTED_HOSTS } = {}) {
    const path = pathname || '/'
    const hostname = (typeof req.headers.host === 'string' ? req.headers.host : '')
      .replace(/:\d+$/, '')
      .toLowerCase()
    if (!trustedHosts.has(hostname)) {
      return sendError(res, new SessionError('unauthorized-host', `untrusted Host header: ${hostname || '(none)'}`))
    }

    const route = ROUTES.find((candidate) => candidate.method === req.method && candidate.pattern.test(path))
    if (!route) {
      return sendError(res, new SessionError('not-found', `no such canvas route: ${req.method} ${path}`, {
        method: req.method,
        path,
      }))
    }

    let input
    try {
      input = await buildInput(req, url, route, path)
    } catch (error) {
      return sendError(res, error)
    }

    if (route.action === 'subscribe') return streamEvents(req, res, input)

    try {
      sendOk(res, await invoke(route.action, input))
    } catch (error) {
      sendError(res, error)
    }
  }

  function streamEvents(req, res, input) {
    let driver
    let sessionId
    try {
      sessionId = requireSessionId(input)
      driver = driverFor(sessionId, input)
      if (typeof driver?.events !== 'function') throw unsupported('subscribe')
    } catch (error) {
      return sendError(res, error)
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    let closed = false
    req.on('close', () => { closed = true })
    const since = toNumber(input.since, 0)
    ;(async () => {
      try {
        for await (const event of driver.events(sessionId, since)) {
          if (closed || res.writableEnded) break
          const revision = toNumber(event?.revision, 0)
          res.write(`id: ${revision}\ndata: ${JSON.stringify(event)}\n\n`)
        }
      } catch (error) {
        const normalized = asSessionError(error)
        if (!res.writableEnded) {
          res.write(`event: error\ndata: ${JSON.stringify({ ok: false, error: { code: normalized.code, message: normalized.message } })}\n\n`)
        }
      } finally {
        if (!res.writableEnded) res.end()
      }
    })()
  }

  return { handleHttp, invoke, liveness }
}

function toNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

async function buildInput(req, url, route, path) {
  const pathArgs = Object.fromEntries(
    Object.entries(route.pattern.exec(path)?.groups ?? {})
      .map(([key, value]) => [key, decodeURIComponent(value)]),
  )
  const query = {}
  for (const [key, value] of url.searchParams) {
    query[key] = key === 'since' || key === 'limit' ? toNumber(value, 0) : value
  }
  let body = {}
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = await readJson(req)
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new SessionError('bad-request', 'the request body must be a JSON object')
  }
  return { ...query, ...body, ...pathArgs }
}

async function readJson(req) {
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > MAX_BODY_BYTES) {
      throw new SessionError('bad-request', `request body too large: more than ${MAX_BODY_BYTES} bytes`)
    }
    chunks.push(chunk)
  }
  if (length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new SessionError('bad-request', 'request body is not valid JSON')
  }
}

function sendOk(res, result) {
  const body = { ok: true }
  if (result !== undefined) body.result = result
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function sendError(res, error) {
  const normalized = asSessionError(error)
  const body = { ok: false, error: { code: normalized.code, message: normalized.message } }
  if (normalized.detail !== undefined) body.error.detail = normalized.detail
  if (!res.headersSent) {
    res.writeHead(statusForError(normalized), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  }
  res.end(JSON.stringify(body))
}
