#!/usr/bin/env node
// Seam S2 (#42): divergence, generation, and recheck/takeover over a fake
// provider source.
//
// The provider transcript is foreign data. Divergence is the one comparison
// the host makes against it, and it has exactly one owner: the persisted
// `importSource.leaf` (or the last turn's provider anchor for old records) is
// compared with the source's current leaf before an import, an explicit
// recheck, and every send/fork. A mismatch blocks writes until the person
// chooses one of two exits: re-import as generation + 1, or explicitly ignore
// the external turns and continue the current DSH session.
//
// The fakes below supply exactly the foreign things the host must not
// understand: the transcript (with a leaf the test moves) and the provider
// CLI's live-session registry (tri-state). The tests observe public behavior:
//
//   - the baseline is the persisted import leaf, else the last fork/rewind
//     anchor, and a plain open never reads the source;
//   - divergence is detected only at the agreed check points and is sticky;
//   - generation + 1 is legal only after divergence or conversion, never after
//     deletion; the same generation opens the existing session;
//   - recheck maps the tri-state to owned/source-busy/unverified, force
//     unlocks only `unverified` (recording `user-override`), and a later
//     proven holder blocks the next send without changing the lease;
//   - "ignore external turns" advances the baseline and clears divergence;
//   - fork and redo consume the same injected predicate.
//
// Run: node scripts/test-canvas-divergence.mjs
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const noop = () => {};
const quietLogger = { info: noop, warn: noop, error: noop, debug: noop };
const errorOf = async (promise) => {
  try { await promise; return null; } catch (error) { return error; }
};

const { createStorageRegistry } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'session-registry.js')).href
);
const { createImportDriver, importSessionId } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'import-driver.js')).href
);
const { createDivergenceTracker } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'divergence.js')).href
);
const { createImportRecovery, createSendPreflight } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'import-recovery.js')).href
);
const { createProjectionDriver } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'projection-driver.js')).href
);
const { createTurnDriver } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'turn-driver.js')).href
);
const { createForkDriver } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'fork-driver.js')).href
);
const { createRedoDriver } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'redo-driver.js')).href
);

// ── the two-layout stand-in the registry expects ──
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

// ── the fake provider source: a transcript whose leaf the test moves ──
function fakeSource(transcripts = {}) {
  const reads = [];
  let failRead = null;
  return {
    reads,
    fail(message) { failRead = message; },
    setLeaf(providerSessionId, leaf) {
      transcripts[providerSessionId].leaf = leaf;
    },
    leafOf(providerSessionId) {
      return transcripts[providerSessionId].leaf;
    },
    async read(request) {
      reads.push(request);
      if (failRead) {
        const error = new Error(failRead);
        error.code = 'source-unreadable';
        throw error;
      }
      const transcript = transcripts[request.providerSessionId];
      if (!transcript) {
        const error = new Error(`no transcript for ${request.providerSessionId}`);
        error.code = 'source-unreadable';
        throw error;
      }
      return structuredClone(transcript);
    },
  };
}

function fakeHost({ workspaces = ['/work'] } = {}) {
  const created = [];
  const sessions = new Map();
  const attached = [];
  let creations = 0;
  return {
    created,
    sessions,
    attached,
    get creations() { return creations; },
    async resolveWorkspace(cwd) {
      return workspaces.includes(cwd) ? { workspaceId: `ws:${cwd}`, cwd } : null;
    },
    async importedSessionExists(sessionId) {
      return sessions.has(sessionId);
    },
    async createImportedSession(request) {
      creations++;
      created.push(structuredClone(request));
      sessions.set(request.sessionId, { ...structuredClone(request) });
      return { sessionId: request.sessionId };
    },
    async attachWorkspace(sessionId, workspaceId) {
      attached.push({ sessionId, workspaceId });
    },
  };
}

function fakeLiveness(state = 'none') {
  const calls = [];
  return {
    calls,
    set(next) { state = next; },
    async checkSource(input) {
      calls.push(input);
      return state === 'live'
        ? { state: 'live', reason: 'source-busy', lease: 'observed', detail: { holders: [{ pid: 7 }] } }
        : state === 'unknown'
          ? { state: 'unknown', reason: 'unverified', lease: 'observed', detail: {} }
          : { state: 'none', reason: null, lease: 'owned', detail: {} };
    },
  };
}

