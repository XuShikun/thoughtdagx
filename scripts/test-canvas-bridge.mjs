#!/usr/bin/env node
// Seam S2 (#25): the host half mounted on a stand-in Cordis context.
//
// The stand-in supplies a web server, a fake Claude driver (scripted turns
// and anchors) and a fake registry. The tests speak HTTP through the plugin's
// own route, so they prove:
//   - create → read → send → cancel → fork works end to end
//   - lease and in-flight errors come back with their contract codes
//   - every bridge action has a route; unimplemented ones answer `unsupported`
//   - openSession/openHomeCanvas/migrateHome/focusFrame/releaseCanvas work
//   - the Host-header fence covers the canvas routes
//   - same-session writes serialize
//
// Run: node scripts/test-canvas-bridge.mjs
import { createServer, request } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const noop = () => {};

const plugin = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'index.js')).href);
const hostContract = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'contract.js')).href);
const { BRIDGE_ACTIONS, SessionError, createSessionQueue } = hostContract;
const { createStorageRegistry, SESSIONS_DOMAIN, TURNS_DOMAIN } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'session-registry.js')).href);
const { createCanvasBridge } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'bridge.js')).href);
const { createBlankSessionDriver } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'blank-session.js')).href);
const { createDshBlankHost } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'dsh-blank-host.js')).href);
const { createModelCatalog, ensureModelRoute } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'model-catalog.js')).href);
const { createMemoryRegistry } =
  await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'registry.js')).href);

/** A stand-in Cordis context: the host half only registers a route here. */
function standInHost() {
  const routes = new Map(), listeners = new Map();
  const ctx = {
    effect: (fn) => fn(),
    on: (event, cb) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return noop;
    },
    inject: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    webServer: {
      register: ({ kind, path, handler }) => {
        routes.set(`${kind} ${path}`, handler);
        return noop;
      },
    },
    // the fake DSH halves S2 names; the #25 bridge only reads the route seam
    sessions: { list: () => [] },
    sessionController: {},
    storageDomain: {},
    agent: {},
    llm: {},
    approval: {},
  };
  return { ctx, routes, listeners };
}

/** A fake claude driver: scripted turns, anchors, normalized events and the
 *  fork cut. It implements the four SessionDriver responsibilities so S2 can
 *  observe them: normalizeEvent, saveAnchor/loadAnchor and serialize. */
function fakeDriver() {
  const world = new Map();
  const anchors = new Map();
  const serialize = createSessionQueue();
  let next = 0;
  let writes = 0;
  let normalized = 0;
  let activeSends = 0;
  let maxActiveSends = 0;
  let previewRewindCalls = 0;
  const importCalls = [];
  const make = (id, seed = {}) => {
    const s = {
      sessionId: id, provider: 'claude', cwd: seed.cwd ?? '/work', title: seed.title,
      lease: seed.lease ?? 'owned', link: seed.link ?? 'linked', status: 'idle',
      cursor: 0, turns: [], log: [],
    };
    world.set(id, s);
    return s;
  };
  const driver = {
    get writes() { return writes; },
    get normalized() { return normalized; },
    get maxActiveSends() { return maxActiveSends; },
    get previewRewindCalls() { return previewRewindCalls; },
    get importCalls() { return importCalls; },
    seed(id, patch = {}) { return world.has(id) ? Object.assign(world.get(id), patch) : make(id, patch); },
    capabilities() { return { rewindFiles: false, forkAnchors: true }; },
    serialize,
    normalizeEvent(id, raw) {
      normalized++;
      return { type: raw.type, turnId: raw.turnId, index: raw.index, revision: raw.revision };
    },
    async saveAnchor(id, turnId, anchor) {
      anchors.set(`${id}/${turnId}`, anchor);
    },
    async loadAnchor(id, turnId) {
      return anchors.get(`${id}/${turnId}`);
    },
    async create(input) {
      const id = `session-${++next}`;
      make(id, { cwd: input.cwd, title: input.title });
      return { sessionId: id };
    },
    async read(id) {
      const s = world.get(id);
      if (!s) throw new SessionError('not-found', `no such session: ${id}`);
      return { ...s, capabilities: driver.capabilities(), turns: s.turns.map((t) => ({ ...t })) };
    },
    async *events(id, since = 0) {
      const s = world.get(id);
      if (!s) throw new SessionError('not-found', `no such session: ${id}`);
      for (const event of s.log) if ((event.revision ?? 0) > since) yield event;
    },
    async send(id, input) {
      return serialize(id, async () => {
        activeSends++;
        maxActiveSends = Math.max(maxActiveSends, activeSends);
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          const s = world.get(id);
          if (!s) throw new SessionError('not-found', `no such session: ${id}`);
          if (s.lease !== 'owned') throw new SessionError('lease-conflict', `session ${id} is ${s.lease}`);
          if (s.turns.some((t) => t.status === 'running')) throw new SessionError('turn-in-progress', 'a turn is already running');
          writes++;
          const turnId = `turn-${++next}`;
          s.turns.push({ turnId, index: s.turns.length + 1, status: 'running', question: input.question });
          s.status = 'running';
          s.cursor++;
          s.log.push(driver.normalizeEvent(id, { type: 'turn', turnId, index: s.turns.length, revision: s.cursor }));
          await driver.saveAnchor(id, turnId, { rewind: `rewind-${turnId}`, fork: `fork-${turnId}` });
          return { turnId };
        } finally {
          activeSends--;
        }
      });
    },
    async cancelTurn(id, turnId) {
      return serialize(id, async () => {
        const s = world.get(id);
        const turn = s?.turns.find((t) => t.turnId === turnId);
        if (!turn) throw new SessionError('invalid-state', `no such turn: ${turnId}`);
        if (turn.status !== 'running') throw new SessionError('invalid-state', `turn is not running: ${turnId}`);
        turn.status = 'cancelled';
        s.status = 'idle';
        s.cursor++;
        s.log.push(driver.normalizeEvent(id, { type: 'end', turnId, outcome: 'cancelled', revision: s.cursor }));
      });
    },
    async fork(id, cut) {
      return serialize(id, async () => {
        const s = world.get(id);
        if (!s) throw new SessionError('not-found', `no such session: ${id}`);
        const at = cut.kind === 'keep' ? s.turns.findIndex((t) => t.turnId === cut.turnId) + 1 : 0;
        const kept = s.turns.slice(0, Math.max(at, 0)).map((t) => ({ ...t }));
        const childId = `session-${++next}`;
        const child = make(childId, { cwd: s.cwd, title: s.title });
        child.turns = kept;
        return { sessionId: childId };
      });
    },
    async importGeneration(input) {
      importCalls.push({ action: 'importGeneration', ...input });
      const generation = typeof input.generation === 'number' ? input.generation : 1;
      return {
        sessionId: `session-import-${generation}`,
        generation,
        providerSessionId: input.providerSessionId,
        reused: false,
      };
    },
    async recheckAndTakeOver(id, input) {
      importCalls.push({ action: 'recheckAndTakeOver', sessionId: id, ...input });
      return {
        sessionId: id,
        providerSessionId: `provider-${id}`,
        lease: 'owned',
        lockReason: null,
        liveness: 'none',
        holders: [],
        divergence: null,
      };
    },
    async ignoreExternalTurns(id) {
      importCalls.push({ action: 'ignoreExternalTurns', sessionId: id });
      return {
        sessionId: id,
        providerSessionId: `provider-${id}`,
        divergence: null,
        leaf: 'leaf-now',
      };
    },
    async previewRewind() {
      previewRewindCalls++;
      throw new Error('rewindFiles is not declared; the bridge should not call this');
    },
  };
  return driver;
}

/** A fake host registry: home-canvas facts, conditional binding and explicit
 *  migration. */
function fakeRegistry(seed = {}) {
  const records = new Map(Object.entries(seed).map(([id, rec]) => [id, { sessionId: id, ...rec }]));
  return {
    get(id) { return records.get(id) ?? null; },
    stateOf(id) {
      const rec = records.get(id)
      if (!rec) return null
      if (rec.orphaned) return 'orphaned'
      if (rec.tombstone) return 'tombstone'
      return 'owned'
    },
    put(id, patch) {
      records.set(id, { ...(records.get(id) ?? { sessionId: id }), ...patch });
      return records.get(id);
    },
    setHomeCanvas(id, canvasId) {
      const rec = records.get(id);
      if (rec?.homeCanvasId && rec.homeCanvasId !== canvasId) {
        const e = new Error(`session ${id} already belongs to ${rec.homeCanvasId}`);
        e.code = 'home-conflict';
        throw e;
      }
      const previous = rec?.homeCanvasId ?? null;
      records.set(id, { ...(rec ?? { sessionId: id }), homeCanvasId: canvasId });
      return { previous };
    },
    moveHomeCanvas(id, canvasId) {
      const rec = records.get(id);
      const previous = rec?.homeCanvasId ?? null;
      records.set(id, { ...(rec ?? { sessionId: id }), homeCanvasId: canvasId });
      return { previous };
    },
    sessionsOnCanvas(canvasId) {
      return [...records.values()].filter((r) => r.homeCanvasId === canvasId).map((r) => r.sessionId);
    },
  };
}

const driver = fakeDriver();
const registry = fakeRegistry();
const { ctx, routes } = standInHost();
await plugin.apply(ctx, {
  whyTools: false,
  whyPrompt: false,
  sessionDrivers: { claude: driver },
  canvasRegistry: registry,
});

const api = routes.get('prefix /thoughtdag/api');
const server = createServer((req, res) => api(req, res));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const base = `${origin}/thoughtdag/api/canvas`;

async function call(method, path, body) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const r = await fetch(base + path, init);
  const text = await r.text();
  let json = text;
  try { json = JSON.parse(text); } catch { /* SSE or plain text */ }
  return { status: r.status, type: r.headers.get('content-type') ?? '', body: json };
}
const result = (r) => (r.body && typeof r.body === 'object' ? r.body.result : undefined);
const code = (r) => (r.body && typeof r.body === 'object' ? r.body.error?.code : undefined);

