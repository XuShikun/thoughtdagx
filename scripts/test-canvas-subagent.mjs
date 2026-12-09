#!/usr/bin/env node
// Seam S2 (#47): the same-session branch return through a subagent.
//
// The driver owns the run record, the status vocabulary, timeout/cancel/retry,
// the one-active-run rule, the runtime hold and the restart reconciliation.
// The runners are injected, so these tests use controllable fakes and a manual
// clock/timer:
//   - a run records its parent, branch, dispatch turn, mode and timestamps;
//   - the native path takes no extra runtime slot, the fallback takes one;
//   - completed / empty / failed / permission / timeout / cancelled are terminal
//     exactly once, and a late runner answer is ignored;
//   - a retry is a new dispatch turn; the same dispatch turn is idempotent;
//   - one active run per session, parallel across sessions;
//   - observed / converted / divergent / runner-less hosts are refused;
//   - a host restart reconciles a live record to `interrupted`;
//   - the bridge routes dispatch and cancel through the driver.
//
// Run: node scripts/test-canvas-subagent.mjs
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const {
  createSubagentDriver, DEFAULT_SUBAGENT_TIMEOUT_MS, CANVAS_BRANCH_TOOL,
  isActiveSubagentStatus,
} = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'subagent-driver.js')).href);
const { createRuntimeManager } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'runtime-manager.js')).href);
const { createCanvasBridge } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'bridge.js')).href);
const { SessionError } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'contract.js')).href);

const tick = () => new Promise((resolve) => setImmediate(resolve));
const noop = () => {};

function manualClock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

/** Timers the test fires by hand, so the 30-minute limit is one call away. */
function manualTimers() {
  let next = 0;
  const pending = new Map();
  return {
    pending,
    setTimer(callback, ms) {
      const handle = ++next;
      pending.set(handle, { callback, ms });
      return handle;
    },
    clearTimer(handle) { pending.delete(handle); },
    fireAll() {
      const due = [...pending.values()];
      pending.clear();
      for (const timer of due) timer.callback();
    },
    delays: () => [...pending.values()].map((timer) => timer.ms),
  };
}

/** A registry with the one subagent ledger method the driver uses. */
function fakeRegistry(seed = {}) {
  const records = new Map(Object.entries(seed));
  return {
    get: (sessionId) => records.get(sessionId) ?? null,
    records: () => [...records.entries()].map(([sessionId, record]) => ({ sessionId, record })),
    runsOf: (sessionId) => records.get(sessionId)?.subagentRuns ?? [],
    async recordSubagentRun(sessionId, entry) {
      const record = records.get(sessionId) ?? { sessionId, subagentRuns: [] };
      const runs = (record.subagentRuns ?? []).filter((run) => run.runId !== entry.runId);
      record.subagentRuns = [...runs, { ...entry, parentSessionId: entry.parentSessionId ?? sessionId }];
      records.set(sessionId, record);
      return record;
    },
  };
}

/** A runner the test answers when it wants to. */
function fakeRunner({ available = true } = {}) {
  const runs = [];
  const cancels = [];
  return {
    available,
    runs,
    cancels,
    run(context) {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      runs.push({ context, resolve, reject });
      return promise;
    },
    cancel(call) { cancels.push(call); },
    answer(index, answer) { runs[index].resolve(answer); },
    fail(index, error) { runs[index].reject(error); },
  };
}

/** A runtime whose turn callbacks the test never needs for this driver. */
function fakeRuntime(sessionId) {
  return {
    sessionId,
    aborts: 0,
    async nextTurnIndex() { return 1; },
    async prompt() {},
    interrupt() {},
    abort() { this.aborts++; },
    onTurnEnd() { return noop; },
  };
}

function fakeFactory() {
  return {
    sdkVersion: () => '0.3.335',
    async start(sessionId) { return fakeRuntime(sessionId); },
  };
}

