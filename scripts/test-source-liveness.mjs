#!/usr/bin/env node
// Seam S2 (#27): source liveness and writer detection over a fake provider
// registry.
//
// The detector reads the provider CLI's live session registry (pid + process
// start time), excludes the plugin's own runtime, and answers a tri-state:
// proven live → `source-busy`; identity unprovable / registry unreadable or
// unparsable / cross-process-domain → `unverified`; a readable registry with
// no matching record → `owned`. An empty, unreadable, or damaged registry is
// never "nobody is using it": any unreadable, unparsable, or schema-drifted
// record fails the whole read closed.
//
// The tests speak to the capability's public surface only: `checkSource` and
// `checkCwd`. Process liveness and the host ledger's own-runtime binding are
// injected, so no real CLI or process is involved.
//
// Run: node scripts/test-source-liveness.mjs
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};

const {
  createSourceLiveness,
  defaultClaudeSessionsDir,
  computePidDomain,
  defaultReadProcessStart,
  SOURCE_LOCK_REASON,
  CWD_CHECK_REASON,
} = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'source-liveness.js')).href);
const { ERROR_CODES } = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'contract.js')).href);
const { createCanvasBridge } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'bridge.js')).href);
const { createOwnRuntimePredicate } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'own-runtime.js')).href);

const DOMAIN = 'linux:test-machine:pid:[1]';
const OWN_PID = 900000;

/** A provider registry record as the Claude CLI writes it. */
const record = (pid, sessionId, cwd, extra = {}) => ({
  pid,
  sessionId,
  cwd,
  startedAt: 1700000000000,
  procStart: String(pid * 10),
  version: '2.1.335',
  status: 'busy',
  pidDomain: DOMAIN,
  ...extra,
});

