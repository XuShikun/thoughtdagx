// The DSH host adapter behind the import core (#40, ADR 0003).
//
// The import driver owns the transaction and the registry; this adapter is
// the harness half it cannot know:
//
//   workspace   a cwd is importable only when it is a registered workspace;
//   create      a new DSH session under a caller-chosen id, with the provider
//               transcript supplied as the session's creation-time seed (the
//               factory validates and persists it; nothing is appended later);
//   attach      the workspace records the session, which is what puts it in
//               the sidebar's group;
//   exists      creation is idempotent: a deterministic id that already has a
//               session is not minted a second time.
//
// The seed is the canonical DSH event vocabulary — `turn/start`, a user
// message, an assistant message, `turn/end` — contiguous from seq 0. The
// message ids come from the provider anchors, so the same transcript seeds the
// same log every time.

import { SessionError, messageOf } from './contract.js'

const USER_SURFACE = Object.freeze({ surfaceOp: 'append' })

function textContent(text) {
  const value = typeof text === 'string' ? text : ''
  return value ? [{ type: 'text', text: value }] : []
}

/**
 * Turn the import driver's filtered turns into creation-time DSH events.
 * Exported as a pure function so the canonical shapes can be held in a test.
 *
 * @param {Array<object>} turns - `{turnId, question, answer, providerTurnId, fork}`.
 * @param {{provider?: string, model?: string, startTime?: number}} [options]
 */
export function buildSeedEvents(turns, { provider = 'claude', model = 'imported', startTime = Date.now() } = {}) {
  const events = []
  let seq = 0
  const push = (event) => {
    events.push({ ...event, seq, time: startTime + seq })
    seq += 1
  }

  for (const [position, turn] of (Array.isArray(turns) ? turns : []).entries()) {
    const turnNumber = position + 1
    push({ type: 'turn/start', data: { turn: turnNumber } })
    push({
      type: 'user/message',
      ...USER_SURFACE,
      data: {
        // provider anchors when the transcript has them; a position-derived id
        // otherwise, so the same transcript seeds the same log every time
        id: typeof turn.providerTurnId === 'string' && turn.providerTurnId
          ? turn.providerTurnId
          : `import-${turnNumber}-user`,
        role: 'user',
        content: textContent(turn.question),
        source: { kind: 'user' },
      },
    })
    if (typeof turn.answer === 'string' && turn.answer !== '') {
      push({
        type: 'assistant/message',
        ...USER_SURFACE,
        data: {
          turn: turnNumber,
          step: 1,
          stream: [],
          message: {
            id: typeof turn.fork === 'string' && turn.fork ? turn.fork : `import-${turnNumber}-assistant`,
            role: 'assistant',
            content: textContent(turn.answer),
            source: { kind: 'model', provider, model },
          },
        },
      })
    }
    push({ type: 'turn/end', data: { turn: turnNumber, reason: { kind: 'completed' } } })
  }
  return events
}

/**
 * Build the DSH host half of the import.
 *
 * @param {object} options
 * @param {object} options.ctx - the DSH Cordis context.
 * @param {(cwd: string) => Promise<object|null>} options.resolveWorkspace -
 *   the same workspace resolver the blank-session host uses.
 * @param {object|(() => object)} [options.workspaceRegistry]
 * @param {object} [options.logger]
 */
export function createDshImportHost({
  ctx,
  resolveWorkspace,
  workspaceRegistry = null,
  logger = console,
} = {}) {
  if (!ctx) throw new TypeError('createDshImportHost needs a Cordis context')
  if (typeof resolveWorkspace !== 'function') throw new TypeError('createDshImportHost needs resolveWorkspace')

  function workspaces() {
    return (typeof workspaceRegistry === 'function' ? workspaceRegistry() : workspaceRegistry)
      ?? service('workspaceRegistry')
  }

  function service(name) {
    try {
      const found = typeof ctx.get === 'function' ? ctx.get(name) : undefined
      return found ?? ctx[name]
    } catch {
      return ctx[name]
    }
  }

  function sessionExists(sessionId) {
    try {
      if (typeof ctx.sessions?.get === 'function' && ctx.sessions.get(sessionId) !== undefined) return true
      if (typeof ctx.agents?.get === 'function' && ctx.agents.get(sessionId) !== undefined) return true
    } catch {
      /* an unreadable session service is not proof of absence */
    }
    return false
  }

  function defaultAgentOptions() {
    const defaults = service('agentDefaultModel')
    if (!defaults || typeof defaults.currentSelection !== 'function') return undefined
    return {
      get provider() { return defaults.currentSelection().provider },
      get model() { return defaults.currentSelection().model },
      get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
    }
  }

  async function compositionFor(agentPreset) {
    const presets = service('agentPresets')
    if (!presets || typeof presets.resolve !== 'function') {
      return agentPreset ? { agentPreset } : {}
    }
    const resolved = await presets.resolve(agentPreset)
    const id = resolved?.id ?? resolved
    if (!id) return {}
    return {
      agentPreset: id,
      ...(typeof presets.mount === 'function'
        ? { setup: (agentCtx) => presets.mount(agentCtx, id) }
        : {}),
    }
  }

  return {
    resolveWorkspace,

    async importedSessionExists(sessionId) {
      return sessionExists(sessionId)
    },

    async createImportedSession(request) {
      const { sessionId, cwd, title = null, provider = 'claude', turns = [] } = request ?? {}
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new SessionError('bad-request', 'the import host needs a session id')
      }
      if (typeof cwd !== 'string' || cwd === '') {
        throw new SessionError('bad-request', 'the import host needs a cwd', { sessionId })
      }
      if (sessionExists(sessionId)) return { sessionId }
      if (typeof ctx.agents?.create !== 'function') {
        throw new SessionError('unsupported', 'this harness cannot create a seeded session', { action: 'importSession' })
      }
      const composition = await compositionFor(provider)
      const agentOptions = defaultAgentOptions()
      try {
        await ctx.agents.create({
          sessionId,
          meta: {
            cwd,
            ...(composition.agentPreset ? { agentPreset: composition.agentPreset } : {}),
          },
          ...(composition.setup ? { setup: composition.setup } : {}),
          ...(agentOptions ? { agentOptions } : {}),
          seed: buildSeedEvents(turns, { provider }),
        })
      } catch (error) {
        // A crash between creation and the registry's `created` step leaves the
        // session in place; the retry must adopt it, not mint a second one.
        if (sessionExists(sessionId)) return { sessionId }
        logger.warn?.(`[dsh-unified-canvas] could not create imported session ${sessionId}: ${messageOf(error)}`)
        throw error
      }
      if (title && typeof ctx.sessionController?.rename === 'function') {
        try {
          await ctx.sessionController.rename({ sessionId, title })
        } catch (error) {
          // The title is a convenience; the takeover succeeded without it.
          logger.warn?.(`[dsh-unified-canvas] imported session ${sessionId} kept its default title: ${messageOf(error)}`)
        }
      }
      return { sessionId }
    },

    async attachWorkspace(sessionId, workspaceId) {
      const registry = workspaces()
      const workspace = typeof registry?.get === 'function'
        ? registry.get(workspaceId)
        : registry?.list?.().find((candidate) => candidate.id === workspaceId)
      if (!workspace || typeof workspace.attachSession !== 'function') {
        throw new SessionError('internal', `workspace ${workspaceId} cannot take a session`, { sessionId, workspaceId })
      }
      await workspace.attachSession(sessionId)
    },
  }
}
