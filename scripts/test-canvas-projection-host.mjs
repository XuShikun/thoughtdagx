#!/usr/bin/env node
// Seam S2 (#29): the host's session projection over real DSH row shapes.
//
// These tests use the same append-only event vocabulary as the DSH fixtures
// (turn/start, user/message with source.kind, tool/call, tool/result,
// nested dispatches, assistant/message, turn/end) and a fake host. They prove
// the driver's read/events half: plugin-injected user messages never become a
// question, reasoning never becomes an answer, tools pair by call id, a
// half-written turn stays running, and duplicate/old events stay out.
//
// Run: node scripts/test-canvas-projection-host.mjs
import {
  projectDshEvents, DshEventNormalizer, turnIdOf, partsText,
} from '../dsh/lib/unified/session-projection.js';
import { createProjectionDriver } from '../dsh/lib/unified/projection-driver.js';
import { createCanvasBridge } from '../dsh/lib/unified/bridge.js';

let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clock = () => new Promise((resolve) => setTimeout(resolve, 0));

const events = [
  { type: 'session', seq: 0, id: 's1', cwd: '/work' },
  { type: 'session/title', seq: 1, data: { title: 'Why?' } },
  { type: 'turn/start', seq: 2, data: { turn: 1 } },
  // injected template, never a question
  { type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: 'runtime context' }], source: { kind: 'plugin' } } },
  { type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: 'Why?' }], source: { kind: 'user' } } },
  { type: 'tool/call', seq: 5, data: { turn: 1, callId: 'c1', name: 'read', arguments: '{"file_path":"a.ts"}' } },
  { type: 'tool/code-dispatch', seq: 6, data: { subCallId: 'c1:code:1', name: 'edit', arguments: { file_path: 'b.ts' }, isError: false, content: [{ type: 'text', text: 'edited' }] } },
  { type: 'tool/result', seq: 7, data: { turn: 1, message: { source: { callId: 'c1' }, content: [{ type: 'text', text: 'contents' }] } } },
  { type: 'assistant/message', seq: 8, data: { turn: 1, message: { content: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'Because.' }] }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } },
  { type: 'turn/end', seq: 9, data: { turn: 1, reason: 'completed' } },
  // a second turn cut off mid-flight (host crash): running, not completed
  { type: 'turn/start', seq: 10, data: { turn: 2 } },
  { type: 'user/message', seq: 11, data: { content: [{ type: 'text', text: 'And?' }], source: { kind: 'user' } } },
  { type: 'assistant/message', seq: 12, data: { turn: 2, message: { content: [{ type: 'text', text: 'Half' }] } } },
  // DSH's compaction lifecycle: start, the summary inputs, then end.
  { type: 'compaction/start', seq: 13, data: { compactionId: 'cmp-1', turn: 2 } },
  {
    type: 'compaction/summary',
    seq: 14,
    data: {
      compactionId: 'cmp-1',
      summary: [{ type: 'text', text: 'Earlier conversation' }],
      shadowedRange: { start: 5, end: 8 },
      shadowedSeqs: [5, 8],
      shadowedTokenCount: 777,
      provider: 'deepseek',
      model: 'chat',
    },
  },
  { type: 'compaction/end', seq: 15, data: { compactionId: 'cmp-1', turn: 2 } },
];

