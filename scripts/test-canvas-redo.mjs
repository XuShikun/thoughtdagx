#!/usr/bin/env node
// Seam S2 (#37): the host's redo recipe over a fake DSH host.
//
// Redo composes a fork (or an empty child for turn 1) with a file rewind of
// the source turn. The driver owns the preflight order, the two dry-runs and
// their token, the partial record, the stale marker on the old session and
// the ledger entries. The file-rewind primitive is injected; this ticket
// consumes it and never invents an adapter.
//
// Run: node scripts/test-canvas-redo.mjs
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const noop = () => {};

const { createRedoDriver } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'redo-driver.js')).href);
const { createStorageRegistry } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'session-registry.js')).href);
const { SessionError } = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'contract.js')).href);

/** The two-layout stand-in the registry expects. */
function fakeStorageDomain(medium = {}) {
  return {
    medium,
    async open(spec) {
      const stored = medium[spec.name] ?? { version: spec.version, tables: {} };
      const tables = new Map();
      for (const [table, tableSpec] of Object.entries(spec.tables)) {
        const records = new Map();
        for (const [key, raw] of Object.entries(stored.tables?.[table] ?? {})) {
          records.set(key, tableSpec.valueSchema.parse(raw));
        }
        tables.set(table, records);
      }
      return {
        name: spec.name,
        table(name) {
          const records = tables.get(name);
          const publish = () => {
            medium[spec.name] = {
              version: spec.version,
              tables: Object.fromEntries([...tables].map(([t, recs]) => [t, Object.fromEntries(recs)])),
            };
          };
          return {
            get: (key) => records.get(key),
            entries: () => [...records.entries()][Symbol.iterator](),
            keys: () => [...records.keys()][Symbol.iterator](),
            get size() { return records.size; },
            async put(key, value) { records.set(key, value); publish(); },
            async delete(key) { const had = records.delete(key); publish(); return had; },
          };
        },
        async close() {},
      };
    },
  };
}

const quietLogger = { info: noop, warn: noop, error: noop, debug: noop };

// Three completed turns. Turn 2's user message is seq 11 and its last chain
// entry is seq 17; turn 1's last chain entry is seq 7. A redo of turn 2 must
// fork at 7 (before turn 2), never at 17.
const TURN_EVENTS = [
  { type: 'turn/start', seq: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, data: { turn: 1, id: 'user-uuid-1', source: { kind: 'user' } } },
  { type: 'assistant/message', seq: 6, data: { turn: 1 } },
  { type: 'turn/end', seq: 7, data: { turn: 1 } },
  { type: 'turn/start', seq: 10, data: { turn: 2 } },
  { type: 'user/message', seq: 11, data: { turn: 2, id: 'user-uuid-2', source: { kind: 'user' } } },
  { type: 'assistant/message', seq: 16, data: { turn: 2 } },
  { type: 'turn/end', seq: 17, data: { turn: 2 } },
  { type: 'turn/start', seq: 20, data: { turn: 3 } },
  { type: 'user/message', seq: 21, data: { turn: 3, id: 'user-uuid-3', source: { kind: 'user' } } },
  { type: 'assistant/message', seq: 26, data: { turn: 3 } },
  { type: 'turn/end', seq: 27, data: { turn: 3 } },
];

function fakeHost({ facts = {}, events = TURN_EVENTS, forkError = null } = {}) {
  const calls = [];
  return {
    calls,
    async sessionFacts(sessionId) {
      calls.push({ kind: 'facts', sessionId });
      return { sessionId, provider: 'claude', cwd: '/work', blank: false, running: false, ...facts };
    },
    async eventsOf(sessionId) {
      calls.push({ kind: 'events', sessionId });
      return events;
    },
    async forkSession(sessionId, input) {
      calls.push({ kind: 'dsh', sessionId, input });
      if (forkError) throw forkError;
      return { sessionId: 'child-fork' };
    },
    async createSession(input) {
      calls.push({ kind: 'create', input });
      return { sessionId: 'child-empty' };
    },
    async archiveSession(sessionId) {
      calls.push({ kind: 'archive', sessionId });
    },
  };
}

