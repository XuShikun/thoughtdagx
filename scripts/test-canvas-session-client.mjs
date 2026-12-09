#!/usr/bin/env node
// Seam S1 (#25): the canvas talks to sessions only through an injected
// SessionProvider. These tests bundle the client contract on its own and run
// it against an in-memory provider, so they prove the action surface, the
// lease/link gates and the closed error vocabulary without a host, a model or
// a bridge:
//   - create → send → cancel → fork runs end to end
//   - a write on an observed session is refused before the provider sees it
//   - a fork on an unlinked session is refused
//   - a capability the provider does not declare is `unsupported`
//   - the client module never imports the host half
//
// Run: node scripts/test-canvas-session-client.mjs
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-contract-'));
const bundle = join(tmp, 'client.mjs');
try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/contract';
        export * from './lib/unified/session-client';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  });
  const mod = await import(pathToFileURL(bundle).href);
  const {
    createCanvasSessionClient, SessionError, unsupported,
    SESSION_ACTIONS, BRIDGE_ACTIONS, CAPABILITIES, ERROR_CODES, INVALID_STATE_REASONS,
  } = mod;

  console.log('The contract names every action and capability');
  const providerActions = [
    'create', 'read', 'events', 'send', 'cancelTurn', 'cancelSubagent', 'fork',
    'previewRewind', 'applyRewind', 'previewRedo', 'redo',
    'reconfigureBlankSession', 'discardBlankSession',
    'dispatchSubagent', 'importSession', 'releaseRuntime', 'convertSession',
    'setModel', 'setPermissionMode', 'acquireLease', 'discoverSources',
  ];
  ok('every SessionProvider action is declared', same([...SESSION_ACTIONS].sort(), [...providerActions].sort()), JSON.stringify(SESSION_ACTIONS));
  const bridgeOnly = [
    'subscribe', 'scanExternalSessions', 'importGeneration', 'recheckAndTakeOver', 'ignoreExternalTurns',
    'bindToCanvas', 'openSession', 'openHomeCanvas', 'migrateHome', 'focusFrame',
    'registerWorkspace', 'pickDirectory', 'releaseCanvas',
    'listModels', 'generateCanvas',
  ];
  ok('the bridge surface adds the canvas actions', bridgeOnly.every((a) => BRIDGE_ACTIONS.includes(a)), JSON.stringify(BRIDGE_ACTIONS));
  ok('the unified surface has no approval answer action', !BRIDGE_ACTIONS.includes('answerApproval'), JSON.stringify(BRIDGE_ACTIONS));
  ok('capabilities name the optional surfaces', ['rewindFiles', 'forkAnchors', 'nativeSubagent', 'blankReconfigure', 'blankDiscard', 'modelSwitch', 'permissionSwitch', 'leaseAdopt', 'externalSessionDiscovery'].every((c) => CAPABILITIES.includes(c)), JSON.stringify(CAPABILITIES));
  ok('the error set is closed and includes the required reasons', ['invalid-state', 'lease-conflict', 'cwd-busy', 'divergence', 'workspace-unregistered', 'turn-in-progress', 'inherited-no-checkpoint', 'partial', 'unsupported'].every((c) => ERROR_CODES.includes(c)), JSON.stringify(ERROR_CODES));
  ok('invalid-state reasons are reasons, not codes', INVALID_STATE_REASONS.includes('session-started') && INVALID_STATE_REASONS.includes('not-canvas-created') && !ERROR_CODES.includes('session-started') && !ERROR_CODES.includes('not-canvas-created'), JSON.stringify(INVALID_STATE_REASONS));

  const host = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'contract.js')).href);
  ok('the host contract names the same capabilities in the same order', same(CAPABILITIES, host.CAPABILITIES), JSON.stringify({ client: CAPABILITIES, host: host.CAPABILITIES }));
  ok('the host contract names the same provider actions in the same order', same(SESSION_ACTIONS, host.SESSION_ACTIONS), JSON.stringify({ client: SESSION_ACTIONS, host: host.SESSION_ACTIONS }));
  ok('the host contract names the same bridge actions in the same order', same(BRIDGE_ACTIONS, host.BRIDGE_ACTIONS), JSON.stringify({ client: BRIDGE_ACTIONS, host: host.BRIDGE_ACTIONS }));
  ok('the host contract names the same error codes in the same order', same(ERROR_CODES, host.ERROR_CODES), JSON.stringify({ client: ERROR_CODES, host: host.ERROR_CODES }));
  ok('the host contract names the same invalid-state reasons', same(INVALID_STATE_REASONS, host.INVALID_STATE_REASONS), JSON.stringify({ client: INVALID_STATE_REASONS, host: host.INVALID_STATE_REASONS }));

  console.log('\nThe closed loop, over an in-memory provider');
  const p = memoryProvider();
  const client = createCanvasSessionClient(p);
  const { sessionId } = await client.create({ provider: 'claude', cwd: '/work', title: 'A session' });
  ok('create returns a real session id', typeof sessionId === 'string' && sessionId.length > 0, JSON.stringify(sessionId));
  let snapshot = await client.read(sessionId);
  ok('read projects the session with its lease and link', snapshot.lease === 'owned' && snapshot.link === 'linked', JSON.stringify({ lease: snapshot.lease, link: snapshot.link }));
  const { turnId } = await client.send(sessionId, { question: 'What changed?', idempotencyKey: 'pending-1' });
  ok('send returns the turn id', typeof turnId === 'string' && turnId.length > 0, JSON.stringify(turnId));
  snapshot = await client.read(sessionId);
  ok('the sent turn is part of the projection', snapshot.turns.length === 1 && snapshot.turns[0].turnId === turnId, JSON.stringify(snapshot.turns));
  await client.cancelTurn(sessionId, turnId);
  snapshot = await client.read(sessionId);
  ok('cancel stops the turn without aborting the session', snapshot.turns[0].status === 'cancelled' && snapshot.status !== 'failed', JSON.stringify(snapshot.turns[0]));
  const fork = await client.fork(sessionId, { kind: 'keep', turnId });
  ok('fork returns a child session id', typeof fork.sessionId === 'string' && fork.sessionId !== sessionId, JSON.stringify(fork));
  const child = await client.read(fork.sessionId);
  ok('the fork keeps the retained turn', child.turns.length === 1 && child.turns[0].turnId === turnId, JSON.stringify(child.turns));

  console.log('\nThe error path, before the provider writes');
  const observed = memoryProvider({ lease: 'observed' });
  const observedClient = createCanvasSessionClient(observed);
  const locked = await observedClient.create({ provider: 'claude', cwd: '/work' });
  const before = observed.writes;
  let error = null;
  try { await observedClient.send(locked.sessionId, { question: 'should not land' }); }
  catch (e) { error = e; }
  ok('a write on an observed session is a lease-conflict', error instanceof SessionError && error.code === 'lease-conflict', error && `${error.code}: ${error.message}`);
  ok('the provider did not see the refused write', observed.writes === before, `${before} -> ${observed.writes}`);

  const unlinked = memoryProvider({ link: 'unlinked' });
  const unlinkedClient = createCanvasSessionClient(unlinked);
  const lone = await unlinkedClient.create({ provider: 'claude', cwd: '/work' });
  error = null;
  try { await unlinkedClient.fork(lone.sessionId, { kind: 'keep', turnId: 'missing' }); }
  catch (e) { error = e; }
  ok('a fork on an unlinked session is unlinked-session', error instanceof SessionError && error.code === 'unlinked-session', error && `${error.code}: ${error.message}`);

  console.log('\nCapabilities the provider does not declare');
  const noRewind = memoryProvider({ capabilities: { forkAnchors: true } });
  const noRewindClient = createCanvasSessionClient(noRewind);
  const session = await noRewindClient.create({ provider: 'claude', cwd: '/work' });
  error = null;
  try { await noRewindClient.previewRewind(session.sessionId, 'turn-1'); }
  catch (e) { error = e; }
  ok('previewRewind without rewindFiles reports unsupported', error instanceof SessionError && error.code === 'unsupported', error && `${error.code}: ${error.message}`);
  ok('the unsupported error names the action', error?.detail?.action === 'previewRewind', JSON.stringify(error?.detail));
  error = null;
  try { await noRewindClient.setModel(session.sessionId, 'sonnet'); }
  catch (e) { error = e; }
  ok('setModel without modelSwitch reports unsupported', error instanceof SessionError && error.code === 'unsupported', error && `${error.code}: ${error.message}`);

  console.log('\nThe canvas module does not reach into the host');
  const clientDir = join(ROOT, 'src', 'lib', 'unified');
  const hostImports = readdirSync(clientDir)
    .filter((f) => f.endsWith('.ts'))
    .flatMap((f) => [...readFileSync(join(clientDir, f), 'utf8').matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => ({ f, spec: m[1] })))
    .filter(({ spec }) => spec.includes('dsh/') || spec.includes('/unified/bridge') || spec.endsWith('bridge.js'));
  ok('no client module imports the host bridge', hostImports.length === 0, JSON.stringify(hostImports));

  void unsupported;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