console.log('A durable DSH log projects ordered turn snapshots');
{
  const { snapshot, cursor } = projectDshEvents(events, { sessionId: 's1' });
  ok('one log becomes one session snapshot', snapshot.sessionId === 's1' && snapshot.provider === 'claude', JSON.stringify(snapshot));
  ok('the header carries the cwd and the session title', snapshot.cwd === '/work' && snapshot.title === 'Why?', JSON.stringify([snapshot.cwd, snapshot.title]));
  const switchable = projectDshEvents(events, {
    sessionId: 's1',
    model: 'claude/opus',
    permissionMode: 'allow',
  }).snapshot;
  ok(
    'the snapshot carries the current model and permission mode',
    switchable.model === 'claude/opus' && switchable.permissionMode === 'allow',
    JSON.stringify({ model: switchable.model, permissionMode: switchable.permissionMode }),
  );
  const unset = projectDshEvents(events, { sessionId: 's1' }).snapshot;
  ok(
    'an unreported model or permission stays absent, not invented',
    unset.model === undefined && unset.permissionMode === undefined,
    JSON.stringify({ model: unset.model, permissionMode: unset.permissionMode }),
  );
  ok('turns are ordered by DSH turn number', same(snapshot.turns.map((t) => t.turnId), ['turn-1', 'turn-2']), JSON.stringify(snapshot.turns.map((t) => t.turnId)));
  const first = snapshot.turns[0];
  ok('the injected user message is not the question', first.question === 'Why?', JSON.stringify(first.question));
  ok('reasoning is not the answer', first.answer === 'Because.', JSON.stringify(first.answer));
  ok('a tool call pairs with its result by call id', first.tools[0].id === 'c1' && first.tools[0].status === 'completed' && first.tools[0].result === 'contents', JSON.stringify(first.tools));
  ok('a nested run_code dispatch is tool activity too', first.tools.some((t) => t.id === 'c1:code:1' && t.name === 'edit' && t.status === 'completed'), JSON.stringify(first.tools));
  ok('usage is mapped without becoming a card', first.usage.uncachedInputTokens === 10 && first.usage.outputTokens === 5 && first.usage.totalTokens === 15, JSON.stringify(first.usage));
  ok('a turn with a durable end is completed', first.status === 'completed', first.status);
  const second = snapshot.turns[1];
  ok('a log cut mid-turn stays running, not completed', second.status === 'running', second.status);
  const compaction = second.compaction;
  ok('the completed lifecycle attaches a compaction to its turn', compaction?.compactionId === 'cmp-1' && compaction.turnId === 'turn-2', JSON.stringify(compaction));
  ok('the trigger is inferred: no command means automatic', compaction.trigger === 'auto', compaction.trigger);
  ok('compaction has no fabricated before/after/dropped counts', compaction.beforeTokens === undefined && compaction.afterTokens === undefined && compaction.droppedTokens === undefined, JSON.stringify(compaction));
  ok('shadowedTokenCount never becomes droppedTokens', compaction.droppedTokens === undefined && !('shadowedTokenCount' in compaction), JSON.stringify(compaction));
  ok('the frame carries the compaction list too', snapshot.compactions.length === 1 && snapshot.compactions[0].compactionId === 'cmp-1', JSON.stringify(snapshot.compactions));
  ok('the frame status reflects the open turn', snapshot.status === 'running', snapshot.status);
  ok('the cursor is the largest durable seq', cursor === 15, String(cursor));
}

console.log('\nUsage keeps only what the provider reported');
{
  const projected = projectDshEvents([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      data: {
        turn: 1,
        message: { content: [{ type: 'text', text: 'a' }], source: { kind: 'model', provider: 'deepseek', model: 'chat' } },
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, totalTokens: 18 },
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      data: {
        turn: 1,
        message: { content: [{ type: 'text', text: 'b' }], source: { kind: 'model', provider: 'deepseek', model: 'chat' } },
        usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 4, totalTokens: 3 },
      },
    },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: 'completed' } },
  ], { sessionId: 'usage' });
  const usage = projected.snapshot.turns[0].usage;
  ok('attempts in one turn aggregate exactly', usage.uncachedInputTokens === 12 && usage.cacheReadTokens === 7 && usage.outputTokens === 6 && usage.totalTokens === 21, JSON.stringify(usage));
  ok('routes are kept when every attempt named provider and model', same(usage.routes, [{ provider: 'deepseek', model: 'chat' }]), JSON.stringify(usage.routes));
  ok('the raw provider reports are retained for the detail panel', Array.isArray(usage.raw) && usage.raw[0].inputTokens === 10 && usage.raw[1].inputTokens === 2, JSON.stringify(usage.raw));

  const missingTotal = projectDshEvents([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      data: {
        turn: 1,
        message: { content: [{ type: 'text', text: 'a' }], source: { kind: 'model', provider: 'deepseek' } },
        usage: { inputTokens: 2, outputTokens: 1 },
      },
    },
  ], { sessionId: 'usage-missing' }).snapshot.turns[0].usage;
  ok('a missing total is not summed into existence', missingTotal.totalTokens === undefined && missingTotal.uncachedInputTokens === 2 && missingTotal.outputTokens === 1, JSON.stringify(missingTotal));
  ok('a partial route is not guessed', missingTotal.routes === undefined, JSON.stringify(missingTotal.routes));

  // One attempt reported a cache bucket, the other did not: the turn cannot
  // claim an exact cache total, so the bucket is unreported rather than the
  // reported attempt's number with an implicit zero beside it.
  const partialBucket = projectDshEvents([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      data: {
        turn: 1,
        message: { content: [{ type: 'text', text: 'a' }] },
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, totalTokens: 18 },
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      data: {
        turn: 1,
        message: { content: [{ type: 'text', text: 'b' }] },
        usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      },
    },
  ], { sessionId: 'usage-partial-bucket' }).snapshot.turns[0].usage;
  ok('a bucket only one attempt reported is unreported, not partly summed',
    partialBucket.cacheReadTokens === undefined
    && partialBucket.uncachedInputTokens === 12
    && partialBucket.totalTokens === 21,
    JSON.stringify(partialBucket));

  // An attempt with no usage at all leaves the turn total unprovable.
  const missingAttempt = projectDshEvents([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      data: { turn: 1, message: { content: [{ type: 'text', text: 'a' }] }, usage: { inputTokens: 10, outputTokens: 5 } },
    },
    { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: 'b' }] } } },
  ], { sessionId: 'usage-missing-attempt' }).snapshot;
  ok('a turn with one unreported attempt has no usage, not a partial sum',
    missingAttempt.turns[0].usage === undefined && missingAttempt.turns[0].answer === 'a\n\nb',
    JSON.stringify(missingAttempt.turns[0]));
}

