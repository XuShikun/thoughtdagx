// The Claude runners behind the same-session branch return (#50, ADR 0008).
//
// #47 fixed the contract: the driver hands a run the branch bytes out of band
// (`ctx.resolvePayload()`), and the runner answers with the report plus the
// fields the Agent card shows. This module holds the two provider adapters
// that answer it:
//
//   native    the session model calls the Agent tool on a `canvas-subagent`
//             definition. The adapter supplies the SDK `agents` entry, keeps
//             the payload behind the read-only `get_canvas_branch` tool, and
//             turns the foreground Agent `tool_result` into the run. The host
//             owns the dispatch turn's query (credentials, resume, model), so
//             it injects `turn`; nothing here talks to a CLI.
//   fallback  the host forks an external subagent on the compiled payload
//             through DSH's own `ctx.subagents` seam. The provider runs the
//             process; this adapter starts the activation, maps its stop
//             reason, and stops it on cancel.
//
// Neither runner changes the canvas, the record or the state machine: they
// only report facts. The driver maps them to `running`/`approval`/terminal.
//
// Why the native adapter is not the default: the dispatch turn is executed by
// the session's LLM provider. The bundled relay builds the SDK query options
// itself and does not forward `agents`, so this host cannot hand it the
// definition; the host-fork fallback is the working path there. A host whose
// provider forwards the fragment opts in with `subagentNative`.

import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { SessionError, messageOf } from './contract.js'
import { CANVAS_BRANCH_TOOL } from './subagent-driver.js'
import { DEFAULT_PROJECTS_DIR, claudeProjectSlug } from './claude-source.js'

/** The SDK-level name of the subagent definition and of the Agent tool. The
 *  dispatch instruction (#47) names the Agent tool; the definition name is the
 *  host's marker in the tool input. */
export const CANVAS_SUBAGENT = 'canvas-subagent'
export const AGENT_TOOL = 'Agent'
export const CANVAS_MCP_SERVER = 'canvas'
export const CANVAS_MCP_TOOL = `mcp__${CANVAS_MCP_SERVER}__${CANVAS_BRANCH_TOOL}`

/** The DSH external provider that runs a real Claude Code process. */
export const DEFAULT_FALLBACK_PROVIDER = 'claude-code'

/** The SDK's subagent tool may be named `Task` in older revisions. */
const AGENT_TOOL_NAMES = new Set([AGENT_TOOL, 'Task'])

/** The SDK the harness resolves, or `null` when it is not installed there.
 *  Never throws: a missing adapter must degrade to "unavailable". */
export function detectClaudeSdk() {
  try {
    const require = createRequire(import.meta.url)
    return require('@anthropic-ai/claude-agent-sdk')
  } catch {
    return null
  }
}

/** The zero-context subagent. It has no session history and no rendered parent
 *  system prompt; the only way to the branch is the read-only canvas tool. The
 *  Agent tool is removed so the subagent cannot recurse (ADR 0008). */
export function canvasSubagentDefinition({ model = null, token = null } = {}) {
  const lines = [
    'You are a canvas subagent. You start with zero context: you have none of the',
    'parent session\'s message history and none of its rendered system prompt.',
    'Call the read-only get_canvas_branch tool to read the frozen branch and its',
    'upstream closure. Do not write to the canvas. The Agent tool is disabled, so',
    'you cannot start another subagent. Finish with your report as your last text;',
    'that report is the dispatch turn\'s tool result and must stand on its own.',
  ]
  if (typeof token === 'string' && token !== '') {
    // The dispatch turn's model never sees this prompt, so the token is what
    // proves a canvas read comes from the subagent (ADR 0008, #50).
    lines.push(`When you call get_canvas_branch, pass this dispatch token: ${token}`)
  }
  return {
    description:
      'Read the frozen canvas branch this dispatch refers to and complete its task. '
      + 'Use get_canvas_branch; do not ask the parent session for context.',
    prompt: lines.join('\n'),
    // `tools` is omitted on purpose: the subagent inherits the parent's tool
    // pool, which already contains the canvas MCP server. Only Agent is cut.
    disallowedTools: [AGENT_TOOL],
    ...(typeof model === 'string' && model !== '' ? { model } : {}),
  }
}

/** `<projects>/<cwd slug>/<provider session>/subagents/agent-<id>.jsonl` — the
 *  sidechain the SDK writes under the parent provider session. */
