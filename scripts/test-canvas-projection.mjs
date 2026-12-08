#!/usr/bin/env node
// Seam S1 (#25, #29): the canvas projection and the canvas document, run
// against an in-memory SessionProvider. These prove the client-side rules the
// ticket owns — reconcile by (sessionId, turnId), monotonic revisions,
// unavailable placeholders, tombstone/unregistered retention, derived frame
// bounds, collapse persistence, the IndexedDB document boundary, and the
// new-session dialog (create / reconfigure / rebind / cancel).
//
// No host, no model, no bridge: the projection consumes the same
// SessionSnapshot / ClientEvent values a host would hand it.
//
// Run: node scripts/test-canvas-projection.mjs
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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const tmp = mkdtempSync(join(tmpdir(), 'tdag-projection-'));
const bundle = join(tmp, 'client.mjs');
try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/contract';
        export * from './lib/unified/projection';
        export * from './lib/unified/usage';
        export * from './lib/unified/canvas-document';
        export * from './lib/unified/new-session';
        export * from './lib/unified/session-canvas';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  });
  const mod = await import(pathToFileURL(bundle).href);
  const {
    SessionProjection, deriveFrameBounds, FRAME_PADDING, FRAME_HEADER_HEIGHT,
    emptyCanvasDocument, parseCanvasDocument, canvasDocumentKey,
    loadCanvasDocument, saveCanvasDocument, cleanupLegacyCanvasStorage,
    addFrame, rebindSession, setFrameCollapsed, turnRefsOf,
    RUNNERS, initialNewSessionState, updateNewSessionDraft, submitNewSession,
    createFrameForSession, reconfigureBlankFrame, cancelEmptyFrame,
    SessionCanvas, FRAME_MIN_WIDTH, SESSION_TURN_WIDTH, SESSION_TURN_HEIGHT,
    SESSION_COMPOSER_HEIGHT, SessionError,
    frameUsageHeader, compactionsForTurn,
  } = mod;

  const snapshot = (over = {}) => ({
    sessionId: 's1', provider: 'claude', cwd: '/work', title: 'Work',
    lease: 'owned', link: 'linked', status: 'idle', cursor: 10,
    capabilities: {}, turns: [], ...over,
  });
  const turn = (n, over = {}) => ({
    turnId: `turn-${n}`, index: n, status: 'completed',
    question: `Q${n}`, answer: `A${n}`, ...over,
  });

  console.log('A snapshot projects one frame and its ordered turn chain');
  {
    const p = new SessionProjection();
    const frame = p.applySnapshot(snapshot({ turns: [turn(2), turn(1)] }));
    ok('one session becomes one frame', p.frames().length === 1 && frame.sessionId === 's1', JSON.stringify(p.frames()));
    ok('the frame carries provider, cwd, title and status', frame.provider === 'claude' && frame.cwd === '/work' && frame.title === 'Work' && frame.status === 'idle', JSON.stringify(frame));
    ok('turns are ordered by index, not arrival', same(frame.turns.map((t) => t.turnId), ['turn-1', 'turn-2']), JSON.stringify(frame.turns.map((t) => t.turnId)));
    ok('each turn keeps its question and answer', frame.turns[0].question === 'Q1' && frame.turns[1].answer === 'A2', JSON.stringify(frame.turns));
    ok('the cursor is the snapshot cursor', frame.cursor === 10, String(frame.cursor));
  }

  console.log('\nReconcile: DSH appends, the canvas never deletes');
  {
    const p = new SessionProjection();
    p.applySnapshot(snapshot({ cursor: 10, turns: [turn(1)] }));
    p.applySnapshot(snapshot({ cursor: 20, turns: [turn(1), turn(2)] }));
    let frame = p.frame('s1');
    ok('a turn DSH added is appended to the frame', frame.turns.length === 2 && frame.turns[1].turnId === 'turn-2', JSON.stringify(frame.turns.map((t) => t.turnId)));
    p.applySnapshot(snapshot({ cursor: 30, turns: [turn(1)] }));
    frame = p.frame('s1');
    ok('a turn DSH no longer has becomes unavailable, not deleted', frame.turns.length === 2 && frame.turns[1].status === 'unavailable', JSON.stringify(frame.turns.map((t) => [t.turnId, t.status])));
    ok('the unavailable placeholder keeps its last projection', frame.turns[1].question === 'Q2' && frame.turns[1].answer === 'A2', JSON.stringify(frame.turns[1]));
    p.applySnapshot(snapshot({ cursor: 40, turns: [turn(1), turn(2, { answer: 'A2-new' })] }));
    frame = p.frame('s1');
    ok('a turn that reappears is revived from its DSH state', frame.turns[1].status === 'completed' && frame.turns[1].answer === 'A2-new', JSON.stringify(frame.turns[1]));
  }

  console.log('\nEvents: monotonic revisions, duplicate-safe turn creation');
  {
    const p = new SessionProjection();
    p.applySnapshot(snapshot({ cursor: 10 }));
    p.applyEvent('s1', { type: 'turn', turnId: 'turn-1', index: 1, revision: 11 });
    p.applyEvent('s1', { type: 'turn', turnId: 'turn-1', index: 1, revision: 12 });
    let frame = p.frame('s1');
    ok('a repeated turn event does not duplicate the node', frame.turns.length === 1, JSON.stringify(frame.turns.map((t) => t.turnId)));
    ok('the cursor follows the newest revision', frame.cursor === 12, String(frame.cursor));
    p.applyEvent('s1', { type: 'text', turnId: 'turn-1', delta: 'late', revision: 11 });
    p.applyEvent('s1', { type: 'text', turnId: 'turn-1', delta: 'new', revision: 13 });
    frame = p.frame('s1');
    ok('an out-of-order event does not roll the cursor back', frame.cursor === 13, String(frame.cursor));
    ok('an out-of-order text delta is not appended after a newer one', frame.turns[0].transientText === 'new', JSON.stringify(frame.turns[0].transientText));

    // A live event never owns the index: the snapshot placed the turn.
    p.applySnapshot(snapshot({ cursor: 20, turns: [turn(1), turn(2)] }));
    p.applyEvent('s1', { type: 'text', turnId: 'turn-1', delta: 'x', revision: 21 });
    p.applyEvent('s1', { type: 'end', turnId: 'turn-2', outcome: 'completed', revision: 22 });
    frame = p.frame('s1');
    ok('a live event does not re-index a turn placed by the snapshot',
      frame.turns.map((t) => [t.turnId, t.index]).map((t) => t.join(':')).join() === 'turn-1:1,turn-2:2',
      JSON.stringify(frame.turns.map((t) => [t.turnId, t.index])));

    // The durable message is the full text; it replaces chunk deltas.
    p.applyEvent('s1', { type: 'text', turnId: 'turn-3', delta: 'hel', revision: 23 });
    p.applyEvent('s1', { type: 'text', turnId: 'turn-3', delta: 'hello', replace: true, revision: 24 });
    frame = p.frame('s1');
    ok('a durable message replaces streamed deltas instead of duplicating them',
      frame.turns.find((t) => t.turnId === 'turn-3')?.transientText === 'hello',
      JSON.stringify(frame.turns.find((t) => t.turnId === 'turn-3')));
  }

  console.log('\nLifecycle facts win over an older content cursor');
  {
    const p = new SessionProjection();
    p.applySnapshot(snapshot({ cursor: 50, turns: [turn(1)] }));
    p.applySnapshot(snapshot({ status: 'tombstone', cursor: 0, turns: [] }));
    let frame = p.frame('s1');
    ok('a tombstone with cursor 0 still applies to a live frame', frame.status === 'tombstone', frame.status);
    ok('the tombstone keeps the last projection readable', frame.turns.length === 1 && frame.turns[0].answer === 'A1', JSON.stringify(frame.turns));

    const unreachable = new SessionProjection();
    unreachable.applySnapshot(snapshot({ cursor: 5, turns: [turn(1)] }));
    unreachable.applySnapshot(snapshot({ status: 'unavailable', cursor: 0, turns: [] }));
    frame = unreachable.frame('s1');
    ok('an unreachable host marks the frame and its known turns unavailable',
      frame.status === 'unavailable' && frame.turns[0].status === 'unavailable' && frame.turns[0].answer === 'A1',
      JSON.stringify({ status: frame.status, turn: frame.turns[0] }));
  }

  console.log('\nA streaming turn is transient until a durable end');
  {
    const p = new SessionProjection();
    p.applySnapshot(snapshot({ cursor: 10 }));
    p.applyEvent('s1', { type: 'turn', turnId: 'turn-1', index: 1, revision: 11 });
    p.applyEvent('s1', { type: 'text', turnId: 'turn-1', delta: 'hel', revision: 12 });
    p.applyEvent('s1', { type: 'text', turnId: 'turn-1', delta: 'lo', revision: 13 });
    let frame = p.frame('s1');
    ok('streaming text is a transient overlay', frame.turns[0].transientText === 'hello', JSON.stringify(frame.turns[0]));
    ok('a partial stream is not a completed turn', frame.turns[0].status === 'running', frame.turns[0].status);
    p.applyEvent('s1', { type: 'end', turnId: 'turn-1', outcome: 'completed', revision: 14 });
    frame = p.frame('s1');
    ok('an end event settles the status', frame.turns[0].status === 'completed', frame.turns[0].status);
    p.applySnapshot(snapshot({ cursor: 15, turns: [turn(1, { answer: 'hello' })] }));
    frame = p.frame('s1');
    ok('the durable snapshot replaces the transient overlay', frame.turns[0].transientText === undefined && frame.turns[0].answer === 'hello', JSON.stringify(frame.turns[0]));
    p.applyEvent('s1', { type: 'turn', turnId: 'turn-2', index: 2, revision: 16 });
    p.applyEvent('s1', { type: 'text', turnId: 'turn-2', delta: 'half', revision: 17 });
    p.applySnapshot(snapshot({ cursor: 18, turns: [turn(1, { answer: 'hello' }), turn(2, { status: 'running', answer: '' })] }));
    frame = p.frame('s1');
    ok('a half stream survives a restart as running, not completed', frame.turns[1].status === 'running', JSON.stringify(frame.turns[1]));
  }

  console.log('\nCompaction is a frame fact and never invents a turn');
  {
    const p = new SessionProjection();
    p.applySnapshot(snapshot({
      cursor: 10,
      capabilities: { turnUsage: true, compaction: true },
      turns: [turn(1)],
    }));
    p.applyEvent('s1', {
      type: 'compaction',
      compaction: {
        compactionId: 'cmp-between', turnId: null, trigger: 'manual',
        outcome: 'completed', seq: 11,
      },
      revision: 11,
    });
    let frame = p.frame('s1');
    ok('a between-turn compaction lives on the frame, not on a turn',
      frame.compactions?.length === 1 && frame.compactions[0].compactionId === 'cmp-between'
      && frame.turns.length === 1 && frame.turns[0].compaction === undefined,
      JSON.stringify({ turns: frame.turns, compactions: frame.compactions }));

    p.applyEvent('s1', { type: 'turn', turnId: 'turn-2', index: 2, revision: 12 });
    frame = p.frame('s1');
    ok('the next turn becomes the display anchor of that compaction',
      frame.compactions[0].turnId === null && frame.compactions[0].nextTurnId === 'turn-2',
      JSON.stringify(frame.compactions));
    ok('the carried entry is shown in the next turn detail',
      same(compactionsForTurn('turn-2', frame.compactions).map((entry) => [entry.compactionId, entry.betweenTurns]),
        [['cmp-between', true]]),
      JSON.stringify(compactionsForTurn('turn-2', frame.compactions)));

    p.applyEvent('s1', {
      type: 'compaction',
      compaction: {
        compactionId: 'cmp-own', turnId: 'turn-1', trigger: 'auto',
        outcome: 'completed', beforeTokens: 9, afterTokens: 4, seq: 13,
      },
      revision: 13,
    });
    frame = p.frame('s1');
    ok('a turn-owned compaction stays attached to that turn',
      frame.turns.find((candidate) => candidate.turnId === 'turn-1')?.compaction?.compactionId === 'cmp-own',
      JSON.stringify(frame.turns));

    p.applyEvent('s1', {
      type: 'compaction',
      compaction: {
        compactionId: 'cmp-unknown', turnId: 'turn-99', trigger: 'auto',
        outcome: 'completed', seq: 14,
      },
      revision: 14,
    });
    frame = p.frame('s1');
    ok('a compaction naming an unknown turn creates no turn node',
      frame.turns.length === 2, JSON.stringify(frame.turns.map((turn) => turn.turnId)));

    const header = frameUsageHeader(frame.turns, frame.capabilities);
    ok('the frame header skips turns without usage instead of estimating',
      header.turnId === 'turn-1' && header.unreported === true && header.footprint === undefined,
      JSON.stringify(header));
  }

  console.log('\nTombstone and unregistered keep the last projection');
  {
    const p = new SessionProjection();
    p.applySnapshot(snapshot({ turns: [turn(1)] }));
    p.markTombstone('s1');
    let frame = p.frame('s1');
    ok('a deleted session becomes a tombstone', frame.status === 'tombstone', frame.status);
    ok('the tombstone keeps its turns', frame.turns.length === 1 && frame.turns[0].answer === 'A1', JSON.stringify(frame.turns));
    p.applySnapshot(snapshot({ status: 'tombstone', cursor: 99, turns: [] }));
    frame = p.frame('s1');
    ok('a later tombstone snapshot does not erase the projection', frame.turns.length === 1 && frame.status === 'tombstone', JSON.stringify(frame.turns));

    const q = new SessionProjection();
    q.applySnapshot(snapshot({ turns: [turn(1)] }));
    q.markUnregistered('s1');
    frame = q.frame('s1');
    ok('a corrupt registry marks the frame unregistered', frame.status === 'unregistered', frame.status);
    ok('an unregistered frame is not auto-removed', q.frames().length === 1 && frame.turns.length === 1, JSON.stringify(q.frames()));
  }

  console.log('\nFrame bounds derive from members');
  {
    const members = [
      { x: 100, y: 100, width: 200, height: 100 },
      { x: 100, y: 260, width: 200, height: 100 },
    ];
    const b = deriveFrameBounds(members);
    ok('the frame wraps the member rectangle with padding and a header',
      b.x === 100 - FRAME_PADDING && b.y === 100 - FRAME_PADDING - FRAME_HEADER_HEIGHT
      && b.width === 200 + 2 * FRAME_PADDING && b.height === 260 + 2 * FRAME_PADDING + FRAME_HEADER_HEIGHT,
      JSON.stringify(b));
    const collapsed = deriveFrameBounds(members, { collapsed: true });
    ok('a collapsed frame keeps the width and only the header height', collapsed.height === FRAME_HEADER_HEIGHT && collapsed.width === b.width, JSON.stringify(collapsed));
    const empty = deriveFrameBounds([]);
    ok('an empty frame has a minimum footprint', empty.width >= 320 && empty.height >= FRAME_HEADER_HEIGHT, JSON.stringify(empty));
  }

  console.log('\nThe canvas document is versioned and display-only');
  {
    let doc = emptyCanvasDocument('canvas-1');
    ok('a new document names its schema version and canvas', doc.schemaVersion === 1 && doc.canvasId === 'canvas-1', JSON.stringify(doc));
    doc = addFrame(doc, { frameId: 'frame-s1', sessionId: 's1', provider: 'claude', cwd: '/work', title: 'Work', position: { x: 40, y: 60 } });
    doc = setFrameCollapsed(doc, 's1', true);
    ok('a frame records sessionId and display state', doc.frames[0].sessionId === 's1' && doc.frames[0].collapsed === true && doc.frames[0].position.x === 40, JSON.stringify(doc.frames));
    const raw = JSON.parse(JSON.stringify(doc));
    raw.frames[0].providerSessionId = 'provider-xyz';
    raw.frames[0].anchor = { rewind: 'uuid' };
    raw.frames[0].turns = [{ turnId: 'turn-1', providerAnchor: 'uuid', question: 'secret-question' }];
    raw.turns = [{ nodeId: 'n1', frameId: 'frame-s1', sessionId: 's1', turnId: 'turn-1', index: 1, providerAnchor: 'uuid', question: 'secret-question', answer: 'secret-answer' }];
    const parsed = parseCanvasDocument(raw);
    const serialized = JSON.stringify(parsed);
    ok('the schema drops provider ids, anchors and turn content',
      parsed !== null && !serialized.includes('provider-xyz') && !serialized.includes('providerAnchor')
      && !serialized.includes('secret-question') && !serialized.includes('secret-answer')
      && parsed.frames[0].turns === undefined && parsed.turns.length === 1,
      serialized);
    ok('a future schema version is refused, never guessed', parseCanvasDocument({ ...raw, schemaVersion: 99 }) === null);
    ok('a document from another canvas id is refused', parseCanvasDocument({ ...raw, canvasId: '' }) === null);
  }

  console.log('\nRebinding a frame keeps node ids, positions and edges');
  {
    let doc = emptyCanvasDocument('canvas-1');
    doc = addFrame(doc, { frameId: 'frame-1', sessionId: 'old', provider: 'claude', cwd: '/work', position: { x: 10, y: 20 } });
    doc = { ...doc, turns: [{ nodeId: 'pending-1', frameId: 'frame-1', sessionId: 'old', turnId: 'turn-1', index: 1, position: { x: 30, y: 40 } }] };
    const next = rebindSession(doc, 'old', 'new');
    ok('the frame follows the replacement session', next.frames[0].sessionId === 'new', JSON.stringify(next.frames));
    ok('turn refs follow too, keeping their node ids and positions', next.turns[0].sessionId === 'new' && next.turns[0].nodeId === 'pending-1' && next.turns[0].position.x === 30, JSON.stringify(next.turns));
    ok('the frame id and position do not change', next.frames[0].frameId === 'frame-1' && next.frames[0].position.y === 20, JSON.stringify(next.frames));
    ok('rebind does not touch unrelated sessions', same(turnRefsOf(rebindSession({ ...doc, turns: [...doc.turns, { nodeId: 'other', frameId: 'frame-2', sessionId: 'other', turnId: 'turn-1', index: 1 }] }, 'old', 'new')).map((t) => [t.nodeId, t.sessionId]), [['pending-1', 'new'], ['other', 'other']]), JSON.stringify(turnRefsOf(next)));
  }

  console.log('\nThe document store is per canvas and never reads legacy data');
  {
    const storage = memoryStorage();
    const doc = addFrame(emptyCanvasDocument('canvas-1'), { frameId: 'frame-1', sessionId: 's1', provider: 'claude', position: { x: 0, y: 0 } });
    await saveCanvasDocument(storage, doc);
    ok('a canvas document is stored under its own key', canvasDocumentKey('canvas-1').startsWith('dsh-unified-canvas:') && canvasDocumentKey('canvas-1') !== canvasDocumentKey('canvas-2'), canvasDocumentKey('canvas-1'));
    const loaded = await loadCanvasDocument(storage, 'canvas-1');
    ok('the document round-trips', loaded !== null && loaded.frames[0].sessionId === 's1', JSON.stringify(loaded));
    ok('another canvas does not see it', await loadCanvasDocument(storage, 'canvas-2') === null);
    await storage.set('thoughtdag:project:p1', { state: { nodes: [] } });
    await storage.set('thoughtdag:projects', { projects: [] });
    await storage.set('unrelated', 1);
    const removed = await cleanupLegacyCanvasStorage(storage);
    ok('explicit cleanup removes the legacy thoughtdag keys', same(removed.sort(), ['thoughtdag:project:p1', 'thoughtdag:projects']), JSON.stringify(removed));
    ok('cleanup leaves the new canvas document and unrelated keys alone', await storage.get(canvasDocumentKey('canvas-1')) !== undefined && await storage.get('unrelated') === 1);
  }

  console.log('\nThe canvas controller binds one session to one frame');
  {
    const storage = memoryStorage();
    const document = {
      schemaVersion: 1,
      canvasId: 'canvas-ctl',
      frames: [{ frameId: 'frame-ctl', sessionId: 's1', position: { x: 60, y: 40 }, collapsed: false }],
      turns: [
        { nodeId: 'session-turn:s1:turn-1', frameId: 'frame-ctl', sessionId: 's1', turnId: 'turn-1', index: 1, position: { x: 100, y: 200 } },
        { nodeId: 'session-turn:s1:turn-2', frameId: 'frame-ctl', sessionId: 's1', turnId: 'turn-2', index: 2, position: { x: 100, y: 400 } },
        { nodeId: 'session-turn:s1:turn-9', frameId: 'frame-ctl', sessionId: 's1', turnId: 'turn-9', index: 9, position: { x: 100, y: 600 } },
      ],
    };
    await storage.set(canvasDocumentKey('canvas-ctl'), document);

    const hostSnapshot = {
      sessionId: 's1', provider: 'claude', cwd: '/work', title: 'Question',
      lease: 'owned', link: 'linked', status: 'idle', cursor: 12,
      capabilities: { blankReconfigure: true, turnUsage: true, compaction: true },
      turns: [
        {
          turnId: 'turn-1', index: 1, status: 'completed', question: 'Q1', answer: 'A1',
          usage: { uncachedInputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 7, totalTokens: 132 },
          compaction: {
            compactionId: 'cmp-1', turnId: 'turn-1', trigger: 'auto',
            outcome: 'completed', beforeTokens: 9, afterTokens: 4,
          },
        },
        { turnId: 'turn-2', index: 2, status: 'running', question: 'Q2' },
      ],
    };
    const provider = {
      provider: 'claude',
      capabilities: () => ({ blankReconfigure: true, blankDiscard: true }),
      async read(sessionId) { return { ...hostSnapshot, sessionId }; },
      async *events() {},
      async reconfigureBlankSession(sessionId, input) {
        return { sessionId: input.cwd && input.cwd !== hostSnapshot.cwd ? 's-new' : sessionId };
      },
      async discardBlankSession() {},
    };
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-ctl' });
    await canvas.load();
    const nodes = canvas.nodes();
    const frameNode = nodes.find((node) => node.data.stepKind === 'session-frame');
    const turnNodes = nodes.filter((node) => node.data.stepKind === 'session-turn');
    ok('one session is one frame with ordered turns by index',
      Boolean(frameNode) && turnNodes.map((node) => node.data.turnId).join() === 'turn-1,turn-2,turn-9',
      JSON.stringify(turnNodes.map((node) => node.data.turnId)));
    ok('the frame rectangle wraps its member nodes',
      frameNode.position.x === 100 - FRAME_PADDING
      && frameNode.position.y === 200 - FRAME_PADDING - FRAME_HEADER_HEIGHT
      && frameNode.style.width === SESSION_TURN_WIDTH + 2 * FRAME_PADDING
      && frameNode.style.height === (600 + SESSION_TURN_HEIGHT - 200) + 2 * FRAME_PADDING + FRAME_HEADER_HEIGHT,
      JSON.stringify({ position: frameNode.position, style: frameNode.style }));
    ok('a canvas-only turn becomes an unavailable placeholder, not a deletion',
      turnNodes[2].data.status === 'unavailable' && turnNodes[2].data.question === undefined,
      JSON.stringify(turnNodes[2].data));
    ok('a turn card carries the question and answer, never usage or compaction',
      turnNodes[0].data.question === 'Q1' && turnNodes[0].data.answer === 'A1'
      && !('usage' in turnNodes[0].data) && !('compaction' in turnNodes[0].data),
      JSON.stringify(turnNodes[0].data));
    ok('the frame header carries provider, cwd and run status',
      frameNode.data.provider === 'claude' && frameNode.data.cwd === '/work' && frameNode.data.status === 'idle',
      JSON.stringify(frameNode.data));
    ok('the frame header reads the latest completed turn\'s context footprint',
      frameNode.data.usage.supported === true && frameNode.data.usage.footprint === 125
      && frameNode.data.usage.unreported === false,
      JSON.stringify(frameNode.data.usage));
    ok('the frame header chip is the latest completed compaction',
      frameNode.data.compaction.supported === true
      && frameNode.data.compaction.latest?.compactionId === 'cmp-1',
      JSON.stringify(frameNode.data.compaction));
    ok('the turn detail carries this turn\'s usage and compaction',
      turnNodes[0].data.detail.usage.reported === true
      && turnNodes[0].data.detail.usage.usage.totalTokens === 132
      && turnNodes[0].data.detail.compactions[0]?.compactionId === 'cmp-1'
      && turnNodes[0].data.detail.compactions[0]?.betweenTurns === false,
      JSON.stringify(turnNodes[0].data.detail));
    ok('a supported turn without usage is present but unreported',
      turnNodes[1].data.detail.usage.supported === true
      && turnNodes[1].data.detail.usage.reported === false,
      JSON.stringify(turnNodes[1].data.detail));
    ok('a frame that already has turns cannot be reconfigured', canvas.canConfigure('s1') === false, String(canvas.canConfigure('s1')));

    canvas.setCollapsed('s1', true);
    ok('collapsing keeps the header node only', canvas.nodes().length === 1 && canvas.nodes()[0].data.collapsed === true);
    await canvas.persist();
    const stored = await loadCanvasDocument(storage, 'canvas-ctl');
    ok('collapse is persisted in the canvas document', stored?.frames[0].collapsed === true, JSON.stringify(stored?.frames));

    // Tombstone: the host no longer has the log, the frame stays as a fact.
    const tombstones = memoryStorage();
    await tombstones.set(canvasDocumentKey('canvas-gone'), {
      schemaVersion: 1, canvasId: 'canvas-gone',
      frames: [{ frameId: 'frame-gone', sessionId: 's-gone', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const gone = new SessionCanvas({
      provider: {
        provider: 'claude',
        capabilities: () => ({}),
        async read() { throw new SessionError('not-found', 'gone'); },
        async *events() {},
      },
      storage: tombstones,
      canvasId: 'canvas-gone',
    });
    await gone.load();
    const goneFrame = gone.nodes()[0];
    ok('a missing host log renders a tombstone, not a vanished frame',
      goneFrame?.data.status === 'tombstone' && goneFrame.data.sessionId === 's-gone',
      JSON.stringify(goneFrame?.data));

    // Host unreachable: the frame and its known turns stay, marked unavailable.
    const offlineStorage = memoryStorage();
    await offlineStorage.set(canvasDocumentKey('canvas-off'), {
      schemaVersion: 1, canvasId: 'canvas-off',
      frames: [{ frameId: 'frame-off', sessionId: 's-off', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [{ nodeId: 'session-turn:s-off:turn-1', frameId: 'frame-off', sessionId: 's-off', turnId: 'turn-1', index: 1, position: { x: 10, y: 100 } }],
    });
    const offline = new SessionCanvas({
      provider: {
        provider: 'claude',
        capabilities: () => ({}),
        async read() { throw new SessionError('internal', 'host down'); },
        async *events() {},
      },
      storage: offlineStorage,
      canvasId: 'canvas-off',
    });
    await offline.load();
    const offlineNodes = offline.nodes();
    ok('an unreachable host keeps the frame and shows its known turns unavailable',
      offlineNodes[0]?.data.stepKind === 'session-frame'
      && offlineNodes[0].data.status === 'unavailable'
      && offlineNodes.some((node) => node.data.stepKind === 'session-turn' && node.data.status === 'unavailable'),
      JSON.stringify(offlineNodes.map((node) => [node.data.stepKind, node.data.status])));
    offline.dispose();

    // A corrupt/future document is set aside rather than overwritten.
    const futureStorage = memoryStorage();
    await futureStorage.set(canvasDocumentKey('canvas-future'), {
      schemaVersion: 99, canvasId: 'canvas-future', frames: [], turns: [],
    });
    const future = new SessionCanvas({
      provider: { provider: 'claude', capabilities: () => ({}), async read() { throw new SessionError('not-found', 'none'); }, async *events() {} },
      storage: futureStorage,
      canvasId: 'canvas-future',
    });
    await future.load();
    ok('a future-version document opens read-only', future.writable === false, String(future.writable));
    await future.persist();
    ok('a future-version document is not overwritten', (await futureStorage.get(canvasDocumentKey('canvas-future')))?.schemaVersion === 99);
    future.dispose();

    // A session deleted while its stream is open is re-read into a tombstone.
    const midStorage = memoryStorage();
    await midStorage.set(canvasDocumentKey('canvas-mid'), {
      schemaVersion: 1, canvasId: 'canvas-mid',
      frames: [{ frameId: 'frame-mid', sessionId: 's-mid', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    let eventCalls = 0;
    const mid = new SessionCanvas({
      provider: {
        provider: 'claude',
        capabilities: () => ({}),
        async read(sessionId) {
          return {
            sessionId, provider: 'claude', lease: 'owned', link: 'linked', status: 'running',
            cursor: 5, capabilities: {},
            turns: [{ turnId: 'turn-1', index: 1, status: 'running', question: 'Q' }],
          };
        },
        async *events() { eventCalls++; throw new SessionError('not-found', 'deleted'); },
      },
      storage: midStorage,
      canvasId: 'canvas-mid',
    });
    await mid.load();
    await new Promise((resolve) => setTimeout(resolve, 0));
    ok('a session deleted mid-stream becomes a tombstone',
      mid.frameOf('s-mid')?.status === 'tombstone' && eventCalls === 1,
      JSON.stringify({ status: mid.frameOf('s-mid')?.status, eventCalls }));
    mid.dispose();

    // Rebind: a cwd change replaces the session and keeps the frame id.
    canvas.setCollapsed('s1', false);
    const rebound = await canvas.reconfigure('s1', { provider: 'claude', cwd: '/other', title: 'Question' });
    ok('a cwd change rebinds the frame to the replacement session',
      rebound.sessionId !== 's1' && canvas.nodes()[0].id === 'frame-ctl' && canvas.nodes()[0].data.sessionId === rebound.sessionId,
      JSON.stringify({ rebound, frame: canvas.nodes()[0].data }));
    ok('the reconfigured session keeps its turns and frame position',
      canvas.nodes().filter((node) => node.data.stepKind === 'session-turn').length === 3,
      JSON.stringify(canvas.nodes().length));

    canvas.dispose();
    gone.dispose();
  }

  console.log('\nNew-session dialog: validation, retry and rebind');
  {
    const workspaces = [{ id: 'w1', path: '/work' }, { id: 'w2', path: '/other' }];
    ok('three runners are visible and only Claude is available', RUNNERS.length === 3 && RUNNERS.filter((r) => r.available).map((r) => r.id).join() === 'claude', JSON.stringify(RUNNERS));
    let state = initialNewSessionState();
    state = updateNewSessionDraft(state, { cwd: '/missing/legacy', title: 'Work' }, { workspaces, existingTitles: ['Work'] });
    ok('an unregistered cwd blocks creation with an inline error', state.errors.cwd === 'workspace-unregistered', JSON.stringify(state.errors));
    ok('a duplicate title warns but does not block', state.warnings.title === 'duplicate-title' && !state.errors.title, JSON.stringify(state.warnings));
    state = updateNewSessionDraft(state, { cwd: '/work' }, { workspaces, existingTitles: ['Work'] });
    ok('a registered cwd clears the error', state.errors.cwd === undefined, JSON.stringify(state.errors));

    const failing = memoryProvider({ failCreate: true });
    let result = await submitNewSession(failing, state, { workspaces, existingTitles: [] });
    ok('a failed create keeps the whole draft for retry', result.state.phase === 'failed' && result.state.draft.cwd === '/work' && result.state.draft.title === 'Work', JSON.stringify(result.state));
    ok('a failed create exposes a retryable error', result.state.failure?.code === 'internal', JSON.stringify(result.state.failure));

    const provider = memoryProvider();
    result = await submitNewSession(provider, result.state, { workspaces, existingTitles: [] });
    ok('retry creates the session from the preserved draft', result.state.phase === 'created' && typeof result.result.sessionId === 'string', JSON.stringify(result.state));
    const createdId = result.result.sessionId;
    let doc = emptyCanvasDocument('canvas-1');
    doc = createFrameForSession(doc, { frameId: 'frame-1', sessionId: createdId, provider: 'claude', cwd: '/work', title: 'Work', position: { x: 5, y: 6 } });
    ok('confirm places exactly one frame bound to the session', doc.frames.length === 1 && doc.frames[0].sessionId === createdId, JSON.stringify(doc.frames));

    const sameProvider = await reconfigureBlankFrame(provider, doc, createdId, { provider: 'claude' });
    ok('a provider change reuses the same session and frame', sameProvider.result.sessionId === createdId && sameProvider.rebound === false && sameProvider.doc.frames[0].sessionId === createdId, JSON.stringify(sameProvider));
    const cwdChange = await reconfigureBlankFrame(provider, doc, createdId, { cwd: '/other' });
    ok('a cwd change returns a replacement session', cwdChange.result.sessionId !== createdId, JSON.stringify(cwdChange.result));
    ok('a cwd change rebinds the frame, keeping its id and position', cwdChange.rebound === true && cwdChange.doc.frames[0].frameId === 'frame-1' && cwdChange.doc.frames[0].position.x === 5 && cwdChange.doc.frames[0].sessionId === cwdChange.result.sessionId, JSON.stringify(cwdChange.doc.frames));

    const cancelled = await cancelEmptyFrame(provider, cwdChange.doc, cwdChange.result.sessionId);
    ok('canceling an empty frame removes it from the document', cancelled.frames.length === 0 && cancelled.turns.length === 0, JSON.stringify(cancelled));
    const refused = memoryProvider({ failDiscard: true });
    let error = null;
    try { await cancelEmptyFrame(refused, doc, createdId); } catch (e) { error = e; }
    ok('a refused cancel leaves the frame in place', error !== null && doc.frames.length === 1, error && error.code);
  }

  console.log('\nSend: the optimistic turn commits in place, cancel and release');
  {
    const sendStorage = memoryStorage();
    await sendStorage.set(canvasDocumentKey('canvas-send'), {
      schemaVersion: 1, canvasId: 'canvas-send',
      frames: [{ frameId: 'frame-send', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const calls = { send: [], cancel: 0, release: [] };
    let sendImpl = async () => ({ turnId: 'turn-7' });
    let emitEvent = null;
    const provider = {
      provider: 'claude',
      capabilities: () => ({ queueTurns: true }),
      async read(sessionId) {
        return {
          sessionId, provider: 'claude', cwd: '/work', title: 'Send',
          lease: 'owned', link: 'linked', status: 'idle', cursor: 10,
          runtime: 'released', capabilities: { queueTurns: true }, turns: [],
        };
      },
      // A driven stream: the test hands the canvas one event at a time, so
      // the read/refresh cycle stays out of these assertions.
      async *events() {
        for (;;) yield await new Promise((resolve) => { emitEvent = resolve; });
      },
      send(sessionId, input) { calls.send.push({ sessionId, input }); return sendImpl(sessionId, input); },
      async cancelTurn() { calls.cancel++; },
      async releaseRuntime(sessionId) { calls.release.push(sessionId); },
    };

    const canvas = new SessionCanvas({ provider, storage: sendStorage, canvasId: 'canvas-send' });
    await canvas.load();
    const beforeSend = canvas.nodes();
    const frame = beforeSend.find((node) => node.data.stepKind === 'session-frame');
    ok('an idle owned frame shows the composer and reserves its footer',
      frame.data.showComposer === true && frame.data.canSend === true
      && frame.style.height === FRAME_HEADER_HEIGHT + FRAME_PADDING + SESSION_COMPOSER_HEIGHT,
      JSON.stringify({ data: frame.data, height: frame.style.height }));
    ok('the frame surfaces the host runtime fact', frame.data.runtime === 'released' && canvas.frameOf('s1').runtime === 'released', JSON.stringify(frame.data.runtime));

    let resolveSend;
    sendImpl = () => new Promise((resolve) => { resolveSend = resolve; });
    const pending = canvas.sendTurn('s1', 'hello');
    const during = canvas.nodes();
    const pendingNode = during.find((node) => node.data.stepKind === 'session-turn');
    const pendingId = pendingNode?.id;
    ok('send inserts the turn immediately as pending, with its question',
      pendingNode?.data.status === 'pending' && pendingNode.data.question === 'hello'
      && pendingNode.data.index === 1,
      JSON.stringify(pendingNode?.data));
    ok('send starts the runtime and marks the frame as sending',
      during.find((node) => node.data.stepKind === 'session-frame').data.runtime === 'starting'
      && during.find((node) => node.data.stepKind === 'session-frame').data.sending === true,
      JSON.stringify(during.find((node) => node.data.stepKind === 'session-frame').data));
    const pendingFrame = during.find((node) => node.data.stepKind === 'session-frame').data;
    ok('a pending turn offers no cancel target until the host names it',
      pendingFrame.hasRunningTurn === true && pendingFrame.runningTurnId === undefined,
      JSON.stringify({ hasRunningTurn: pendingFrame.hasRunningTurn, runningTurnId: pendingFrame.runningTurnId }));
    // The pending ref is written durably before the prompt (#32), so the host
    // call lands on the next tick rather than inside sendTurn's first frame.
    await new Promise((resolve) => setTimeout(resolve, 0));
    ok('the host receives the question and a stable idempotency key',
      calls.send.length === 1 && calls.send[0].sessionId === 's1'
      && calls.send[0].input.question === 'hello'
      && calls.send[0].input.idempotencyKey === pendingId?.slice('session-turn:s1:'.length),
      JSON.stringify(calls.send));

    resolveSend({ turnId: 'turn-7' });
    await pending;
    const after = canvas.nodes();
    const boundNode = after.find((node) => node.data.stepKind === 'session-turn');
    const afterFrame = after.find((node) => node.data.stepKind === 'session-frame');
    ok('the pending node keeps its node id when the host names the turn',
      boundNode.id === pendingId, JSON.stringify({ before: pendingId, after: boundNode.id }));
    ok('the node now carries the host turn id and a running status',
      boundNode.data.turnId === 'turn-7' && boundNode.data.status === 'running' && boundNode.data.question === 'hello',
      JSON.stringify(boundNode.data));
    ok('the frame turns live and stops sending', afterFrame.data.runtime === 'live' && afterFrame.data.sending === false, JSON.stringify(afterFrame.data));
    ok('the running turn is the one the cancel button targets',
      afterFrame.data.hasRunningTurn === true && afterFrame.data.runningTurnId === 'turn-7', JSON.stringify(afterFrame.data));

    await canvas.persist();
    const saved = await loadCanvasDocument(sendStorage, 'canvas-send');
    ok('the document stores the real turn id under the same node id',
      saved.turns.length === 1 && saved.turns[0].turnId === 'turn-7' && saved.turns[0].nodeId === pendingId,
      JSON.stringify(saved.turns));

    let resolveSecond;
    sendImpl = () => new Promise((resolve) => { resolveSecond = resolve; });
    const secondPending = canvas.sendTurn('s1', 'follow-up');
    const secondFrame = canvas.nodes().find((node) => node.data.stepKind === 'session-frame').data;
    ok('a send on an already-live runtime does not flash resuming',
      secondFrame.runtime === 'live' && secondFrame.sending === true,
      JSON.stringify({ runtime: secondFrame.runtime, sending: secondFrame.sending }));
    await new Promise((resolve) => setTimeout(resolve, 0)); // durable pending ref, then the prompt
    resolveSecond({ turnId: 'turn-8' });
    await secondPending;

    await new Promise((resolve) => setTimeout(resolve, 0));
    emitEvent({ type: 'text', turnId: 'turn-7', delta: 'streamed', revision: 11 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const streamed = canvas.nodes().find((node) => node.data.turnId === 'turn-7');
    ok('streaming text updates the bound node under the same node id',
      streamed.id === pendingId && streamed.data.transientText === 'streamed',
      JSON.stringify({ id: streamed.id, text: streamed.data.transientText }));

    emitEvent({ type: 'end', turnId: 'turn-7', outcome: 'completed', revision: 12 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const ended = canvas.nodes();
    const endedNode = ended.find((node) => node.data.turnId === 'turn-7');
    ok('the turn end marks the same node completed and returns the frame to idle',
      endedNode.data.status === 'completed'
      && ended.find((node) => node.data.stepKind === 'session-frame').data.status === 'idle',
      JSON.stringify({ turn: endedNode.data.status, frame: ended.find((node) => node.data.stepKind === 'session-frame').data.status }));

    sendImpl = async () => { throw new SessionError('turn-in-progress', 'a turn is already running'); };
    await canvas.sendTurn('s1', 'again');
    const refusedNodes = canvas.nodes();
    const refusedFrame = refusedNodes.find((node) => node.data.stepKind === 'session-frame');
    ok('a refused send removes its pending node instead of leaving a ghost',
      refusedNodes.filter((node) => node.data.stepKind === 'session-turn').length === 2,
      JSON.stringify(refusedNodes.map((node) => node.data.turnId)));
    ok('the first send did not restart the runtime for the second turn',
      calls.send.length === 3 && calls.send[1].input.question === 'follow-up',
      JSON.stringify(calls.send.map((call) => call.input.question)));
    ok('a turn-in-progress refusal is exposed by code for the composer',
      refusedFrame.data.sendError === 'turn-in-progress', JSON.stringify(refusedFrame.data.sendError));
    ok('a refused send restores the previous runtime fact', refusedFrame.data.runtime === 'live', JSON.stringify(refusedFrame.data.runtime));

    await canvas.cancelTurn('s1', 'turn-7');
    ok('cancel reaches the host turn', calls.cancel === 1, String(calls.cancel));

    await canvas.releaseRuntime('s1');
    ok('an explicit release reaches the host and marks the frame released',
      calls.release[0] === 's1' && canvas.frameOf('s1').runtime === 'released',
      JSON.stringify({ release: calls.release, runtime: canvas.frameOf('s1').runtime }));

    canvas.dispose();
    ok('disposing the canvas releases every session runtime',
      calls.release.length === 2 && calls.release.every((sessionId) => sessionId === 's1'),
      JSON.stringify(calls.release));
  }

  console.log('\nModel and permission stay switchable after the first turn (#31)');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-config'), {
      schemaVersion: 1, canvasId: 'canvas-config',
      frames: [{ frameId: 'frame-config', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    let model = 'claude/sonnet';
    let permissionMode = 'ask';
    const calls = { models: [], set: [], permission: [] };
    const provider = {
      provider: 'claude',
      capabilities: () => ({ modelSwitch: true, permissionSwitch: true }),
      async read(sessionId) {
        return {
          sessionId, provider: 'claude', cwd: '/work', title: 'Config',
          model, permissionMode, lease: 'owned', link: 'linked', status: 'idle',
          cursor: 1, capabilities: { modelSwitch: true, permissionSwitch: true }, turns: [],
        };
      },
      async *events() {},
      async listModels(route) {
        calls.models.push(route);
        return [{ id: 'sonnet', name: 'Sonnet' }, { id: 'opus', name: 'Opus' }];
      },
      async setModel(sessionId, next) { calls.set.push([sessionId, next]); model = next; },
      async setPermissionMode(sessionId, next) {
        calls.permission.push([sessionId, next]);
        permissionMode = next;
      },
    };
    const canvas = new SessionCanvas({ provider, storage, canvasId: 'canvas-config' });
    const frameNode = () => canvas.nodes().find((node) => node.data.stepKind === 'session-frame');
    await canvas.load();
    ok('the frame carries the current model and permission mode',
      frameNode().data.model === 'claude/sonnet' && frameNode().data.permissionMode === 'ask',
      JSON.stringify({ model: frameNode().data.model, permissionMode: frameNode().data.permissionMode }));
    ok('the canvas lists only the frame provider\'s model group',
      same(frameNode().data.models.map((option) => option.id), ['sonnet', 'opus'])
      && calls.models.length > 0 && calls.models.every((provider) => provider === 'claude'),
      JSON.stringify({ models: frameNode().data.models, calls: calls.models }));
    ok('both switches are offered when the provider declares and implements them',
      frameNode().data.canSwitchModel === true && frameNode().data.canSwitchPermission === true,
      JSON.stringify(frameNode().data));

    await canvas.setModel('s1', 'opus');
    ok('a model switch uses the optional method as a provider/model route and refreshes the frame',
      calls.set[0]?.join() === 's1,claude/opus' && frameNode().data.model === 'claude/opus',
      JSON.stringify({ calls: calls.set, model: frameNode().data.model }));
    await canvas.setPermissionMode('s1', 'allow');
    ok('a permission switch uses the optional method and refreshes the frame',
      calls.permission[0]?.join() === 's1,allow' && frameNode().data.permissionMode === 'allow',
      JSON.stringify({ calls: calls.permission, mode: frameNode().data.permissionMode }));
    canvas.dispose();

    const plainStorage = memoryStorage();
    await plainStorage.set(canvasDocumentKey('canvas-plain'), {
      schemaVersion: 1, canvasId: 'canvas-plain',
      frames: [{ frameId: 'frame-plain', sessionId: 's2', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const plain = new SessionCanvas({
      provider: {
        provider: 'claude',
        capabilities: () => ({ modelSwitch: true, permissionSwitch: true }),
        async read(sessionId) {
          return {
            sessionId, provider: 'claude', cwd: '/work', lease: 'owned', link: 'linked',
            status: 'idle', cursor: 1,
            capabilities: { modelSwitch: true, permissionSwitch: true }, turns: [],
          };
        },
        async *events() {},
      },
      storage: plainStorage, canvasId: 'canvas-plain',
    });
    await plain.load();
    const plainFrame = plain.nodes().find((node) => node.data.stepKind === 'session-frame');
    ok('a provider without the optional methods hides both entries, whatever it declares',
      plainFrame?.data.canSwitchModel === false && plainFrame?.data.canSwitchPermission === false,
      JSON.stringify(plainFrame?.data));
    plain.dispose();

    const observedStorage = memoryStorage();
    await observedStorage.set(canvasDocumentKey('canvas-observed'), {
      schemaVersion: 1, canvasId: 'canvas-observed',
      frames: [{ frameId: 'frame-observed', sessionId: 's3', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
    const observed = new SessionCanvas({
      provider: {
        provider: 'claude',
        capabilities: () => ({ modelSwitch: true, permissionSwitch: true }),
        async read(sessionId) {
          return {
            sessionId, provider: 'claude', cwd: '/work', lease: 'observed', link: 'linked',
            status: 'idle', cursor: 1,
            capabilities: { modelSwitch: true, permissionSwitch: true }, turns: [],
          };
        },
        async *events() {},
        async setModel() {},
        async setPermissionMode() {},
      },
      storage: observedStorage, canvasId: 'canvas-observed',
    });
    await observed.load();
    const observedFrame = observed.nodes().find((node) => node.data.stepKind === 'session-frame');
    ok('an observed session hides both switches even when the methods exist',
      observedFrame?.data.canSwitchModel === false && observedFrame?.data.canSwitchPermission === false,
      JSON.stringify(observedFrame?.data));
    observed.dispose();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

/** A tiny IndexedDB-shaped store: the document layer takes the primitives it
 *  uses, not idb-keyval itself, so S1 needs no browser. */
function memoryStorage() {
  const map = new Map();
  return {
    async get(key) { return map.get(key); },
    async set(key, value) { map.set(key, value); },
    async del(key) { map.delete(key); },
    async keys() { return [...map.keys()]; },
  };
}

/** An in-memory SessionProvider: create / reconfigure / discard and the
 *  failure switches the dialog needs. It records what the host would see. */
function memoryProvider({ failCreate = false, failDiscard = false } = {}) {
  const world = new Map();
  let next = 0;
  return {
    provider: 'claude',
    capabilities: () => ({ blankReconfigure: true, blankDiscard: true }),
    async create(input) {
      if (failCreate) throw Object.assign(new Error('the harness refused the create'), { code: 'internal' });
      const sessionId = `session-${++next}`;
      world.set(sessionId, { sessionId, provider: input.provider ?? 'claude', cwd: input.cwd, title: input.title ?? '', blank: true });
      return { sessionId };
    },
    async read(sessionId) {
      const s = world.get(sessionId);
      if (!s) throw Object.assign(new Error(`no such session: ${sessionId}`), { code: 'not-found' });
      return { ...s, lease: 'owned', link: 'linked', status: 'blank', cursor: 0, capabilities: {}, turns: [] };
    },
    async *events() {},
    async send() { throw new Error('not used'); },
    async cancelTurn() { throw new Error('not used'); },
    async fork() { throw new Error('not used'); },
    async previewRewind() { throw new Error('not used'); },
    async applyRewind() { throw new Error('not used'); },
    async reconfigureBlankSession(sessionId, input) {
      const s = world.get(sessionId);
      if (!s) throw Object.assign(new Error(`no such session: ${sessionId}`), { code: 'not-found' });
      if (input.cwd !== undefined && input.cwd !== s.cwd) {
        const replacement = `session-${++next}`;
        world.set(replacement, { ...s, sessionId: replacement, cwd: input.cwd });
        world.delete(sessionId);
        return { sessionId: replacement };
      }
      if (input.provider !== undefined) s.provider = input.provider;
      if (input.title !== undefined) s.title = input.title;
      return { sessionId };
    },
    async discardBlankSession(sessionId) {
      if (failDiscard) throw Object.assign(new Error('session started a turn'), { code: 'invalid-state' });
      world.delete(sessionId);
    },
    async dispatchSubagent() { throw new Error('not used'); },
    async importSession() { throw new Error('not used'); },
    async releaseRuntime() {},
    async setModel() {},
    async setPermissionMode() {},
  };
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
