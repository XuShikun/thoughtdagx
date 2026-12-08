#!/usr/bin/env node
// Seam S1 (#25, #33): the cross-context edge grammar.
//
// The three strokes are the whole grammar: solid = same managed context,
// dashed = one-turn reference, dotted = full reference or injection. Depth is
// chosen by the gesture and never changes afterwards. The host here is the
// same in-memory provider the other canvas tests use; the assertions read the
// React Flow edge list and the persisted canvas document.
//
// Run: node scripts/test-canvas-edges.mjs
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-edges-'));
const bundle = join(tmp, 'client.mjs');
try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/contract';
        export * from './lib/unified/projection';
        export * from './lib/unified/canvas-document';
        export * from './lib/unified/canvas-edges';
        export * from './lib/unified/session-canvas';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  });
  const mod = await import(pathToFileURL(bundle).href);
  const {
    SessionCanvas, edgeForGesture, strokeOfEdge, parseSessionTurnNodeId,
    canvasDocumentKey, loadCanvasDocument, parseCanvasDocument,
  } = mod;

  const turn = (nodeId, index, extra = {}) => ({
    nodeId, kind: 'session-turn', sessionId: 's1', turnId: nodeId.split(':')[2],
    index, status: 'completed', pending: false, ...extra,
  });
  const canvasNode = (nodeId) => ({ nodeId, kind: 'canvas-node' });
  const material = (nodeId) => ({ nodeId, kind: 'material' });
  const frame = (nodeId) => ({ nodeId, kind: 'frame', sessionId: 's1' });

  console.log('\nGolden: each gesture maps to one stroke');
  {
    const cases = [
      {
        label: 'plain drag turn → canvas node is a full reference',
        result: edgeForGesture(turn('session-turn:s1:t1', 1), canvasNode('n1')),
        stroke: 'dotted', kind: 'reference', depth: 'full',
      },
      {
        label: 'Alt drag turn → canvas node is a single-turn reference',
        result: edgeForGesture(turn('session-turn:s1:t1', 1), canvasNode('n1'), { alt: true }),
        stroke: 'dashed', kind: 'reference', depth: undefined,
      },
      {
        label: 'canvas node → pending turn is an injection',
        result: edgeForGesture(material('m1'), turn('session-turn:s1:p1', 2, { status: 'pending', pending: true })),
        stroke: 'dotted', kind: 'injection', depth: 'full',
      },
      {
        label: 'explicit branch between turns is a continuation',
        result: edgeForGesture(
          turn('session-turn:s1:t1', 1),
          turn('session-turn:s2:t1', 1, { sessionId: 's2' }),
          { stroke: 'solid' },
        ),
        stroke: 'solid', kind: 'continuation', depth: undefined,
      },
    ];
    for (const entry of cases) {
      const edge = entry.result.ok ? entry.result.edge : null;
      ok(entry.label,
        Boolean(edge) && strokeOfEdge(edge) === entry.stroke && edge.kind === entry.kind
        && edge.contextDepth === entry.depth,
        JSON.stringify(entry.result));
    }
    ok('the mapping is semantic, not stored: strokeOfEdge derives from kind/depth',
      strokeOfEdge({ kind: 'reference', contextDepth: 'full' }) === 'dotted'
      && strokeOfEdge({ kind: 'reference' }) === 'dashed'
      && strokeOfEdge({ kind: 'injection' }) === 'dotted'
      && strokeOfEdge({ kind: 'continuation' }) === 'solid');
  }

  console.log('\nGolden: invalid connections are refused with a reason');
  {
    const pending = turn('session-turn:s1:p1', 2, { status: 'pending', pending: true });
    const cases = [
      ['a frame is never an endpoint (source)', edgeForGesture(frame('f1'), canvasNode('n1')), 'frame-endpoint'],
      ['a frame is never an endpoint (target)', edgeForGesture(turn('session-turn:s1:t1', 1), frame('f1')), 'frame-endpoint'],
      ['a node cannot reference itself', edgeForGesture(turn('session-turn:s1:t1', 1), turn('session-turn:s1:t1', 1)), 'same-node'],
      ['a pending turn cannot source a reference', edgeForGesture(pending, canvasNode('n1')), 'pending-source'],
      ['a non-completed turn cannot source a reference',
        edgeForGesture(turn('session-turn:s1:t1', 1, { status: 'running' }), canvasNode('n1')), 'source-not-completed'],
      ['a material is not a reference target', edgeForGesture(turn('session-turn:s1:t1', 1), material('m1')), 'invalid-target'],
      ['a turn is not a reference target', edgeForGesture(turn('session-turn:s1:t1', 1), turn('session-turn:s1:t2', 2)), 'invalid-target'],
      ['only a pending turn accepts an injection',
        edgeForGesture(canvasNode('n1'), turn('session-turn:s1:t1', 1)), 'target-not-pending'],
      ['canvas → canvas stays the project grammar', edgeForGesture(canvasNode('n1'), canvasNode('n2')), 'same-mechanism'],
      ['solid across different managed contexts is refused',
        edgeForGesture(turn('session-turn:s1:t1', 1), canvasNode('n1'), { stroke: 'solid' }), 'not-same-context'],
    ];
    for (const [label, result, reason] of cases) {
      ok(label, !result.ok && result.reason === reason, JSON.stringify(result));
    }
  }

  console.log('\nA drawn edge persists with its stroke, depth and endpoints');
  {
    const storage = memoryStorage();
    await seedCanvas(storage, 'canvas-draw', canvasDocumentKey);
    const canvas = new SessionCanvas({
      provider: completedProvider(), storage, canvasId: 'canvas-draw', nodeKind,
    });
    await canvas.load();

    const plain = canvas.connectNodes('session-turn:s1:turn-1', 'n1');
    ok('a plain drag from a completed turn creates a full reference',
      plain.ok && plain.edge.kind === 'reference' && plain.edge.stroke === 'dotted'
      && plain.edge.contextDepth === 'full',
      JSON.stringify(plain));

    const alt = canvas.connectNodes('session-turn:s1:turn-1', 'n2', { alt: true });
    ok('Alt creates a single-turn reference with no depth attribute',
      alt.ok && alt.edge.stroke === 'dashed' && alt.edge.contextDepth === undefined,
      JSON.stringify(alt));

    const drawn = canvas.edges();
    const dotted = drawn.find((edge) => edge.target === 'n1');
    const dashed = drawn.find((edge) => edge.target === 'n2');
    ok('the three strokes render distinctly without labels',
      dotted?.style.strokeDasharray === '0.5 5'
      && dashed?.style.strokeDasharray === '8 4',
      JSON.stringify(drawn.map((edge) => [edge.id, edge.style.strokeDasharray])));
    ok('a reference leaves the turn port and enters the canvas node port',
      dotted?.sourceHandle === 'reference' && dotted?.targetHandle === 'top',
      JSON.stringify({ source: dotted?.sourceHandle, target: dotted?.targetHandle }));
    ok('the unified layer owns exactly its own edges',
      canvas.ownsEdge(dotted.id) && !canvas.ownsEdge('edge-n1-n2'));

    // Duplicate by semantics, not just by id.
    ok('drawing the same full reference again is refused as a duplicate',
      canvas.connectNodes('session-turn:s1:turn-1', 'n1').reason === 'duplicate');

    // A deeper full reference absorbs the ancestor one.
    const deeper = canvas.connectNodes('session-turn:s1:turn-2', 'n1');
    ok('a later full reference replaces the ancestor reference to the same node',
      deeper.ok && canvas.edges().filter((edge) => edge.target === 'n1').length === 1
      && canvas.edges().find((edge) => edge.target === 'n1')?.source === 'session-turn:s1:turn-2',
      JSON.stringify(canvas.edges().map((edge) => [edge.source, edge.target])));
    ok('a reference already included by a deeper one is refused, not silently dropped',
      canvas.connectNodes('session-turn:s1:turn-1', 'n1').reason === 'already-included');

    canvas.removeEdge(alt.edge.edgeId);
    ok('removing an edge leaves no trace in the view', !canvas.edges().some((edge) => edge.target === 'n2'));

    await canvas.persist();
    const stored = await loadCanvasDocument(storage, 'canvas-draw');
    ok('the edge is written to the canvas document',
      stored?.edges.some((edge) => edge.target === 'n1' && edge.stroke === 'dotted'
        && edge.contextDepth === 'full'
        && edge.source === 'session-turn:s1:turn-2' && edge.target === 'n1'),
      JSON.stringify(stored?.edges));
    const reparsed = parseCanvasDocument(stored);
    ok('a document round trip keeps the edge grammar',
      reparsed?.edges.length === stored?.edges.length
      && reparsed?.edges.every((edge) => ['solid', 'dashed', 'dotted'].includes(edge.stroke)),
      JSON.stringify(reparsed?.edges));

    // Reload: edge endpoints resolve against the re-read session.
    canvas.dispose();
    const reloaded = new SessionCanvas({
      provider: completedProvider(), storage, canvasId: 'canvas-draw', nodeKind,
    });
    await reloaded.load();
    const after = reloaded.edges().find((edge) => edge.target === 'n1');
    ok('a reload preserves the stroke, depth and endpoints',
      after?.data.stroke === 'dotted' && after?.data.contextDepth === 'full'
      && after?.source === 'session-turn:s1:turn-2' && after?.target === 'n1',
      JSON.stringify(after));
    reloaded.dispose();
  }

  console.log('\nInjection targets the pending turn the composer created');
  {
    const storage = memoryStorage();
    await seedCanvas(storage, 'canvas-inject', canvasDocumentKey);
    const frozen = [];
    const canvas = new SessionCanvas({
      provider: completedProvider(), storage, canvasId: 'canvas-inject', nodeKind,
      onFreezeSources: (nodeIds, at) => frozen.push({ nodeIds, at }),
    });
    await canvas.load();

    const composed = canvas.composeTurn('s1');
    const pendingNode = canvas.nodes().find((node) => node.data.stepKind === 'session-turn'
      && node.data.status === 'pending');
    ok('the first keystroke creates a real pending node before send',
      Boolean(composed) && pendingNode?.id === composed.nodeId && pendingNode.data.question === '',
      JSON.stringify({ composed, pending: pendingNode?.id }));

    const injected = canvas.connectNodes('mat1', composed.nodeId);
    ok('dragging a material into the pending turn creates a dotted injection',
      injected.ok && injected.edge.kind === 'injection' && injected.edge.stroke === 'dotted'
      && injected.edge.contextDepth === 'full',
      JSON.stringify(injected));
    ok('the injection enters the pending turn’s inject port',
      canvas.edges().find((edge) => edge.id === injected.edge.edgeId)?.targetHandle === 'inject');
    ok('the same injection is not drawn twice',
      canvas.connectNodes('mat1', composed.nodeId).reason === 'duplicate');

    const sending = canvas.sendTurn('s1', 'read this');
    ok('send freezes the sources the injection edges carry',
      frozen.length === 1 && frozen[0].nodeIds.join() === 'mat1',
      JSON.stringify(frozen));
    ok('send reuses the composed node id instead of replacing it',
      canvas.nodes().find((node) => node.id === composed.nodeId)?.data.turnId !== undefined,
      JSON.stringify(canvas.nodes().map((node) => [node.id, node.data.turnId])));
    await sending;
    await canvas.persist();

    const doc = await loadCanvasDocument(storage, 'canvas-inject');
    ok('the injection edge survives the send under the same target node id',
      doc?.edges.some((edge) => edge.kind === 'injection' && edge.target === composed.nodeId),
      JSON.stringify(doc?.edges));
    ok('the pending ref became a turn ref under the same node id',
      doc?.pendingTurns.length === 0 && doc.turns.some((turnRef) => turnRef.nodeId === composed.nodeId),
      JSON.stringify({ pending: doc?.pendingTurns, turns: doc?.turns }));
    canvas.dispose();
  }

  console.log('\nAn emptied composer drops its unused draft');
  {
    const storage = memoryStorage();
    const canvasId = 'canvas-draft';
    await seedCanvas(storage, canvasId, canvasDocumentKey);
    const canvas = new SessionCanvas({
      provider: completedProvider(), storage, canvasId, nodeKind,
    });
    await canvas.load();

    const first = canvas.composeTurn('s1');
    canvas.discardDraft('s1');
    ok('a draft with no drawn context is removed from the document',
      !canvas.nodes().some((node) => node.id === first.nodeId),
      JSON.stringify(canvas.nodes().map((node) => node.id)));

    const second = canvas.composeTurn('s1');
    ok('composing again starts a fresh draft', Boolean(second) && second.nodeId !== first.nodeId,
      JSON.stringify({ first: first.nodeId, second: second?.nodeId }));

    canvas.connectNodes('mat1', second.nodeId);
    canvas.discardDraft('s1');
    ok('a draft carrying an injection edge is kept for the person to send',
      canvas.nodes().some((node) => node.id === second.nodeId),
      JSON.stringify(canvas.nodes().map((node) => node.id)));

    await canvas.persist();
    const doc = await loadCanvasDocument(storage, canvasId);
    ok('only the kept draft remains persisted',
      doc?.pendingTurns.length === 1 && doc.pendingTurns[0].nodeId === second.nodeId
      && doc.edges.some((edge) => edge.target === second.nodeId),
      JSON.stringify({ pending: doc?.pendingTurns, edges: doc?.edges }));
    canvas.dispose();
  }

  console.log('\nA turn sent from the canvas can still source a reference');
  {
    const storage = memoryStorage();
    const canvasId = 'canvas-sent';
    // After the send the host names the turn, but the node the person drew
    // into keeps the composed (pending-prefixed) id. The document ref is the
    // only mapping from that id to the host turn id.
    await storage.set(canvasDocumentKey(canvasId), {
      schemaVersion: 1,
      canvasId,
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [{
        nodeId: 'session-turn:s1:pending-draft', frameId: 'frame-s1', sessionId: 's1',
        turnId: 'turn-1', index: 1,
      }],
      pendingTurns: [],
      edges: [],
    });
    const canvas = new SessionCanvas({
      provider: completedProvider(), storage, canvasId, nodeKind,
    });
    await canvas.load();
    const drawn = canvas.connectNodes('session-turn:s1:pending-draft', 'n1');
    ok('a completed turn whose node id outlived the send still draws a dotted reference',
      drawn.ok && drawn.edge.kind === 'reference' && drawn.edge.stroke === 'dotted'
      && drawn.edge.contextDepth === 'full',
      JSON.stringify(drawn));
    canvas.dispose();
  }

  console.log('\nA refused send removes the pending node and its edges');
  {
    const storage = memoryStorage();
    await seedCanvas(storage, 'canvas-refuse', canvasDocumentKey);
    const canvas = new SessionCanvas({
      provider: {
        provider: 'claude', capabilities: () => ({}),
        async read() { return snapshot(); },
        async *events() {},
        async send() { throw new Error('host refused'); },
        async releaseRuntime() {},
      },
      storage, canvasId: 'canvas-refuse', nodeKind,
    });
    await canvas.load();
    const composed = canvas.composeTurn('s1');
    canvas.connectNodes('mat1', composed.nodeId);
    await canvas.sendTurn('s1', 'will fail');
    await canvas.persist();
    const doc = await loadCanvasDocument(storage, 'canvas-refuse');
    ok('the failed pending node is gone from the document',
      !doc?.pendingTurns.some((turnRef) => turnRef.nodeId === composed.nodeId),
      JSON.stringify(doc?.pendingTurns));
    ok('no edge is left pointing at the removed node',
      !doc?.edges.some((edge) => edge.target === composed.nodeId),
      JSON.stringify(doc?.edges));
    canvas.dispose();
  }

  console.log('\nDeleting or unbinding never leaves a dangling edge');
  {
    const storage = memoryStorage();
    await seedCanvas(storage, 'canvas-dangle', canvasDocumentKey);
    const canvas = new SessionCanvas({
      provider: completedProvider(), storage, canvasId: 'canvas-dangle', nodeKind,
    });
    await canvas.load();
    canvas.connectNodes('session-turn:s1:turn-1', 'n1');
    canvas.composeTurn('s1');
    const pendingNode = canvas.nodes().find((node) => node.data.stepKind === 'session-turn'
      && node.data.status === 'pending');
    canvas.connectNodes('mat1', pendingNode.id);

    // The project canvas deletes n1 via its own store path.
    canvas.pruneDangling(new Set(['mat1']));
    ok('a deleted canvas node takes its edge with it',
      !canvas.edges().some((edge) => edge.source === 'session-turn:s1:turn-1' && edge.target === 'n1'),
      JSON.stringify(canvas.edges().map((edge) => [edge.source, edge.target])));

    ok('a frame endpoint is rejected through the controller too',
      canvas.connectNodes('native-frame', 'n1').reason === 'frame-endpoint'
      && canvas.connectNodes('n1', 'session-frame:s1').reason === 'frame-endpoint');

    await canvas.persist();
    await canvas.unbind('s1');
    const stored = await loadCanvasDocument(storage, 'canvas-dangle');
    ok('unbinding the frame removes every edge that touched its turns',
      stored?.edges.every((edge) => !edge.source.startsWith('session-turn:s1:')
        && !edge.target.startsWith('session-turn:s1:')),
      JSON.stringify(stored?.edges));
    ok('the session id parser splits only at the first colon',
      JSON.stringify(parseSessionTurnNodeId('session-turn:s1:turn:with:colons'))
      === JSON.stringify({ sessionId: 's1', turnId: 'turn:with:colons' }));
    canvas.dispose();
  }

  console.log('\nEdge selection and deletion ride the canvas document');
  {
    const storage = memoryStorage();
    await seedCanvas(storage, 'canvas-select', canvasDocumentKey);
    const canvas = new SessionCanvas({
      provider: completedProvider(), storage, canvasId: 'canvas-select', nodeKind,
    });
    await canvas.load();
    const created = canvas.connectNodes('session-turn:s1:turn-1', 'n1');
    canvas.applyEdgeChanges([{ type: 'select', id: created.edge.edgeId, selected: true }]);
    ok('a unified edge can be selected', canvas.selectedEdgeIds().join() === created.edge.edgeId);
    canvas.deleteSelectedEdges();
    ok('Delete removes the selected unified edge and nothing else',
      canvas.edges().length === 0 && canvas.selectedEdgeIds().length === 0,
      JSON.stringify(canvas.edges()));
    canvas.dispose();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

function nodeKind(nodeId) {
  if (nodeId === 'native-frame') return 'frame';
  if (nodeId === 'mat1' || nodeId === 'mat2') return 'material';
  return 'canvas-node';
}

function snapshot() {
  return {
    sessionId: 's1', provider: 'claude', cwd: '/work', title: 'edges',
    lease: 'owned', link: 'linked', status: 'idle', cursor: 20, runtime: 'live',
    capabilities: {},
    turns: [
      { turnId: 'turn-1', index: 1, status: 'completed', question: 'Q1', answer: 'A1' },
      { turnId: 'turn-2', index: 2, status: 'completed', question: 'Q2', answer: 'A2' },
    ],
  };
}

/** A host with two completed turns, ready to take a third. */
function completedProvider() {
  return {
    provider: 'claude',
    capabilities: () => ({}),
    async read() { return snapshot(); },
    async *events() {},
    async send() { return { turnId: 'turn-3' }; },
    async releaseRuntime() {},
  };
}

async function seedCanvas(storage, canvasId, keyOf) {
  await storage.set(keyOf(canvasId), {
    schemaVersion: 1,
    canvasId,
    frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
    turns: [
      { nodeId: 'session-turn:s1:turn-1', frameId: 'frame-s1', sessionId: 's1', turnId: 'turn-1', index: 1 },
      { nodeId: 'session-turn:s1:turn-2', frameId: 'frame-s1', sessionId: 's1', turnId: 'turn-2', index: 2 },
    ],
    pendingTurns: [],
    edges: [],
  });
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