/** An in-memory SessionProvider: just enough world for the closed loop and
 *  the two gates. It records writes so a refused send can be observed. */
function memoryProvider({ lease = 'owned', link = 'linked', capabilities = { rewindFiles: true, forkAnchors: true, modelSwitch: true } } = {}) {
  const world = new Map();
  const log = new Map();
  let next = 0;
  let writes = 0;
  const make = (id, seed = {}) => {
    const s = { sessionId: id, provider: 'claude', cwd: seed.cwd ?? '/work', title: seed.title, lease, link, status: 'idle', cursor: 0, turns: [], ...seed };
    world.set(id, s); log.set(id, []);
    return s;
  };
  const provider = {
    provider: 'claude',
    capabilities: () => capabilities,
    async create(input) {
      const id = `session-${++next}`;
      make(id, { cwd: input.cwd, title: input.title });
      return { sessionId: id };
    },
    async read(id) {
      const s = world.get(id);
      if (!s) throw new SessionError('not-found', `no such session: ${id}`);
      return { ...s, capabilities, turns: s.turns.map((t) => ({ ...t })) };
    },
    async *events(id, since = 0) {
      for (const event of log.get(id) ?? []) if ((event.revision ?? 0) > since) yield event;
    },
    async send(id, input) {
      writes++;
      const s = world.get(id);
      if (!s) throw new SessionError('not-found', `no such session: ${id}`);
      const turnId = `turn-${++next}`;
      const turn = { turnId, index: s.turns.length + 1, status: 'running', question: input.question };
      s.turns.push(turn);
      s.status = 'running';
      s.cursor++;
      log.get(id).push({ type: 'turn', turnId, index: turn.index, revision: s.cursor });
      return { turnId };
    },
    async cancelTurn(id, turnId) {
      const s = world.get(id);
      if (!s) throw new SessionError('not-found', `no such session: ${id}`);
      const turn = s.turns.find((t) => t.turnId === turnId);
      if (!turn) throw new SessionError('invalid-state', `no such turn: ${turnId}`);
      if (turn.status !== 'running') throw new SessionError('invalid-state', `turn is not running: ${turnId}`);
      turn.status = 'cancelled';
      s.status = 'idle';
      s.cursor++;
      log.get(id).push({ type: 'end', turnId, outcome: 'cancelled', revision: s.cursor });
    },
    async fork(id, cut) {
      const s = world.get(id);
      if (!s) throw new SessionError('not-found', `no such session: ${id}`);
      const childId = `session-${++next}`;
      const kept = cut.kind === 'keep' ? s.turns.slice(0, s.turns.findIndex((t) => t.turnId === cut.turnId) + 1) : [];
      make(childId, { cwd: s.cwd, title: s.title });
      world.get(childId).turns = kept.map((t) => ({ ...t }));
      return { sessionId: childId };
    },
    async previewRewind() { throw new Error('the provider should not be reached'); },
    async applyRewind() { throw new Error('the provider should not be reached'); },
    async reconfigureBlankSession() { throw new Error('the provider should not be reached'); },
    async discardBlankSession() { throw new Error('the provider should not be reached'); },
    async dispatchSubagent() { throw new Error('the provider should not be reached'); },
    async cancelSubagent() { throw new Error('the provider should not be reached'); },
    async importSession() { throw new Error('the provider should not be reached'); },
    async releaseRuntime() {},
    async setModel() { throw new Error('the provider should not be reached'); },
  };
  Object.defineProperty(provider, 'writes', { get: () => writes });
  return provider;
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
