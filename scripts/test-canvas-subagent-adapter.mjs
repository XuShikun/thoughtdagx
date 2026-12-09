#!/usr/bin/env node
// Seam S2 (#50): the two Claude runners behind the #47 subagent driver.
//
// The driver (test-canvas-subagent.mjs) owns the run record and the status
// machine. This file holds the adapters to their side of the contract:
//   - the native adapter builds the SDK `agents` definition, keeps the payload
//     behind the read-only canvas tool, never hands the payload to the turn,
//     and reads the foreground Agent `tool_result` back into the run fields;
//   - empty / failed / permission / cancelled map to the closed vocabulary,
//     and cancel aborts the dispatch turn's query;
//   - the host-fork fallback runs the payload as an external DSH subagent in
//     its own activation, maps its stop reasons and stops it on cancel.
//
// The SDK and the DSH subagent seam are fakes: neither needs a Claude CLI or
// a harness to prove the translation.
//
// Run: node scripts/test-canvas-subagent-adapter.mjs
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
let passed = 0, failed = 0
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const {
  CANVAS_SUBAGENT, CANVAS_MCP_TOOL, CANVAS_MCP_SERVER, AGENT_TOOL,
  DEFAULT_FALLBACK_PROVIDER,
  canvasSubagentDefinition, sidechainPathOf,
  createNativeSubagentRunner, createFallbackSubagentRunner,
  createClaudeSubagentAdapters,
} = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'claude-subagent.js')).href)
const { CANVAS_BRANCH_TOOL } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'subagent-driver.js')).href)

const tick = () => new Promise((resolve) => setImmediate(resolve))

/** The minimal SDK surface the adapter is allowed to depend on. */
function fakeSdk() {
  const tools = []
  return {
    tools,
    tool(name, description, inputSchema, handler) {
      const tool = { name, description, inputSchema, handler }
      tools.push(tool)
      return tool
    },
    createSdkMcpServer({ name, version, tools: servers }) {
      return { name, version, tools: servers }
    },
  }
}

/** One SDK message stream the fake turn hands back. */
function streamOf(messages) {
  return (async function* () {
    for (const message of messages) yield message
  })()
}

const USAGE = {
  input_tokens: 12, output_tokens: 34,
  cache_creation_input_tokens: null, cache_read_input_tokens: null,
}

function agentRun({ report = 'the branch report', agentId = 'agent-9', usage = USAGE } = {}) {
  return [
    {
      type: 'assistant', session_id: 'prov-1',
      message: {
        content: [{
          type: 'tool_use', id: 'toolu-1', name: AGENT_TOOL,
          input: { subagent_type: CANVAS_SUBAGENT, description: 'read the branch', prompt: 'go' },
        }],
      },
    },
    {
      type: 'user', session_id: 'prov-1',
      tool_use_result: {
        agentId, content: [{ type: 'text', text: report }], usage, totalToolUseCount: 3, totalTokens: 46,
      },
      message: {
        content: [{
          type: 'tool_result', tool_use_id: 'toolu-1', content: [{ type: 'text', text: report }],
        }],
      },
    },
    {
      type: 'result', subtype: 'success', is_error: false, result: 'ok',
      usage: { input_tokens: 100, output_tokens: 50 }, permission_denials: [], session_id: 'prov-1',
    },
  ]
}

function harness({ scripts = [], approve, available = true } = {}) {
  const sdk = fakeSdk()
  const turns = []
  const runner = createNativeSubagentRunner({
    sdk: available ? sdk : null,
    turn: ({ instruction, options, run }) => {
      turns.push({ instruction, options, run })
      return streamOf(scripts.shift() ?? [])
    },
    approve,
    cwdOf: () => '/work',
    projectsDir: '/projects',
    logger: { warn() {}, error() {} },
  })
  return { sdk, turns, runner }
}

function runContext(overrides = {}) {
  return {
    runId: 'run-1',
    sessionId: 's1',
    dispatchTurnId: 'turn-1',
    mode: 'native',
    input: { sourceBranchNodeId: 'bypass-root', dispatchTurnId: 'turn-1', instruction: 'Use the Agent tool for canvas-7' },
    payload: 'BRANCH BYTES',
    resolvePayload: async () => 'BRANCH BYTES',
    agent: { zeroContext: true, readOnlyCanvas: true, canvasBranchTool: CANVAS_BRANCH_TOOL, allowAgentTool: false },
    ...overrides,
  }
}

