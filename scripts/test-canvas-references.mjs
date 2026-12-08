#!/usr/bin/env node
// Seam S1 (#25, #35): cross-boundary references and the bypass conversation.
//
// A reference is a session turn → canvas node edge. Its depth is fixed by the
// gesture: plain drag = full (the DSH turn sequence plus the source turn),
// Alt+drag = single (the source turn plus an upstream question trail).
// Ancestry comes from the DSH session, never from the project canvas's
// `walkUpAncestors`. A deeper full reference absorbs shallower ones; the
// covered reference stays visible but is marked "included" and left out of
// the payload. A bypass node expands one level only and never forwards its
// own references. Injecting a node whose upstream closure references the
// target session is a semantic cycle and is refused.
//
// Run: node scripts/test-canvas-references.mjs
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-references-'));
const bundle = join(tmp, 'client.mjs');
const STUBS = {
  attachments: 'export const attachmentFingerprint = (a) => `${a.name}|${a.size}|${a.content?.substring(0, 100)}`;',
};
try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/payload';
        export * from './lib/unified/canvas-document';
        export * from './lib/unified/contract';
        export * from './lib/unified/session-canvas';
        export * from './lib/unified/session-reference-resolver';
        export * from './lib/graph';
        export { buildContext } from './store/context-builder';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
    plugins: [{
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /\/attachments$/ }, (a) => ({ path: a.path.split('/').pop(), namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
      },
    }],
  });
  const mod = await import(pathToFileURL(bundle).href);
  const {
    SessionCanvas, compileTurnPayload, canvasDocumentKey,
    setSessionReferenceResolver, partitionContext, buildContext,
  } = mod;

  console.log('\nFull reference: the whole DSH turn sequence plus the source turn');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-full', ['s1'], canvasDocumentKey);
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-full' });
    await canvas.load();

    const drawn = canvas.connectNodes('session-turn:s1:t3', 'bypass-root');
    ok('a plain drag creates a full reference', drawn.ok && drawn.edge.contextDepth === 'full',
      JSON.stringify(drawn));
    const refs = canvas.referenceSourcesInto(['bypass-root']);
    ok('the reference resolves to one session source', refs.length === 1, JSON.stringify(refs));
    const source = refs[0]?.source;
    ok('the source depth is full', source?.depth === 'full', JSON.stringify(source));
    ok('the source names the DSH session and turn',
      source?.sessionId === 's1' && source?.label === 'Alpha' && source?.turnIndex === 3,
      JSON.stringify(source));
    ok('the turn chain is the DSH sequence, ancestors first and source last',
      JSON.stringify(source?.turns.map((turn) => [turn.turnId, turn.question, turn.answer]))
      === JSON.stringify([['t1', 'q1', 'a1'], ['t2', 'q2', 'a2'], ['t3', 'q3', 'a3']]),
      JSON.stringify(source?.turns));
    ok('a full reference carries no question-only trail', source?.trail === undefined,
      JSON.stringify(source?.trail));
    const payload = compileTurnPayload(refs.map((ref) => ref.source), 'go').payload;
    ok('the payload renders the full block without a trail',
      payload.includes('[Reference: Alpha · turn 3]\nQ: q1\nA: a1\nQ: q2\nA: a2\nQ: q3\nA: a3')
      && !payload.includes('Trail (upstream questions)'),
      JSON.stringify(payload));

    canvas.dispose();
  }

  console.log('\nSingle-turn reference: source turn plus a questions-only trail');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-single', ['s1'], canvasDocumentKey);
    // A tempting project answer for the target must never source a session
    // chain: ancestry is DSH's, not the canvas's.
    const canvas = new SessionCanvas({
      provider, storage, canvasId: 'canvas-single',
      resolveCanvasSource: (nodeId) => (nodeId === 'bypass-root'
        ? { kind: 'canvas-node', nodeId, title: 'Canvas trail', question: 'canvas q', answer: 'canvas a', trail: ['canvas ancestor'] }
        : undefined),
    });
    await canvas.load();

    const drawn = canvas.connectNodes('session-turn:s1:t3', 'bypass-root', { alt: true });
    ok('Alt creates a single-turn reference', drawn.ok && drawn.edge.contextDepth === undefined,
      JSON.stringify(drawn));
    const refs = canvas.referenceSourcesInto(['bypass-root']);
    const source = refs[0]?.source;
    ok('the source depth is single', source?.depth === 'single', JSON.stringify(source));
    ok('a single-turn source carries only the source turn',
      JSON.stringify(source?.turns.map((turn) => turn.turnId)) === JSON.stringify(['t3']),
      JSON.stringify(source?.turns));
    ok('the trail is the previous questions, questions only',
      JSON.stringify(source?.trail) === JSON.stringify(['q1', 'q2']),
      JSON.stringify(source?.trail));
    ok('the trail never carries an ancestor answer',
      !source?.trail?.some((question) => question.includes('a1') || question.includes('a2')),
      JSON.stringify(source?.trail));
    const payload = compileTurnPayload(refs.map((ref) => ref.source), 'go').payload;
    ok('the single block renders the trail then the source Q/A',
      payload.includes('[Reference: Alpha · turn 3]\nTrail (upstream questions): q1 → q2\nQ: q3\nA: a3'),
      JSON.stringify(payload));
    ok('the payload holds no ancestor answers and no canvas-derived trail',
      !payload.includes('A: a1') && !payload.includes('A: a2') && !payload.includes('canvas ancestor'),
      JSON.stringify(payload));

    canvas.dispose();
  }

  console.log('\nAbsorption: a covered reference stays visible but is marked included');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-absorb', ['s1'], canvasDocumentKey);
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-absorb' });
    await canvas.load();

    // Different target nodes, so the edge grammar keeps both edges: the
    // deeper full reference is drawn onto the bypass child, the shallower
    // single one onto its root. Both feed the child's mainline.
    const deep = canvas.connectNodes('session-turn:s1:t3', 'bypass-child');
    const shallow = canvas.connectNodes('session-turn:s1:t2', 'bypass-root', { alt: true });
    ok('both references can exist on one bypass chain', deep.ok && shallow.ok,
      JSON.stringify({ deep, shallow }));
    const refs = canvas.referenceSourcesInto(['bypass-root', 'bypass-child']);
    ok('both reference sources are visible to the context', refs.length === 2,
      JSON.stringify(refs.map((ref) => [ref.sourceNodeId, ref.depth])));
    const compilation = compileTurnPayload(refs.map((ref) => ref.source), 'go');
    ok('the shallower reference is omitted as already included',
      compilation.omitted.some((entry) => entry.sourceId === 'turn:s1:t2' && entry.reason === 'included'),
      JSON.stringify(compilation.omitted));
    ok('only the deeper full reference becomes a block',
      compilation.included.join() === 'turn:s1:t3',
      JSON.stringify(compilation.included));
    ok('the covered turn still appears exactly once in the payload',
      compilation.payload.split('Q: q2').length - 1 === 1,
      JSON.stringify(compilation.payload));

    canvas.dispose();
  }

  console.log('\nBypass conversation: a session reference reaches project generation');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-bypass', ['s1'], canvasDocumentKey);
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-bypass' });
    await canvas.load();
    canvas.connectNodes('session-turn:s1:t3', 'bypass-root');

    setSessionReferenceResolver((targetNodeIds) => canvas.referenceSourcesInto(targetNodeIds));
    const nodes = [
      thoughtNode('bypass-root', 'bypass question', 'bypass answer'),
      thoughtNode('bypass-child', 'follow up', 'follow up answer'),
    ];
    const edges = [projectEdge('bypass-root', 'bypass-child')];

    const part = partitionContext('bypass-child', nodes, edges);
    ok('a follow-up inherits the root reference as its own context',
      part.references.length === 1, JSON.stringify(part.references.map((ref) => (ref.kind === "canvas" ? ref.edge.id : ref.edgeId))));
    const ref = part.references[0];
    ok('the reference is the session variant, not a fabricated project node',
      ref?.kind === 'session' && ref.source === undefined,
      JSON.stringify({ kind: ref?.kind, hasSource: ref?.source !== undefined }));
    ok('the reference keeps its session facts',
      ref?.session?.sessionId === 's1' && ref.session.depth === 'full'
      && ref.session.turns.length === 3,
      JSON.stringify(ref?.session));
    ok('the reference is not marked included when it is the only one',
      ref?.included !== true, JSON.stringify(ref?.included));

    const built = buildContext('bypass-child', nodes, edges);
    ok('the generated prompt carries the DSH reference block',
      built.messages.some((message) => message.content.includes('[Reference: Alpha · turn 3]')),
      JSON.stringify(built.messages));
    ok('the block is the whole DSH chain, ancestor answers included',
      built.messages.some((message) => (
        message.content.includes('Q: q1\nA: a1')
        && message.content.includes('Q: q2\nA: a2')
        && message.content.includes('Q: q3\nA: a3')
      )),
      JSON.stringify(built.messages));
    ok('provenance marks it as a reference layer',
      built.sources.some((source) => source.layer === 'reference' && source.refSourceId === 'session-turn:s1:t3'),
      JSON.stringify(built.sources));

    setSessionReferenceResolver(null);
    canvas.dispose();
  }

  console.log('\nOne turn referenced from two mainline nodes renders exactly once');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-one-turn-twice', ['s1'], canvasDocumentKey);
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-one-turn-twice' });
    await canvas.load();
    // Caption: two full edges from the SAME turn into two mainline nodes.
    canvas.connectNodes('session-turn:s1:t3', 'bypass-root');
    canvas.connectNodes('session-turn:s1:t3', 'bypass-child');

    setSessionReferenceResolver((targetNodeIds) => canvas.referenceSourcesInto(targetNodeIds));
    const nodes = [
      thoughtNode('bypass-root', 'bypass question', 'bypass answer'),
      thoughtNode('bypass-child', 'follow up', 'follow up answer'),
    ];
    const edges = [projectEdge('bypass-root', 'bypass-child')];

    const part = partitionContext('bypass-child', nodes, edges);
    ok('both edges stay visible in the context tree', part.references.length === 2,
      JSON.stringify(part.references.map((ref) => (ref.kind === "canvas" ? ref.edge.id : ref.edgeId))));
    ok('exactly one occurrence is the rendered one',
      part.references.filter((ref) => ref.included !== true).length === 1,
      JSON.stringify(part.references.map((ref) => ref.included)));

    const built = buildContext('bypass-child', nodes, edges);
    const blocks = built.messages
      .map((message) => message.content.split('[Reference: Alpha · turn 3]').length - 1)
      .reduce((sum, count) => sum + count, 0);
    ok('the prompt carries the turn block once, not zero times', blocks === 1,
      JSON.stringify(built.messages));

    setSessionReferenceResolver(null);
    canvas.dispose();
  }

  console.log('\nThe deeper edge wins when one turn is referenced at both depths');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-one-turn-depths', ['s1'], canvasDocumentKey);
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-one-turn-depths' });
    await canvas.load();
    // The shallower edge is drawn first; the full one must still decide the
    // payload, and the shallow edge stays visible as included.
    canvas.connectNodes('session-turn:s1:t2', 'bypass-root', { alt: true });
    canvas.connectNodes('session-turn:s1:t2', 'bypass-child');

    setSessionReferenceResolver((targetNodeIds) => canvas.referenceSourcesInto(targetNodeIds));
    const nodes = [
      thoughtNode('bypass-root', 'bypass question', 'bypass answer'),
      thoughtNode('bypass-child', 'follow up', 'follow up answer'),
    ];
    const edges = [projectEdge('bypass-root', 'bypass-child')];

    const part = partitionContext('bypass-child', nodes, edges);
    const rendered = part.references.filter((ref) => ref.included !== true);
    ok('the full-depth edge is the rendered occurrence',
      rendered.length === 1 && rendered[0].session?.depth === 'full',
      JSON.stringify(part.references.map((ref) => [ref.session?.depth, ref.included])));

    const built = buildContext('bypass-child', nodes, edges);
    ok('the prompt carries the ancestor chain of the full reference',
      built.messages.some((message) => message.content.includes('Q: q1\nA: a1')),
      JSON.stringify(built.messages));

    setSessionReferenceResolver(null);
    canvas.dispose();
  }

  console.log('\nBypass conversation: one level of expansion, references never forwarded');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions, []);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-one-level', ['s1', 's2'], canvasDocumentKey);
    const canvas = new SessionCanvas({
      provider, storage, canvasId: 'canvas-one-level',
      resolveCanvasSource: (nodeId) => (nodeId === 'bypass-root'
        ? {
          kind: 'canvas-node', nodeId, title: 'Bypass root',
          question: 'bypass question', answer: 'bypass answer', trail: ['root question'],
        }
        : undefined),
    });
    await canvas.load();
    canvas.connectNodes('session-turn:s1:t3', 'bypass-root');

    // Staging the bypass node elsewhere expands the node itself: its own
    // Q/A and its structural question trail, never the reference it holds.
    await canvas.sendTurn('s2', 'use the bypass answer', { sourceIds: ['bypass-root'] });
    const payload = provider.lastPayload;
    ok('the staged block is the bypass node’s own Q/A plus its question trail',
      payload?.includes('[Reference: Bypass root]\nTrail (upstream questions): root question\nQ: bypass question\nA: bypass answer'),
      JSON.stringify(payload));
    ok('the bypass node’s own reference is not forwarded',
      !payload?.includes('[Reference: Alpha · turn 3]')
      && !payload?.includes('Q: q1') && !payload?.includes('A: a3'),
      JSON.stringify(payload));
    ok('a bypass answer never writes back into the referenced session',
      payload?.includes('Q: bypass question') === true
      && sessions.s1.turns.length === 3,
      JSON.stringify({ payload, turns: sessions.s1.turns.length }));

    canvas.dispose();
  }

  console.log('\nAbsorption across a bypass chain is visible but not replayed');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-chain-absorb', ['s1'], canvasDocumentKey);
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-chain-absorb' });
    await canvas.load();
    // Full #3 feeds the child; single #2 feeds the root. The child's mainline
    // contains both, so the single one is covered by the full one.
    canvas.connectNodes('session-turn:s1:t3', 'bypass-child');
    canvas.connectNodes('session-turn:s1:t2', 'bypass-root', { alt: true });

    setSessionReferenceResolver((targetNodeIds) => canvas.referenceSourcesInto(targetNodeIds));
    const nodes = [
      thoughtNode('bypass-root', 'root question', 'root answer'),
      thoughtNode('bypass-child', 'child question', 'child answer'),
    ];
    const edges = [projectEdge('bypass-root', 'bypass-child')];
    const part = partitionContext('bypass-child', nodes, edges);
    ok('both references stay in the context tree', part.references.length === 2,
      JSON.stringify(part.references.map((ref) => ref.session?.turnIndex)));
    ok('the covered single reference is marked included',
      part.references.filter((ref) => ref.included === true).length === 1
      && part.references.find((ref) => ref.included)?.session?.turnIndex === 2,
      JSON.stringify(part.references.map((ref) => [ref.session?.turnIndex, ref.included])));
    const built = buildContext('bypass-child', nodes, edges);
    const referenceBlocks = built.messages.filter((message) => (
      typeof message.content === 'string' && message.content.startsWith('[Reference:')
    ));
    ok('the prompt renders only the covering block', referenceBlocks.length === 1,
      JSON.stringify(referenceBlocks));
    ok('the included reference contributes no second copy of its turn',
      built.messages.filter((message) => (
        typeof message.content === 'string' && message.content.includes('Q: q2')
      )).length === 1,
      JSON.stringify(built.messages));

    setSessionReferenceResolver(null);
    canvas.dispose();
  }

  console.log('\nSemantic cycle: a node derived from the target session cannot be injected back');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-cycle', ['s1'], canvasDocumentKey);
    const canvas = new SessionCanvas({
      provider, storage, canvasId: 'canvas-cycle',
      // The project canvas owns the structural closure; the test states it
      // directly so the grammar's cycle check is what is under test.
      upstreamOf: (nodeId) => {
        if (nodeId === 'bypass-child') return ['bypass-child', 'bypass-root'];
        if (nodeId === 'plain-node') return ['plain-node', 'material-1'];
        return [nodeId];
      },
    });
    await canvas.load();
    canvas.connectNodes('session-turn:s1:t1', 'bypass-root');

    const pending = canvas.composeTurn('s1');
    const selfCycle = canvas.connectNodes('bypass-root', pending.nodeId);
    ok('a node the session itself references is refused as a semantic cycle',
      !selfCycle.ok && selfCycle.reason === 'semantic-cycle', JSON.stringify(selfCycle));
    const ancestorCycle = canvas.connectNodes('bypass-child', pending.nodeId);
    ok('a descendant whose upstream closure references the session is refused too',
      !ancestorCycle.ok && ancestorCycle.reason === 'semantic-cycle',
      JSON.stringify(ancestorCycle));
    const materialOnly = canvas.connectNodes('plain-node', pending.nodeId);
    ok('a node whose closure holds only materials is an ordinary injection',
      materialOnly.ok && materialOnly.edge.kind === 'injection', JSON.stringify(materialOnly));
    ok('the refusal leaves the pending turn’s edges untouched',
      canvas.edges().filter((edge) => edge.target === pending.nodeId).length === 1,
      JSON.stringify(canvas.edges().map((edge) => [edge.source, edge.target])));

    canvas.dispose();
  }

  console.log('\nDirect turn injection: another session’s turn into this pending turn');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-direct', ['s1', 's2'], canvasDocumentKey);
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-direct' });
    await canvas.load();

    const pending = canvas.composeTurn('s1');
    const sameSession = canvas.connectNodes('session-turn:s1:t1', pending.nodeId);
    ok('a turn cannot be injected into its own session',
      !sameSession.ok && sameSession.reason === 'same-mechanism', JSON.stringify(sameSession));

    const crossSession = canvas.connectNodes('session-turn:s2:u1', pending.nodeId);
    ok('another session’s completed turn can be injected directly',
      crossSession.ok && crossSession.edge.kind === 'injection'
      && crossSession.edge.stroke === 'dotted'
      && crossSession.edge.contextDepth === 'full',
      JSON.stringify(crossSession));

    await canvas.sendTurn('s1', 'use the other session');
    ok('the payload carries the other session’s full turn',
      provider.lastPayload?.includes('[Reference: Beta · turn 1]\nQ: b1\nA: c1'),
      JSON.stringify(provider.lastPayload));
    ok('the payload never replays the target session’s own history',
      !provider.lastPayload?.includes('Q: q1')
      && !provider.lastPayload?.includes('A: a1'),
      JSON.stringify(provider.lastPayload));

    canvas.dispose();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

