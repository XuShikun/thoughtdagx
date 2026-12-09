#!/usr/bin/env node
// Seam S2 (#46): the approval lifecycle and the read-only reminder path.
//
// The canvas never answers an approval. The host observes the harness's
// request, publishes it read-only, and holds the runtime so the ten-minute
// idle sweep cannot release a session that is waiting on a person. The
// person's answer comes back from the DSH session composer; the host only
// observes the outcome and publishes the resolution.
//
// These tests prove:
//   - a pending approval holds the runtime past ten idle minutes;
//   - the hub delegates to the native handler (`next`) and never answers;
//   - the request and its resolution are published as read-only records;
//   - a non-unified session passes straight through;
//   - the projection driver merges pending approvals into the snapshot and
//     emits a payload-free approval refresh on the live stream;
//   - the bridge exposes no approval answer route and exposes forget.
//
// Run: node scripts/test-canvas-approval.mjs
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};

const load = (path) => import(pathToFileURL(join(ROOT, path)).href);
const { createRuntimeManager } = await load('dsh/lib/unified/runtime-manager.js');
const { createApprovalHub } = await load('dsh/lib/unified/approval-hub.js');
const { createProjectionDriver } = await load('dsh/lib/unified/projection-driver.js');
const { createCanvasBridge } = await load('dsh/lib/unified/bridge.js');
const { SessionError, BRIDGE_ACTIONS } = await load('dsh/lib/unified/contract.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function manualClock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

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
      return Promise.all((listeners.get(event) ?? []).map((callback) => callback(...args)));
    },
  };
}

