#!/usr/bin/env node
// Seam S2 (#30): the runtime lifecycle and the send/cancel half, over a fake
// provider runtime and an injected clock.
//
// The manager owns the lifecycle facts ADR 0011 names; the driver owns one
// turn per session. These tests prove:
//   - a runtime starts only on the first turn, with `resume` on every later
//     start and `enableFileCheckpointing: true` on every start;
//   - idle is ten minutes with no running turn, no approval and no subagent;
//   - the host cap (4) evicts the least-recently-used idle runtime, then
//     queues instead of rejecting;
//   - cancel interrupts and keeps the runtime; release aborts it;
//   - one in-flight turn per session, idempotent sends, and queueing when the
//     provider declares `queueTurns`;
//   - an SDK below 0.3.334 answers `unsupported-sdk-version`.
//
// Run: node scripts/test-canvas-runtime.mjs
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const noop = () => {};

const { createRuntimeManager, assertSupportedSdkVersion, MIN_CLAUDE_SDK_VERSION } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'runtime-manager.js')).href);
const { createTurnDriver } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'turn-driver.js')).href);
const { SessionError } = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'contract.js')).href);

/** A clock the test moves by hand. */
function manualClock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => { now += ms; },
  };
}

/** A Cordis-like event surface the test fires by hand. */
function eventHub() {
  const listeners = new Map();
  return {
    on(event, callback) {
      const list = listeners.get(event) ?? [];
      list.push(callback);
      listeners.set(event, list);
      return () => {
        const index = list.indexOf(callback);
        if (index !== -1) list.splice(index, 1);
      };
    },
    emit(event, ...args) {
      for (const callback of listeners.get(event) ?? []) callback(...args);
    },
  };
}

/** A factory that records every start and hands out observable runtimes. */
function fakeFactory({ sdkVersion = '0.3.335', failStart = null } = {}) {
  const starts = [];
  const runtimes = [];
  return {
    starts,
    runtimes,
    sdkVersion: () => sdkVersion,
    async start(sessionId, options) {
      const failure = failStart?.(sessionId);
      if (failure) throw failure;
      starts.push({ sessionId, ...options });
      const runtime = fakeRuntime(sessionId);
      runtimes.push(runtime);
      return runtime;
    },
  };
}

/** A runtime whose turn end the test fires by hand. */
function fakeRuntime(sessionId) {
  const listeners = [];
  return {
    sessionId,
    prompts: [],
    interrupts: 0,
    aborts: 0,
    turnIndex: 0,
    async nextTurnIndex() { return ++this.turnIndex; },
    async prompt(request) { this.prompts.push(request); },
    interrupt() { this.interrupts++; },
    abort() { this.aborts++; },
    onTurnEnd(turnIndex, callback) {
      const entry = { turnIndex, callback };
      listeners.push(entry);
      return () => {
        const index = listeners.indexOf(entry);
        if (index !== -1) listeners.splice(index, 1);
      };
    },
    endTurn(turnIndex, outcome = 'completed') {
      for (const entry of listeners.filter((candidate) => candidate.turnIndex === turnIndex)) {
        entry.callback(outcome);
      }
    },
  };
}

console.log('A live runtime can refresh the model catalog');
{
  const manager = createRuntimeManager({ factory: fakeFactory(), clock: manualClock().now });
  await manager.acquire('models');
  const runtimes = manager.liveRuntimes();
  ok('the manager lists the live runtime for catalog refresh', runtimes.length === 1 && runtimes[0].sessionId === 'models', JSON.stringify(runtimes.map((entry) => entry.sessionId)));
  ok('an idle manager lists no live runtime to probe', createRuntimeManager({ factory: fakeFactory() }).liveRuntimes().length === 0);
  await manager.releaseAll('test');
}