try {
  console.log('The closed loop, through the bridge');
  let r = await call('POST', '/sessions', { provider: 'claude', cwd: '/work', title: 'A session' });
  const sessionId = result(r)?.sessionId;
  ok('create answers 200 with a session id', r.status === 200 && typeof sessionId === 'string', JSON.stringify(r.body));
  r = await call('GET', `/sessions/${sessionId}`);
  ok('read projects lease, link and turns', r.status === 200 && result(r).lease === 'owned' && result(r).link === 'linked' && Array.isArray(result(r).turns), JSON.stringify(r.body));
  r = await call('POST', `/sessions/${sessionId}/send`, { question: 'What changed?' });
  const turnId = result(r)?.turnId;
  ok('send answers 200 with a turn id', r.status === 200 && typeof turnId === 'string', JSON.stringify(r.body));
  r = await call('GET', `/sessions/${sessionId}/events/page?since=0`);
  ok('the event page carries the turn event and a cursor', r.status === 200 && result(r).events.some((e) => e.type === 'turn') && typeof result(r).cursor === 'number', JSON.stringify(r.body));
  const anchor = await driver.loadAnchor(sessionId, turnId);
  ok('send persists the rewind and fork anchors', anchor?.rewind === `rewind-${turnId}` && anchor?.fork === `fork-${turnId}`, JSON.stringify(anchor));
  ok('the driver normalized the emitted events', driver.normalized > 0, String(driver.normalized));
  r = await call('POST', `/sessions/${sessionId}/turns/${turnId}/cancel`);
  ok('cancel answers 200', r.status === 200 && result(r) === undefined, JSON.stringify(r.body));
  r = await call('GET', `/sessions/${sessionId}`);
  ok('cancel stopped the turn without failing the session', result(r).turns[0].status === 'cancelled' && result(r).status !== 'failed', JSON.stringify(result(r).turns));
  r = await call('POST', `/sessions/${sessionId}/fork`, { cut: { kind: 'keep', turnId } });
  const childId = result(r)?.sessionId;
  ok('fork answers 200 with a child id', r.status === 200 && typeof childId === 'string' && childId !== sessionId, JSON.stringify(r.body));
  r = await call('GET', `/sessions/${childId}`);
  ok('the child keeps the retained turn', r.status === 200 && result(r).turns.length === 1 && result(r).turns[0].turnId === turnId, JSON.stringify(r.body));
  r = await call('POST', '/sessions', { provider: 'claude', cwd: '/work', canvasId: 'canvas-c' });
  const homedId = result(r)?.sessionId;
  r = await call('GET', `/sessions/${homedId}/home-canvas`);
  ok('create binds the new session to the canvas it came from', r.status === 200 && result(r).canvasId === 'canvas-c', JSON.stringify(r.body));

  console.log('\nThe event stream');
  r = await call('GET', `/sessions/${sessionId}/events?since=0`);
  ok('subscribe answers an event stream', r.status === 200 && r.type.includes('text/event-stream'), r.type);
  ok('the stream frames carry a revision id and JSON data', /(^|\n)id: \d+/.test(r.body) && r.body.includes('"type":"turn"'), String(r.body).slice(0, 160));

  console.log('\nThe error paths, in contract codes');
  driver.seed('session-locked', { lease: 'observed' });
  const before = driver.writes;
  r = await call('POST', '/sessions/session-locked/send', { question: 'must not land' });
  ok('a write on an observed session answers 409 lease-conflict', r.status === 409 && code(r) === 'lease-conflict', `${r.status} ${JSON.stringify(r.body)}`);
  ok('the refused write never reached the driver', driver.writes === before, `${before} -> ${driver.writes}`);
  r = await call('POST', `/sessions/${sessionId}/send`, { question: 'second while running?' });
  const runningTurn = result(r)?.turnId;
  r = await call('POST', `/sessions/${sessionId}/send`, { question: 'second while running?' });
  ok('a second in-flight turn answers 409 turn-in-progress', r.status === 409 && code(r) === 'turn-in-progress', `${r.status} ${JSON.stringify(r.body)}`);
  await call('POST', `/sessions/${sessionId}/turns/${runningTurn}/cancel`);
  r = await call('GET', '/sessions/does-not-exist');
  ok('an unknown session answers 404 not-found with a message', r.status === 404 && code(r) === 'not-found' && typeof r.body.error.message === 'string', JSON.stringify(r.body));
  r = await call('POST', '/no-such-route', {});
  ok('an unknown route answers 404', r.status === 404, String(r.status));

  console.log('\nCapabilities gate the optional driver methods');
  r = await call('POST', `/sessions/${sessionId}/rewind/preview`, { turnId });
  ok('previewRewind without rewindFiles answers 501', r.status === 501 && code(r) === 'unsupported', `${r.status} ${JSON.stringify(r.body)}`);
  ok('the gated driver method is never called', driver.previewRewindCalls === 0, String(driver.previewRewindCalls));

  console.log('\nThe canvas navigation actions');
  r = await call('POST', '/open-session', { sessionId });
  ok('openSession returns the session, its home and its state', r.status === 200 && result(r).sessionId === sessionId && result(r).homeCanvasId === null && result(r).state === 'owned', JSON.stringify(r.body));
  r = await call('POST', '/migrate-home', { sessionId, canvasId: 'canvas-a' });
  ok('migrateHome sets the home canvas', r.status === 200 && result(r).canvasId === 'canvas-a' && result(r).previous === null, JSON.stringify(r.body));
  r = await call('GET', `/sessions/${sessionId}/home-canvas`);
  ok('openHomeCanvas returns the home canvas', r.status === 200 && result(r).canvasId === 'canvas-a', JSON.stringify(r.body));
  r = await call('POST', '/migrate-home', { sessionId, canvasId: 'canvas-b' });
  ok('migrateHome moves an existing home and reports the previous', r.status === 200 && result(r).canvasId === 'canvas-b' && result(r).previous === 'canvas-a', JSON.stringify(r.body));
  r = await call('GET', `/sessions/${sessionId}/home-canvas`);
  ok('openHomeCanvas follows the migration', r.status === 200 && result(r).canvasId === 'canvas-b', JSON.stringify(r.body));
  r = await call('POST', '/focus-frame', { sessionId, frameId: 'frame-1' });
  ok('focusFrame acknowledges the target', r.status === 200 && result(r).sessionId === sessionId && result(r).frameId === 'frame-1', JSON.stringify(r.body));
  r = await call('POST', '/canvas/release', { canvasId: 'canvas-b' });
  ok('releaseCanvas answers for the canvas', r.status === 200 && result(r).canvasId === 'canvas-b' && Array.isArray(result(r).released), JSON.stringify(r.body));
  const writesBeforeBind = driver.writes;
  r = await call('POST', `/sessions/${sessionId}/bind`, { canvasId: 'canvas-a' });
  ok('bindToCanvas gives an unhomed session a home and reports a fresh bind', r.status === 200 && result(r).homeCanvasId === 'canvas-a' && result(r).reused === false, JSON.stringify(r.body));
  r = await call('POST', `/sessions/${sessionId}/bind`, { canvasId: 'canvas-a' });
  ok('bindToCanvas repeats idempotently without moving the home', r.status === 200 && result(r).homeCanvasId === 'canvas-a' && result(r).reused === true, JSON.stringify(r.body));
  r = await call('POST', `/sessions/${sessionId}/bind`, { canvasId: 'canvas-c' });
  ok('bindToCanvas from another canvas opens the existing home instead of stealing it', r.status === 200 && result(r).canvasId === 'canvas-a' && result(r).homeCanvasId === 'canvas-a' && result(r).reused === true, JSON.stringify(r.body));
  r = await call('GET', `/sessions/${sessionId}/home-canvas`);
  ok('binding from another canvas leaves the home in place', r.status === 200 && result(r).canvasId === 'canvas-a', JSON.stringify(r.body));
  r = await call('POST', '/sessions/native-1/bind', { canvasId: 'canvas-c' });
  ok('bindToCanvas records an unseen native session without touching the conversation', r.status === 200 && result(r).homeCanvasId === 'canvas-c' && result(r).reused === false && registry.get('native-1')?.link === 'linked' && driver.writes === writesBeforeBind, JSON.stringify(r.body));
  r = await call('POST', '/open-session', { sessionId: 'never-seen' });
  ok('openSession on an unknown session reports unregistered, not a provider snapshot', r.status === 200 && result(r).state === 'unregistered' && result(r).homeCanvasId === null, JSON.stringify(r.body));
  r = await call('GET', '/workspaces');
  ok('listWorkspaces answers the registered workspace list', r.status === 200 && Array.isArray(result(r).workspaces), JSON.stringify(r.body));

  console.log('\nEvery action has a route; the unimplemented ones say unsupported');
  const unimplemented = [
    ['previewRewind', 'POST', `/sessions/${sessionId}/rewind/preview`, { turnId }],
    ['applyRewind', 'POST', `/sessions/${sessionId}/rewind/apply`, { turnId }],
    ['previewRedo', 'POST', `/sessions/${sessionId}/redo/preview`, { turnId }],
    ['redo', 'POST', `/sessions/${sessionId}/redo`, { turnId, token: 'redo-x' }],
    ['reconfigureBlankSession', 'POST', `/sessions/${sessionId}/blank/reconfigure`, { cwd: '/elsewhere' }],
    ['discardBlankSession', 'DELETE', `/sessions/${sessionId}/blank`, undefined],
    ['dispatchSubagent', 'POST', `/sessions/${sessionId}/subagent`, { sourceBranchNodeId: 'node-1' }],
    ['importSession', 'POST', '/imports', { provider: 'claude', providerSessionId: 'p-1', cwd: '/work' }],
    ['setModel', 'PATCH', `/sessions/${sessionId}/model`, { model: 'sonnet' }],
    ['setPermissionMode', 'PATCH', `/sessions/${sessionId}/permission`, { mode: 'default' }],
    ['acquireLease', 'POST', `/sessions/${sessionId}/lease`, { lease: 'owned' }],
    ['discoverSources', 'GET', '/sources', undefined],
    ['scanExternalSessions', 'GET', '/imports/scan', undefined],
    ['registerWorkspace', 'POST', '/workspaces/register', { path: '/work' }],
    ['pickDirectory', 'POST', '/pick-directory', {}],
    ['generateCanvas', 'POST', '/generate', { prompt: 'hi' }],
  ];
  for (const [action, method, path, body] of unimplemented) {
    const res = await call(method, path, body);
    ok(`${action}: 501 unsupported names the action`, res.status === 501 && code(res) === 'unsupported' && res.body.error.detail?.action === action, `${res.status} ${JSON.stringify(res.body)}`);
  }
  const noAnswer = await call('POST', '/approvals/approval-1', { decision: 'allow' });
  ok('the unified bridge has no approval answer route', noAnswer.status === 404 && code(noAnswer) === 'not-found', `${noAnswer.status} ${JSON.stringify(noAnswer.body)}`);

  console.log('\nImport recovery routes delegate to the driver');
  r = await call('POST', '/imports/p-1/generation', { providerSessionId: 'p-1' });
  ok(
    'importGeneration forwards the source without inventing a generation',
    r.status === 200
      && result(r).generation === 1
      && driver.importCalls.at(-1).providerSessionId === 'p-1'
      && driver.importCalls.at(-1).generation === undefined,
    `${r.status} ${JSON.stringify(r.body)}`,
  );
  r = await call('POST', '/imports/p-1/generation', { providerSessionId: 'p-1', generation: 3 });
  ok(
    'importGeneration forwards an explicit generation',
    r.status === 200 && result(r).generation === 3 && driver.importCalls.at(-1).generation === 3,
    `${r.status} ${JSON.stringify(r.body)}`,
  );
  r = await call('POST', `/imports/${sessionId}/recheck`, { force: true });
  ok(
    'recheckAndTakeOver resolves the session and forwards force',
    r.status === 200
      && result(r).lease === 'owned'
      && driver.importCalls.at(-1).sessionId === sessionId
      && driver.importCalls.at(-1).force === true,
    `${r.status} ${JSON.stringify(r.body)}`,
  );
  r = await call('POST', `/imports/${sessionId}/ignore`, {});
  ok(
    'ignoreExternalTurns resolves the session',
    r.status === 200
      && result(r).divergence === null
      && driver.importCalls.at(-1).sessionId === sessionId,
    `${r.status} ${JSON.stringify(r.body)}`,
  );
  r = await call('GET', '/models');
  ok(
    'listModels answers the sole provider group without a query',
    r.status === 200 && result(r)?.provider === 'claude'
      && result(r)?.models?.map((model) => model.id).join(',') === 'sonnet,opus,haiku',
    `${r.status} ${JSON.stringify(r.body)}`,
  );
  const all = ['create', 'read', 'events', 'send', 'cancelTurn', 'cancelSubagent', 'fork', 'previewRewind', 'applyRewind',
    'previewRedo', 'redo',
    'reconfigureBlankSession', 'discardBlankSession', 'dispatchSubagent', 'importSession', 'releaseRuntime', 'convertSession',
    'setModel', 'setPermissionMode', 'acquireLease', 'discoverSources', 'subscribe', 'scanExternalSessions',
    'importGeneration', 'recheckAndTakeOver', 'ignoreExternalTurns', 'bindToCanvas', 'openSession', 'forgetSession', 'approvals', 'openHomeCanvas', 'migrateHome',
    'focusFrame', 'registerWorkspace', 'listWorkspaces', 'pickDirectory', 'releaseCanvas', 'listModels', 'generateCanvas'];
  ok('the bridge advertises every action, including releaseRuntime', all.every((a) => BRIDGE_ACTIONS.includes(a)) && BRIDGE_ACTIONS.length === all.length, JSON.stringify(BRIDGE_ACTIONS));
  r = await call('POST', `/sessions/${sessionId}/runtime/release`);
  ok('releaseRuntime without a driver hook answers 501', r.status === 501 && code(r) === 'unsupported', `${r.status} ${JSON.stringify(r.body)}`);

  console.log('\nThe Host-header fence');
  const forged = await new Promise((resolve) => {
    const req = request(`${base}/sessions/${sessionId}`, { headers: { host: 'evil.example' } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', () => resolve(null));
    req.end();
  });
  ok('an untrusted Host is refused with unauthorized-host', forged?.status === 403 && JSON.parse(forged.body).error?.code === 'unauthorized-host', JSON.stringify(forged));

  console.log('\nThe driver serializes same-session writes through the bridge');
  r = await call('POST', '/sessions', { provider: 'claude', cwd: '/work' });
  const serialId = result(r).sessionId;
  const [one, two] = await Promise.all([
    call('POST', `/sessions/${serialId}/send`, { question: 'one' }),
    call('POST', `/sessions/${serialId}/send`, { question: 'two' }),
  ]);
  const accepted = [one, two].filter((res) => res.status === 200);
  const rejected = [one, two].find((res) => res.status === 409);
  ok('the driver never runs two sends at once', driver.maxActiveSends === 1, String(driver.maxActiveSends));
  ok('the queued send sees the in-flight turn', accepted.length === 1 && rejected !== undefined && code(rejected) === 'turn-in-progress', JSON.stringify([one.body, two.body]));
  const serialTurn = result(accepted[0])?.turnId;
  await call('POST', `/sessions/${serialId}/turns/${serialTurn}/cancel`);

  console.log('\nSame-session writes serialize');
  const queue = createSessionQueue();
  const order = [];
  let release;
  const first = queue('session-a', async () => {
    order.push('a1-start');
    await new Promise((r) => { release = r; });
    order.push('a1-end');
  });
  const second = queue('session-a', async () => { order.push('a2'); });
  const other = queue('session-b', async () => { order.push('b1'); });
  await Promise.resolve();
  await other;
  ok('a different session is not blocked', order.includes('b1'), JSON.stringify(order));
  ok('the second write on the same session waits', !order.includes('a2'), JSON.stringify(order));
  release();
  await Promise.all([first, second]);
  ok('the same-session writes run in order', order.indexOf('a1-end') < order.indexOf('a2'), JSON.stringify(order));
} finally {
  server.close();
}

// ── S2: the session registry over a stand-in ctx.storageDomain ──
//
// The stand-in mirrors the two layouts the registry declares: a single
// document for metadata, one document per session for turn anchors. It
// validates the version stamp at open, applies each record schema, and
// honours `invalidRecords: 'backup-and-skip'` for per-record data — the same
// boundary behaviour the DSH storage domain provides.
const quietLogger = { info: noop, warn: noop, error: noop, debug: noop };

function fakeStorageDomain(medium = {}) {
  const log = { backups: [], openFailures: [], domains: new Map() };
  return {
    log,
    medium,
    async open(spec) {
      const stored = medium[spec.name] ?? { version: spec.version, tables: {} };
      const accepted = [spec.version, ...(spec.compatibleVersions ?? [])];
      if (stored.malformed) {
        log.openFailures.push({ domain: spec.name, reason: 'malformed-medium' });
        throw Object.assign(new Error(`domain '${spec.name}': file is not valid JSON`), { code: 'malformed-medium' });
      }
      if (!accepted.includes(stored.version)) {
        log.openFailures.push({ domain: spec.name, reason: 'version-mismatch', version: stored.version });
        throw Object.assign(new Error(`domain '${spec.name}': stored version ${stored.version} is not accepted`), { code: 'version-mismatch' });
      }
      const tables = new Map();
      for (const [table, tableSpec] of Object.entries(spec.tables)) {
        const records = new Map();
        for (const [key, raw] of Object.entries(stored.tables?.[table] ?? {})) {
          try {
            records.set(key, tableSpec.valueSchema.parse(raw));
          } catch (error) {
            if (spec.invalidRecords === 'backup-and-skip') {
              log.backups.push({ domain: spec.name, table, key });
              continue;
            }
            log.openFailures.push({ domain: spec.name, reason: 'invalid-record', table, key });
            throw Object.assign(new Error(`domain '${spec.name}': stored record '${key}' does not match its schema`), { code: 'invalid-record', cause: error });
          }
        }
        tables.set(table, records);
      }
      const domain = {
        name: spec.name,
        spec,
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
            async put(key, value) {
              records.set(key, value);
              domain.writes.push({ table: name, key });
              publish();
            },
            async delete(key) {
              const had = records.delete(key);
              if (had) { domain.writes.push({ table: name, key }); publish(); }
              return had;
            },
            async deleteMany(keys) {
              let removed = 0;
              for (const key of keys) if (records.delete(key)) removed++;
              if (removed) publish();
              return removed;
            },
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
        async close() { log.domains.delete(spec.name); },
      };
      log.domains.set(spec.name, domain);
      return domain;
    },
  };
}

const registryMedium = {};
const storage = fakeStorageDomain(registryMedium);
const sessionRegistry = await createStorageRegistry({ storageDomain: storage, logger: quietLogger });

try {
  console.log('\nThe registry layers session metadata apart from per-turn anchors');
  const saved = await sessionRegistry.put('session-1', { provider: 'claude', homeCanvasId: 'canvas-a' });
  ok('put returns the authoritative record', saved.sessionId === 'session-1' && saved.provider === 'claude' && saved.homeCanvasId === 'canvas-a', JSON.stringify(saved));
  await sessionRegistry.saveTurnAnchor('session-1', 'turn-1', {
    rewind: 'user-uuid-1', fork: 'entry-1', checkpointOwner: 'child-native', providerTurnId: 'p-turn-1', providerIndex: 1,
  });
  const sessionsDoc = registryMedium[SESSIONS_DOMAIN];
  const turnsDoc = registryMedium[TURNS_DOMAIN];
  ok('canvas_sessions is the single metadata document', sessionsDoc?.tables?.sessions?.['session-1']?.provider === 'claude', JSON.stringify(sessionsDoc));
  ok('canvas_turns is one record per session', Object.keys(turnsDoc?.tables?.turns ?? {}).join() === 'session-1', JSON.stringify(turnsDoc));
  ok('metadata holds no turn anchors', sessionsDoc.tables.sessions['session-1'].turns === undefined, JSON.stringify(sessionsDoc.tables.sessions['session-1']));
  ok('the turn document holds no session facts', turnsDoc.tables.turns['session-1'].provider === undefined, JSON.stringify(turnsDoc.tables.turns['session-1']));
  const anchor = sessionRegistry.loadTurnAnchor('session-1', 'turn-1');
  ok('the anchor keeps the provider position and both cut anchors', anchor?.rewind === 'user-uuid-1' && anchor?.fork === 'entry-1' && anchor?.providerTurnId === 'p-turn-1' && anchor?.providerIndex === 1 && anchor?.checkpointOwner === 'child-native', JSON.stringify(anchor));

  console.log('\nIncremental evolution accepts an older stamp through defaulted fields');
  const oldMedium = {
    [SESSIONS_DOMAIN]: {
      version: 0,
      tables: { sessions: { 'session-old': { sessionId: 'session-old', provider: 'claude', homeCanvasId: 'canvas-old' } } },
    },
    [TURNS_DOMAIN]: {
      version: 0,
      tables: { turns: { 'session-old': { sessionId: 'session-old', turns: { 'turn-old': { rewind: 'legacy-rewind' } } } } },
    },
  };
  const oldRegistry = await createStorageRegistry({ storageDomain: fakeStorageDomain(oldMedium), logger: quietLogger });
  const oldRecord = oldRegistry.get('session-old');
  ok('a v0 metadata record opens and keeps the fields it knew', oldRecord?.provider === 'claude' && oldRecord?.homeCanvasId === 'canvas-old', JSON.stringify(oldRecord));
  ok('fields added after v0 take their defaults', oldRecord?.importSource === null && oldRecord?.generation === 0 && oldRecord?.importState === null && oldRecord?.converted === null && oldRecord?.lineage === null && oldRecord?.lease === 'owned' && oldRecord?.lockReason === null && oldRecord?.divergence === null && oldRecord?.orphaned === false && oldRecord?.tombstone === false && oldRecord?.branches.length === 0 && oldRecord?.rewinds.length === 0 && oldRecord?.subagentRuns.length === 0, JSON.stringify(oldRecord));
  const oldAnchor = oldRegistry.loadTurnAnchor('session-old', 'turn-old');
  ok('a v0 turn record keeps its anchor and defaults the rest', oldAnchor?.rewind === 'legacy-rewind' && oldAnchor?.fork === null && oldAnchor?.providerTurnId === null && oldAnchor?.providerIndex === null && oldAnchor?.checkpointOwner === null, JSON.stringify(oldAnchor));
  ok('opening an older stamp does not rewrite the medium', oldMedium[SESSIONS_DOMAIN].version === 0 && oldMedium[TURNS_DOMAIN].version === 0, JSON.stringify({ sessions: oldMedium[SESSIONS_DOMAIN].version, turns: oldMedium[TURNS_DOMAIN].version }));
  await oldRegistry.close();

  console.log('\nA corrupt turn document costs only that session its anchors');
  const corruptMedium = {
    [SESSIONS_DOMAIN]: {
      version: 1,
      tables: { sessions: {
        'session-a': { sessionId: 'session-a', provider: 'claude' },
        'session-b': { sessionId: 'session-b', provider: 'claude' },
      } },
    },
    [TURNS_DOMAIN]: {
      version: 1,
      tables: { turns: {
        'session-a': { sessionId: 'session-a', turns: { 'turn-a': { rewind: 'rewind-a', fork: 'fork-a' } } },
        'session-b': { sessionId: 'session-b', turns: 42 },
      } },
    },
  };
  const corruptStorage = fakeStorageDomain(corruptMedium);
  const corruptRegistry = await createStorageRegistry({ storageDomain: corruptStorage, logger: quietLogger });
  ok('the registry still opens', corruptRegistry.status === 'ready' && corruptRegistry.get('session-a')?.provider === 'claude' && corruptRegistry.get('session-b')?.provider === 'claude', corruptRegistry.status);
  ok('the readable session keeps its anchors', corruptRegistry.loadTurnAnchor('session-a', 'turn-a')?.rewind === 'rewind-a' && corruptRegistry.loadTurnAnchor('session-a', 'turn-a')?.fork === 'fork-a', JSON.stringify(corruptRegistry.loadTurnAnchor('session-a', 'turn-a')));
  ok('the corrupt session reads as anchor-less', corruptRegistry.loadTurnAnchor('session-b', 'turn-b') === undefined, JSON.stringify(corruptRegistry.loadTurnAnchor('session-b', 'turn-b')));
  ok('the storage layer moved the corrupt document aside', corruptStorage.log.backups.some((b) => b.domain === TURNS_DOMAIN && b.key === 'session-b'), JSON.stringify(corruptStorage.log.backups));
  await corruptRegistry.close();

  console.log('\nA corrupt metadata unit sets the registry aside; nothing is overwritten');
  const badMedium = { [SESSIONS_DOMAIN]: { malformed: true } };
  const badStorage = fakeStorageDomain(badMedium);
  const badRegistry = await createStorageRegistry({ storageDomain: badStorage, logger: quietLogger });
  ok('the registry reports unregistered', badRegistry.status === 'unregistered' && badRegistry.stateOf('any-session') === 'unregistered', `${badRegistry.status} ${badRegistry.stateOf('any-session')}`);
  ok('reads never invent a record', badRegistry.get('any-session') === null, JSON.stringify(badRegistry.get('any-session')));
  let refused = null;
  try { await badRegistry.put('any-session', { provider: 'claude' }); } catch (error) { refused = error; }
  ok('writes are refused in the contract vocabulary', refused?.code === 'invalid-state' && refused?.detail?.reason === 'unregistered', JSON.stringify(refused && { code: refused.code, detail: refused.detail }));
  ok('the corrupt medium is left exactly as found', badMedium[SESSIONS_DOMAIN].malformed === true && badMedium[SESSIONS_DOMAIN].tables === undefined, JSON.stringify(badMedium));
  ok('the turn domain is not opened without metadata', !badStorage.log.domains.has(TURNS_DOMAIN), JSON.stringify([...badStorage.log.domains.keys()]));
  await badRegistry.close();

  const futureMedium = { [SESSIONS_DOMAIN]: { version: 99, tables: { sessions: { 'session-future': { sessionId: 'session-future' } } } } };
  const futureRegistry = await createStorageRegistry({ storageDomain: fakeStorageDomain(futureMedium), logger: quietLogger });
  ok('a future metadata version is set aside, not migrated', futureRegistry.status === 'unregistered' && futureMedium[SESSIONS_DOMAIN].version === 99 && futureMedium[SESSIONS_DOMAIN].tables.sessions['session-future'].sessionId === 'session-future', JSON.stringify(futureMedium));
  await futureRegistry.close();

  const invalidMedium = { [SESSIONS_DOMAIN]: { version: 1, tables: { sessions: { 'session-bad': { sessionId: 42 } } } } };
  const invalidRegistry = await createStorageRegistry({ storageDomain: fakeStorageDomain(invalidMedium), logger: quietLogger });
  ok('a schema-invalid metadata record sets the registry aside, not aside-and-forget', invalidRegistry.status === 'unregistered' && invalidMedium[SESSIONS_DOMAIN].tables.sessions['session-bad'].sessionId === 42, JSON.stringify(invalidMedium));
  await invalidRegistry.close();

  console.log('\nHome binding is conditional; migration is explicit');
  const homeMedium = {};
  const homeRegistry = await createStorageRegistry({ storageDomain: fakeStorageDomain(homeMedium), logger: quietLogger });
  await homeRegistry.put('session-home', { provider: 'claude' });
  const bound = await homeRegistry.setHomeCanvas('session-home', 'canvas-a');
  ok('the first binding has no previous home', bound.previous === null && homeRegistry.get('session-home').homeCanvasId === 'canvas-a', JSON.stringify(bound));
  let conflict = null;
  try { await homeRegistry.setHomeCanvas('session-home', 'canvas-b'); } catch (error) { conflict = error; }
  ok('a second canvas is refused and the first home is kept', conflict?.code === 'home-conflict' && homeRegistry.get('session-home').homeCanvasId === 'canvas-a', JSON.stringify(conflict && { code: conflict.code, detail: conflict.detail }));
  const moved = await homeRegistry.moveHomeCanvas('session-home', 'canvas-b');
  ok('explicit migration reports the previous home', moved.previous === 'canvas-a' && homeRegistry.get('session-home').homeCanvasId === 'canvas-b' && homeRegistry.sessionsOnCanvas('canvas-b').includes('session-home'), JSON.stringify(moved));

  console.log('\nBranch/rewind/subagent facts are a session-level ledger');
  await homeRegistry.recordBranch('session-home', { childSessionId: 'session-child', cutTurnId: 'turn-3', kind: 'branch' });
  await homeRegistry.recordRewind('session-home', { turnId: 'turn-3', files: ['a.ts'], skipped: ['b.ts'], outcome: 'partial' });
  await homeRegistry.recordSubagentRun('session-home', { runId: 'run-1', sourceBranchNodeId: 'node-7', status: 'completed' });
  const ledgerRecord = homeRegistry.get('session-home');
  ok('the branch, rewind and subagent records sit on the session', ledgerRecord?.branches[0]?.childSessionId === 'session-child' && ledgerRecord?.rewinds[0]?.outcome === 'partial' && ledgerRecord?.subagentRuns[0]?.status === 'completed', JSON.stringify({ branches: ledgerRecord?.branches, rewinds: ledgerRecord?.rewinds, subagentRuns: ledgerRecord?.subagentRuns }));
  const turnsRaw = JSON.stringify(homeMedium[TURNS_DOMAIN] ?? {});
  ok('the ledger never enters the per-turn document', !turnsRaw.includes('run-1') && !turnsRaw.includes('session-child'), turnsRaw);
  await homeRegistry.close();

  console.log('\nA vanished DSH session is orphaned; only forget deletes it');
  const orphanMedium = {};
  const orphanRegistry = await createStorageRegistry({ storageDomain: fakeStorageDomain(orphanMedium), logger: quietLogger });
  await orphanRegistry.put('session-live', { provider: 'claude', homeCanvasId: 'canvas-home' });
  await orphanRegistry.put('session-gone', { provider: 'claude', homeCanvasId: 'canvas-home', lineage: { parentSessionId: 'session-live', cutTurnId: 'turn-2', kind: 'branch' } });
  await orphanRegistry.saveTurnAnchor('session-gone', 'turn-2', { rewind: 'rewind-gone', fork: 'fork-gone' });
  const reconciled = await orphanRegistry.reconcile(['session-live']);
  ok('only the vanished session is marked orphaned', reconciled.orphaned.join() === 'session-gone' && orphanRegistry.get('session-live').orphaned === false && orphanRegistry.get('session-gone').orphaned === true, JSON.stringify(reconciled));
  ok('its home frame becomes a tombstone', orphanRegistry.stateOf('session-gone') === 'tombstone' && orphanRegistry.get('session-gone').tombstone === true, orphanRegistry.stateOf('session-gone'));
  ok('anchors and lineage are retained', orphanRegistry.loadTurnAnchor('session-gone', 'turn-2')?.rewind === 'rewind-gone' && orphanRegistry.get('session-gone').lineage?.parentSessionId === 'session-live', JSON.stringify(orphanRegistry.get('session-gone')?.lineage));
  const reconciledAgain = await orphanRegistry.reconcile(['session-live']);
  ok('reconcile never auto-GCs', reconciledAgain.orphaned.length === 0 && orphanRegistry.get('session-gone') !== null && orphanMedium[SESSIONS_DOMAIN].tables.sessions['session-gone'] !== undefined, JSON.stringify(reconciledAgain));
  await orphanRegistry.put('session-nohome', { provider: 'claude' });
  await orphanRegistry.reconcile([]);
  ok('an orphan without a home frame reports orphaned', orphanRegistry.stateOf('session-nohome') === 'orphaned', orphanRegistry.stateOf('session-nohome'));
  const forgotten = await orphanRegistry.forget('session-gone');
  ok('explicit forget removes the record and its anchors', forgotten === true && orphanRegistry.get('session-gone') === null && orphanRegistry.loadTurnAnchor('session-gone', 'turn-2') === undefined, String(forgotten));
  ok('the medium no longer holds either document', orphanMedium[SESSIONS_DOMAIN].tables.sessions['session-gone'] === undefined && orphanMedium[TURNS_DOMAIN].tables.turns['session-gone'] === undefined, JSON.stringify({ sessions: Object.keys(orphanMedium[SESSIONS_DOMAIN].tables.sessions), turns: Object.keys(orphanMedium[TURNS_DOMAIN].tables.turns) }));
  await orphanRegistry.close();
} finally {
  await sessionRegistry.close();
}

// ── S2: the blank-session driver (#28) ──
//
// The dialog's confirm creates a real DSH blank; provider changes reuse that
// same session id; a cwd change mints a replacement blank and archives the
// old one; cancel archives. The host adapter is a fake here, so these tests
// observe the contract the DSH wiring must satisfy: blank determination at
// the turn boundary, same-id re-select, returned-id verification, conflict
// reporting without half-products (including a replacement that cannot copy
// its configuration), origin-before-blankness refusal on discard, and
// idempotent archival.

/** A stand-in for the DSH host half of the blank driver. It models the
 *  workspace lookup, the create/reuse switch, and archive/unarchive. */
function fakeBlankHost({ workspaces = { '/work': 'ws-work', '/other': 'ws-other' } } = {}) {
  const sessions = new Map();
  const archived = new Set();
  const calls = { create: [], rename: [], model: [], permission: [], archive: [] };
  let next = 0;
  const cwdOf = (request) => request.cwd ?? Object.entries(workspaces).find(([, id]) => id === request.workspaceId)?.[0] ?? null;
  const host = {
    calls,
    sessions,
    archived,
    failArchive: null,
    failRename: null,
    onCreate: null,
    async resolveWorkspace(cwd) {
      const workspaceId = workspaces[cwd];
      return workspaceId ? { workspaceId, cwd } : null;
    },
    async createSession(request) {
      calls.create.push({ ...request });
      if (host.onCreate) {
        const override = await host.onCreate(request);
        if (override) return override;
      }
      if (request.sessionId) {
        if (archived.has(request.sessionId)) {
          const error = new Error('session/conflict');
          error.code = 'session/conflict';
          throw error;
        }
        if (!sessions.has(request.sessionId)) throw new Error(`no such session: ${request.sessionId}`);
        return { sessionId: request.sessionId };
      }
      const id = `session-${++next}`;
      sessions.set(id, {
        sessionId: id,
        blank: true,
        cwd: cwdOf(request),
        title: null,
        provider: request.agentPreset ?? 'claude',
        model: null,
        permissionMode: null,
        workspaceId: request.workspaceId ?? null,
      });
      return { sessionId: id };
    },
    async sessionFacts(sessionId) {
      return sessions.get(sessionId) ?? null;
    },
    async renameSession(sessionId, title) {
      calls.rename.push([sessionId, title]);
      if (host.failRename) throw host.failRename;
      const session = sessions.get(sessionId);
      if (session) session.title = title;
    },
    async setModel(sessionId, model) {
      calls.model.push([sessionId, model]);
      const session = sessions.get(sessionId);
      if (session) session.model = model;
    },
    async setPermissionMode(sessionId, mode) {
      calls.permission.push([sessionId, mode]);
      const session = sessions.get(sessionId);
      if (session) session.permissionMode = mode;
    },
    async archiveSession(sessionId) {
      calls.archive.push(sessionId);
      if (host.failArchive) throw host.failArchive;
      archived.add(sessionId);
    },
    async unarchiveSession(sessionId) {
      archived.delete(sessionId);
    },
    seed(sessionId, patch = {}) {
      sessions.set(sessionId, {
        sessionId,
        blank: true,
        cwd: '/work',
        title: null,
        provider: 'claude',
        model: null,
        permissionMode: null,
        workspaceId: 'ws-work',
        ...patch,
      });
      return sessions.get(sessionId);
    },
  };
  return host;
}

async function rejectsWith(promise, predicate) {
  try {
    await promise;
    return null;
  } catch (error) {
    return predicate(error) ? error : { unexpected: error };
  }
}

console.log('\nThe blank-session driver: confirm creates, provider re-selects in place');
{
  const host = fakeBlankHost();
  const driver = createBlankSessionDriver({ host });
  const created = await driver.create({ provider: 'claude', cwd: '/work', title: 'Plan', model: 'p/m', permissionMode: 'allow' });
  const request = host.calls.create[0];
  ok('create resolves the registered workspace by cwd and passes no bare cwd', created.sessionId === 'session-1' && request.workspaceId === 'ws-work' && request.cwd === undefined && request.sessionId === undefined, JSON.stringify({ created, request }));
  ok('create runs the session under the chosen provider preset', request.agentPreset === 'claude', JSON.stringify(request));
  ok('create applies the dialog title', host.calls.rename[0]?.[0] === 'session-1' && host.calls.rename[0]?.[1] === 'Plan', JSON.stringify(host.calls.rename));
  ok('create applies the initial model and permission', host.calls.model[0]?.[0] === 'session-1' && host.calls.model[0]?.[1] === 'p/m' && host.calls.permission[0]?.[1] === 'allow', JSON.stringify({ model: host.calls.model, permission: host.calls.permission }));

  const before = host.calls.create.length;
  const unregistered = await rejectsWith(
    driver.create({ provider: 'claude', cwd: '/not-registered' }),
    (error) => error.code === 'workspace-unregistered' && error.detail?.cwd === '/not-registered',
  );
  ok('create refuses a cwd that is not a registered workspace', unregistered !== null && host.calls.create.length === before, String(unregistered));

  host.seed('session-blank', { provider: 'claude' });
  const reused = await driver.reconfigureBlankSession('session-blank', { provider: 'other' });
  const reuseRequest = host.calls.create.at(-1);
  ok('a provider change reuses the same DSH session id', reused.sessionId === 'session-blank', JSON.stringify(reused));
  ok('the re-select names the existing blank and the new preset', reuseRequest.sessionId === 'session-blank' && reuseRequest.agentPreset === 'other' && reuseRequest.workspaceId === 'ws-work', JSON.stringify(reuseRequest));

  host.seed('session-started', { blank: false });
  const createCalls = host.calls.create.length;
  const started = await rejectsWith(
    driver.reconfigureBlankSession('session-started', { provider: 'other' }),
    (error) => error.code === 'invalid-state' && error.detail?.reason === 'session-started',
  );
  ok('a started session is refused before the host is asked', started !== null && host.calls.create.length === createCalls, String(started));

  ok('reconfigure on a missing session reports not-found', (await rejectsWith(driver.reconfigureBlankSession('never-seen', {}), (error) => error.code === 'not-found')) !== null);
}

console.log('\nThe blank-session driver: a silently minted session is archived, never adopted');
{
  const host = fakeBlankHost();
  const driver = createBlankSessionDriver({ host });
  host.seed('session-blank', { provider: 'claude' });
  host.onCreate = async () => ({ sessionId: 'session-minted' });
  const mismatch = await rejectsWith(
    driver.reconfigureBlankSession('session-blank', { provider: 'other' }),
    (error) => error.code === 'invalid-state' && error.detail?.returnedSessionId === 'session-minted',
  );
  ok('a returned id that differs from the requested blank is an error', mismatch !== null, String(mismatch));
  ok('the minted session is archived', host.calls.archive.includes('session-minted'), JSON.stringify(host.calls.archive));
  ok('the requested blank is not archived', !host.calls.archive.includes('session-blank'), JSON.stringify(host.calls.archive));
}

console.log('\nThe blank-session driver: cwd replacement has no half-products');
{
  const host = fakeBlankHost();
  const driver = createBlankSessionDriver({ host });
  host.seed('session-old', { cwd: '/work', title: 'Plan', provider: 'claude', model: 'p/m', permissionMode: 'allow', workspaceId: 'ws-work' });
  const replaced = await driver.reconfigureBlankSession('session-old', { cwd: '/other' });
  const request = host.calls.create.at(-1);
  ok('a cwd change mints a replacement blank in the new workspace', replaced.sessionId !== 'session-old' && request.workspaceId === 'ws-other' && request.sessionId === undefined, JSON.stringify({ replaced, request }));
  ok('the replacement keeps the provider, title, model and permission', request.agentPreset === 'claude' && host.calls.rename.at(-1)?.[0] === replaced.sessionId && host.calls.rename.at(-1)?.[1] === 'Plan' && host.calls.model.at(-1)?.[1] === 'p/m' && host.calls.permission.at(-1)?.[1] === 'allow', JSON.stringify({ request, rename: host.calls.rename, model: host.calls.model, permission: host.calls.permission }));
  ok('the old blank is archived and its facts are untouched', host.calls.archive.includes('session-old') && host.sessions.get('session-old')?.title === 'Plan' && host.sessions.get('session-old')?.cwd === '/work', JSON.stringify({ archive: host.calls.archive, old: host.sessions.get('session-old') }));

  const host2 = fakeBlankHost();
  const driver2 = createBlankSessionDriver({ host: host2 });
  host2.seed('session-conflict', { cwd: '/work', title: 'Keep', provider: 'claude' });
  host2.onCreate = async () => {
    const error = new Error('session/conflict');
    error.code = 'session/conflict';
    throw error;
  };
  const conflict = await rejectsWith(
    driver2.reconfigureBlankSession('session-conflict', { cwd: '/other' }),
    (error) => error.code === 'invalid-state' && error.detail?.dshCode === 'session/conflict',
  );
  ok('session/conflict is a diagnosable invalid-state, not a half-product', conflict !== null, String(conflict));
  ok('a failed replacement archives nothing and keeps the original frame facts', !host2.calls.archive.includes('session-conflict') && host2.calls.rename.length === 0 && host2.sessions.get('session-conflict')?.title === 'Keep', JSON.stringify({ archive: host2.calls.archive, rename: host2.calls.rename }));

  const host3 = fakeBlankHost();
  const driver3 = createBlankSessionDriver({ host: host3 });
  host3.seed('session-busy', { cwd: '/work' });
  host3.failArchive = new Error('workspace/session-active');
  const warned = await driver3.reconfigureBlankSession('session-busy', { cwd: '/other' });
  ok('a failed archive keeps the replacement and reports a warning', warned.sessionId !== 'session-busy' && typeof warned.warning === 'string' && /archive/i.test(warned.warning), JSON.stringify(warned));

  const host4 = fakeBlankHost();
  const driver4 = createBlankSessionDriver({ host: host4 });
  host4.seed('session-rename-fails', { cwd: '/work', title: 'Keep', provider: 'claude' });
  host4.failRename = new Error('session/conflict');
  const partial = await rejectsWith(
    driver4.reconfigureBlankSession('session-rename-fails', { cwd: '/other' }),
    (error) => error.code === 'internal' && typeof error.detail?.replacementSessionId === 'string',
  );
  ok('a replacement that cannot copy the title is not adopted', partial?.detail?.replacementSessionId !== undefined && !host4.calls.archive.includes('session-rename-fails') && host4.calls.archive.includes(partial.detail.replacementSessionId), JSON.stringify({ partial, archive: host4.calls.archive }));
}

console.log('\nThe blank-session driver: cancel archives; unarchive restores reuse');
{
  const host = fakeBlankHost();
  const driver = createBlankSessionDriver({ host, isCanvasCreated: (sessionId) => host.sessions.get(sessionId)?.canvasCreated !== false });
  host.seed('session-cancel', { canvasCreated: true });
  await driver.discardBlankSession('session-cancel');
  ok('discard archives the blank', host.archived.has('session-cancel'), JSON.stringify(host.calls.archive));
  let repeated = null;
  try { await driver.discardBlankSession('session-cancel'); } catch (error) { repeated = error; }
  ok('discard is idempotent while archived', repeated === null && host.calls.archive.filter((id) => id === 'session-cancel').length === 2, JSON.stringify(host.calls.archive));
  const whileArchived = await rejectsWith(
    driver.reconfigureBlankSession('session-cancel', { provider: 'other' }),
    (error) => error.code === 'invalid-state' && error.detail?.dshCode === 'session/conflict',
  );
  ok('an archived blank is not reusable until unarchived', whileArchived !== null, String(whileArchived));
  await host.unarchiveSession('session-cancel');
  const afterUnarchive = await driver.reconfigureBlankSession('session-cancel', { provider: 'other' });
  ok('unarchive restores same-id reuse', afterUnarchive.sessionId === 'session-cancel', JSON.stringify(afterUnarchive));

  host.seed('session-imported', { canvasCreated: false });
  const imported = await rejectsWith(
    driver.discardBlankSession('session-imported'),
    (error) => error.code === 'invalid-state' && error.detail?.reason === 'not-canvas-created',
  );
  ok('a blank the canvas did not create is refused', imported !== null && !host.calls.archive.includes('session-imported'), String(imported));

  host.seed('session-started-discard', { blank: false, canvasCreated: true });
  const started = await rejectsWith(
    driver.discardBlankSession('session-started-discard'),
    (error) => error.code === 'invalid-state' && error.detail?.reason === 'session-started',
  );
  ok('a started session is refused and its frame retained', started !== null && !host.calls.archive.includes('session-started-discard'), String(started));

  host.seed('session-imported-started', { blank: false, canvasCreated: false });
  const importedStarted = await rejectsWith(
    driver.discardBlankSession('session-imported-started'),
    (error) => error.code === 'invalid-state' && error.detail?.reason === 'not-canvas-created',
  );
  ok('an imported session answers not-canvas-created even after it starts', importedStarted !== null && !host.calls.archive.includes('session-imported-started'), String(importedStarted));

  const defaulted = createBlankSessionDriver({ host });
  host.seed('session-default-origin', { canvasCreated: true });
  const refusedByDefault = await rejectsWith(
    defaulted.discardBlankSession('session-default-origin'),
    (error) => error.code === 'invalid-state' && error.detail?.reason === 'not-canvas-created',
  );
  ok('without an origin hook, discard refuses rather than archives', refusedByDefault !== null && !host.calls.archive.includes('session-default-origin'), String(refusedByDefault));
}

console.log('\nThe bridge marks canvas-created sessions and rebinds the frame on cwd replacement');
{
  const host = fakeBlankHost();
  const registry = createMemoryRegistry();
  const driver = createBlankSessionDriver({ host, isCanvasCreated: (sessionId) => registry.get(sessionId)?.canvasCreated === true });
  const bridge = createCanvasBridge({ drivers: { claude: driver }, registry });
  const created = await bridge.invoke('create', { provider: 'claude', cwd: '/work', canvasId: 'canvas-a' });
  const record = registry.get(created.sessionId);
  ok('create records the canvas origin and its home canvas', record?.canvasCreated === true && record?.homeCanvasId === 'canvas-a', JSON.stringify(record));
  const replaced = await bridge.invoke('reconfigureBlankSession', { sessionId: created.sessionId, cwd: '/other' });
  const oldRecord = registry.get(created.sessionId);
  const newRecord = registry.get(replaced.sessionId);
  ok('a cwd replacement moves the frame to the replacement', replaced.sessionId !== created.sessionId && oldRecord?.homeCanvasId === null && newRecord?.homeCanvasId === 'canvas-a', JSON.stringify({ oldRecord, newRecord }));
  ok('the replacement is marked canvas-created too', newRecord?.canvasCreated === true && newRecord?.provider === 'claude', JSON.stringify(newRecord));

  const created2 = await bridge.invoke('create', { provider: 'claude', cwd: '/work', canvasId: 'canvas-b' });
  await bridge.invoke('reconfigureBlankSession', { sessionId: created2.sessionId, provider: 'other' });
  ok('a same-id provider change updates the registry provider', registry.get(created2.sessionId)?.provider === 'other' && registry.get(created2.sessionId)?.canvasCreated === true, JSON.stringify(registry.get(created2.sessionId)));

  await bridge.invoke('discardBlankSession', { sessionId: created2.sessionId });
  ok('discard archives without forgetting the record', host.archived.has(created2.sessionId) && registry.get(created2.sessionId) !== null, JSON.stringify(registry.get(created2.sessionId)));
}

console.log('\nThe DSH blank host reads blankness, facts and the workspace from the harness');
{
  const { realpath: fsRealpath } = await import('node:fs/promises');
  const workspacePath = await fsRealpath(ROOT);
  const calls = { create: [], rename: [], model: [], permission: [], archive: [] };
  const session = { header: { meta: { cwd: workspacePath } }, displayTitle: null };
  const agent = { session, model: { current: () => ({ provider: 'p', model: 'm' }) } };
  let permissionPreset = 'danger-full-access';
  const services = {
    workspaceRegistry: {
      list: () => [{ id: 'ws-root', path: workspacePath }],
      archiveSession: async (sessionId) => { calls.archive.push(sessionId); },
    },
    sessionTitle: { get: () => ({ title: 'Host title' }) },
    agentPresets: { presetForSession: () => 'claude' },
    permissionPresets: {
      current: () => permissionPreset,
      set: (_session, preset) => { permissionPreset = preset; calls.permission.push(preset); },
    },
  };
  const ctx = {
    get: (name) => services[name],
    agents: { get: () => agent, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0 }) },
    sessionController: {
      create: async (request) => { calls.create.push(request); return { sessionId: 'session-host' }; },
      rename: async (request) => { calls.rename.push(request); },
      selectModel: async (request) => { calls.model.push(request); },
      resolveAgent: async () => ({ agent }),
    },
    approval: { setPolicy: noop },
  };
  const host = createDshBlankHost({ ctx });
  const workspace = await host.resolveWorkspace(workspacePath);
  ok('the host resolves a registered workspace through realpath', workspace?.workspaceId === 'ws-root', JSON.stringify(workspace));
  const facts = await host.sessionFacts('session-live');
  ok('a session with no started turn is blank', facts?.blank === true, JSON.stringify(facts));
  ok('facts carry the session title, preset, model and permission', facts?.title === 'Host title' && facts?.provider === 'claude' && facts?.model === 'p/m' && facts?.permissionMode === 'allow' && facts?.workspaceId === 'ws-root', JSON.stringify(facts));
  await host.createSession({ workspaceId: 'ws-root', sessionId: 'session-live', agentPreset: 'claude' });
  ok('create passes workspaceId, the reused session and the preset', calls.create[0]?.workspaceId === 'ws-root' && calls.create[0]?.sessionId === 'session-live' && calls.create[0]?.agentPreset === 'claude' && calls.create[0]?.cwd === undefined, JSON.stringify(calls.create[0]));
  await host.renameSession('session-live', 'New title');
  ok('rename goes through sessionController.rename', calls.rename[0]?.sessionId === 'session-live' && calls.rename[0]?.title === 'New title', JSON.stringify(calls.rename[0]));
  await host.setModel('session-live', 'p/m');
  ok('setModel splits the provider route', calls.model[0]?.provider === 'p' && calls.model[0]?.model === 'm', JSON.stringify(calls.model[0]));
  permissionPreset = 'auto';
  await host.setPermissionMode('session-live', 'allow');
  await host.setPermissionMode('session-live', 'auto');
  await host.setPermissionMode('session-live', 'ask');
  ok(
    'setPermissionMode maps every canvas mode onto its DSH preset',
    calls.permission.join(',') === 'danger-full-access,auto,workspace-write',
    JSON.stringify(calls.permission),
  );
  permissionPreset = 'workspace-write';
  const askFacts = await host.sessionFacts('session-live');
  ok('workspace-write reads back as the canvas ask mode', askFacts?.permissionMode === 'ask', JSON.stringify(askFacts));
  services.permissionPresets.names = ['danger-full-access', 'workspace-write'];
  const unavailable = await rejectsWith(host.setPermissionMode('session-live', 'auto'), (error) => error?.code === 'unsupported');
  ok('a mode whose preset this host does not have is unsupported, not silent', Boolean(unavailable) && !unavailable.unexpected, JSON.stringify(unavailable));
  services.agentPresets.presetForSession = () => null;
  session.header.agentPreset = 'stale';
  const noPreset = await host.sessionFacts('session-live');
  ok('a missing preset projection is null, never the creation-time header', noPreset?.provider === null, JSON.stringify(noPreset));
  await host.archiveSession('session-live');
  ok('archive goes through the workspace registry', calls.archive[0] === 'session-live', JSON.stringify(calls.archive));
}

