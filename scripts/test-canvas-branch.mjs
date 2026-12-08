#!/usr/bin/env node
// Seam S2 (#36): the host's branch orchestration over a fake DSH host.
//
// The fork driver owns the eager order (DSH first, adapter second), the cut
// anchor (the retained turn's last chain entry), the no-link refusal and its
// explicit seed, failure cleanup, and the lineage/branch records. The tests
// mount it over the real registry (fake storage) and a scripted host/driver,
// so the assertions are about contract behaviour, not plumbing.
//
// Run: node scripts/test-canvas-branch.mjs
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const noop = () => {};

const { createForkDriver, cutSeqOf } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'fork-driver.js')).href);
const { createStorageRegistry } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'session-registry.js')).href);
const { SessionError } = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'contract.js')).href);

/** The two-layout stand-in the registry expects (same shape as the bridge
 *  test's fakeStorageDomain). */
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

/** A scripted DSH host: facts, the cut events, the DSH fork and archival.
 *  Every host call lands in `calls`, in order. */
function fakeHost({ facts = {}, events = [], childId = 'child-1', forkError = null, archiveError = null } = {}) {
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
      return { sessionId: childId };
    },
    async archiveSession(sessionId) {
      calls.push({ kind: 'archive', sessionId });
      if (archiveError) throw archiveError;
    },
  };
}

/** The retained turn is turn 2: its user message is seq 11, its last chain
 *  entry (turn/end) is seq 17. A branch must cut at 17, never 11. */
const TURN_EVENTS = [
  { type: 'turn/start', seq: 10, data: { turn: 2 } },
  { type: 'user/message', seq: 11, data: { turn: 2, id: 'user-uuid-2', source: { kind: 'user' } } },
  { type: 'assistant/message', seq: 16, data: { turn: 2 } },
  { type: 'turn/end', seq: 17, data: { turn: 2 } },
];

async function makeWorld({ medium = {}, facts, events = TURN_EVENTS, host: hostOptions, adapterFork, divergenceOf, source = {} } = {}) {
  const storage = fakeStorageDomain(medium);
  const registry = await createStorageRegistry({ storageDomain: storage, logger: quietLogger });
  await registry.put('source', { provider: 'claude', link: 'linked', ...source });
  const host = fakeHost({ facts, events, ...hostOptions });
  const calls = host.calls;
  const driver = createForkDriver({
    host,
    provider: 'claude',
    registry,
    leaseOf: (sessionId) => registry.get(sessionId)?.lease ?? null,
    linkOf: (sessionId) => registry.get(sessionId)?.link ?? null,
    ...(divergenceOf ? { divergenceOf } : {}),
    adapterFork: adapterFork === undefined
      ? async (sessionId, input) => { calls.push({ kind: 'provider', sessionId, input }); }
      : adapterFork,
  });
  return { registry, host, calls, driver };
}

