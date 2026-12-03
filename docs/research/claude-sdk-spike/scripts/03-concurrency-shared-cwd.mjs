// Q4: two concurrent query({resume}) on one session. Q2b: rewind with a file
// changed outside the session (shared cwd).
import { Session, transcriptPath } from './lib.mjs';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
mkdirSync(OUT, { recursive: true });
const facts = {};

function rows(sid, cwd) {
  const p = transcriptPath(cwd, sid);
  if (!existsSync(p)) return { exists: false };
  const raw = readFileSync(p, 'utf8');
  const parsed = raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { __bad: true }; } });
  return {
    exists: true, bytes: raw.length, rows: parsed.length, bad: parsed.filter((r) => r.__bad).length,
    leaves: parsed.filter((r) => r.leafUuid).map((r) => r.leafUuid),
    messages: parsed.filter((r) => (r.type === 'user' || r.type === 'assistant') && r.uuid).map((r) => ({
      type: r.type, uuid: r.uuid, parentUuid: r.parentUuid,
      text: typeof r.message?.content === 'string' ? r.message.content : r.message?.content?.find?.((b) => b.type === 'text')?.text,
    })),
  };
}

// ── concurrency ──
const WORK = '/tmp/tdag-sdk-spike/work/s5';
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const base = new Session({ cwd: WORK, maxTurns: 2 }).start();
const bu = randomUUID();
await base.send('Reply with exactly: base', bu);
await base.close();
await new Promise((r) => setTimeout(r, 500));
facts.base = { session_id: base.sessionId, transcript: rows(base.sessionId, WORK) };

const c1 = new Session({ cwd: WORK, resume: base.sessionId, maxTurns: 2 }).start();
const c2 = new Session({ cwd: WORK, resume: base.sessionId, maxTurns: 2 }).start();
const t0 = Date.now();
const p1 = c1.send('Reply with exactly: alpha').then((r) => ({ ok: true, ms: Date.now() - t0, subtype: r.result.subtype, text: r.result.result, uuid: r.result.user_message_uuid })).catch((e) => ({ ok: false, ms: Date.now() - t0, error: `${e.name}: ${e.message}` }));
const p2 = c2.send('Reply with exactly: beta').then((r) => ({ ok: true, ms: Date.now() - t0, subtype: r.result.subtype, text: r.result.result, uuid: r.result.user_message_uuid })).catch((e) => ({ ok: false, ms: Date.now() - t0, error: `${e.name}: ${e.message}` }));
const [r1, r2] = await Promise.all([p1, p2]);
await c1.close(); await c2.close();
await new Promise((r) => setTimeout(r, 800));
facts.concurrent_resume = {
  c1_session_id: c1.sessionId, c2_session_id: c2.sessionId,
  same_as_base: [c1.sessionId === base.sessionId, c2.sessionId === base.sessionId],
  r1, r2,
  transcript_after: rows(base.sessionId, WORK),
};
try { facts.concurrent_getSessionMessages = (await getSessionMessages(base.sessionId, { dir: WORK })).map((m) => ({ role: m.message?.role, uuid: m.uuid, text: typeof m.message?.content === 'string' ? m.message.content : undefined })); }
catch (e) { facts.concurrent_getSessionMessages = { error: `${e.name}: ${e.message}` }; }

// ── shared cwd: external edit before rewind ──
const WORK2 = '/tmp/tdag-sdk-spike/work/s6';
rmSync(WORK2, { recursive: true, force: true });
mkdirSync(WORK2, { recursive: true });
const g = new Session({ cwd: WORK2, maxTurns: 5 }).start();
const wu = randomUUID();
await g.send('Use the Write tool to create shared.txt whose content is exactly: session-a\nDo not use any other tool.', wu);
const before = readFileSync(join(WORK2, 'shared.txt'), 'utf8');
writeFileSync(join(WORK2, 'shared.txt'), 'external-change\n');
const rw = await g.q.rewindFiles(wu, { dryRun: false });
facts.shared_cwd = {
  session_id: g.sessionId, uuid: wu,
  file_before_rewind: 'external-change\n',
  rewind_to_turn_start: rw,
  file_after: existsSync(join(WORK2, 'shared.txt')) ? readFileSync(join(WORK2, 'shared.txt'), 'utf8') : null,
};
await g.close();

writeFileSync(`${OUT}/03.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify({
  base: { session_id: facts.base.session_id, rows: facts.base.transcript.rows },
  concurrent: {
    c1: facts.concurrent_resume.c1_session_id, c2: facts.concurrent_resume.c2_session_id,
    same: facts.concurrent_resume.same_as_base, r1: facts.concurrent_resume.r1, r2: facts.concurrent_resume.r2,
    transcript_rows: facts.concurrent_resume.transcript_after.rows,
    bad: facts.concurrent_resume.transcript_after.bad,
    transcript_messages: facts.concurrent_resume.transcript_after.messages,
    getSessionMessages: facts.concurrent_getSessionMessages,
  },
  shared_cwd: facts.shared_cwd,
}, null, 2));