console.log('The native adapter builds the Agent definition, not the payload')
{
  const { runner, turns } = harness({ scripts: [agentRun()] })
  ok('the native adapter is available when the SDK and a turn executor are injected', runner.available === true)
  ok('an adapter without an SDK is unavailable', harness({ available: false }).runner.available === false)

  const answer = await runner.run(runContext())
  const { instruction, options } = turns[0]
  ok('the dispatch turn carries the instruction, never the payload',
    instruction === 'Use the Agent tool for canvas-7' && !instruction.includes('BRANCH BYTES'), instruction)
  ok('the canvas-subagent definition rides the SDK agents option',
    options.agents?.[CANVAS_SUBAGENT]?.description?.length > 0, JSON.stringify(Object.keys(options.agents ?? {})))
  ok('the subagent starts zero-context and cannot recurse',
    /zero context/i.test(options.agents[CANVAS_SUBAGENT].prompt)
    && options.agents[CANVAS_SUBAGENT].disallowedTools?.includes(AGENT_TOOL),
    options.agents?.[CANVAS_SUBAGENT]?.prompt)
  ok('the subagent inherits the parent tool pool (no explicit tools list)',
    options.agents[CANVAS_SUBAGENT].tools === undefined)
  ok('the dispatch turn may call the Agent tool and the canvas tool without a prompt',
    options.allowedTools?.includes(AGENT_TOOL) && options.allowedTools?.includes(CANVAS_MCP_TOOL),
    JSON.stringify(options.allowedTools))
  ok('the canvas tool is the only bridge to the branch',
    options.mcpServers?.[CANVAS_MCP_SERVER]?.tools?.[0]?.name === CANVAS_BRANCH_TOOL,
    JSON.stringify(Object.keys(options.mcpServers ?? {})))
  ok('the payload is nowhere in the turn options',
    !JSON.stringify(options).includes('BRANCH BYTES'))
  ok('without a host approval route the adapter installs no prompt handler',
    options.canUseTool === undefined, JSON.stringify(Object.keys(options)))
  ok('the adapter adds no parent system prompt or session resume',
    options.systemPrompt === undefined && options.resume === undefined)

  console.log('\nThe foreground tool result becomes the run')
  ok('the report is the Agent tool_result',
    answer.status === 'completed' && answer.result === 'the branch report', JSON.stringify(answer))
  ok('the Agent use and sidechain are recorded',
    answer.toolUseId === 'toolu-1' && answer.providerAgentId === 'agent-9', JSON.stringify(answer))
  ok('the usage is the subagent\'s, not the dispatch turn\'s', same(answer.usage, USAGE), JSON.stringify(answer.usage))
  ok('the sidechain path sits under the parent provider session',
    answer.sidechainPath === '/projects/-work/prov-1/subagents/agent-agent-9.jsonl', answer.sidechainPath)
  ok('the adapter reports no error on success', answer.error === undefined)
}

console.log('\nThe canvas branch needs the dispatch token')
{
  const sdk = fakeSdk()
  let tool = null
  let definition = null
  const runner = createNativeSubagentRunner({
    sdk,
    turn: ({ options }) => {
      tool = options.mcpServers[CANVAS_MCP_SERVER].tools[0]
      definition = options.agents[CANVAS_SUBAGENT]
      return streamOf(agentRun())
    },
    logger: { warn() {}, error() {} },
  })
  const answer = await runner.run(runContext())
  const token = /dispatch token: ([0-9a-f-]+)/i.exec(definition.prompt)?.[1]
  const withToken = await tool.handler({ token })
  const without = await tool.handler({})
  const guessed = await tool.handler({ token: 'not-the-token' })
  ok('the subagent definition carries a per-run dispatch token',
    typeof token === 'string' && token.length > 0, definition.prompt)
  ok('the token opens the branch',
    withToken?.content?.[0]?.text === 'BRANCH BYTES' && withToken.isError !== true, JSON.stringify(withToken))
  ok('the dispatch turn cannot read the branch without the token',
    without?.isError === true && guessed?.isError === true, JSON.stringify({ without, guessed }))
  ok('the guarded read does not disturb the run', answer.status === 'completed', JSON.stringify(answer))
}

