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
  r = await call('POST', '/open-session', { sessionId: 'never-seen' });
  ok('openSession on an unknown session reports unregistered, not a provider snapshot', r.status === 200 && result(r).state === 'unregistered' && result(r).homeCanvasId === null, JSON.stringify(r.body));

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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