function harness({
  native = true,
  fallback = false,
  nativeRunner: providedNative = null,
  fallbackRunner: providedFallback = null,
  registry = fakeRegistry(),
  runtimes,
  clock,
  timers: providedTimers,
  ...rest
} = {}) {
  const nativeRunner = providedNative ?? (native ? fakeRunner() : null);
  const fallbackRunner = providedFallback ?? (fallback ? fakeRunner() : null);
  const timers = providedTimers ?? manualTimers();
  const runtimeManager = runtimes ?? createRuntimeManager({ factory: fakeFactory() });
  const clockSource = clock ?? manualClock();
  let nextId = 0;
  const driver = createSubagentDriver({
    registry,
    runtimes: runtimeManager,
    native: nativeRunner,
    fallback: fallbackRunner,
    clock: clockSource.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    newId: () => `run-${++nextId}`,
    onChange: rest.onChange ?? noop,
    logger: { warn: noop, error: noop, info: noop },
    ...rest,
  });
  return { driver, nativeRunner, fallbackRunner, timers, clock: clockSource, runtimes: runtimeManager };
}

async function rejection(promise) {
  try { await promise; return null; } catch (error) { return error; }
}

console.log('The run record is the dispatch turn\'s account');
{
  const clock = manualClock();
  const registry = fakeRegistry();
  const { driver, nativeRunner } = harness({ clock, registry });
  ok('the default timeout is 30 minutes', DEFAULT_SUBAGENT_TIMEOUT_MS === 30 * 60 * 1000, String(DEFAULT_SUBAGENT_TIMEOUT_MS));
  ok('the capability follows the injected runner', driver.capabilities().nativeSubagent === true, JSON.stringify(driver.capabilities()));
  ok('the branch tool name is part of the contract', CANVAS_BRANCH_TOOL === 'get_canvas_branch', CANVAS_BRANCH_TOOL);

  const dispatched = await driver.dispatchSubagent('s1', {
    sourceBranchNodeId: 'canvas-7',
    dispatchTurnId: 'turn-4',
    instruction: 'read the branch',
    payload: 'the branch bytes',
  });
  await tick();
  ok('dispatch names the run and the native mode', dispatched.runId === 'run-1' && dispatched.mode === 'native', JSON.stringify(dispatched));
  const run = driver.activeRunOf('s1');
  ok('the active run is the one just dispatched', run?.runId === 'run-1' && run.status === 'running', JSON.stringify(run));
  ok('the record names its parent session and branch',
    run.parentSessionId === 's1' && run.sourceBranchNodeId === 'canvas-7',
    JSON.stringify({ parent: run.parentSessionId, branch: run.sourceBranchNodeId }));
  ok('the dispatch turn anchors the run', run.dispatchTurnId === 'turn-4', JSON.stringify(run.dispatchTurnId));
  ok('the run starts at the injected clock with no end', run.startedAt === clock.now() && run.endedAt === null,
    JSON.stringify({ startedAt: run.startedAt, endedAt: run.endedAt }));
  ok('the runner receives the run and the payload resolver', nativeRunner.runs.length === 1
    && nativeRunner.runs[0].context.runId === 'run-1'
    && nativeRunner.runs[0].context.mode === 'native'
    && 'resolvePayload' in nativeRunner.runs[0].context,
    JSON.stringify(nativeRunner.runs[0]?.context));
  ok('the runner is told the dispatch turn and the mandatory agent policy',
    nativeRunner.runs[0].context.dispatchTurnId === 'turn-4'
    && nativeRunner.runs[0].context.agent?.zeroContext === true
    && nativeRunner.runs[0].context.agent?.readOnlyCanvas === true
    && nativeRunner.runs[0].context.agent?.canvasBranchTool === CANVAS_BRANCH_TOOL
    && nativeRunner.runs[0].context.agent?.allowAgentTool === false,
    JSON.stringify(nativeRunner.runs[0]?.context));
  ok('the runner can read the branch payload the dispatch carried',
    nativeRunner.runs[0].context.payload === 'the branch bytes'
    && await nativeRunner.runs[0].context.resolvePayload() === 'the branch bytes',
    JSON.stringify(nativeRunner.runs[0]?.context.payload));
  ok('the payload never enters the run record or the ledger',
    run.input?.payload === undefined
    && registry.runsOf('s1')[0]?.input?.payload === undefined
    && !JSON.stringify(registry.runsOf('s1')[0]).includes('the branch bytes'),
    JSON.stringify(registry.runsOf('s1')[0]));
  ok('the ledger already has the running record', registry.runsOf('s1')[0]?.status === 'running',
    JSON.stringify(registry.runsOf('s1')));
  ok('the run is active until it settles', isActiveSubagentStatus(run.status) === true);

  nativeRunner.answer(0, {
    result: 'the branch answer',
    usage: { input_tokens: 12, output_tokens: 34 },
    sidechainPath: '/tmp/sidechain.jsonl',
    providerAgentId: 'agent-9',
    toolUseId: 'toolu-2',
  });
  await tick();
  await tick();
  const done = driver.activeRunOf('s1');
  ok('a report settles the run as completed and ends it',
    done === null && driver.runsOf('s1')[0].status === 'completed',
    JSON.stringify(driver.runsOf('s1')));
  const finished = driver.runsOf('s1')[0];
  ok('the result is the run\'s account, not a child node',
    finished.result === 'the branch answer', JSON.stringify(finished.result));
  ok('reported usage, sidechain and provider ids land on the record',
    finished.usage?.input_tokens === 12
    && finished.sidechainPath === '/tmp/sidechain.jsonl'
    && finished.providerAgentId === 'agent-9'
    && finished.toolUseId === 'toolu-2',
    JSON.stringify(finished));
  ok('the end timestamp is the clock at settle', finished.endedAt === clock.now(), JSON.stringify(finished.endedAt));
  ok('the settled record is persisted', registry.runsOf('s1')[0].status === 'completed',
    JSON.stringify(registry.runsOf('s1')));
}