function sessionFixtures() {
  return {
    s1: {
      sessionId: 's1', provider: 'claude', cwd: '/work', title: 'Alpha',
      lease: 'owned', link: 'linked', status: 'idle', cursor: 30, runtime: 'live',
      capabilities: {},
      turns: [
        { turnId: 't1', index: 1, status: 'completed', question: 'q1', answer: 'a1' },
        { turnId: 't2', index: 2, status: 'completed', question: 'q2', answer: 'a2' },
        { turnId: 't3', index: 3, status: 'completed', question: 'q3', answer: 'a3' },
      ],
    },
    s2: {
      sessionId: 's2', provider: 'claude', cwd: '/other', title: 'Beta',
      lease: 'owned', link: 'linked', status: 'idle', cursor: 10, runtime: 'live',
      capabilities: {},
      turns: [
        { turnId: 'u1', index: 1, status: 'completed', question: 'b1', answer: 'c1' },
      ],
    },
  };
}

function fixtureProvider(sessions, sends = []) {
  const provider = {
    provider: 'claude',
    capabilities: () => ({}),
    lastPayload: undefined,
    async read(sessionId) { return sessions[sessionId]; },
    async *events() {},
    async send(sessionId, input) {
      sends.push({ sessionId, input });
      provider.lastPayload = input.payload;
      return { turnId: `sent-${sends.length}` };
    },
    async releaseRuntime() {},
  };
  return provider;
}

function thoughtNode(id, question, response) {
  return {
    id,
    type: 'thought',
    position: { x: 0, y: 0 },
    data: {
      question,
      response,
      responses: response ? [response] : [],
      responseIndex: response ? 0 : -1,
      isCollapsed: false,
      isEditing: false,
      isEditingResponse: false,
      isLoading: false,
      attachments: [],
      highlights: [],
      highlightMode: 'tag',
    },
  };
}

function projectEdge(source, target) {
  return { id: `edge-${source}-${target}`, source, target, data: {} };
}

async function seedFrames(storage, canvasId, sessionIds, keyOf) {
  await storage.set(keyOf(canvasId), {
    schemaVersion: 1,
    canvasId,
    frames: sessionIds.map((sessionId, index) => ({
      frameId: `frame-${sessionId}`,
      sessionId,
      position: { x: index * 700, y: 0 },
      collapsed: false,
    })),
    turns: [],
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
