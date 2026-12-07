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
  ok('openSession returns the session and its home', r.status === 200 && result(r).sessionId === sessionId && result(r).homeCanvasId === null, JSON.stringify(r.body));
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
  r = await call('POST', '/open-session', { sessionId: 'never-seen' });
  ok('openSession on an unknown session answers 404', r.status === 404 && code(r) === 'not-found', JSON.stringify(r.body));

  console.log('\nEvery action has a route; the unimplemented ones say unsupported');
  const unimplemented = [
    ['previewRewind', 'POST', `/sessions/${sessionId}/rewind/preview`, { turnId }],
    ['applyRewind', 'POST', `/sessions/${sessionId}/rewind/apply`, { turnId }],
    ['reconfigureBlankSession', 'POST', `/sessions/${sessionId}/blank/reconfigure`, { cwd: '/elsewhere' }],
    ['discardBlankSession', 'DELETE', `/sessions/${sessionId}/blank`, undefined],
    ['dispatchSubagent', 'POST', `/sessions/${sessionId}/subagent`, { sourceBranchNodeId: 'node-1' }],
    ['importSession', 'POST', '/imports', { provider: 'claude', providerSessionId: 'p-1', cwd: '/work' }],
    ['setModel', 'PATCH', `/sessions/${sessionId}/model`, { model: 'sonnet' }],
    ['setPermissionMode', 'PATCH', `/sessions/${sessionId}/permission`, { mode: 'default' }],
    ['acquireLease', 'POST', `/sessions/${sessionId}/lease`, { lease: 'owned' }],
    ['discoverSources', 'GET', '/sources', undefined],
    ['scanExternalSessions', 'GET', '/imports/scan', undefined],
    ['importGeneration', 'POST', '/imports/p-1/generation', { generation: 2 }],
    ['recheckAndTakeOver', 'POST', '/imports/p-1/recheck', {}],
    ['bindToCanvas', 'POST', `/sessions/${sessionId}/bind`, { canvasId: 'canvas-a' }],
    ['registerWorkspace', 'POST', '/workspaces/register', { path: '/work' }],
    ['pickDirectory', 'POST', '/pick-directory', {}],
    ['answerApproval', 'POST', '/approvals/approval-1', { decision: 'allow' }],
    ['listModels', 'GET', '/models', undefined],
    ['generateCanvas', 'POST', '/generate', { prompt: 'hi' }],
  ];
  for (const [action, method, path, body] of unimplemented) {
    const res = await call(method, path, body);
    ok(`${action}: 501 unsupported names the action`, res.status === 501 && code(res) === 'unsupported' && res.body.error.detail?.action === action, `${res.status} ${JSON.stringify(res.body)}`);
  }
  const all = ['create', 'read', 'events', 'send', 'cancelTurn', 'fork', 'previewRewind', 'applyRewind',
    'reconfigureBlankSession', 'discardBlankSession', 'dispatchSubagent', 'importSession', 'releaseRuntime',
    'setModel', 'setPermissionMode', 'acquireLease', 'discoverSources', 'subscribe', 'scanExternalSessions',
    'importGeneration', 'recheckAndTakeOver', 'bindToCanvas', 'openSession', 'openHomeCanvas', 'migrateHome',
    'focusFrame', 'registerWorkspace', 'pickDirectory', 'releaseCanvas', 'answerApproval', 'listModels', 'generateCanvas'];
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