console.log('A runtime starts only on the first turn, and resumes after a release');
{
  const clock = manualClock();
  const factory = fakeFactory();
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false });
  ok('a session with no turn has no runtime', manager.stateOf('s1') === 'released', manager.stateOf('s1'));

  const first = await manager.acquire('s1');
  ok('the first acquire starts the runtime', factory.starts.length === 1 && first === factory.runtimes[0], JSON.stringify(factory.starts));
  ok('the first start is not a resume', factory.starts[0]?.resume === false, JSON.stringify(factory.starts[0]));
  ok('every start asks for file checkpoints', factory.starts.every((start) => start.enableFileCheckpointing === true), JSON.stringify(factory.starts));
  ok('a live runtime is reported live', manager.stateOf('s1') === 'live', manager.stateOf('s1'));

  const again = await manager.acquire('s1');
  ok('a second acquire reuses the live runtime', again === first && factory.starts.length === 1, `${factory.starts.length} starts`);

  await manager.release('s1', 'test');
  ok('release aborts the runtime', first.aborts === 1, String(first.aborts));
  ok('release frees the slot', manager.stateOf('s1') === 'released', manager.stateOf('s1'));

  const resumed = await manager.acquire('s1');
  ok('the next start resumes the session', factory.starts.length === 2 && factory.starts[1]?.resume === true, JSON.stringify(factory.starts[1]));
  ok('resume still asks for file checkpoints', factory.starts[1]?.enableFileCheckpointing === true, JSON.stringify(factory.starts[1]));
  ok('the resumed runtime is a new runtime', resumed !== first, 'the old runtime was handed out again');
}

console.log('\nIdle is ten minutes without a running turn, an approval or a subagent');
{
  const clock = manualClock();
  const factory = fakeFactory();
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false });
  const runtime = await manager.acquire('idle');
  clock.advance(9 * 60 * 1000);
  manager.sweep();
  ok('nine idle minutes keep the runtime', manager.stateOf('idle') === 'live' && runtime.aborts === 0, JSON.stringify({ state: manager.stateOf('idle'), aborts: runtime.aborts }));

  clock.advance(60 * 1000 + 1);
  manager.sweep();
  ok('ten idle minutes release it', manager.stateOf('idle') === 'released' && runtime.aborts === 1, JSON.stringify({ state: manager.stateOf('idle'), aborts: runtime.aborts }));

  const busy = await manager.acquire('busy');
  manager.beginTurn('busy');
  clock.advance(11 * 60 * 1000);
  manager.sweep();
  ok('a running turn is not idle', manager.stateOf('busy') === 'live' && busy.aborts === 0, JSON.stringify({ state: manager.stateOf('busy'), aborts: busy.aborts }));
  manager.endTurn('busy');
  clock.advance(10 * 60 * 1000 + 1);
  manager.sweep();
  ok('the ten minutes restart when the turn ends', manager.stateOf('busy') === 'released', manager.stateOf('busy'));

  const approving = await manager.acquire('approval');
  manager.hold('approval', 'approval');
  clock.advance(11 * 60 * 1000);
  manager.sweep();
  ok('a pending approval is not idle', manager.stateOf('approval') === 'live', manager.stateOf('approval'));
  manager.unhold('approval', 'approval');
  clock.advance(10 * 60 * 1000 + 1);
  manager.sweep();
  ok('releasing the hold restarts idle', manager.stateOf('approval') === 'released', manager.stateOf('approval'));
}

console.log('\nThe host cap evicts the least-recently-used idle runtime, then queues');
{
  const clock = manualClock();
  const factory = fakeFactory();
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false, capacity: 4 });
  const runtimes = [];
  for (const id of ['a', 'b', 'c', 'd']) {
    runtimes.push(await manager.acquire(id));
    clock.advance(1000);
  }
  ok('four live runtimes fit the cap', manager.activeCount() === 4, String(manager.activeCount()));

  // Touch a, so b is the least recently used.
  await manager.acquire('a');
  clock.advance(1000);
  const e = await manager.acquire('e');
  ok('a fifth session evicts the LRU idle runtime', runtimes[1].aborts === 1 && manager.stateOf('b') === 'released', JSON.stringify({ b: runtimes[1].aborts }));
  ok('the fifth session starts without error', manager.stateOf('e') === 'live' && e === factory.runtimes[4], manager.stateOf('e'));
  ok('the cap is not exceeded', manager.activeCount() === 4, String(manager.activeCount()));

  manager.beginTurn('a');
  manager.beginTurn('c');
  manager.beginTurn('d');
  manager.beginTurn('e');
  let queued = null;
  const pending = manager.acquire('f').then(() => { queued = 'started'; }, (error) => { queued = error; });
  ok('with no idle runtime the next acquire queues', manager.stateOf('f') === 'queued', manager.stateOf('f'));
  clock.advance(1000);
  await Promise.resolve();
  ok('a queued acquire does not start yet', factory.starts.length === 5 && queued === null, JSON.stringify({ starts: factory.starts.length, queued }));

  manager.endTurn('c');
  ok('ending a turn evicts the now-idle runtime for the queued session',
    runtimes[2].aborts === 1 && factory.starts.length === 6,
    JSON.stringify({ aborts: runtimes[2].aborts, starts: factory.starts.length }));
  await pending;
  ok('the queued session starts as soon as the slot frees, without the idle sweep',
    factory.starts.length === 6 && queued === 'started' && manager.stateOf('f') === 'live',
    JSON.stringify({ starts: factory.starts.length, queued, state: manager.stateOf('f') }));
  ok('the queued start also asks for file checkpoints', factory.starts[5]?.enableFileCheckpointing === true, JSON.stringify(factory.starts[5]));
}

