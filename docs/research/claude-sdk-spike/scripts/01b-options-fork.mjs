// Q1/Q3: Options.forkSession with resumeSessionAt — does it make a new session,
// copy checkpoints, and stamp lineage? Reuses session s2 from 01.
import { Session, transcriptPath, fileHistoryDir } from './lib.mjs';
import { getSessionMessages, forkSession } from '@anthropic-ai/claude-agent-sdk';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
mkdirSync(OUT, { recursive: true });
const WORK2 = '/tmp/tdag-sdk-spike/work/s2';
const SOURCE = 'ad10f523-cb15-4006-b09f-0eb1f9a8b323';
const b2 = 'e679f159-fb04-494b-9b5f-c4ad6f627c79'; // turn 2 user uuid in s2

function transcript(sid) {
  const p = transcriptPath(WORK2, sid);
  if (!existsSync(p)) return { path: p, exists: false };
  const raw = readFileSync(p, 'utf8');
  const rows = raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { __parseError: true }; } });
  return {
    exists: true, rows: rows.length,
    entries: rows.map((r) => ({
      type: r.type, uuid: r.uuid, parentUuid: r.parentUuid, sessionId: r.sessionId,
      forkedFrom: r.forkedFrom, role: r.message?.role,
      blocks: Array.isArray(r.message?.content) ? r.message.content.map((b) => b.type + (b.name ? `:${b.name}` : '')).slice(0, 6) : undefined,
    })),
  };
}

const s = new Session({ cwd: WORK2, resume: SOURCE, resumeSessionAt: b2, forkSession: true, maxTurns: 3 }).start();
const c1 = randomUUID();
const r = await s.send('Reply with exactly: branched');
await s.close();
await new Promise((r) => setTimeout(r, 800));

const facts = {
  source: SOURCE,
  init_session_id: s.sessionId,
  new_session_is_different: s.sessionId !== SOURCE,
  result: { subtype: r.result.subtype, user_message_uuid: r.result.user_message_uuid, text: r.result.result },
  new_transcript: transcript(s.sessionId),
  new_file_history_exists: existsSync(fileHistoryDir(s.sessionId)),
  source_file_history_exists: existsSync(fileHistoryDir(SOURCE)),
  new_session_messages: (await getSessionMessages(s.sessionId, { dir: WORK2 })).map((m) => ({
    uuid: m.uuid, role: m.message?.role,
    text: typeof m.message?.content === 'string' ? m.message.content : undefined,
  })),
  source_rows_after: transcript(SOURCE).rows,
};
console.log(JSON.stringify(facts.core ?? facts, null, 2));
writeFileSync(`${OUT}/01b.json`, JSON.stringify(facts, null, 2));