console.log('\nCompaction is a lifecycle, and between-turn records wait for the next turn');
{
  const projected = projectDshEvents([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'Q' }], source: { kind: 'user' } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: 'completed' } },
    { type: 'compaction/start', seq: 4, data: { compactionId: 'cmp-between', sourceCommandId: 'cmd-1', turn: null } },
    {
      type: 'compaction/summary',
      seq: 5,
      data: {
        compactionId: 'cmp-between',
        summary: [{ type: 'text', text: 'summary' }],
        shadowedRange: { start: 1, end: 2 },
        shadowedSeqs: [1, 2],
        shadowedTokenCount: 500,
        provider: 'deepseek',
        model: 'chat',
      },
    },
    { type: 'compaction/end', seq: 6, data: { compactionId: 'cmp-between', sourceCommandId: 'cmd-1', turn: null } },
    { type: 'turn/start', seq: 7, data: { turn: 2 } },
    { type: 'compaction/start', seq: 8, data: { compactionId: 'cmp-failed', turn: 2 } },
    { type: 'compaction/end', seq: 9, data: { compactionId: 'cmp-failed', turn: 2, error: 'summary call failed' } },
  ], { sessionId: 'compaction' });
  const [between, failed] = projected.snapshot.compactions;
  ok('a between-turn compaction keeps turnId null', between.compactionId === 'cmp-between' && between.turnId === null, JSON.stringify(between));
  ok('it is anchored to the next turn for display', between.nextTurnId === 'turn-2', JSON.stringify(between));
  ok('a command makes the trigger manual', between.trigger === 'manual', between.trigger);
  ok('the durable end seq orders the record', between.seq === 6, String(between.seq));
  ok('a between-turn compaction is never mirrored onto a turn', projected.snapshot.turns[0].compaction === undefined && projected.snapshot.turns[1].compaction?.compactionId === 'cmp-failed', JSON.stringify(projected.snapshot.turns.map((turn) => turn.compaction?.compactionId)));
  ok('an end error is a failed outcome with its message', failed.outcome === 'failed' && failed.error === 'summary call failed', JSON.stringify(failed));
  ok('the failed compaction still belongs to its turn', failed.turnId === 'turn-2', JSON.stringify(failed));

  const incomplete = projectDshEvents([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'compaction/start', seq: 2, data: { compactionId: 'cmp-open', turn: 1 } },
    { type: 'compaction/summary', seq: 3, data: { compactionId: 'cmp-open', summary: [], shadowedRange: { start: 1, end: 1 }, shadowedSeqs: [1], shadowedTokenCount: 1, provider: 'deepseek', model: 'chat' } },
  ], { sessionId: 'compaction-open' });
  ok('a compaction without an end is not a durable fact', (incomplete.snapshot.compactions ?? []).length === 0 && incomplete.snapshot.turns[0].compaction === undefined, JSON.stringify(incomplete.snapshot.compactions));
}