console.log('\nThe SDK version gate');
{
  ok('the minimum SDK is 0.3.334', MIN_CLAUDE_SDK_VERSION === '0.3.334', MIN_CLAUDE_SDK_VERSION);
  let error = null;
  try { assertSupportedSdkVersion('0.3.333'); } catch (caught) { error = caught; }
  ok('a version below the minimum is unsupported-sdk-version', error instanceof SessionError && error.code === 'unsupported-sdk-version', error && error.code);
  error = null;
  try { assertSupportedSdkVersion('0.3.334'); } catch (caught) { error = caught; }
  ok('the minimum version is accepted', error === null, error && error.message);

  const clock = manualClock();
  const factory = fakeFactory({ sdkVersion: '0.3.300' });
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false });
  error = null;
  try { await manager.acquire('old'); } catch (caught) { error = caught; }
  ok('acquiring a session on an old SDK fails with the closed code', error instanceof SessionError && error.code === 'unsupported-sdk-version', error && error.code);
  ok('no runtime was started for the old SDK', factory.starts.length === 0, JSON.stringify(factory.starts));
  ok('the failed session occupies no slot', manager.activeCount() === 0, String(manager.activeCount()));
}

console.log('\nA failed start frees the slot instead of leaking it');
{
  const clock = manualClock();
  const factory = fakeFactory({ failStart: (sessionId) => (sessionId === 'broken' ? new Error('boom') : null) });
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false, capacity: 1 });
  let error = null;
  try { await manager.acquire('broken'); } catch (caught) { error = caught; }
  ok('the start failure surfaces', error instanceof Error && error.message === 'boom', String(error));
  ok('the failed runtime is not live', manager.stateOf('broken') === 'released' && manager.activeCount() === 0, JSON.stringify({ state: manager.stateOf('broken'), active: manager.activeCount() }));
  const next = await manager.acquire('next');
  ok('the slot is reusable after a failure', manager.stateOf('next') === 'live' && factory.starts.length === 1, JSON.stringify({ state: manager.stateOf('next'), starts: factory.starts.length }));
  ok('the next runtime exists', Boolean(next));
}

console.log('\nSending: one turn per session, idempotent, interrupt on cancel');
{
  const clock = manualClock();
  const factory = fakeFactory();
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false });
  const driver = createTurnDriver({ runtimes: manager, provider: 'claude' });
  const runtime = await manager.acquire('s');
  await manager.release('s', 'test');
  const sent = await driver.send('s', { question: 'first', idempotencyKey: 'pending-1' });
  ok('send returns the host turn id', sent.turnId === 'turn-1', JSON.stringify(sent));
  ok('send started the runtime lazily', factory.starts.length === 2 && factory.starts[1]?.resume === true, JSON.stringify(factory.starts));
  ok('send prompts once', factory.runtimes[1].prompts.length === 1, JSON.stringify(factory.runtimes[1].prompts));
  const frame = manager.stateOf('s');
  ok('the runtime is live while the turn runs', frame === 'live', frame);

  let error = null;
  try { await driver.send('s', { question: 'second' }); } catch (caught) { error = caught; }
  ok('a second in-flight send is turn-in-progress', error instanceof SessionError && error.code === 'turn-in-progress', error && error.code);

  const duplicate = await driver.send('s', { question: 'first', idempotencyKey: 'pending-1' });
  ok('the same pending id is idempotent', duplicate.turnId === 'turn-1', JSON.stringify(duplicate));
  ok('the duplicate did not prompt again', factory.runtimes[1].prompts.length === 1, String(factory.runtimes[1].prompts.length));

  await driver.cancelTurn('s', 'turn-1');
  ok('cancel interrupts the runtime', factory.runtimes[1].interrupts === 1, String(factory.runtimes[1].interrupts));
  ok('cancel does not abort the runtime', factory.runtimes[1].aborts === 0, String(factory.runtimes[1].aborts));
  ok('cancel keeps the runtime live', manager.stateOf('s') === 'live', manager.stateOf('s'));

  await driver.releaseRuntime('s');
  ok('releaseRuntime aborts the runtime', factory.runtimes[1].aborts === 1, String(factory.runtimes[1].aborts));
  ok('releaseRuntime frees the slot', manager.stateOf('s') === 'released', manager.stateOf('s'));
}