/** A scripted file-rewind primitive. `previews` is a queue; once it runs dry
 *  the last value repeats, so a retry can keep previewing the same files. */
function fakeRewind({
  previews = [{ files: ['src/a.ts'], skipped: [] }],
  applyResults = [],
  applyResult,
  applyError = null,
} = {}) {
  const calls = [];
  let last = previews[previews.length - 1] ?? { files: [], skipped: [] };
  let lastApply = applyResult ?? null;
  return {
    calls,
    async preview(sessionId, turnId) {
      calls.push({ kind: 'preview', sessionId, turnId });
      if (previews.length > 0) last = previews.shift();
      return { files: [...last.files], skipped: [...last.skipped] };
    },
    async apply(sessionId, turnId) {
      calls.push({ kind: 'apply', sessionId, turnId });
      if (applyError) throw applyError;
      if (applyResults.length > 0) lastApply = applyResults.shift();
      return lastApply ?? { files: [...last.files], skipped: [...last.skipped] };
    },
  };
}

const FILE_CHECKPOINT = 'child-native';

async function makeWorld({
  medium = {},
  facts,
  events = TURN_EVENTS,
  host: hostOptions,
  rewind: rewindOptions,
  source = {},
  anchors = true,
  checkCwd,
  divergenceOf,
} = {}) {
  const storage = fakeStorageDomain(medium);
  const registry = await createStorageRegistry({ storageDomain: storage, logger: quietLogger });
  await registry.put('source', {
    provider: 'claude',
    link: 'linked',
    importSource: { provider: 'claude', providerSessionId: 'p-source', cwd: '/work' },
    ...source,
  });
  if (anchors) {
    await registry.saveTurnAnchor('source', 'turn-1', {
      rewind: 'user-uuid-1', fork: 'entry-1', checkpointOwner: FILE_CHECKPOINT,
    });
    await registry.saveTurnAnchor('source', 'turn-2', {
      rewind: 'user-uuid-2', fork: 'entry-2', checkpointOwner: FILE_CHECKPOINT,
    });
    await registry.saveTurnAnchor('source', 'turn-3', {
      rewind: 'user-uuid-3', fork: 'entry-3', checkpointOwner: 'inherited',
    });
  }
  const host = fakeHost({ facts, events, ...hostOptions });
  const rewind = fakeRewind(rewindOptions);
  const driver = createRedoDriver({
    host,
    rewind,
    provider: 'claude',
    registry,
    anchorOf: (sessionId, turnId) => registry.loadTurnAnchor(sessionId, turnId),
    leaseOf: (sessionId) => registry.get(sessionId)?.lease ?? null,
    linkOf: (sessionId) => registry.get(sessionId)?.link ?? null,
    ...(checkCwd ? { checkCwd } : {}),
    ...(divergenceOf ? { divergenceOf } : {}),
  });
  return { registry, host, rewind, calls: host.calls, driver };
}

const errorOf = async (promise) => {
  try { await promise; return null; } catch (error) { return error; }
};
const redoCalls = (calls) => calls.filter((call) => call.kind === 'dsh' || call.kind === 'create');