console.log('\nFacts and failure modes are not guessed');
{
  const blank = projectDshEvents([], { sessionId: 'blank-1', blank: true });
  ok('a session with no turns and no started log is blank', blank.snapshot.status === 'blank' && blank.snapshot.turns.length === 0, JSON.stringify(blank.snapshot));
  const failed = projectDshEvents([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'Q' }], source: { kind: 'user' } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: 'failed' } },
  ], { sessionId: 's-failed' });
  ok('a failed turn is failed', failed.snapshot.turns[0].status === 'failed', failed.snapshot.turns[0].status);
  ok('an unknown end reason is not silently completed', projectDshEvents([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: 'wat' } },
  ], { sessionId: 's-x' }).snapshot.turns[0].status === 'failed');
}

console.log('\nThe normalizer emits at most one client event per durable row');
{
  const normalizer = new DshEventNormalizer();
  const started = normalizer.normalize({ type: 'turn/start', seq: 2, data: { turn: 1 } });
  ok('turn/start opens a running turn with its revision', started.length === 1 && started[0].type === 'turn' && started[0].turnId === turnIdOf(1) && started[0].revision === 2, JSON.stringify(started));
  const question = normalizer.normalize({ type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: 'Q' }], source: { kind: 'user' } } });
  ok('a question is snapshot content, not a client event', question.length === 0, JSON.stringify(question));
  const call = normalizer.normalize({ type: 'tool/call', seq: 4, data: { turn: 1, callId: 'c9', name: 'read', arguments: '{"file_path":"a.ts"}' } });
  ok('a tool call is a running tool event', call.length === 1 && call[0].type === 'tool' && call[0].call.status === 'running' && call[0].revision === 4, JSON.stringify(call));
  const result = normalizer.normalize({ type: 'tool/result', seq: 5, data: { turn: 1, message: { source: { callId: 'c9' }, content: [{ type: 'text', text: 'ok' }] } } });
  ok('a tool result recovers the call name from the earlier call', result.length === 1 && result[0].call.name === 'read' && result[0].call.status === 'completed', JSON.stringify(result));
  const text = normalizer.normalize({ type: 'assistant/message', seq: 6, data: { turn: 1, message: { content: [{ type: 'text', text: 'A' }] }, usage: { outputTokens: 1 } } });
  ok('an assistant message is one text event, not text plus usage on one revision', text.length === 1 && text[0].type === 'text' && text[0].delta === 'A', JSON.stringify(text));
  const end = normalizer.normalize({ type: 'turn/end', seq: 7, data: { turn: 1, reason: 'interrupted' } });
  ok('an interrupted turn keeps that outcome', end.length === 1 && end[0].type === 'end' && end[0].outcome === 'interrupted', JSON.stringify(end));

  const compactions = new DshEventNormalizer();
  const start = compactions.normalize({ type: 'compaction/start', seq: 10, data: { compactionId: 'cmp-live', sourceCommandId: 'cmd-9', turn: 1 } });
  ok('compaction/start is not a completed fact', start.length === 0, JSON.stringify(start));
  const summary = compactions.normalize({
    type: 'compaction/summary',
    seq: 11,
    data: {
      compactionId: 'cmp-live',
      summary: [],
      shadowedRange: { start: 1, end: 2 },
      shadowedSeqs: [1, 2],
      shadowedTokenCount: 500,
      provider: 'deepseek',
      model: 'chat',
    },
  });
  ok('compaction/summary is not an event of its own', summary.length === 0, JSON.stringify(summary));
  const done = compactions.normalize({ type: 'compaction/end', seq: 12, data: { compactionId: 'cmp-live', turn: 1 } });
  ok('compaction/end is one first-class compaction event', done.length === 1 && done[0].type === 'compaction' && done[0].revision === 12, JSON.stringify(done));
  ok('the normalizer infers manual from the remembered start', done[0].compaction.trigger === 'manual' && done[0].compaction.turnId === 'turn-1', JSON.stringify(done[0].compaction));
  ok('the normalizer never maps shadowedTokenCount', !('shadowedTokenCount' in done[0].compaction) && done[0].compaction.droppedTokens === undefined, JSON.stringify(done[0].compaction));
  const failed = compactions.normalize({ type: 'compaction/end', seq: 13, data: { compactionId: 'cmp-live-2', turn: null, error: 'boom' } });
  ok('an end error is failed and between turns', failed[0].compaction.outcome === 'failed' && failed[0].compaction.turnId === null && failed[0].compaction.error === 'boom', JSON.stringify(failed));
}