console.log('\nTurn end settles the in-flight slot');
{
  const clock = manualClock();
  const factory = fakeFactory();
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false });
  const driver = createTurnDriver({ runtimes: manager, provider: 'claude' });
  const first = await driver.send('s', { question: 'one' });
  const runtime = factory.runtimes[0];
  runtime.endTurn(1, 'completed');
  const second = await driver.send('s', { question: 'two' });
  ok('a finished turn allows the next send', first.turnId === 'turn-1' && second.turnId === 'turn-2', JSON.stringify([first, second]));
  ok('the next send prompts the same runtime', runtime.prompts.length === 2, String(runtime.prompts.length));

  runtime.endTurn(2, 'completed');
  clock.advance(10 * 60 * 1000 + 1);
  manager.sweep();
  ok('an idle runtime is released after the turn', manager.stateOf('s') === 'released', manager.stateOf('s'));
}

console.log('\nCancel settles a turn promise that never resolves');
{
  const clock = manualClock();
  const calls = { interrupts: 0, aborts: 0 };
  const factory = {
    sdkVersion: () => '0.3.335',
    async start() {
      return {
        nextTurnIndex: async () => 1,
        // The harness may leave the prompt promise pending after an interrupt.
        prompt: () => new Promise(() => {}),
        interrupt() { calls.interrupts++ },
        abort() { calls.aborts++ },
        onTurnEnd() { return () => {} },
      };
    },
  };
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false });
  const driver = createTurnDriver({ runtimes: manager, provider: 'claude' });
  const sending = driver.send('hang', { question: 'never answers' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await driver.cancelTurn('hang', 'turn-1');
  const outcome = await Promise.race([
    sending,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 50)),
  ]);
  ok('cancel settles the pending send instead of leaving it pending forever',
    outcome !== 'timeout' && outcome.turnId === 'turn-1', JSON.stringify(outcome));
  ok('cancel interrupted the runtime', calls.interrupts === 1, String(calls.interrupts));
  ok('cancel did not abort the runtime', calls.aborts === 0, String(calls.aborts));
}

console.log('\nA provider that declares queueTurns queues a second send');
{
  const clock = manualClock();
  const factory = fakeFactory();
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false });
  const driver = createTurnDriver({
    runtimes: manager,
    provider: 'claude',
    capabilities: () => ({ queueTurns: true }),
  });
  const runtime = await manager.acquire('q');
  const first = await driver.send('q', { question: 'one' });
  const secondSend = driver.send('q', { question: 'two' });
  await Promise.resolve();
  ok('the queued send waits for the running turn', runtime.prompts.length === 1, String(runtime.prompts.length));
  runtime.endTurn(1, 'completed');
  const second = await secondSend;
  ok('the queued send runs after the first ends', first.turnId === 'turn-1' && second.turnId === 'turn-2' && runtime.prompts.length === 2, JSON.stringify({ first, second, prompts: runtime.prompts.length }));
}

