#!/usr/bin/env node
// Seam S1 (#36): branching from a turn, seen from the canvas.
//
// The host half (dsh/lib/unified/fork-driver.js) is covered by
// scripts/test-canvas-branch.mjs; this file proves the canvas side of the
// contract: the child frame draws only its own new turns, the inherited
// prefix stays in the source frame, one solid continuation line hangs the
// source turn off the child's first own turn, and that edge is a document
// fact that survives a reload.
//
// Run: node scripts/test-canvas-branch-client.mjs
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-branch-client-'));
const bundle = join(tmp, 'client.mjs');
let SessionError;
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
    SessionCanvas, canvasDocumentKey, loadCanvasDocument,
  } = mod;
  SessionError = mod.SessionError;

  const branchStorage = memoryStorage();
  const branchHostState = branchHost({
    s1: snapshot('s1', [
      completed('turn-1', 1, 'q1', 'a1'),
      completed('turn-2', 2, 'q2', 'a2'),
      completed('turn-3', 3, 'q3', 'a3'),
    ]),
  });

  console.log('\nA branch child draws only its own turns and keeps the prefix in the source');
  {
    const storage = branchStorage;
    await storage.set(canvasDocumentKey('canvas-branch'), {
      schemaVersion: 1, canvasId: 'canvas-branch',
      frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const host = branchHostState;

    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-branch' });
    await canvas.load();
    const sourceTurns = canvas.nodes().filter(
      (node) => node.data.stepKind === 'session-turn' && node.data.sessionId === 's1',
    );
    ok('the source frame shows its three turns before any branch',
      sourceTurns.length === 3, JSON.stringify(sourceTurns.map((node) => node.data.turnId)));
    const sourceTurnNode = (turnId) => sourceTurns.find((node) => node.data.turnId === turnId);
    ok('a completed turn offers the branch action',
      sourceTurnNode('turn-2')?.data.canBranch === true,
      JSON.stringify(sourceTurnNode('turn-2')?.data.canBranch));
    ok('a non-head turn offers it too: the dialog warns about later files',
      sourceTurnNode('turn-1')?.data.canBranch === true,
      JSON.stringify(sourceTurnNode('turn-1')?.data.canBranch));

    // Branching from the middle turn: the host keeps turn-1 and turn-2 and
    // returns the child, whose log starts with that inherited prefix.
    await canvas.branch('s1', 'turn-2', { position: { x: 800, y: 0 } });
    const fork = host.forks[0];
    ok('the canvas asks the host to keep the retained turn',
      fork?.sessionId === 's1' && fork?.cut?.kind === 'keep' && fork?.cut?.turnId === 'turn-2',
      JSON.stringify(fork));
    ok('the fork names the canvas so the child has a home',
      fork?.input?.canvasId === 'canvas-branch', JSON.stringify(fork?.input));

    await canvas.persist();
    const doc = await loadCanvasDocument(storage, 'canvas-branch');
    const childFrame = doc?.frames.find((frame) => frame.sessionId === 'child');
    ok('the child frame remembers the turn it hangs from and where its own turns start',
      childFrame?.branchSource?.sessionId === 's1'
      && childFrame.branchSource.turnId === 'turn-2'
      && childFrame.branchSource.turnNodeId === 'session-turn:s1:turn-2'
      && childFrame.inheritedThroughIndex === 2,
      JSON.stringify(childFrame));

    const nodesAfter = canvas.nodes();
    const sourceFrame = nodesAfter.find(
      (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 's1',
    );
    const childFrameNode = nodesAfter.find(
      (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 'child',
    );
    const childTurns = nodesAfter.filter(
      (node) => node.data.stepKind === 'session-turn' && node.data.sessionId === 'child',
    );
    ok('the source frame is unchanged by the fork', sourceFrame?.data.turnCount === 3,
      JSON.stringify(sourceFrame?.data.turnCount));
    ok('the child frame starts empty: the inherited prefix is not redrawn',
      childFrameNode?.data.turnCount === 0 && childTurns.length === 0,
      JSON.stringify({ count: childFrameNode?.data.turnCount, turns: childTurns.map((node) => node.data.turnId) }));
    ok('the child frame is marked as inheriting its provider and cwd',
      childFrameNode?.data.inheritedLock === true,
      JSON.stringify(childFrameNode?.data.inheritedLock));
    ok('the one solid line waits until the child has a turn of its own',
      (doc?.edges ?? []).length === 0, JSON.stringify(doc?.edges));
    ok('the source frame is not marked as a branch child',
      sourceFrame?.data.inheritedLock === false, JSON.stringify(sourceFrame?.data.inheritedLock));
    canvas.dispose();
    await tick();
    await tick();
  }

  console.log('\nThe child\'s first own turn is where the solid line lands, and it survives a reload');
  {
    // The same document, reopened: the host log now has the child's first turn.
    const storage = branchStorage;
    const host = branchHostState;
    host.sessions.set('child', snapshot('child', [
      completed('turn-1', 1, 'q1', 'a1'),
      completed('turn-2', 2, 'q2', 'a2'),
      completed('turn-3', 3, 'next step', 'the answer'),
    ]));

    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-branch' });
    await canvas.load();
    const nodes = canvas.nodes();
    const childTurns = nodes.filter(
      (node) => node.data.stepKind === 'session-turn' && node.data.sessionId === 'child',
    );
    const childFrame = nodes.find(
      (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 'child',
    );
    ok('the reloaded child draws exactly its own turn, never the inherited prefix',
      childTurns.length === 1 && childTurns[0].data.turnId === 'turn-3' && childTurns[0].data.index === 3,
      JSON.stringify(childTurns.map((node) => [node.data.turnId, node.data.index])));
    ok('the child frame counts only its own turn', childFrame?.data.turnCount === 1,
      JSON.stringify(childFrame?.data.turnCount));

    await canvas.persist();
    const doc = await loadCanvasDocument(storage, 'canvas-branch');
    const continuation = (doc?.edges ?? []).filter((edge) => edge.kind === 'continuation');
    ok('one solid line runs from the source turn to the child\'s first turn',
      continuation.length === 1
      && continuation[0].source === 'session-turn:s1:turn-2'
      && continuation[0].target === 'session-turn:child:turn-3'
      && continuation[0].stroke === 'solid'
      && continuation[0].contextDepth === undefined,
      JSON.stringify(doc?.edges));

    // The child's own numbering continues after the cut rather than restarting.
    const sending = canvas.sendTurn('child', 'follow-up');
    await tick();
    const pendingNode = canvas.nodes().find(
      (node) => node.data.stepKind === 'session-turn'
        && node.data.sessionId === 'child'
        && String(node.data.turnId).startsWith('pending-'),
    );
    ok('the child\'s next turn is numbered after the inherited prefix',
      pendingNode?.data.index === 4, JSON.stringify(pendingNode?.data));
    host.resolveSend('turn-4');
    await sending;
    await canvas.persist();
    canvas.dispose();
    await tick();
    await tick();
  }

  console.log('\nThe solid line is one document fact, not a re-drawn duplicate');
  {
    const storage = branchStorage;
    const host = branchHostState;
    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-branch' });
    await canvas.load();
    await canvas.persist();
    const doc = await loadCanvasDocument(storage, 'canvas-branch');
    const continuation = (doc?.edges ?? []).filter((edge) => edge.kind === 'continuation');
    ok('a reload does not add a second continuation edge',
      continuation.length === 1, JSON.stringify(doc?.edges));
    canvas.dispose();
    await tick();
    await tick();
  }

  console.log('\nAn unlinked source branches only on an explicit seed choice');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-unlinked'), {
      schemaVersion: 1, canvasId: 'canvas-unlinked',
      frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const host = branchHost({
      s1: { ...snapshot('s1', [completed('turn-1', 1, 'q1', 'a1')]), link: 'unlinked' },
    });
    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-unlinked' });
    await canvas.load();
    const turn = canvas.nodes().find(
      (node) => node.data.stepKind === 'session-turn' && node.data.turnId === 'turn-1',
    );
    ok('the action is still offered: the dialog owns the seed decision',
      turn?.data.canBranch === true, JSON.stringify(turn?.data.canBranch));

    ok('without a seed the canvas refuses and never prompts the host',
      await rejectionOf(canvas.branch('s1', 'turn-1')) === 'unlinked-session'
      && host.forks.length === 0,
      JSON.stringify({ forks: host.forks.length }));

    await canvas.branch('s1', 'turn-1', { seed: 'dsh-context' });
    ok('an explicit seed reaches the host',
      host.forks.length === 1 && host.forks[0].input?.seed === 'dsh-context',
      JSON.stringify(host.forks));
    await canvas.persist();
    const doc = await loadCanvasDocument(storage, 'canvas-unlinked');
    ok('the seeded child is placed even though the source had no provider log',
      doc?.frames.some((frame) => frame.sessionId === 'child'),
      JSON.stringify(doc?.frames));
    canvas.dispose();
    await tick();
    await tick();
  }

  console.log('\nA branch result that could not be cleaned up is not disguised');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-half'), {
      schemaVersion: 1, canvasId: 'canvas-half',
      frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const host = branchHost({
      s1: snapshot('s1', [completed('turn-1', 1, 'q1', 'a1')]),
    });
    host.forkResult = { sessionId: 'child', link: 'unlinked', warning: 'provider fork failed; child kept' };
    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-half' });
    await canvas.load();
    const result = await canvas.branch('s1', 'turn-1');
    ok('the half-built child is reported as unlinked with its warning',
      result.link === 'unlinked' && typeof result.warning === 'string',
      JSON.stringify(result));
    const childFrame = canvas.nodes().find(
      (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 'child',
    );
    ok('the child frame still appears, marked as inheriting', childFrame?.data.inheritedLock === true,
      JSON.stringify(childFrame?.data.inheritedLock));
    canvas.dispose();
    await tick();
    await tick();
  }

  console.log('\nA half-built unlinked child is repaired by a seeded replacement');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-repair'), {
      schemaVersion: 1, canvasId: 'canvas-repair',
      frames: [
        { frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false },
        {
          frameId: 'session-frame:child',
          sessionId: 'child',
          position: { x: 800, y: 0 },
          collapsed: false,
          branchSource: { sessionId: 's1', turnId: 'turn-1', turnNodeId: 'session-turn:s1:turn-1' },
          inheritedThroughIndex: 1,
        },
      ],
      turns: [],
    });
    const host = branchHost({
      s1: snapshot('s1', [completed('turn-1', 1, 'q1', 'a1')]),
      // The half-built child exists in DSH with the inherited prefix but no
      // provider link, which is why it cannot be used as-is.
      child: { ...snapshot('child', [completed('turn-1', 1, 'q1', 'a1')]), link: 'unlinked' },
      'child-2': snapshot('child-2', [completed('turn-1', 1, 'q1', 'a1')]),
    });
    host.forkResult = { sessionId: 'child-2', link: 'linked' };
    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-repair' });
    await canvas.load();

    const result = await canvas.repairBranch('child');
    const fork = host.forks[0];
    ok('the replacement forks the same source turn with an explicit DSH seed',
      fork?.sessionId === 's1'
      && fork?.cut?.kind === 'keep'
      && fork?.cut?.turnId === 'turn-1'
      && fork?.input?.seed === 'dsh-context',
      JSON.stringify(fork));
    ok('the caller gets the replacement child', result?.sessionId === 'child-2',
      JSON.stringify(result));

    await canvas.persist();
    const doc = await loadCanvasDocument(storage, 'canvas-repair');
    const replacement = doc?.frames.find((frame) => frame.sessionId === 'child-2');
    ok('the replacement lands where the broken child was and inherits the prefix',
      replacement?.position?.x === 800
      && replacement?.position?.y === 0
      && replacement?.branchSource?.turnId === 'turn-1'
      && replacement?.inheritedThroughIndex === 1,
      JSON.stringify(replacement));
    ok('the broken frame is no longer on this canvas',
      !doc?.frames.some((frame) => frame.sessionId === 'child'),
      JSON.stringify(doc?.frames.map((frame) => frame.sessionId)));

    ok('a linked child cannot be repaired again',
      await rejectionOf(canvas.repairBranch('child-2')) === 'invalid-state'
      && host.forks.length === 1,
      JSON.stringify({ forks: host.forks.length }));
    ok('a frame with no branch source is not a repair target',
      await rejectionOf(canvas.repairBranch('s1')) === 'invalid-state'
      && host.forks.length === 1,
      JSON.stringify({ forks: host.forks.length }));
    ok('an unknown frame is not a repair target',
      await rejectionOf(canvas.repairBranch('missing')) === 'not-found');
    canvas.dispose();
    await tick();
    await tick();
  }

  console.log('\nA running turn blocks branching before the dialog can dead-end');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-running'), {
      schemaVersion: 1, canvasId: 'canvas-running',
      frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const host = branchHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1'),
        // A later turn is still running: the host's preflight refuses every
        // branch in this session (#23 §12), so the action must not be offered.
        { turnId: 'turn-2', index: 2, status: 'running', question: 'busy' },
      ]),
    });
    host.sessions.get('s1').status = 'running';
    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-running' });
    await canvas.load();
    const node = canvas.nodes().find(
      (node) => node.data.stepKind === 'session-turn' && node.data.turnId === 'turn-1',
    );
    ok('a completed turn in a busy session does not offer the branch action',
      node?.data.canBranch === false, JSON.stringify(node?.data.canBranch));
    ok('the client never prompts a host that would refuse',
      host.forks.length === 0, JSON.stringify(host.forks));
    canvas.dispose();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

