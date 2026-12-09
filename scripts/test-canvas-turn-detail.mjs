#!/usr/bin/env node
// Seam S1 (#46): the turn-detail view model and the map summary.
//
// The canvas renders a turn's detail from one pure value: the A timeline the
// person reads by default, the read-only approval record, the plan block, and
// the long-output search/copy affordance. The map tier shows a different,
// smaller value that never carries thinking.
//
// These tests pin the model, not React:
//   - the timeline order is question → thinking → tools → plan → answer →
//     approval → compaction;
//   - thinking is collapsed by default and never reaches the map summary;
//   - a long tool output is collapsed, searchable and countable;
//   - the plan tool becomes its own block instead of a tool chip;
//   - an approval record is read-only: the only answer entry is the session.
//
// Run: node scripts/test-canvas-turn-detail.mjs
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-turn-detail-'));
const bundle = join(tmp, 'detail.mjs');
try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/turn-detail';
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
    buildTurnTimeline, turnMapSummary, countMatches, isLongToolOutput,
    planOfTools, LONG_OUTPUT_LINES,
  } = mod;

  console.log('\nThe A timeline is ordered and complete');
  {
    const longOutput = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n');
    const turn = {
      question: 'why is the build red?',
      thinking: 'the build fails after the config change',
      answer: 'the config change broke the entry point',
      tools: [
        { id: 'call-1', name: 'Bash', status: 'completed', input: { command: 'pnpm build' }, result: longOutput },
        { id: 'call-2', name: 'Read', status: 'completed', input: { file_path: '/work/src/main.ts' }, result: 'export const x = 1' },
      ],
      compaction: { compactionId: 'c-1', turnId: 'turn-1', trigger: 'auto', outcome: 'completed', beforeTokens: 1000, afterTokens: 400 },
      approval: { id: 'a-1', turnId: 'turn-1', tool: 'Bash', command: 'pnpm build', reason: 'run the build' },
    };
    const timeline = buildTurnTimeline(turn, [turn.compaction]);
    ok('the timeline starts with the question', timeline[0]?.kind === 'question' && timeline[0].text === 'why is the build red?', JSON.stringify(timeline[0]));
    ok('thinking follows as its own entry', timeline[1]?.kind === 'thinking' && timeline[1].text === 'the build fails after the config change', JSON.stringify(timeline[1]));
    ok('thinking is collapsed by default', timeline[1]?.defaultCollapsed === true && timeline[1]?.collapsible === true, JSON.stringify(timeline[1]));
    ok('tools follow thinking', timeline[2]?.kind === 'tool' && timeline[2].name === 'Bash', JSON.stringify(timeline[2]));
    ok('a long tool output is marked long and searchable', timeline[2]?.long === true && timeline[2]?.searchable === true && timeline[2].lineCount === 40, JSON.stringify(timeline[2]));
    ok('a short tool output is neither long nor searchable', timeline[3]?.long === false && timeline[3]?.searchable === false, JSON.stringify(timeline[3]));
    ok('the answer follows the tools', timeline[4]?.kind === 'answer' && timeline[4].text === 'the config change broke the entry point', JSON.stringify(timeline[4]));
    ok('the approval follows the answer as a read-only record',
      timeline[5]?.kind === 'approval' && timeline[5].pending === true
      && timeline[5].answerIn === 'session' && timeline[5].request.id === 'a-1',
      JSON.stringify(timeline[5]));
    ok('the approval offers no canvas answer action',
      timeline[5]?.onAnswer === undefined && timeline[5]?.canAnswer === undefined,
      JSON.stringify(timeline[5]));
    ok('compaction is the last block', timeline[6]?.kind === 'compaction' && timeline[6].compactionId === 'c-1', JSON.stringify(timeline[6]));
  }

  console.log('\nA plan-mode plan is its own block, not a tool chip');
  {
    const plan = '1. read the failing test\n2. fix the parser\n3. run the suite';
    const turn = {
      question: 'fix it',
      tools: [
        { id: 'call-1', name: 'Read', status: 'completed', input: { file_path: '/work/src/a.ts' }, result: 'ok' },
        { id: 'call-2', name: 'ExitPlanMode', status: 'completed', input: { plan } },
      ],
      answer: 'done',
    };
    const timeline = buildTurnTimeline(turn);
    const planEntry = timeline.find((entry) => entry.kind === 'plan');
    ok('the plan becomes its own block', planEntry?.text === plan, JSON.stringify(planEntry));
    ok('the plan block is expanded by default', planEntry?.defaultCollapsed === false, JSON.stringify(planEntry));
    ok('the plan tool does not also render as a tool chip',
      timeline.filter((entry) => entry.kind === 'tool').every((entry) => entry.name !== 'ExitPlanMode'),
      JSON.stringify(timeline.filter((entry) => entry.kind === 'tool')));
    ok('planOfTools reads a step list under the plan-mode tool',
      planOfTools([{ id: 'p', name: 'ExitPlanMode', input: { plan: [{ step: 'read', status: 'completed' }, { step: 'fix', status: 'pending' }] } }])
        === '[completed] read\n[pending] fix',
      planOfTools([{ id: 'p', name: 'ExitPlanMode', input: { plan: [{ step: 'read', status: 'completed' }, { step: 'fix', status: 'pending' }] } }]));
    const todoTimeline = buildTurnTimeline({
      question: 'track it',
      tools: [{ id: 'todo-1', name: 'TodoWrite', status: 'completed', input: { todos: ['read', 'fix'] } }],
    });
    ok('a todo list stays an ordinary tool chip, not a Plan block',
      todoTimeline.every((entry) => entry.kind !== 'plan')
        && todoTimeline.some((entry) => entry.kind === 'tool' && entry.name === 'TodoWrite'),
      JSON.stringify(todoTimeline));
  }

  console.log('\nThe map summary never carries thinking');
  {
    const turn = {
      question: 'why is the build red?',
      thinking: 'SECRET reasoning that must not reach the map',
      answer: 'the config change broke the entry point',
      tools: [
        { id: 'call-1', name: 'Bash', status: 'completed', input: { command: 'pnpm build' }, result: 'x'.repeat(4000) },
        { id: 'call-2', name: 'Read', status: 'completed', input: { file_path: '/work/src/main.ts' }, result: 'export const x = 1' },
        { id: 'call-3', name: 'Edit', status: 'completed', input: { file_path: '/work/src/main.ts' }, result: 'ok' },
      ],
      usage: { totalTokens: 1234, costUsd: 0.42 },
      approval: { id: 'a-1', turnId: 'turn-1', tool: 'Bash', command: 'pnpm build' },
    };
    const summary = turnMapSummary(turn);
    ok('the map keeps the question', summary.question === 'why is the build red?', JSON.stringify(summary));
    ok('the map keeps an answer summary, not the full output', summary.answer === 'the config change broke the entry point', JSON.stringify(summary.answer));
    ok('thinking is absent from the map', JSON.stringify(summary).includes('SECRET') === false, JSON.stringify(summary));
    ok('the map lists the tool names once each', same(summary.tools, ['Bash', 'Read', 'Edit']), JSON.stringify(summary.tools));
    ok('the map lists the touched files once each', same(summary.files, ['/work/src/main.ts']), JSON.stringify(summary.files));
    ok('the map keeps the reported token and cost facts', summary.tokens === 1234 && summary.costUsd === 0.42, JSON.stringify(summary));
    ok('the map marks a pending approval', summary.hasApproval === true && summary.approvalPending === true, JSON.stringify(summary));
    ok('the map carries no tool output text', JSON.stringify(summary).includes('xxxx') === false, JSON.stringify(summary));
  }

  console.log('\nLong output search and copy are countable');
  {
    const text = 'error: one\nerror: two\nwarning: three\nerror: four';
    ok('an empty query matches nothing', countMatches(text, '   ') === 0, String(countMatches(text, '   ')));
    ok('the search is case-insensitive and counts every hit', countMatches(text, 'ERROR') === 3, String(countMatches(text, 'ERROR')));
    ok('a missing query counts zero', countMatches(text, 'fatal') === 0, String(countMatches(text, 'fatal')));
    ok(`exactly ${LONG_OUTPUT_LINES} lines is not long`, isLongToolOutput(Array.from({ length: LONG_OUTPUT_LINES }, () => 'x').join('\n')) === false);
    ok(`over ${LONG_OUTPUT_LINES} lines is long`, isLongToolOutput(Array.from({ length: LONG_OUTPUT_LINES + 1 }, () => 'x').join('\n')) === true);
    ok('a long single line is long by size', isLongToolOutput('x'.repeat(2000)) === true);
    ok('an absent result is not long', isLongToolOutput(undefined) === false);
  }

  console.log('\nA resolved approval stays as an audit record');
  {
    const timeline = buildTurnTimeline({
      question: 'q',
      approval: { id: 'a-1', turnId: 'turn-1', tool: 'Bash', decision: 'rejected' },
    });
    const approval = timeline.find((entry) => entry.kind === 'approval');
    ok('the resolved approval is still shown', Boolean(approval) && approval.request.decision === 'rejected', JSON.stringify(approval));
    ok('a resolved approval is no longer pending', approval.pending === false, JSON.stringify(approval));
  }

  const { SessionCanvas, canvasDocumentKey, loadCanvasDocument } = mod;

  const memoryStorage = () => {
    const values = new Map();
    return {
      async get(key) { return values.get(key); },
      async set(key, value) { values.set(key, value); },
      async delete(key) { values.delete(key); },
    };
  };

  const seedCanvas = async (storage, canvasId, frame) => {
    await storage.set(canvasDocumentKey(canvasId), {
      schemaVersion: 1, canvasId,
      frames: [{ frameId: `frame-${frame.sessionId}`, sessionId: frame.sessionId, position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
    });
  };

  const snapshot = (overrides = {}) => ({
    sessionId: 's1', provider: 'claude', lease: 'owned', link: 'linked',
    status: 'idle', cursor: 1, capabilities: {}, turns: [], ...overrides,
  });

  console.log('\nThe canvas exposes the detail model, map card and open-session action');
  {
    const storage = memoryStorage();
    await seedCanvas(storage, 'canvas-detail', { sessionId: 's1' });
    const opened = [];
    const canvas = new SessionCanvas({
      provider: {
        provider: 'claude', capabilities: () => ({}),
        async read() {
          return snapshot({
            turns: [{
              turnId: 'turn-1', index: 1, status: 'completed',
              question: 'why is the build red?',
              answer: 'the config broke the entry point',
              thinking: 'durable reasoning',
              tools: [{ id: 'c1', name: 'Bash', status: 'completed', input: { command: 'pnpm build' }, result: 'ok' }],
              usage: { totalTokens: 99, costUsd: 0.01 },
            }],
            // The approval is pending: the canvas shows the reminder, never an
            // answer control.
            approvals: [{ id: 'a-1', turnId: 'turn-1', tool: 'Bash', command: 'pnpm build' }],
          });
        },
        async *events() {},
        async send() { throw new Error('the canvas must not answer an approval'); },
        async releaseRuntime() {},
        openSession: async (sessionId) => ({ sessionId, state: 'owned', provider: 'claude' }),
      },
      storage,
      canvasId: 'canvas-detail',
      onOpenSession: (sessionId) => opened.push(sessionId),
    });
    await canvas.load();
    const nodes = canvas.nodes();
    const frame = nodes.find((node) => node.data.stepKind === 'session-frame');
    const turn = nodes.find((node) => node.data.stepKind === 'session-turn');
    ok('the turn carries the A timeline', Array.isArray(turn?.data.timeline) && turn.data.timeline.some((entry) => entry.kind === 'thinking'), JSON.stringify(turn?.data.timeline));
    ok('the turn carries the map summary without thinking',
      turn?.data.map?.tokens === 99 && JSON.stringify(turn.data.map).includes('durable reasoning') === false,
      JSON.stringify(turn?.data.map));
    ok('the turn carries the pending approval', turn?.data.approval?.id === 'a-1', JSON.stringify(turn?.data.approval));
    ok('the frame lists the pending approval for its reminder chip',
      frame?.data.approvals?.length === 1 && frame.data.approvals[0].id === 'a-1',
      JSON.stringify(frame?.data.approvals));
    ok('the turn can open the DSH session view', turn?.data.canOpenSession === true && typeof turn.data.onOpenSession === 'function', JSON.stringify({ can: turn?.data.canOpenSession }));
    turn.data.onOpenSession('s1');
    ok('opening the session routes to the app action', opened.join() === 's1', JSON.stringify(opened));
    canvas.dispose();
  }

  console.log('\nA read-only link keeps its pending turn, says why and can remove it');
  {
    const storage = memoryStorage();
    const pendingId = 'pending-link';
    const nodeId = `session-turn:s1:${pendingId}`;
    await storage.set(canvasDocumentKey('canvas-link'), {
      schemaVersion: 1, canvasId: 'canvas-link',
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
      pendingTurns: [{
        nodeId, frameId: 'frame-s1', sessionId: 's1', turnId: pendingId,
        index: 1, question: 'kept on the demoted home', submittedAt: new Date().toISOString(),
      }],
    });
    let sends = 0;
    const canvas = new SessionCanvas({
      provider: {
        provider: 'claude', capabilities: () => ({}),
        async read() {
          return snapshot({ homeCanvasId: 'other-canvas', turns: [] });
        },
        async *events() {},
        async send() { sends++; return { turnId: 'turn-1' }; },
        async releaseRuntime() {},
        openSession: async (sessionId) => ({ sessionId, state: 'owned' }),
      },
      storage,
      canvasId: 'canvas-link',
      onOpenSession: () => {},
    });
    await canvas.load();
    const frame = canvas.nodes().find((node) => node.data.stepKind === 'session-frame');
    const pending = frame?.data.pendingTurns?.[0];
    ok('the pending turn is retained on the read-only link', pending?.nodeId === nodeId && pending.question === 'kept on the demoted home', JSON.stringify(frame?.data.pendingTurns));
    ok('the pending turn names the read-only reason', pending?.readOnlyReason === 'read-only-link', JSON.stringify(pending));
    ok('the pending turn can be removed from this canvas', pending?.canRemove === true, JSON.stringify(pending));
    ok('the canvas did not auto-replay the pending turn', sends === 0, String(sends));
    await canvas.removePendingTurn('s1', nodeId);
    const after = await loadCanvasDocument(storage, 'canvas-link');
    ok('removing the pending turn drops its document ref', after?.pendingTurns.length === 0, JSON.stringify(after?.pendingTurns));
    ok('removing the pending turn drops its node', canvas.nodes().every((node) => node.id !== nodeId), JSON.stringify(canvas.nodes().map((node) => node.id)));
    ok('removing the pending turn never calls the provider', sends === 0, String(sends));
    canvas.dispose();
  }

  console.log('\nThe abnormal states expose their exact exits');
  {
    // One row per matrix state: the reason/state and the action the frame
    // actually offers. `openReason` means the jump is blocked; `openAllowed`
    // means the read-only frame still points at a live session (#46).
    const cases = [
      {
        label: 'orphaned',
        snapshot: { status: 'orphaned', providerSessionId: 'p-1', generation: 2 },
        expect: { canReimport: true, canForget: true, openReason: 'orphaned' },
        actions: ['onReimport', 'onForget'],
      },
      {
        label: 'unregistered',
        snapshot: { status: 'unregistered', providerSessionId: 'p-1', generation: 1 },
        expect: { canReimport: true, canForget: false, openReason: 'unregistered' },
        actions: ['onReimport'],
      },
      {
        label: 'unregistered-no-source',
        snapshot: { status: 'unregistered' },
        expect: { canReimport: false, canForget: false, openReason: 'unregistered' },
        actions: [],
      },
      {
        label: 'locked-unverified',
        snapshot: { status: 'locked', lease: 'observed', lockReason: 'unverified', providerSessionId: 'p-1', generation: 1 },
        expect: { canRecheck: true, canForceUnlock: true, canImportGeneration: false, openAllowed: true },
        actions: ['onRecheck'],
      },
      {
        label: 'locked-source-busy',
        snapshot: { status: 'locked', lease: 'observed', lockReason: 'source-busy' },
        expect: { canRecheck: true, canForceUnlock: false, openAllowed: true },
        actions: ['onRecheck'],
      },
      {
        label: 'divergence',
        snapshot: {
          status: 'divergence', lease: 'owned', providerSessionId: 'p-1', generation: 1,
          divergence: { providerLeaf: 'leaf-9', anchorLeaf: 'leaf-4' },
        },
        expect: { canRecheck: false, canImportGeneration: true, canIgnoreExternalTurns: true, openAllowed: true },
        actions: ['onImportGeneration', 'onIgnoreExternalTurns'],
      },
      {
        label: 'partial',
        snapshot: {
          status: 'idle',
          redos: [{
            sourceTurnRef: { sessionId: 's1', turnId: 'turn-1' }, childSessionId: 's2',
            status: 'partial', skippedLinks: [], failedStep: 'rewind', affectedFiles: ['a.ts'],
          }],
        },
        expect: { redoPartialChild: 's2' },
        actions: [],
      },
      {
        label: 'read-only-link',
        snapshot: { status: 'idle', lease: 'owned', homeCanvasId: 'other-canvas' },
        expect: { homeState: 'link', canMakeHome: true, openAllowed: true },
        actions: ['onMakeHome', 'onOpenHomeCanvas'],
      },
      {
        label: 'tombstone',
        snapshot: { status: 'tombstone' },
        expect: { canUnbind: true, openReason: 'tombstone' },
        actions: ['onUnbind'],
      },
    ];
    for (const scenario of cases) {
      const storage = memoryStorage();
      await seedCanvas(storage, `canvas-${scenario.label}`, { sessionId: 's1' });
      const canvas = new SessionCanvas({
        provider: {
          provider: 'claude', capabilities: () => ({}),
          async read() { return snapshot(scenario.snapshot); },
          async *events() {},
          async send() { throw new Error('no'); },
          async releaseRuntime() {},
          async importGeneration() { return { sessionId: 's2', generation: 3 }; },
          async recheckAndTakeOver() {},
          async ignoreExternalTurns() {},
          async migrateHome() { return { previous: 'other-canvas' }; },
          async forgetSession() { return true; },
          openSession: async (sessionId) => ({ sessionId, state: scenario.label }),
        },
        storage,
        canvasId: `canvas-${scenario.label}`,
        onOpenSession: () => {},
      });
      await canvas.load();
      const frame = canvas.nodes().find((node) => node.data.stepKind === 'session-frame');
      for (const [key, value] of Object.entries(scenario.expect)) {
        if (key === 'openReason') {
          ok(`${scenario.label}: opening the DSH session is disabled with its reason`,
            frame?.data.canOpenSession === false && frame.data.openSessionDisabledReason === value,
            JSON.stringify({ can: frame?.data.canOpenSession, reason: frame?.data.openSessionDisabledReason }));
        } else if (key === 'openAllowed') {
          ok(`${scenario.label}: the frame can still open the native session`,
            frame?.data.canOpenSession === value, JSON.stringify({ can: frame?.data.canOpenSession }));
        } else if (key === 'homeState') {
          ok(`${scenario.label}: the frame is a ${value}`,
            frame?.data.homeState === value, JSON.stringify({ homeState: frame?.data.homeState }));
        } else if (key === 'redoPartialChild') {
          ok(`${scenario.label}: the partial redo names its child session`,
            frame?.data.redoPartial?.childSessionId === value, JSON.stringify(frame?.data.redoPartial));
        } else {
          ok(`${scenario.label}: ${key} is ${value}`, frame?.data[key] === value, JSON.stringify({ [key]: frame?.data[key] }));
        }
      }
      for (const action of scenario.actions) {
        ok(`${scenario.label}: offers ${action}`, typeof frame?.data[action] === 'function', typeof frame?.data[action]);
      }
      canvas.dispose();
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