console.log('\nThe driver reads snapshots, lifecycle states and event pages');
{
  const world = {
    s1: { events, facts: { sessionId: 's1', blank: false, cwd: '/work', title: 'Why?' } },
    blank: { events: [], facts: { sessionId: 'blank', blank: true, cwd: '/work', title: null } },
    gone: { events: null, facts: null },
  };
  const host = {
    async sessionFacts(id) { return world[id]?.facts ?? null; },
    async events(id) { return world[id]?.events ?? null; },
  };
  const states = { gone: 'tombstone' };
  const makeDriver = (registry = 'ok') => createProjectionDriver({
    host,
    capabilities: { blankReconfigure: true, blankDiscard: true, turnUsage: true, compaction: true },
    stateOf: (id) => states[id] ?? null,
    registryStatus: () => registry,
  });

  const driver = makeDriver();
  const snapshot = await driver.read('s1');
  ok('read projects the durable log', snapshot.turns.length === 2 && snapshot.cursor === 15, JSON.stringify(snapshot));
  ok('read keeps the declared blank capabilities', snapshot.capabilities.blankReconfigure === true, JSON.stringify(snapshot.capabilities));
  ok('read declares usage and compaction support', snapshot.capabilities.turnUsage === true && snapshot.capabilities.compaction === true, JSON.stringify(snapshot.capabilities));
  const blank = await driver.read('blank');
  ok('a blank session reads blank', blank.status === 'blank', blank.status);
  const tomb = await driver.read('gone');
  ok('a deleted session reads tombstone, not not-found', tomb.status === 'tombstone' && tomb.turns.length === 0, JSON.stringify(tomb));
  const unregistered = await makeDriver('unregistered').read('gone');
  ok('a set-aside registry reads unregistered', unregistered.status === 'unregistered', unregistered.status);

  const runtimes = { s1: 'live', blank: 'released' };
  const runtimeDriver = createProjectionDriver({
    host,
    stateOf: (id) => states[id] ?? null,
    runtimeOf: (id) => runtimes[id] ?? null,
  });
  ok('read carries a live runtime fact onto the snapshot', (await runtimeDriver.read('s1')).runtime === 'live');
  ok('a released runtime stays off the snapshot', (await runtimeDriver.read('blank')).runtime === undefined);

  // The home canvas is a registry fact beside lease/link (#39). Reading it is
  // how the canvas knows whether it may write; `null` means no home.
  const homeDriver = createProjectionDriver({
    host,
    homeCanvasOf: (id) => (id === 's1' ? 'canvas-a' : null),
  });
  ok('read carries the session home onto the snapshot', (await homeDriver.read('s1')).homeCanvasId === 'canvas-a');
  ok('a session without a home reports null, not a guess', (await homeDriver.read('blank')).homeCanvasId === null);

  // Conversion (#44) is final, outranks the lease states and clears the home;
  // the converted canvas id is what marks the frame as ordinary canvas data.
  const convertedDriver = createProjectionDriver({
    host,
    stateOf: (id) => (id === 's1' ? 'converted' : null),
    leaseOf: () => 'observed',
    homeCanvasOf: () => null,
    convertedOf: (id) => (id === 's1' ? { canvasId: 'canvas-a' } : null),
  });
  const convertedSnapshot = await convertedDriver.read('s1');
  ok('a converted source reads converted, observed and home-less',
    convertedSnapshot.status === 'converted' && convertedSnapshot.lease === 'observed'
    && convertedSnapshot.homeCanvasId === null && convertedSnapshot.convertedCanvasId === 'canvas-a',
    JSON.stringify(convertedSnapshot));
  ok('a session without the fact carries no converted canvas',
    (await convertedDriver.read('blank')).convertedCanvasId === undefined);
  let error = null;
  try { await driver.read('never-seen'); } catch (caught) { error = caught; }
  ok('an unknown session is not-found, not an empty frame', error?.code === 'not-found', String(error?.code));

  const page = [];
  for await (const event of driver.events('s1', 6)) {
    page.push(event);
    if (event.revision === 9) break;
  }
  ok('events resumes strictly above since', same(page.map((e) => e.revision), [7, 8, 9]), JSON.stringify(page.map((e) => e.revision)));
  ok('the resumed tool result still names its call', page[0].type === 'tool' && page[0].call.name === 'read', JSON.stringify(page[0]));
  ok('the resumed stream ends at the durable end', page[2].type === 'end' && page[2].outcome === 'completed', JSON.stringify(page[2]));
  const normalized = driver.normalizeEvent('s1', { type: 'turn/start', seq: 20, data: { turn: 3 } });
  ok('normalizeEvent maps one known row', normalized?.type === 'turn' && normalized.revision === 20, JSON.stringify(normalized));
}