console.log('\nA host resolver owns the canvas tool when one is configured');
{
  const registry = fakeRegistry();
  const asked = [];
  const { driver, nativeRunner } = harness({
    registry,
    resolvePayload: async (ctx) => { asked.push(ctx); return 'resolved bytes'; },
  });
  await driver.dispatchSubagent('s1', {
    sourceBranchNodeId: 'canvas-7',
    dispatchTurnId: 'turn-4',
    payload: 'sent bytes',
  });
  await tick();
  ok('the configured resolver answers instead of the dispatched payload',
    await nativeRunner.runs[0].context.resolvePayload() === 'resolved bytes',
    JSON.stringify(nativeRunner.runs[0]?.context.payload));
  ok('the resolver is told the run and the branch it reads',
    asked[0]?.runId === 'run-1'
    && asked[0]?.sessionId === 's1'
    && asked[0]?.sourceBranchNodeId === 'canvas-7'
    && asked[0]?.dispatchTurnId === 'turn-4',
    JSON.stringify(asked[0]));
}

console.log('\nTerminal states are closed and decided once');
{
  const { driver, nativeRunner } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  nativeRunner.answer(0, {});
  await tick(); await tick();
  ok('an empty report is `empty`, not `completed`', driver.runsOf('s1')[0].status === 'empty',
    driver.runsOf('s1')[0].status);
}
{
  const { driver, nativeRunner } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  nativeRunner.fail(0, new Error('the model exploded'));
  await tick(); await tick();
  const run = driver.runsOf('s1')[0];
  ok('a runner error is `failed` with its message',
    run.status === 'failed' && run.error === 'the model exploded', JSON.stringify(run));
}
{
  const { driver, nativeRunner } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  const denied = new Error('permission denied by the provider');
  denied.code = 'permission';
  nativeRunner.fail(0, denied);
  await tick(); await tick();
  ok('a permission denial is its own terminal state', driver.runsOf('s1')[0].status === 'permission',
    driver.runsOf('s1')[0].status);
}
{
  const { driver, nativeRunner } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  nativeRunner.answer(0, { status: 'failed', error: 'the runner said so' });
  await tick(); await tick();
  const run = driver.runsOf('s1')[0];
  ok('an explicit runner status wins over the result', run.status === 'failed' && run.error === 'the runner said so',
    JSON.stringify(run));
}
{
  const { driver, nativeRunner } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  nativeRunner.answer(0, { status: 'running', result: 'a real report' });
  await tick(); await tick();
  const run = driver.runsOf('s1')[0];
  ok('a runner cannot settle back into the active vocabulary',
    run.status === 'completed' && !isActiveSubagentStatus(run.status), JSON.stringify(run));
}