console.log('\nEmpty, failed and permission are distinct terminal states')
{
  const empty = await harness({ scripts: [agentRun({ report: '' })] }).runner.run(runContext())
  ok('an empty report is `empty`', empty.status === 'empty' && empty.result === null, JSON.stringify(empty))

  const failed = await harness({
    scripts: [[{
      type: 'result', subtype: 'error_during_execution', is_error: true,
      errors: ['the subagent hit an error'], result: '', usage: {}, permission_denials: [], session_id: 'prov-1',
    }]],
  }).runner.run(runContext())
  ok('an SDK error result is `failed` with its reason',
    failed.status === 'failed' && /hit an error/.test(failed.error), JSON.stringify(failed))

  const denied = await harness({
    scripts: [[{
      type: 'result', subtype: 'success', is_error: false, result: '',
      usage: {}, permission_denials: [{ tool_name: 'Bash', tool_use_id: 'toolu-2' }], session_id: 'prov-1',
    }]],
  }).runner.run(runContext())
  ok('a denied permission with no report is `permission`',
    denied.status === 'permission' && /Bash/.test(denied.error), JSON.stringify(denied))

  const withReport = await harness({
    scripts: [[
      agentRun()[0],
      agentRun()[1],
      {
        type: 'result', subtype: 'success', is_error: false, result: '',
        usage: {}, permission_denials: [{ tool_name: 'Bash', tool_use_id: 'toolu-2' }], session_id: 'prov-1',
      },
    ]],
  }).runner.run(runContext())
  ok('a denial still settles `permission` and keeps the report',
    withReport.status === 'permission' && withReport.result === 'the branch report', JSON.stringify(withReport))

  const deniedAgent = await harness({
    scripts: [[
      agentRun()[0],
      {
        type: 'user', session_id: 'prov-1',
        tool_use_result: { agentId: 'agent-9', content: [{ type: 'text', text: 'Permission to use the Agent tool has been denied.' }] },
        message: {
          content: [{
            type: 'tool_result', tool_use_id: 'toolu-1', is_error: true,
            content: [{ type: 'text', text: 'Permission to use the Agent tool has been denied.' }],
          }],
        },
      },
      { type: 'result', subtype: 'success', is_error: false, result: '', usage: {}, permission_denials: [], session_id: 'prov-1' },
    ]],
  }).runner.run(runContext())
  ok('a denied Agent call is `permission`, not `failed`',
    deniedAgent.status === 'permission' && /denied/.test(deniedAgent.error), JSON.stringify(deniedAgent))
}

console.log('\nCancel stops the dispatch turn')
{
  const sdk = fakeSdk()
  let controller = null
  const runner = createNativeSubagentRunner({
    sdk,
    turn: ({ options }) => {
      controller = options.abortController
      return (async function* () {
        yield { type: 'assistant', session_id: 'prov-1', message: { content: [] } }
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (options.abortController.signal.aborted) onAbort()
          else options.abortController.signal.addEventListener('abort', onAbort, { once: true })
        })
      })()
    },
    logger: { warn() {}, error() {} },
  })
  const pending = runner.run(runContext())
  await tick()
  runner.cancel({ runId: 'run-1', reason: 'user' })
  const answer = await pending
  ok('the adapter aborts the dispatch turn\'s query', controller?.signal.aborted === true)
  ok('an aborted query settles as `cancelled`', answer.status === 'cancelled', JSON.stringify(answer))
}

console.log('\nApprovals use the host handler')
{
  const decisions = []
  const { runner, turns } = harness({
    scripts: [agentRun()],
    approve: async (request) => {
      decisions.push(request)
      return request.toolName === 'Bash' ? 'rejected' : 'allowed-once'
    },
  })
  await runner.run(runContext())
  const { canUseTool } = turns[0].options
  const allowed = await canUseTool('Read', { file_path: '/work/a' }, { signal: new AbortController().signal })
  const denied = await canUseTool('Bash', { command: 'rm -rf /' }, { signal: new AbortController().signal })
  ok('an allowed approval returns the SDK allow result',
    allowed.behavior === 'allow' && same(allowed.updatedInput, { file_path: '/work/a' }), JSON.stringify(allowed))
  ok('a rejected approval returns the SDK deny result',
    denied.behavior === 'deny', JSON.stringify(denied))
  ok('the host sees the tool and session',
    decisions[0]?.toolName === 'Read' && decisions[0]?.sessionId === 's1', JSON.stringify(decisions[0]))
}

