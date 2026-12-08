// The DSH runtime factory behind the send half (#30).
//
// The manager (runtime-manager.js) owns lifecycle; this adapter is the one
// place that knows how a DSH session is started, prompted, interrupted and
// released. It is deliberately the only DSH-aware piece of the send path, so
// the manager's timing tests never need a harness.
//
// DSH facts this adapter encodes:
//   - resolving a cold session through `sessionController.resolveAgent` is the
//     lazy start; a live agent (`ctx.agents.get`) is reused as-is;
//   - `sessionController.prompt` accepts a request id and queues behind any
//     turn the person started in the harness; the id is stamped on the user
//     message (`source.rpcId`), which is how the turn is claimed exactly;
//   - `turnBoundaryOf(session).lastTurn` names the next turn before the
//     message enters, and the claimed message corrects it if another turn was
//     queued in between;
//   - `agent.cancel({kind:'user'})` is DSH's interrupt. The harness has no
//     public release for a live agent, so `abort()` follows the same path and
//     frees the *manager's* slot; the DSH session and its log stay (ADR 0011:
//     release never deletes a session).
//
// The SDK version gate is factory-level: a Claude Agent SDK in the harness is
// named here, and the manager refuses anything below 0.3.334. `null` means the
// harness's own agent is the executor and there is no SDK process to gate.

import { createRequire } from 'node:module'
import { SessionError, messageOf } from './contract.js'

/** The version of `@anthropic-ai/claude-agent-sdk` the harness resolves, or
 *  `null` when it is not installed there (a DSH-native agent). Never throws. */