function transcriptFor(leaf = 'leaf-2') {
  return {
    provider: 'claude',
    providerSessionId: 'p-1',
    title: 'Imported session',
    cwd: '/work',
    leaf,
    turns: [
      { providerTurnId: 'u-1', providerIndex: 0, question: 'First?', answer: 'First answer.', rewind: 'rewind-1', fork: 'fork-1' },
      { providerTurnId: 'u-3', providerIndex: 2, question: 'Second?', answer: 'Second answer.', rewind: 'rewind-3', fork: 'fork-2' },
    ],
  };
}

async function setup({ leaf = 'leaf-2', liveness = 'none', transcript = transcriptFor(leaf) } = {}) {
  const source = fakeSource({ [transcript.providerSessionId]: transcript });
  const host = fakeHost();
  const live = fakeLiveness(liveness);
  const registry = await createStorageRegistry({ storageDomain: fakeStorageDomain(), logger: quietLogger });
  const divergence = createDivergenceTracker({ source, registry, provider: 'claude', logger: quietLogger });
  const driver = createImportDriver({
    source, host, registry, liveness: live, divergence, provider: 'claude', logger: quietLogger,
  });
  const recovery = createImportRecovery({ registry, liveness: live, divergence, logger: quietLogger });
  return { source, host, live, registry, divergence, driver, recovery };
}

const importInput = { provider: 'claude', providerSessionId: 'p-1', cwd: '/work' };

