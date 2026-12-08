#!/usr/bin/env node
// Seam S1 (#37): redo seen from the canvas.
//
// The host recipe is covered by scripts/test-canvas-redo.mjs. This file proves
// the canvas side: the per-turn gate (anchor, checkpoint owner, in-flight
// turn), the child frame and its redo edge, the prefilled draft, and — the
// ticket's S1 obligation — that a redo re-compiles its staged context from the
// original turn's frozen source references instead of re-sending a stored copy.
//
// Run: node scripts/test-canvas-redo-client.mjs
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-redo-client-'));
const bundle = join(tmp, 'client.mjs');

// Assigned after the bundle loads; the helpers below run only inside the try.
let SessionCanvas, SessionError, createCanvasSessionClient, canvasDocumentKey;

try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/contract';
        export * from './lib/unified/projection';
        export * from './lib/unified/canvas-document';
        export * from './lib/unified/session-canvas';
        export * from './lib/unified/session-client';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  });
  const mod = await import(pathToFileURL(bundle).href);
  ({ SessionCanvas, SessionError, createCanvasSessionClient, canvasDocumentKey } = mod);

  console.log('The per-turn redo gate names its blocker');
  {
    const host = redoHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', fork: 'f1', checkpointOwner: 'child-native' }),
        completed('turn-2', 2, 'q2', 'a2', { rewind: 'u2', fork: 'f2', checkpointOwner: 'inherited' }),
        completed('turn-3', 3, 'q3', 'a3', null),
        // An unsent draft is canvas optimism, not a settled turn (ADR 0004).
        { turnId: 'pending-draft', index: 4, status: 'pending', question: 'draft' },
      ]),
      s2: snapshot('s2', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', fork: 'f1', checkpointOwner: 'child-native' }),
        { turnId: 'turn-2', index: 2, status: 'running', question: 'busy' },
      ]),
    });
    const canvas = await openCanvas(host, 'canvas-gate', ['s1', 's2']);
    const turn = (sessionId, turnId) => canvas.nodes().find(
      (node) => node.data.stepKind === 'session-turn'
        && node.data.sessionId === sessionId
        && node.data.turnId === turnId,
    )?.data;

    ok('a child-native completed turn can be redone',
      turn('s1', 'turn-1')?.canRedo === true, JSON.stringify(turn('s1', 'turn-1')));
    ok('an unsent pending turn does not block redo (ADR 0004)',
      turn('s1', 'turn-1')?.canRedo === true,
      JSON.stringify(turn('s1', 'turn-1')));
    ok('an inherited prefix turn says inherited-no-checkpoint',
      turn('s1', 'turn-2')?.canRedo === false
      && turn('s1', 'turn-2')?.redoDisabledReason === 'inherited-no-checkpoint',
      JSON.stringify(turn('s1', 'turn-2')));
    ok('a turn with no anchor is missing-anchor, never guessed',
      turn('s1', 'turn-3')?.redoDisabledReason === 'missing-anchor',
      JSON.stringify(turn('s1', 'turn-3')));
    ok('a later in-flight turn blocks redo',
      turn('s2', 'turn-1')?.canRedo === false
      && turn('s2', 'turn-1')?.redoDisabledReason === 'turn-in-progress',
      JSON.stringify(turn('s2', 'turn-1')));
    ok('the gate never prompts the host',
      host.previews.length === 0 && host.redos.length === 0,
      JSON.stringify({ previews: host.previews.length, redos: host.redos.length }));
    canvas.dispose();
    await tick();
  }

  console.log('\nA redo forks before N and opens a prefilled draft on the child');
  {
    const host = redoHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', fork: 'f1', checkpointOwner: 'child-native' }),
        completed('turn-2', 2, 'original question', 'a2', { rewind: 'u2', fork: 'f2', checkpointOwner: 'child-native' }),
        completed('turn-3', 3, 'q3', 'a3', { rewind: 'u3', fork: 'f3', checkpointOwner: 'child-native' }),
      ]),
      // The referenced session turn is re-read at send time.
      s2: snapshot('s2', [
        completed('turn-1', 1, 'reference question', 'old answer', { rewind: 'r1', fork: 'rf1', checkpointOwner: 'child-native' }),
      ]),
    });
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-redo'), {
      schemaVersion: 1,
      canvasId: 'canvas-redo',
      // The referenced session is a frame on this canvas; a reference to a
      // session nobody loaded would never have been stageable in the first place.
      frames: [
        { frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false },
        { frameId: 'session-frame:s2', sessionId: 's2', position: { x: 600, y: 0 }, collapsed: false },
      ],
      turns: [],
      // Turn 2 was sent carrying one file pointer and one session reference.
      frozenSources: [
        {
          turnNodeId: 'session-turn:s1:turn-2',
          frameId: 'session-frame:s1',
          sessionId: 's1',
          frozenAt: '2026-01-01T00:00:00Z',
          order: 0,
          sourceKind: 'file',
          sourceId: 'file:/work/a.ts',
        },
        {
          turnNodeId: 'session-turn:s1:turn-2',
          frameId: 'session-frame:s1',
          sessionId: 's1',
          frozenAt: '2026-01-01T00:00:00Z',
          order: 1,
          sourceKind: 'session-turn',
          sourceId: 'turn:s2:turn-1',
          sourceSessionId: 's2',
          sourceTurnId: 'turn-1',
        },
        {
          turnNodeId: 'session-turn:s1:turn-2',
          frameId: 'session-frame:s1',
          sessionId: 's1',
          frozenAt: '2026-01-01T00:00:00Z',
          order: 2,
          sourceKind: 'session-turn',
          sourceId: 'turn:missing:turn-1',
          sourceSessionId: 'missing',
          sourceTurnId: 'turn-1',
        },
      ],
    });
    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-redo' });
    await canvas.load();

    const preview = await canvas.previewRedo('s1', 'turn-2');
    ok('the preview is the host dry-run',
      host.previews.length === 1 && host.previews[0].turnId === 'turn-2'
      && preview.token === 'tok-1' && preview.files[0] === 'src/a.ts',
      JSON.stringify({ previews: host.previews, preview }));

    host.redoResult = {
      status: 'complete', turnId: 'turn-2', childSessionId: 'child', cutIndex: 1,
      files: ['src/a.ts'], skipped: [],
    };
    const result = await canvas.redo('s1', 'turn-2', { token: preview.token });
    ok('the canvas passes the confirmed token and the canvas id',
      host.redos[0]?.input?.token === 'tok-1' && host.redos[0]?.input?.canvasId === 'canvas-redo',
      JSON.stringify(host.redos[0]));
    ok('the child is reported back', result.childSessionId === 'child', JSON.stringify(result));

    await canvas.persist();
    const doc = await storage.get(canvasDocumentKey('canvas-redo'));
    const childFrame = doc.frames.find((frame) => frame.sessionId === 'child');
    ok('the child frame records a redo edge from turn N−1',
      childFrame?.branchSource?.kind === 'redo'
      && childFrame.branchSource.turnNodeId === 'session-turn:s1:turn-1'
      && childFrame.inheritedThroughIndex === 1,
      JSON.stringify(childFrame));

    const childFrameNode = canvas.nodes().find(
      (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 'child',
    );
    ok('the child composer is prefilled with the original question',
      childFrameNode?.data.draftQuestion === 'original question',
      JSON.stringify(childFrameNode?.data.draftQuestion));

    const chips = childFrameNode?.data.stagedChips ?? [];
    ok('every re-derived item is marked with the turn it came from',
      chips.length === 3 && chips.every((chip) => chip.fromTurnIndex === 2),
      JSON.stringify(chips));
    ok('an item whose source is gone stays visible, marked as omitted',
      chips.some((chip) => chip.sourceId === 'turn:missing:turn-1' && chip.omittedReason === 'not-completed'),
      JSON.stringify(chips));
    ok('each re-derived chip can still be removed individually',
      chips.every((chip) => typeof chip.sourceId === 'string'),
      JSON.stringify(chips.map((chip) => chip.sourceId)));

    // The reference's content is re-read at send time: the frozen ref carries
    // identity, never a copy. Upstream changed after the redo; the payload must
    // show the new answer, not one stored on the old turn. A reload is how the
    // canvas learns a live change without inventing a stream event here.
    host.sessions.get('s2').turns[0].answer = 'fresh answer after the redo';
    await canvas.persist();
    await canvas.load();
    const sending = canvas.sendTurn('child', 'original question, edited');
    await tick();
    const send = host.sends[0];
    ok('the redo draft sends the edited question', send?.input?.question === 'original question, edited',
      JSON.stringify(send?.input?.question));
    ok('the payload is re-compiled from the frozen refs, not re-sent',
      typeof send?.input?.payload === 'string'
      && send.input.payload.includes('/work/a.ts')
      && send.input.payload.includes('fresh answer after the redo')
      && !send.input.payload.includes('old answer'),
      JSON.stringify(send?.input?.payload));
    ok('the dead reference is dropped from the payload but warned about on its chip',
      !send.input.payload.includes('turn:missing'),
      JSON.stringify(send?.input?.payload));
    host.resolveSend('turn-3');
    await sending;
    canvas.dispose();
    await tick();
  }

  console.log('\nA partial redo keeps the child and surfaces the gate');
  {
    const host = redoHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', fork: 'f1', checkpointOwner: 'child-native' }),
        completed('turn-2', 2, 'q2', 'a2', { rewind: 'u2', fork: 'f2', checkpointOwner: 'child-native' }),
      ]),
    });
    const canvas = await openCanvas(host, 'canvas-partial', ['s1']);
    const preview = await canvas.previewRedo('s1', 'turn-2');
    host.redoResult = {
      status: 'partial', turnId: 'turn-2', childSessionId: 'child', cutIndex: 1,
      files: ['src/a.ts'], skipped: ['src/b.ts'], failedStep: 'rewind',
    };
    const result = await canvas.redo('s1', 'turn-2', { token: preview.token });
    ok('the partial result is passed to the dialog', result.status === 'partial'
      && result.skipped[0] === 'src/b.ts', JSON.stringify(result));

    const sourceFrame = canvas.nodes().find(
      (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 's1',
    );
    ok('the old frame shows the stale banner from N',
      sourceFrame?.data.fileStateStaleFromTurnId === 'turn-2',
      JSON.stringify(sourceFrame?.data.fileStateStaleFromTurnId));
    ok('the old frame keeps the pending partial gate with the affected files',
      sourceFrame?.data.redoPartial?.turnId === 'turn-2'
      && sourceFrame.data.redoPartial.childSessionId === 'child'
      && sourceFrame.data.redoPartial.skippedLinks[0] === 'src/b.ts',
      JSON.stringify(sourceFrame?.data.redoPartial));
    ok('the child frame is kept', canvas.nodes().some(
      (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 'child',
    ));

    const childData = () => canvas.nodes().find(
      (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 'child',
    )?.data;
    ok('the kept child is gated until the person chooses',
      childData()?.redoGate?.sourceTurnId === 'turn-2'
      && childData()?.canSend === false
      && childData()?.sendDisabledReason === 'redo-pending'
      && childData()?.draftQuestion === undefined,
      JSON.stringify({
        gate: childData()?.redoGate,
        canSend: childData()?.canSend,
        reason: childData()?.sendDisabledReason,
        draft: childData()?.draftQuestion,
      }));

    await canvas.keepRedoFiles('s1', 'turn-2');
    ok('keeping the current files seeds the draft and clears the gate',
      childData()?.redoGate === undefined
      && childData()?.draftQuestion === 'q2'
      && childData()?.canSend === true,
      JSON.stringify({
        gate: childData()?.redoGate,
        draft: childData()?.draftQuestion,
        canSend: childData()?.canSend,
      }));

    host.redoResult = {
      status: 'complete', turnId: 'turn-2', childSessionId: 'child', cutIndex: 1,
      files: ['src/a.ts', 'src/b.ts'], skipped: [],
    };
    await canvas.retryRedo('s1', 'turn-2', preview.token);
    ok('the retry asks the host to resume the kept child',
      host.redos[1]?.input?.retryRewind === true && host.redos[1]?.input?.token === 'tok-1',
      JSON.stringify(host.redos[1]?.input));
    ok('the retry does not add a second child frame',
      canvas.nodes().filter(
        (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 'child',
      ).length === 1);
    ok('a completed retry leaves no gate behind',
      childData()?.redoGate === undefined && childData()?.canSend === true,
      JSON.stringify({ gate: childData()?.redoGate, canSend: childData()?.canSend }));
    canvas.dispose();
    await tick();
  }

  console.log('\nA redo of turn 1 draws no wire onto the dropped turn');
  {
    const host = redoHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', fork: 'f1', checkpointOwner: 'child-native' }),
      ]),
    });
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-redo-first'), {
      schemaVersion: 1,
      canvasId: 'canvas-redo-first',
      frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-redo-first' });
    await canvas.load();
    const preview = await canvas.previewRedo('s1', 'turn-1');
    host.redoResult = {
      status: 'complete', turnId: 'turn-1', childSessionId: 'child', cutIndex: 0,
      files: [], skipped: [],
    };
    await canvas.redo('s1', 'turn-1', { token: preview.token });
    // Give the child an own turn so the branch edge decision actually runs.
    const sending = canvas.sendTurn('child', 'continue');
    await tick();
    host.resolveSend('turn-1');
    await sending;

    await canvas.persist();
    const doc = await storage.get(canvasDocumentKey('canvas-redo-first'));
    const childFrame = doc.frames.find((frame) => frame.sessionId === 'child');
    ok('with no prefix turn to hang from, the source frame is named instead',
      childFrame?.branchSource?.turnNodeId === 'session-frame:s1',
      JSON.stringify(childFrame?.branchSource));
    ok('no continuation edge claims the dropped turn as context',
      canvas.edges().every((edge) => edge.data?.kind !== 'continuation'),
      JSON.stringify(canvas.edges().map((edge) => edge.data)));
    canvas.dispose();
    await tick();
  }

  console.log('\nThe redo actions are capability-gated in the client');
  {
    const host = redoHost({ s1: snapshot('s1', []) });
    const provider = { ...host.provider, capabilities: () => ({ forkAnchors: true }) };
    const client = createCanvasSessionClient(provider);
    let code = null;
    try { await client.previewRedo('s1', 'turn-1'); } catch (error) { code = error?.code; }
    ok('previewRedo without rewindFiles reports unsupported', code === 'unsupported', String(code));
    code = null;
    try { await client.redo('s1', { turnId: 'turn-1', token: 't' }); } catch (error) { code = error?.code; }
    ok('redo without rewindFiles reports unsupported', code === 'unsupported', String(code));
    ok('the host never saw a doomed request',
      host.previews.length === 0 && host.redos.length === 0,
      JSON.stringify({ previews: host.previews.length, redos: host.redos.length }));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

// --- helpers ---------------------------------------------------------------

function completed(turnId, index, question, answer, anchor) {
  return {
    turnId,
    index,
    status: 'completed',
    question,
    answer,
    ...(anchor ? { anchor } : {}),
  };
}

function snapshot(sessionId, turns, extra = {}) {
  return {
    sessionId,
    provider: 'claude',
    cwd: '/work',
    title: sessionId,
    lease: 'owned',
    link: 'linked',
    status: 'idle',
    cursor: turns.length * 10,
    capabilities: { forkAnchors: true, rewindFiles: true },
    turns,
    ...extra,
  };
}

/** A provider whose redo is scripted; the source record carries the stale
 *  marker and the partial redo gate the host would write. */
function redoHost(initial) {
  const sessions = new Map(Object.entries(initial));
  const previews = [];
  const redos = [];
  const sends = [];
  const host = {
    sessions,
    previews,
    redos,
    sends,
    redoResult: null,
    provider: {
      provider: 'claude',
      capabilities: () => ({ rewindFiles: true, forkAnchors: true }),
      async read(sessionId) {
        const session = sessions.get(sessionId);
        if (!session) throw new SessionError('not-found', `no session ${sessionId}`);
        return structuredClone(session);
      },
      async *events() {},
      async previewRedo(sessionId, turnId) {
        previews.push({ sessionId, turnId });
        return {
          turnId, token: 'tok-1', files: ['src/a.ts'], skipped: [],
          writer: 'clear', checkpointOwner: 'child-native',
        };
      },
      async redo(sessionId, input) {
        redos.push({ sessionId, input });
        const result = host.redoResult ?? {
          status: 'complete', turnId: input.turnId, childSessionId: 'child', cutIndex: 1,
          files: ['src/a.ts'], skipped: [],
        };
        const source = sessions.get(sessionId);
        source.fileStateStaleFromTurnId = input.turnId;
        source.redos = [{
          sourceTurnRef: { sessionId, turnId: input.turnId },
          childSessionId: result.childSessionId,
          status: result.status,
          skippedLinks: result.skipped ?? [],
          failedStep: result.status === 'partial' ? 'rewind' : null,
          affectedFiles: result.files ?? [],
        }];
        // The child inherits the prefix before N; it has no own turn yet.
        if (result.childSessionId && !sessions.has(result.childSessionId)) {
          sessions.set(result.childSessionId, snapshot(
            result.childSessionId,
            source.turns.filter((turn) => turn.index < Number(input.turnId.slice('turn-'.length))),
          ));
        }
        return result;
      },
      send(sessionId, input) {
        return new Promise((resolve) => sends.push({ sessionId, input, resolve }));
      },
      async releaseRuntime() {},
    },
    resolveSend(turnId) {
      sends.shift()?.resolve({ turnId });
    },
  };
  return host;
}

async function openCanvas(host, canvasId, sessionIds) {
  const storage = memoryStorage();
  await storage.set(canvasDocumentKey(canvasId), {
    schemaVersion: 1,
    canvasId,
    frames: sessionIds.map((sessionId, index) => ({
      frameId: `session-frame:${sessionId}`,
      sessionId,
      position: { x: index * 600, y: 0 },
      collapsed: false,
    })),
    turns: [],
  });
  const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId });
  await canvas.load();
  return canvas;
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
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