export function detectClaudeSdkVersion() {
  try {
    const require = createRequire(import.meta.url)
    const pkg = require('@anthropic-ai/claude-agent-sdk/package.json')
    return typeof pkg?.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
}

/**
 * @param {object} options
 * @param {object} options.ctx - the DSH Cordis context.
 * @param {object} [options.logger]
 * @param {() => string|null} [options.sdkVersion] - injected for tests; the
 *   production default reads the harness's installed SDK.
 */
export function createDshRuntimeFactory({
  ctx,
  logger = console,
  sdkVersion = detectClaudeSdkVersion,
} = {}) {
  if (!ctx) throw new TypeError('createDshRuntimeFactory needs a Cordis context')

  async function resolveAgent(sessionId) {
    const live = typeof ctx.agents?.get === 'function' ? ctx.agents.get(sessionId) : undefined
    if (live !== undefined) return live
    if (typeof ctx.sessionController?.resolveAgent !== 'function') return null
    try {
      const resolved = await ctx.sessionController.resolveAgent(sessionId)
      if (resolved && 'agent' in resolved) return resolved.agent
      // `{ error }` is a definitive refusal; `null` is not a live agent.
      if (resolved?.error) throw new SessionError('not-found', `cannot resume ${sessionId}: ${messageOf(resolved.error)}`, {
        sessionId,
        dshCode: resolved.error?.code ?? null,
      })
      return null
    } catch (error) {
      if (error instanceof SessionError) throw error
      logger.warn?.(`[dsh-unified-canvas] could not resolve ${sessionId}: ${messageOf(error)}`)
      return null
    }
  }

  function nextIndex(agent) {
    try {
      const boundary = ctx.agents?.turnBoundaryOf?.(agent.session)
      const last = typeof boundary?.lastTurn === 'number' ? boundary.lastTurn : 0
      return last + 1
    } catch {
      return 1
    }
  }

  return {
    sdkVersion: () => sdkVersion(),

    async start(sessionId, options = {}) {
      const agent = await resolveAgent(sessionId)
      if (!agent?.session) {
        throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
      }
      const controller = ctx.sessionController
      if (typeof controller?.prompt !== 'function') {
        throw new SessionError('unsupported', 'this harness cannot prompt a session', { action: 'send' })
      }

      let currentTurn = null
      let disposed = false
      /** One entry per planned turn end; the request id corrects the index. */
      const intents = new Set()
      const off = typeof ctx.on === 'function'
        ? ctx.on('session/event', (session, event) => {
          if (disposed || session?.id !== sessionId || !event) return
          const data = event.data ?? {}
          if (event.type === 'turn/start' && typeof data.turn === 'number') {
            currentTurn = data.turn
            return
          }
          if (event.type === 'user/message') {
            // Our prompt's message names our turn; another turn queued in
            // between means the planned boundary was one short.
            for (const intent of intents) {
              if (intent.requestId !== null && data.source?.rpcId === intent.requestId) {
                const claimed = typeof data.turn === 'number' ? data.turn : currentTurn
                if (typeof claimed === 'number') intent.turn = claimed
                intent.resolve?.({ turnIndex: intent.turn })
                intent.resolve = null
              }
            }
            return
          }
          if (event.type === 'turn/end') {
            const turn = typeof data.turn === 'number' ? data.turn : currentTurn
            const outcome = data.reason === 'cancelled' ? 'cancelled'
              : data.reason === 'interrupted' ? 'interrupted'
                : data.reason === 'failed' ? 'failed'
                  : 'completed'
            for (const intent of [...intents]) {
              if (intent.turn !== turn) continue
              intents.delete(intent)
              intent.resolve?.(null)
              intent.resolve = null
              intent.callback?.(outcome)
            }
          }
        })
        : null
      const unsubscribe = typeof off === 'function' ? off : () => off?.dispose?.()

      return {
        sessionId,
        resumed: options.resume === true,
        checkpointing: options.enableFileCheckpointing === true,

        /** The models this live agent's route advertises (#31). The host's
         *  registry is the authority; a failure keeps the cached catalog. */
        async supportedModels() {
          let provider = null
          try {
            provider = agent.model?.current?.()?.provider ?? null
          } catch {
            // The agent may have no model selection yet.
          }
          if (!provider || typeof ctx.llm?.listModels !== 'function') return []
          try {
            const models = await ctx.llm.listModels(provider)
            return Array.isArray(models) ? models : []
          } catch {
            return []
          }
        },

        async nextTurnIndex() {
          return nextIndex(agent)
        },

        /** Resolves with the actual turn index once the user message claims
         *  it; a harness that never emits the claim falls back to the planned
         *  index after a bounded wait so send cannot hang. */
        async prompt({ requestId, text, content }) {
          const intent = { requestId, turn: null, callback: null, resolve: null }
          const claimed = new Promise((resolve) => {
            intent.resolve = resolve
            intents.add(intent)
          })
          let timer = null
          try {
            await controller.prompt(
              {
                requestId,
                sessionId,
                mode: 'queue',
                content: Array.isArray(content) && content.length > 0 ? content : [{ type: 'text', text }],
              },
              AbortSignal.timeout(30_000),
            )
            const timeout = new Promise((resolve) => {
              timer = setTimeout(() => resolve(null), 30_000)
              timer.unref?.()
            })
            const result = await Promise.race([claimed, timeout])
            if (result && typeof result.turnIndex === 'number') return result
            return { turnIndex: intent.turn ?? nextIndex(agent) }
          } finally {
            if (timer) clearTimeout(timer)
            intent.resolve = null
            intents.delete(intent)
          }
        },

        interrupt() {
          try { agent.cancel?.({ kind: 'user' }) } catch (error) {
            logger.warn?.(`[dsh-unified-canvas] could not interrupt ${sessionId}: ${messageOf(error)}`)
          }
        },

        abort() {
          disposed = true
          try { unsubscribe() } catch { /* already disposed */ }
          try { agent.cancel?.({ kind: 'user' }) } catch { /* best effort */ }
        },

        onTurnEnd(turnIndex, callback, requestId = null) {
          const intent = {
            requestId,
            turn: turnIndex,
            callback,
            resolve: null,
          }
          intents.add(intent)
          return () => { intents.delete(intent) }
        },
      }
    },
  }
}
