#!/usr/bin/env node
// Seam S1 (#25, #34): the turn payload compiler, its golden blocks, source
// eligibility, dedupe, determinism, sensitive paths, and the frozen source
// references the canvas persists with a send.
//
// The payload rules are ADR 0007: one user string, an optional one-line
// header, staged cross-boundary blocks in a fixed order, `[Question]`, then
// the question verbatim. No staged items means the question alone — no
// header, no marker.
//
// Run: node scripts/test-canvas-payload.mjs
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-payload-'));
const bundle = join(tmp, 'client.mjs');
try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/payload';
        export * from './lib/unified/canvas-document';
        export * from './lib/unified/contract';
        export * from './lib/unified/session-canvas';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  });
  const mod = await import(pathToFileURL(bundle).href);
  const {
    compileTurnPayload, TURN_PAYLOAD_HEADER, isSensitivePath,
    SessionCanvas, SessionError, canvasDocumentKey, loadCanvasDocument,
    emptyCanvasDocument, parseCanvasDocument, frozenSourcesOf, replaceFrozenSources,
    replaceStagedSources, removePendingTurnRef, stagedSourcesOf,
    unbindSession,
  } = mod;

  console.log('\nNo staged items: the payload is the question, verbatim');
  {
    const question = 'Explain the difference.';
    const result = compileTurnPayload([], question);
    ok('the payload is exactly the question', result.payload === question, JSON.stringify(result.payload));
    ok('there is no header or [Question] marker',
      !result.payload.includes('Agent session context') && !result.payload.includes('[Question]'),
      JSON.stringify(result.payload));
    ok('the estimate counts no context items',
      result.estimate.items === 0 && result.estimate.context === 0,
      JSON.stringify(result.estimate));
  }

  console.log('\nStaged items: header, fixed layer order, blocks, [Question]');
  {
    const sources = [
      {
        kind: 'canvas-node', sourceId: 'node:answer', order: 2, nodeId: 'answer',
        title: 'Canvas thinking', question: 'canvas question', answer: 'canvas answer',
        trail: ['root question'],
      },
      {
        kind: 'session-turn', sourceId: 'turn:alpha:2', order: 1, sessionId: 'alpha',
        label: 'Alpha', turnIndex: 2, depth: 'full', status: 'completed',
        turns: [
          { turnId: 't1', question: 'first question', answer: 'first answer' },
          { turnId: 't2', question: 'second question', answer: 'second answer' },
        ],
      },
      { kind: 'file', sourceId: 'file:/home/me/notes.txt', order: 3, name: 'notes.txt', path: '/home/me/notes.txt' },
      { kind: 'link', sourceId: 'link:node:page', order: 2, nodeId: 'page', url: 'https://example.com/page', capturedAt: '2026-01-02T10:00:00.000Z', text: 'page body' },
      { kind: 'note', sourceId: 'note:node:note', order: 1, nodeId: 'note', text: 'note body' },
    ];
    const result = compileTurnPayload(sources, 'what should I do?');
    const expected = [
      TURN_PAYLOAD_HEADER,
      '',
      '[Note]',
      'note body',
      '',
      '[Link snapshot: https://example.com/page @ 2026-01-02]',
      'page body',
      '',
      '[File: notes.txt]',
      '@/home/me/notes.txt',
      '',
      '[Reference: Alpha · turn 2]',
      'Q: first question',
      'A: first answer',
      'Q: second question',
      'A: second answer',
      '',
      '[Reference: Canvas thinking]',
      'Trail (upstream questions): root question',
      'Q: canvas question',
      'A: canvas answer',
      '',
      '[Question]',
      'what should I do?',
    ].join('\n');
    ok('the golden payload matches the ADR grammar exactly', result.payload === expected,
      JSON.stringify({ actual: result.payload, expected }));
    ok('materials render before references regardless of input order',
      result.included.join() === 'note:node:note,link:node:page,file:/home/me/notes.txt,turn:alpha:2,node:answer',
      JSON.stringify(result.included));
    ok('the header appears once, at the top', result.payload.split(TURN_PAYLOAD_HEADER).length === 2);
    ok('an empty title falls back to Session', compileTurnPayload([
      { kind: 'session-turn', sourceId: 'turn:s:1', order: 1, sessionId: 's', label: '   ', turnIndex: 1,
        depth: 'single', status: 'completed', turns: [{ turnId: 't1', question: 'q', answer: 'a' }] },
    ], 'go').payload.includes('[Reference: Session · turn 1]'));
  }

  console.log('\nBlock grammar: single-turn trail, notes, files, links');
  {
    const single = compileTurnPayload([
      { kind: 'session-turn', sourceId: 'turn:beta:3', order: 1, sessionId: 'beta', label: 'Beta',
        turnIndex: 3, depth: 'single', status: 'completed',
        turns: [{ turnId: 't3', question: 'source q', answer: 'source a' }],
        trail: ['q1', 'q2'] },
    ], 'go').payload;
    ok('a single-turn reference carries the question trail, then the source Q/A',
      single.includes('[Reference: Beta · turn 3]\nTrail (upstream questions): q1 → q2\nQ: source q\nA: source a'),
      JSON.stringify(single));
    ok('a full turn block carries no timestamp', !/\d{4}-\d{2}-\d{2}/.test(single), JSON.stringify(single));
    const link = compileTurnPayload([
      { kind: 'link', sourceId: 'link:n:l', order: 1, nodeId: 'l', url: 'https://example.com', capturedAt: '2026-03-04T00:00:00Z', text: 'body' },
    ], 'q').payload;
    ok('a link snapshot keeps its capture date', link.includes('[Link snapshot: https://example.com @ 2026-03-04]'), JSON.stringify(link));
  }

  console.log('\nSource eligibility: completed only, archived skipped, order stable');
  {
    const mixed = compileTurnPayload([
      { kind: 'session-turn', sourceId: 'turn:s:1', order: 1, sessionId: 's', turnIndex: 1, depth: 'full',
        status: 'running', turns: [{ turnId: 't1', question: 'running', answer: '...' }] },
      { kind: 'session-turn', sourceId: 'turn:s:2', order: 2, sessionId: 's', turnIndex: 2, depth: 'full',
        status: 'failed', turns: [{ turnId: 't2', question: 'failed', answer: '...' }] },
      { kind: 'note', sourceId: 'note:archived', order: 3, nodeId: 'archived', text: 'archived note', archived: true },
      { kind: 'session-turn', sourceId: 'turn:s:4', order: 4, sessionId: 's', turnIndex: 4, depth: 'full',
        status: 'completed',
        turns: [
          { turnId: 't3', question: 'archived ancestor', answer: 'old', archived: true },
          { turnId: 't4', question: 'kept', answer: 'yes' },
        ] },
    ], 'q');
    ok('running and failed turns never enter the payload',
      !mixed.payload.includes('running') && !mixed.payload.includes('failed'),
      JSON.stringify(mixed.payload));
    ok('an archived source is refused', !mixed.payload.includes('archived note'), JSON.stringify(mixed.payload));
    ok('an archived ancestor is skipped but the chain continues',
      !mixed.payload.includes('archived ancestor') && mixed.payload.includes('Q: kept'),
      JSON.stringify(mixed.payload));
    ok('omissions name their reason',
      mixed.omitted.some((entry) => entry.sourceId === 'turn:s:1' && entry.reason === 'not-completed')
      && mixed.omitted.some((entry) => entry.sourceId === 'note:archived' && entry.reason === 'archived'),
      JSON.stringify(mixed.omitted));
    const stale = compileTurnPayload([{
      kind: 'session-turn', sourceId: 'turn:s:9', order: 1, sessionId: 's', turnIndex: 9,
      depth: 'full', status: 'completed',
      turns: [{ turnId: 't9', question: 'stale question', answer: 'stale answer', fileStateStale: true }],
    }], 'q');
    ok('a file-state stale answer enters verbatim, never rewritten',
      stale.payload.includes('Q: stale question') && stale.payload.includes('A: stale answer'),
      JSON.stringify(stale.payload));
  }

  console.log('\nDedupe: a turn appears once; a full reference absorbs shallower ones');
  {
    const result = compileTurnPayload([
      { kind: 'session-turn', sourceId: 'turn:s:3', order: 2, sessionId: 's', label: 'S', turnIndex: 3,
        depth: 'full', status: 'completed',
        turns: [
          { turnId: 't2', question: 'two', answer: '2' },
          { turnId: 't3', question: 'three', answer: '3' },
        ] },
      { kind: 'session-turn', sourceId: 'turn:s:2', order: 1, sessionId: 's', label: 'S', turnIndex: 2,
        depth: 'single', status: 'completed',
        turns: [{ turnId: 't2', question: 'two', answer: '2' }] },
      { kind: 'note', sourceId: 'note:a', order: 1, nodeId: 'a', text: 'same note' },
      { kind: 'note', sourceId: 'note:b', order: 2, nodeId: 'b', text: 'same note' },
      { kind: 'file', sourceId: 'file:/a/x.txt', order: 1, name: 'x.txt', path: '/a/x.txt' },
      { kind: 'file', sourceId: 'file:/a/x.txt', order: 2, name: 'x.txt', path: '/a/x.txt' },
      { kind: 'file', sourceId: 'file:one', order: 3, name: 'one.txt', path: '/a/one.txt', fingerprint: 'same|1|head' },
      { kind: 'file', sourceId: 'file:two', order: 4, name: 'two.txt', path: '/a/two.txt', fingerprint: 'same|1|head' },
      { kind: 'link', sourceId: 'link:a', order: 5, nodeId: 'la', url: 'https://a.example', capturedAt: '2026-01-01T00:00:00Z', text: 'same page' },
      { kind: 'link', sourceId: 'link:b', order: 6, nodeId: 'lb', url: 'https://b.example', capturedAt: '2026-02-02T00:00:00Z', text: 'same page' },
    ], 'q');
    const occurrences = (needle) => result.payload.split(needle).length - 1;
    ok('the absorbed single-turn block is omitted', occurrences('Q: two') === 1, JSON.stringify(result.payload));
    ok('the full block still renders its own turn', occurrences('Q: three') === 1, JSON.stringify(result.payload));
    ok('identical notes dedupe by content', occurrences('[Note]\nsame note') === 1, JSON.stringify(result.payload));
    ok('identical files dedupe by path', occurrences('[File: x.txt]') === 1, JSON.stringify(result.payload));
    ok('file attachments dedupe by fingerprint', occurrences('[File: one.txt]') + occurrences('[File: two.txt]') === 1,
      JSON.stringify(result.payload));
    ok('link snapshots dedupe by content hash', occurrences('[Link snapshot:') === 1,
      JSON.stringify(result.payload));
  }

  console.log('\nDeterminism: the same staged items always compile to the same string');
  {
    const sources = [
      { kind: 'note', sourceId: 'note:b', order: 2, nodeId: 'b', text: 'second' },
      { kind: 'note', sourceId: 'note:a', order: 1, nodeId: 'a', text: 'first' },
      { kind: 'link', sourceId: 'link:z', order: 3, nodeId: 'z', url: 'https://z.example', capturedAt: '2026-01-01T00:00:00Z', text: 'z' },
    ];
    const first = compileTurnPayload(sources, 'question').payload;
    const shuffled = compileTurnPayload([...sources].reverse(), 'question').payload;
    const reloaded = compileTurnPayload(JSON.parse(JSON.stringify(sources)), 'question').payload;
    ok('input array order does not change the payload', first === shuffled, JSON.stringify({ first, shuffled }));
    ok('a JSON round trip (reload) does not change the payload', first === reloaded, JSON.stringify({ first, reloaded }));
    ok('the question stays last and verbatim',
      first.endsWith('[Question]\nquestion')
      && first.includes('[Note]\nfirst') && first.includes('[Note]\nsecond')
      && first.indexOf('first') < first.indexOf('second'),
      JSON.stringify(first));
  }

  console.log('\nSensitive paths: path-based warning, pointers never block');
  {
    ok('.env is sensitive', isSensitivePath('/work/.env') && isSensitivePath('/work/.env.local'));
    ok('.ssh and private keys are sensitive',
      isSensitivePath('/home/me/.ssh/id_rsa') && isSensitivePath('/certs/server.pem') && isSensitivePath('/keys/id_ed25519'));
    ok('credentials files are sensitive', isSensitivePath('/work/credentials.json') && isSensitivePath('/home/me/.aws/credentials'));
    ok('.npmrc is sensitive', isSensitivePath('/home/me/.npmrc'));
    ok('ordinary files are not sensitive', !isSensitivePath('/work/src/index.ts') && !isSensitivePath('/work/notes.md'));
    const result = compileTurnPayload([
      { kind: 'file', sourceId: 'file:/work/.env', order: 1, name: '.env', path: '/work/.env' },
    ], 'q');
    ok('a sensitive path is reported on the source', result.sensitivePaths.some((hit) => hit.path === '/work/.env'),
      JSON.stringify(result.sensitivePaths));
    ok('a bare @path warning does not block', result.requiresConfirmation === false, JSON.stringify(result));
    ok('the pointer still enters the payload', result.payload.includes('@/work/.env'), JSON.stringify(result.payload));
    // A non-pointer file would carry bytes, so the same hit asks for one
    // confirmation per turn. No producer sends one today (ADR 0007).
    const embedded = compileTurnPayload([
      { kind: 'file', sourceId: 'file:/work/.env', order: 1, name: '.env', path: '/work/.env', pointer: false },
    ], 'q');
    ok('a non-pointer sensitive file requires confirmation', embedded.requiresConfirmation === true,
      JSON.stringify(embedded));
  }

  console.log('\nEstimate: context N · question M · K items, no truncation');
  {
    const sources = [
      { kind: 'note', sourceId: 'note:long', order: 1, nodeId: 'n', text: 'x'.repeat(4000) },
    ];
    const question = 'A question';
    const result = compileTurnPayload(sources, question);
    ok('the estimate counts included items', result.estimate.items === 1, JSON.stringify(result.estimate));
    ok('the question is counted separately', result.estimate.question > 0, JSON.stringify(result.estimate));
    ok('the context is estimated, not truncated',
      result.payload.includes('x'.repeat(4000)) && result.estimate.context > 0,
      JSON.stringify({ length: result.payload.length, estimate: result.estimate }));
  }

  console.log('\nNo image content block in v1');
  {
    const result = compileTurnPayload([
      { kind: 'note', sourceId: 'note:img', order: 1, nodeId: 'img', text: 'image below', images: ['data:image/png;base64,AAAA'] },
    ], 'q');
    ok('the payload is plain text and carries no image data', !result.payload.includes('base64') && typeof result.payload === 'string');
  }

  console.log('\nFrozen source refs persist beside pending/turn refs and survive a bind');
  {
    let doc = emptyCanvasDocument('canvas-frozen');
    doc.frames = [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }];
    const refs = [
      { turnNodeId: 'session-turn:s1:pending-1', frameId: 'session-frame:s1', sessionId: 's1',
        frozenAt: '2026-01-01T00:00:00.000Z', order: 0, sourceKind: 'session-turn', sourceId: 'turn:s2:1',
        sourceSessionId: 's2', sourceTurnId: 't1' },
      { turnNodeId: 'session-turn:s1:pending-1', frameId: 'session-frame:s1', sessionId: 's1',
        frozenAt: '2026-01-01T00:00:00.000Z', order: 1, sourceKind: 'file', sourceId: 'file:/work/notes.md',
        sourceNodeId: undefined },
    ];
    doc = replaceFrozenSources(doc, 'session-turn:s1:pending-1', refs);
    const back = await Promise.resolve(parseCanvasDocument(JSON.parse(JSON.stringify(doc))));
    ok('frozen refs survive a document round trip',
      back && frozenSourcesOf(back, 'session-turn:s1:pending-1').length === 2,
      JSON.stringify(back?.frozenSources));
    ok('a frozen ref keeps kind, identity and time',
      back.frozenSources[0].sourceKind === 'session-turn'
      && back.frozenSources[0].sourceSessionId === 's2'
      && back.frozenSources[0].sourceTurnId === 't1'
      && back.frozenSources[0].frozenAt === '2026-01-01T00:00:00.000Z',
      JSON.stringify(back.frozenSources[0]));
    ok('unbinding the target session drops its frozen refs',
      unbindSession(back, 's1').frozenSources.length === 0,
      JSON.stringify(unbindSession(back, 's1').frozenSources));
  }

  console.log('\nExplicit staged refs sit beside the pending ref, not inside it');
  {
    let doc = emptyCanvasDocument('canvas-staged');
    doc.frames = [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }];
    const pendingId = 'session-turn:s1:pending-1';
    doc = replaceStagedSources(doc, pendingId, [{
      turnNodeId: pendingId, sessionId: 's1', kind: 'file', sourceId: 'file:/work/notes.md',
      order: 0, path: '/work/notes.md', name: 'notes.md',
    }]);
    const back = parseCanvasDocument(JSON.parse(JSON.stringify(doc)));
    ok('a staged ref survives a document round trip',
      back !== null && stagedSourcesOf(back, pendingId).length === 1
      && stagedSourcesOf(back, pendingId)[0].path === '/work/notes.md',
      JSON.stringify(back?.stagedSources));
    ok('a pending ref carries no staged field', back.pendingTurns.every((turn) => !('staged' in turn)),
      JSON.stringify(back.pendingTurns));
    ok('unbinding the target session drops its staged refs',
      unbindSession(back, 's1').stagedSources.length === 0,
      JSON.stringify(unbindSession(back, 's1').stagedSources));
    ok('discarding the pending turn drops its staged refs',
      removePendingTurnRef(doc, pendingId).stagedSources.length === 0,
      JSON.stringify(removePendingTurnRef(doc, pendingId).stagedSources));
  }

  console.log('\nA send compiles the payload, freezes sources and passes it to the host');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-send-payload'), {
      schemaVersion: 1, canvasId: 'canvas-send-payload',
      frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [], pendingTurns: [],
    });
    const sends = [];
    const frozen = [];
    const provider = {
      provider: 'claude',
      capabilities: () => ({}),
      async read() {
        return {
          sessionId: 's1', provider: 'claude', lease: 'owned', link: 'linked',
          status: 'idle', cursor: 0, capabilities: {}, turns: [],
        };
      },
      async *events() {},
      async send(sessionId, input) { sends.push({ sessionId, input }); return { turnId: 'turn-1' }; },
      async releaseRuntime() {},
    };
    const canvas = new SessionCanvas({
      provider,
      storage,
      canvasId: 'canvas-send-payload',
      resolveCanvasSource: (nodeId) => (nodeId === 'n-note'
        ? { kind: 'note', nodeId, text: 'staged note' }
        : undefined),
      onFreezeSources: (nodeIds, at) => frozen.push({ nodeIds, at }),
    });
    await canvas.load();
    await canvas.sendTurn('s1', 'use it', { sourceIds: ['n-note'] });
    const doc = await loadCanvasDocument(storage, 'canvas-send-payload');
    const pendingNode = doc?.turns.find((turn) => turn.turnId === 'turn-1');
    ok('the host receives the staged payload, not the bare question',
      sends.length === 1 && sends[0].input.payload.includes('[Note]\nstaged note')
      && sends[0].input.payload.endsWith('[Question]\nuse it'),
      JSON.stringify(sends[0]?.input));
    ok('the question field stays the bare question', sends[0].input.question === 'use it', JSON.stringify(sends[0]?.input));
    ok('the source is frozen at submit time', frozen.length === 1 && frozen[0].nodeIds.join() === 'n-note',
      JSON.stringify(frozen));
    ok('frozen source refs are persisted beside the turn ref',
      pendingNode !== undefined && frozenSourcesOf(doc, pendingNode.nodeId).length === 1
      && frozenSourcesOf(doc, pendingNode.nodeId)[0].frozenAt === frozen[0].at,
      JSON.stringify({ pendingNode, frozen: doc?.frozenSources }));
    await canvas.sendTurn('s1', 'nothing staged');
    ok('a send with no items passes the question as the payload',
      sends[1].input.payload === 'nothing staged', JSON.stringify(sends[1]?.input));
    canvas.dispose();
  }

  console.log('\nA send freezes only the sources that entered the payload');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-freeze-set'), {
      schemaVersion: 1, canvasId: 'canvas-freeze-set',
      frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [], pendingTurns: [],
    });
    const sends = [];
    const frozen = [];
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
      canvasId: 'canvas-freeze-set',
      resolveCanvasSource: (id) => ({
        kind: 'note',
        nodeId: id,
        text: id === 'n-archived' ? 'old note' : 'live note',
        archived: id === 'n-archived',
      }),
      onFreezeSources: (nodeIds, at) => frozen.push({ nodeIds, at }),
    });
    await canvas.load();
    await canvas.sendTurn('s1', 'q', { sourceIds: ['n-archived', 'n-live'] });
    const doc = await loadCanvasDocument(storage, 'canvas-freeze-set');
    const pendingNode = doc?.turns.find((turn) => turn.turnId === 'turn-1');
    ok('the payload omits the archived source',
      sends[0]?.payload.includes('[Note]\nlive note')
      && sends[0].payload.includes('old note') === false,
      JSON.stringify(sends[0]));
    ok('a refused source is not frozen by node id',
      frozen.length === 1 && frozen[0].nodeIds.join() === 'n-live',
      JSON.stringify(frozen));
    ok('a refused source gets no frozen ref',
      pendingNode !== undefined
      && frozenSourcesOf(doc, pendingNode.nodeId).length === 1
      && frozenSourcesOf(doc, pendingNode.nodeId)[0].sourceId === 'note:n-live',
      JSON.stringify({ pendingNode, frozen: doc?.frozenSources }));
    canvas.dispose();
  }

  console.log('\nA resumed send re-derives the payload from the frozen refs, never the live staged items');
  {
    const storage = memoryStorage();
    const nodeId = 'session-turn:s1:pending-resume';
    await storage.set(canvasDocumentKey('canvas-resume-payload'), {
      schemaVersion: 1, canvasId: 'canvas-resume-payload',
      frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
      pendingTurns: [{
        nodeId, frameId: 'session-frame:s1', sessionId: 's1', turnId: 'pending-resume',
        index: 1, question: 'resume me', submittedAt: '2026-01-01T00:00:00.000Z',
      }],
      // A source drawn after the freeze must not sneak into the retried
      // payload: the frozen set is the set the turn was submitted with.
      edges: [{
        edgeId: 'edge-late', source: 'n-late', target: nodeId, stroke: 'dotted', kind: 'injection',
      }],
      frozenSources: [{
        turnNodeId: nodeId, frameId: 'session-frame:s1', sessionId: 's1',
        frozenAt: '2026-01-01T00:00:00.000Z', order: 0, sourceKind: 'note', sourceId: 'note:frozen',
        sourceNodeId: 'n-frozen',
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
      canvasId: 'canvas-resume-payload',
      resolveCanvasSource: (id) => ({
        kind: 'note',
        nodeId: id,
        text: id === 'n-frozen' ? 'frozen note' : 'late note',
      }),
    });
    await canvas.load();
    ok('the resumed send carries only the frozen note',
      sends.length === 1 && sends[0].payload.includes('frozen note')
      && sends[0].payload.includes('late note') === false,
      JSON.stringify(sends[0]?.payload));
    canvas.dispose();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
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
