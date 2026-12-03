// Q1/Q2/Q3 facts: file checkpointing, rewindFiles, and both fork surfaces.
// Run with HOME=/tmp/tdag-sdk-spike/home so in-process SDK helpers see the
// same config root as the spawned CLI.
import { Session, transcriptPath, fileHistoryDir, scopedTools } from './lib.mjs';
import { forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, rmSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
mkdirSync(OUT, { recursive: true });
const facts = {};
const log = (k, v) => { facts[k] = v; console.log(k, JSON.stringify(v)); };

function transcript(sid, cwd) {
  const p = transcriptPath(cwd, sid);
  if (!existsSync(p)) return { path: p, exists: false };
  const raw = readFileSync(p, 'utf8');
  const rows = raw.split('\n').filter(Boolean).map((line, i) => {
    try { return JSON.parse(line); } catch { return { __parseError: true, i, line: line.slice(0, 120) }; }
  });
  return {
    path: p, exists: true, bytes: raw.length, rows: rows.length,
    entries: rows.map((r) => ({
      type: r.type, uuid: r.uuid, parentUuid: r.parentUuid,
      sessionId: r.sessionId, forkedFrom: r.forkedFrom,
      user_message_uuid: r.user_message_uuid,
      role: r.message?.role,
      blocks: Array.isArray(r.message?.content)
        ? r.message.content.map((b) => b.type + (b.name ? `:${b.name}` : '')).slice(0, 8)
        : typeof r.message?.content === 'string' ? ['text'] : undefined,
    })),
  };
}

function tree(dir) {
  if (!existsSync(dir)) return null;
  const out = [];
  const walk = (d, pre = '') => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const rel = pre + e.name;
      if (e.isDirectory()) walk(join(d, e.name), rel + '/');
      else out.push(rel);
    }
  };
  walk(dir);
  return out;
}

const WORK = '/tmp/tdag-sdk-spike/work/s1';
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
writeFileSync(join(WORK, 'seed.txt'), 'seed\n');

// ── Session A: two turns that write then edit a file ──
const s = new Session({ cwd: WORK, maxTurns: 6 }).start();
const u1 = randomUUID();
const t1 = await s.send(
  'Use the Write tool to create the file a.txt whose content is exactly: v1\nDo not use any other tool.',
  u1
);
log('turn1', {
  uuid_sent: u1, result_subtype: t1.result.subtype, is_error: t1.result.is_error,
  user_message_uuid: t1.result.user_message_uuid,
  user_message_uuids: t1.result.user_message_uuids,
  session_id: t1.result.session_id,
  duration_ms: t1.result.duration_ms,
  a_txt: existsSync(join(WORK, 'a.txt')) ? readFileSync(join(WORK, 'a.txt'), 'utf8') : null,
  transcript: transcript(s.sessionId, WORK),
  file_history: tree(fileHistoryDir(s.sessionId)),
});

const u2 = randomUUID();
const t2 = await s.send(
  'Use the Edit tool to replace the text v1 with v2 in a.txt. Read it first if the edit tool requires that.\nDo not use any other tool.',
  u2
);
log('turn2', {
  uuid_sent: u2, result_subtype: t2.result.subtype, is_error: t2.result.is_error,
  user_message_uuid: t2.result.user_message_uuid,
  user_message_uuids: t2.result.user_message_uuids,
  a_txt: readFileSync(join(WORK, 'a.txt'), 'utf8'),
  transcript_rows: transcript(s.sessionId, WORK).rows,
  file_history: tree(fileHistoryDir(s.sessionId)),
});

// ── rewindFiles while the process is alive ──
const dry1 = await s.q.rewindFiles(u1, { dryRun: true });
log('rewind_dry_to_turn1', { result: dry1, a_txt_after_dry: readFileSync(join(WORK, 'a.txt'), 'utf8') });

const real1 = await s.q.rewindFiles(u1);
log('rewind_real_to_turn1', {
  result: real1,
  a_txt_exists: existsSync(join(WORK, 'a.txt')),
  a_txt: existsSync(join(WORK, 'a.txt')) ? readFileSync(join(WORK, 'a.txt'), 'utf8') : null,
  seed_txt: readFileSync(join(WORK, 'seed.txt'), 'utf8'),
  file_history: tree(fileHistoryDir(s.sessionId)),
});

await s.close();
await new Promise((r) => setTimeout(r, 500));

// ── Session B: three turns, used for both fork surfaces ──
const WORK2 = '/tmp/tdag-sdk-spike/work/s2';
rmSync(WORK2, { recursive: true, force: true });
mkdirSync(WORK2, { recursive: true });
const s2 = new Session({ cwd: WORK2, maxTurns: 6 }).start();
const b1 = randomUUID(), b2 = randomUUID(), b3 = randomUUID();
const r1 = await s2.send('Reply with exactly: one', b1);
const r2 = await s2.send('Reply with exactly: two', b2);
const r3 = await s2.send('Reply with exactly: three', b3);
log('sessionB', {
  session_id: s2.sessionId,
  turns: [
    { uuid: b1, result_uuid: r1.result.user_message_uuid, text: r1.result.result },
    { uuid: b2, result_uuid: r2.result.user_message_uuid, text: r2.result.result },
    { uuid: b3, result_uuid: r3.result.user_message_uuid, text: r3.result.result },
  ],
  transcript_uuids: transcript(s2.sessionId, WORK2).entries.map((e) => ({ type: e.type, uuid: e.uuid, parentUuid: e.parentUuid })),
});
await s2.close();
await new Promise((r) => setTimeout(r, 500));

// ── standalone forkSession() at turn 2 ──
const forked = await forkSession(s2.sessionId, { dir: WORK2, upToMessageId: b2 });
const forkedTx = transcript(forked.sessionId, WORK2);
log('forkSession_standalone', {
  source: s2.sessionId,
  forked: forked,
  forked_transcript: forkedTx,
  forked_file_history: tree(fileHistoryDir(forked.sessionId)),
  forked_messages: (await getSessionMessages(forked.sessionId, { dir: WORK2 })).map((m) => ({ uuid: m.uuid, role: m.message?.role, text: typeof m.message?.content === 'string' ? m.message.content : undefined })),
  source_file_history: tree(fileHistoryDir(s2.sessionId)),
});

// ── Options.forkSession at turn 2, then a new prompt in the fork ──
const s3 = new Session({
  cwd: WORK2,
  resume: s2.sessionId,
  resumeSessionAt: b2,
  forkSession: true,
  maxTurns: 3,
}).start();
const c1 = randomUUID();
const r4 = await s3.send('Reply with exactly: branched', c1);
await s3.close();
await new Promise((r) => setTimeout(r, 500));
log('options_forkSession', {
  new_session_id: s3.sessionId,
  original: s2.sessionId,
  result: { subtype: r4.result.subtype, user_message_uuid: r4.result.user_message_uuid, text: r4.result.result },
  new_transcript: transcript(s3.sessionId, WORK2),
  original_transcript_rows_before: transcript(s2.sessionId, WORK2).rows,
  new_file_history: tree(fileHistoryDir(s3.sessionId)),
});

writeFileSync(join(OUT, '01.json'), JSON.stringify(facts, null, 2));
