#!/usr/bin/env node
// Seam S1 (#25, #32): pending turns across a reload, the send/resume
// idempotency contract, disabled-send reasons, and unbinding a frame.
//
// The provider here is an in-memory host that keeps ONE turn per pending
// idempotency key — the same rule dsh/lib/unified/turn-driver.js enforces.
// That is what lets the second canvas prove it reattached to the turn the
// first canvas started instead of prompting twice.
//
// Run: node scripts/test-canvas-pending.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};

const tmp = mkdtempSync(join(tmpdir(), 'tdag-pending-'));
const bundle = join(tmp, 'client.mjs');
try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/contract';
        export * from './lib/unified/projection';
        export * from './lib/unified/canvas-document';
        export * from './lib/unified/session-canvas';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  });
  const mod = await import(pathToFileURL(bundle).href);
  const {
    SessionCanvas, SessionError, emptyCanvasDocument,
    canvasDocumentKey, loadCanvasDocument,
  } = mod;

  console.log('\nA pending turn survives a reload and reattaches to its turn');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-pending'), {
      schemaVersion: 1, canvasId: 'canvas-pending',
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const host = memoryHost();
    host.sessions.set('s1', { sessionId: 's1', question: 'hello' });

    const first = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-pending' });
    await first.load();
    const sending = first.sendTurn('s1', 'hello');
    await tick();
    // sendTurn persists the pending node before it prompts the host.
    const beforeReload = await loadCanvasDocument(storage, 'canvas-pending');
    const pendingRef = beforeReload?.pendingTurns?.[0];
    const pendingNode = first.nodes().find((node) => node.data.stepKind === 'session-turn');
    ok('a pending turn is written to the canvas document before the send resolves',
      Boolean(pendingRef) && pendingRef.question === 'hello' && typeof pendingRef.submittedAt === 'string',
      JSON.stringify(beforeReload?.pendingTurns));
    ok('the pending node id is stable and stored on the ref',
      Boolean(pendingNode) && pendingRef?.nodeId === pendingNode.id,
      JSON.stringify({ node: pendingNode?.id, ref: pendingRef?.nodeId }));

    // The page reloads while the host is still working on the turn: the old
    // page closes, then the new one opens the same document.
    first.dispose();
    await tick(); // the page's Web Lock is released on teardown
    const second = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-pending' });
    await second.load();
    const reloaded = second.nodes().find((node) => node.data.stepKind === 'session-turn');
    ok('the pending turn is back after a reload, with its question and node id',
      reloaded?.id === pendingNode?.id && reloaded.data.question === 'hello',
      JSON.stringify({ id: reloaded?.id, data: reloaded?.data }));
    ok('the reloaded canvas maps to the turn the host already produced without prompting again',
      host.sendCalls.length === 1 && host.turns('s1').length === 1,
      JSON.stringify({ calls: host.sendCalls, turns: host.turns('s1') }));
    ok('the reattached node keeps its node id but carries the host turn id',
      reloaded?.data.turnId === 'turn-1' && reloaded.id === pendingNode?.id,
      JSON.stringify(reloaded?.data));

    const after = await loadCanvasDocument(storage, 'canvas-pending');
    ok('a bound pending ref is replaced by a turn ref under the same node id',
      after?.pendingTurns.length === 0 && after.turns.length === 1
      && after.turns[0].nodeId === pendingNode?.id && after.turns[0].turnId === 'turn-1',
      JSON.stringify({ pending: after?.pendingTurns, turns: after?.turns }));

    host.resolveFirst({ turnId: 'turn-1' });
    await sending;
    second.dispose();
  }

  console.log('\nA submitted pending the host never produced is re-driven once');
  {
    const storage = memoryStorage();
    const pendingId = 'pending-not-yet';
    const nodeId = `session-turn:s1:${pendingId}`;
    await storage.set(canvasDocumentKey('canvas-redrive'), {
      schemaVersion: 1, canvasId: 'canvas-redrive',
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
      pendingTurns: [{
        nodeId, frameId: 'frame-s1', sessionId: 's1', turnId: pendingId,
        index: 1, question: 'did this land?', submittedAt: new Date().toISOString(),
      }],
    });
    const sends = [];
    const canvas = new SessionCanvas({
      provider: {
        provider: 'claude', capabilities: () => ({}),
        async read() {
          return {
            sessionId: 's1', provider: 'claude', lease: 'owned', link: 'linked',
            status: 'idle', cursor: 0, capabilities: {}, turns: [],
          };
        },
        async *events() {},
        async send(sessionId, input) { sends.push(input); return { turnId: 'turn-1' }; },
        async releaseRuntime() {},
      },
      storage,
      canvasId: 'canvas-redrive',
    });
    await canvas.load();
    await tick();
    const node = canvas.nodes().find((candidate) => candidate.data.stepKind === 'session-turn');
    ok('the pending id is the idempotency key when the host has no turn yet',
      sends.length === 1 && sends[0].idempotencyKey === pendingId && sends[0].question === 'did this land?',
      JSON.stringify(sends));
    ok('the produced turn binds to the pending node id',
      node?.id === nodeId && node.data.turnId === 'turn-1',
      JSON.stringify({ id: node?.id, turnId: node?.data?.turnId }));
    const doc = await loadCanvasDocument(storage, 'canvas-redrive');
    ok('the ref moves from pendingTurns to turns under the same node id',
      doc?.pendingTurns.length === 0 && doc.turns[0]?.nodeId === nodeId && doc.turns[0]?.turnId === 'turn-1',
      JSON.stringify(doc));
    canvas.dispose();
  }

  console.log('\nA pending turn is kept when the session cannot take it');
  {
    const cases = [
      { label: 'converted', status: 'converted', lease: 'owned', reason: 'converted' },
      { label: 'locked', status: 'idle', lease: 'observed', reason: 'lease-conflict' },
      { label: 'unreachable', readError: true, reason: 'lifecycle' },
    ];
    for (const scenario of cases) {
      const storage = memoryStorage();
      const nodeId = `session-turn:s1:pending-${scenario.label}`;
      const pendingId = `pending-${scenario.label}`;
      await storage.set(canvasDocumentKey(`canvas-${scenario.label}`), {
        schemaVersion: 1, canvasId: `canvas-${scenario.label}`,
        frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
        turns: [],
        pendingTurns: [{
          nodeId, frameId: 'frame-s1', sessionId: 's1', turnId: pendingId,
          index: 1, question: 'kept while I cannot send', submittedAt: new Date().toISOString(),
        }],
      });
      let sends = 0;
      const provider = {
        provider: 'claude',
        capabilities: () => ({}),
        async read() {
          if (scenario.readError) throw new SessionError('internal', 'host down');
          return {
            sessionId: 's1', provider: 'claude', lease: scenario.lease, link: 'linked',
            status: scenario.status, cursor: 0, capabilities: {}, turns: [],
          };
        },
        async *events() {},
        async send() { sends++; return { turnId: 'turn-1' }; },
        async releaseRuntime() {},
      };
      const canvas = new SessionCanvas({ provider, storage, canvasId: `canvas-${scenario.label}` });
      await canvas.load();
      const nodes = canvas.nodes();
      const frame = nodes.find((node) => node.data.stepKind === 'session-frame');
      const pendingNode = nodes.find((node) => node.data.stepKind === 'session-turn');
      ok(`${scenario.label}: the pending node survives with its question`,
        pendingNode?.id === nodeId && pendingNode.data.question === 'kept while I cannot send',
        JSON.stringify(pendingNode?.data));
      ok(`${scenario.label}: sending is disabled with a specific reason`,
        frame?.data.canSend === false && frame.data.sendDisabledReason === scenario.reason,
        JSON.stringify({ canSend: frame?.data.canSend, reason: frame?.data.sendDisabledReason }));
      ok(`${scenario.label}: the canvas does not prompt the host`, sends === 0, String(sends));
      canvas.dispose();
    }
  }

  console.log('\nA converted session adopts the turn it already produced');
  {
    const storage = memoryStorage();
    const nodeId = 'session-turn:s1:pending-adopt';
    await storage.set(canvasDocumentKey('canvas-adopt'), {
      schemaVersion: 1, canvasId: 'canvas-adopt',
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
      pendingTurns: [{
        nodeId, frameId: 'frame-s1', sessionId: 's1', turnId: 'pending-adopt',
        index: 1, question: 'hi', submittedAt: new Date().toISOString(),
      }],
    });
    let sends = 0;
    const canvas = new SessionCanvas({
      provider: {
        provider: 'claude', capabilities: () => ({}),
        async read() {
          return {
            sessionId: 's1', provider: 'claude', lease: 'owned', link: 'linked',
            status: 'converted', cursor: 10, capabilities: {},
            turns: [{ turnId: 'turn-1', index: 1, status: 'completed', question: 'hi', answer: 'ok' }],
          };
        },
        async *events() {},
        async send() { sends++; throw new Error('must not send'); },
        async releaseRuntime() {},
      },
      storage,
      canvasId: 'canvas-adopt',
    });
    await canvas.load();
    await tick();
    const turns = canvas.nodes().filter((node) => node.data.stepKind === 'session-turn');
    const frame = canvas.nodes().find((node) => node.data.stepKind === 'session-frame');
    ok('the produced turn is not rendered twice: the pending node takes it over',
      turns.length === 1 && turns[0].id === nodeId && turns[0].data.turnId === 'turn-1'
      && turns[0].data.status === 'completed',
      JSON.stringify(turns.map((node) => [node.id, node.data.turnId, node.data.status])));
    ok('adoption does not prompt the host', sends === 0, String(sends));
    ok('the frame still says why it cannot send', frame?.data.canSend === false && frame.data.sendDisabledReason === 'converted',
      JSON.stringify({ canSend: frame?.data.canSend, reason: frame?.data.sendDisabledReason }));
    const doc = await loadCanvasDocument(storage, 'canvas-adopt');
    ok('the document has one turn ref under the pending node id and no pending refs',
      doc?.pendingTurns.length === 0 && doc.turns.length === 1 && doc.turns[0].nodeId === nodeId,
      JSON.stringify(doc));
    canvas.dispose();
  }

  console.log('\nAn unsent pending draft is kept but never fired by a reload');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-draft'), {
      schemaVersion: 1, canvasId: 'canvas-draft',
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
      pendingTurns: [{
        nodeId: 'session-turn:s1:pending-draft', frameId: 'frame-s1', sessionId: 's1',
        turnId: 'pending-draft', index: 1, question: 'not sent yet',
      }],
    });
    let sends = 0;
    const canvas = new SessionCanvas({
      provider: {
        provider: 'claude', capabilities: () => ({}),
        async read() {
          return {
            sessionId: 's1', provider: 'claude', lease: 'owned', link: 'linked',
            status: 'idle', cursor: 0, capabilities: {}, turns: [],
          };
        },
        async *events() {},
        async send() { sends++; return { turnId: 'turn-1' }; },
        async releaseRuntime() {},
      },
      storage,
      canvasId: 'canvas-draft',
    });
    await canvas.load();
    const frame = canvas.nodes().find((node) => node.data.stepKind === 'session-frame');
    const pendingNode = canvas.nodes().find((node) => node.data.stepKind === 'session-turn');
    ok('a draft pending node is rendered after a reload', pendingNode?.data.question === 'not sent yet', JSON.stringify(pendingNode?.data));
    ok('a draft has no disabled reason: it may be sent', frame?.data.canSend === true && frame.data.sendDisabledReason === undefined,
      JSON.stringify({ canSend: frame?.data.canSend, reason: frame?.data.sendDisabledReason }));
    ok('a reload does not prompt the host for an unsent draft', sends === 0, String(sends));
    canvas.dispose();
  }

  console.log('\nA send freezes the sources it carries, at submit time');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-freeze'), {
      schemaVersion: 1, canvasId: 'canvas-freeze',
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
      pendingTurns: [],
    });
    const frozen = [];
    let release = () => {};
    let sendCount = 0;
    const canvas = new SessionCanvas({
      provider: {
        provider: 'claude', capabilities: () => ({}),
        async read() {
          return {
            sessionId: 's1', provider: 'claude', lease: 'owned', link: 'linked',
            status: 'idle', cursor: 0, capabilities: {}, turns: [],
          };
        },
        async *events() {},
        send() {
          sendCount++;
          if (sendCount > 1) return Promise.resolve({ turnId: `turn-${sendCount}` });
          return new Promise((resolve) => { release = () => resolve({ turnId: 'turn-1' }); });
        },
        async releaseRuntime() {},
      },
      storage,
      canvasId: 'canvas-freeze',
      onFreezeSources: (nodeIds, at) => frozen.push({ nodeIds, at }),
    });
    await canvas.load();
    const sending = canvas.sendTurn('s1', 'use these sources', { sourceIds: ['n1', 'n2'] });
    ok('the sources are frozen when the turn is submitted, before the host answers',
      frozen.length === 1 && frozen[0].nodeIds.join() === 'n1,n2' && typeof frozen[0].at === 'string',
      JSON.stringify(frozen));
    await tick();
    const doc = await loadCanvasDocument(storage, 'canvas-freeze');
    ok('the freeze stamp is the pending turn’s submission time',
      frozen[0]?.at === doc?.pendingTurns[0]?.submittedAt,
      JSON.stringify({ frozen: frozen[0]?.at, submittedAt: doc?.pendingTurns[0]?.submittedAt }));
    release();
    await sending;
    await canvas.sendTurn('s1', 'no sources this time');
    ok('a send that carries no sources freezes nothing', frozen.length === 1, JSON.stringify(frozen));
    canvas.dispose();
  }

  console.log('\nUnbind removes the frame, turns and pending turns; the session stays');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-unbind'), {
      schemaVersion: 1, canvasId: 'canvas-unbind',
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [{ nodeId: 'session-turn:s1:turn-1', frameId: 'frame-s1', sessionId: 's1', turnId: 'turn-1', index: 1, position: { x: 24, y: 100 } }],
      pendingTurns: [{
        nodeId: 'session-turn:s1:pending-x', frameId: 'frame-s1', sessionId: 's1',
        turnId: 'pending-x', index: 2, question: 'discard me',
      }],
    });
    const released = [];
    const provider = {
      provider: 'claude',
      capabilities: () => ({}),
      async read() {
        return {
          sessionId: 's1', provider: 'claude', lease: 'owned', link: 'linked',
          status: 'idle', cursor: 10, capabilities: {},
          turns: [{ turnId: 'turn-1', index: 1, status: 'completed', question: 'Q1', answer: 'A1' }],
        };
      },
      async *events() {},
      async send() { throw new Error('not used'); },
      async releaseRuntime(sessionId) { released.push(sessionId); },
    };
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-unbind' });
    await canvas.load();
    ok('the frame, its turn and its pending turn are all on the canvas',
      canvas.nodes().length === 3 && canvas.pendingCount('s1') === 1,
      JSON.stringify(canvas.nodes().map((node) => [node.data.stepKind, node.data.turnId])));
    await canvas.unbind('s1');
    ok('unbind removes every session node from the canvas', canvas.nodes().length === 0, JSON.stringify(canvas.nodes()));
    ok('unbind releases the runtime immediately', released.join() === 's1', JSON.stringify(released));
    ok('the session is not deleted: it can still be read', (await provider.read('s1')).turns.length === 1);
    const stored = await loadCanvasDocument(storage, 'canvas-unbind');
    ok('the document drops the frame, turn refs and pending refs on unbind',
      stored?.frames.length === 0 && stored.turns.length === 0 && stored.pendingTurns.length === 0,
      JSON.stringify(stored));
    canvas.dispose();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A host with the turn driver's idempotency rule: one turn per pending key. */