console.log('\nModel and permission switching are optional driver capabilities');
{
  const host = fakeBlankHost();
  host.seed('session-switch');
  const driver = createBlankSessionDriver({ host });
  const caps = driver.capabilities();
  ok('a host with both writers declares both switches', caps.modelSwitch === true && caps.permissionSwitch === true, JSON.stringify(caps));

  await driver.setModel('session-switch', 'claude/opus');
  await driver.setPermissionMode('session-switch', 'allow');
  ok(
    'the driver forwards model and permission to the host',
    host.calls.model.at(-1)?.[1] === 'claude/opus' && host.calls.permission.at(-1)?.[1] === 'allow',
    JSON.stringify({ model: host.calls.model, permission: host.calls.permission }),
  );

  const noWriters = { ...fakeBlankHost(), setModel: undefined, setPermissionMode: undefined };
  const readOnlyCaps = createBlankSessionDriver({ host: noWriters }).capabilities();
  ok(
    'a host without the writers declares neither switch',
    readOnlyCaps.modelSwitch === false && readOnlyCaps.permissionSwitch === false,
    JSON.stringify(readOnlyCaps),
  );

  const capableBridge = createCanvasBridge({
    drivers: {
      claude: {
        provider: 'claude',
        capabilities: () => ({ modelSwitch: true, permissionSwitch: true }),
        async setModel(sessionId, model) { host.calls.model.push([sessionId, model]); },
        async setPermissionMode(sessionId, mode) { host.calls.permission.push([sessionId, mode]); },
      },
    },
  });
  await capableBridge.invoke('setModel', { sessionId: 'session-switch', model: 'claude/haiku' });
  await capableBridge.invoke('setPermissionMode', { sessionId: 'session-switch', mode: 'ask' });
  ok(
    'the bridge routes a capable switch to the driver',
    host.calls.model.at(-1)?.[1] === 'claude/haiku' && host.calls.permission.at(-1)?.[1] === 'ask',
    JSON.stringify({ model: host.calls.model, permission: host.calls.permission }),
  );

  const gatedBridge = createCanvasBridge({
    drivers: {
      claude: {
        provider: 'claude',
        capabilities: () => ({}),
        async setModel() { throw new Error('must not run without the capability'); },
        async setPermissionMode() { throw new Error('must not run without the capability'); },
      },
    },
  });
  const model = await rejectsWith(gatedBridge.invoke('setModel', { sessionId: 's', model: 'x' }), (error) => error?.code === 'unsupported');
  const permission = await rejectsWith(gatedBridge.invoke('setPermissionMode', { sessionId: 's', mode: 'ask' }), (error) => error?.code === 'unsupported');
  ok(
    'an undeclared switch is hidden as unsupported even when the method exists',
    Boolean(model) && !model.unexpected && Boolean(permission) && !permission.unexpected,
    JSON.stringify({ model, permission }),
  );
}

