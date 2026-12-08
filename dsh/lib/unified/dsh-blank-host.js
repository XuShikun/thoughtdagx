// The DSH host adapter behind the blank-session driver (#28, ADR 0010).
//
// It is the only place that knows how a blank session is read and written in
// the harness:
//
//   blank       `ctx.agents.turnBoundaryOf(session)` has no open turn and
//               `lastTurn === 0` — the same predicate DSH uses to reuse a
//               named blank;
//   workspace   a folder is creatable only when it is a registered
//               workspace, matched through `realpath` (workspace paths are
//               canonical); grouping then follows `workspaceId`;
//   provider    the session's agent-preset projection;
//   model       `agent.model.current()` as a `provider/model` route;
//   permission  the current permission preset mapped back to the canvas'
//               ask/auto/allow vocabulary;
//   title       the session-title projection, read without the client;
//   archive     `ctx.workspaceRegistry.archiveSession`, the harness's only
//               removal (the session and its slot stay; unarchive restores).
//
// The driver owns the contract and serialization; this adapter is a plain
// translation of DSH services, with no HTTP and no registry access.

import { realpath } from 'node:fs/promises'
import { SessionError, messageOf } from './contract.js'

// The canvas' three permission modes, mapped onto DSH's presets. Note that
// `workspace-write` in a Claude session is an approval policy, not an
// OS-level sandbox: the SDK gets no `SandboxSettings` in v1. The UI says so
// beside the selector.
const CANVAS_PRESETS = Object.freeze({
  ask: 'workspace-write',
  auto: 'auto',
  allow: 'danger-full-access',
})

/**
 * Build the host adapter over an injected Cordis context.
 *
 * @param {object} options
 * @param {object} options.ctx - the DSH Cordis context (services may be lazy).
 * @param {object} [options.logger] - Cordis-style logger.
 * @param {object|(() => object)} [options.workspaceRegistry] - the plugin's
 *   injected workspace service; used before the lazy `ctx.get` settles.
 * @returns {object} the host methods createBlankSessionDriver calls.
 */