console.log('\nThe host-fork fallback runs the payload as an external subagent')
{
  ok('the fallback provider defaults to the Claude Code external provider',
    DEFAULT_FALLBACK_PROVIDER === 'claude-code')

  const { ctx, activations, starts, agents } = fakeDshHost()
  const agent = { id: 's1', session: { id: 's1' } }
  agents.set('s1', agent)
  const runner = createFallbackSubagentRunner({ ctx, logger: { warn() {} } })
  ok('the fallback is available when the host registers the provider', runner.available === true)
  ok('the fallback is unavailable without the provider',
    createFallbackSubagentRunner({ ctx: fakeDshHost({ provider: null }).ctx }).available === false)

  // Cordis's context proxy throws on a bare `ctx.<service>` the fiber did not
  // inject; the fallback must read optional services through `ctx.get`.
  const services = {
    agents: { get: () => undefined },
    subagents: {
      getProvider: () => ({ name: 'claude-code', start: async () => ({}) }),
      startActivation: async () => {},
    },
    sessionController: null,
  }
  const cordisCtx = new Proxy({ get: (name) => services[name] }, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol' || prop === 'then' || prop.startsWith('_')) return undefined
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })
  ok('optional services are read without an inject declaration',
    createFallbackSubagentRunner({ ctx: cordisCtx, logger: { warn() {} } }).available === true)

  const pending = runner.run(runContext({ mode: 'fallback' }))
  await tick()
  const spec = starts[0]
  ok('the fallback is a caller-delivered external activation',
    spec?.provider === 'claude-code' && spec?.delivery === 'caller', JSON.stringify({ provider: spec?.provider, delivery: spec?.delivery }))
  ok('the fallback prompt is the compiled branch payload',
    same(spec?.prompt, [{ type: 'text', text: 'BRANCH BYTES' }]), JSON.stringify(spec?.prompt))
  ok('the fallback is parented to the exact live session agent', spec?.parent === agent)

  activations[0].resolve({ output: [{ type: 'text', text: 'the external report' }], stopReason: 'completed' })
  const answer = await pending
  ok('a completed external run reports its output',
    answer.status === 'completed' && answer.result === 'the external report', JSON.stringify(answer))
  ok('the provider agent id is the activation id; the Agent tool fields are null',
    answer.providerAgentId === 'child-1' && answer.toolUseId === null, JSON.stringify(answer))
  ok('an external run has no sidechain or usage',
    answer.sidechainPath === null && answer.usage === null, JSON.stringify(answer))
}

console.log('\nThe fallback maps stop reasons and stops the process')
{
  const refused = await fallbackAnswer({ output: [], stopReason: 'refusal', diagnostic: 'the child declined' })
  ok('a refusal is `failed` with its diagnostic',
    refused.status === 'failed' && refused.error === 'the child declined', JSON.stringify(refused))

  const denied = await fallbackAnswer({
    output: [], stopReason: 'error',
    diagnostic: 'Claude Code unattended decision (mode: dontAsk; request: tool permission; decision: denied): no approval',
  })
  ok('an unattended permission denial is `permission`', denied.status === 'permission', JSON.stringify(denied))

  const empty = await fallbackAnswer({ output: [], stopReason: 'completed' })
  ok('a completed run with no output is `empty`', empty.status === 'empty', JSON.stringify(empty))

  const { ctx, starts, agents } = fakeDshHost()
  agents.set('s1', { id: 's1', session: { id: 's1' } })
  const runner = createFallbackSubagentRunner({ ctx, logger: { warn() {} } })
  const pending = runner.run(runContext({ mode: 'fallback' }))
  await tick()
  runner.cancel({ runId: 'run-1', reason: 'user' })
  ok('cancel aborts the activation signal', starts[0]?.signal.aborted === true)
  const cancelled = await pending
  ok('a cancelled external run settles as `cancelled`', cancelled.status === 'cancelled', JSON.stringify(cancelled))

  const slow = fakeDshHost()
  slow.agents.set('s1', { id: 's1', session: { id: 's1' } })
  let release
  const slowRunner = createFallbackSubagentRunner({ ctx: slow.ctx, logger: { warn() {} } })
  const slowPending = slowRunner.run(runContext({
    mode: 'fallback',
    resolvePayload: () => new Promise((resolve) => { release = resolve }),
  }))
  await tick()
  slowRunner.cancel({ runId: 'run-1', reason: 'user' })
  release('BRANCH BYTES')
  const early = await slowPending
  ok('a cancel before the payload resolves never starts a process',
    early.status === 'cancelled' && slow.starts.length === 0, JSON.stringify({ status: early.status, starts: slow.starts.length }))
}