/** Write a throwaway provider registry and run `fn` against it. */
async function withRegistry(files, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'tdx-liveness-'));
  try {
    for (const [name, value] of Object.entries(files)) {
      await writeFile(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Build the detector over `dir`; `starts` maps pid → the process start time
 *  `/proc` would report (null = no such process, undefined = unreadable). */
function detector(dir, {
  starts = {},
  ownPid = OWN_PID,
  ownPidDomain = DOMAIN,
  isOwnRuntime,
  readDir,
  readFile,
  readProcessStart,
} = {}) {
  return createSourceLiveness({
    registryDir: dir,
    ownPid,
    ownPidDomain,
    isOwnRuntime,
    readDir,
    readFile,
    readProcessStart: readProcessStart ?? ((pid) => (pid in starts ? starts[pid] : null)),
    logger: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
  });
}

// ── tri-state: proven live / proven stale / no match ──
await withRegistry({
  '101.json': record(101, 'source-live', '/work/shared', { status: 'idle' }),
  '102.json': record(102, 'source-stale', '/work/shared'),
  '103.json': record(103, 'another-session', '/work/elsewhere'),
}, async (dir) => {
  const liveness = detector(dir, { starts: { 101: '1010', 103: '1030' } });

  console.log('\nA proven live holder locks the source as source-busy');
  const live = await liveness.checkSource({ providerSessionId: 'source-live' });
  ok('the tri-state is live', live.state === 'live', JSON.stringify(live));
  ok('the reason code is source-busy', live.reason === 'source-busy', JSON.stringify(live));
  ok('the caller takes an observed lease', live.lease === 'observed', JSON.stringify(live));
  ok('the holder is reported for diagnostics', live.holders.some((h) => h.pid === 101 && h.proof === 'live'), JSON.stringify(live.holders));
  ok('status:"idle" does not unlock a proven live process', live.state === 'live', JSON.stringify(live));

  console.log('\nA dead process leaves the source free');
  const stale = await liveness.checkSource({ providerSessionId: 'source-stale' });
  ok('the tri-state is none', stale.state === 'none', JSON.stringify(stale));
  ok('there is no lock reason', stale.reason === null, JSON.stringify(stale));
  ok('the caller may take an owned lease', stale.lease === 'owned', JSON.stringify(stale));
  ok('the stale record is still reported', stale.holders.some((h) => h.pid === 102 && h.proof === 'stale'), JSON.stringify(stale.holders));

  console.log('\nA readable registry with no matching record permits owned');
  const absent = await liveness.checkSource({ providerSessionId: 'never-seen' });
  ok('the tri-state is none', absent.state === 'none', JSON.stringify(absent));
  ok('the caller may take an owned lease', absent.lease === 'owned', JSON.stringify(absent));
});

// ── identity cannot be proven ──
await withRegistry({
  '201.json': record(201, 'source-no-start', '/work/shared', { procStart: undefined }),
  '202.json': record(202, 'source-other-domain', '/work/shared', { pidDomain: 'linux:other-machine:pid:[2]' }),
  '203.json': record(203, 'source-unreadable', '/work/shared'),
  '204.json': record(204, 'source-reused-pid', '/work/shared'),
}, async (dir) => {
  const liveness = detector(dir, {
    starts: { 203: undefined, 204: 'not-the-recorded-start' },
    readProcessStart: (pid) => {
      if (pid === 203) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      if (pid === 204) return 'not-the-recorded-start';
      return null;
    },
  });

  console.log('\nAn unprovable holder locks as unverified, never owned');
  const noStart = await liveness.checkSource({ providerSessionId: 'source-no-start' });
  ok('a record without a process start time is unknown', noStart.state === 'unknown', JSON.stringify(noStart));
  ok('the reason code is unverified', noStart.reason === 'unverified', JSON.stringify(noStart));
  ok('the caller takes an observed lease', noStart.lease === 'observed', JSON.stringify(noStart));
  ok('the unprovable holder is reported', noStart.holders.some((h) => h.pid === 201 && h.proof === 'unknown'), JSON.stringify(noStart.holders));

  const otherDomain = await liveness.checkSource({ providerSessionId: 'source-other-domain' });
  ok('a cross-process-domain record is unknown', otherDomain.state === 'unknown', JSON.stringify(otherDomain));
  ok('the detail names the cross-domain reason', otherDomain.detail.why === 'cross-domain', JSON.stringify(otherDomain.detail));

  const unreadable = await liveness.checkSource({ providerSessionId: 'source-unreadable' });
  ok('a process we cannot inspect is unknown', unreadable.state === 'unknown', JSON.stringify(unreadable));
  ok('the detail names the unprovable holder', unreadable.detail.why === 'unprovable-holder', JSON.stringify(unreadable.detail));

  console.log('\nA live pid with a different start time is a reused pid, not a holder');
  const reused = await liveness.checkSource({ providerSessionId: 'source-reused-pid' });
  ok('the stale record does not lock the source', reused.state === 'none', JSON.stringify(reused));
  ok('the caller may take an owned lease', reused.lease === 'owned', JSON.stringify(reused));
  ok('the record is reported as stale', reused.holders.some((h) => h.pid === 204 && h.proof === 'stale'), JSON.stringify(reused.holders));
});

// ── the plugin's own runtime is excluded ──
await withRegistry({
  '301.json': record(OWN_PID, 'source-own-pid', '/work/shared'),
  '302.json': record(302, 'source-own-runtime', '/work/shared'),
  '303.json': record(303, 'source-external', '/work/shared'),
  '304.json': record(304, 'source-ledger-error', '/work/shared'),
}, async (dir) => {
  const starts = { [OWN_PID]: String(OWN_PID * 10), 302: '3020', 303: '3030', 304: '3040' };
  const liveness = detector(dir, {
    starts,
    isOwnRuntime: (candidate) => {
      if (candidate.pid === 304) throw new Error('ledger unavailable');
      return candidate.pid === 302;
    },
  });

  console.log('\nThe plugin does not mistake its own runtime for an external writer');
  const ownPid = await liveness.checkSource({ providerSessionId: 'source-own-pid' });
  ok('the host process pid is excluded', ownPid.state === 'none' && ownPid.holders.length === 0, JSON.stringify(ownPid));

  const ownRuntime = await liveness.checkSource({ providerSessionId: 'source-own-runtime' });
  ok('a host-ledger-bound runtime pid is excluded', ownRuntime.state === 'none' && ownRuntime.holders.length === 0, JSON.stringify(ownRuntime));

  const external = await liveness.checkSource({ providerSessionId: 'source-external' });
  ok('a live external writer is still detected', external.state === 'live', JSON.stringify(external));

  console.log('\nA ledger failure reads as unknown, never as "not ours"');
  const ledgerError = await liveness.checkSource({ providerSessionId: 'source-ledger-error' });
  ok('the tri-state is unknown', ledgerError.state === 'unknown' && ledgerError.reason === 'unverified', JSON.stringify(ledgerError));
  ok('the detail names the ledger failure', ledgerError.detail.why === 'ledger-unavailable', JSON.stringify(ledgerError.detail));
  ok('the caller takes an observed lease', ledgerError.lease === 'observed', JSON.stringify(ledgerError));

  const ownCwd = await liveness.checkCwd({ cwd: '/work/shared' });
  ok('the cwd check also ignores our own runtime', ownCwd.state === 'live' && ownCwd.holders.some((h) => h.pid === 303 && h.proof === 'live'), JSON.stringify(ownCwd));
  ok('the cwd check excludes both own pids', ownCwd.holders.every((h) => h.pid !== OWN_PID && h.pid !== 302), JSON.stringify(ownCwd.holders));
});

// ── the production own-runtime binding: ancestry plus a managed runtime ──
console.log('\nThe production binding requires process ancestry and a managed runtime');
{
  const parents = { 1101: OWN_PID, 1102: 1101, 1103: 999, 1105: 1104, 1104: 1102 };
  const predicate = createOwnRuntimePredicate({
    ownPid: OWN_PID,
    ownPidDomain: DOMAIN,
    readPpid: (pid) => parents[pid] ?? null,
    hasOwnRuntimeFor: (sessionId) => sessionId === 'source-managed',
  });
  ok('a direct child of the host is ours', predicate(record(1101, 'source-managed')) === true);
  ok('a grandchild (CLI wrapper → native binary) is ours', predicate(record(1102, 'source-managed')) === true);
  ok('a deeper descendant is ours', predicate(record(1105, 'source-managed')) === true);
  ok('the host pid is ours', predicate(record(OWN_PID, 'source-managed')) === true);
  ok('a descendant serving no managed runtime is external', predicate(record(1101, 'source-terminal')) === false);
  ok('a managed provider session without ancestry is external', predicate(record(1103, 'source-managed')) === false);
  ok('another process domain is external', predicate(record(1102, 'source-managed', '/work/shared', { pidDomain: 'linux:other:pid:[2]' })) === false);
  ok('a record without a pid is external', predicate({ pid: undefined, sessionId: 'source-managed' }) === false);

  const broken = createOwnRuntimePredicate({
    ownPid: OWN_PID,
    readPpid: () => undefined,
    hasOwnRuntimeFor: () => true,
  });
  ok('an unreadable parent chain is not ours', broken(record(1101, 'source-managed')) === false);

  const cyclic = createOwnRuntimePredicate({
    ownPid: OWN_PID,
    readPpid: (pid) => (pid === 1101 ? 1102 : pid === 1102 ? 1101 : null),
    hasOwnRuntimeFor: () => true,
  });
  ok('a cycle in the chain is not ours', cyclic(record(1101, 'source-managed')) === false);
}

console.log('\nThe composed detector excludes only the proven managed runtime');
await withRegistry({
  '601.json': record(1102, 'source-managed', '/work/shared'),
  '602.json': record(1103, 'source-external', '/work/shared'),
}, async (dir) => {
  const liveness = createSourceLiveness({
    registryDir: dir,
    ownPid: OWN_PID,
    ownPidDomain: DOMAIN,
    isOwnRuntime: createOwnRuntimePredicate({
      ownPid: OWN_PID,
      ownPidDomain: DOMAIN,
      readPpid: (pid) => ({ 1102: OWN_PID, 1103: 999 }[pid] ?? null),
      hasOwnRuntimeFor: (sessionId) => sessionId === 'source-managed',
    }),
    readProcessStart: (pid) => ({ 1102: '11020', 1103: '11030' }[pid] ?? null),
    logger: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
  });
  const own = await liveness.checkSource({ providerSessionId: 'source-managed' });
  ok('the managed runtime is excluded', own.state === 'none' && own.holders.length === 0, JSON.stringify(own));
  const external = await liveness.checkSource({ providerSessionId: 'source-external' });
  ok('an external live writer still locks', external.state === 'live' && external.reason === 'source-busy', JSON.stringify(external));
});

// ── empty, corrupt and drifted registries never mean "nobody" ──
console.log('\nAn empty registry is unverified, not free');
await withRegistry({}, async (dir) => {
  const empty = await detector(dir).checkSource({ providerSessionId: 'source-any' });
  ok('an empty registry is unknown', empty.state === 'unknown', JSON.stringify(empty));
  ok('the reason code is unverified', empty.reason === 'unverified', JSON.stringify(empty));
  ok('the detail names the empty registry', empty.detail.providerRegistry === 'empty' && empty.detail.why === 'provider-registry-empty', JSON.stringify(empty.detail));
});

console.log('\nAn unparsable registry is unverified, not free');
await withRegistry({
  '401.json': '{not json',
  '402.json': '{"pid":402,',
}, async (dir) => {
  const corrupt = await detector(dir).checkSource({ providerSessionId: 'source-any' });
  ok('a corrupt registry is unknown', corrupt.state === 'unknown' && corrupt.detail.providerRegistry === 'degraded', JSON.stringify(corrupt));
  ok('the invalid count is reported', corrupt.detail.invalid === 2, JSON.stringify(corrupt.detail));
});

console.log('\nSchema drift is unverified, not free');
await withRegistry({
  '501.json': { foo: 'bar' },
  '502.json': { pid: 502, session: 'renamed-session-id' },
}, async (dir) => {
  const drifted = await detector(dir).checkSource({ providerSessionId: 'source-any' });
  ok('records without a pid and session id are not valid records', drifted.state === 'unknown' && drifted.detail.providerRegistry === 'degraded', JSON.stringify(drifted));
});

console.log('\nA registry that cannot be listed is unverified, not free');
{
  const missing = await detector(join(tmpdir(), `tdx-no-such-registry-${Date.now()}`)).checkSource({ providerSessionId: 'source-any' });
  ok('a missing directory is unknown', missing.state === 'unknown', JSON.stringify(missing));
  ok('the detail names the unreadable registry', missing.detail.providerRegistry === 'unreadable' && missing.detail.why === 'provider-registry-unreadable', JSON.stringify(missing.detail));

  const denied = await detector('/not/readable', {
    readDir: async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); },
  }).checkSource({ providerSessionId: 'source-any' });
  ok('a listing error is unknown', denied.state === 'unknown' && denied.reason === 'unverified', JSON.stringify(denied));
  ok('the listing error is reported', /permission denied/.test(denied.detail.error ?? ''), JSON.stringify(denied.detail));
}

console.log('\nOne valid record proves the registry is readable');
await withRegistry({
  '601.json': record(601, 'another-session', '/work/elsewhere'),
  'notes.txt': 'not a registry record',
}, async (dir) => {
  const readable = await detector(dir, { starts: { 601: '6010' } }).checkSource({ providerSessionId: 'never-seen' });
  ok('a readable registry with no match permits owned', readable.state === 'none' && readable.lease === 'owned', JSON.stringify(readable));
  ok('the registry reads as read', readable.detail.providerRegistry === 'read', JSON.stringify(readable.detail));
});

console.log('\nA damaged record fails the whole read closed');
await withRegistry({
  '611.json': record(611, 'another-session', '/work/elsewhere'),
  '612.json': '{not json',
  '613.json': { foo: 'bar' },
}, async (dir) => {
  const damaged = await detector(dir, { starts: { 611: '6110' } }).checkSource({ providerSessionId: 'never-seen' });
  ok('a valid record plus damaged neighbours is unknown', damaged.state === 'unknown' && damaged.reason === 'unverified', JSON.stringify(damaged));
  ok('the caller takes an observed lease', damaged.lease === 'observed', JSON.stringify(damaged));
  ok('the detail names the damaged registry', damaged.detail.providerRegistry === 'degraded' && damaged.detail.why === 'provider-registry-degraded', JSON.stringify(damaged.detail));
  ok('the invalid count is reported', damaged.detail.invalid === 2, JSON.stringify(damaged.detail));
});

// ── checks happen only when asked, never by polling ──
await withRegistry({
  '701.json': record(701, 'source-later', '/work/shared'),
}, async (dir) => {
  const starts = {};
  const liveness = detector(dir, { starts });

  console.log('\nEach explicit check reads the registry exactly once');
  ok('no read happens at construction', liveness.stats.reads === 0, String(liveness.stats.reads));
  await liveness.checkSource({ providerSessionId: 'source-later' });
  ok('one check reads once', liveness.stats.reads === 1, String(liveness.stats.reads));
  await liveness.checkCwd({ cwd: '/work/shared' });
  ok('a second check reads again', liveness.stats.reads === 2, String(liveness.stats.reads));
  await new Promise((resolve) => setTimeout(resolve, 20));
  ok('nothing reads in the background', liveness.stats.reads === 2, String(liveness.stats.reads));

  console.log('\nA later holder is seen on the next check, with no stale cache');
  starts[701] = '7010';
  const later = await liveness.checkSource({ providerSessionId: 'source-later' });
  ok('the same call now reports live', later.state === 'live' && later.reason === 'source-busy', JSON.stringify(later));

  starts[701] = null;
  const gone = await liveness.checkSource({ providerSessionId: 'source-later' });
  ok('a holder that exits unlocks the next check', gone.state === 'none' && gone.lease === 'owned', JSON.stringify(gone));
});

// ── the shared cwd check used by redo and the repair action ──
await withRegistry({
  '801.json': record(801, 'writer-a', '/work/shared'),
  '802.json': record(802, 'writer-b', '/work/uncertain', { procStart: undefined }),
  '803.json': record(803, 'writer-c', '/work/free'),
  '804.json': record(804, 'writer-d', '/work/free'),
}, async (dir) => {
  const liveness = detector(dir, { starts: { 801: '8010' } });

  console.log('\nA confirmed live writer refuses the shared cwd');
  const busy = await liveness.checkCwd({ cwd: '/work/shared' });
  ok('the reason code is cwd-busy', busy.state === 'live' && busy.reason === 'cwd-busy', JSON.stringify(busy));
  ok('no explicit confirmation is needed for a proven writer', busy.requiresConfirmation === false, JSON.stringify(busy));

  console.log('\nAn unprovable writer asks for explicit confirmation');
  const uncertain = await liveness.checkCwd({ cwd: '/work/uncertain' });
  ok('the reason code is unverified', uncertain.state === 'unknown' && uncertain.reason === 'unverified', JSON.stringify(uncertain));
  ok('the caller must ask the user to confirm', uncertain.requiresConfirmation === true, JSON.stringify(uncertain));

  console.log('\nA cwd with no live writer passes');
  const free = await liveness.checkCwd({ cwd: '/work/free' });
  ok('the tri-state is none', free.state === 'none' && free.reason === null, JSON.stringify(free));
  ok('no confirmation is needed', free.requiresConfirmation === false, JSON.stringify(free));
  ok('the stale record is still reported', free.holders.some((h) => h.pid === 804 && h.proof === 'stale'), JSON.stringify(free.holders));

  const noSuchCwd = await liveness.checkCwd({ cwd: '/work/never-seen' });
  ok('an unknown cwd passes', noSuchCwd.state === 'none' && noSuchCwd.reason === null, JSON.stringify(noSuchCwd));
});

// ── reason codes and defaults line up with the contract ──
console.log('\nThe reason codes are the contract error codes');
for (const code of ['source-busy', 'unverified', 'cwd-busy']) {
  ok(`the contract carries ${code}`, ERROR_CODES.includes(code), JSON.stringify(ERROR_CODES));
}
ok('the source mapping is live→source-busy, unknown→unverified, none→null', SOURCE_LOCK_REASON.live === 'source-busy' && SOURCE_LOCK_REASON.unknown === 'unverified' && SOURCE_LOCK_REASON.none === null, JSON.stringify(SOURCE_LOCK_REASON));
ok('the cwd mapping is live→cwd-busy, unknown→unverified, none→null', CWD_CHECK_REASON.live === 'cwd-busy' && CWD_CHECK_REASON.unknown === 'unverified' && CWD_CHECK_REASON.none === null, JSON.stringify(CWD_CHECK_REASON));

console.log('\nThe registry path follows CLAUDE_CONFIG_DIR');
ok('the default lives under ~/.claude/sessions', defaultClaudeSessionsDir({ env: {}, home: '/home/me' }) === join('/home/me', '.claude', 'sessions'), defaultClaudeSessionsDir({ env: {}, home: '/home/me' }));
ok('CLAUDE_CONFIG_DIR moves the registry', defaultClaudeSessionsDir({ env: { CLAUDE_CONFIG_DIR: '/custom/claude' }, home: '/home/me' }) === join('/custom/claude', 'sessions'), defaultClaudeSessionsDir({ env: { CLAUDE_CONFIG_DIR: '/custom/claude' }, home: '/home/me' }));

console.log('\nThe pid-domain stamp matches the CLI format');
ok('it joins platform, machine id and pid namespace', computePidDomain({ platform: 'linux', machineId: 'machine-1', pidNamespace: '[42]' }) === 'linux:machine-1:pid:[42]', computePidDomain({ platform: 'linux', machineId: 'machine-1', pidNamespace: '[42]' }));
ok('it returns null without a platform', computePidDomain({}) === null, String(computePidDomain({})));

if (process.platform === 'linux') {
  console.log('\nThe default reader finds a live process start time');
  const ownStart = defaultReadProcessStart(process.pid);
  ok('the current process has a numeric start time', typeof ownStart === 'string' && /^\d+$/.test(ownStart), String(ownStart));
  ok('a pid that cannot exist reads as absent', defaultReadProcessStart(2 ** 30) === null, String(defaultReadProcessStart(2 ** 30)));
}

console.log('\nThe host bridge shares one liveness instance');
const sharedLiveness = { checkSource: async () => ({ state: 'none' }), checkCwd: async () => ({ state: 'none' }) };
const bridge = createCanvasBridge({ liveness: sharedLiveness });
ok('the bridge exposes the injected detector', bridge.liveness === sharedLiveness, String(bridge.liveness));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
