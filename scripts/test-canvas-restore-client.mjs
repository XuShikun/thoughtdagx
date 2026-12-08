#!/usr/bin/env node
// Seam S1 (#38): standalone file restore seen from the canvas.
//
// The host preflight and the in-place apply are covered by
// scripts/test-canvas-restore.mjs. This file proves the canvas side: the
// per-turn restore gate (owned, completed, native checkpoint, no in-flight
// turn), that the gate never prompts the host, that previewRestore returns the
// host's token, and that restoreFiles applies in place — no fork, no new
// session, the conversation stays put and the stale marker becomes visible.
//
// Run: node scripts/test-canvas-restore-client.mjs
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-restore-client-'));
const bundle = join(tmp, 'client.mjs');

let SessionCanvas, SessionError, canvasDocumentKey;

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
  ({ SessionCanvas, SessionError, canvasDocumentKey } = mod);

  console.log('The per-turn restore gate names its blocker');
  {
    const host = restoreHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', checkpointOwner: 'child-native' }),
        completed('turn-2', 2, 'q2', 'a2', { rewind: 'u2', checkpointOwner: 'inherited' }),
        completed('turn-3', 3, 'q3', 'a3', null),
      ]),
      s2: snapshot('s2', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', checkpointOwner: 'child-native' }),
        { turnId: 'turn-2', index: 2, status: 'running', question: 'busy' },
      ]),
      observed: snapshot('observed', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', checkpointOwner: 'child-native' }),
      ], { lease: 'observed', link: 'observed' }),
    });
    const canvas = await openCanvas(host, 'canvas-gate', ['s1', 's2', 'observed']);
    const turn = (sessionId, turnId) => canvas.nodes().find(
      (node) => node.data.stepKind === 'session-turn'
        && node.data.sessionId === sessionId
        && node.data.turnId === turnId,
    )?.data;

    ok('a child-native completed turn can be restored in place',
      turn('s1', 'turn-1')?.canRestore === true, JSON.stringify(turn('s1', 'turn-1')));
    ok('an inherited checkpoint says inherited-no-checkpoint',
      turn('s1', 'turn-2')?.canRestore === false
      && turn('s1', 'turn-2')?.restoreDisabledReason === 'inherited-no-checkpoint',
      JSON.stringify(turn('s1', 'turn-2')));
    ok('a turn with no rewind anchor is missing-anchor, never guessed',
      turn('s1', 'turn-3')?.restoreDisabledReason === 'missing-anchor',
      JSON.stringify(turn('s1', 'turn-3')));
    ok('a later in-flight turn blocks the restore',
      turn('s2', 'turn-1')?.canRestore === false
      && turn('s2', 'turn-1')?.restoreDisabledReason === 'turn-in-progress',
      JSON.stringify(turn('s2', 'turn-1')));
    ok('a non-owned (observed) session is lease-conflict',
      turn('observed', 'turn-1')?.canRestore === false
      && turn('observed', 'turn-1')?.restoreDisabledReason === 'lease-conflict',
      JSON.stringify(turn('observed', 'turn-1')));
    ok('the gate never prompts the host',
      host.previews.length === 0 && host.applies.length === 0,
      JSON.stringify({ previews: host.previews.length, applies: host.applies.length }));
    canvas.dispose();
    await tick();
  }

  console.log('\nA disabled restore is refused before the wire');
  {
    const host = restoreHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', checkpointOwner: 'inherited' }),
      ]),
    });
    const canvas = await openCanvas(host, 'canvas-refuse', ['s1']);
    let thrown = null;
    try {
      await canvas.previewRestore('s1', 'turn-1');
    } catch (failure) {
      thrown = failure;
    }
    ok('the canvas refuses with the contract error',
      thrown instanceof SessionError
      && thrown.code === 'inherited-no-checkpoint',
      JSON.stringify({ code: thrown?.code, message: thrown?.message }));
    ok('the refused preview never reached the host',
      host.previews.length === 0, JSON.stringify(host.previews));
    let applyThrown = null;
    try {
      await canvas.restoreFiles('s1', 'turn-1', { token: 'tok' });
    } catch (failure) {
      applyThrown = failure;
    }
    ok('the refused apply never reached the host',
      applyThrown instanceof SessionError && host.applies.length === 0,
      JSON.stringify({ code: applyThrown?.code, applies: host.applies.length }));
    canvas.dispose();
    await tick();
  }

  console.log('\nThe dry-run answers the host token');
  {
    const host = restoreHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', checkpointOwner: 'child-native' }),
      ]),
    });
    const canvas = await openCanvas(host, 'canvas-preview', ['s1']);
    const preview = await canvas.previewRestore('s1', 'turn-1');
    ok('the preview carries the token', preview.token === 'restore-token',
      JSON.stringify(preview));
    ok('the preview names the turn and its files',
      preview.turnId === 'turn-1' && preview.files[0] === 'src/a.ts',
      JSON.stringify(preview));
    ok('the preview reached the host once',
      host.previews.length === 1
      && host.previews[0].sessionId === 's1'
      && host.previews[0].turnId === 'turn-1',
      JSON.stringify(host.previews));
    ok('the preview never applied anything', host.applies.length === 0);
    canvas.dispose();
    await tick();
  }

  console.log('\nApplying restores in place: no fork, no child, conversation intact');
  {
    const host = restoreHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', checkpointOwner: 'child-native' }),
        completed('turn-2', 2, 'q2', 'a2', { rewind: 'u2', checkpointOwner: 'child-native' }),
      ]),
    });
    const canvas = await openCanvas(host, 'canvas-apply', ['s1']);
    const before = host.sessions.get('s1');
    const beforeTurns = structuredClone(before.turns);
    const result = await canvas.restoreFiles('s1', 'turn-1', {
      token: 'restore-token',
    });
    ok('the host applied once with the token',
      host.applies.length === 1
      && host.applies[0].input.token === 'restore-token',
      JSON.stringify(host.applies));
    ok('the result is complete', result.status === 'complete',
      JSON.stringify(result));
    ok('no session was created or forked',
      host.sessions.size === 1 && host.forks.length === 0,
      JSON.stringify({ size: host.sessions.size, forks: host.forks.length }));
    ok('the conversation log did not move',
      JSON.stringify(host.sessions.get('s1').turns) === JSON.stringify(beforeTurns),
      JSON.stringify(host.sessions.get('s1').turns));
    const frame = canvas.nodes().find(
      (node) => node.data.stepKind === 'session-frame' && node.data.sessionId === 's1',
    )?.data;
    ok('the frame now says its files are stale from that turn',
      frame?.fileStateStaleFromTurnId === 'turn-1', JSON.stringify(frame));
    canvas.dispose();
    await tick();
  }

  console.log('\nAn unverified writer needs the explicit acknowledgment');
  {
    const host = restoreHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', checkpointOwner: 'child-native' }),
      ]),
    });
    host.writer = 'unverified';
    const canvas = await openCanvas(host, 'canvas-writer', ['s1']);
    const preview = await canvas.previewRestore('s1', 'turn-1');
    ok('the preview surfaces the unconfirmed writer',
      preview.writer === 'unverified', JSON.stringify(preview));
    await canvas.restoreFiles('s1', 'turn-1', {
      token: 'restore-token',
      acknowledgeWriter: true,
    });
    ok('the acknowledgment reaches the host',
      host.applies.length === 1 && host.applies[0].input.acknowledgeWriter === true,
      JSON.stringify(host.applies));
    canvas.dispose();
    await tick();
  }

  console.log('\nA partial restore is reported, not hidden');
  {
    const host = restoreHost({
      s1: snapshot('s1', [
        completed('turn-1', 1, 'q1', 'a1', { rewind: 'u1', checkpointOwner: 'child-native' }),
      ]),
    });
    host.applyResult = {
      turnId: 'turn-1',
      files: ['src/a.ts'],
      skipped: ['src/b.ts'],
      status: 'partial',
      partial: true,
    };
    const canvas = await openCanvas(host, 'canvas-partial', ['s1']);
    const result = await canvas.restoreFiles('s1', 'turn-1', { token: 'restore-token' });
    ok('the partial result reaches the dialog',
      result.status === 'partial' && result.skipped[0] === 'src/b.ts',
      JSON.stringify(result));
    ok('a partial restore still creates no session',
      host.sessions.size === 1 && host.forks.length === 0,
      JSON.stringify({ size: host.sessions.size, forks: host.forks.length }));
    canvas.dispose();
    await tick();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

// --- helpers ---------------------------------------------------------------

function completed(turnId, index, question, answer, anchor) {
  return {
    turnId,
    index,
    status: 'completed',
    question,
    answer,
    ...(anchor ? { anchor } : {}),
  };
}

function snapshot(sessionId, turns, extra = {}) {
  return {
    sessionId,
    provider: 'claude',
    cwd: '/work',
    title: sessionId,
    lease: 'owned',
    link: 'linked',
    status: 'idle',
    cursor: turns.length * 10,
    capabilities: { forkAnchors: true, rewindFiles: true },
    turns,
    ...extra,
  };
}

/** A provider whose restore is scripted. It deliberately has no `fork` or
 *  `create`: any attempt to mint a session would throw, which is the point. */
function restoreHost(initial) {
  const sessions = new Map(Object.entries(initial));
  const previews = [];
  const applies = [];
  const forks = [];
  const host = {
    sessions,
    previews,
    applies,
    forks,
    writer: 'clear',
    applyResult: null,
    provider: {
      provider: 'claude',
      capabilities: () => ({ rewindFiles: true, forkAnchors: true }),
      async read(sessionId) {
        const session = sessions.get(sessionId);
        if (!session) throw new SessionError('not-found', `no session ${sessionId}`);
        return structuredClone(session);
      },
      async *events() {},
      async fork() {
        forks.push('fork');
        throw new Error('a file restore must never fork');
      },
      async previewRewind(sessionId, turnId) {
        previews.push({ sessionId, turnId });
        return {
          turnId,
          token: 'restore-token',
          files: ['src/a.ts'],
          skipped: [],
          writer: host.writer,
          checkpointOwner: 'child-native',
        };
      },
      async applyRewind(sessionId, turnId, input) {
        applies.push({ sessionId, turnId, input });
        const source = sessions.get(sessionId);
        const result = host.applyResult ?? {
          turnId,
          files: ['src/a.ts'],
          skipped: [],
          status: 'complete',
        };
        source.fileStateStaleFromTurnId = turnId;
        source.rewinds = [{
          turnId,
          files: result.files,
          skipped: result.skipped,
          outcome: result.status === 'partial' ? 'partial' : 'applied',
        }];
        return result;
      },
      async releaseRuntime() {},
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
      position: { x: index * 600, y: 0 },
      collapsed: false,
    })),
    turns: [],
  });
  const canvas = new SessionCanvas({ provider: host.provider, storage, canvasId });
  await canvas.load();
  return canvas;
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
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