try {
  console.log('The cut is the retained turn\'s last chain entry, not its user message');
  {
    const cut = cutSeqOf(TURN_EVENTS, 'turn-2');
    ok('the cut equals the turn/end sequence', cut?.atSeq === 17, JSON.stringify(cut));
    ok('the cut is not the user-message sequence', cut?.atSeq !== 11, JSON.stringify(cut));
  }

  console.log('\nA branch forks DSH first, then the adapter, and records lineage');
  {
    const { registry, calls, driver } = await makeWorld();
    const result = await driver.fork('source', { kind: 'keep', turnId: 'turn-2' });
    ok('fork returns the child session id', result?.sessionId === 'child-1', JSON.stringify(result));
    const order = calls.filter((call) => call.kind === 'dsh' || call.kind === 'provider').map((call) => call.kind);
    ok('DSH forks before the provider adapter', order.join(',') === 'dsh,provider', JSON.stringify(order));
    const dsh = calls.find((call) => call.kind === 'dsh');
    ok('the DSH cut is the retained turn\'s last chain entry', dsh?.input?.atSeq === 17, JSON.stringify(dsh?.input));
    const child = registry.get('child-1');
    const lineage = child?.lineage;
    ok('the child records its parent, cut turn and kind', lineage?.parentSessionId === 'source' && lineage?.cutTurnId === 'turn-2' && lineage?.kind === 'branch', JSON.stringify(lineage));
    ok('the child starts linked', child?.link === 'linked', JSON.stringify({ link: child?.link }));
    const sibling = registry.get('source')?.branches?.[0];
    ok('the source registry records the sibling audit entry', sibling?.childSessionId === 'child-1' && sibling?.cutTurnId === 'turn-2' && sibling?.kind === 'branch', JSON.stringify(sibling));
  }

  console.log('\nAn unlinked source is refused before anything is forked');
  {
    const { registry, calls, driver } = await makeWorld();
    await registry.put('source', { link: 'unlinked' });
    let error = null;
    try { await driver.fork('source', { kind: 'keep', turnId: 'turn-2' }); } catch (e) { error = e; }
    ok('the refusal is unlinked-session', error instanceof SessionError && error.code === 'unlinked-session', error && `${error.code}: ${error.message}`);
    ok('no DSH fork, provider fork or archival happened', calls.every((call) => call.kind === 'facts' || call.kind === 'events'), JSON.stringify(calls));
    ok('no child record was invented', registry.get('child-1') === null, JSON.stringify(registry.get('child-1')));
  }

  console.log('\nAn explicit DSH-context seed can branch an unlinked source');
  {
    const { registry, calls, driver } = await makeWorld();
    await registry.put('source', { link: 'unlinked' });
    const result = await driver.fork('source', { kind: 'keep', turnId: 'turn-2' }, { seed: 'dsh-context' });
    ok('the seeded child is returned', result?.sessionId === 'child-1', JSON.stringify(result));
    const kinds = calls.filter((call) => call.kind === 'dsh' || call.kind === 'provider').map((call) => call.kind);
    ok('the seed forks the DSH side and skips the adapter fork', kinds.join(',') === 'dsh', JSON.stringify(kinds));
    ok('the seeded child is linked, not a half-built session', registry.get('child-1')?.link === 'linked', JSON.stringify(registry.get('child-1')));
  }

  console.log('\nA provider fork failure cleans up the DSH child');
  {
    const { registry, calls, driver } = await makeWorld({
      adapterFork: async () => { throw new SessionError('internal', 'provider fork failed'); },
    });
    let error = null;
    try { await driver.fork('source', { kind: 'keep', turnId: 'turn-2' }); } catch (e) { error = e; }
    ok('the provider failure surfaces', error instanceof SessionError && error.code === 'internal', error && `${error.code}: ${error.message}`);
    const archived = calls.find((call) => call.kind === 'archive');
    ok('the host archives the DSH child it just made', archived?.sessionId === 'child-1', JSON.stringify(calls));
    ok('no child record or sibling entry survives', registry.get('child-1') === null && (registry.get('source')?.branches ?? []).length === 0, JSON.stringify({ child: registry.get('child-1'), branches: registry.get('source')?.branches }));
  }

  console.log('\nA child that cannot be removed is returned unlinked, with a warning');
  {
    const { registry, calls, driver } = await makeWorld({
      host: { archiveError: new Error('archive refused') },
      adapterFork: async () => { throw new SessionError('internal', 'provider fork failed'); },
    });
    const result = await driver.fork('source', { kind: 'keep', turnId: 'turn-2' });
    ok('the returned child is marked unlinked', result?.sessionId === 'child-1' && result?.link === 'unlinked', JSON.stringify(result));
    ok('the warning says the cleanup failed', typeof result?.warning === 'string' && /could not|clean/i.test(result.warning), JSON.stringify(result));
    const child = registry.get('child-1');
    ok('the registry keeps the half-built child unlinked and keeps its lineage', child?.link === 'unlinked' && child?.lineage?.parentSessionId === 'source', JSON.stringify(child));
    const sibling = registry.get('source')?.branches?.[0];
    ok('the sibling entry survives for later repair', sibling?.childSessionId === 'child-1', JSON.stringify(sibling));
    ok('the host attempted archival once', calls.filter((call) => call.kind === 'archive').length === 1, JSON.stringify(calls));
  }

  console.log('\nPreflight refuses before the DSH fork');
  {
    const cases = [
      ['an observed lease is lease-conflict', { source: { lease: 'observed' } }, 'lease-conflict'],
      ['an in-flight turn is turn-in-progress', { facts: { running: true } }, 'turn-in-progress'],
      ['a missing or open turn is invalid-state', { events: [{ type: 'turn/start', seq: 10, data: { turn: 2 } }] }, 'invalid-state'],
    ];
    for (const [name, options, code] of cases) {
      const { calls, driver } = await makeWorld(options);
      let error = null;
      try { await driver.fork('source', { kind: 'keep', turnId: 'turn-2' }); } catch (e) { error = e; }
      ok(name, error?.code === code, error && `${error.code}: ${error.message}`);
      ok(`${name}: the DSH fork never ran`, calls.every((call) => call.kind !== 'dsh'), JSON.stringify(calls));
    }
  }

  console.log('\nDivergence is the injected shared predicate, not a local rule');
  {
    const seen = [];
    const { calls, driver } = await makeWorld({
      divergenceOf: async (sessionId, cut) => {
        seen.push({ sessionId, cut });
        return { providerLeaf: 'leaf-9', anchorLeaf: 'entry-2' };
      },
    });
    let error = null;
    try { await driver.fork('source', { kind: 'keep', turnId: 'turn-2' }); } catch (e) { error = e; }
    ok('a divergent source is refused as divergence', error?.code === 'divergence', error && `${error.code}: ${error.message}`);
    ok('the predicate sees the cut anchor', seen[0]?.sessionId === 'source' && seen[0]?.cut?.turnId === 'turn-2' && seen[0]?.cut?.atSeq === 17, JSON.stringify(seen));
    ok('the DSH fork never ran', calls.every((call) => call.kind !== 'dsh'), JSON.stringify(calls));
  }

  console.log('\nBridge: the route passes the cut and options and binds the child canvas');
  {
    const { createCanvasBridge } =
      await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'bridge.js')).href);
    const { registry, driver } = await makeWorld();
    const bridge = createCanvasBridge({
      drivers: {
        claude: {
          provider: 'claude',
          capabilities: () => ({ forkAnchors: true }),
          fork: (sessionId, cut, options) => driver.fork(sessionId, cut, options),
        },
      },
      registry,
    });
    const result = await bridge.invoke('fork', {
      sessionId: 'source',
      cut: { kind: 'keep', turnId: 'turn-2' },
      canvasId: 'canvas-a',
    });
    ok('the bridge returns the child and binds its home canvas', result?.sessionId === 'child-1' && registry.get('child-1')?.homeCanvasId === 'canvas-a', JSON.stringify({ result, child: registry.get('child-1') }));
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