// --- helpers ---------------------------------------------------------------

function completed(turnId, index, question, answer) {
  return { turnId, index, status: 'completed', question, answer };
}

function snapshot(sessionId, turns) {
  return {
    sessionId,
    provider: 'claude',
    cwd: '/work',
    title: sessionId === 's1' ? 'source' : 'child',
    lease: 'owned',
    link: 'linked',
    status: 'idle',
    cursor: turns.length * 10,
    capabilities: { forkAnchors: true },
    turns,
  };
}

/** A host whose child log starts with the source prefix and later gains its
 *  own turn — the point at which the continuation line may appear. */
function branchHost(initial) {
  const sessions = new Map(Object.entries(initial));
  const forks = [];
  const sends = [];
  const provider = {
    provider: 'claude',
    capabilities: () => ({}),
    async read(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) throw new SessionError('not-found', `no session ${sessionId}`);
      return structuredClone(session);
    },
    async *events() {},
    async fork(sessionId, cut, input) {
      forks.push({ sessionId, cut, input });
      if (host.forkResult) return host.forkResult;
      const source = sessions.get(sessionId);
      const cutIndex = source.turns.find((turn) => turn.turnId === cut.turnId)?.index ?? 0;
      // The child's log starts with the same turns through the cut.
      sessions.set('child', snapshot('child', source.turns.slice(0, cutIndex)));
      return { sessionId: 'child', link: 'linked' };
    },
    send(sessionId, input) {
      return new Promise((resolve) => {
        sends.push({ sessionId, input, resolve });
      });
    },
    async releaseRuntime() {},
  };
  const host = {
    provider,
    sessions,
    forks,
    sends,
    forkResult: null,
    resolveSend(turnId) {
      sends.shift()?.resolve({ turnId });
    },
  };
  return host;
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function rejectionOf(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof SessionError ? error.code : `unexpected: ${error?.message ?? error}`;
  }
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