export function createDshBlankHost({ ctx, logger = console, workspaceRegistry = null } = {}) {
  if (!ctx) throw new TypeError('createDshBlankHost needs a Cordis context')

  function service(name) {
    try {
      const found = typeof ctx.get === 'function' ? ctx.get(name) : undefined
      return found ?? ctx[name]
    } catch {
      return ctx[name]
    }
  }

  function workspaces() {
    return (typeof workspaceRegistry === 'function' ? workspaceRegistry() : workspaceRegistry)
      ?? service('workspaceRegistry')
  }

  async function workspaceForCwd(cwd) {
    const registry = workspaces()
    if (!registry || typeof registry.list !== 'function') return null
    let canonical
    try { canonical = await realpath(cwd) } catch { return null }
    let list
    try { list = registry.list() } catch { return null }
    const workspace = list.find((candidate) => candidate.path === canonical)
    return workspace ? { workspaceId: workspace.id, cwd: workspace.path } : null
  }

  async function agentOf(sessionId) {
    const live = typeof ctx.agents?.get === 'function' ? ctx.agents.get(sessionId) : undefined
    if (live !== undefined) return live
    if (typeof ctx.sessionController?.resolveAgent !== 'function') return null
    try {
      const resolved = await ctx.sessionController.resolveAgent(sessionId)
      return resolved && 'agent' in resolved ? resolved.agent : null
    } catch {
      return null
    }
  }

  async function sessionFacts(sessionId) {
    const agent = await agentOf(sessionId)
    if (!agent?.session) return null
    const session = agent.session
    const cwd = session.header?.meta?.cwd ?? session.header?.cwd ?? null
    let blank = false
    let running = false
    try {
      const boundary = ctx.agents.turnBoundaryOf(session)
      blank = boundary.openTurnStartSeq === null && boundary.lastTurn === 0
      running = boundary.openTurnStartSeq !== null
    } catch (error) {
      // A boundary we cannot read is never treated as blank: refusing a
      // reconfigure is safer than rewriting a session that may have started.
      // Nor is it treated as idle: a fork seeks a completed turn, so refusing
      // is the safe answer there too.
      running = true
      logger.warn?.(`[dsh-unified-canvas] could not read the turn boundary of ${sessionId}: ${messageOf(error)}`)
    }
    const titleService = service('sessionTitle')
    const title = readOr(() => titleService?.get?.(session)?.title ?? session.displayTitle ?? null)
    // The preset is a projection, never the creation-time header value: a
    // re-select before the first turn changes the projection, and the header
    // would keep reporting the preset the session was born with.
    const presets = service('agentPresets')
    const provider = readOr(() => presets?.presetForSession?.(session) ?? null)
    const model = readOr(() => {
      const selection = agent.model?.current?.()
      return selection?.provider && selection?.model ? `${selection.provider}/${selection.model}` : null
    })
    const permissions = service('permissionPresets')
    const permissionMode = readOr(() => {
      if (typeof permissions?.current !== 'function') return null
      const preset = permissions.current(session)
      return preset === 'danger-full-access' ? 'allow' : preset === 'auto' ? 'auto' : 'ask'
    })
    const workspace = cwd ? await workspaceForCwd(cwd) : null
    return {
      sessionId,
      blank,
      running,
      cwd,
      title,
      provider,
      model,
      permissionMode,
      workspaceId: workspace?.workspaceId ?? null,
    }
  }

  async function createSession(request) {
    if (typeof ctx.sessionController?.create !== 'function') {
      throw new SessionError('unsupported', 'this harness has no session controller')
    }
    return ctx.sessionController.create(request)
  }

  async function renameSession(sessionId, title) {
    if (typeof ctx.sessionController?.rename !== 'function') {
      throw new SessionError('unsupported', 'this harness cannot rename sessions')
    }
    return ctx.sessionController.rename({ sessionId, title })
  }

  async function setModel(sessionId, model) {
    const route = splitModelId(model)
    if (!route) throw new SessionError('bad-request', `not a provider/model route: ${model}`, { sessionId, model })
    if (typeof ctx.sessionController?.selectModel !== 'function') {
      throw new SessionError('unsupported', 'this harness cannot select a model')
    }
    return ctx.sessionController.selectModel({ sessionId, provider: route.provider, model: route.model })
  }

  async function setPermissionMode(sessionId, mode) {
    const want = CANVAS_PRESETS[mode]
    if (!want) {
      throw new SessionError('bad-request', `unknown canvas permission mode: ${mode}`, {
        sessionId,
        mode,
        known: Object.keys(CANVAS_PRESETS),
      })
    }
    const permissions = service('permissionPresets')
    if (typeof permissions?.set !== 'function') {
      throw new SessionError('unsupported', 'this harness has no permission presets', { action: 'setPermissionMode', mode })
    }
    const names = readOr(() => [...permissions.names], null)
    if (Array.isArray(names) && !names.includes(want)) {
      // `auto` is the Auto review integration and may not be installed. Report
      // the missing preset instead of leaving the session on a different mode.
      throw new SessionError('unsupported', `this harness has no "${want}" permission preset`, {
        action: 'setPermissionMode',
        mode,
        preset: want,
      })
    }
    const agent = await agentOf(sessionId)
    if (!agent?.session) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
    if (typeof permissions.current === 'function' && permissions.current(agent.session) === want) return
    permissions.set(agent.session, want)
  }

  /** Fork the DSH session at a completed turn's last chain entry (#36). This
   *  is the DSH half of a branch: DSH is the only session writer (ADR 0001),
   *  so the child exists before any provider-side fork is attempted. */
  async function forkSession(sessionId, { atSeq } = {}) {
    if (typeof ctx.sessionController?.fork !== 'function') {
      throw new SessionError('unsupported', 'this harness cannot fork sessions')
    }
    return ctx.sessionController.fork({ sessionId, ...(atSeq !== undefined ? { atSeq } : {}) })
  }

  async function archiveSession(sessionId) {
    const registry = workspaces()
    if (typeof registry?.archiveSession !== 'function') {
      throw new SessionError('unsupported', 'this harness cannot archive sessions')
    }
    return registry.archiveSession(sessionId)
  }

  return {
    resolveWorkspace: workspaceForCwd,
    createSession,
    sessionFacts,
    forkSession,
    renameSession,
    setModel,
    setPermissionMode,
    archiveSession,
  }
}

/** A read whose absence is not fatal: a missing service or a projection that
 *  throws yields the fallback instead of failing the whole facts read. */
function readOr(read, fallback = null) {
  try {
    return read() ?? fallback
  } catch {
    return fallback
  }
}

function splitModelId(id) {
  if (typeof id !== 'string') return null
  const slash = id.indexOf('/')
  if (slash <= 0 || slash === id.length - 1) return null
  return { provider: id.slice(0, slash), model: id.slice(slash + 1) }
}