try {
  console.log('\nThe baseline is the persisted import leaf');
  {
    const { source, registry, divergence, driver } = await setup();
    const imported = await driver.importSession(importInput);
    ok('the import persists the source leaf as the baseline',
      registry.get(imported.sessionId)?.importSource?.leaf === 'leaf-2',
      JSON.stringify(registry.get(imported.sessionId)?.importSource));
    ok('the import reads the source exactly once', source.reads.length === 1, String(source.reads.length));

    // A plain open is the projection's read, not a re-import: it must answer
    // from DSH rows and registry facts without touching the provider file.
    const projection = createProjectionDriver({
      host: {
        async sessionFacts(sessionId) {
          return { sessionId, provider: 'claude', cwd: '/work', blank: false, running: false };
        },
        async events() { return []; },
      },
      leaseOf: (sessionId) => registry.get(sessionId)?.lease ?? null,
      lockReasonOf: (sessionId) => registry.get(sessionId)?.lockReason ?? null,
      divergenceFactOf: (sessionId) => registry.get(sessionId)?.divergence ?? null,
    });
    await projection.read(imported.sessionId);
    ok('a plain open does not read the source', source.reads.length === 1, String(source.reads.length));

    ok('an unchanged source is not divergent', (await divergence.check(imported.sessionId)) === null);
    ok('the explicit check read the source once', source.reads.length === 2, String(source.reads.length));

    source.setLeaf('p-1', 'leaf-3');
    const found = await divergence.check(imported.sessionId);
    ok('a moved source is divergence against the import leaf',
      found?.providerLeaf === 'leaf-3' && found?.anchorLeaf === 'leaf-2', JSON.stringify(found));
    ok('the divergence is persisted', registry.get(imported.sessionId)?.divergence?.providerLeaf === 'leaf-3',
      JSON.stringify(registry.get(imported.sessionId)?.divergence));
    ok('the persisted divergence is sticky without another read',
      (await divergence.check(imported.sessionId))?.providerLeaf === 'leaf-3'
        && source.reads.length === 3,
      String(source.reads.length));
  }

  console.log('\nThe fallback baseline is the last provider anchor');
  {
    const { source, registry, divergence } = await setup();
    await registry.put('legacy', {
      provider: 'claude',
      providerSessionId: 'p-1',
      lease: 'owned',
      importSource: { provider: 'claude', providerSessionId: 'p-1', title: null, cwd: '/work', leaf: null },
    });
    await registry.saveTurnAnchor('legacy', 'turn-1', { providerIndex: 0, rewind: 'rewind-a', fork: null });
    await registry.saveTurnAnchor('legacy', 'turn-2', { providerIndex: 1, rewind: 'rewind-b', fork: null });
    source.setLeaf('p-1', 'rewind-b');
    ok('an old record falls back to the last rewind anchor',
      (await divergence.check('legacy')) === null, JSON.stringify(await divergence.check('legacy')));
    source.setLeaf('p-1', 'moved');
    const found = await divergence.check('legacy');
    ok('the fallback anchors a real divergence',
      found?.providerLeaf === 'moved' && found?.anchorLeaf === 'rewind-b', JSON.stringify(found));
  }

  console.log('\nGeneration + 1 is legal only after divergence or conversion');
  {
    const { source, registry, driver } = await setup();
    const gen0 = await driver.importSession(importInput);
    const refused = await errorOf(driver.importSession({ ...importInput, generation: 1 }));
    ok('generation 1 without divergence is refused',
      refused?.code === 'invalid-state' && refused?.detail?.reason === 'generation-not-allowed',
      refused && `${refused.code}/${refused.detail?.reason}`);

    source.setLeaf('p-1', 'leaf-3');
    const reopened = await driver.importSession(importInput);
    ok('re-importing the same generation opens the existing session',
      reopened.reused === true && reopened.sessionId === gen0.sessionId, JSON.stringify(reopened));
    ok('the reopened session reports its divergence',
      registry.get(gen0.sessionId)?.divergence?.providerLeaf === 'leaf-3',
      JSON.stringify(registry.get(gen0.sessionId)?.divergence));

    const gen1 = await driver.importSession({ ...importInput, generation: 1 });
    ok('after divergence generation 1 is created', gen1.generation === 1 && gen1.sessionId !== gen0.sessionId,
      JSON.stringify(gen1));
    ok('the old session is retained with its divergence',
      registry.get(gen0.sessionId)?.divergence?.providerLeaf === 'leaf-3',
      JSON.stringify(registry.get(gen0.sessionId)?.divergence));
    ok('the new generation starts from the current leaf',
      registry.get(gen1.sessionId)?.importSource?.leaf === 'leaf-3' && registry.get(gen1.sessionId)?.divergence === null,
      JSON.stringify(registry.get(gen1.sessionId)));

    const refused2 = await errorOf(driver.importSession({ ...importInput, generation: 2 }));
    ok('generation 2 without a divergent generation 1 is refused',
      refused2?.code === 'invalid-state' && refused2?.detail?.reason === 'generation-not-allowed',
      refused2 && `${refused2.code}/${refused2.detail?.reason}`);
  }

  {
    const { source, registry, driver } = await setup();
    const gen0 = await driver.importSession(importInput);
    source.setLeaf('p-1', 'leaf-3');
    await driver.importSession(importInput);
    ok('the first generation is now divergent',
      registry.get(gen0.sessionId)?.divergence?.providerLeaf === 'leaf-3',
      JSON.stringify(registry.get(gen0.sessionId)?.divergence));
    // Generation 1 was opened but interrupted before `ready`; then the first
    // generation's divergence was cleared by the ignore exit.
    const gen1Id = importSessionId('claude', 'p-1', 1);
    await registry.put(gen1Id, {
      provider: 'claude',
      providerSessionId: 'p-1',
      generation: 1,
      importState: 'created',
      importSource: {
        provider: 'claude',
        providerSessionId: 'p-1',
        title: null,
        cwd: '/work',
        leaf: 'leaf-3',
      },
    });
    await registry.put(gen0.sessionId, { divergence: null });
    const resumed = await driver.importSession({ ...importInput, generation: 1 });
    ok('an interrupted generation + 1 resumes after its trigger clears',
      resumed.sessionId === gen1Id && resumed.generation === 1, JSON.stringify(resumed));
  }

  {
    const { registry, driver } = await setup();
    const gen0 = await driver.importSession(importInput);
    await registry.forget(gen0.sessionId);
    const refused = await errorOf(driver.importSession({ ...importInput, generation: 1 }));
    ok('deleting the session does not unlock generation + 1',
      refused?.code === 'invalid-state' && refused?.detail?.reason === 'generation-not-allowed',
      refused && `${refused.code}/${refused.detail?.reason}`);
  }

  console.log('\nRecheck maps the writer tri-state and force unlocks only unverified');
  {
    const { registry, live, driver, recovery } = await setup({ liveness: 'live' });
    const imported = await driver.importSession(importInput);
    ok('a live writer imports locked as source-busy',
      registry.get(imported.sessionId)?.lease === 'observed'
        && registry.get(imported.sessionId)?.lockReason === 'source-busy',
      JSON.stringify(registry.get(imported.sessionId)));
    const rechecked = await recovery.recheckAndTakeOver(imported.sessionId);
    ok('recheck keeps a live source locked as source-busy',
      rechecked.lease === 'observed' && rechecked.lockReason === 'source-busy', JSON.stringify(rechecked));
    const forced = await errorOf(recovery.recheckAndTakeOver(imported.sessionId, { force: true }));
    ok('source-busy has no force unlock', forced?.code === 'source-busy', forced && forced.code);
  }

  {
    const { registry, live, driver, recovery } = await setup({ liveness: 'unknown' });
    const imported = await driver.importSession(importInput);
    ok('an unverifiable writer imports locked as unverified',
      registry.get(imported.sessionId)?.lease === 'observed'
        && registry.get(imported.sessionId)?.lockReason === 'unverified',
      JSON.stringify(registry.get(imported.sessionId)));
    const rechecked = await recovery.recheckAndTakeOver(imported.sessionId);
    ok('recheck without force keeps an unverifiable source locked',
      rechecked.lease === 'observed' && rechecked.lockReason === 'unverified', JSON.stringify(rechecked));
    const forced = await recovery.recheckAndTakeOver(imported.sessionId, { force: true });
    ok('force turns an unverified lock into an owned override',
      forced.lease === 'owned' && forced.lockReason === 'user-override', JSON.stringify(forced));
    ok('the override is persisted',
      registry.get(imported.sessionId)?.lease === 'owned'
        && registry.get(imported.sessionId)?.lockReason === 'user-override',
      JSON.stringify(registry.get(imported.sessionId)));
    const recheckedAgain = await recovery.recheckAndTakeOver(imported.sessionId);
    ok('a later unprovable recheck drops the override and re-locks as unverified',
      recheckedAgain.lease === 'observed'
        && recheckedAgain.lockReason === 'unverified'
        && registry.get(imported.sessionId)?.lockReason === 'unverified',
      JSON.stringify(recheckedAgain));
  }

  {
    const { registry, live, driver, recovery } = await setup({ liveness: 'none' });
    const imported = await driver.importSession(importInput);
    ok('a provably idle source imports owned',
      registry.get(imported.sessionId)?.lease === 'owned'
        && registry.get(imported.sessionId)?.lockReason === null,
      JSON.stringify(registry.get(imported.sessionId)));
    live.set('live');
    const rechecked = await recovery.recheckAndTakeOver(imported.sessionId);
    ok('recheck re-locks when a writer is proven later',
      rechecked.lease === 'observed' && rechecked.lockReason === 'source-busy', JSON.stringify(rechecked));
  }

  console.log('\nA later proven holder blocks the next send without changing the lease');
  {
    const { source, registry, live, driver, recovery } = await setup({ liveness: 'unknown' });
    const imported = await driver.importSession(importInput);
    await recovery.recheckAndTakeOver(imported.sessionId, { force: true });
    live.set('live');
    const preflight = createSendPreflight({ registry, liveness: live, divergence: createDivergenceTracker({ source, registry, provider: 'claude' }) });
    const driverTurns = createTurnDriver({
      runtimes: {
        async acquire() { return { async nextTurnIndex() { return 1; }, async prompt() {} }; },
        beginTurn: noop,
        endTurn: noop,
      },
      leaseOf: (sessionId) => registry.get(sessionId)?.lease ?? null,
      preflight,
      requestId: () => 'request-1',
    });
    const refused = await errorOf(driverTurns.send(imported.sessionId, { question: 'Continue?' }));
    ok('the send is blocked by the proven holder', refused?.code === 'source-busy', refused && refused.code);
    ok('the send did not change the lease or the override',
      registry.get(imported.sessionId)?.lease === 'owned'
        && registry.get(imported.sessionId)?.lockReason === 'user-override',
      JSON.stringify(registry.get(imported.sessionId)));
    const explicit = await recovery.recheckAndTakeOver(imported.sessionId);
    ok('the explicit recheck applies the later lock',
      explicit.lease === 'observed' && explicit.lockReason === 'source-busy', JSON.stringify(explicit));
  }

  console.log('\nDivergence blocks send, and the two exits clear it');
  {
    const { source, registry, divergence, driver, recovery } = await setup();
    const imported = await driver.importSession(importInput);
    const preflight = createSendPreflight({ registry, liveness: fakeLiveness('none'), divergence });
    const driverTurns = createTurnDriver({
      runtimes: {
        async acquire() { return { async nextTurnIndex() { return 1; }, async prompt() {} }; },
        beginTurn: noop,
        endTurn: noop,
      },
      leaseOf: (sessionId) => registry.get(sessionId)?.lease ?? null,
      preflight,
      requestId: () => 'request-1',
    });
    const notDiverged = await errorOf(recovery.ignoreExternalTurns(imported.sessionId));
    ok('the ignore exit refuses a session that has not diverged',
      notDiverged?.code === 'invalid-state' && notDiverged?.detail?.reason === 'not-divergent',
      notDiverged && `${notDiverged.code}/${notDiverged.detail?.reason}`);
    source.setLeaf('p-1', 'leaf-3');
    const refused = await errorOf(driverTurns.send(imported.sessionId, { question: 'Continue?' }));
    ok('a moved source blocks send as divergence', refused?.code === 'divergence', refused && refused.code);
    ok('the send persisted the divergence',
      registry.get(imported.sessionId)?.divergence?.providerLeaf === 'leaf-3',
      JSON.stringify(registry.get(imported.sessionId)?.divergence));

    const ignored = await recovery.ignoreExternalTurns(imported.sessionId);
    ok('the ignore exit clears divergence', ignored.divergence === null
      && registry.get(imported.sessionId)?.divergence === null,
    JSON.stringify(registry.get(imported.sessionId)?.divergence));
    ok('the ignore exit advances the baseline to the current source leaf',
      registry.get(imported.sessionId)?.importSource?.leaf === 'leaf-3',
      JSON.stringify(registry.get(imported.sessionId)?.importSource));
    ok('the same source no longer diverges',
      (await divergence.check(imported.sessionId)) === null, JSON.stringify(await divergence.check(imported.sessionId)));
    source.setLeaf('p-1', 'leaf-4');
    ok('a later move diverges against the new baseline',
      (await divergence.check(imported.sessionId))?.anchorLeaf === 'leaf-3',
      JSON.stringify(await divergence.check(imported.sessionId)));
  }

  console.log('\nFork and redo consume the same injected predicate');
  {
    // Fork: the source is divergent, so the branch must refuse before DSH forks.
    const { source, registry, divergence, driver } = await setup();
    const imported = await driver.importSession(importInput);
    // Redo needs a file checkpoint before it reaches the divergence check.
    await registry.saveTurnAnchor(imported.sessionId, 'turn-1', {
      providerIndex: 0, rewind: 'rewind-1', fork: 'fork-1', checkpointOwner: 'child-native',
    });
    const harness = {
      async sessionFacts() {
        return { sessionId: imported.sessionId, provider: 'claude', cwd: '/work', running: false, blank: false };
      },
      async eventsOf() {
        return [
          { type: 'turn/start', seq: 1, data: { turn: 1 } },
          { type: 'user/message', seq: 2, data: { turn: 1, id: 'u-1', source: { kind: 'user' } } },
          { type: 'assistant/message', seq: 5, data: { turn: 1 } },
          { type: 'turn/end', seq: 7, data: { turn: 1 } },
        ];
      },
      async forkSession() { throw new Error('the divergent fork reached DSH'); },
      async archiveSession() {},
    };
    const fork = createForkDriver({
      host: harness,
      provider: 'claude',
      registry,
      leaseOf: (sessionId) => registry.get(sessionId)?.lease ?? null,
      linkOf: (sessionId) => registry.get(sessionId)?.link ?? null,
      divergenceOf: (sessionId) => divergence.check(sessionId),
    });
    source.setLeaf('p-1', 'leaf-3');
    const forkError = await errorOf(fork.fork(imported.sessionId, { kind: 'keep', turnId: 'turn-1' }));
    ok('fork refuses a divergent source', forkError?.code === 'divergence', forkError && forkError.code);

    // Redo: the same predicate, checked in the preview before any fork.
    const redoHarness = { ...harness };
    const redo = createRedoDriver({
      host: redoHarness,
      rewind: {
        async preview() { return { files: ['src/a.ts'], skipped: [] }; },
        async apply() { return { files: ['src/a.ts'], skipped: [] }; },
      },
      provider: 'claude',
      registry,
      anchorOf: (sessionId, turnId) => registry.loadTurnAnchor(sessionId, turnId),
      leaseOf: (sessionId) => registry.get(sessionId)?.lease ?? null,
      linkOf: (sessionId) => registry.get(sessionId)?.link ?? null,
      divergenceOf: (sessionId) => divergence.check(sessionId),
    });
    const redoError = await errorOf(redo.previewRedo(imported.sessionId, 'turn-1'));
    ok('redo refuses the same divergent source', redoError?.code === 'divergence', redoError && redoError.code);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
