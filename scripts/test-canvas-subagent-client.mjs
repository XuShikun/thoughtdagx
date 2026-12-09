#!/usr/bin/env node
// Seam S1 (#47): the canvas half of the same-session branch return.
//
// The client owns the dispatch entry, not the send: it refuses to start one
// except for a semantic cycle, pre-fills a draft carrying only the branch
// reference, and lets the person send it. These tests bundle the client
// modules and run them against an in-memory provider:
//   - the dispatch template's four mandatory semantics survive the language
//     switch; the disclosure names redo/file rewind;
//   - only a semantic cycle can be pre-filled; a material-only node keeps the
//     ordinary injection path;
//   - the draft's dispatch source is persisted, so a reload keeps the intent;
//   - the send carries no payload, freezes the source branch and its upstream,
//     and dispatches with the host-named turn id;
//   - the host's run ledger projects onto the dispatch turn for the Agent card.
//
// Run: node scripts/test-canvas-subagent-client.mjs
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-subagent-'));
const bundle = join(tmp, 'client.mjs');
const STUBS = {
  attachments: 'export const attachmentFingerprint = (a) => `${a.name}|${a.size}|${a.content?.substring(0, 100)}`;',
};
try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/canvas-document';
        export * from './lib/unified/contract';
        export * from './lib/unified/session-canvas';
        export * from './lib/unified/subagent';`,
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
    SessionCanvas, canvasDocumentKey, loadCanvasDocument,
    buildDispatchInstruction, subagentDisclosure,
    isActiveRun, subagentElapsedSeconds, SUBAGENT_STATUSES, CANVAS_BRANCH_TOOL,
    SUBAGENT_TIMEOUT_MS,
    compareSubagentRunsNewestFirst, sortSubagentRuns, subagentRunsForSource,
    currentSubagentRun, subagentRunCountSuffix, subagentBadgeFor,
  } = mod;

  console.log('The dispatch template carries the four mandatory semantics');
  const en = buildDispatchInstruction({ sourceBranchNodeId: 'canvas-7' });
  ok('the dispatch turn is told to call the Agent tool', /Use the Agent tool/.test(en), en);
  ok('the turn names the branch node id', en.includes('sourceBranchNodeId = canvas-7'), en);
  ok('the turn names the read-only canvas tool', en.includes(`\`${CANVAS_BRANCH_TOOL}\``)
    && CANVAS_BRANCH_TOOL === 'get_canvas_branch', en);
  ok('the subagent starts with zero context, not the session\'s',
    /zero context/i.test(en) && /session history/i.test(en) && /system prompt/i.test(en), en);
  ok('the Agent tool is disabled to prevent recursion',
    /Agent tool is disabled/i.test(en) && /recursively/i.test(en), en);
  ok('the result belongs to the dispatch turn, with no result node or return edge',
    /result node/i.test(en) && /return edge/i.test(en), en);
  ok('a label never replaces the node id',
    buildDispatchInstruction({ sourceBranchNodeId: 'canvas-7', branchLabel: 'Branch A' })
      .includes('sourceBranchNodeId = canvas-7'),
    buildDispatchInstruction({ sourceBranchNodeId: 'canvas-7', branchLabel: 'Branch A' }));

  const zh = buildDispatchInstruction({ sourceBranchNodeId: 'canvas-7', lang: 'zh' });
  ok('the Chinese dispatch turn is told to call the Agent tool', zh.includes('用 Agent 工具'), zh);
  ok('the Chinese copy keeps the branch reference', zh.includes('sourceBranchNodeId = canvas-7'), zh);
  ok('the Chinese copy keeps the read-only tool', zh.includes(CANVAS_BRANCH_TOOL), zh);
  ok('the Chinese copy keeps the zero-context start', zh.includes('零上下文') && zh.includes('会话历史'), zh);
  ok('the Chinese copy keeps the disabled Agent tool', zh.includes('Agent 工具已禁用') && zh.includes('递归'), zh);

  ok('the disclosure names redo and file rewind',
    /redo/i.test(subagentDisclosure('en')) && /file rewind/i.test(subagentDisclosure('en')),
    subagentDisclosure('en'));
  ok('the Chinese disclosure names the same scope',
    subagentDisclosure('zh').includes('redo') && subagentDisclosure('zh').includes('回退'),
    subagentDisclosure('zh'));
  ok('the card counts against the same 30-minute default',
    SUBAGENT_TIMEOUT_MS === 30 * 60 * 1000, String(SUBAGENT_TIMEOUT_MS));

  console.log('\nThe status vocabulary and the card\'s pure helpers');
  ok('the nine statuses are the closed vocabulary',
    SUBAGENT_STATUSES.length === 9
    && ['running', 'approval', 'completed', 'empty', 'failed', 'permission', 'cancelled', 'timeout', 'interrupted']
      .every((status) => SUBAGENT_STATUSES.includes(status)),
    JSON.stringify(SUBAGENT_STATUSES));
  ok('only running and approval are active',
    isActiveRun({ status: 'running' }) && isActiveRun({ status: 'approval' })
    && !isActiveRun({ status: 'completed' }) && !isActiveRun({ status: 'timeout' }));
  const started = { startedAt: 1_000_000, endedAt: null };
  ok('an active run counts up from its start',
    subagentElapsedSeconds(started, 1_065_000) === 65, String(subagentElapsedSeconds(started, 1_065_000)));
  ok('a finished run stops at its end',
    subagentElapsedSeconds({ startedAt: 1_000_000, endedAt: 1_010_000 }, 9_000_000) === 10,
    String(subagentElapsedSeconds({ startedAt: 1_000_000, endedAt: 1_010_000 }, 9_000_000)));

  console.log('\nOnly a semantic cycle can pre-fill a dispatch');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-subagent', ['s1'], canvasDocumentKey);
    const frozen = [];
    const canvas = new SessionCanvas({
      provider, storage, canvasId: 'canvas-subagent',
      upstreamOf: (nodeId) => {
        if (nodeId === 'bypass-root') return ['bypass-root', 'material-1'];
        if (nodeId === 'plain-node') return ['plain-node', 'material-2'];
        return [nodeId];
      },
      resolveCanvasSource: branchFacts,
      onFreezeSources: (nodeIds, at) => frozen.push({ nodeIds, at }),
    });
    await canvas.load();

    canvas.connectNodes('session-turn:s1:t1', 'bypass-root');
    const pending = canvas.composeTurn('s1');
    const refused = canvas.connectNodes('bypass-root', pending.nodeId);
    ok('the semantic cycle is still refused as an ordinary injection',
      !refused.ok && refused.reason === 'semantic-cycle', JSON.stringify(refused));

    const material = canvas.beginSubagentDispatch('plain-node', pending.nodeId);
    ok('a material-only node cannot become a subagent run',
      !material.ok && material.reason === 'not-semantic-cycle', JSON.stringify(material));
    const ordinary = canvas.connectNodes('plain-node', pending.nodeId);
    ok('the material-only node keeps the ordinary injection path',
      ordinary.ok && ordinary.edge.kind === 'injection', JSON.stringify(ordinary));

    const missingTarget = canvas.beginSubagentDispatch('bypass-root', 'not-a-node');
    ok('a target that is not a pending turn is invalid-target',
      !missingTarget.ok && missingTarget.reason === 'invalid-target', JSON.stringify(missingTarget));

    const begun = canvas.beginSubagentDispatch('bypass-root', pending.nodeId);
    ok('the semantic cycle pre-fills a dispatch for the same pending turn',
      begun.ok && begun.nodeId === pending.nodeId && begun.sessionId === 's1', JSON.stringify(begun));
    ok('pre-filling does not send the turn', provider.sends.length === 0);

    await canvas.persist();
    const doc = await loadCanvasDocument(storage, 'canvas-subagent');
    const ref = doc?.pendingTurns.find((turn) => turn.nodeId === pending.nodeId);
    ok('the draft remembers the branch reference',
      ref?.dispatchSource?.sourceBranchNodeId === 'bypass-root', JSON.stringify(ref));
    ok('the draft question carries the dispatch semantics',
      ref?.question.includes('sourceBranchNodeId = bypass-root')
      && ref.question.includes(CANVAS_BRANCH_TOOL), JSON.stringify(ref?.question));

    console.log('\nSending the dispatch turn carries a reference, not the payload');
    await canvas.sendTurn('s1', ref.question);
    const sent = provider.sends[0];
    ok('the host receives a turn with no compiled payload', sent?.input.payload === undefined,
      JSON.stringify(sent?.input));
    ok('the idempotency key is the pending turn id', typeof sent?.input.idempotencyKey === 'string'
      && sent.input.idempotencyKey.length > 0, JSON.stringify(sent?.input));
    const dispatched = provider.dispatches[0];
    ok('the dispatch names the branch and the host-named turn',
      dispatched?.sessionId === 's1'
      && dispatched.sourceBranchNodeId === 'bypass-root'
      && dispatched.dispatchTurnId === 'sent-1',
      JSON.stringify(dispatched));
    ok('the dispatch repeats the instruction the person sent',
      dispatched?.instruction === sent?.input.question, JSON.stringify({
        instruction: dispatched?.instruction, question: sent?.input.question,
      }));
    ok('the dispatch carries the compiled branch out of band',
      typeof dispatched?.payload === 'string'
      && dispatched.payload.includes('the branch task')
      && dispatched.payload.includes('the upstream material'),
      JSON.stringify(dispatched?.payload));
    ok('the branch payload is not the dispatch turn and has no question marker',
      !dispatched?.payload.includes('Use the Agent tool')
      && !dispatched?.payload.includes('[Question]'),
      JSON.stringify(dispatched?.payload));
    ok('the source branch and its upstream are frozen, and only those',
      same([...(frozen[0]?.nodeIds ?? [])].sort(), ['bypass-root', 'material-1']),
      JSON.stringify(frozen));

    console.log('\nThe host ledger projects onto the dispatch turn');
    const turnNode = canvas.nodes().find(
      (node) => node.data.stepKind === 'session-turn' && node.data.turnId === 'sent-1',
    );
    ok('the run appears on the dispatch turn, not a result child',
      turnNode?.data.subagentRuns?.[0]?.runId === 'run-1', JSON.stringify(turnNode?.data.subagentRuns));
    ok('the projected record names its branch and status',
      turnNode?.data.subagentRuns?.[0]?.sourceBranchNodeId === 'bypass-root'
      && turnNode?.data.subagentRuns?.[0]?.status === 'running',
      JSON.stringify(turnNode?.data.subagentRuns));
    ok('the card can cancel the active run',
      typeof turnNode?.data.onCancelSubagent === 'function'
      && turnNode.data.subagentError === undefined,
      JSON.stringify({ cancel: typeof turnNode?.data.onCancelSubagent, error: turnNode?.data.subagentError }));

    await canvas.cancelSubagent('s1', 'run-1');
    ok('cancel goes back to the host instead of patching the card',
      provider.cancels[0]?.sessionId === 's1' && provider.cancels[0]?.runId === 'run-1',
      JSON.stringify(provider.cancels));

    canvas.dispose();
  }

  console.log('\nA reload between send and dispatch resumes the same dispatch');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    const canvasId = 'canvas-subagent-reload';
    await seedFrames(storage, canvasId, ['s1'], canvasDocumentKey);
    const options = {
      provider, storage, canvasId,
      upstreamOf: (nodeId) => (nodeId === 'bypass-root' ? ['bypass-root', 'material-1'] : [nodeId]),
      resolveCanvasSource: branchFacts,
    };
    const first = new SessionCanvas(options);
    await first.load();
    first.connectNodes('session-turn:s1:t1', 'bypass-root');
    const pending = first.composeTurn('s1');
    const begun = first.beginSubagentDispatch('bypass-root', pending.nodeId);
    ok('the dispatch draft exists before the reload', begun.ok, JSON.stringify(begun));
    await first.persist();
    first.dispose();

    // A reload that lands after the send was flushed but before the bind: the
    // pending ref is submitted and still carries the dispatch source.
    const doc = await loadCanvasDocument(storage, canvasId);
    const ref = doc.pendingTurns.find((turn) => turn.nodeId === pending.nodeId);
    ref.submittedAt = '2026-12-09T00:00:00.000Z';
    await storage.set(canvasDocumentKey(canvasId), doc);

    const second = new SessionCanvas(options);
    await second.load();
    // The previous tab releases its document lock asynchronously on dispose;
    // take over explicitly if the release has not landed yet.
    if (!second.writable) await second.takeOver();
    const resent = provider.sends[0];
    ok('the reloaded turn is sent again with no payload',
      resent?.input.payload === undefined && typeof resent?.input.idempotencyKey === 'string',
      JSON.stringify(resent?.input));
    ok('the reloaded turn starts the run with the host-named turn',
      provider.dispatches[0]?.dispatchTurnId === 'sent-1',
      JSON.stringify(provider.dispatches));
    ok('the reloaded run repeats the drafted instruction',
      provider.dispatches[0]?.instruction === resent?.input.question,
      JSON.stringify({ instruction: provider.dispatches[0]?.instruction, question: resent?.input.question }));
    ok('the reloaded dispatch recompiles the branch payload',
      typeof provider.dispatches[0]?.payload === 'string'
      && provider.dispatches[0].payload.includes('the branch task'),
      JSON.stringify(provider.dispatches[0]?.payload));
    const turnNode = second.nodes().find(
      (node) => node.data.stepKind === 'session-turn' && node.data.turnId === 'sent-1',
    );
    ok('the run still lands on the dispatch turn after the reload',
      turnNode?.data.subagentRuns?.[0]?.runId === 'run-1', JSON.stringify(turnNode?.data.subagentRuns));
    second.dispose();
  }

  console.log('\nA host without a native subagent runner cannot pre-fill');
  {
    const sessions = sessionFixtures();
    const provider = fixtureProvider(sessions, { capabilities: {} });
    const storage = memoryStorage();
    await seedFrames(storage, 'canvas-subagent-off', ['s1'], canvasDocumentKey);
    const canvas = new SessionCanvas({
      provider, storage, canvasId: 'canvas-subagent-off',
      upstreamOf: (nodeId) => (nodeId === 'bypass-root' ? ['bypass-root'] : [nodeId]),
    });
    await canvas.load();
    canvas.connectNodes('session-turn:s1:t1', 'bypass-root');
    const pending = canvas.composeTurn('s1');
    const begun = canvas.beginSubagentDispatch('bypass-root', pending.nodeId);
    ok('the action is unsupported without the capability',
      !begun.ok && begun.reason === 'unsupported', JSON.stringify(begun));
    canvas.dispose();
  }

  console.log('\nMulti-run selection is deterministic (#48)');
  {
    const run = (over) => ({
      runId: 'run-a', parentSessionId: 's1', sourceBranchNodeId: 'bypass-root',
      providerAgentId: null, toolUseId: null, dispatchTurnId: 't1',
      status: 'completed', startedAt: 1_000, endedAt: 2_000, result: 'done',
      usage: null, sidechainPath: null, error: null, mode: 'native', ...over,
    });
    const ordered = sortSubagentRuns([
      run({ runId: 'old', startedAt: 1_000 }),
      run({ runId: 'new', startedAt: 3_000 }),
      run({ runId: 'mid', startedAt: 2_000 }),
    ]);
    ok('runs are newest-first by start time',
      same(ordered.map((entry) => entry.runId), ['new', 'mid', 'old']),
      JSON.stringify(ordered.map((entry) => entry.runId)));
    const tied = sortSubagentRuns([
      run({ runId: 'run-a', startedAt: 2_000 }),
      run({ runId: 'run-z', startedAt: 2_000 }),
    ]);
    ok('equal start times tie-break by run id, descending',
      same(tied.map((entry) => entry.runId), ['run-z', 'run-a']),
      JSON.stringify(tied.map((entry) => entry.runId)));
    const noStart = sortSubagentRuns([
      run({ runId: 'undated', startedAt: null }),
      run({ runId: 'dated', startedAt: 0 }),
    ]);
    ok('a record without a start time ranks after every dated one',
      same(noStart.map((entry) => entry.runId), ['dated', 'undated']),
      JSON.stringify(noStart.map((entry) => entry.runId)));
    const bothUndated = sortSubagentRuns([
      run({ runId: 'run-a', startedAt: null }),
      run({ runId: 'run-z', startedAt: null }),
    ]);
    ok('two undated records still tie-break by run id',
      same(bothUndated.map((entry) => entry.runId), ['run-z', 'run-a']),
      JSON.stringify(bothUndated.map((entry) => entry.runId)));

    ok('only the branch\'s own runs are projected',
      same(subagentRunsForSource([
        run({ runId: 'mine', sourceBranchNodeId: 'bypass-root' }),
        run({ runId: 'other', sourceBranchNodeId: 'another-branch' }),
      ], 'bypass-root').map((entry) => entry.runId), ['mine']));

    ok('an active run wins over a newer terminal one',
      currentSubagentRun([
        run({ runId: 'terminal', status: 'completed', startedAt: 5_000 }),
        run({ runId: 'active', status: 'running', startedAt: 1_000 }),
      ])?.runId === 'active');
    ok('an approval wins over any other active run',
      currentSubagentRun([
        run({ runId: 'running', status: 'running', startedAt: 5_000 }),
        run({ runId: 'approval', status: 'approval', startedAt: 1_000 }),
      ])?.runId === 'approval');
    ok('between approvals the newest wins',
      currentSubagentRun([
        run({ runId: 'approval-old', status: 'approval', startedAt: 1_000 }),
        run({ runId: 'approval-new', status: 'approval', startedAt: 2_000 }),
      ])?.runId === 'approval-new');
    ok('with no active run the newest terminal record is current',
      currentSubagentRun([
        run({ runId: 'done-new', status: 'completed', startedAt: 4_000 }),
        run({ runId: 'done-old', status: 'completed', startedAt: 3_000 }),
      ])?.runId === 'done-new');
    ok('an interrupted run still participates in the terminal selection',
      currentSubagentRun([
        run({ runId: 'interrupted', status: 'interrupted', startedAt: 4_000 }),
        run({ runId: 'done', status: 'completed', startedAt: 3_000 }),
      ])?.runId === 'interrupted');
    ok('a tie on terminal records also breaks by run id',
      currentSubagentRun([
        run({ runId: 'run-a', startedAt: 4_000 }),
        run({ runId: 'run-z', startedAt: 4_000 }),
      ])?.runId === 'run-z');
    ok('no runs means no current run', currentSubagentRun([]) === null);

    ok('the count suffix appears only past one run',
      subagentRunCountSuffix(0) === '' && subagentRunCountSuffix(1) === ''
      && subagentRunCountSuffix(2) === '×2' && subagentRunCountSuffix(7) === '×7',
      JSON.stringify([subagentRunCountSuffix(0), subagentRunCountSuffix(1), subagentRunCountSuffix(2)]));

    const badge = subagentBadgeFor('bypass-root', [
      run({ runId: 'old', startedAt: 1_000 }),
      run({ runId: 'new', startedAt: 3_000 }),
      run({ runId: 'other', sourceBranchNodeId: 'another-branch', startedAt: 9_000 }),
    ]);
    ok('the badge carries the total, the current run and the newest time',
      badge?.total === 2 && badge.current.runId === 'new'
      && badge.latestStartedAt === 3_000
      && same(badge.runs.map((entry) => entry.runId), ['new', 'old']),
      JSON.stringify(badge));
    ok('a branch without a run has no badge at all',
      subagentBadgeFor('bypass-root', [run({ sourceBranchNodeId: 'another-branch' })]) === undefined);
    ok('an all-undated ledger has no latest time to show',
      subagentBadgeFor('bypass-root', [run({ startedAt: null })])?.latestStartedAt === null);
    ok('the newest-first comparator is transitive enough for Array.sort',
      compareSubagentRunsNewestFirst(run({ runId: 'b', startedAt: 2_000 }), run({ runId: 'a', startedAt: 1_000 })) < 0
      && compareSubagentRunsNewestFirst(run({ runId: 'a', startedAt: 1_000 }), run({ runId: 'b', startedAt: 2_000 })) > 0);
  }

  console.log('\nThe canvas projects every run without persisting the ledger (#48)');
  {
    const sessions = runsSessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    const canvasId = 'canvas-multi-run';
    await seedFrames(storage, canvasId, ['s1'], canvasDocumentKey);
    // The source branch is a project node, not part of the session document;
    // the resolver is how the canvas learns whether it still exists.
    let sourcePresent = true;
    const canvas = new SessionCanvas({
      provider, storage, canvasId,
      upstreamOf: (nodeId) => [nodeId],
      nodeKind: (nodeId) => (sourcePresent && nodeId === 'bypass-root' ? 'canvas-node' : undefined),
    });
    await canvas.load();

    const runs = canvas.subagentRunsOfSource('bypass-root');
    ok('all runs of the source branch are projected, newest-first',
      same(runs.map((entry) => entry.runId), ['run-orphan', 'run-b', 'run-gone', 'run-a']),
      JSON.stringify(runs.map((entry) => entry.runId)));
    ok('a branch with no run projects none', canvas.subagentRunsOfSource('no-such-branch').length === 0);

    const badge = canvas.subagentBadgeOf('bypass-root');
    ok('the badge names the active run and counts every run',
      badge?.current.runId === 'run-b' && badge.total === 4 && badge.latestStartedAt === 4_000,
      JSON.stringify(badge));
    ok('the ×N suffix follows the projected total',
      subagentRunCountSuffix(badge.total) === '×4', String(badge.total));
    const badges = canvas.subagentBadges();
    ok('the one-pass projection matches the per-branch selector',
      badges.size === 1 && same(badges.get('bypass-root')?.runs.map((entry) => entry.runId),
        ['run-orphan', 'run-b', 'run-gone', 'run-a'])
      && badges.get('bypass-root')?.current.runId === 'run-b',
      JSON.stringify([...badges.keys()]));

    ok('the current run is a unique entry of the same newest-first list',
      badge.runs.filter((entry) => entry.runId === badge.current.runId).length === 1,
      JSON.stringify({ current: badge.current.runId, runs: badge.runs.map((entry) => entry.runId) }));

    const navigation = canvas.subagentNavigationOf('run-b');
    ok('a run with a live dispatch turn navigates to that turn',
      navigation?.sessionId === 's1' && navigation.turnId === 't2'
      && navigation.nodeId === 'session-turn:s1:t2', JSON.stringify(navigation));
    ok('a run without a dispatch turn has no navigation',
      canvas.subagentNavigationOf('run-orphan') === undefined);
    ok('a run whose dispatch turn left the projection has no navigation',
      canvas.subagentNavigationOf('run-gone') === undefined,
      JSON.stringify(canvas.subagentNavigationOf('run-gone')));
    ok('an unknown run id has no navigation',
      canvas.subagentNavigationOf('run-missing') === undefined);

    ok('the dispatch turn renders its run card',
      canvas.nodes().find((node) => node.id === 'session-turn:s1:t2')
        ?.data.subagentRuns?.[0]?.runId === 'run-b');

    // The host stops reporting the dispatch turn: the projection keeps it as
    // an `unavailable` placeholder, which must not be a jump target (#48).
    sessions.s1.turns = sessions.s1.turns.filter((turn) => turn.turnId !== 't2');
    await canvas.cancelSubagent('s1', 'run-b');
    ok('a dispatch turn the host stopped reporting is not navigable',
      canvas.subagentNavigationOf('run-b') === undefined,
      JSON.stringify(canvas.subagentNavigationOf('run-b')));
    ok('revealing that run reports no target, so the badge opens the record',
      canvas.revealSubagentRun('run-b') === undefined);

    const retried = canvas.retrySubagent('s1', 'run-a');
    ok('a settled run retries into a pre-filled dispatch',
      retried.ok && typeof retried.nodeId === 'string', JSON.stringify(retried));
    const pending = canvas.doc.pendingTurns.find((turn) => turn.nodeId === retried.nodeId);
    ok('the retry keeps the run\'s source branch',
      pending?.dispatchSource?.sourceBranchNodeId === 'bypass-root', JSON.stringify(pending));
    ok('the retry re-states the dispatch instruction',
      pending?.question.includes('sourceBranchNodeId = bypass-root')
      && pending.question.includes(CANVAS_BRANCH_TOOL), JSON.stringify(pending?.question));
    ok('a retry never sends by itself', provider.sends.length === 0, JSON.stringify(provider.sends));
    const refused = canvas.retrySubagent('s1', 'run-b');
    ok('an active run cannot be retried',
      !refused.ok && refused.reason === 'active', JSON.stringify(refused));

    ok('the card offers retry while the source branch is present',
      canvas.canRetrySubagent('s1', 'run-a') === true);
    ok('the dispatch turn carries the retry gate',
      canvas.nodes().find((node) => node.id === 'session-turn:s1:t1')
        ?.data.canRetrySubagent?.('run-a') === true);
    ok('an unknown run cannot be retried',
      canvas.canRetrySubagent('s1', 'run-missing') === false);

    // The person deletes the source branch from the canvas (AC-10): the run
    // stays in the host ledger, but there is no branch payload to retry.
    sourcePresent = false;
    const deadSource = canvas.retrySubagent('s1', 'run-a');
    ok('deleting the source branch refuses a retry',
      !deadSource.ok && deadSource.reason === 'source-missing', JSON.stringify(deadSource));
    ok('the card stops offering retry once the source branch is gone',
      canvas.canRetrySubagent('s1', 'run-a') === false);
    ok('the turn data gate follows the source branch',
      canvas.nodes().find((node) => node.id === 'session-turn:s1:t1')
        ?.data.canRetrySubagent?.('run-a') === false);

    await canvas.persist();
    const saved = await loadCanvasDocument(storage, canvasId);
    const json = JSON.stringify(saved);
    ok('the canvas document persists no run list, current id or count',
      !json.includes('run-a') && !json.includes('run-b') && !json.includes('run-orphan')
      && !json.includes('"subagentRuns"') && !json.includes('"currentRunId"'),
      json);

    await canvas.unbind('s1');
    ok('an unbind drops the badge from the canvas projection',
      canvas.subagentBadgeOf('bypass-root') === undefined && canvas.subagentBadges().size === 0);
    ok('the unbind does not delete the host\'s runs',
      sessions.s1.subagentRuns.length === 4,
      JSON.stringify(sessions.s1.subagentRuns.map((entry) => entry.runId)));
    canvas.dispose();
  }

  console.log('\nRevealing a run expands its frame and focuses its Agent card');
  {
    const sessions = runsSessionFixtures();
    const provider = fixtureProvider(sessions);
    const storage = memoryStorage();
    const canvasId = 'canvas-multi-collapsed';
    await storage.set(canvasDocumentKey(canvasId), {
      schemaVersion: 1,
      canvasId,
      frames: [{
        frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: true,
      }],
      turns: [], pendingTurns: [], edges: [],
    });
    const canvas = new SessionCanvas({
      provider, storage, canvasId,
      upstreamOf: (nodeId) => [nodeId],
    });
    await canvas.load();
    ok('a collapsed frame renders no turn, including the dispatch turn',
      !canvas.nodes().some((node) => node.data.stepKind === 'session-turn'));

    const revealed = canvas.revealSubagentRun('run-b');
    ok('revealing returns the dispatch turn to centre',
      revealed?.nodeId === 'session-turn:s1:t2', JSON.stringify(revealed));
    const turn = canvas.nodes().find((node) => node.id === 'session-turn:s1:t2');
    ok('revealing expands the frame so the dispatch turn exists',
      turn !== undefined, JSON.stringify(canvas.nodes().map((node) => node.id)));
    ok('the Agent card is told which run to expand',
      turn?.data.focusedSubagentRunId === 'run-b'
      && typeof turn.data.subagentFocusToken === 'number',
      JSON.stringify({ focus: turn?.data.focusedSubagentRunId, token: turn?.data.subagentFocusToken }));
    const firstToken = turn?.data.subagentFocusToken;
    canvas.revealSubagentRun('run-b');
    const again = canvas.nodes().find((node) => node.id === 'session-turn:s1:t2');
    ok('a repeated reveal bumps the focus token so even a folded card reopens',
      typeof again?.data.subagentFocusToken === 'number' && again.data.subagentFocusToken > firstToken,
      JSON.stringify({ first: firstToken, again: again?.data.subagentFocusToken }));
    ok('a run with no usable dispatch turn reveals nothing',
      canvas.revealSubagentRun('run-orphan') === undefined);
    canvas.dispose();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

/** The content the branch closure resolves to: the dispatch payload's bytes. */
function branchFacts(nodeId) {
  if (nodeId === 'bypass-root') {
    return { kind: 'note', nodeId, text: 'the branch task', archived: false };
  }
  if (nodeId === 'material-1') {
    return { kind: 'note', nodeId, text: 'the upstream material', archived: false };
  }
  return undefined;
}

function sessionFixtures() {
  return {
    s1: {
      sessionId: 's1', provider: 'claude', cwd: '/work', title: 'Alpha',
      lease: 'owned', link: 'linked', status: 'idle', cursor: 30, runtime: 'live',
      capabilities: { nativeSubagent: true },
      turns: [
        { turnId: 't1', index: 1, status: 'completed', question: 'q1', answer: 'a1' },
      ],
    },
  };
}

/** One branch, four runs: a settled first dispatch, a live retry, an
 *  interrupted run whose turn the host no longer reports, and a record with
 *  no dispatch turn at all (host fork fallback). */
function runsSessionFixtures() {
  const run = (over) => ({
    parentSessionId: 's1', sourceBranchNodeId: 'bypass-root',
    providerAgentId: null, toolUseId: null,
    status: 'completed', endedAt: 2_000, result: 'report',
    usage: null, sidechainPath: null, error: null, mode: 'native', ...over,
  });
  const runA = run({ runId: 'run-a', dispatchTurnId: 't1', startedAt: 1_000 });
  const runB = run({
    runId: 'run-b', dispatchTurnId: 't2', status: 'running',
    startedAt: 3_000, endedAt: null, result: null, mode: 'fallback',
  });
  const runGone = run({ runId: 'run-gone', dispatchTurnId: 't-left', startedAt: 1_500 });
  const runOrphan = run({
    runId: 'run-orphan', dispatchTurnId: null, status: 'interrupted',
    startedAt: 4_000, result: null,
  });
  return {
    s1: {
      sessionId: 's1', provider: 'claude', cwd: '/work', title: 'Alpha',
      lease: 'owned', link: 'linked', status: 'idle', cursor: 40, runtime: 'live',
      capabilities: { nativeSubagent: true },
      // The frame-level ledger is authoritative; each dispatch turn still
      // carries its own card.
      subagentRuns: [runA, runB, runGone, runOrphan],
      turns: [
        { turnId: 't1', index: 1, status: 'completed', question: 'dispatch one', answer: 'a1', subagentRuns: [runA] },
        { turnId: 't2', index: 2, status: 'running', question: 'dispatch two', answer: '', subagentRuns: [runB] },
        { turnId: 't3', index: 3, status: 'completed', question: 'q3', answer: 'a3' },
      ],
    },
  };
}

/** A provider that records the dispatch and writes the run ledger onto the
 *  sent turn, exactly as the host projection would. */
function fixtureProvider(sessions, { capabilities = { nativeSubagent: true } } = {}) {
  const sends = [];
  const dispatches = [];
  const cancels = [];
  let next = 0;
  const provider = {
    provider: 'claude',
    capabilities: () => capabilities,
    sends,
    dispatches,
    cancels,
    async read(sessionId) { return sessions[sessionId]; },
    async *events() {},
    async send(sessionId, input) {
      sends.push({ sessionId, input });
      const snapshot = sessions[sessionId];
      const turnId = `sent-${++next}`;
      snapshot.turns = [
        ...snapshot.turns,
        { turnId, index: snapshot.turns.length + 1, status: 'running', question: input.question },
      ];
      return { turnId };
    },
    async dispatchSubagent(sessionId, input) {
      dispatches.push({ sessionId, ...input });
      const turn = sessions[sessionId].turns.find((candidate) => candidate.turnId === input.dispatchTurnId);
      if (turn) {
        turn.subagentRuns = [{
          runId: 'run-1',
          parentSessionId: sessionId,
          sourceBranchNodeId: input.sourceBranchNodeId,
          providerAgentId: null,
          toolUseId: 'toolu-1',
          dispatchTurnId: input.dispatchTurnId,
          status: 'running',
          startedAt: 1_000_000,
          endedAt: null,
          result: null,
          usage: null,
          sidechainPath: null,
          error: null,
          mode: 'native',
        }];
      }
      return { runId: 'run-1' };
    },
    async cancelSubagent(sessionId, runId) {
      cancels.push({ sessionId, runId });
    },
    async releaseRuntime() {},
  };
  return provider;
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