console.log('\nThe DSH factory resolves lazily, prompts with the request id and claims the turn');
{
  const { createDshRuntimeFactory } = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'dsh-turn-host.js')).href);
  const hub = eventHub();
  const calls = { prompt: [], resolve: [], cancel: [] };
  const session = { id: 'dsh-s' };
  const agent = {
    session,
    cancel: (request) => calls.cancel.push(request),
    model: { current: () => ({ provider: 'claude', model: 'opus' }) },
  };
  let live = false;
  let boundary = 2;
  const ctx = {
    on: hub.on,
    agents: {
      get: () => (live ? agent : undefined),
      turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: boundary }),
    },
    sessionController: {
      resolveAgent: async (sessionId) => { calls.resolve.push(sessionId); live = true; return { agent } },
      prompt: async (request, signal) => { calls.prompt.push({ request, signal: signal instanceof AbortSignal }); },
    },
    llm: {
      listModels: async (provider) => {
        calls.models = [...(calls.models ?? []), provider];
        return [{ id: 'live-opus', name: 'Live Opus' }];
      },
    },
  };
  const factory = createDshRuntimeFactory({ ctx, sdkVersion: () => '0.3.335' });
  ok('the factory reports the harness SDK version', factory.sdkVersion() === '0.3.335', factory.sdkVersion());

  const runtime = await factory.start('dsh-s', { resume: false, enableFileCheckpointing: true });
  ok('the cold session was resolved through the controller', calls.resolve.length === 1 && runtime.sessionId === 'dsh-s', JSON.stringify(calls.resolve));
  ok('the runtime carries the resume and checkpoint facts', runtime.resumed === false && runtime.checkpointing === true, JSON.stringify({ resumed: runtime.resumed, checkpointing: runtime.checkpointing }));
  ok('the next turn comes from the harness boundary', await runtime.nextTurnIndex() === 3, String(await runtime.nextTurnIndex()));
  const supported = await runtime.supportedModels();
  ok('the live runtime reports its route\'s models for the catalog refresh',
    supported.map((model) => model.id).join() === 'live-opus' && calls.models.join() === 'claude',
    JSON.stringify({ supported, calls: calls.models }));

  const ends = [];
  const offEnd = runtime.onTurnEnd(3, (outcome) => ends.push(outcome), 'req-1');
  const prompting = runtime.prompt({ requestId: 'req-1', text: 'hello' });
  ok('the prompt carries the request id and queues', calls.prompt[0]?.request?.requestId === 'req-1' && calls.prompt[0]?.request?.mode === 'queue', JSON.stringify(calls.prompt[0]?.request));
  ok('the prompt carries the question as content', same(calls.prompt[0]?.request?.content, [{ type: 'text', text: 'hello' }]), JSON.stringify(calls.prompt[0]?.request?.content));
  ok('the prompt carries a timeout signal', calls.prompt[0]?.signal === true, String(calls.prompt[0]?.signal));
  hub.emit('session/event', { id: 'dsh-s' }, { type: 'turn/start', data: { turn: 4 } });
  hub.emit('session/event', { id: 'dsh-s' }, { type: 'user/message', data: { turn: 4, source: { kind: 'user', rpcId: 'req-1' } } });
  const claimed = await prompting;
  ok('the claimed user message corrects the planned turn', claimed?.turnIndex === 4, JSON.stringify(claimed));
  hub.emit('session/event', { id: 'dsh-s' }, { type: 'turn/end', data: { turn: 4, reason: 'cancelled' } });
  ok('the turn end reaches the subscriber with its outcome', same(ends, ['cancelled']), JSON.stringify(ends));
  offEnd();

  runtime.interrupt();
  ok('interrupt is the harness user cancel', calls.cancel[0]?.kind === 'user' && calls.cancel.length === 1, JSON.stringify(calls.cancel));
  const afterAbort = [];
  runtime.onTurnEnd(4, (outcome) => afterAbort.push(outcome), 'req-2');
  runtime.abort();
  hub.emit('session/event', { id: 'dsh-s' }, { type: 'turn/end', data: { turn: 4, reason: 'completed' } });
  ok('abort unsubscribes the runtime', afterAbort.length === 0, JSON.stringify(afterAbort));
  ok('abort cancels the harness turn', calls.cancel.length === 2, JSON.stringify(calls.cancel));

  const missing = createDshRuntimeFactory({
    ctx: {
      on: hub.on,
      agents: { get: () => undefined, turnBoundaryOf: () => ({ lastTurn: 0 }) },
      sessionController: { resolveAgent: async () => ({ error: { code: 'session/unknown' } }), prompt: noop },
    },
  });
  let error = null;
  try { await missing.start('gone'); } catch (caught) { error = caught; }
  ok('an unresolvable session is not-found', error instanceof SessionError && error.code === 'not-found', error && error.code);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