console.log('\nLive rows reach the subscriber and stop on return');
{
  const listeners = new Set();
  const host = {
    async sessionFacts(id) { return { sessionId: id, blank: false, cwd: '/work' }; },
    async events() { return []; },
    subscribeEvents(_id, onEvent) {
      const entry = { onEvent };
      listeners.add(entry);
      return () => listeners.delete(entry);
    },
  };
  const driver = createProjectionDriver({ host });
  const iterator = driver.events('live', 0)[Symbol.asyncIterator]();
  const pending = iterator.next();
  await clock();
  ok('the driver subscribes before waiting', listeners.size === 1, String(listeners.size));
  for (const entry of [...listeners]) entry.onEvent({ type: 'turn/start', seq: 1, data: { turn: 1 } });
  const first = await pending;
  ok('a live turn/start is delivered', first.done === false && first.value.type === 'turn' && first.value.revision === 1, JSON.stringify(first));
  const second = iterator.next();
  await clock();
  for (const entry of [...listeners]) entry.onEvent({ type: 'assistant/chunk', data: { turn: 1, chunk: { type: 'text-delta', text: 'hi' } } });
  const next = await second;
  ok('a process-local text delta becomes a text event', next.value.type === 'text' && next.value.delta === 'hi', JSON.stringify(next));
  await iterator.return();
  ok('returning the iterator unsubscribes', listeners.size === 0, String(listeners.size));
}

console.log('\nA home change is broadcast as a payload-free refresh signal');
{
  let homeListener = null;
  const host = {
    async sessionFacts(id) { return { sessionId: id, blank: false, cwd: '/work' }; },
    async events() { return []; },
    subscribeEvents() { return () => {}; },
  };
  const driver = createProjectionDriver({
    host,
    subscribeHome(_sessionId, listener) {
      homeListener = listener;
      return () => { homeListener = null; };
    },
  });
  const iterator = driver.events('homed', 0)[Symbol.asyncIterator]();
  const pending = iterator.next();
  await clock();
  ok('the home subscription is registered with the stream', typeof homeListener === 'function');
  homeListener();
  const next = await pending;
  ok('a home change reaches the canvas as a home event',
    next.done === false && next.value.type === 'home', JSON.stringify(next));
  await iterator.return();
  ok('returning the stream releases the home subscription', homeListener === null);
}

console.log('\nRows emitted while the durable log is read are not lost');
{
  let listener = null;
  const durable = [{ type: 'turn/start', seq: 1, data: { turn: 1 } }];
  const host = {
    async sessionFacts(id) { return { sessionId: id, blank: false, cwd: '/work' }; },
    async events() {
      // The session emits this after the replay read begins but before it
      // returns; subscribing after the replay would lose it.
      listener?.({ type: 'assistant/chunk', data: { turn: 1, chunk: { type: 'text-delta', text: 'late' } } });
      return durable;
    },
    subscribeEvents(_id, onEvent) {
      listener = onEvent;
      return () => { listener = null; };
    },
  };
  const driver = createProjectionDriver({ host });
  const seen = [];
  for await (const event of driver.events('race', 0)) {
    seen.push(event);
    if (seen.length === 2) break;
  }
  ok('a row emitted during replay is delivered after it',
    seen.length === 2 && seen[0].type === 'turn' && seen[1].type === 'text' && seen[1].delta === 'late',
    JSON.stringify(seen));
}

console.log('\nThe workspace list is a bridge read, not a driver write');
{
  let calls = 0;
  const bridge = createCanvasBridge({
    drivers: {},
    registry: { get: () => undefined, status: 'ok' },
    listWorkspaces: () => { calls++; return [{ id: 'w1', path: '/work' }]; },
  });
  const answer = await bridge.invoke('listWorkspaces', {});
  ok('listWorkspaces answers the host workspace list', calls === 1 && same(answer.workspaces, [{ id: 'w1', path: '/work' }]), JSON.stringify(answer));
  const absent = createCanvasBridge({ drivers: {}, registry: { get: () => undefined, status: 'ok' } });
  let unsupported = null;
  try { await absent.invoke('listWorkspaces', {}); } catch (error) { unsupported = error; }
  ok('a host without a workspace registry answers unsupported', unsupported?.code === 'unsupported', String(unsupported?.code));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