export function sidechainPathOf({
  cwd,
  sessionId,
  agentId,
  projectsDir = DEFAULT_PROJECTS_DIR,
} = {}) {
  if (typeof cwd !== 'string' || cwd === '') return null
  if (typeof sessionId !== 'string' || sessionId === '') return null
  if (typeof agentId !== 'string' || agentId === '') return null
  const slug = claudeProjectSlug(cwd)
  return `${projectsDir.replace(/\/+$/, '')}/${slug}/${sessionId}/subagents/agent-${agentId}.jsonl`
}

/** Map the host's approval decision to the SDK's `canUseTool` result. The host
 *  speaks DSH's vocabulary (`allowed-once`/`allowed-session`/`rejected`), but a
 *  plain `allow`/`deny` is accepted too. */
function sdkPermission(decision, input) {
  const behavior = typeof decision === 'string' ? decision : decision?.behavior
  if (behavior === true || behavior === 'allow' || behavior === 'allowed-once' || behavior === 'allowed-session') {
    return { behavior: 'allow', updatedInput: decision?.updatedInput ?? input ?? {} }
  }
  const message = typeof decision === 'string'
    ? 'the canvas host did not allow this tool call'
    : decision?.message ?? 'the canvas host did not allow this tool call'
  return { behavior: 'deny', message }
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

function reportOf(toolResult) {
  if (!toolResult || typeof toolResult !== 'object') return ''
  return textOfContent(toolResult.content).trim()
}

function isAbort(error, controller) {
  return controller.signal.aborted
    || error?.name === 'AbortError'
    || /abort/i.test(messageOf(error))
}

/**
 * The native Agent-tool adapter (#50).
 *
 * @param {object} options
 * @param {object} options.sdk - `{ tool(), createSdkMcpServer() }`.
 * @param {(call: {instruction: string, options: object, run: object}) =>
 *   AsyncIterable<object>} options.turn - the host's dispatch-turn executor.
 *   It owns credentials, resume and the provider session; the adapter hands it
 *   the instruction and the option fragment to merge.
 * @param {(request: {toolName: string, input: object, signal: AbortSignal,
 *   ctx: object, sessionId: string}) => Promise<string|object>} [options.approve]
 * @param {(ctx: object, facts: {providerSessionId: string|null,
 *   agentId: string|null}) => string|null} [options.cwdOf] - the parent working
 *   directory, used only to name the sidechain file.
 * @param {string} [options.projectsDir]
 * @param {object} [options.logger]
 */
export function createNativeSubagentRunner({
  sdk = null,
  turn = null,
  approve = null,
  cwdOf = () => null,
  projectsDir = DEFAULT_PROJECTS_DIR,
  logger = console,
} = {}) {
  const available = Boolean(
    sdk
    && typeof sdk.tool === 'function'
    && typeof sdk.createSdkMcpServer === 'function'
    && typeof turn === 'function',
  )
  /** runId -> the dispatch turn's AbortController. */
  const controllers = new Map()

  async function run(ctx) {
    const instruction = typeof ctx?.input?.instruction === 'string' ? ctx.input.instruction.trim() : ''
    if (instruction === '') {
      throw new SessionError('bad-request', 'the dispatch turn carries no instruction', { runId: ctx?.runId })
    }
    const controller = new AbortController()
    controllers.set(ctx.runId, controller)
    // The SDK ignores per-agent SDK MCP servers, so the canvas tool sits in
    // the dispatch turn's pool too. A per-run token, carried only by the
    // subagent's definition prompt, proves the reader is the subagent; the
    // dispatch turn's model never sees it, so it cannot pull the branch bytes
    // into the session history (ADR 0008).
    const token = randomUUID()
    try {
      // The branch is read exactly where the instruction says it lives. The
      // payload never enters the turn's prompt, options or history.
      const branchTool = sdk.tool(
        CANVAS_BRANCH_TOOL,
        'Read the frozen canvas branch this subagent was dispatched for. '
        + 'Read-only; returns the compiled branch and its upstream closure as text. '
        + 'Requires the dispatch token from your instructions.',
        { token: z.string().describe('The dispatch token from your instructions.') },
        async (args) => {
          if (typeof args?.token !== 'string' || args.token !== token) {
            return {
              content: [{
                type: 'text',
                text: 'This tool is readable only inside the canvas subagent run it was dispatched for.',
              }],
              isError: true,
            }
          }
          return { content: [{ type: 'text', text: String((await ctx.resolvePayload()) ?? '') }] }
        },
      )
      const options = {
        abortController: controller,
        mcpServers: {
          [CANVAS_MCP_SERVER]: sdk.createSdkMcpServer({
            name: CANVAS_MCP_SERVER,
            version: '1.0.0',
            tools: [branchTool],
          }),
        },
        agents: { [CANVAS_SUBAGENT]: canvasSubagentDefinition({ token }) },
        // Allow the dispatch turn's Agent call and the canvas read without a
        // per-turn prompt. `Agent` here is the SDK tool name; the definition
        // above already removes it from the subagent itself.
        allowedTools: [AGENT_TOOL, CANVAS_MCP_TOOL],
        // With no host approval route, install no handler at all: the SDK
        // then applies the dispatch turn's own permission mode, which is the
        // parent session's policy. Returning `allow` for everything here would
        // silently upgrade it.
        ...(approve
          ? {
            canUseTool: async (toolName, input, permission = {}) => {
              const decision = await approve({
                toolName,
                input: input ?? {},
                signal: permission?.signal ?? controller.signal,
                ctx,
                sessionId: ctx.sessionId,
              })
              return sdkPermission(decision, input)
            },
          }
          : {}),
      }
      const stream = await turn({ instruction, options, run: ctx })
      return await consume(stream, ctx)
    } catch (error) {
      if (isAbort(error, controller)) return { status: 'cancelled', error: 'cancelled by the host' }
      throw error
    } finally {
      controllers.delete(ctx.runId)
    }
  }

  async function consume(stream, ctx) {
    let providerSessionId = null
    let toolUseId = null
    let toolResult = null
    let toolError = false
    let resultMessage = null
    for await (const message of stream) {
      if (typeof message?.session_id === 'string' && message.session_id !== '') {
        providerSessionId = message.session_id
      }
      if (message?.type === 'assistant') {
        for (const block of message.message?.content ?? []) {
          if (block?.type !== 'tool_use' || !AGENT_TOOL_NAMES.has(block.name) || toolUseId !== null) continue
          const type = block.input?.subagent_type
          // A resumed session may have used other agents; only ours is the run.
          if (type === undefined || type === CANVAS_SUBAGENT) toolUseId = block.id
        }
      }
      if (message?.type === 'user' && toolUseId !== null) {
        for (const block of message.message?.content ?? []) {
          if (block?.type !== 'tool_result' || block.tool_use_id !== toolUseId) continue
          toolError = block.is_error === true
          toolResult = message.tool_use_result ?? null
        }
      }
      if (message?.type === 'result') resultMessage = message
    }

    const reported = reportOf(toolResult)
    const agentId = typeof toolResult?.agentId === 'string' ? toolResult.agentId : null
    const denials = Array.isArray(resultMessage?.permission_denials) ? resultMessage.permission_denials : []
    const failed = resultMessage
      ? resultMessage.is_error === true || (typeof resultMessage.subtype === 'string' && resultMessage.subtype.startsWith('error'))
      : false

    let status = 'empty'
    let error
    if (toolError) {
      // A denied Agent call is the run's permission outcome, not a generic
      // failure (#50).
      status = /permission|denied|deny|approv/i.test(reported) ? 'permission' : 'failed'
      error = reported || 'the Agent tool call failed'
    } else if (failed) {
      status = 'failed'
      error = (Array.isArray(resultMessage.errors) ? resultMessage.errors.join('; ') : '')
        || resultMessage.result
        || 'the dispatch turn failed'
    } else if (denials.length > 0) {
      // The ticket maps a permission denial to `permission` even when the
      // subagent still produced a report; the report stays on the record.
      status = 'permission'
      error = denials.map((denial) => denial?.tool_name).filter(Boolean).join(', ') || 'permission denied'
    } else if (reported !== '') {
      status = 'completed'
    }

    return {
      status,
      result: status === 'failed' ? null : (reported || null),
      usage: toolResult?.usage ?? null,
      providerAgentId: agentId,
      toolUseId,
      sidechainPath: sidechainPathOf({
        cwd: cwdOf(ctx, { providerSessionId, agentId }),
        sessionId: providerSessionId,
        agentId,
        projectsDir,
      }),
      ...(error !== undefined ? { error } : {}),
    }
  }

  return {
    available,
    run,
    /** Stop the dispatch turn's query. The record settles as cancelled; a late
     *  stream answer is ignored by the driver. */
    cancel({ runId } = {}) {
      const controller = controllers.get(runId)
      if (!controller || controller.signal.aborted) return
      controller.abort(new Error('the canvas subagent was cancelled'))
    },
  }
}

/**
 * Read an optional service without declaring it in the plugin's `inject`.
 * Cordis's context proxy throws on a bare `ctx.<name>` access for a service
 * the fiber did not inject; `ctx.get(name)` reads the same store directly and
 * answers `undefined` when the host does not provide it. A plain object (the
 * S2 fakes) has no `get` and is read by property.
 */
function optionalService(ctx, name) {
  if (!ctx) return null
  if (typeof ctx.get === 'function') return ctx.get(name) ?? null
  try {
    return ctx[name] ?? null
  } catch {
    return null
  }
}

/**
 * The host-fork fallback (#50): run the compiled branch as an external DSH
 * subagent. The provider owns the process, workspace and credentials; this
 * adapter owns the run's identity and its terminal mapping.
 *
 * @param {object} options
 * @param {object} options.ctx - the Cordis context (`ctx.agents`, `ctx.subagents`).
 * @param {string} [options.providerName] - the registered external provider.
 * @param {object} [options.logger]
 */
export function createFallbackSubagentRunner({
  ctx = null,
  providerName = DEFAULT_FALLBACK_PROVIDER,
  logger = console,
} = {}) {
  const subagents = optionalService(ctx, 'subagents')
  const provider = typeof subagents?.getProvider === 'function'
    ? subagents.getProvider(providerName)
    : undefined
  const available = Boolean(
    provider
    && typeof provider.start === 'function'
    && typeof subagents?.startActivation === 'function',
  )
  /** runId -> `{ controller, activation }`. */
  const running = new Map()

  /** The DSH subagent seam requires the exact live parent agent. A cold parent
   *  is resumed through the harness's own resolver, never guessed here. */
  async function liveParent(sessionId) {
    const agents = optionalService(ctx, 'agents')
    const live = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (live !== undefined) return live
    const sessionController = optionalService(ctx, 'sessionController')
    if (typeof sessionController?.resolveAgent !== 'function') return null
    try {
      const resolved = await sessionController.resolveAgent(sessionId)
      return resolved && typeof resolved === 'object' && 'agent' in resolved ? resolved.agent ?? null : null
    } catch (error) {
      logger.warn?.(`[subagent] could not resume ${sessionId}: ${messageOf(error)}`)
      return null
    }
  }

  async function run(ctx) {
    // Register before the first await: a cancel that lands while the parent
    // or the payload is still resolving must stop the run before any process
    // starts, not no-op on an absent entry.
    const controller = new AbortController()
    const state = { controller, activation: null }
    running.set(ctx.runId, state)
    const cancelled = () => ({ status: 'cancelled', error: 'cancelled by the host' })
    try {
      const agent = await liveParent(ctx.sessionId)
      if (controller.signal.aborted) return cancelled()
      if (!agent) {
        throw new SessionError('not-found', `the parent session ${ctx.sessionId} has no live agent`, {
          sessionId: ctx.sessionId,
        })
      }
      const payload = await ctx.resolvePayload()
      if (controller.signal.aborted) return cancelled()
      if (typeof payload !== 'string' || payload.trim() === '') {
        throw new SessionError('bad-request', 'the branch payload is empty', { runId: ctx.runId })
      }
      const activation = await subagents.startActivation({
        provider: providerName,
        label: CANVAS_SUBAGENT,
        prompt: [{ type: 'text', text: payload }],
        parent: agent,
        signal: controller.signal,
        // The caller consumes the result; the model is not notified and the
        // external run does not enter the session's subagent catalog.
        delivery: 'caller',
      })
      state.activation = activation
      // A cancel can land between publication and this assignment.
      if (controller.signal.aborted) await disposeQuietly(activation)
      const result = await activation.result
      return summarize(result, activation)
    } catch (error) {
      if (isAbort(error, controller)) return { status: 'cancelled', error: 'cancelled by the host' }
      throw error
    } finally {
      running.delete(ctx.runId)
    }
  }

  function summarize(result, activation) {
    const report = textOfContent(result?.output).trim()
    const diagnostic = typeof result?.diagnostic === 'string' && result.diagnostic !== ''
      ? result.diagnostic
      : null
    const stop = result?.stopReason
    const providerAgentId = activation?.childId != null ? String(activation.childId) : null

    let status = 'completed'
    if (stop === 'aborted') status = 'cancelled'
    else if (stop === 'refusal') status = 'failed'
    else if (stop === 'error' && diagnostic !== null && /denied|deny/i.test(diagnostic) && /permission/i.test(diagnostic)) status = 'permission'
    else if (stop !== 'completed') status = 'failed'
    else if (report === '') status = 'empty'

    return {
      status,
      result: report === '' ? null : report,
      usage: null,
      providerAgentId,
      toolUseId: null,
      sidechainPath: null,
      ...(status === 'completed' || status === 'empty'
        ? {}
        : { error: diagnostic ?? `the subagent ended with ${stop}` }),
    }
  }

  async function disposeQuietly(activation) {
    try {
      await activation?.dispose?.()
    } catch (error) {
      logger.warn?.(`[subagent] could not dispose the external run: ${messageOf(error)}`)
    }
  }

  return {
    available,
    run,
    /** Stop the external process: abort before publication, dispose after. */
    cancel({ runId } = {}) {
      const state = running.get(runId)
      if (!state || state.controller.signal.aborted) return
      state.controller.abort(new Error('the canvas subagent was cancelled'))
      void disposeQuietly(state.activation)
    },
  }
}

/**
 * The host-startup wiring (#50). Documented defaults:
 *   - `subagentNative` (runner | false): an explicit runner; `false` disables
 *     the path. Unset, the plugin builds the runner when the host supplies
 *     `subagentNativeTurn`, the executor of the dispatch turn's SDK query —
 *     the session's LLM provider owns that query, so only a provider that
 *     forwards the adapter's option fragment can supply it.
 *   - `subagentSdk` / `subagentApprove` / `subagentCwdOf`: optional pieces of
 *     that built runner (SDK handle, approval route, working-directory reader).
 *   - `subagentFallback` (runner | false): default is the DSH host-fork
 *     adapter when the harness registers an external subagent provider.
 *   - `subagentResolvePayload` (ctx => Promise<string>): default is the payload
 *     sent with the dispatch (the driver's own default).
 *   - `subagentFallbackProvider` (string): default `claude-code`.
 *
 * @param {object} options
 * @param {object} options.ctx - the Cordis context.
 * @param {object} [options.config] - the plugin config.
 * @param {object} [options.logger]
 */
export function createClaudeSubagentAdapters({ ctx = null, config = {}, logger = console } = {}) {
  const native = nativeFromConfig(config, logger)
  let fallback
  if (config.subagentFallback !== undefined && config.subagentFallback !== null) {
    // An explicit runner is used as is; `false` disables the path.
    fallback = config.subagentFallback === false ? null : (config.subagentFallback || null)
  } else {
    const adapter = createFallbackSubagentRunner({
      ctx,
      providerName: typeof config.subagentFallbackProvider === 'string' && config.subagentFallbackProvider !== ''
        ? config.subagentFallbackProvider
        : DEFAULT_FALLBACK_PROVIDER,
      logger,
    })
    // A host without the external provider has no host fork to offer.
    fallback = adapter.available ? adapter : null
  }
  return {
    native,
    fallback,
    resolvePayload: config.subagentResolvePayload ?? null,
  }
}

/**
 * The native runner, when the host owns the dispatch turn's query. A host
 * supplies `subagentNativeTurn` (the executor that merges the option fragment
 * into its SDK query); the plugin builds the runner around it so the fragment
 * and the run translation always come from one place. An explicit
 * `subagentNative` runner wins, and `false` disables the path.
 *
 * @param {object} config - the plugin config.
 * @param {object} logger
 * @returns {object|null}
 */
function nativeFromConfig(config, logger) {
  const configured = config.subagentNative ?? null
  if (configured !== null) return configured === false ? null : configured || null
  if (typeof config.subagentNativeTurn !== 'function') return null
  const runner = createNativeSubagentRunner({
    sdk: config.subagentSdk ?? detectClaudeSdk(),
    turn: config.subagentNativeTurn,
    approve: typeof config.subagentApprove === 'function' ? config.subagentApprove : null,
    cwdOf: typeof config.subagentCwdOf === 'function' ? config.subagentCwdOf : undefined,
    logger,
  })
  return runner.available ? runner : null
}
