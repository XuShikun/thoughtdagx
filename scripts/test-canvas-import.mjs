#!/usr/bin/env node
// Seam S2 (#40, #41): the import core over a fake provider source and storage.
//
// The host half owns a one-time takeover: a deterministic DSH session id, a
// one-time seed of the provider transcript, a link to the provider session,
// and a persisted `reserved → created → attached → ready` state machine. The
// fakes below supply exactly the two foreign things the driver must not
// understand — the provider transcript and the DSH storage — so the tests can
// observe the takeover's public behavior:
//
//   - a deterministic id, one seed, one link, and a ready record;
//   - synthetic user rows are filtered and turn ids stay stable;
//   - repeated imports open the existing session instead of creating another;
//   - the writer tri-state maps to owned / source-busy / unverified;
//   - an interrupted import resumes from its last completed step;
//   - conflicts keep the completed steps and never delete the source;
//   - same-source imports are single-flight;
//   - the home canvas is bound conditionally.
//
// Scanning and the upstream batch (#41) are held against the same seam:
//   - a scan lists sessions read-only and degrades per entry, while only an
//     unreadable provider directory is a dialog-level error;
//   - session-level parents are inferred across files and the upstream walk
//     is root-first, bounded at an imported ancestor, and cycle-safe;
//   - a stop skips only the next step, never the takeover in flight.
//
// Run: node scripts/test-canvas-import.mjs
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile as readFs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const noop = () => {};
const quietLogger = { info: noop, warn: noop, error: noop, debug: noop };

const { createStorageRegistry } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'session-registry.js')).href
);
const { createCanvasBridge } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'bridge.js')).href
);
const { createImportDriver, importSessionId, isSyntheticUserLine } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'import-driver.js')).href
);
const { parseClaudeTranscript, linkClaudeSessionParents, scanClaudeSessions } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'claude-source.js')).href
);
const { buildSeedEvents } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'dsh-import-host.js')).href
);
const { observeArchivedRuntimes } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'archive-release.js')).href
);

// ── the stand-in storage domain (the same two layouts the registry declares) ──
function fakeStorageDomain(medium = {}) {
  return {
    medium,
    async open(spec) {
      const stored = medium[spec.name] ?? { version: spec.version, tables: {} };
      const accepted = [spec.version, ...(spec.compatibleVersions ?? [])];
      if (!accepted.includes(stored.version)) {
        throw Object.assign(new Error(`domain '${spec.name}': stored version ${stored.version} is not accepted`), { code: 'version-mismatch' });
      }
      const tables = new Map();
      for (const [table, tableSpec] of Object.entries(spec.tables)) {
        const records = new Map();
        for (const [key, raw] of Object.entries(stored.tables?.[table] ?? {})) {
          records.set(key, tableSpec.valueSchema.parse(raw));
        }
        tables.set(table, records);
      }
      const domain = {
        name: spec.name,
        writes: [],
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
            async put(key, value) { records.set(key, value); domain.writes.push({ table: name, key }); publish(); },
            async delete(key) { const had = records.delete(key); if (had) { domain.writes.push({ table: name, key }); publish(); } return had; },
            async update(key, fn) {
              if (!records.has(key)) throw new Error(`missing-key: ${key}`);
              const next = fn(records.get(key));
              records.set(key, next);
              domain.writes.push({ table: name, key });
              publish();
              return next;
            },
          };
        },
        async close() {},
      };
      return domain;
    },
  };
}