function memoryHost() {
  const sessions = new Map();
  const turnsBySession = new Map();
  const byKey = new Map();
  const sendCalls = [];
  let resolveFirst = () => {};
  let firstPending = true;
  let nextTurn = 0;

  const provider = {
    provider: 'claude',
    capabilities: () => ({}),
    async read(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) throw new SessionError('not-found', `no session ${sessionId}`);
      const turns = turnsBySession.get(sessionId) ?? [];
      return {
        sessionId, provider: 'claude', cwd: '/work', title: session.question,
        lease: 'owned', link: 'linked', status: 'idle', cursor: turns.length * 10,
        runtime: 'released', capabilities: {}, turns: turns.slice(),
      };
    },
    async *events() {},
    send(sessionId, input) {
      sendCalls.push({ sessionId, input });
      const known = byKey.get(`${sessionId}:${input.idempotencyKey}`);
      if (known) return Promise.resolve({ turnId: known });
      const turnId = `turn-${++nextTurn}`;
      const turn = { turnId, index: nextTurn, status: 'running', question: input.text ?? input.question };
      const turns = turnsBySession.get(sessionId) ?? [];
      turns.push(turn);
      turnsBySession.set(sessionId, turns);
      byKey.set(`${sessionId}:${input.idempotencyKey}`, turnId);
      if (firstPending) {
        firstPending = false;
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve({ turnId });
    },
    async releaseRuntime() {},
  };

  return {
    provider,
    sessions,
    sendCalls,
    turns: (sessionId) => turnsBySession.get(sessionId) ?? [],
    resolveFirst: (value) => resolveFirst(value),
  };
}

function memoryStorage() {
  const map = new Map();
  return {
    async get(key) { return map.get(key); },
    async set(key, value) { map.set(key, value); },
    async del(key) { map.delete(key); },
    async keys() { return [...map.keys()]; },
  };
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