console.log('\nThe plugin mounts the registry over ctx.storageDomain');
ok('the plugin injects the storage-domain service', plugin.inject.includes('storageDomain'), JSON.stringify(plugin.inject));
const mountStorage = fakeStorageDomain({});
const mount = standInHost();
mount.ctx.storageDomain = mountStorage;
await plugin.apply(mount.ctx, { whyTools: false, whyPrompt: false, sessionDrivers: {} });
ok('apply opens both registry domains', mountStorage.log.domains.has(SESSIONS_DOMAIN) && mountStorage.log.domains.has(TURNS_DOMAIN), JSON.stringify([...mountStorage.log.domains.keys()]));

console.log('\nCreate carries the host facts it already has into the registry');
const factsRegistry = fakeRegistry();
const factsBridge = createCanvasBridge({
  drivers: { claude: { create: async () => ({ sessionId: 'session-facts', generation: 2, providerSessionId: 'p-facts' }) } },
  registry: factsRegistry,
});
await factsBridge.invoke('create', { provider: 'claude', canvasId: 'canvas-facts' });
const factsRecord = factsRegistry.get('session-facts');
ok('create records the provider session and generation', factsRecord?.generation === 2 && factsRecord?.providerSessionId === 'p-facts' && factsRecord?.homeCanvasId === 'canvas-facts', JSON.stringify(factsRecord));