// ── the fake provider source: one transcript, by provider session id ──
// `scan` answers the same store's listing (#41). A scan never reads a
// transcript; a partial failure is a `skipped` row, and only an unreadable
// store throws.
function fakeSource(transcripts = {}) {
  const reads = [];
  const scans = [];
  let failRead = null;
  let failScan = null;
  let delayMs = 0;
  let scanResult = null;
  return {
    reads,
    scans,
    transcripts,
    fail(message) { failRead = message; },
    failScanWith(message) { failScan = message; },
    scanWith(sessions, skipped = []) { scanResult = { sessions, skipped }; },
    delay(ms) { delayMs = ms; },
    async scan(request = {}) {
      scans.push(request);
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (failScan) {
        const error = new Error(failScan);
        error.code = 'source-unreadable';
        throw error;
      }
      return {
        provider: request.provider ?? 'claude',
        sessions: structuredClone(scanResult?.sessions ?? []),
        skipped: structuredClone(scanResult?.skipped ?? []),
      };
    },
    async read(request) {
      reads.push(request);
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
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

// ── the fake DSH host: workspace resolution and one creation-time seed ──
function fakeHost({ workspaces = ['/work'] } = {}) {
  const created = [];
  const sessions = new Map();
  const attached = [];
  let creations = 0;
  let failCreate = null;
  let failAttach = null;
  return {
    created,
    sessions,
    attached,
    get creations() { return creations; },
    failCreateWith(error) { failCreate = error; },
    failAttachWith(error) { failAttach = error; },
    async resolveWorkspace(cwd) {
      return workspaces.includes(cwd) ? { workspaceId: `ws:${cwd}`, cwd } : null;
    },
    async importedSessionExists(sessionId) {
      return sessions.has(sessionId);
    },
    async createImportedSession(request) {
      creations++;
      if (failCreate) throw failCreate;
      created.push(structuredClone(request));
      // creation is keyed by the deterministic id; a retry never mints a second
      sessions.set(request.sessionId, { ...structuredClone(request) });
      return { sessionId: request.sessionId };
    },
    async attachWorkspace(sessionId, workspaceId) {
      if (failAttach) throw failAttach;
      attached.push({ sessionId, workspaceId });
    },
  };
}

function fakeLiveness(state = 'none') {
  const calls = [];
  const bulkCalls = [];
  const answer = () => (state === 'live'
    ? { state: 'live', reason: 'source-busy', lease: 'observed', detail: { holders: [{ pid: 7 }] } }
    : state === 'unknown'
      ? { state: 'unknown', reason: 'unverified', lease: 'observed', detail: {} }
      : { state: 'none', reason: null, lease: 'owned', detail: {} });
  return {
    calls,
    bulkCalls,
    set(next) { state = next; },
    async checkSource(input) {
      calls.push(input);
      return answer();
    },
    // The bulk form a scan uses: one registry read for every listed session.
    async checkSources(ids) {
      bulkCalls.push([...ids]);
      return new Map(ids.map((id) => [id, answer()]));
    },
  };
}

const transcript = {
  provider: 'claude',
  providerSessionId: 'p-1',
  title: 'Imported session',
  cwd: '/work',
  leaf: 'leaf-2',
  turns: [
    { providerTurnId: 'u-1', providerIndex: 0, question: 'First?', answer: 'First answer.', rewind: 'rewind-1', fork: 'fork-1' },
    { providerTurnId: 'u-2', providerIndex: 1, question: '[Request interrupted by user]', answer: '' },
    { providerTurnId: 'u-3', providerIndex: 2, question: 'Second?', answer: 'Second answer.', rewind: 'rewind-3', fork: 'fork-2' },
  ],
};

async function setup({ transcript: body = transcript, liveness = 'none', workspaces = ['/work'], host: hostOptions = {} } = {}) {
  const source = fakeSource({ [body.providerSessionId]: body });
  const host = fakeHost({ workspaces, ...hostOptions });
  const live = fakeLiveness(liveness);
  const registry = await createStorageRegistry({ storageDomain: fakeStorageDomain(), logger: quietLogger });
  const driver = createImportDriver({ source, host, registry, liveness: live, provider: 'claude', logger: quietLogger });
  return { source, host, live, registry, driver };
}

const batchTmp = mkdtempSync(join(tmpdir(), 'tdag-import-batch-'));
const batchBundle = join(batchTmp, 'import-batch.mjs');
let planImportBatch, runImportBatch;

try {
  // The batch order and stop semantics live in the client half (#41); bundle
  // that one module so the pure functions run under node without a DOM.
  await build({
    stdin: {
      contents: `export * from './lib/unified/import-batch';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: batchBundle,
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  });
  ({ planImportBatch, runImportBatch } = await import(pathToFileURL(batchBundle).href));

  console.log('The takeover: one deterministic session, one seed, one link');
  {
    const { source, host, live, registry, driver } = await setup();
    const result = await driver.importSession({
      provider: 'claude', providerSessionId: 'p-1', cwd: '/work', title: 'Ignored title', canvasId: 'canvas-a',
    });
    const expectedId = importSessionId('claude', 'p-1', 0);
    ok('the DSH session id is deterministic', result.sessionId === expectedId, `${result.sessionId} vs ${expectedId}`);
    ok('the session id is stable across calls', importSessionId('claude', 'p-1', 0) === expectedId);
    ok('generation 0 is the first import', result.generation === 0, String(result.generation));
    ok('the host resolved the cwd as a registered workspace', host.attached.length === 1 && host.attached[0].workspaceId === 'ws:/work', JSON.stringify(host.attached));
    ok('the host created exactly one DSH session', host.creations === 1 && host.created.length === 1, String(host.creations));
    ok('the seed carries the filtered turns', host.created[0]?.turns?.length === 2, JSON.stringify(host.created[0]?.turns));
    ok('the synthetic user row is filtered', host.created[0]?.turns?.every((turn) => turn.question !== '[Request interrupted by user]'), JSON.stringify(host.created[0]?.turns));
    ok('the seed turn ids are stable and ordered', host.created[0]?.turns?.[0]?.turnId === 'turn-1' && host.created[0]?.turns?.[1]?.turnId === 'turn-2', JSON.stringify(host.created[0]?.turns?.map((t) => t.turnId)));
    ok('the provider transcript was read once', source.reads.length === 1, String(source.reads.length));
    ok('the writer was checked once for this import', live.calls.length === 1, String(live.calls.length));
    const record = registry.get(expectedId);
    ok('the record reaches ready', record?.importState === 'ready', JSON.stringify(record));
    ok('the provider session is linked', record?.link === 'linked' && record?.providerSessionId === 'p-1', JSON.stringify(record));
    ok('the import source is recorded', record?.importSource?.providerSessionId === 'p-1' && record?.importSource?.cwd === '/work', JSON.stringify(record?.importSource));
    ok('the provider leaf is recorded for divergence', record?.importSource?.leaf === 'leaf-2', JSON.stringify(record?.importSource));
    ok('a clean source is owned', record?.lease === 'owned' && record?.lockReason === null, `${record?.lease}/${record?.lockReason}`);
    ok('the canonical title comes from the transcript', host.created[0]?.title === 'Imported session', host.created[0]?.title);
    ok('the turn anchors are persisted', registry.loadTurnAnchor(expectedId, 'turn-1')?.fork === 'fork-1' && registry.loadTurnAnchor(expectedId, 'turn-2')?.fork === 'fork-2', JSON.stringify(registry.loadTurnAnchor(expectedId, 'turn-1')));
    ok('the synthetic line is recognized by the shared predicate', isSyntheticUserLine('[Request interrupted by user]') === true);
  }

  console.log('\nSynthetic rows');
  {
    ok('an ordinary question is not synthetic', isSyntheticUserLine('Could you explain this?') === false);
    ok('a tool-use interrupt is synthetic', isSyntheticUserLine('[Request interrupted by user for tool use]') === true);
    ok('synthetic detection is anchored, not a substring match', isSyntheticUserLine('The log said [Request interrupted by user]') === false);
  }

  console.log('\nA repeated import opens the existing session');
  {
    const { host, live, registry, driver } = await setup();
    const first = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' });
    const second = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' });
    ok('the second import returns the same session', second.sessionId === first.sessionId, `${first.sessionId} vs ${second.sessionId}`);
    ok('the second import creates nothing', host.creations === 1, String(host.creations));
    ok('the second import is marked as reused', second.reused === true, JSON.stringify(second));
    ok('the registry still holds one ready record', registry.get(first.sessionId)?.importState === 'ready');
    ok('the writer is not re-checked on a repeat', live.calls.length === 1, String(live.calls.length));
  }

  console.log('\nThe writer tri-state decides the lease, never a refusal');
  {
    for (const { state, lease, lock } of [
      { state: 'none', lease: 'owned', lock: null },
      { state: 'live', lease: 'observed', lock: 'source-busy' },
      { state: 'unknown', lease: 'observed', lock: 'unverified' },
    ]) {
      const { host, registry, driver } = await setup({ liveness: state });
      const result = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' });
      const record = registry.get(result.sessionId);
      ok(`${state} still imports`, record?.importState === 'ready', JSON.stringify(record));
      ok(`${state} creates one session`, host.creations === 1, String(host.creations));
      ok(`${state} records the lease ${lease}`, record?.lease === lease, record?.lease);
      ok(`${state} records the lock ${lock}`, record?.lockReason === lock, String(record?.lockReason));
    }
  }

  console.log('\nFailure keeps what already completed');
  {
    const { source, host, registry, driver } = await setup();
    source.fail('the transcript vanished');
    const error = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' }).catch((e) => e);
    ok('an unreadable source is source-unreadable', error?.code === 'source-unreadable', error?.code);
    ok('an unreadable source creates nothing', host.creations === 0, String(host.creations));
    ok('an unreadable source writes no record', registry.get(importSessionId('claude', 'p-1', 0)) === null);
  }
  {
    const { host, registry, driver } = await setup({ workspaces: [] });
    const error = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' }).catch((e) => e);
    ok('an unregistered cwd is workspace-unregistered', error?.code === 'workspace-unregistered', error?.code);
    ok('an unregistered cwd creates nothing', host.creations === 0, String(host.creations));
    ok('an unregistered cwd writes no record', registry.get(importSessionId('claude', 'p-1', 0)) === null);
  }
  {
    // The transcript's recorded cwd may be stale; the workspace the user
    // picked in the dialog is the one the session must land in.
    const moved = { ...transcript, cwd: '/from-the-file' };
    const { host, registry, driver } = await setup({ transcript: moved });
    const result = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' });
    ok('the chosen workspace outranks a stale transcript cwd', host.created[0]?.cwd === '/work', host.created[0]?.cwd);
    ok('the record keeps the chosen workspace', registry.get(result.sessionId)?.importSource?.cwd === '/work', registry.get(result.sessionId)?.importSource?.cwd);
  }
  {
    const { host, registry, driver } = await setup();
    host.failCreateWith(new Error('the session store is unavailable'));
    const first = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' }).catch((e) => e);
    ok('an unexpected creation failure is internal', first?.code === 'internal', first?.code);
    ok('a failed creation keeps the reserved step', registry.get(importSessionId('claude', 'p-1', 0))?.importState === 'reserved', registry.get(importSessionId('claude', 'p-1', 0))?.importState);
    host.failCreateWith(null);
    const retried = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' });
    ok('a retry completes from reserved', registry.get(retried.sessionId)?.importState === 'ready');
    ok('a retry creates exactly one session', host.created.length === 1 && host.creations === 2, `${host.created.length}/${host.creations}`);
    ok('a retry that mints the session is not reported as a reuse', retried.reused === false, JSON.stringify(retried));
  }
  {
    const { host, live, registry, driver } = await setup();
    host.failAttachWith(new Error('the workspace refused the session'));
    const first = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' }).catch((e) => e);
    ok('an attach failure is internal', first?.code === 'internal', first?.code);
    ok('an attach failure keeps the created step', registry.get(importSessionId('claude', 'p-1', 0))?.importState === 'created', registry.get(importSessionId('claude', 'p-1', 0))?.importState);
    host.failAttachWith(null);
    const retried = await driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' });
    ok('a retry resumes without creating again', host.creations === 1, String(host.creations));
    ok('a retry reaches ready', registry.get(retried.sessionId)?.importState === 'ready');
    ok('a retry attaches once', host.attached.length === 1, String(host.attached.length));
    ok('the writer is checked once across the resume', live.calls.length === 1, String(live.calls.length));
  }

  console.log('\nSame-source imports are single-flight');
  {
    const { source, host, driver } = await setup();
    source.delay(25);
    const [first, second] = await Promise.all([
      driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' }),
      driver.importSession({ provider: 'claude', providerSessionId: 'p-1', cwd: '/work' }),
    ]);
    ok('both calls return the same session', first.sessionId === second.sessionId);
    ok('the transcript is read once', source.reads.length === 1, String(source.reads.length));
    ok('one session is created', host.creations === 1, String(host.creations));
  }

  console.log('\nScanning lists provider sessions read-only (#41)');
  {
    const { source, host, live, registry, driver } = await setup();
    await registry.put('session-imported', {
      provider: 'claude',
      link: 'linked',
      importState: 'ready',
      generation: 0,
      importSource: { provider: 'claude', providerSessionId: 'p-2', cwd: '/work' },
    });
    source.scanWith([
      {
        provider: 'claude', providerSessionId: 'p-2', title: 'Second', cwd: '/work',
        updatedAt: '2026-01-02T00:00:00.000Z', turnCount: 4, skippedLines: 0, parentProviderSessionId: 'p-1',
      },
      {
        provider: 'claude', providerSessionId: 'p-1', title: 'First', cwd: '/work',
        updatedAt: '2026-01-01T00:00:00.000Z', turnCount: 2, skippedLines: 3, parentProviderSessionId: null,
      },
    ], [{ file: '/x/bad.jsonl', reason: 'unreadable' }]);

    const result = await driver.scanExternalSessions({ provider: 'claude' });
    const byId = new Map(result.sessions.map((entry) => [entry.providerSessionId, entry]));
    ok('the scan lists both sessions', result.sessions.length === 2,
      JSON.stringify(result.sessions.map((entry) => entry.providerSessionId)));
    ok('the provider is echoed', result.provider === 'claude', result.provider);
    ok('turn counts and skipped lines pass through',
      byId.get('p-1')?.turnCount === 2 && byId.get('p-1')?.skippedLines === 3,
      JSON.stringify(byId.get('p-1')));
    ok('the session-level parent passes through',
      byId.get('p-2')?.parentProviderSessionId === 'p-1', JSON.stringify(byId.get('p-2')));
    ok('an imported source is marked ready with its DSH session',
      byId.get('p-2')?.importState === 'ready' && byId.get('p-2')?.importedSessionId === 'session-imported',
      JSON.stringify(byId.get('p-2')));
    ok('an unimported source carries no state',
      byId.get('p-1')?.importState === null && byId.get('p-1')?.importedSessionId === null,
      JSON.stringify(byId.get('p-1')));
    ok('the writer registry is read once for the whole scan',
      live.bulkCalls.length === 1 && live.bulkCalls[0].length === 2, JSON.stringify(live.bulkCalls));
    ok('liveness is attached per entry', byId.get('p-1')?.liveness === 'none', byId.get('p-1')?.liveness);
    ok('a partial failure is a count, not a missing or wrong entry',
      result.skippedSessions === 1, String(result.skippedSessions));
    ok('scanning reads no transcript', source.reads.length === 0, String(source.reads.length));
    ok('scanning creates and seeds nothing',
      host.creations === 0 && host.created.length === 0, String(host.creations));

    const plain = await driver.scanExternalSessions({ provider: 'claude' });
    ok('upstream is absent unless it was requested', !('upstream' in plain), JSON.stringify(Object.keys(plain)));
  }

  console.log('\nOnly an unreadable provider store is a dialog-level scan error (#41)');
  {
    const { source, host, registry, driver } = await setup();
    source.failScanWith('permission denied');
    const error = await driver.scanExternalSessions({ provider: 'claude' }).catch((e) => e);
    ok('an unreadable store is source-unreadable', error?.code === 'source-unreadable', error?.code);
    ok('an unreadable store creates nothing', host.creations === 0, String(host.creations));
    ok('an unreadable store writes no record',
      registry.get(importSessionId('claude', 'p-1', 0)) === null);

    source.failScanWith(null);
    source.scanWith([
      { provider: 'claude', providerSessionId: 'p-1', turnCount: 1, skippedLines: 0 },
    ]);
    const retried = await driver.scanExternalSessions({ provider: 'claude' });
    ok('a retried scan answers the listing', retried.sessions.length === 1, JSON.stringify(retried.sessions));
    ok('the retry used the same driver', source.scans.length === 2, String(source.scans.length));
  }

  console.log('\nUpstream recursion is root-first, bounded and cycle-safe (#41)');
  {
    const { source, registry, driver } = await setup();
    source.scanWith([
      { providerSessionId: 'p-0', title: 'Root', cwd: '/work', turnCount: 1, skippedLines: 0, parentProviderSessionId: null },
      { providerSessionId: 'p-1', turnCount: 1, skippedLines: 0, parentProviderSessionId: 'p-0' },
      { providerSessionId: 'p-2', turnCount: 1, skippedLines: 0, parentProviderSessionId: 'p-1' },
      { providerSessionId: 'p-3', turnCount: 1, skippedLines: 0, parentProviderSessionId: 'p-2' },
      { providerSessionId: 'p-cycle-a', turnCount: 1, skippedLines: 0, parentProviderSessionId: 'p-cycle-b' },
      { providerSessionId: 'p-cycle-b', turnCount: 1, skippedLines: 0, parentProviderSessionId: 'p-cycle-a' },
      { providerSessionId: 'p-orphan', turnCount: 1, skippedLines: 0, parentProviderSessionId: 'p-missing' },
    ]);
    const upstreamOf = async (target) => driver.scanExternalSessions({
      provider: 'claude', providerSessionId: target, includeUpstream: true,
    });
    const upstreamIds = async (target) => (await upstreamOf(target)).upstream
      .map((entry) => entry.providerSessionId);

    const full = await upstreamOf('p-3');
    ok('ancestors come back root first and exclude the target',
      full.upstream.map((entry) => entry.providerSessionId).join(',') === 'p-0,p-1,p-2',
      JSON.stringify(full.upstream));
    ok('a complete chain is not marked truncated', full.upstreamTruncated === false,
      String(full.upstreamTruncated));
    ok('a root has no upstream', (await upstreamIds('p-0')).length === 0);
    const cycle = await upstreamOf('p-cycle-a');
    ok('a cycle terminates', cycle.upstream.map((entry) => entry.providerSessionId).join(',') === 'p-cycle-b',
      JSON.stringify(cycle.upstream));
    ok('a cycle is reported as a truncated chain', cycle.upstreamTruncated === true,
      String(cycle.upstreamTruncated));
    const orphan = await upstreamOf('p-orphan');
    ok('a missing parent stops the walk', orphan.upstream.length === 0);
    ok('a missing parent is reported as a truncated chain', orphan.upstreamTruncated === true,
      String(orphan.upstreamTruncated));

    await registry.put('session-resuming', {
      provider: 'claude',
      link: 'linked',
      importState: 'created',
      generation: 0,
      importSource: { provider: 'claude', providerSessionId: 'p-1', cwd: '/work' },
    });
    const resuming = await upstreamIds('p-3');
    ok('a recoverable ancestor is brought along, not treated as the boundary',
      resuming.join(',') === 'p-0,p-1,p-2', JSON.stringify(resuming));

    await registry.put('session-resuming', { importState: 'ready' });
    const bounded = await upstreamIds('p-3');
    ok('a ready ancestor is included as the boundary and nothing above it',
      bounded.join(',') === 'p-1,p-2', JSON.stringify(bounded));

    const viaQueryString = await driver.scanExternalSessions({
      provider: 'claude', providerSessionId: 'p-3', includeUpstream: '1',
    });
    ok('the bridge query string form enables upstream',
      viaQueryString.upstream.map((entry) => entry.providerSessionId).join(',') === 'p-1,p-2',
      JSON.stringify(viaQueryString.upstream));

    const missingTarget = await driver.scanExternalSessions({
      provider: 'claude', includeUpstream: true,
    }).catch((e) => e);
    ok('upstream without a target is bad-request', missingTarget?.code === 'bad-request', missingTarget?.code);
  }

  console.log('\nA scanned session imports through the same validation (#41)');
  {
    const { source, registry, driver } = await setup();
    source.transcripts['p-outside'] = {
      ...structuredClone(transcript), providerSessionId: 'p-outside', cwd: '/outside',
    };
    source.scanWith([
      { providerSessionId: 'p-1', cwd: '/work', turnCount: 2, skippedLines: 0, parentProviderSessionId: null },
      { providerSessionId: 'p-outside', cwd: '/outside', turnCount: 1, skippedLines: 0, parentProviderSessionId: null },
    ]);
    const scan = await driver.scanExternalSessions({ provider: 'claude' });
    ok('the scan lists registered and unregistered folders alike', scan.sessions.length === 2,
      JSON.stringify(scan.sessions.map((entry) => entry.cwd)));

    const imported = await driver.importSession({
      provider: 'claude', providerSessionId: 'p-1', cwd: '/work',
    });
    ok('a scanned session imports through the shared path',
      registry.get(imported.sessionId)?.importState === 'ready', JSON.stringify(registry.get(imported.sessionId)));
    const refused = await driver.importSession({
      provider: 'claude', providerSessionId: 'p-outside', cwd: '/outside',
    }).catch((e) => e);
    ok('an unregistered scanned folder is refused identically',
      refused?.code === 'workspace-unregistered', refused?.code);
    ok('the refused scan entry created nothing', registry.get(importSessionId('claude', 'p-outside', 0)) === null);
  }

  console.log('\nThe transcript scanner degrades per entry (#41)');
  {
    const dir = mkdtempSync(join(tmpdir(), 'tdag-scan-'));
    try {
      mkdirSync(join(dir, 'proj-a'), { recursive: true });
      mkdirSync(join(dir, 'proj-b'), { recursive: true });
      const older = [
        { type: 'custom-title', customTitle: 'Older copy' },
        { type: 'user', uuid: 'root-1', parentUuid: null, sessionId: 'p-1', cwd: '/work', message: { content: 'Older?' } },
        { type: 'assistant', uuid: 'leaf-root', parentUuid: 'root-1', message: { content: [{ type: 'text', text: 'Older answer.' }] } },
      ].map((row) => JSON.stringify(row)).join('\n');
      const fresher = [
        { type: 'custom-title', customTitle: 'Fresher copy' },
        { type: 'user', uuid: 'root-1', parentUuid: null, sessionId: 'p-1', cwd: '/work', message: { content: 'Fresher?' } },
        { type: 'assistant', uuid: 'leaf-root', parentUuid: 'root-1', message: { content: [{ type: 'text', text: 'Fresher answer.' }] } },
      ].map((row) => JSON.stringify(row)).join('\n');
      const child = [
        { type: 'user', uuid: 'child-1', parentUuid: 'leaf-root', sessionId: 'p-2', cwd: '/work', message: { content: 'Continue?' } },
      ].map((row) => JSON.stringify(row)).join('\n');

      writeFileSync(join(dir, 'proj-a', 'p-1.jsonl'), older);
      writeFileSync(join(dir, 'proj-b', 'p-1.jsonl'), fresher);
      writeFileSync(join(dir, 'proj-a', 'p-2.jsonl'), child);
      writeFileSync(join(dir, 'proj-a', 'torn.jsonl'), 'not json at all');

      const result = await scanClaudeSessions({
        projectsDir: dir,
        statFile: async (path) => ({ mtimeMs: path.includes('proj-b') ? 2000 : 1000 }),
      });
      const byId = new Map(result.sessions.map((entry) => [entry.providerSessionId, entry]));
      ok('the valid transcripts are listed', result.sessions.length === 2,
        JSON.stringify(result.sessions.map((entry) => entry.providerSessionId)));
      ok('a duplicate id keeps the freshest copy', byId.get('p-1')?.title === 'Fresher copy',
        byId.get('p-1')?.title);
      ok('a torn-only file is skipped, not fatal',
        result.skipped.length === 1 && result.skipped[0]?.reason === 'unparsable',
        JSON.stringify(result.skipped));
      ok('the skip does not hide the readable sessions', byId.has('p-1') && byId.has('p-2'));
      ok('the scan infers the cross-file parent', byId.get('p-2')?.parentProviderSessionId === 'p-1',
        JSON.stringify(byId.get('p-2')));
      ok('the turn count and updated time are exposed',
        byId.get('p-1')?.turnCount === 1 && byId.get('p-1')?.updatedAt === new Date(2000).toISOString(),
        JSON.stringify({ turnCount: byId.get('p-1')?.turnCount, updatedAt: byId.get('p-1')?.updatedAt }));

      const missing = await scanClaudeSessions({ projectsDir: join(dir, 'missing') });
      ok('a missing provider directory is simply empty',
        missing.sessions.length === 0 && missing.skipped.length === 0, JSON.stringify(missing));
      const badProvider = await scanClaudeSessions({ projectsDir: dir, provider: 'other' }).catch((e) => e);
      ok('another provider is refused instead of misread', badProvider?.code === 'bad-request', badProvider?.code);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('\nAn unchanged transcript is not re-read (#41 perf)');
  {
    const dir = mkdtempSync(join(tmpdir(), 'tdag-scan-cache-'));
    try {
      mkdirSync(join(dir, 'proj'), { recursive: true });
      const file = join(dir, 'proj', 'p-1.jsonl');
      writeFileSync(file, [
        { type: 'user', uuid: 'root-1', parentUuid: null, sessionId: 'p-1', cwd: '/work', message: { content: 'Cached?' } },
        { type: 'assistant', uuid: 'leaf-root', parentUuid: 'root-1', message: { content: [{ type: 'text', text: 'Yes.' }] } },
      ].map((row) => JSON.stringify(row)).join('\n'));

      const cache = new Map();
      const reads = [];
      const scanWith = (statFile) => scanClaudeSessions({
        projectsDir: dir,
        cache,
        readFile: async (path, encoding) => {
          reads.push(path);
          return readFs(path, encoding);
        },
        statFile,
      });

      const first = await scanWith(async () => ({ mtimeMs: 1000, size: 100 }));
      ok('the first scan reads the transcript', reads.length === 1 && first.sessions.length === 1,
        JSON.stringify(reads));

      await scanWith(async () => ({ mtimeMs: 1000, size: 100 }));
      ok('an unchanged file is served from the scan cache', reads.length === 1,
        JSON.stringify(reads));

      const touched = await scanWith(async () => ({ mtimeMs: 2000, size: 100 }));
      ok('a changed mtime reparses the file',
        reads.length === 2 && touched.sessions[0]?.updatedAt === new Date(2000).toISOString(),
        JSON.stringify({ reads, updatedAt: touched.sessions[0]?.updatedAt }));

      await scanWith(async () => ({ mtimeMs: 2000, size: 101 }));
      ok('a changed size reparses the file', reads.length === 3, JSON.stringify(reads));

      rmSync(file);
      const gone = await scanWith(async () => ({ mtimeMs: 2000, size: 101 }));
      ok('a removed transcript leaves the cache', cache.size === 0 && gone.sessions.length === 0,
        JSON.stringify({ cached: [...cache.keys()], sessions: gone.sessions.length }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('\nSession-level parents are inferred across files (#41)');
  {
    const first = parseClaudeTranscript([
      { type: 'user', uuid: 'seed-1', parentUuid: null, sessionId: 'p-a', message: { content: 'Start?' } },
      { type: 'assistant', uuid: 'seed-2', parentUuid: 'seed-1', message: { content: [{ type: 'text', text: 'Started.' }] } },
      { type: 'user', uuid: 'seed-3', parentUuid: 'seed-2', message: { content: 'More?' } },
    ].map((row) => JSON.stringify(row)).join('\n'), { providerSessionId: 'p-a' });
    const resumed = parseClaudeTranscript([
      { type: 'user', uuid: 'resume-1', parentUuid: 'seed-3', sessionId: 'p-b', message: { content: 'Continue?' } },
    ].map((row) => JSON.stringify(row)).join('\n'), { providerSessionId: 'p-b' });

    ok('the parser exposes the main-chain uuids',
      first.uuids.join(',') === 'seed-1,seed-2,seed-3', JSON.stringify(first.uuids));
    ok('the parser exposes the non-empty parent hints',
      first.parentHints.join(',') === 'seed-1,seed-2', JSON.stringify(first.parentHints));
    const parents = linkClaudeSessionParents([first, resumed]);
    ok('a first row pointing into another file is an ancestor',
      parents.get('p-b') === 'p-a', JSON.stringify([...parents]));
    ok('the root has no parent', parents.has('p-a') === false, JSON.stringify([...parents]));
    ok('an in-file turn chain is not an ancestor',
      linkClaudeSessionParents([first]).size === 0, JSON.stringify([...linkClaudeSessionParents([first])]));
  }

  console.log('\nThe batch order: ancestors root first, target last (#41)');
  {
    const plan = planImportBatch({
      target: 'p-3',
      includeUpstream: true,
      cwd: '/work',
      upstream: [
        { providerSessionId: 'p-0', cwd: '/work' },
        { providerSessionId: 'p-1', cwd: '/work' },
        { providerSessionId: 'p-2', cwd: '/work' },
      ],
    });
    ok('the ancestors precede the target',
      plan.map((step) => step.id).join(',') === 'p-0,p-1,p-2,p-3', JSON.stringify(plan));
    ok('the target is the only target step and it is last',
      plan.filter((step) => step.kind === 'target').length === 1 && plan.at(-1).kind === 'target',
      JSON.stringify(plan.map((step) => step.kind)));
    ok('the target uses the dialog workspace', plan.at(-1).cwd === '/work', plan.at(-1).cwd);
    ok('a fresh import plans generation zero', plan.every((step) => step.generation === 0),
      JSON.stringify(plan.map((step) => step.generation)));
  }
  {
    const plan = planImportBatch({
      target: 'p-3',
      targetGeneration: 2,
      includeUpstream: true,
      cwd: '/work',
      upstream: [{ providerSessionId: 'p-2', cwd: '/work', generation: 1, importState: 'created' }],
    });
    ok('a recoverable import resumes its own generation',
      plan.map((step) => `${step.id}:${step.generation}`).join(',') === 'p-2:1,p-3:2',
      JSON.stringify(plan));
  }
  {
    const plan = planImportBatch({
      target: 'p-3',
      includeUpstream: true,
      cwd: '/work',
      upstream: [
        { providerSessionId: 'p-1', cwd: '/work', importState: 'ready', importedSessionId: 'session-p-1' },
        { providerSessionId: 'p-0', cwd: '/work' },
        { providerSessionId: 'p-0', cwd: '/work' },
        { providerSessionId: 'p-3', cwd: '/work' },
      ],
    });
    ok('a ready-imported ancestor is the boundary, not a step',
      !plan.some((step) => step.id === 'p-1'), JSON.stringify(plan));
    ok('duplicates are dropped and the target is not duplicated',
      plan.filter((step) => step.id === 'p-0').length === 1 && plan.filter((step) => step.id === 'p-3').length === 1,
      JSON.stringify(plan));
    const resumable = planImportBatch({
      target: 'p-3',
      includeUpstream: true,
      cwd: '/work',
      upstream: [{ providerSessionId: 'p-2', cwd: '/work', importState: 'created', importedSessionId: 'session-p-2' }],
    });
    ok('a recoverable ancestor is resumed in the batch',
      resumable.map((step) => step.id).join(',') === 'p-2,p-3', JSON.stringify(resumable));
  }
  {
    const plan = planImportBatch({
      target: ' p-1 ',
      cwd: '/work',
      upstream: [{ providerSessionId: 'p-0' }],
    });
    ok('without the toggle only the target is imported', plan.length === 1 && plan[0].id === 'p-1',
      JSON.stringify(plan));
    ok('the target id is trimmed', plan[0].id === 'p-1', plan[0].id);
  }

  console.log('\nStop skips the next step, never the step in flight (#41)');
  {
    const started = [];
    let stop = false;
    const outcome = await runImportBatch([
      { id: 'a', run: async () => { started.push('a'); return 'ra'; } },
      { id: 'b', run: async () => { started.push('b'); stop = true; return 'rb'; } },
      { id: 'c', run: async () => { started.push('c'); return 'rc'; } },
    ], { shouldStop: () => stop });
    ok('the in-flight step finishes', outcome.completed.map((item) => item.id).join(',') === 'a,b',
      JSON.stringify(outcome.completed));
    ok('the outcome is marked stopped', outcome.stopped === true, JSON.stringify(outcome));
    ok('the remaining step never started', started.join(',') === 'a,b' && outcome.skipped.join(',') === 'c',
      JSON.stringify({ started, skipped: outcome.skipped }));
    ok('a stop is not a failure', outcome.failure === null, JSON.stringify(outcome.failure));
  }
  {
    const started = [];
    const outcome = await runImportBatch([
      { id: 'a', run: async () => { started.push('a'); return 'ra'; } },
      { id: 'b', run: async () => { started.push('b'); throw new Error('boom'); } },
      { id: 'c', run: async () => { started.push('c'); return 'rc'; } },
    ]);
    ok('a failure keeps what completed', outcome.completed.map((item) => item.id).join(',') === 'a',
      JSON.stringify(outcome.completed));
    ok('a failure names the step', outcome.failure?.id === 'b', JSON.stringify(outcome.failure));
    ok('a failure launches no later step', started.join(',') === 'a,b' && outcome.skipped.join(',') === 'c',
      JSON.stringify({ started, skipped: outcome.skipped }));
    ok('a failure is not a stop', outcome.stopped === false, JSON.stringify(outcome));
  }

  console.log('\nThe home canvas is bound conditionally');
  {
    const { registry, driver } = await setup();
    const bridge = createCanvasBridge({
      drivers: { claude: { capabilities: () => ({}), importSession: driver.importSession } },
      registry,
    });
    const imported = await bridge.invoke('importSession', {
      provider: 'claude', providerSessionId: 'p-1', cwd: '/work', canvasId: 'canvas-a',
    });
    ok('the first import binds its home canvas', registry.get(imported.sessionId)?.homeCanvasId === 'canvas-a', registry.get(imported.sessionId)?.homeCanvasId);
    const again = await bridge.invoke('importSession', {
      provider: 'claude', providerSessionId: 'p-1', cwd: '/work', canvasId: 'canvas-a',
    });
    ok('re-placing on the same canvas succeeds', again.sessionId === imported.sessionId);
    const conflict = await bridge.invoke('importSession', {
      provider: 'claude', providerSessionId: 'p-1', cwd: '/work', canvasId: 'canvas-b',
    }).catch((e) => e);
    ok('another canvas gets home-conflict', conflict?.code === 'home-conflict', conflict?.code);
    ok('the existing home is preserved', registry.get(imported.sessionId)?.homeCanvasId === 'canvas-a', registry.get(imported.sessionId)?.homeCanvasId);
    ok('the takeover is preserved through the conflict', registry.get(imported.sessionId)?.importState === 'ready');
  }

  console.log('\nA lost conditional write is retried once');
  {
    let attempts = 0;
    const records = new Map();
    const fakeRegistry = {
      get: (sessionId) => records.get(sessionId) ?? null,
      async put(sessionId, patch) { records.set(sessionId, { ...(records.get(sessionId) ?? { sessionId }), ...patch }); },
      async setHomeCanvas(sessionId, canvasId) {
        attempts++;
        if (attempts === 1) {
          const error = new Error('conditional write lost');
          error.code = 'conflict';
          throw error;
        }
        records.set(sessionId, { ...(records.get(sessionId) ?? { sessionId }), homeCanvasId: canvasId });
      },
    };
    const bridge = createCanvasBridge({
      drivers: {
        claude: {
          capabilities: () => ({}),
          async importSession() { return { sessionId: 'session-import-x', generation: 0 }; },
        },
      },
      registry: fakeRegistry,
    });
    const result = await bridge.invoke('importSession', {
      provider: 'claude', providerSessionId: 'p-1', cwd: '/work', canvasId: 'canvas-a',
    });
    ok('the retry succeeds', result.sessionId === 'session-import-x');
    ok('the conditional write was retried', attempts === 2, String(attempts));
    ok('the home is bound after the retry', records.get('session-import-x')?.homeCanvasId === 'canvas-a');
  }

  console.log('\nSidebar attach binds home without creating or seeding (#43)');
  {
    const calls = { create: 0, send: 0 };
    const driver = {
      capabilities: () => ({}),
      async create() { calls.create++; return { sessionId: 'created' }; },
      async send() { calls.send++; return { turnId: 'turn-x' }; },
      async read(sessionId) { return { sessionId, turns: [] }; },
    };
    const registry = await createStorageRegistry({ storageDomain: fakeStorageDomain(), logger: quietLogger });
    const bridge = createCanvasBridge({ drivers: { claude: driver }, registry });
    // an existing DSH session the host already knows, with no home yet
    await registry.put('s-existing', { provider: 'claude', link: 'linked' });

    const first = await bridge.invoke('bindToCanvas', { sessionId: 's-existing', canvasId: 'canvas-a' });
    ok('attach binds the existing session id', first.sessionId === 's-existing' && first.reused === false,
      JSON.stringify(first));
    ok('attach writes the home canvas', first.homeCanvasId === 'canvas-a'
      && registry.get('s-existing')?.homeCanvasId === 'canvas-a',
      JSON.stringify({ result: first, record: registry.get('s-existing') }));
    ok('attach creates no DSH session and seeds nothing', calls.create === 0 && calls.send === 0,
      JSON.stringify(calls));

    const repeat = await bridge.invoke('bindToCanvas', { sessionId: 's-existing', canvasId: 'canvas-a' });
    ok('a repeat on the same canvas is idempotent', repeat.reused === true && repeat.homeCanvasId === 'canvas-a',
      JSON.stringify(repeat));

    const elsewhere = await bridge.invoke('bindToCanvas', { sessionId: 's-existing', canvasId: 'canvas-b' });
    ok('another canvas is answered with the existing home, not stolen',
      elsewhere.homeCanvasId === 'canvas-a' && registry.get('s-existing')?.homeCanvasId === 'canvas-a',
      JSON.stringify({ result: elsewhere, home: registry.get('s-existing')?.homeCanvasId }));
    ok('no attach path created or seeded a session', calls.create === 0 && calls.send === 0,
      JSON.stringify(calls));

    // a native DSH session the registry has never seen: only placement facts
    const native = await bridge.invoke('bindToCanvas', {
      sessionId: 's-native', canvasId: 'canvas-a', provider: 'claude',
    });
    ok('an unseen native session is recorded, never created', native.reused === false
      && registry.get('s-native')?.link === 'linked'
      && registry.get('s-native')?.provider === 'claude' && calls.create === 0,
      JSON.stringify({ result: native, record: registry.get('s-native'), calls }));
    await bridge.invoke('bindToCanvas', { sessionId: 's-native-anon', canvasId: 'canvas-b' });
    ok('binding does not invent a provider for an unknown native session',
      registry.get('s-native-anon')?.provider === null && registry.get('s-native-anon')?.link === 'linked',
      JSON.stringify(registry.get('s-native-anon')));
    ok('open-session answers its home for the sidebar menu', (await bridge.invoke('openSession', {
      sessionId: 's-existing',
    })).homeCanvasId === 'canvas-a');
  }

  console.log('\nArchiving releases the runtime once; unarchiving rebuilds nothing (#43)');
  {
    const listeners = [];
    const ctx = {
      on(type, listener) {
        const entry = { type, listener };
        listeners.push(entry);
        return () => { const index = listeners.indexOf(entry); if (index !== -1) listeners.splice(index, 1); };
      },
    };
    const workspaceRegistry = { archivedSessionIds: [] };
    const released = [];
    const stop = observeArchivedRuntimes({
      ctx, workspaceRegistry, release: (sessionId) => released.push(sessionId), logger: quietLogger,
    });
    const changed = () => listeners.filter((item) => item.type === 'domain/changed')
      .forEach((item) => item.listener({ domain: 'workspace', table: '', operation: 'put' }));

    workspaceRegistry.archivedSessionIds = ['s1'];
    changed();
    ok('archiving a session releases its runtime immediately', released.join(',') === 's1',
      JSON.stringify(released));

    changed();
    ok('the same archive state does not release twice', released.join(',') === 's1',
      JSON.stringify(released));

    workspaceRegistry.archivedSessionIds = [];
    changed();
    ok('unarchiving releases nothing and starts no runtime', released.join(',') === 's1',
      JSON.stringify(released));

    workspaceRegistry.archivedSessionIds = ['s2'];
    changed();
    ok('archiving another session releases only the new one', released.join(',') === 's1,s2',
      JSON.stringify(released));

    stop();
    workspaceRegistry.archivedSessionIds = ['s3'];
    changed();
    ok('the observer stops with the plugin', released.join(',') === 's1,s2', JSON.stringify(released));
  }

  console.log('\nThe sidebar menu and drag contract (#43)');
  {
    let captured = null;
    const previousWindow = globalThis.window;
    globalThis.window = {
      __ModuleLoader__: { load(spec) { captured = spec; } },
    };
    try {
      await import(`${pathToFileURL(join(ROOT, 'dsh', 'lib', 'client.js')).href}?test=${Date.now()}`);
    } finally {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    }
    ok('the client half registers its module', captured?.id === 'dsh-unified-canvas');
    const mod = captured.factory(() => ({}));
    const internals = mod.__internals;
    ok('the drag type is the host row payload', internals.SESSION_DRAG_TYPE === 'application/x-dsh-session');

    ok('a normal workspace row is draggable',
      internals.canDragSessionRow({}) === true && internals.canDragSessionRow({ archived: false }) === true);
    ok('blank and archived rows are not draggable',
      internals.canDragSessionRow({ blank: true }) === false
      && internals.canDragSessionRow({ archived: true }) === false);

    const menuIds = (row) => internals.sessionMenuActions(row).map((action) => action.id).join(',');
    ok('a blank row has no menu, so search rows stay menu-free too',
      menuIds({ blank: true, archived: false, homeCanvasId: null, activeCanvasId: 'canvas-a' }) === '');
    ok('an archived row offers bind',
      menuIds({ archived: true, homeCanvasId: 'canvas-a', activeCanvasId: 'canvas-a' }) === 'bind');
    ok('a session with no home offers bind',
      menuIds({ archived: false, homeCanvasId: null, activeCanvasId: 'canvas-a' }) === 'bind');
    ok('a session homed here offers locate',
      menuIds({ archived: false, homeCanvasId: 'canvas-a', activeCanvasId: 'canvas-a' }) === 'locate');
    ok('a session homed elsewhere offers open-home',
      menuIds({ archived: false, homeCanvasId: 'canvas-home', activeCanvasId: 'canvas-a' }) === 'open-home');
    ok('a row that cannot be dragged keeps the menu for touch',
      internals.canDragSessionRow({ archived: true }) === false
      && menuIds({ archived: true, homeCanvasId: null, activeCanvasId: 'canvas-a' }) === 'bind');
    ok('a menu entry names its own label key',
      internals.sessionMenuActions({ archived: true, homeCanvasId: null, activeCanvasId: null })[0]?.label === 'importSession');

    ok('a session row drag accepts the host payload',
      internals.sessionIdFromDrag({
        types: ['application/x-dsh-session'], payload: 's1', rowKey: '',
      }) === 's1');
    ok('a session row drag falls back to the row key',
      internals.sessionIdFromDrag({
        types: ['application/x-dsh-session'], payload: '', rowKey: 'session:s2',
      }) === 's2');
    ok('a search-result drag is ignored even when it bubbles to the document',
      internals.sessionIdFromDrag({ types: ['text/plain'], payload: 's1', rowKey: 'search:s1' }) === null
      && internals.sessionIdFromDrag({ types: [], payload: '', rowKey: 'search:s1' }) === null);

    const fallback = internals.createDragFallback(10);
    let shown = 0;
    fallback.begin(() => { shown++; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    ok('the iframe drag fallback appears after the grace period', fallback.visible === true && shown === 1,
      JSON.stringify({ visible: fallback.visible, shown }));
    fallback.handled(() => {});
    ok('the SPA taking the drag hides the fallback', fallback.visible === false);

    const fast = internals.createDragFallback(30);
    fast.begin();
    fast.end();
    await new Promise((resolve) => setTimeout(resolve, 50));
    ok('a handled drop never shows the overlay', fast.visible === false, String(fast.visible));
  }

  console.log('\nThe Claude transcript parser');
  {
    const jsonl = [
      { type: 'custom-title', customTitle: 'Refactor the parser' },
      { type: 'user', uuid: 'u-1', parentUuid: null, sessionId: 'p-1', cwd: '/work', message: { role: 'user', content: 'First?' } },
      { type: 'assistant', uuid: 'a-1', message: { content: [{ type: 'thinking', thinking: 'hmm' }] } },
      { type: 'assistant', uuid: 'a-2', message: { content: [{ type: 'text', text: 'First answer.' }] } },
      { type: 'user', uuid: 'u-tool', message: { content: [{ type: 'tool_result', tool_use_id: 't-1', content: 'ok' }] } },
      { type: 'user', uuid: 'u-side', isSidechain: true, message: { content: 'subagent question' } },
      { type: 'user', uuid: 'u-2', message: { content: [{ type: 'text', text: 'Second?' }] } },
      { type: 'assistant', uuid: 'a-3', message: { content: [{ type: 'text', text: 'Second answer.' }] } },
      'not json at all',
    ].map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n');
    const parsed = parseClaudeTranscript(jsonl, { providerSessionId: 'p-1' });
    ok('the title comes from the custom title', parsed.title === 'Refactor the parser', parsed.title);
    ok('the cwd comes from the transcript', parsed.cwd === '/work', parsed.cwd);
    ok('tool results and sidechains are not turns', parsed.turns.length === 2, String(parsed.turns.length));
    ok('the first turn keeps its user anchor', parsed.turns[0]?.rewind === 'u-1', parsed.turns[0]?.rewind);
    ok('the first turn keeps its last assistant anchor', parsed.turns[0]?.fork === 'a-2', parsed.turns[0]?.fork);
    ok('the first answer is folded', parsed.turns[0]?.answer === 'First answer.', parsed.turns[0]?.answer);
    ok('the second turn is complete', parsed.turns[1]?.question === 'Second?' && parsed.turns[1]?.fork === 'a-3');
    ok('the leaf is the last main-chain line', parsed.leaf === 'a-3', parsed.leaf);
    ok('a torn line is counted, not folded away', parsed.skipped === 1, String(parsed.skipped));
    ok('the main-chain uuids are exposed for cross-file links',
      parsed.uuids.join(',') === 'u-1,a-1,a-2,u-tool,u-2,a-3', JSON.stringify(parsed.uuids));
    ok('the parent hints hold only non-empty parentUuids', parsed.parentHints.length === 0,
      JSON.stringify(parsed.parentHints));
    ok('the synthetic row is preserved for the seed filter', (() => {
      const only = parseClaudeTranscript(JSON.stringify({ type: 'user', uuid: 'u-x', sessionId: 'p-x', message: { content: '[Request interrupted by user]' } }));
      return only.turns.length === 1 && only.turns[0].question === '[Request interrupted by user]';
    })());
  }

  console.log('\nThe seed is the canonical DSH event vocabulary');
  {
    const seed = buildSeedEvents([
      { turnId: 'turn-1', question: 'First?', answer: 'First answer.', providerTurnId: 'u-1', fork: 'a-2' },
      { turnId: 'turn-2', question: 'Second?', answer: '', providerTurnId: 'u-3', fork: null },
    ], { provider: 'claude', startTime: 1000 });
    ok('the sequence is contiguous from zero', seed.every((event, index) => event.seq === index), JSON.stringify(seed.map((e) => e.seq)));
    ok('the time is monotonic', seed.every((event, index) => index === 0 || event.time > seed[index - 1].time));
    ok('the event order is canonical', seed.map((event) => event.type).join(',') === 'turn/start,user/message,assistant/message,turn/end,turn/start,user/message,turn/end', seed.map((event) => event.type).join(','));
    ok('the turn numbers are one-based', seed[0].data.turn === 1 && seed[4].data.turn === 2);
    ok('the user message id is the provider anchor', seed[1].data.id === 'u-1' && seed[1].data.role === 'user');
    ok('the assistant message id is the fork anchor', seed[2].data.message.id === 'a-2');
    ok('a turn without an answer seeds no assistant row', !seed.slice(4).some((event) => event.type === 'assistant/message'));
    ok('surface events carry the append marker', seed[1].surfaceOp === 'append' && seed[2].surfaceOp === 'append');

    const bare = [{ turnId: 'turn-1', question: 'No anchors?', answer: 'Still deterministic.' }];
    const once = buildSeedEvents(bare, { startTime: 1000 });
    const twice = buildSeedEvents(bare, { startTime: 1000 });
    ok('a transcript without provider anchors still seeds a stable log', JSON.stringify(once) === JSON.stringify(twice));
    ok('the fallback ids are position-derived', once[1]?.data?.id === 'import-1-user' && once[2]?.data?.message?.id === 'import-1-assistant', JSON.stringify(once.map((e) => e.data?.id ?? e.data?.message?.id)));
  }
} finally {
  rmSync(batchTmp, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}
