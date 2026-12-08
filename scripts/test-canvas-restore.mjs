#!/usr/bin/env node
// Seam S2 (#38): the standalone file restore — "restore files to this turn".
//
// The advanced repair action restores the files turn N touched to their state
// before its user message. It never forks, never creates a session, never
// edits the conversation and never deletes anything. The provider's rewind
// primitive is injected; this driver owns the preflight (owned, completed,
// anchor, checkpoint, in-flight, cwd), the writer check, the confirmation
// token and the rewind ledger record.
//
// Run: node scripts/test-canvas-restore.mjs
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
// entry is seq 17. A restore of turn 2 anchors on the user message, never on
// the fork cut.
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

function fakeHost({ facts = {}, events = TURN_EVENTS } = {}) {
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
    // The standalone restore must never reach these.
    async forkSession(...args) {
      calls.push({ kind: 'fork', args });
      return { sessionId: 'unexpected-child' };
    },
    async createSession(...args) {
      calls.push({ kind: 'create', args });
      return { sessionId: 'unexpected-child' };
    },
    async archiveSession(...args) {
      calls.push({ kind: 'archive', args });
    },
  };
}

/** A scripted rewind primitive. `previews` is a queue; once it runs dry the
 *  last value repeats. */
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

async function makeWorld({
  medium = {},
  facts,
  events = TURN_EVENTS,
  host: hostOptions,
  rewind: rewindOptions,
  source = {},
  anchors = true,
  checkCwd,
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
      rewind: 'user-uuid-1', fork: 'entry-1', checkpointOwner: 'child-native',
    });
    await registry.saveTurnAnchor('source', 'turn-2', {
      rewind: 'user-uuid-2', fork: 'entry-2', checkpointOwner: 'child-native',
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
    ...(checkCwd ? { checkCwd } : {}),
  });
  return { registry, host, rewind, calls: host.calls, driver, events };
}

const errorOf = async (promise) => {
  try { await promise; return null; } catch (error) { return error; }
};
const forksOrSessions = (calls) => calls.filter(
  (call) => call.kind === 'fork' || call.kind === 'create' || call.kind === 'archive',
);
const previewAndApply = async (world, turnId = 'turn-2') => {
  const preview = await world.driver.previewRewind('source', turnId);
  return world.driver.applyRewind('source', turnId, { token: preview.token });
};