const degradedStorage = fakeStorageDomain({ [SESSIONS_DOMAIN]: { malformed: true } });
const degraded = await createStorageRegistry({ storageDomain: degradedStorage, logger: quietLogger });
const degradedBridge = createCanvasBridge({ drivers: {}, registry: degraded });
const openedDegraded = await degradedBridge.invoke('openSession', { sessionId: 'session-x' });
ok('the canvas is told unregistered, not missing', openedDegraded.state === 'unregistered' && openedDegraded.homeCanvasId === null, JSON.stringify(openedDegraded));
const homeDegraded = await degradedBridge.invoke('openHomeCanvas', { sessionId: 'session-x' });
ok('openHomeCanvas answers unregistered instead of 404', homeDegraded.state === 'unregistered' && homeDegraded.canvasId === null, JSON.stringify(homeDegraded));
let degradedWrite = null;
try { await degradedBridge.invoke('send', { sessionId: 'session-x', question: 'must not land' }); } catch (error) { degradedWrite = error; }
ok('a mutating action is refused before any driver runs', degradedWrite?.code === 'invalid-state' && degradedWrite?.detail?.reason === 'unregistered', JSON.stringify(degradedWrite && { code: degradedWrite.code, detail: degradedWrite.detail }));
const readableDegraded = createCanvasBridge({
  drivers: { claude: { read: async (id) => ({ sessionId: id, provider: 'claude', status: 'idle' }) } },
  registry: degraded,
});
const degradedRead = await readableDegraded.invoke('read', { sessionId: 'session-x' });
ok('read stays available under a set-aside registry', degradedRead?.provider === 'claude', JSON.stringify(degradedRead));
const degradedFocus = await degradedBridge.invoke('focusFrame', { sessionId: 'session-x' });
ok('focusFrame navigates without treating absence as fact', degradedFocus.frameId === 'session-x', JSON.stringify(degradedFocus));
await degraded.close();