try {
  console.log('N ≥ 2: a redo forks before N and rewinds the source turn');
  {
    const { registry, calls, rewind, driver } = await makeWorld();
    const preview = await driver.previewRedo('source', 'turn-2');
    ok('the preview names the affected files and a token',
      preview?.turnId === 'turn-2' && preview.files?.[0] === 'src/a.ts' && typeof preview.token === 'string',
      JSON.stringify(preview));
    const result = await driver.redo('source', { turnId: 'turn-2', token: preview.token });
    const fork = calls.find((call) => call.kind === 'dsh');
    ok('the fork cuts before N: at the previous turn\'s last chain entry',
      fork?.input?.atSeq === 7, JSON.stringify(fork?.input));
    ok('the empty-child path is not used for N ≥ 2',
      calls.every((call) => call.kind !== 'create'), JSON.stringify(calls));
    const applied = rewind.calls.filter((call) => call.kind === 'apply');
    ok('the file rewind targets the source turn',
      applied.length === 1 && applied[0].sessionId === 'source' && applied[0].turnId === 'turn-2',
      JSON.stringify(rewind.calls));
    ok('the result is complete and names the child and cut index',
      result.status === 'complete' && result.childSessionId === 'child-fork' && result.cutIndex === 1,
      JSON.stringify(result));
    const child = registry.get('child-fork');
    ok('the child records redo lineage and the source turn',
      child?.lineage?.parentSessionId === 'source' && child?.lineage?.cutTurnId === 'turn-2'
      && child?.lineage?.kind === 'redo', JSON.stringify(child?.lineage));
    const record = registry.get('source')?.redos?.[0];
    ok('the redo record carries the required facts',
      record?.sourceTurnRef?.sessionId === 'source' && record?.sourceTurnRef?.turnId === 'turn-2'
      && record?.status === 'complete' && record?.childSessionId === 'child-fork'
      && record?.failedStep === null && record?.affectedFiles?.[0] === 'src/a.ts'
      && Array.isArray(record?.skippedLinks), JSON.stringify(record));
    ok('the old session is marked file-state stale from N',
      registry.get('source')?.fileStateStaleFromTurnId === 'turn-2',
      JSON.stringify(registry.get('source')?.fileStateStaleFromTurnId));
    const sibling = registry.get('source')?.branches?.[0];
    ok('the branch ledger records the redo sibling',
      sibling?.childSessionId === 'child-fork' && sibling?.cutTurnId === 'turn-2' && sibling?.kind === 'redo',
      JSON.stringify(sibling));
  }

  console.log('\nN = 1: an empty child with the same provider/cwd, then the source rewind');
  {
    const { registry, calls, rewind, driver } = await makeWorld();
    const preview = await driver.previewRedo('source', 'turn-1');
    const result = await driver.redo('source', { turnId: 'turn-1', token: preview.token });
    const created = calls.find((call) => call.kind === 'create');
    ok('an empty child is created with the source provider and cwd',
      created?.input?.agentPreset === 'claude' && created?.input?.cwd === '/work', JSON.stringify(created));
    ok('nothing is forked for N = 1', calls.every((call) => call.kind !== 'dsh'), JSON.stringify(calls));
    const applied = rewind.calls.filter((call) => call.kind === 'apply');
    ok('the rewind is the source turn 1', applied.length === 1 && applied[0].turnId === 'turn-1', JSON.stringify(rewind.calls));
    ok('the child inherits no turns (cut index 0)',
      result.status === 'complete' && result.childSessionId === 'child-empty' && result.cutIndex === 0,
      JSON.stringify(result));
    ok('turn 1 can be redone on the source again later: the stale marker starts at turn 1',
      registry.get('source')?.fileStateStaleFromTurnId === 'turn-1',
      JSON.stringify(registry.get('source')?.fileStateStaleFromTurnId));
  }

  console.log('\nTwo dry-runs: the second one gates the apply');
  {
    const { registry, calls, rewind, driver } = await makeWorld({
      rewind: { previews: [
        { files: ['src/a.ts'], skipped: [] },
        { files: ['src/a.ts'], skipped: [] },
        { files: ['src/b.ts'], skipped: [] },
      ] },
    });
    const preview = await driver.previewRedo('source', 'turn-2'); // consumes the first
    const changed = await errorOf(driver.redo('source', { turnId: 'turn-2', token: preview.token }));
    ok('a changed post-fork preview is preview-changed',
      changed?.code === 'invalid-state' && changed?.detail?.reason === 'preview-changed',
      changed && `${changed.code}: ${JSON.stringify(changed.detail)}`);
    ok('both dry-runs ran before the apply was refused',
      rewind.calls.filter((call) => call.kind === 'preview').length >= 2, JSON.stringify(rewind.calls));
    ok('the apply never ran', rewind.calls.every((call) => call.kind !== 'apply'), JSON.stringify(rewind.calls));
    ok('the child is kept and recorded partial',
      registry.get('child-fork') !== null
      && registry.get('source')?.redos?.[0]?.status === 'partial',
      JSON.stringify({ child: registry.get('child-fork'), record: registry.get('source')?.redos?.[0] }));
    ok('the error carries the new token and files for re-confirmation',
      typeof changed?.detail?.token === 'string' && changed?.detail?.files?.[0] === 'src/b.ts',
      JSON.stringify(changed?.detail));

    // Re-confirming with the new token reuses the child and applies.
    rewind.calls.length = 0;
    const retried = await driver.redo('source', { turnId: 'turn-2', token: changed.detail.token });
    ok('the retry does not fork a second child',
      calls.filter((call) => call.kind === 'dsh').length === 1, JSON.stringify(calls));
    ok('the retry completes the redo',
      retried.status === 'complete' && retried.files?.[0] === 'src/b.ts', JSON.stringify(retried));
    ok('the record is updated in place',
      registry.get('source')?.redos?.length === 1
      && registry.get('source')?.redos?.[0]?.status === 'complete',
      JSON.stringify(registry.get('source')?.redos));
  }

  console.log('\nPreflight: owned, anchors, checkpoint, in-flight, cwd, writer, divergence');
  {
    const cases = [
      ['an observed lease refuses first', { source: { lease: 'observed' } }, 'lease-conflict'],
      ['a missing rewind anchor is invalid-state', { anchors: false }, 'invalid-state'],
      ['an inherited checkpoint is inherited-no-checkpoint', {}, 'inherited-no-checkpoint', 'turn-3'],
      ['a running turn is turn-in-progress', { facts: { running: true } }, 'turn-in-progress'],
      ['a moved cwd is cwd-changed', { facts: { cwd: '/elsewhere' } }, 'cwd-changed'],
    ];
    for (const [name, options, code, turnId = 'turn-2'] of cases) {
      const { calls, rewind, driver } = await makeWorld(options);
      const error = await errorOf(driver.redo('source', { turnId, token: 'anything' }));
      ok(name, error?.code === code, error && `${error.code}: ${error.message}`);
      ok(`${name}: nothing was forked or applied`,
        redoCalls(calls).length === 0 && rewind.calls.every((call) => call.kind !== 'apply'),
        JSON.stringify({ calls, rewind: rewind.calls }));
    }
  }
  {
    const { driver } = await makeWorld({ anchors: false });
    // The turn boundary still exists, but the rewind anchor does not: a
    // redo without the user-message uuid is never guessed.
    const error = await errorOf(driver.redo('source', { turnId: 'turn-2', token: 'x' }));
    ok('no rewind anchor means the action is disabled, not degraded',
      error?.code === 'invalid-state' && error?.detail?.reason === 'missing-anchor',
      error && `${error.code}: ${JSON.stringify(error.detail)}`);
  }
  {
    const { driver } = await makeWorld({
      events: TURN_EVENTS.filter((event) => !(event.data.turn === 1 && event.type === 'turn/end')),
    });
    const error = await errorOf(driver.redo('source', { turnId: 'turn-2', token: 'x' }));
    ok('a missing fork cut is invalid-state',
      error?.code === 'invalid-state' && error?.detail?.reason === 'missing-anchor',
      error && `${error.code}: ${JSON.stringify(error.detail)}`);
  }

  console.log('\nShared cwd writer: live refuses, unverified needs an explicit acknowledgment');
  {
    const { calls, driver } = await makeWorld({
      checkCwd: async () => ({ state: 'live', reason: 'cwd-busy' }),
    });
    const preview = await driver.previewRedo('source', 'turn-2');
    ok('the preview stays available but says the writer is busy',
      preview?.writer === 'busy', JSON.stringify(preview));
    const error = await errorOf(driver.redo('source', { turnId: 'turn-2', token: preview.token }));
    ok('a confirmed live writer refuses as cwd-busy', error?.code === 'cwd-busy', error && `${error.code}: ${error.message}`);
    ok('nothing was forked', calls.every((call) => call.kind !== 'dsh'), JSON.stringify(calls));
  }
  {
    const { calls, driver } = await makeWorld({
      checkCwd: async () => ({ state: 'unknown', reason: 'unverified' }),
    });
    const preview = await driver.previewRedo('source', 'turn-2');
    ok('the preview reports the writer as unverified', preview?.writer === 'unverified', JSON.stringify(preview));
    const refused = await errorOf(driver.redo('source', { turnId: 'turn-2', token: preview.token }));
    ok('an unconfirmed writer requires an acknowledgment', refused?.code === 'unverified', refused && `${refused.code}: ${refused.message}`);
    ok('no fork happened before the acknowledgment', calls.every((call) => call.kind !== 'dsh'), JSON.stringify(calls));
    const result = await driver.redo('source', {
      turnId: 'turn-2', token: preview.token, acknowledgeWriter: true,
    });
    ok('with the acknowledgment the redo runs', result.status === 'complete', JSON.stringify(result));
  }

  console.log('\nDivergence is the shared injected predicate');
  {
    const seen = [];
    const { calls, driver } = await makeWorld({
      divergenceOf: async (sessionId, cut) => {
        seen.push({ sessionId, cut });
        return { providerLeaf: 'leaf-9', anchorLeaf: 'entry-1' };
      },
    });
    const previewError = await errorOf(driver.previewRedo('source', 'turn-2'));
    ok('the preview refuses a divergent source', previewError?.code === 'divergence',
      previewError && `${previewError.code}: ${previewError.message}`);
    const error = await errorOf(driver.redo('source', { turnId: 'turn-2', token: 'x' }));
    ok('a divergent source is refused as divergence', error?.code === 'divergence', error && `${error.code}: ${error.message}`);
    ok('the predicate sees the cut before N', seen[0]?.cut?.turnId === 'turn-2' && seen[0]?.cut?.atSeq === 7, JSON.stringify(seen));
    ok('nothing was forked', calls.every((call) => call.kind !== 'dsh'), JSON.stringify(calls));
  }

  console.log('\nA partial rewind keeps the child and can be retried');
  {
    const { registry, calls, rewind, driver } = await makeWorld({
      rewind: {
        previews: [{ files: ['src/a.ts', 'src/b.ts'], skipped: [] }],
        // The first apply loses one link; the retry rewinds both.
        applyResults: [
          { files: ['src/a.ts'], skipped: ['src/b.ts'] },
          { files: ['src/a.ts', 'src/b.ts'], skipped: [] },
        ],
      },
    });
    const preview = await driver.previewRedo('source', 'turn-2');
    const result = await driver.redo('source', { turnId: 'turn-2', token: preview.token });
    ok('the result is partial with the affected files and skipped links',
      result.status === 'partial' && result.files?.[0] === 'src/a.ts' && result.skipped?.[0] === 'src/b.ts',
      JSON.stringify(result));
    ok('the failed step is the rewind', result.failedStep === 'rewind', JSON.stringify(result));
    ok('the child is kept', result.childSessionId === 'child-fork' && registry.get('child-fork') !== null,
      JSON.stringify(result));
    const record = registry.get('source')?.redos?.[0];
    ok('the record says partial with the skipped links',
      record?.status === 'partial' && record?.failedStep === 'rewind' && record?.skippedLinks?.[0] === 'src/b.ts',
      JSON.stringify(record));
    ok('the rewound files are marked stale on the old session',
      registry.get('source')?.fileStateStaleFromTurnId === 'turn-2',
      JSON.stringify(registry.get('source')?.fileStateStaleFromTurnId));

    rewind.calls.length = 0;
    const retried = await driver.redo('source', {
      turnId: 'turn-2', token: preview.token, retryRewind: true,
    });
    ok('retryRewind runs only the rewind on the kept child',
      calls.filter((call) => call.kind === 'dsh').length === 1
      && rewind.calls.some((call) => call.kind === 'apply'),
      JSON.stringify({ calls, rewind: rewind.calls }));
    ok('the retry completes and clears the partial record',
      retried.status === 'complete'
      && registry.get('source')?.redos?.[0]?.status === 'complete',
      JSON.stringify({ retried, record: registry.get('source')?.redos?.[0] }));
  }
  {
    const { registry, rewind, driver } = await makeWorld({
      rewind: {
        previews: [{ files: ['src/a.ts'], skipped: [] }],
        applyError: new SessionError('internal', 'the rewind crashed'),
      },
    });
    const preview = await driver.previewRedo('source', 'turn-2');
    const result = await driver.redo('source', { turnId: 'turn-2', token: preview.token });
    ok('a throwing apply is a partial result, not a lost child',
      result.status === 'partial' && result.childSessionId === 'child-fork' && result.failedStep === 'rewind',
      JSON.stringify(result));
    ok('the record survives the crash as partial',
      registry.get('source')?.redos?.[0]?.status === 'partial', JSON.stringify(registry.get('source')?.redos?.[0]));
    void rewind;
  }

  console.log('\nA fork failure leaves the files untouched and writes no record');
  {
    const { registry, rewind, driver } = await makeWorld({
      host: { forkError: new SessionError('internal', 'fork failed') },
    });
    const preview = await driver.previewRedo('source', 'turn-2');
    const error = await errorOf(driver.redo('source', { turnId: 'turn-2', token: preview.token }));
    ok('the fork failure surfaces', error?.code === 'internal', error && `${error.code}: ${error.message}`);
    ok('no rewind was applied', rewind.calls.every((call) => call.kind !== 'apply'), JSON.stringify(rewind.calls));
    ok('no redo record was written and nothing is stale',
      (registry.get('source')?.redos ?? []).length === 0
      && registry.get('source')?.fileStateStaleFromTurnId === null,
      JSON.stringify({ redos: registry.get('source')?.redos, stale: registry.get('source')?.fileStateStaleFromTurnId }));
  }

  console.log('\nCapabilities reflect the injected primitive');
  {
    const { createRedoDriver: create } =
      await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'redo-driver.js')).href);
    const registry = await createStorageRegistry({
      storageDomain: fakeStorageDomain(), logger: quietLogger,
    });
    const without = create({ host: fakeHost(), rewind: null, registry });
    ok('no rewind primitive means rewindFiles is not declared',
      without.capabilities().rewindFiles === false, JSON.stringify(without.capabilities()));
    const withRewind = create({ host: fakeHost(), rewind: fakeRewind(), registry });
    ok('a real primitive declares rewindFiles',
      withRewind.capabilities().rewindFiles === true, JSON.stringify(withRewind.capabilities()));
  }

  console.log('\nBridge: previewRedo/redo routes and the child home canvas');
  {
    const { createCanvasBridge } =
      await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'bridge.js')).href);
    const { registry, driver } = await makeWorld();
    const bridge = createCanvasBridge({
      drivers: {
        claude: {
          provider: 'claude',
          capabilities: () => ({ rewindFiles: true, forkAnchors: true }),
          previewRedo: (...args) => driver.previewRedo(...args),
          redo: (...args) => driver.redo(...args),
        },
      },
      registry,
    });
    const preview = await bridge.invoke('previewRedo', { sessionId: 'source', turnId: 'turn-2' });
    ok('the bridge preview route answers the preview',
      preview?.turnId === 'turn-2' && typeof preview.token === 'string', JSON.stringify(preview));
    const result = await bridge.invoke('redo', {
      sessionId: 'source', turnId: 'turn-2', token: preview.token, canvasId: 'canvas-a',
    });
    ok('the bridge redo route binds the child home canvas',
      result?.childSessionId === 'child-fork'
      && registry.get('child-fork')?.homeCanvasId === 'canvas-a',
      JSON.stringify({ result, child: registry.get('child-fork') }));
  }
} finally {
  // nothing to close: each registry is local to its world
}

if (failed > 0) {
  console.log(`\n${failed} test(s) failed.`);
  process.exitCode = 1;
} else {
  console.log(`\nAll ${passed} tests passed.`);
}