console.log('\nApproval keeps the run active and clears back to running');
{
  const { driver } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  ok('a pending approval moves the run to `approval`', driver.markApproval('s1', 'run-1').status === 'approval');
  ok('an approval is still active', driver.activeRunOf('s1')?.status === 'approval');
  const busy = await rejection(driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't2' }));
  ok('a second dispatch while approval is pending is turn-in-progress',
    busy instanceof SessionError && busy.code === 'turn-in-progress' && busy.detail?.runId === 'run-1',
    busy && `${busy.code}: ${busy.message}`);
  ok('answering the approval clears back to running', driver.clearApproval('s1', 'run-1').status === 'running');
}

console.log('\nTimeout and cancel are terminal, and the runner is asked to stop');
{
  const timers = manualTimers();
  const { driver, nativeRunner } = harness({ timers });
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  ok('the run arms the 30-minute timer', timers.delays().includes(30 * 60 * 1000), JSON.stringify(timers.delays()));
  timers.fireAll();
  const run = driver.runsOf('s1')[0];
  ok('the timeout is a terminal `timeout`', run.status === 'timeout' && run.endedAt !== null, JSON.stringify(run));
  ok('the timeout error names the limit', /30 minute/.test(run.error ?? ''), String(run.error));
  ok('the runner was asked to stop for the timeout',
    nativeRunner.cancels.some((call) => call.reason === 'timeout'), JSON.stringify(nativeRunner.cancels));
  nativeRunner.answer(0, { result: 'too late' });
  await tick(); await tick();
  ok('a late runner answer does not rewrite the terminal record',
    driver.runsOf('s1')[0].status === 'timeout' && driver.runsOf('s1')[0].result === null,
    JSON.stringify(driver.runsOf('s1')[0]));
}
{
  const { driver, nativeRunner } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  const cancelled = driver.cancelSubagent('s1', 'run-1');
  ok('cancel settles the record as `cancelled`', cancelled.status === 'cancelled', JSON.stringify(cancelled));
  ok('cancel asks the runner to stop', nativeRunner.cancels.some((call) => call.reason === 'user'),
    JSON.stringify(nativeRunner.cancels));
  ok('a cancelled run frees the session', driver.activeRunOf('s1') === null);
  nativeRunner.answer(0, { result: 'ignored' });
  await tick(); await tick();
  ok('an answer after cancel is ignored', driver.runsOf('s1')[0].status === 'cancelled',
    driver.runsOf('s1')[0].status);
  const missing = await rejection(Promise.resolve().then(() => driver.cancelSubagent('s1', 'never')));
  ok('cancelling an unknown run is not-found', missing instanceof SessionError && missing.code === 'not-found',
    missing && missing.code);
}

console.log('\nCancelling the dispatch turn settles the run it started');
{
  const { driver, nativeRunner } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  ok('a turn with no matching run is a no-op', driver.cancelRunForTurn('s1', 't2') === null);
  ok('the run on another turn stays active', driver.runsOf('s1')[0].status === 'running',
    driver.runsOf('s1')[0].status);
  const settled = driver.cancelRunForTurn('s1', 't1');
  ok('the run anchored to the cancelled turn is `cancelled`',
    settled?.status === 'cancelled' && driver.activeRunOf('s1') === null, JSON.stringify(settled));
  ok('the turn cancel asked the runner to stop',
    nativeRunner.cancels.some((call) => call.reason === 'user'), JSON.stringify(nativeRunner.cancels));
  ok('a second turn cancel is a no-op', driver.cancelRunForTurn('s1', 't1') === null);
}

