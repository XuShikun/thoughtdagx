#!/usr/bin/env node
// Seam S1 (#39): one home canvas, read-only links and the single writing tab.
//
// The host half is covered by scripts/test-canvas-bridge.mjs and
// scripts/test-canvas-projection-host.mjs. This file proves the canvas side:
//   - only the home canvas may stage, send, fork, redo or switch config;
//   - a link still shows every frame/turn and can be moved, collapsed and
//     referenced, and unbinding a link never touches the session's home;
//   - "make home" is refused while locked, running or carrying a pending turn;
//   - a second tab is read-only until it explicitly takes the canvas over;
//   - an unreachable host degrades content to read-only while the layout
//     remains usable (ADR 0005).
//
// Run: node scripts/test-canvas-home.mjs
import { mkdtempSync, rmSync } from 'node:fs';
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-home-'));
const bundle = join(tmp, 'client.mjs');

let SessionCanvas, SessionError, canvasDocumentKey, LOCATE_HIGHLIGHT_MS;

try {
  await build({
    stdin: {
      contents: `
        export * from './lib/unified/contract';
        export * from './lib/unified/projection';
        export * from './lib/unified/canvas-document';
        export * from './lib/unified/session-canvas';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  });
  const mod = await import(pathToFileURL(bundle).href);
  ({ SessionCanvas, SessionError, canvasDocumentKey, LOCATE_HIGHLIGHT_MS } = mod);

  console.log('The home canvas owns the write actions');
  {
    const host = fakeHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1'),
        completed('turn-2', 2, 'q2', 'a2'),
      ], { homeCanvasId: 'canvas-home' }),
    });
    const home = await openCanvas(host, 'canvas-home', ['s1']);
    const frame = frameOf(home, 's1');
    ok('the home canvas is writable', frame.homeState === 'home' && frame.canSend === true && frame.showComposer === true,
      JSON.stringify({ homeState: frame.homeState, canSend: frame.canSend }));
    ok('its completed turns can branch and redo',
      turnOf(home, 's1', 'turn-2').canBranch === true && turnOf(home, 's1', 'turn-2').canRedo === true,
      JSON.stringify(turnOf(home, 's1', 'turn-2')));
    ok('its model and permission switches stay available',
      frame.canSwitchModel === true && frame.canSwitchPermission === true,
      JSON.stringify({ model: frame.canSwitchModel, permission: frame.canSwitchPermission }));
    ok('opening the home canvas never asks the host to move anything',
      host.calls.migrateHome.length === 0, JSON.stringify(host.calls.migrateHome));
    await home.unbind('s1');
    ok('unbinding the home frame clears the session home explicitly',
      host.calls.migrateHome.length === 1
      && host.calls.migrateHome[0][0] === 's1'
      && host.calls.migrateHome[0][1] === null,
      JSON.stringify(host.calls.migrateHome));
    ok('the session itself survives the unbind',
      host.sessions.has('s1'), JSON.stringify([...host.sessions.keys()]));
    home.dispose();
    await tick();
  }

  console.log('\nA read-only link can still read, move, collapse and reference');
  {
    const host = fakeHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1'),
        completed('turn-2', 2, 'q2', 'a2'),
      ], { homeCanvasId: 'canvas-home' }),
      s2: snapshot('s2', [completed('turn-1', 1, 'other', 'answer')], { homeCanvasId: 'canvas-home' }),
    });
    const link = await openCanvas(host, 'canvas-other', ['s1', 's2']);
    const frame = frameOf(link, 's1');
    ok('the link names its home canvas', frame.homeState === 'link' && frame.homeCanvasId === 'canvas-home',
      JSON.stringify({ state: frame.homeState, home: frame.homeCanvasId }));
    ok('the full turn chain is still readable',
      link.nodes().filter((node) => node.data.stepKind === 'session-turn' && node.data.sessionId === 's1').length === 2,
      JSON.stringify(link.nodes().map((node) => node.id)));
    ok('the link cannot send and says why',
      frame.canSend === false && frame.sendDisabledReason === 'read-only-link' && frame.showComposer === false,
      JSON.stringify({ canSend: frame.canSend, reason: frame.sendDisabledReason, composer: frame.showComposer }));
    ok('a turn on the link cannot branch or redo',
      turnOf(link, 's1', 'turn-2').canBranch === false
      && turnOf(link, 's1', 'turn-2').canRedo === false
      && turnOf(link, 's1', 'turn-2').redoDisabledReason === 'read-only-link',
      JSON.stringify(turnOf(link, 's1', 'turn-2')));
    ok('the link cannot switch model, permission or blank config',
      frame.canSwitchModel === false && frame.canSwitchPermission === false && frame.canConfigure === false,
      JSON.stringify({ model: frame.canSwitchModel, permission: frame.canSwitchPermission, config: frame.canConfigure }));
    ok('typing cannot create a pending turn on the link',
      link.composeTurn('s1') === undefined && frame.pendingCount === 0,
      JSON.stringify({ composed: link.composeTurn('s1'), pending: frame.pendingCount }));
    ok('the link can be collapsed',
      (() => { link.setCollapsed('s1', true); return frameOf(link, 's1').collapsed === true; })(),
      JSON.stringify(frameOf(link, 's1')));
    const before = frameOf(link, 's1').homeCanvasId;
    link.applyChanges([]);
    ok('collapsing and arranging never changes the session home',
      frameOf(link, 's1').homeCanvasId === before, JSON.stringify(frameOf(link, 's1').homeCanvasId));
    ok('reference resolution still works from a link',
      Array.isArray(link.referenceSourcesInto([`session-turn:s2:turn-1`])),
      JSON.stringify(link.referenceSourcesInto([`session-turn:s2:turn-1`])));
    ok('no write reached the host from the link',
      host.calls.send.length === 0 && host.calls.fork.length === 0 && host.calls.migrateHome.length === 0,
      JSON.stringify(host.calls));
    await link.unbind('s1');
    ok('unbinding a link removes only the local frame',
      frameOf(link, 's1') === undefined && host.sessions.get('s1').homeCanvasId === 'canvas-home',
      JSON.stringify({ frames: link.frames().map((f) => f.sessionId), home: host.sessions.get('s1').homeCanvasId }));
    ok('unbinding a link never calls migrateHome', host.calls.migrateHome.length === 0, JSON.stringify(host.calls.migrateHome));
    link.dispose();
    await tick();
  }

  console.log('\nA home migration is broadcast to every open canvas');
  {
    const host = fakeHost({
      s1: snapshot('s1', [completed('turn-1', 1, 'q1', 'a1')], { homeCanvasId: 'canvas-a' }),
    });
    const canvas = await openCanvas(host, 'canvas-b', ['s1']);
    ok('the frame starts as a read-only link', frameOf(canvas, 's1').homeState === 'link',
      JSON.stringify(frameOf(canvas, 's1').homeState));
    // Another canvas made itself home; the host broadcasts a refresh signal.
    await tick();
    host.sessions.get('s1').homeCanvasId = 'canvas-b';
    host.pushHome();
    ok('the broadcast turns the link into the home canvas',
      await waitFor(() => frameOf(canvas, 's1').homeState === 'home'),
      JSON.stringify({ state: frameOf(canvas, 's1').homeState, writable: canvas.writable }));
    ok('the new home can write without a reload', frameOf(canvas, 's1').canSend === true,
      JSON.stringify(frameOf(canvas, 's1')));
    canvas.dispose();
    await tick();
  }

  console.log('\nA link cannot inject into a session it does not own');
  {
    const host = fakeHost({
      s1: snapshot('s1', [], { homeCanvasId: 'canvas-home' }),
    });
    async function withPending(canvasId) {
      const storage = memoryStorage();
      await storage.set(canvasDocumentKey(canvasId), {
        schemaVersion: 1,
        canvasId,
        frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
        turns: [],
        pendingTurns: [{
          nodeId: 'session-turn:s1:pending-1', frameId: 'session-frame:s1', sessionId: 's1',
          turnId: 'pending-1', index: 1, question: 'draft', position: { x: 0, y: 44 },
        }],
      });
      const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId });
      await canvas.load();
      return canvas;
    }
    const link = await withPending('canvas-link-inject');
    const refused = link.connectNodes('project-node', 'session-turn:s1:pending-1');
    ok('drawing an injection into a link is refused',
      refused.ok === false && refused.reason === 'read-only-link', JSON.stringify(refused));
    link.dispose();

    const home = await withPending('canvas-home');
    const allowed = home.connectNodes('project-node', 'session-turn:s1:pending-1');
    ok('the home canvas may draw the same injection', allowed.ok === true, JSON.stringify(allowed));
    home.dispose();
    await tick();
  }

  console.log('\nA session without a home is writable only after an explicit "make home"');
  {
    const host = fakeHost({
      s1: snapshot('s1', [completed('turn-1', 1, 'q1', 'a1')], { homeCanvasId: null }),
    });
    const canvas = await openCanvas(host, 'canvas-new', ['s1']);
    const frame = frameOf(canvas, 's1');
    ok('the frameless session is read-only and says it has no home',
      frame.homeState === 'none' && frame.canSend === false && frame.sendDisabledReason === 'no-home',
      JSON.stringify({ state: frame.homeState, canSend: frame.canSend, reason: frame.sendDisabledReason }));
    ok('make-home is offered', frame.canMakeHome === true && frame.makeHomeDisabledReason === undefined,
      JSON.stringify({ can: frame.canMakeHome, reason: frame.makeHomeDisabledReason }));
    await canvas.makeHome('s1');
    ok('make-home names this canvas and reports the old home',
      host.calls.migrateHome.length === 1 && host.calls.migrateHome[0][1] === 'canvas-new',
      JSON.stringify(host.calls.migrateHome));
    const after = frameOf(canvas, 's1');
    ok('the frame becomes the home and can write',
      after.homeState === 'home' && after.canSend === true && after.showComposer === true,
      JSON.stringify({ state: after.homeState, canSend: after.canSend }));
    canvas.dispose();
    await tick();
  }

  console.log('\nMake-home refuses locked, running and pending sessions');
  {
    const locked = fakeHost({ s1: snapshot('s1', [], { homeCanvasId: null, lease: 'observed' }) });
    const a = await openCanvas(locked, 'canvas-a', ['s1']);
    ok('a locked session refuses make-home',
      frameOf(a, 's1').canMakeHome === false && frameOf(a, 's1').makeHomeDisabledReason === 'lease-conflict',
      JSON.stringify(frameOf(a, 's1')));
    a.dispose();

    const running = fakeHost({
      s1: snapshot('s1', [{ turnId: 'turn-1', index: 1, status: 'running', question: 'busy' }], { homeCanvasId: null }),
    });
    const b = await openCanvas(running, 'canvas-b', ['s1']);
    ok('a running turn refuses make-home',
      frameOf(b, 's1').canMakeHome === false && frameOf(b, 's1').makeHomeDisabledReason === 'running',
      JSON.stringify(frameOf(b, 's1')));
    b.dispose();

    const pending = fakeHost({
      s1: snapshot('s1', [], { homeCanvasId: null }),
    });
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-pending'), {
      schemaVersion: 1,
      canvasId: 'canvas-pending',
      frames: [{ frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [],
      pendingTurns: [{
        nodeId: 'session-turn:s1:pending-1', frameId: 'session-frame:s1', sessionId: 's1',
        turnId: 'pending-1', index: 1, question: 'draft', position: { x: 0, y: 44 },
      }],
    });
    const c = new SessionCanvas({ provider: pending.provider, storage, canvasId: 'canvas-pending' });
    await c.load();
    ok('an unsent pending turn refuses make-home',
      frameOf(c, 's1').canMakeHome === false && frameOf(c, 's1').makeHomeDisabledReason === 'pending',
      JSON.stringify(frameOf(c, 's1')));
    ok('the refused make-home never reached the host', pending.calls.migrateHome.length === 0,
      JSON.stringify(pending.calls.migrateHome));
    c.dispose();
    await tick();
  }

  console.log('\nA second tab is read-only until it explicitly takes over');
  {
    const locks = fakeLocks();
    const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: { locks }, configurable: true, writable: true,
    });
    try {
      const host = fakeHost({
        s1: snapshot('s1', [completed('turn-1', 1, 'q1', 'a1')], { homeCanvasId: 'canvas-tab' }),
      });
      const storage = memoryStorage();
      await storage.set(canvasDocumentKey('canvas-tab'), {
        schemaVersion: 1,
        canvasId: 'canvas-tab',
        frames: [{
          frameId: 'session-frame:s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false,
        }],
        turns: [],
      });
      const first = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-tab' });
      await first.load();
      const second = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-tab' });
      await second.load();
      ok('the first tab holds the writer lock', first.writable === true && first.readOnlyReason === null,
        JSON.stringify({ writable: first.writable, reason: first.readOnlyReason }));
      ok('the second tab is read-only and names the tab conflict',
        second.writable === false && second.readOnlyReason === 'tab',
        JSON.stringify({ writable: second.writable, reason: second.readOnlyReason }));
      ok('the second tab cannot write a session',
        frameOf(second, 's1').canSend === false,
        JSON.stringify(frameOf(second, 's1')));
      const taken = await second.takeOver();
      await tick();
      ok('an explicit take-over steals the lock while the first tab is still open',
        taken === true && second.writable === true && frameOf(second, 's1').canSend === true,
        JSON.stringify({ taken, writable: second.writable }));
      ok('the previous tab is told it is now read-only',
        first.writable === false && first.readOnlyReason === 'tab',
        JSON.stringify({ writable: first.writable, reason: first.readOnlyReason }));
      ok('the previous tab cannot write a session',
        frameOf(first, 's1').canSend === false,
        JSON.stringify(frameOf(first, 's1')));
      first.dispose();
      second.dispose();
      await tick();
    } finally {
      if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
      else delete globalThis.navigator;
    }
  }

  console.log('\nSidebar binding reuses the session and locate highlights it (#43)');
  {
    const host = fakeHost({
      s1: snapshot('s1', [completed('turn-1', 1, 'q1', 'a1')], { homeCanvasId: null }),
    });
    const canvas = await openCanvas(host, 'canvas-attach', []);
    const framesOf = () => canvas.frames().filter((frame) => frame.sessionId === 's1');
    const bound = await canvas.bindSession('s1', { provider: 'claude' });
    ok('binding reuses the existing DSH session id',
      bound.sessionId === 's1' && host.calls.bind.length === 1, JSON.stringify(bound));
    ok('binding forwards the row provider instead of inventing one',
      host.calls.bind[0][2] === 'claude' && host.sessions.get('s1').provider === 'claude',
      JSON.stringify(host.calls.bind[0]));
    ok('binding never creates a session and never sends a seed',
      host.calls.send.length === 0 && host.calls.fork.length === 0
      && host.sessions.get('s1').turns.length === 1,
      JSON.stringify({ sends: host.calls.send.length, turns: host.sessions.get('s1').turns.length }));
    ok('the binding makes this canvas the session home',
      host.calls.bind[0][1] === 'canvas-attach' && host.sessions.get('s1').homeCanvasId === 'canvas-attach',
      JSON.stringify({ call: host.calls.bind[0], home: host.sessions.get('s1').homeCanvasId }));
    ok('binding places exactly one frame', framesOf().length === 1, JSON.stringify(framesOf().map((f) => f.frameId)));

    const again = await canvas.bindSession('s1');
    ok('a repeat bind is idempotent and opens the existing home',
      again.reused === true && again.homeCanvasId === 'canvas-attach' && framesOf().length === 1,
      JSON.stringify({ again, frames: framesOf().length }));

    canvas.locate('s1');
    ok('locate marks the frame for the highlight window',
      frameOf(canvas, 's1').located === true && canvas.isLocated('s1') === true,
      JSON.stringify(frameOf(canvas, 's1')));
    canvas.locate('s1', 20);
    await new Promise((resolve) => setTimeout(resolve, 40));
    ok('the highlight ends after its window',
      frameOf(canvas, 's1').located === false && canvas.isLocated('s1') === false,
      JSON.stringify(frameOf(canvas, 's1')));
    ok('the default window is roughly two seconds (1.5–2.5s tolerance)',
      LOCATE_HIGHLIGHT_MS >= 1500 && LOCATE_HIGHLIGHT_MS <= 2500,
      String(LOCATE_HIGHLIGHT_MS));

    // the same session already homed elsewhere: attach follows that home
    const other = fakeHost({
      s2: snapshot('s2', [], { homeCanvasId: 'canvas-home' }),
    });
    const follower = await openCanvas(other, 'canvas-link', []);
    const elsewhere = await follower.bindSession('s2');
    ok('a session homed on another canvas is returned for the caller to follow',
      elsewhere.homeCanvasId === 'canvas-home' && elsewhere.reused === true
      && follower.frames().every((frame) => frame.sessionId !== 's2'),
      JSON.stringify({ elsewhere, frames: follower.frames() }));

    // an explicit home migration is the missing-home exit
    const adoptHost = fakeHost({ s3: snapshot('s3', [], { homeCanvasId: 'canvas-gone' }) });
    const adopter = await openCanvas(adoptHost, 'canvas-here', []);
    await adopter.migrateHome('s3');
    ok('migrateHome explicitly moves the home and places the frame',
      adoptHost.calls.migrateHome.length === 1
      && adoptHost.calls.migrateHome[0][1] === 'canvas-here'
      && adopter.frames().some((frame) => frame.sessionId === 's3'),
      JSON.stringify({ calls: adoptHost.calls.migrateHome, frames: adopter.frames() }));

    canvas.dispose();
    follower.dispose();
    adopter.dispose();
    await tick();
  }

  console.log('\nAn unreachable host degrades content, not the layout');
  {
    const host = fakeHost({
      s1: snapshot('s1', [completed('turn-1', 1, 'q1', 'a1')], { homeCanvasId: 'canvas-down' }),
    });
    host.unreachable = true;
    const canvas = await openCanvas(host, 'canvas-down', ['s1']);
    const frame = frameOf(canvas, 's1');
    ok('the frame reports the host as unreachable', frame.status === 'unavailable', JSON.stringify(frame.status));
    ok('content writes are disabled with a lifecycle reason',
      frame.canSend === false && frame.sendDisabledReason === 'lifecycle' && frame.canConfigure === false,
      JSON.stringify({ canSend: frame.canSend, reason: frame.sendDisabledReason }));
    ok('the layout itself stays writable so the canvas can still be arranged',
      canvas.writable === true && canvas.readOnlyReason === null,
      JSON.stringify({ writable: canvas.writable, reason: canvas.readOnlyReason }));
    canvas.setCollapsed('s1', true);
    ok('collapse still works while the host is down', frameOf(canvas, 's1').collapsed === true,
      JSON.stringify(frameOf(canvas, 's1')));
    canvas.dispose();
    await tick();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

// ── helpers ────────────────────────────────────────────────────────────────

function completed(turnId, index, question, answer) {
  return {
    turnId, index, status: 'completed', question, answer,
    anchor: { rewind: `rewind-${turnId}`, fork: `fork-${turnId}`, checkpointOwner: 'child-native' },
  };
}

function snapshot(sessionId, turns, overrides = {}) {
  return {
    sessionId,
    provider: 'claude',
    title: sessionId,
    lease: 'owned',
    link: 'linked',
    status: turns.some((turn) => turn.status === 'running') ? 'running' : 'idle',
    cursor: turns.length * 10,
    capabilities: {
      forkAnchors: true,
      rewindFiles: true,
      modelSwitch: true,
      permissionSwitch: true,
      blankReconfigure: true,
    },
    turns,
    homeCanvasId: 'canvas-home',
    ...overrides,
  };
}

function fakeHost(initial) {
  const sessions = new Map(Object.entries(initial).map(([id, value]) => [id, structuredClone(value)]));
  const calls = {
    send: [], fork: [], migrateHome: [], model: [], permission: [], cancel: [], releaseRuntime: [],
    bind: [],
  };
  const waiting = [];
  const provider = {
    provider: 'claude',
    capabilities: () => ({}),
    async read(sessionId) {
      if (host.unreachable) throw new SessionError('internal', 'the host is unreachable');
      const session = sessions.get(sessionId);
      if (!session) throw new SessionError('not-found', `no session ${sessionId}`);
      return structuredClone(session);
    },
    // The stream stays open so the host can broadcast a home change (#39).
    async *events() {
      for (;;) {
        yield await new Promise((resolve) => waiting.push(resolve));
      }
    },
    async send(sessionId, input) {
      calls.send.push({ sessionId, input });
      return { turnId: 'turn-new' };
    },
    async fork(sessionId, cut, input) {
      calls.fork.push({ sessionId, cut, input });
      return { sessionId: 'child', link: 'linked' };
    },
    async previewRedo() {
      return { turnId: 'turn-1', token: 'redo-token', files: ['a.ts'], skipped: [], writer: 'clear' };
    },
    async redo() {
      return { status: 'complete', turnId: 'turn-1', childSessionId: 'child', cutIndex: 1, files: ['a.ts'], skipped: [] };
    },
    // Sidebar binding (#43): home/link only — no provider transcript access.
    async bindToCanvas(sessionId, canvasId, provider = null) {
      calls.bind.push([sessionId, canvasId, provider]);
      const session = sessions.get(sessionId);
      if (!session) throw new SessionError('not-found', `no session ${sessionId}`);
      const home = session.homeCanvasId ?? null;
      if (home !== null) return { sessionId, canvasId: home, homeCanvasId: home, reused: true };
      session.homeCanvasId = canvasId;
      if (provider) session.provider = provider;
      return { sessionId, canvasId, homeCanvasId: canvasId, reused: false };
    },
    async migrateHome(sessionId, canvasId) {
      calls.migrateHome.push([sessionId, canvasId]);
      const session = sessions.get(sessionId);
      const previous = session?.homeCanvasId ?? null;
      if (session) session.homeCanvasId = canvasId;
      return { sessionId, canvasId, previous };
    },
    async releaseCanvas(canvasId) {
      return { canvasId, released: [], unbound: [] };
    },
    async setModel(sessionId, model) { calls.model.push({ sessionId, model }); },
    async setPermissionMode(sessionId, mode) { calls.permission.push({ sessionId, mode }); },
    async cancelTurn(sessionId, turnId) { calls.cancel.push({ sessionId, turnId }); },
    async releaseRuntime(sessionId) { calls.releaseRuntime.push(sessionId); },
  };
  const host = {
    provider,
    sessions,
    calls,
    unreachable: false,
    /** Broadcast a placement change; read() carries the new fact. */
    pushHome() {
      for (const resolve of waiting.splice(0)) resolve({ type: 'home' });
    },
  };
  return host;
}

async function openCanvas(host, canvasId, sessionIds) {
  const storage = memoryStorage();
  await storage.set(canvasDocumentKey(canvasId), {
    schemaVersion: 1,
    canvasId,
    frames: sessionIds.map((sessionId, index) => ({
      frameId: `session-frame:${sessionId}`,
      sessionId,
      position: { x: index * 520, y: 0 },
      collapsed: false,
    })),
    turns: [],
  });
  const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId });
  await canvas.load();
  return canvas;
}

function frameOf(canvas, sessionId) {
  return canvas.nodes().find(
    (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === sessionId,
  )?.data;
}

function turnOf(canvas, sessionId, turnId) {
  return canvas.nodes().find(
    (node) => node.data.stepKind === 'session-turn'
      && node.data.sessionId === sessionId
      && node.data.turnId === turnId,
  )?.data;
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(condition) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (condition()) return true;
    await tick();
  }
  return condition();
}

function memoryStorage() {
  const map = new Map();
  return {
    async get(key) { return map.get(key); },
    async set(key, value) { map.set(key, value); },
    async del(key) { map.delete(key); },
    async keys() { return [...map.keys()]; },
  };
}

/** Minimal Web Locks: one holder per name, `ifAvailable` asks and is refused,
 *  `steal` rejects the current holder, and a plain request queues until the
 *  current holder releases. */
function fakeLocks() {
  const held = new Map();
  function grant(name, callback) {
    let release;
    let reject;
    const gate = new Promise((resolve) => { release = resolve; });
    const stolen = new Promise((_, rej) => { reject = rej; });
    const lock = { name, release, reject };
    held.set(name, lock);
    const done = Promise.resolve(callback(lock));
    return Promise.race([done, stolen]).finally(() => {
      release();
      if (held.get(name) === lock) held.delete(name);
    });
  }
  return {
    request(name, options, callback) {
      const current = held.get(name);
      if (current && options?.steal) {
        held.delete(name);
        current.reject(new Error('stolen'));
        return grant(name, callback);
      }
      if (current && options?.ifAvailable) return Promise.resolve(callback(null));
      if (current) {
        return new Promise((resolve) => {
          const wait = () => {
            if (held.has(name)) setTimeout(wait, 0);
            else resolve(grant(name, callback));
          };
          wait();
        });
      }
      return grant(name, callback);
    },
  };
}
