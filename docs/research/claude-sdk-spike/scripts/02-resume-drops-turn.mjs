// Q2/Q3: resumeSessionAt + resumeDropsTurn, truncating in place vs forking,
// refusal shape, and uuid echo. Built on one source session, copied with the
// standalone forkSession() so cases do not contaminate each other.
import { Session, transcriptPath, fileHistoryDir } from './lib.mjs';
import { forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
const WORK = '/tmp/tdag-sdk-spike/work/s4';
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
mkdirSync(OUT, { recursive: true });
const facts = {};

const brief = (m) => {
  if (!m) return null;
  const b = { subtype: m.subtype, is_error: m.is_error, result: m.result, user_message_uuid: m.user_message_uuid, user_message_uuids: m.user_message_uuids };
  if (m.errors) b.errors = m.errors;
  return b;
};

function chain(sid) {
  const p = transcriptPath(WORK, sid);
  if (!existsSync(p)) return { exists: false };
  const rows = readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { __parseError: true }; } });
  const messages = rows.filter((r) => (r.type === 'user' || r.type === 'assistant') && r.uuid).map((r) => ({
    type: r.type, uuid: r.uuid, parentUuid: r.parentUuid,
    role: r.message?.role,
    text: typeof r.message?.content === 'string' ? r.message.content : (r.message?.content?.find?.((b) => b.type === 'text')?.text),
    forkedFrom: r.forkedFrom,
  }));
  return { exists: true, rows: rows.length, messages };
}

// Source: three turns.
const s = new Session({ cwd: WORK, maxTurns: 3 }).start();
const u1 = randomUUID(), u2 = randomUUID(), u3 = randomUUID();
const r1 = await s.send('Reply with exactly: one', u1);
const r2 = await s.send('Reply with exactly: two', u2);
const r3 = await s.send('Reply with exactly: three', u3);
await s.close();
await new Promise((r) => setTimeout(r, 800));
const srcChain = chain(s.sessionId);
facts.source = {
  session_id: s.sessionId,
  u1, u2, u3,
  echoes: [r1.result.user_message_uuid, r2.result.user_message_uuid, r3.result.user_message_uuid],
  chain: srcChain.messages,
};

// Map each copied session's messages by text so we can pick fork points.
async function copy(name) {
  const f = await forkSession(s.sessionId, { dir: WORK });
  const msgs = await getSessionMessages(f.sessionId, { dir: WORK });
  const byText = (t) => msgs.find((m) => typeof m.message?.content === 'string' && m.message.content === t);
  const assistantOf = (t) => {
    const i = msgs.findIndex((m) => typeof m.message?.content === 'string' && m.message.content === t);
    let last = null;
    for (let j = i + 1; j < msgs.length; j++) {
      const m = msgs[j];
      if (m.message?.role === 'user') break;       // next turn starts
      if (m.message?.role === 'assistant') last = m;
    }
    return last;
  };
  const rec = {
    name,
    session_id: f.sessionId,
    u1: byText('Reply with exactly: one')?.uuid,
    u2: byText('Reply with exactly: two')?.uuid,
    u3: byText('Reply with exactly: three')?.uuid,
    a1: assistantOf('Reply with exactly: one')?.uuid,
    a2: assistantOf('Reply with exactly: two')?.uuid,
  };
  rec.chain = chain(f.sessionId);
  return rec;
}

// Case A: valid truncation + fork: keep turn 1, drop turn 2 by declaring it.
const A = await copy('A');
const sA = new Session({ cwd: WORK, resume: A.session_id, resumeSessionAt: A.a1, resumeDropsTurn: A.u2, forkSession: true, maxTurns: 3 }).start();
const ar = await sA.send('Reply with exactly: after-drop');
await sA.close();
await new Promise((r) => setTimeout(r, 500));
facts.caseA_valid_drop = {
  copy: A, new_session_id: sA.sessionId, is_new: sA.sessionId !== A.session_id,
  result: brief(ar.result),
  chain: chain(sA.sessionId),
};

// Case B: declare the wrong turn => refusal.
const B = await copy('B');
const sB = new Session({ cwd: WORK, resume: B.session_id, resumeSessionAt: B.a1, resumeDropsTurn: B.u3, forkSession: true, maxTurns: 3 }).start();
let bResult = null, bErr = null;
try {
  const br = await sB.send('Reply with exactly: should-refuse');
  bResult = brief(br.result);
} catch (e) { bErr = { name: e.name, message: e.message }; }
await sB.close();
await new Promise((r) => setTimeout(r, 500));
facts.caseB_wrong_drop = { copy: B, new_session_id: sB.sessionId, result: bResult, error: bErr, chain: chain(sB.sessionId) };

// Case C: truncate without declaring the dropped turn (unvalidated path).
const C = await copy('C');
const sC = new Session({ cwd: WORK, resume: C.session_id, resumeSessionAt: C.a1, forkSession: true, maxTurns: 3 }).start();
const cr = await sC.send('Reply with exactly: undeclared-drop');
await sC.close();
await new Promise((r) => setTimeout(r, 500));
facts.caseC_undeclared_drop = { copy: C, new_session_id: sC.sessionId, is_new: sC.sessionId !== C.session_id, result: brief(cr.result), chain: chain(sC.sessionId) };

// Case D: same truncation without forkSession: in place or a new session?
const D = await copy('D');
const sD = new Session({ cwd: WORK, resume: D.session_id, resumeSessionAt: D.a1, resumeDropsTurn: D.u2, maxTurns: 3 }).start();
const dr = await sD.send('Reply with exactly: in-place');
await sD.close();
await new Promise((r) => setTimeout(r, 500));
facts.caseD_in_place = {
  copy: D, session_id_after: sD.sessionId, same_id: sD.sessionId === D.session_id,
  result: brief(dr.result), chain: chain(sD.sessionId),
};

// Lineage stability: does a second standalone fork stamp the same mapping?
const F2 = await copy('F2');
facts.fork_lineage_stability = {
  source: s.sessionId,
  copy: F2.session_id,
  // forkedFrom on each copied message points at the source uuid
  froms: F2.chain.messages.map((m) => ({ uuid: m.uuid, forkedFrom: m.forkedFrom })),
};

writeFileSync(`${OUT}/02.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify({
  source: facts.source,
  caseA: facts.caseA_valid_drop,
  caseB: facts.caseB_wrong_drop,
  caseC: facts.caseC_undeclared_drop,
  caseD: facts.caseD_in_place,
  lineage: facts.fork_lineage_stability,
}, null, 2));