console.log('\nRetry is a new dispatch turn; the old record stays');
{
  const { driver, nativeRunner } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  nativeRunner.answer(0, { result: 'first' });
  await tick(); await tick();
  ok('the first run is complete', driver.runsOf('s1').length === 1 && driver.runsOf('s1')[0].status === 'completed');
  const retried = await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't2' });
  await tick();
  ok('a retry starts a new run for the new turn', retried.runId === 'run-2'
    && driver.runsOf('s1').length === 2, JSON.stringify(driver.runsOf('s1').map((run) => run.runId)));
  ok('the old record survives the retry', driver.runsOf('s1')[0].status === 'completed'
    && driver.runsOf('s1')[0].dispatchTurnId === 't1', JSON.stringify(driver.runsOf('s1')[0]));
}
{
  const { driver, nativeRunner } = harness();
  const first = await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  const replay = await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  ok('replaying the same dispatch turn is idempotent', replay.runId === first.runId
    && driver.runsOf('s1').length === 1 && nativeRunner.runs.length === 1,
    JSON.stringify({ replay, runs: driver.runsOf('s1').length }));
}

console.log('\nOne active run per session; sessions run in parallel');
{
  const { driver } = harness();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  const busy = await rejection(driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't2' }));
  ok('a second run on the same session is turn-in-progress',
    busy instanceof SessionError && busy.code === 'turn-in-progress' && busy.detail?.runId === 'run-1',
    busy && `${busy.code}: ${busy.message}`);
  await driver.dispatchSubagent('s2', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  ok('a different session dispatches while the first is running',
    driver.activeRunOf('s1') !== null && driver.activeRunOf('s2') !== null,
    JSON.stringify({ s1: driver.activeRunOf('s1')?.runId, s2: driver.activeRunOf('s2')?.runId }));
}