try {
  console.log('The dry-run names the files without changing anything');
  {
    const world = await makeWorld();
    const preview = await world.driver.previewRewind('source', 'turn-2');
    ok('the preview names the turn, the files and a token',
      preview?.turnId === 'turn-2'
      && preview.files?.[0] === 'src/a.ts'
      && Array.isArray(preview.skipped)
      && typeof preview.token === 'string'
      && preview.token.startsWith('restore-'),
      JSON.stringify(preview));
    ok('the preview surfaces the writer fact and the checkpoint owner',
      preview?.writer === 'clear' && preview?.checkpointOwner === 'child-native',
      JSON.stringify(preview));
    ok('the dry-run only previewed; nothing was applied',
      world.rewind.calls.length === 1 && world.rewind.calls[0].kind === 'preview',
      JSON.stringify(world.rewind.calls));
    ok('the dry-run forked nothing, created nothing and deleted nothing',
      forksOrSessions(world.calls).length === 0, JSON.stringify(world.calls));
    ok('the dry-run wrote no rewind ledger entry',
      (world.registry.get('source')?.rewinds ?? []).length === 0,
      JSON.stringify(world.registry.get('source')?.rewinds));
  }

  console.log('\nApply restores the source turn in place: no fork, no child, no conversation change');
  {
    const world = await makeWorld();
    const result = await previewAndApply(world);
    const applied = world.rewind.calls.filter((call) => call.kind === 'apply');
    ok('the rewind primitive targets the source session and turn',
      applied.length === 1 && applied[0].sessionId === 'source' && applied[0].turnId === 'turn-2',
      JSON.stringify(world.rewind.calls));
    ok('the result is complete and names the restored files',
      result?.status === 'complete' && result.files?.[0] === 'src/a.ts' && result.turnId === 'turn-2',
      JSON.stringify(result));
    ok('nothing was forked or minted',
      forksOrSessions(world.calls).length === 0, JSON.stringify(world.calls));
    ok('the session still exists and no child was registered',
      world.registry.get('source') !== null
      && world.registry.get('unexpected-child') == null,
      JSON.stringify(world.registry.get('source')));
    ok('no redo record was written', (world.registry.get('source')?.redos ?? []).length === 0,
      JSON.stringify(world.registry.get('source')?.redos));
    ok('no branch ledger entry was written', (world.registry.get('source')?.branches ?? []).length === 0,
      JSON.stringify(world.registry.get('source')?.branches));
    ok('the rewind ledger records the applied turn and files',
      world.registry.get('source')?.rewinds?.[0]?.turnId === 'turn-2'
      && world.registry.get('source')?.rewinds?.[0]?.outcome === 'applied'
      && world.registry.get('source')?.rewinds?.[0]?.files?.[0] === 'src/a.ts',
      JSON.stringify(world.registry.get('source')?.rewinds));
    ok('the conversation is still stale from the rewound turn: the files no longer match it',
      world.registry.get('source')?.fileStateStaleFromTurnId === 'turn-2',
      JSON.stringify(world.registry.get('source')?.fileStateStaleFromTurnId));
    ok('the durable conversation log was only read, never rewritten',
      world.events === TURN_EVENTS
      && world.calls.filter((call) => call.kind === 'events').length >= 1,
      JSON.stringify(world.calls.filter((call) => call.kind === 'events').map((call) => call.kind)));
  }

  console.log('\nA bookkeeping fault after the files moved does not fake a failed restore');
  {
    const ledger = await makeWorld();
    ledger.registry.recordRewind = async () => { throw new Error('the registry is unwritable'); };
    const result = await previewAndApply(ledger);
    ok('a ledger fault still reports the completed restore',
      result?.status === 'complete', JSON.stringify(result));
    ok('the primitive did run before the ledger fault',
      ledger.rewind.calls.filter((call) => call.kind === 'apply').length === 1,
      JSON.stringify(ledger.rewind.calls));

    const marker = await makeWorld();
    marker.registry.put = async () => { throw new Error('the stale marker is unwritable'); };
    const marked = await previewAndApply(marker);
    ok('a stale-marker fault still reports the completed restore',
      marked?.status === 'complete', JSON.stringify(marked));
    ok('the restored files are still named',
      marked?.files?.[0] === 'src/a.ts', JSON.stringify(marked));
  }

  console.log('\nOwned-only: observed, locked and converted sessions refuse before any write');
  {
    const observed = await makeWorld({ source: { lease: 'observed' } });
    let error = await errorOf(observed.driver.previewRewind('source', 'turn-2'));
    ok('an observed session refuses the dry-run as lease-conflict',
      error?.code === 'lease-conflict', error && `${error.code}: ${error.message}`);
    error = await errorOf(observed.driver.applyRewind('source', 'turn-2', { token: 'restore-x' }));
    ok('an observed session refuses the apply as lease-conflict',
      error?.code === 'lease-conflict', error && `${error.code}: ${error.message}`);
    ok('the observed session never reached the primitive',
      observed.rewind.calls.length === 0, JSON.stringify(observed.rewind.calls));

    const converted = await makeWorld({ source: { converted: { canvasId: 'canvas-a' } } });
    error = await errorOf(converted.driver.previewRewind('source', 'turn-2'));
    ok('a converted session is not-live (invalid-state)',
      error?.code === 'invalid-state' && error?.detail?.reason === 'not-live',
      error && `${error.code}: ${JSON.stringify(error.detail)}`);
    ok('the converted session never reached the primitive',
      converted.rewind.calls.length === 0, JSON.stringify(converted.rewind.calls));

    const archived = await makeWorld({ facts: { status: 'archived' } });
    error = await errorOf(archived.driver.previewRewind('source', 'turn-2'));
    ok('an archived session is not-live even on a direct route call',
      error?.code === 'invalid-state' && error?.detail?.reason === 'not-live'
      && error?.detail?.lifecycle === 'archived',
      error && `${error.code}: ${JSON.stringify(error.detail)}`);
    ok('the archived session never reached the primitive',
      archived.rewind.calls.length === 0, JSON.stringify(archived.rewind.calls));

    const unregistered = await makeWorld();
    unregistered.registry.stateOf = () => 'unregistered';
    error = await errorOf(unregistered.driver.applyRewind('source', 'turn-2', { token: 'restore-x' }));
    ok('a set-aside registry refuses the restore as not-live',
      error?.code === 'invalid-state' && error?.detail?.reason === 'not-live'
      && error?.detail?.lifecycle === 'unregistered',
      error && `${error.code}: ${JSON.stringify(error.detail)}`);
    ok('the unregistered restore never reached the primitive',
      unregistered.rewind.calls.length === 0, JSON.stringify(unregistered.rewind.calls));
  }

  console.log('\nThe dry-run is binding: a missing or stale token never reaches the primitive');
  {
    const world = await makeWorld();
    let error = await errorOf(world.driver.applyRewind('source', 'turn-2', {}));
    ok('apply without a token is bad-request',
      error?.code === 'bad-request', error && `${error.code}: ${error.message}`);
    ok('the unconfirmed apply never ran',
      world.rewind.calls.every((call) => call.kind !== 'apply'), JSON.stringify(world.rewind.calls));
    ok('the unconfirmed apply wrote no ledger entry',
      (world.registry.get('source')?.rewinds ?? []).length === 0,
      JSON.stringify(world.registry.get('source')?.rewinds));

    const changed = await makeWorld({
      rewind: { previews: [
        { files: ['src/a.ts'], skipped: [] },
        { files: ['src/b.ts'], skipped: [] },
      ] },
    });
    const preview = await changed.driver.previewRewind('source', 'turn-2');
    error = await errorOf(changed.driver.applyRewind('source', 'turn-2', { token: preview.token }));
    ok('a changed preview is token-mismatch, never a blind write',
      error?.code === 'invalid-state' && error?.detail?.reason === 'token-mismatch',
      error && `${error.code}: ${JSON.stringify(error.detail)}`);
    ok('the error names the new token and file set for re-confirmation',
      typeof error?.detail?.token === 'string' && error?.detail?.files?.[0] === 'src/b.ts',
      JSON.stringify(error?.detail));
    ok('the stale confirmation never reached the primitive',
      changed.rewind.calls.every((call) => call.kind !== 'apply'), JSON.stringify(changed.rewind.calls));
  }

  console.log('\nShared cwd: busy refuses, unverified requires explicit acknowledgment');
  {
    const busy = await makeWorld({
      checkCwd: async () => ({ state: 'live' }),
    });
    let preview = await busy.driver.previewRewind('source', 'turn-2');
    ok('a busy writer is still previewable (the preview is always allowed)',
      preview?.writer === 'busy', JSON.stringify(preview));
    let error = await errorOf(busy.driver.applyRewind('source', 'turn-2', { token: preview.token }));
    ok('a busy writer refuses the apply as cwd-busy',
      error?.code === 'cwd-busy', error && `${error.code}: ${error.message}`);
    ok('the busy apply never reached the primitive',
      busy.rewind.calls.every((call) => call.kind !== 'apply'), JSON.stringify(busy.rewind.calls));

    const unverified = await makeWorld({ checkCwd: async () => ({ state: 'unknown' }) });
    preview = await unverified.driver.previewRewind('source', 'turn-2');
    ok('an unconfirmed writer is unverified in the preview',
      preview?.writer === 'unverified', JSON.stringify(preview));
    error = await errorOf(unverified.driver.applyRewind('source', 'turn-2', { token: preview.token }));
    ok('an unconfirmed writer refuses without acknowledgment',
      error?.code === 'unverified' && error?.detail?.requiresConfirmation === true,
      error && `${error.code}: ${JSON.stringify(error.detail)}`);
    ok('the unacknowledged apply never reached the primitive',
      unverified.rewind.calls.every((call) => call.kind !== 'apply'), JSON.stringify(unverified.rewind.calls));
    const result = await unverified.driver.applyRewind('source', 'turn-2', {
      token: preview.token, acknowledgeWriter: true,
    });
    ok('an acknowledged unverified writer proceeds',
      result?.status === 'complete', JSON.stringify(result));
    ok('the acknowledged apply ran exactly once',
      unverified.rewind.calls.filter((call) => call.kind === 'apply').length === 1,
      JSON.stringify(unverified.rewind.calls));
  }

  console.log('\nPreflight: completed turn, anchor, checkpoint, in-flight, cwd');
  {
    const cases = [
      ['an inherited checkpoint is inherited-no-checkpoint', {}, 'inherited-no-checkpoint', 'turn-3'],
      ['a turn with no anchor is missing-anchor', { anchors: false }, 'invalid-state', 'turn-2'],
      ['a running turn is turn-in-progress', { facts: { running: true } }, 'turn-in-progress'],
      ['a moved cwd is cwd-changed', { facts: { cwd: '/elsewhere' } }, 'cwd-changed'],
      ['a missing turn is invalid-state',
        { events: TURN_EVENTS.filter((event) => event.data?.turn !== 2) }, 'invalid-state'],
    ];
    for (const [name, options, code, turnId = 'turn-2'] of cases) {
      const world = await makeWorld(options);
      const error = await errorOf(world.driver.previewRewind('source', turnId));
      ok(name, error?.code === code, error && `${error.code}: ${error.message}`);
      ok(`${name}: the primitive never ran`,
        world.rewind.calls.length === 0, JSON.stringify(world.rewind.calls));
    }

    const open = await makeWorld({
      events: TURN_EVENTS.filter((event) => event.seq !== 17),
    });
    const openError = await errorOf(open.driver.previewRewind('source', 'turn-2'));
    ok('a turn that never closed is not-completed',
      openError?.code === 'invalid-state' && openError?.detail?.reason === 'not-completed',
      openError && `${openError.code}: ${JSON.stringify(openError.detail)}`);
  }

  console.log('\nA throwing apply is diagnosable and leaves the conversation and session in place');
  {
    const failure = new SessionError('internal', 'the checkpoint store is unreadable');
    const world = await makeWorld({ rewind: { applyError: failure } });
    const preview = await world.driver.previewRewind('source', 'turn-2');
    const error = await errorOf(world.driver.applyRewind('source', 'turn-2', { token: preview.token }));
    ok('the primitive failure surfaces with its code and message',
      error?.code === 'internal' && /unreadable/.test(error.message),
      error && `${error.code}: ${error.message}`);
    ok('the failed attempt is in the rewind ledger',
      world.registry.get('source')?.rewinds?.[0]?.outcome === 'failed'
      && world.registry.get('source')?.rewinds?.[0]?.turnId === 'turn-2',
      JSON.stringify(world.registry.get('source')?.rewinds));
    ok('the session still exists and was not archived',
      world.registry.get('source') !== null
      && forksOrSessions(world.calls).length === 0,
      JSON.stringify(world.calls));
    ok('the conversation log was not rewritten',
      world.events === TURN_EVENTS, JSON.stringify(world.events === TURN_EVENTS));
    ok('a throwing apply is treated as possibly written: the session is stale',
      world.registry.get('source')?.fileStateStaleFromTurnId === 'turn-2',
      JSON.stringify(world.registry.get('source')?.fileStateStaleFromTurnId));
  }

  console.log('\nPartial restores are reported, not disguised');
  {
    const world = await makeWorld({
      rewind: {
        previews: [{ files: ['src/a.ts'], skipped: ['src/b.ts'] }],
        applyResult: { files: ['src/a.ts'], skipped: ['src/b.ts'] },
      },
    });
    const result = await previewAndApply(world);
    ok('a skipped link makes the result partial',
      result?.status === 'partial' && result?.partial === true
      && result.files?.[0] === 'src/a.ts' && result.skipped?.[0] === 'src/b.ts',
      JSON.stringify(result));
    ok('the partial restore is in the ledger',
      world.registry.get('source')?.rewinds?.[0]?.outcome === 'partial'
      && world.registry.get('source')?.rewinds?.[0]?.skipped?.[0] === 'src/b.ts',
      JSON.stringify(world.registry.get('source')?.rewinds));
    ok('a partial restore still creates no session',
      forksOrSessions(world.calls).length === 0, JSON.stringify(world.calls));
  }

  console.log('\nCapabilities and the bridge route');
  {
    const { createCanvasBridge } =
      await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'bridge.js')).href);
    const registry = await createStorageRegistry({
      storageDomain: fakeStorageDomain(), logger: quietLogger,
    });
    const without = createRedoDriver({ host: fakeHost(), rewind: null, registry });
    ok('no primitive means the restore capability is off',
      without.capabilities().rewindFiles === false, JSON.stringify(without.capabilities()));
    const withPrimitive = createRedoDriver({ host: fakeHost(), rewind: fakeRewind(), registry });
    ok('a primitive declares the restore capability',
      withPrimitive.capabilities().rewindFiles === true, JSON.stringify(withPrimitive.capabilities()));

    const world = await makeWorld();
    const bridge = createCanvasBridge({
      drivers: {
        claude: {
          provider: 'claude',
          capabilities: () => ({ rewindFiles: true }),
          previewRewind: (...args) => world.driver.previewRewind(...args),
          applyRewind: (...args) => world.driver.applyRewind(...args),
        },
      },
      registry: world.registry,
    });
    const preview = await bridge.invoke('previewRewind', { sessionId: 'source', turnId: 'turn-2' });
    ok('the bridge preview route answers the token', typeof preview?.token === 'string', JSON.stringify(preview));
    const result = await bridge.invoke('applyRewind', {
      sessionId: 'source', turnId: 'turn-2', token: preview.token, acknowledgeWriter: false,
    });
    ok('the bridge apply route forwards the confirmation token',
      result?.status === 'complete' && result.files?.[0] === 'src/a.ts', JSON.stringify(result));
    const noToken = await errorOf(bridge.invoke('applyRewind', { sessionId: 'source', turnId: 'turn-2' }));
    ok('the bridge refuses an apply without a token',
      noToken?.code === 'bad-request', noToken && `${noToken.code}: ${noToken.message}`);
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
