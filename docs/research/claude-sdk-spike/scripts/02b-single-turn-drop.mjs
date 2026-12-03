// Q2/Q3 follow-up: resumeDropsTurn only validates dropping the session's last
// turn. Also compares Options.forkSession on a plain vs a forked source.
import { Session, transcriptPath } from './lib.mjs';
import { forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
const WORK = '/tmp/tdag-sdk-spike/work/s4';
mkdirSync(OUT, { recursive: true });
const prev = JSON.parse(readFileSync(`${OUT}/02.json`, 'utf8'));
const SOURCE = prev.source.session_id;
const facts = { source: SOURCE };

const brief = (m) => m && ({ subtype: m.subtype, is_error: m.is_error, result: m.result, user_message_uuid: m.user_message_uuid, errors: m.errors });
function chain(sid) {
  const p = transcriptPath(WORK, sid);
  if (!existsSync(p)) return { exists: false };
  const rows = readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  return {
    rows: rows.length,
    messages: rows.filter((r) => (r.type === 'user' || r.type === 'assistant') && r.uuid).map((r) => ({
      type: r.type, uuid: r.uuid, parentUuid: r.parentUuid, role: r.message?.role,
      text: typeof r.message?.content === 'string' ? r.message.content : r.message?.content?.find?.((b) => b.type === 'text')?.text,
      forkedFrom: r.forkedFrom,
    })),
  };
}
function points(msgs) {
  const idx = (t) => msgs.findIndex((m) => typeof m.message?.content === 'string' && m.message.content === t);
  const lastAssistantOf = (t) => {
    let last = null;
    for (let j = idx(t) + 1; j < msgs.length; j++) {
      if (msgs[j].message?.role === 'user') break;
      if (msgs[j].message?.role === 'assistant') last = msgs[j];
    }
    return last?.uuid;
  };
  return {
    u1: msgs[idx('Reply with exactly: one')]?.uuid,
    u2: msgs[idx('Reply with exactly: two')]?.uuid,
    u3: msgs[idx('Reply with exactly: three')]?.uuid,
    a1: lastAssistantOf('Reply with exactly: one'),
    a2: lastAssistantOf('Reply with exactly: two'),
  };
}
async function copy() {
  const f = await forkSession(SOURCE, { dir: WORK });
  const msgs = await getSessionMessages(f.sessionId, { dir: WORK });
  return { session_id: f.sessionId, ...points(msgs) };
}

async function run(name, opts) {
  const s = new Session({ cwd: WORK, maxTurns: 3, ...opts }).start();
  let result = null, error = null;
  try {
    const r = await s.send(opts.prompt ?? 'Reply with exactly: next');
    result = brief(r.result);
  } catch (e) { error = { name: e.name, message: e.message }; }
  await s.close();
  await new Promise((r) => setTimeout(r, 500));
  return { name, request: opts, session_after: s.sessionId, result, error, chain: chain(s.sessionId) };
}

// A2: fork from turn 2, declare the last turn (3) to drop.
const A = await copy();
facts.A2_last_turn_drop = await run('A2', { resume: A.session_id, resumeSessionAt: A.a2, resumeDropsTurn: A.u3, forkSession: true });

// B2: declare the wrong turn => refusal.
const B = await copy();
facts.B2_wrong_declared = await run('B2', { resume: B.session_id, resumeSessionAt: B.a2, resumeDropsTurn: B.u2, forkSession: true });

// C2: no declaration, fork => unvalidated truncation.
const C = await copy();
facts.C2_undeclared_fork = await run('C2', { resume: C.session_id, resumeSessionAt: C.a2, forkSession: true });

// D2: no forkSession, declared last turn => in place?
const D = await copy();
facts.D2_in_place = await run('D2', { resume: D.session_id, resumeSessionAt: D.a2, resumeDropsTurn: D.u3 });

// E2: plain source (never forked), Options.forkSession at a2.
const pmsgs = await getSessionMessages(SOURCE, { dir: WORK });
const P = points(pmsgs);
facts.E2_plain_source_fork = await run('E2', { resume: SOURCE, resumeSessionAt: P.a2, forkSession: true });
facts.E2_points = P;
facts.E2_new_is_distinct = facts.E2_plain_source_fork.session_after !== SOURCE;

writeFileSync(`${OUT}/02b.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify({
  source: SOURCE,
  A2: facts.A2_last_turn_drop,
  B2: facts.B2_wrong_declared,
  C2: facts.C2_undeclared_fork,
  D2: facts.D2_in_place,
  E2: facts.E2_plain_source_fork,
  E2_new_is_distinct: facts.E2_new_is_distinct,
}, null, 2));