function fakeFactory() {
  const runtimes = [];
  return {
    runtimes,
    sdkVersion: () => '0.3.335',
    async start(sessionId) {
      const runtime = {
        sessionId,
        aborts: 0,
        async nextTurnIndex() { return 1; },
        async prompt() {},
        interrupt() {},
        abort() { this.aborts++; },
        onTurnEnd() { return () => {}; },
      };
      runtimes.push(runtime);
      return runtime;
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

console.log('A pending approval holds the runtime past the idle sweep');
{
  const clock = manualClock();
  const factory = fakeFactory();
  const manager = createRuntimeManager({ factory, clock: clock.now, autoSweep: false });
  const runtime = await manager.acquire('s1');
  const published = [];
  const hub = createApprovalHub({
    runtimes: manager,
    isUnified: (sessionId) => sessionId === 's1',
    turnOf: () => 'turn-1',
    publish: (_sessionId, event) => published.push(event),
  });
  const ctx = eventHub();
  hub.install(ctx);

  const decision = deferred();
  const next = () => decision.promise;
  const handling = ctx.emit('approval/request', {
    agent: { id: 's1' },
    toolName: 'Bash',
    callId: 'call-1',
    input: { command: 'rm -rf build' },
    reason: 'clean the build directory',
  }, next);
  await tick();

  ok('the pending request is published read-only',
    published[0]?.type === 'approval'
    && published[0].request.id.startsWith('approval-')
    && published[0].request.tool === 'Bash'
    && published[0].request.command === 'rm -rf build'
    && published[0].request.turnId === 'turn-1',
    JSON.stringify(published));
  ok('the pending record carries no decision yet', published[0]?.request.decision === undefined, JSON.stringify(published[0]));
  ok('the sidebar summary counts the pending session without payloads',
    JSON.stringify(hub.pendingSummary()) === JSON.stringify([{ sessionId: 's1', count: 1 }]),
    JSON.stringify(hub.pendingSummary()));

  clock.advance(11 * 60 * 1000);
  manager.sweep();
  ok('a pending approval keeps the runtime live', manager.stateOf('s1') === 'live' && runtime.aborts === 0,
    JSON.stringify({ state: manager.stateOf('s1'), aborts: runtime.aborts }));

  decision.resolve('allowed-once');
  await handling;
  ok('the hub delegated to the native handler instead of answering',
    published.length === 2 && published[1].type === 'approval-resolved' && published[1].decision === 'allowed-once',
    JSON.stringify(published));
  ok('the resolved record keeps its decision for the audit',
    hub.allOf('s1').length === 1 && hub.allOf('s1')[0].decision === 'allowed-once',
    JSON.stringify(hub.allOf('s1')));
  ok('the resolved record leaves the pending list', hub.pendingOf('s1').length === 0, JSON.stringify(hub.pendingOf('s1')));
  ok('the pending summary is count-only for the sidebar', hub.pendingSummary().length === 0, JSON.stringify(hub.pendingSummary()));

  clock.advance(10 * 60 * 1000 + 1);
  manager.sweep();
  ok('the hold released with the resolution', manager.stateOf('s1') === 'released', manager.stateOf('s1'));
  ok('the hub has no canvas answer entry', typeof hub.answer !== 'function', typeof hub.answer);
}

console.log('\nThe hub only observes unified sessions');
{
  const clock = manualClock();
  const manager = createRuntimeManager({ factory: fakeFactory(), clock: clock.now, autoSweep: false });
  await manager.acquire('native');
  const published = [];
  const hub = createApprovalHub({
    runtimes: manager,
    isUnified: () => false,
    publish: (_sessionId, event) => published.push(event),
  });
  const ctx = eventHub();
  hub.install(ctx);
  const outcome = await ctx.emit('approval/request', { agent: { id: 'native' }, toolName: 'Bash' }, async () => 'allowed-once');
  ok('a non-unified session passes straight to the native handler', outcome[0] === 'allowed-once', JSON.stringify(outcome));
  ok('the hub published nothing for it', published.length === 0, JSON.stringify(published));
  clock.advance(11 * 60 * 1000);
  manager.sweep();
  ok('the hub did not hold a non-unified runtime', manager.stateOf('native') === 'released', manager.stateOf('native'));
}

console.log('\nAgent questions are held and resolved in the session too');
{
  const clock = manualClock();
  const manager = createRuntimeManager({ factory: fakeFactory(), clock: clock.now, autoSweep: false });
  await manager.acquire('q');
  const published = [];
  const hub = createApprovalHub({
    runtimes: manager,
    isUnified: () => true,
    turnOf: () => 'turn-2',
    publish: (_sessionId, event) => published.push(event),
  });
  const ctx = eventHub();
  hub.install(ctx);
  const answer = deferred();
  const handling = ctx.emit('user-questions/request', {
    agent: { id: 'q' },
    questions: [{ id: 'q1', question: 'which branch?', options: [{ label: 'main' }] }],
  }, () => answer.promise);
  await tick();
  ok('the question is published as a read-only record',
    published[0]?.type === 'approval' && published[0].request.tool === 'ask_user_question',
    JSON.stringify(published));
  clock.advance(11 * 60 * 1000);
  manager.sweep();
  ok('a pending question keeps the runtime live', manager.stateOf('q') === 'live', manager.stateOf('q'));
  answer.resolve({ answers: [{ id: 'q1', selected: ['main'] }] });
  await handling;
  ok('the answered outcome is recorded', published[1]?.type === 'approval-resolved' && published[1].decision === 'answered', JSON.stringify(published));
  clock.advance(10 * 60 * 1000 + 1);
  manager.sweep();
  ok('the question hold releases when answered', manager.stateOf('q') === 'released', manager.stateOf('q'));
}

console.log('\nA canvas-launched turn delegates its approvals to the session composer');
{
  const { installCanvasApprovalObserver, decisionOf } = await load('dsh/lib/unified/canvas-approval.js');
  const emitted = [];
  const entry = {
    emit: (frame) => emitted.push(frame),
    calls: new Map([['call-1', { name: 'Bash', arguments: { command: 'rm -rf build' } }]]),
  };
  let sequence = 0;
  const ctx = eventHub();
  installCanvasApprovalObserver({
    ctx,
    turnOf: (agent) => (agent?.id === 'legacy' ? entry : null),
    queryOf: (_name, args) => args?.command ?? '',
    idOf: () => `td-${++sequence}`,
  });

  const approval = await ctx.emit('approval/request', {
    agent: { id: 'legacy' }, toolName: 'Bash', callId: 'call-1', reason: 'clean the build directory',
  }, async () => 'allowed-once');
  ok('the request is delegated to the harness panel', approval[0] === 'allowed-once', JSON.stringify(approval));
  ok('the canvas gets a read-only reminder with the tool and its query',
    emitted[0]?.approval?.id === 'td-1'
    && emitted[0].approval.query === 'rm -rf build'
    && emitted[0].approval.rule === undefined,
    JSON.stringify(emitted));
  ok('the node records the composer’s outcome',
    emitted[1]?.approvalDecided?.id === 'td-1' && emitted[1].approvalDecided.outcome === 'allowed-once',
    JSON.stringify(emitted));

  const question = await ctx.emit('user-questions/request', {
    agent: { id: 'legacy' },
    questions: [{ id: 'q1', header: 'branch', question: 'which branch?', options: [{ label: 'main' }] }],
  }, async () => ({ answers: [{ id: 'q1', selected: ['main'] }] }));
  ok('a question is delegated and its answer recorded',
    question[0]?.answers?.[0]?.selected?.[0] === 'main'
    && emitted[2]?.approval?.kind === 'form'
    && emitted[3]?.approvalDecided?.outcome === 'answered'
    && emitted[3].approvalDecided.value === 'branch → main',
    JSON.stringify(emitted));

  let failure = null;
  try {
    await ctx.emit('approval/request', { agent: { id: 'legacy' }, toolName: 'Bash' }, async () => { throw new Error('withdrawn'); });
  } catch (error) { failure = error; }
  ok('a withdrawn request is recorded as cancelled and the error propagates',
    failure?.message === 'withdrawn' && emitted.at(-1)?.approvalDecided?.outcome === 'cancelled',
    JSON.stringify(emitted.at(-1)));

  const untouched = await ctx.emit('approval/request', { agent: { id: 'someone-else' }, toolName: 'Bash' }, async () => 'rejected');
  ok('a turn the canvas did not launch passes straight through',
    untouched[0] === 'rejected' && emitted.at(-1)?.approvalDecided?.id === 'td-3',
    JSON.stringify({ untouched, last: emitted.at(-1) }));

  ok('native decisions normalize to the canvas vocabulary',
    decisionOf('allowed-session') === 'allowed-session'
    && decisionOf(false) === 'rejected'
    && decisionOf(undefined) === 'cancelled'
    && decisionOf('something-else') === 'allowed-once');
}

console.log('\nThe projection driver merges approvals and signals a refresh');
{
  let listener = null;
  const driver = createProjectionDriver({
    host: {
      async sessionFacts() { return { sessionId: 's1', provider: 'claude' }; },
      async events() {
        return [
          { seq: 1, type: 'turn/start', data: { turn: 1 } },
          { seq: 2, type: 'user/message', data: { turn: 1, content: 'hello', source: { kind: 'user' } } },
          { seq: 3, type: 'turn/end', data: { turn: 1, reason: 'completed' } },
        ];
      },
    },
    approvalsOf: (sessionId) => (sessionId === 's1'
      ? [{ id: 'approval-1', turnId: 'turn-1', tool: 'Bash' }]
      : []),
    subscribeApproval: (_sessionId, callback) => { listener = callback; return () => { listener = null; }; },
  });
  const snapshot = await driver.read('s1');
  ok('a pending approval becomes the approval status', snapshot.status === 'approval', snapshot.status);
  ok('the approval rides the turn it belongs to',
    snapshot.turns[0]?.approval?.id === 'approval-1',
    JSON.stringify(snapshot.turns));
  ok('the snapshot also lists the approval for the frame reminder',
    snapshot.approvals?.[0]?.id === 'approval-1', JSON.stringify(snapshot.approvals));

  const stream = driver.events('s1', 0);
  // Drain the replayed durable rows before the live signal. The user/message
  // row is a duplicate of the turn start's user content and normalizes away,
  // so stop on the first stream end rather than a fixed row count.
  for (let step = await stream.next(); step.done !== true && step.value?.type !== 'end'; step = await stream.next());
  listener();
  const refresh = await stream.next();
  ok('an approval change is a payload-free refresh signal',
    refresh.value?.type === 'refresh' && refresh.value.reason === 'approval',
    JSON.stringify(refresh.value));
  await stream.return();
}

console.log('\nThe bridge keeps approvals read-only and exposes forget');
{
  const records = new Map([['s1', {
    sessionId: 's1', provider: 'claude', providerSessionId: 'p-1', generation: 2,
    homeCanvasId: 'canvas-a', lease: 'owned', status: 'owned',
  }]]);
  let state = 'owned';
  const registry = {
    status: 'ready',
    get: (id) => records.get(id) ?? null,
    stateOf: (id) => (records.has(id) ? state : null),
    forget: (id) => records.delete(id),
  };
  const bridge = createCanvasBridge({
    drivers: {},
    registry,
    pendingApprovals: () => [{ sessionId: 's1', count: 1 }],
  });

  ok('the unified surface has no answer action', !BRIDGE_ACTIONS.includes('answerApproval'), JSON.stringify(BRIDGE_ACTIONS));
  let error = null;
  try { await bridge.invoke('answerApproval', { decision: 'allowed-once' }); } catch (caught) { error = caught; }
  ok('an action outside the surface is unsupported',
    error instanceof SessionError && error.code === 'unsupported', error && `${error.code}: ${error.message}`);

  const opened = await bridge.invoke('openSession', { sessionId: 's1' });
  ok('openSession names the re-import source for an orphaned frame',
    opened.providerSessionId === 'p-1' && opened.generation === 2 && opened.state === 'owned',
    JSON.stringify(opened));

  const summary = await bridge.invoke('approvals', {});
  ok('the sidebar read is a count-only pending summary',
    JSON.stringify(summary) === JSON.stringify({ sessions: [{ sessionId: 's1', count: 1 }] }),
    JSON.stringify(summary));

  let refused = null;
  try { await bridge.invoke('forgetSession', { sessionId: 's1' }); } catch (caught) { refused = caught; }
  ok('forget is refused while the session still exists',
    refused instanceof SessionError && refused.code === 'invalid-state' && refused.detail?.reason === 'not-orphaned',
    refused && `${refused.code}: ${refused.message}`);

  state = 'orphaned';
  const forgot = await bridge.invoke('forgetSession', { sessionId: 's1' });
  ok('forgetSession is the explicit metadata deletion of an orphaned record',
    forgot === true && registry.get('s1') === null, JSON.stringify(forgot));
}

console.log('\nThe sidebar badge reads a count-only summary');
{
  let captured = null;
  const previousWindow = globalThis.window;
  globalThis.window = { __ModuleLoader__: { load(spec) { captured = spec; } } };
  try {
    await import(`${pathToFileURL(join(ROOT, 'dsh', 'lib', 'client.js')).href}?test=${Date.now()}`);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
  const mod = captured.factory(() => ({}));
  const { approvalCountsFrom, approvalCountsChanged } = mod.__internals;
  const counts = approvalCountsFrom([
    { sessionId: 's1', count: 2 },
    { sessionId: 's2', count: 0 },
    { count: 4 },
  ]);
  ok('the badge keeps only sessions with a positive count',
    counts.size === 1 && counts.get('s1') === 2, JSON.stringify([...counts]));
  ok('an unchanged poll does not notify the sidebar', approvalCountsChanged(counts, new Map(counts)) === false);
  ok('a changed count notifies the sidebar',
    approvalCountsChanged(counts, new Map([['s1', 3]])) === true, JSON.stringify([...counts]));
  ok('a cleared summary notifies the sidebar once', approvalCountsChanged(counts, new Map()) === true);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
