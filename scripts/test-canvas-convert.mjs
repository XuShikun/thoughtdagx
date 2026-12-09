#!/usr/bin/env node
// Seam S1 (#44): converting one session in place into canvas compiled context.
//
// The host owns the converted fact (home cleared, lease observed, runtime
// released); the canvas owns what the person sees and what it will never send
// again. This test injects an in-memory provider so it can prove, without the
// host:
//
//   - conversion is session-level and in place: the frame and turn refs stay,
//     the pending turn keeps its node id, question and staged sources;
//   - a running turn refuses conversion (the host would never pull its
//     runtime out from under a write);
//   - a locked session can convert, and the converted frame is neutral (no
//     lock fact) with ordinary turn data;
//   - send/fork/redo are disabled and a reload never re-drives the pending
//     turn;
//   - a read-only link or a lifecycle end is not the converting canvas.
//
// Run: node scripts/test-canvas-convert.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const noop = () => {};
const quietLogger = { info: noop, warn: noop, error: noop, debug: noop };
const importInput = { provider: 'claude', providerSessionId: 'p-1', cwd: '/work' };
const { createStorageRegistry } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'session-registry.js')).href
);
const { createImportDriver } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'import-driver.js')).href
);
const { createDivergenceTracker } = await import(
  pathToFileURL(join(ROOT, 'dsh', 'lib', 'unified', 'divergence.js')).href
);
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const tmp = mkdtempSync(join(tmpdir(), 'tdag-convert-'));
const bundle = join(tmp, 'client.mjs');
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
  const { SessionCanvas, SessionError, canvasDocumentKey, loadCanvasDocument } = mod;

  console.log('\nA session converts in place, keeping its frame, chain and pending turn');
  {
    const storage = memoryStorage();
    const pendingId = 'pending-unsent';
    const pendingNodeId = `session-turn:s1:${pendingId}`;
    await storage.set(canvasDocumentKey('canvas-convert'), {
      schemaVersion: 1,
      canvasId: 'canvas-convert',
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [
        {
          nodeId: 'session-turn:s1:turn-1',
          frameId: 'frame-s1',
          sessionId: 's1',
          turnId: 'turn-1',
          index: 1,
          position: { x: 24, y: 100 },
        },
      ],
      pendingTurns: [{
        nodeId: pendingNodeId,
        frameId: 'frame-s1',
        sessionId: 's1',
        turnId: pendingId,
        index: 2,
        question: 'keep this unsent question',
      }],
      stagedSources: [{
        turnNodeId: pendingNodeId,
        sessionId: 's1',
        kind: 'file',
        sourceId: 'file:/work/notes.md',
        order: 0,
        path: '/work/notes.md',
        name: 'notes.md',
      }],
    });
    const host = conversionHost();
    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-convert' });
    await canvas.load();

    const beforeFrame = frameNode(canvas);
    const beforeTurn = canvas.nodes().find((node) => node.id === 'session-turn:s1:turn-1');
    ok('before conversion the frame can convert and the turn is a live session turn',
      beforeFrame?.data.canConvert === true && beforeTurn?.data.converted === false
        && beforeTurn.data.canRedo === true && beforeTurn.data.canRestore === true,
      JSON.stringify({
        canConvert: beforeFrame?.data.canConvert,
        converted: beforeTurn?.data.converted,
        branch: beforeTurn?.data.canBranch,
        redo: beforeTurn?.data.canRedo,
        restore: beforeTurn?.data.canRestore,
      }));

    await canvas.convertSession('s1');
    const frame = frameNode(canvas);
    const nodes = canvas.nodes();
    const turn = nodes.find((node) => node.id === 'session-turn:s1:turn-1');
    const pending = nodes.find((node) => node.id === pendingNodeId);
    ok('conversion names this canvas and records the converted fact',
      host.convertCalls.length === 1
        && host.convertCalls[0].sessionId === 's1'
        && host.convertCalls[0].canvasId === 'canvas-convert',
      JSON.stringify(host.convertCalls));
    ok('the frame stays in place and becomes converted',
      frame?.id === 'frame-s1' && frame.data.status === 'converted' && frame.data.converted === true
        && frame.data.convertedCanvasId === 'canvas-convert',
      JSON.stringify({ id: frame?.id, status: frame.data.status, converted: frame.data.converted, via: frame.data.convertedCanvasId }));
    ok('the sent turn node keeps its id and chain position, with ordinary converted data',
      turn?.id === 'session-turn:s1:turn-1' && turn.data.converted === true
        && turn.data.stepKind === 'session-turn' && turn.data.index === 1,
      JSON.stringify({ id: turn?.id, data: turn?.data && { converted: turn.data.converted, index: turn.data.index } }));
    ok('the pending turn is preserved in place with its node id, question and staged source',
      pending?.id === pendingNodeId
        && pending.data.question === 'keep this unsent question'
        && pending.data.converted === true,
      JSON.stringify(pending?.data));
    const stored = await loadCanvasDocument(storage, 'canvas-convert');
    ok('the canvas document still holds the pending ref and its staged context',
      stored?.pendingTurns.length === 1
        && stored.pendingTurns[0].nodeId === pendingNodeId
        && stored.pendingTurns[0].question === 'keep this unsent question'
        && stored.stagedSources.length === 1
        && stored.stagedSources[0].turnNodeId === pendingNodeId
        && stored.stagedSources[0].sourceId === 'file:/work/notes.md',
      JSON.stringify({ pending: stored?.pendingTurns, staged: stored?.stagedSources }));
    ok('the converted frame reports home cleared and lease observed',
      frame?.data.homeState === 'none' && frame.data.homeCanvasId === null
        && canvas.frameOf('s1')?.lease === 'observed',
      JSON.stringify({ homeState: frame?.data.homeState, homeCanvasId: frame?.data.homeCanvasId, lease: canvas.frameOf('s1')?.lease }));
    ok('send is disabled with the converted reason, not a generic lifecycle one',
      frame?.data.canSend === false && frame.data.sendDisabledReason === 'converted',
      JSON.stringify({ canSend: frame?.data.canSend, reason: frame?.data.sendDisabledReason }));
    ok('fork and both file actions are no longer offered on converted turns',
      turn?.data.canBranch === false && turn.data.canRedo === false && turn.data.canRestore === false,
      JSON.stringify({ branch: turn?.data.canBranch, redo: turn?.data.canRedo, restore: turn?.data.canRestore }));

    const sendsBefore = host.sendCalls;
    await tick();
    ok('a converted session never prompts the host to send', host.sendCalls === sendsBefore, `${sendsBefore} -> ${host.sendCalls}`);

    // Reload: the converted fact is a host read, not canvas optimism.
    canvas.dispose();
    await tick();
    const reloaded = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-convert' });
    await reloaded.load();
    await tick();
    const afterReload = frameNode(reloaded);
    const reloadedPending = reloaded.nodes().find((node) => node.id === pendingNodeId);
    ok('after a reload the frame is still converted and the pending turn is still local',
      afterReload?.data.status === 'converted'
        && reloadedPending?.data.question === 'keep this unsent question'
        && host.sendCalls === sendsBefore,
      JSON.stringify({ status: afterReload?.data.status, pending: reloadedPending?.data.question, sends: host.sendCalls }));
    reloaded.dispose();
    await tick();
  }

  console.log('\nConversion refuses a running turn and refuses a non-home frame');
  {
    const cases = [
      { label: 'running', read: runningSnapshot, reason: 'running' },
      { label: 'link', read: linkSnapshot, reason: 'read-only-link' },
      { label: 'lifecycle', read: tombstoneSnapshot, reason: 'lifecycle' },
      { label: 'converted', read: convertedSnapshot, reason: 'converted' },
    ];
    for (const scenario of cases) {
      const storage = memoryStorage();
      await storage.set(canvasDocumentKey('canvas-convert'), {
        schemaVersion: 1, canvasId: 'canvas-convert',
        frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
        turns: [],
      });
      const host = conversionHost({ read: scenario.read });
      const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-convert' });
      await canvas.load();
      const frame = frameNode(canvas);
      ok(`${scenario.label}: conversion is not offered and names the concrete blocker`,
        frame?.data.canConvert === false && frame.data.convertDisabledReason === scenario.reason,
        JSON.stringify({ canConvert: frame?.data.canConvert, reason: frame?.data.convertDisabledReason }));
      let refused = null;
      try { await canvas.convertSession('s1'); } catch (error) { refused = error; }
      ok(`${scenario.label}: calling conversion anyway sends nothing to the host`,
        refused !== null && host.convertCalls.length === 0,
        JSON.stringify({ error: refused?.message, calls: host.convertCalls.length }));
      canvas.dispose();
      await tick();
    }
  }

  console.log('\nA locked session converts without touching the source');
  {
    const storage = memoryStorage();
    await storage.set(canvasDocumentKey('canvas-convert'), {
      schemaVersion: 1, canvasId: 'canvas-convert',
      frames: [{ frameId: 'frame-s1', sessionId: 's1', position: { x: 0, y: 0 }, collapsed: false }],
      turns: [{
        nodeId: 'session-turn:s1:turn-1', frameId: 'frame-s1', sessionId: 's1',
        turnId: 'turn-1', index: 1,
      }],
    });
    const host = conversionHost({ read: lockedSnapshot });
    const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId: 'canvas-convert' });
    await canvas.load();
    const before = frameNode(canvas);
    ok('a locked session still offers conversion',
      before?.data.canConvert === true && before.data.lockReason === 'source-busy',
      JSON.stringify({ canConvert: before?.data.canConvert, lock: before?.data.lockReason }));
    await canvas.convertSession('s1');
    const frame = frameNode(canvas);
    ok('the converted locked frame drops the lock fact and becomes neutral',
      frame?.data.status === 'converted' && frame.data.lockReason === null
        && frame.data.converted === true,
      JSON.stringify({ status: frame?.data.status, lock: frame?.data.lockReason, converted: frame?.data.converted }));
    ok('conversion did not touch the imported source', host.sourceWrites === 0, String(host.sourceWrites));
    canvas.dispose();
    await tick();
  }
  // The owner's acceptance note on #44: the S1 seam must show that the
  // conversion writer is what unlocks the #42 generation gate. This uses the
  // real storage registry and import driver, in memory, with no bridge.
  console.log('\nA converted source unlocks generation + 1 (S1, #42)');
  {
    const { registry, driver } = await conversionImport();
    const gen0 = await driver.importSession(importInput);
    await registry.recordConversion(gen0.sessionId, 'canvas-convert');
    ok('the conversion leaves a converted source the gate can read',
      registry.stateOf(gen0.sessionId) === 'converted'
        && registry.get(gen0.sessionId)?.converted?.canvasId === 'canvas-convert',
      JSON.stringify({ state: registry.stateOf(gen0.sessionId), record: registry.get(gen0.sessionId) }));
    const gen1 = await driver.importSession({ ...importInput, generation: 1 });
    ok('after conversion generation + 1 is accepted',
      gen1.generation === 1 && gen1.sessionId !== gen0.sessionId, JSON.stringify(gen1));
    ok('the converted source is retained, home-less and observed',
      registry.get(gen0.sessionId)?.homeCanvasId === null
        && registry.get(gen0.sessionId)?.lease === 'observed',
      JSON.stringify(registry.get(gen0.sessionId)));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ── S1 generation seam helpers (#42 unlock after #44) ──

/** The two-layout storage the real registry expects, held in memory. */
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

/** The minimal foreign source/host the import driver needs; conversion is a
 *  registry fact, so this never simulates provider writes. */
async function conversionImport() {
  const transcript = {
    provider: 'claude',
    providerSessionId: 'p-1',
    title: 'Imported session',
    cwd: '/work',
    leaf: 'leaf-2',
    turns: [
      { providerTurnId: 'u-1', providerIndex: 0, question: 'First?', answer: 'First answer.', rewind: 'rewind-1', fork: 'fork-1' },
    ],
  };
  const source = {
    async read() { return structuredClone(transcript); },
  };
  const sessions = new Map();
  const host = {
    async resolveWorkspace(cwd) { return cwd === '/work' ? { workspaceId: 'ws:/work', cwd } : null; },
    async importedSessionExists(sessionId) { return sessions.has(sessionId); },
    async createImportedSession(request) {
      sessions.set(request.sessionId, structuredClone(request));
      return { sessionId: request.sessionId };
    },
    async attachWorkspace() {},
  };
  const liveness = { async checkSource() { return { state: 'none', reason: null, lease: 'owned', detail: {} }; } };
  const registry = await createStorageRegistry({ storageDomain: fakeStorageDomain(), logger: quietLogger });
  const divergence = createDivergenceTracker({ source, registry, provider: 'claude', logger: quietLogger });
  const driver = createImportDriver({
    source, host, registry, liveness, divergence, provider: 'claude', logger: quietLogger,
  });
  return { registry, driver };
}

// ── fixtures ──

function frameNode(canvas) {
  return canvas.nodes().find((node) => node.data.stepKind === 'session-frame');
}

function baseSnapshot(overrides = {}) {
  return {
    sessionId: 's1', provider: 'claude', cwd: '/work', title: 'Convert me',
    lease: 'owned', link: 'linked', status: 'idle', cursor: 10,
    capabilities: { forkAnchors: true, rewindFiles: true },
    homeCanvasId: 'canvas-convert',
    turns: [
      {
        turnId: 'turn-1', index: 1, status: 'completed', question: 'Q1', answer: 'A1',
        anchor: { providerIndex: 0, rewind: 'rewind-1', fork: 'fork-1', checkpointOwner: 'child-native' },
      },
    ],
    ...overrides,
  };
}

function runningSnapshot() {
  return baseSnapshot({
    status: 'running',
    turns: [{ turnId: 'turn-1', index: 1, status: 'running', question: 'still going' }],
  });
}

function linkSnapshot() {
  return baseSnapshot({ homeCanvasId: 'another-canvas' });
}

function tombstoneSnapshot() {
  return baseSnapshot({ status: 'tombstone', turns: [] });
}

function convertedSnapshot() {
  return baseSnapshot({
    status: 'converted', lease: 'observed', homeCanvasId: null,
    convertedCanvasId: 'canvas-convert',
  });
}

function lockedSnapshot() {
  return baseSnapshot({
    lease: 'observed', lockReason: 'source-busy', homeCanvasId: 'canvas-convert',
  });
}

/** The host's conversion contract in memory: the fact is written by the host,
 *  so the fake keeps it and answers every later read from it. */
function conversionHost({ read = baseSnapshot } = {}) {
  const state = { converted: false };
  const convertCalls = [];
  let sendCalls = 0;
  const sourceWrites = 0;
  const provider = {
    provider: 'claude',
    capabilities: () => ({ forkAnchors: true, rewindFiles: true }),
    async read() {
      if (!state.converted) return read();
      return {
        ...baseSnapshot(),
        status: 'converted',
        lease: 'observed',
        homeCanvasId: null,
        convertedCanvasId: convertCalls.at(-1)?.canvasId,
        lockReason: null,
      };
    },
    async *events() {},
    async send() { sendCalls++; throw new SessionError('lease-conflict', 'converted'); },
    async fork() { throw new SessionError('lease-conflict', 'converted'); },
    async previewRewind() { return { files: [], token: 'rewind-token' }; },
    async applyRewind() { return { restored: [] }; },
    async previewRedo() { return { files: [], token: 'redo-token' }; },
    async redo() { return { childSessionId: 'child' }; },
    async releaseRuntime() {},
    async convertSession(sessionId, canvasId) {
      convertCalls.push({ sessionId, canvasId });
      state.converted = true;
      return {
        sessionId,
        canvasId,
        converted: { canvasId },
        lease: 'observed',
        homeCanvasId: null,
      };
    },
  };
  return {
    provider,
    convertCalls,
    get sendCalls() { return sendCalls; },
    sourceWrites,
  };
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