console.log('\nThe model catalog: static aliases, the adapter catalog, live-runtime refresh');
{
  const catalog = createModelCatalog({ provider: 'claude' });
  const seed = await catalog.listModels('claude');
  ok(
    'with no adapter or runtime the catalog is the static alias table',
    seed.provider === 'claude' && seed.models.map((model) => model.id).join(',') === 'sonnet,opus,haiku',
    JSON.stringify(seed),
  );
  ok(
    'every seed entry names its provider route',
    seed.models.every((model) => model.provider === 'claude' && typeof model.name === 'string' && model.name.length > 0),
    JSON.stringify(seed.models),
  );

  const adapterBacked = createModelCatalog({
    provider: 'claude',
    llm: {
      listModels: async (provider) => [
        { provider, id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      ],
    },
  });
  const fromAdapter = await adapterBacked.listModels('claude');
  ok(
    'an adapter catalog wins over the static aliases',
    fromAdapter.models.map((model) => model.id).join(',') === 'claude-sonnet-4-5',
    JSON.stringify(fromAdapter),
  );

  await adapterBacked.refresh('claude', [
    { value: 'sonnet[1m]', displayName: 'Sonnet 1M' },
    { id: 'haiku', name: 'Haiku live' },
  ]);
  const refreshed = await adapterBacked.listModels('claude');
  ok(
    'a live runtime refresh replaces the cached catalog',
    refreshed.models.map((model) => model.id).join(',') === 'sonnet[1m],haiku'
      && refreshed.models[0].name === 'Sonnet 1M',
    JSON.stringify(refreshed),
  );

  const unknown = await createModelCatalog({ provider: 'claude' }).listModels('other');
  ok('an unknown provider route has no model group', unknown.provider === 'other' && unknown.models.length === 0, JSON.stringify(unknown));
}

console.log('\nThe provider route is registered under the preset name exactly once');
{
  const calls = { adapters: [] };
  const llm = {
    listProviders: () => [],
    registerAdapter: (providers, adapter) => {
      calls.adapters.push({ providers: [...providers], adapter });
      return () => {};
    },
  };
  const result = ensureModelRoute({ llm, provider: 'claude' });
  const registration = calls.adapters[0];
  ok(
    'an absent adapter is registered for the preset route',
    result.registered === true && registration?.providers.join(',') === 'claude',
    JSON.stringify({ result, calls: calls.adapters.map((entry) => entry.providers) }),
  );
  ok(
    'the registered adapter preserves the route id in its provider metadata',
    registration?.adapter.providerInfo('claude')?.id === 'claude',
    JSON.stringify(registration?.adapter.providerInfo?.('claude')),
  );
  ok(
    'the registered adapter meets the harness retry-policy contract (DSH >= 0.2.2)',
    typeof registration?.adapter.providerRetryPolicy === 'function'
      && registration.adapter.providerRetryPolicy('claude') === undefined,
    JSON.stringify({ retryPolicy: registration?.adapter.providerRetryPolicy?.('claude') }),
  );
  const models = await registration?.adapter.listModels('claude');
  ok(
    'the registered adapter advertises the static aliases',
    models?.map((model) => model.id).join(',') === 'sonnet,opus,haiku',
    JSON.stringify(models),
  );

  const already = { listProviders: () => [{ id: 'claude', name: 'Claude Code' }], registerAdapter: () => { throw new Error('must not replace'); } };
  const second = ensureModelRoute({ llm: already, provider: 'claude' });
  ok('an existing adapter is never replaced', second.registered === false, JSON.stringify(second));

  // A faithful registry dispatches `listModels` to the adapter it holds. The
  // catalog adapter must not call back into it, or the route recurses.
  const faithful = {
    adapters: [],
    listProviders() { return this.adapters.flatMap((entry) => entry.providers.map((id) => ({ id }))) },
    registerAdapter(providers, adapter) { this.adapters.push({ providers: [...providers], adapter }); return () => {} },
    async listModels(route) {
      const entry = this.adapters.find((candidate) => candidate.providers.includes(route));
      return entry ? entry.adapter.listModels(route) : [];
    },
  };
  ok('the faithful registry accepts the route', ensureModelRoute({ llm: faithful, provider: 'claude' }).registered === true);
  const throughRegistry = await faithful.listModels('claude');
  ok(
    'a registry round-trip terminates at the static aliases',
    throughRegistry.map((model) => model.id).join(',') === 'sonnet,opus,haiku',
    JSON.stringify(throughRegistry.map((model) => model.id)),
  );
  const overRegistry = await createModelCatalog({ provider: 'claude', llm: faithful }).listModels('claude');
  ok(
    'a canvas catalog over the same registry also terminates',
    overRegistry.models.map((model) => model.id).join(',') === 'sonnet,opus,haiku',
    JSON.stringify(overRegistry.models.map((model) => model.id)),
  );
}

console.log('\nA live runtime refreshes the catalog without starting one');
{
  const asked = [];
  const catalog = createModelCatalog({
    provider: 'claude',
    liveRuntimes: () => [
      { sessionId: 'live', runtime: { async supportedModels() { asked.push('claude'); return [{ id: 'live-opus', displayName: 'Live Opus' }]; } } },
    ],
  });
  const live = await catalog.listModels('claude');
  ok(
    'supportedModels replaces the cached group',
    asked.join() === 'claude' && live.models.map((model) => model.id).join(',') === 'live-opus' && live.models[0].name === 'Live Opus',
    JSON.stringify({ asked, live }),
  );
  const other = await catalog.listModels('other');
  ok('a different route is not refreshed from this provider runtime', asked.join() === 'claude' && other.models.length === 0, JSON.stringify({ asked, other }));

  const failing = createModelCatalog({
    provider: 'claude',
    liveRuntimes: () => [{ runtime: { async supportedModels() { throw new Error('no catalog'); } } }],
  });
  const fallback = await failing.listModels('claude');
  ok('a failed live refresh keeps the static table', fallback.models.map((model) => model.id).join(',') === 'sonnet,opus,haiku', JSON.stringify(fallback));
}

console.log('\nThe bridge lists only the current session provider model group');
{
  const asked = [];
  const modelCatalog = {
    async listModels(provider) {
      asked.push(provider);
      return { provider, models: [{ provider, id: `${provider}/sonnet`, name: 'Sonnet' }] };
    },
  };
  const capable = {
    ...fakeDriver(),
    provider: 'claude',
    capabilities() { return { modelSwitch: true }; },
    async listModels() {},
  };
  const bridge = createCanvasBridge({
    drivers: { claude: capable, other: { provider: 'other', capabilities: () => ({}), read: async (id) => ({ sessionId: id, provider: 'other' }) } },
    modelCatalog,
  });
  const named = await bridge.invoke('listModels', { provider: 'claude' });
  ok('an explicit provider selects that group', named.provider === 'claude' && named.models[0]?.id === 'claude/sonnet', JSON.stringify(named));
  ok('the bridge forwards the provider exactly once', asked.join(',') === 'claude', JSON.stringify(asked));

  const created = await bridge.invoke('create', { provider: 'claude', cwd: '/work' });
  const bySession = await bridge.invoke('listModels', { sessionId: created.sessionId });
  ok('a known canvas session derives its provider', bySession.provider === 'claude' && asked.at(-1) === 'claude', JSON.stringify({ bySession, asked }));

  const oneDriver = createCanvasBridge({
    drivers: { claude: capable },
    modelCatalog,
  });
  const sole = await oneDriver.invoke('listModels', {});
  ok('a sole driver supplies the group when the caller names none', sole.provider === 'claude', JSON.stringify(sole));

  let missing = null;
  try { await bridge.invoke('listModels', { sessionId: 'never-seen' }); } catch (error) { missing = error; }
  ok('an unknown session without a named provider is a bad request', missing?.code === 'bad-request', JSON.stringify(missing && { code: missing.code, message: missing.message }));
}

console.log('\nMake-home validates the session and clears a home without touching the session');
{
  const registry = createMemoryRegistry({
    sessions: {
      'session-live': { provider: 'claude', homeCanvasId: 'canvas-a' },
      'session-locked': { provider: 'claude', homeCanvasId: 'canvas-a', lease: 'observed', lockReason: 'another writer' },
      'session-busy': { provider: 'claude', homeCanvasId: 'canvas-a' },
      'session-gone': { provider: 'claude', homeCanvasId: 'canvas-a', tombstone: true },
    },
  });
  const broadcasts = [];
  const bridge = createCanvasBridge({
    drivers: {},
    registry,
    // The running turn is the host's own fact (#30); the canvas never sees it.
    runningOf: (sessionId) => (sessionId === 'session-busy' ? 'turn-1' : null),
    // Every open canvas hears the placement change so its frame follows (#39).
    broadcastHome: (sessionId) => broadcasts.push(sessionId),
  });

  const moved = await bridge.invoke('migrateHome', { sessionId: 'session-live', canvasId: 'canvas-b' });
  ok('an owned session moves its home and reports the previous',
    moved.canvasId === 'canvas-b' && moved.previous === 'canvas-a'
    && registry.get('session-live').homeCanvasId === 'canvas-b',
    JSON.stringify({ moved, record: registry.get('session-live') }));
  ok('a successful migration is broadcast to other canvases',
    broadcasts.includes('session-live'), JSON.stringify(broadcasts));
  const opened = await bridge.invoke('openHomeCanvas', { sessionId: 'session-live' });
  ok('openHomeCanvas follows the migration', opened.canvasId === 'canvas-b', JSON.stringify(opened));

  let locked = null;
  try { await bridge.invoke('migrateHome', { sessionId: 'session-locked', canvasId: 'canvas-b' }); } catch (error) { locked = error; }
  ok('a locked session refuses make-home without moving the home',
    locked?.code === 'lease-conflict' && registry.get('session-locked').homeCanvasId === 'canvas-a',
    JSON.stringify({ code: locked?.code, record: registry.get('session-locked') }));

  let busy = null;
  try { await bridge.invoke('migrateHome', { sessionId: 'session-busy', canvasId: 'canvas-b' }); } catch (error) { busy = error; }
  ok('a running turn refuses make-home without moving the home',
    busy?.code === 'turn-in-progress' && registry.get('session-busy').homeCanvasId === 'canvas-a',
    JSON.stringify({ code: busy?.code, record: registry.get('session-busy') }));

  let gone = null;
  try { await bridge.invoke('migrateHome', { sessionId: 'session-gone', canvasId: 'canvas-b' }); } catch (error) { gone = error; }
  ok('a tombstoned session cannot be made home',
    gone?.code === 'invalid-state' && registry.get('session-gone').homeCanvasId === 'canvas-a',
    JSON.stringify({ code: gone?.code, record: registry.get('session-gone') }));

  const cleared = await bridge.invoke('migrateHome', { sessionId: 'session-live', canvasId: null });
  ok('an explicit null clears the home and the session survives',
    cleared.canvasId === null && cleared.previous === 'canvas-b'
    && registry.get('session-live')?.sessionId === 'session-live'
    && registry.get('session-live').homeCanvasId === null,
    JSON.stringify({ cleared, record: registry.get('session-live') }));
  ok('clearing the home is broadcast too',
    broadcasts.filter((sessionId) => sessionId === 'session-live').length === 2,
    JSON.stringify(broadcasts));

  let missing = null;
  try { await bridge.invoke('migrateHome', { sessionId: 'never-seen', canvasId: 'canvas-b' }); } catch (error) { missing = error; }
  ok('an unknown session is not-found', missing?.code === 'not-found', JSON.stringify(missing && { code: missing.code }));
}

console.log('\nConversion releases the runtime and writes the converted fact');
{
  const registry = createMemoryRegistry({
    sessions: {
      'session-live': { provider: 'claude', homeCanvasId: 'canvas-a' },
      'session-locked': { provider: 'claude', homeCanvasId: 'canvas-a', lease: 'observed', lockReason: 'source-busy' },
      'session-busy': { provider: 'claude', homeCanvasId: 'canvas-a' },
      'session-elsewhere': { provider: 'claude', homeCanvasId: 'canvas-x' },
      'session-gone': { provider: 'claude', homeCanvasId: 'canvas-a', tombstone: true },
    },
  });
  const released = [];
  const broadcasts = [];
  const driver = {
    provider: 'claude',
    capabilities: () => ({}),
    async releaseRuntime(sessionId) { released.push(sessionId); },
    async read(sessionId) { return { sessionId, provider: 'claude' }; },
  };
  const bridge = createCanvasBridge({
    drivers: { claude: driver },
    registry,
    runningOf: (sessionId) => (sessionId === 'session-busy' ? 'turn-1' : null),
    broadcastHome: (sessionId) => broadcasts.push(sessionId),
  });

  const converted = await bridge.invoke('convertSession', { sessionId: 'session-live', canvasId: 'canvas-a' });
  ok('conversion returns the fact, a released home and an observed lease',
    converted.converted?.canvasId === 'canvas-a' && converted.homeCanvasId === null
    && converted.lease === 'observed' && converted.reused === false,
    JSON.stringify(converted));
  ok('the runtime of the converted source is released',
    released.includes('session-live'), JSON.stringify(released));
  ok('the record is home-less, observed and converted',
    registry.get('session-live').homeCanvasId === null
    && registry.get('session-live').lease === 'observed'
    && registry.get('session-live').converted?.canvasId === 'canvas-a',
    JSON.stringify(registry.get('session-live')));
  ok('the registry reads the state as converted and other canvases are told',
    registry.stateOf('session-live') === 'converted' && broadcasts.includes('session-live'),
    JSON.stringify({ state: registry.stateOf('session-live'), broadcasts }));
  const again = await bridge.invoke('convertSession', { sessionId: 'session-live', canvasId: 'canvas-b' });
  ok('repeating the conversion is idempotent and never releases twice',
    again.reused === true && again.converted?.canvasId === 'canvas-a'
    && released.filter((sessionId) => sessionId === 'session-live').length === 1,
    JSON.stringify({ again, released }));

  const locked = await bridge.invoke('convertSession', { sessionId: 'session-locked', canvasId: 'canvas-a' });
  ok('a locked source converts and the lock fact is replaced by conversion',
    locked.lease === 'observed' && registry.get('session-locked').lockReason === null
    && registry.get('session-locked').converted?.canvasId === 'canvas-a',
    JSON.stringify({ locked, record: registry.get('session-locked') }));

  let foreign = null;
  try { await bridge.invoke('convertSession', { sessionId: 'session-elsewhere', canvasId: 'canvas-a' }); } catch (error) { foreign = error; }
  ok('a canvas that does not own the session cannot convert it',
    foreign?.code === 'invalid-state' && foreign?.detail?.reason === 'not-home'
    && registry.get('session-elsewhere').converted == null
    && registry.get('session-elsewhere').homeCanvasId === 'canvas-x',
    JSON.stringify({ code: foreign?.code, reason: foreign?.detail?.reason, record: registry.get('session-elsewhere') }));

  let busy = null;
  try { await bridge.invoke('convertSession', { sessionId: 'session-busy', canvasId: 'canvas-a' }); } catch (error) { busy = error; }
  ok('a running turn refuses conversion and writes nothing',
    busy?.code === 'turn-in-progress' && registry.get('session-busy').converted == null
    && registry.get('session-busy').homeCanvasId === 'canvas-a',
    JSON.stringify({ code: busy?.code, record: registry.get('session-busy') }));

  let gone = null;
  try { await bridge.invoke('convertSession', { sessionId: 'session-gone', canvasId: 'canvas-a' }); } catch (error) { gone = error; }
  ok('a tombstoned source cannot be converted',
    gone?.code === 'invalid-state' && gone?.detail?.reason === 'not-live'
    && registry.get('session-gone').converted == null,
    JSON.stringify({ code: gone?.code, record: registry.get('session-gone') }));

  let missing = null;
  try { await bridge.invoke('convertSession', { sessionId: 'never-seen', canvasId: 'canvas-a' }); } catch (error) { missing = error; }
  ok('an unknown session cannot be converted', missing?.code === 'not-found', JSON.stringify(missing && { code: missing.code }));

  let naked = null;
  try { await bridge.invoke('convertSession', { sessionId: 'session-live' }); } catch (error) { naked = error; }
  ok('conversion names the canvas it came from', naked?.code === 'bad-request', JSON.stringify(naked && { code: naked.code }));
}

console.log('\nDeleting a canvas clears homes, not sessions');
{
  const registry = createMemoryRegistry({
    sessions: {
      'session-one': { provider: 'claude', homeCanvasId: 'canvas-doomed' },
      'session-two': { provider: 'claude', homeCanvasId: 'canvas-doomed' },
      'session-three': { provider: 'claude', homeCanvasId: 'canvas-safe' },
    },
  });
  const broadcasts = [];
  const bridge = createCanvasBridge({
    drivers: {},
    registry,
    broadcastHome: (sessionId) => broadcasts.push(sessionId),
  });
  const answer = await bridge.invoke('releaseCanvas', { canvasId: 'canvas-doomed' });
  ok('releaseCanvas reports the sessions it unbound',
    Array.isArray(answer.unbound) && answer.unbound.length === 2
    && answer.unbound.includes('session-one') && answer.unbound.includes('session-two'),
    JSON.stringify(answer));
  ok('the deleted canvas no longer homes any session',
    registry.sessionsOnCanvas('canvas-doomed').length === 0,
    JSON.stringify(registry.sessionsOnCanvas('canvas-doomed')));
  ok('the sessions survive with no home',
    registry.get('session-one')?.sessionId === 'session-one'
    && registry.get('session-one').homeCanvasId === null
    && registry.get('session-two').homeCanvasId === null,
    JSON.stringify([registry.get('session-one'), registry.get('session-two')]));
  ok('deleting a canvas broadcasts each cleared home',
    ['session-one', 'session-two'].every((id) => broadcasts.includes(id))
    && !broadcasts.includes('session-three'),
    JSON.stringify(broadcasts));
  ok('another canvas keeps its homes',
    registry.get('session-three').homeCanvasId === 'canvas-safe',
    JSON.stringify(registry.get('session-three')));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