console.log('\nGates mirror the session lifecycle');
{
  const { driver } = harness({ leaseOf: () => 'observed' });
  const error = await rejection(driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b' }));
  ok('an observed session cannot dispatch', error instanceof SessionError && error.code === 'lease-conflict',
    error && `${error.code}: ${error.message}`);
}
{
  const { driver } = harness({ stateOf: () => 'converted' });
  const error = await rejection(driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b' }));
  ok('a converted session is not live',
    error instanceof SessionError && error.code === 'invalid-state' && error.detail?.reason === 'not-live',
    error && `${error.code}/${error.detail?.reason}`);
}
{
  // The production predicate is the async #42 `check`; a bare promise must
  // not read as "divergent" (it did, until S3 caught it).
  const { driver } = harness({ divergenceOf: async () => ({ kind: 'import' }) });
  const error = await rejection(driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b' }));
  ok('a divergent session is refused', error instanceof SessionError && error.code === 'divergence',
    error && error.code);
  ok('the divergence facts are awaited, not spread from a promise',
    error?.detail?.kind === 'import', error && JSON.stringify(error.detail));
  const clean = harness({ divergenceOf: async () => null })
  ok('an async clean check does not block the dispatch',
    (await clean.driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b' }).then(() => true, () => false)) === true)
}
{
  const { driver } = harness({ native: false, fallback: false });
  ok('no runner means the capability is false', driver.capabilities().nativeSubagent === false);
  const error = await rejection(driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b' }));
  ok('dispatching without a runner is unsupported', error instanceof SessionError && error.code === 'unsupported',
    error && error.code);
}
{
  const { driver } = harness();
  const error = await rejection(driver.dispatchSubagent('s1', {}));
  ok('a dispatch without a branch is bad-request', error instanceof SessionError && error.code === 'bad-request',
    error && error.code);
}

console.log('\nRuntime holds: native shares, fallback takes a slot');
{
  const runtimes = createRuntimeManager({ factory: fakeFactory(), clock: manualClock().now });
  const { driver, nativeRunner } = harness({ runtimes });
  await runtimes.acquire('s1');
  const before = runtimes.activeCount();
  await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  ok('a native run adds no runtime slot', runtimes.activeCount() === before,
    `${before} -> ${runtimes.activeCount()}`);
  const entry = [...runtimes.liveRuntimes()].find((runtime) => runtime.sessionId === 's1');
  ok('the parent runtime is live and held', entry !== undefined && runtimes.activeCount() === 1,
    JSON.stringify(runtimes.liveRuntimes().map((runtime) => runtime.sessionId)));
  nativeRunner.answer(0, { result: 'done' });
  await tick(); await tick();
  ok('finishing the native run keeps the parent runtime', runtimes.activeCount() === 1);
  await runtimes.releaseAll('test');
}
{
  const runtimes = createRuntimeManager({ factory: fakeFactory(), clock: manualClock().now });
  const { driver, fallbackRunner } = harness({ native: false, fallback: true, runtimes });
  await runtimes.acquire('s1');
  const before = runtimes.activeCount();
  const dispatched = await driver.dispatchSubagent('s1', { sourceBranchNodeId: 'b', dispatchTurnId: 't1' });
  await tick();
  ok('the fallback reports its mode', dispatched.mode === 'fallback', JSON.stringify(dispatched));
  ok('the fallback takes a runtime slot of its own', runtimes.activeCount() === before + 1,
    `${before} -> ${runtimes.activeCount()} (${JSON.stringify(runtimes.liveRuntimes().map((runtime) => runtime.sessionId))})`);
  // The synthetic key names no DSH session, so the manager reserves capacity
  // instead of starting a runtime for it (#50): it is a live slot without a
  // runtime, and the parent stays live and held for the external child.
  const key = `s1:subagent:${dispatched.runId}`;
  ok('the fallback runtime key is a live reserved slot',
    runtimes.stateOf(key) === 'live', runtimes.stateOf(key));
  const keys = runtimes.liveRuntimes().map((runtime) => runtime.sessionId);
  ok('a reserved slot is not a DSH runtime',
    !keys.includes(key) && keys.includes('s1'), JSON.stringify(keys));
  fallbackRunner.answer(0, { result: 'done' });
  await tick(); await tick();
  ok('finishing the fallback releases its slot', runtimes.activeCount() === before,
    `${before} -> ${runtimes.activeCount()}`);
  await runtimes.releaseAll('test');
}

console.log('\nA host restart interrupts what was left running');
{
  const registry = fakeRegistry({
    s1: {
      sessionId: 's1',
      subagentRuns: [{
        runId: 'run-old', parentSessionId: 's1', sourceBranchNodeId: 'b', status: 'running',
        startedAt: 500, endedAt: null, result: null, dispatchTurnId: 't0',
      }],
    },
  });
  const clock = manualClock(900);
  const { driver } = harness({ registry, clock });
  const interrupted = await driver.reconcile();
  ok('reconcile names the interrupted runs', interrupted.includes('run-old'), JSON.stringify(interrupted));
  const run = driver.runsOf('s1')[0];
  ok('the live record becomes `interrupted` and is ended',
    run.status === 'interrupted' && run.endedAt === 900, JSON.stringify(run));
  ok('the interruption explains itself', /restart/.test(run.error ?? ''), String(run.error));
  ok('the registry keeps the interrupted record', registry.runsOf('s1')[0].status === 'interrupted',
    JSON.stringify(registry.runsOf('s1')));
  ok('reconcile leaves no active run behind', driver.activeRunOf('s1') === null);
}
{
  const registry = fakeRegistry({
    s1: {
      sessionId: 's1',
      subagentRuns: [{
        runId: 'run-done', parentSessionId: 's1', sourceBranchNodeId: 'b', status: 'completed',
        startedAt: 500, endedAt: 600, result: 'old work',
      }],
    },
  });
  const { driver } = harness({ registry });
  await driver.reconcile();
  ok('a terminal record is loaded unchanged', driver.runsOf('s1')[0].status === 'completed'
    && driver.runsOf('s1')[0].result === 'old work', JSON.stringify(driver.runsOf('s1')[0]));
}
console.log('\nA restart reconciles only the unfinished runs of a multi-run ledger');
{
  const record = (over) => ({
    parentSessionId: 's1', sourceBranchNodeId: 'b', dispatchTurnId: 't0',
    endedAt: 200, result: 'report', ...over,
  });
  const registry = fakeRegistry({
    s1: {
      sessionId: 's1',
      subagentRuns: [
        record({ runId: 'run-old', status: 'completed', startedAt: 100, dispatchTurnId: 't1' }),
        record({ runId: 'run-live', status: 'running', startedAt: 300, endedAt: null, result: null, dispatchTurnId: 't2' }),
        record({ runId: 'run-waiting', status: 'approval', startedAt: 400, endedAt: null, result: null, dispatchTurnId: 't3' }),
        record({ runId: 'run-cut', status: 'interrupted', startedAt: 500, endedAt: 600, result: null, dispatchTurnId: 't4' }),
      ],
    },
  });
  const clock = manualClock(900);
  const { driver } = harness({ registry, clock });
  const interrupted = await driver.reconcile();
  ok('reconcile names every interrupted run, including the ones active at restart',
    same([...interrupted].sort(), ['run-cut', 'run-live', 'run-waiting']), JSON.stringify(interrupted));
  const runs = driver.runsOf('s1');
  ok('all four records of the branch survive the restart', runs.length === 4,
    JSON.stringify(runs.map((run) => run.runId)));
  const byId = Object.fromEntries(runs.map((run) => [run.runId, run]));
  ok('only the active records become interrupted',
    byId['run-live'].status === 'interrupted' && byId['run-waiting'].status === 'interrupted'
    && byId['run-old'].status === 'completed' && byId['run-cut'].status === 'interrupted',
    JSON.stringify(runs.map((run) => [run.runId, run.status])));
  ok('the reconciled runs are ended now and explain the restart',
    byId['run-live'].endedAt === 900 && byId['run-waiting'].endedAt === 900
    && /restart/.test(byId['run-live'].error ?? ''), JSON.stringify([byId['run-live'], byId['run-waiting']]));
  ok('an already-interrupted record keeps its original end and report',
    byId['run-cut'].endedAt === 600, JSON.stringify(byId['run-cut']));
  ok('the settled record keeps its result', byId['run-old'].result === 'report'
    && byId['run-old'].endedAt === 200, JSON.stringify(byId['run-old']));
  ok('every reconciled record is persisted back to the registry',
    registry.runsOf('s1').filter((run) => run.status === 'interrupted').length === 3
    && registry.runsOf('s1').find((run) => run.runId === 'run-live')?.endedAt === 900,
    JSON.stringify(registry.runsOf('s1').map((run) => [run.runId, run.status])));
  ok('no active run is left to hold a badge at running', driver.activeRunOf('s1') === null);
  ok('all records stay grouped under their source branch',
    runs.every((run) => run.sourceBranchNodeId === 'b'));
}

console.log('\nThe bridge routes dispatch and cancel through the driver');
{
  const { driver, nativeRunner } = harness();
  const registry = fakeRegistry();
  const bridge = createCanvasBridge({
    drivers: { claude: { ...driver, capabilities: () => ({ nativeSubagent: true }) } },
    registry,
  });
  const dispatched = await bridge.invoke('dispatchSubagent', {
    sessionId: 's1', sourceBranchNodeId: 'canvas-7', dispatchTurnId: 'turn-4',
  });
  await tick();
  ok('the dispatch route returns the run id', dispatched.runId === 'run-1', JSON.stringify(dispatched));
  ok('the route starts a real run', driver.activeRunOf('s1')?.sourceBranchNodeId === 'canvas-7');
  const cancelled = await bridge.invoke('cancelSubagent', { sessionId: 's1', runId: dispatched.runId });
  ok('the cancel route settles the run', cancelled.status === 'cancelled', JSON.stringify(cancelled));
  ok('the cancel route reached the runner', nativeRunner.cancels.some((call) => call.reason === 'user'));
  const unsupportedDriver = { capabilities: () => ({ nativeSubagent: false }) };
  const gated = createCanvasBridge({ drivers: { claude: unsupportedDriver }, registry });
  const error = await rejection(gated.invoke('dispatchSubagent', { sessionId: 's1', sourceBranchNodeId: 'b' }));
  ok('the route refuses when the capability is false', error instanceof SessionError && error.code === 'unsupported',
    error && error.code);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