console.log('\nThe host wiring chooses a fallback by default')
{
  const { ctx, activations, agents } = fakeDshHost()
  agents.set('s1', { id: 's1', session: { id: 's1' } })
  const adapters = createClaudeSubagentAdapters({ ctx, config: {}, logger: { warn() {} } })
  ok('without config the DSH host-fork fallback is wired', adapters.fallback?.available === true)
  ok('the native adapter stays off until a host supplies its turn executor',
    adapters.native === null, JSON.stringify(adapters.native))
  ok('an explicit false disables the fallback',
    createClaudeSubagentAdapters({ ctx, config: { subagentFallback: false } }).fallback === null)
  const off = createClaudeSubagentAdapters({ ctx: {}, config: {} })
  ok('a host without the subagent seam gets no fallback', off.fallback === null)

  const built = createClaudeSubagentAdapters({
    ctx: {},
    config: { subagentNativeTurn: async function* () {}, subagentSdk: fakeSdk() },
    logger: { warn() {} },
  })
  ok('a host that supplies the dispatch turn executor gets the shipped native runner',
    built.native?.available === true, JSON.stringify(built.native ?? null))
  // Leave no activation dangling.
  activations.length = 0
}

/** The definition and the sidechain path are pure, so hold them directly. */
{
  const definition = canvasSubagentDefinition()
  ok('the definition is named by the dispatch instruction',
    definition.description.length > 0 && definition.disallowedTools.includes(AGENT_TOOL),
    JSON.stringify(definition))
  ok('the sidechain path follows the provider layout',
    sidechainPathOf({ cwd: '/a/b.c', sessionId: 'prov-1', agentId: 'agent-9', projectsDir: '/projects' })
      === '/projects/-a-b-c/prov-1/subagents/agent-agent-9.jsonl',
    sidechainPathOf({ cwd: '/a/b.c', sessionId: 'prov-1', agentId: 'agent-9', projectsDir: '/projects' }))
  ok('the canvas tool name matches the dispatch instruction',
    CANVAS_MCP_TOOL === `mcp__${CANVAS_MCP_SERVER}__${CANVAS_BRANCH_TOOL}`, CANVAS_MCP_TOOL)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)

async function fallbackAnswer(result) {
  const { ctx, activations, agents } = fakeDshHost()
  agents.set('s1', { id: 's1', session: { id: 's1' } })
  const runner = createFallbackSubagentRunner({ ctx, logger: { warn() {} } })
  const pending = runner.run(runContext({ mode: 'fallback' }))
  await tick()
  activations[0].resolve(result)
  return pending
}

/** A DSH context with just the subagent seam the fallback uses. */
function fakeDshHost({ provider = 'claude-code' } = {}) {
  const starts = []
  const activations = []
  const agents = new Map()
  const ctx = {
    agents: { get: (sessionId) => agents.get(sessionId) },
    subagents: {
      getProvider(name) {
        return provider !== null && name === provider ? { name, start: async () => ({}) } : undefined
      },
      async startActivation(spec) {
        starts.push(spec)
        let resolve, reject
        const result = new Promise((res, rej) => { resolve = res; reject = rej })
        const activation = { childId: 'child-1', name: 'child-1', result, resolve, reject, disposed: 0 }
        activations.push(activation)
        // Cancellation before publication is the provider's own rejection.
        spec.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }, { once: true })
        return {
          childId: 'child-1',
          name: 'child-1',
          result,
          async dispose() { activation.disposed += 1 },
        }
      },
    },
  }
  return { ctx, starts, activations, agents }
}
