// Q3 nuance: when does Options.forkSession preserve UUIDs vs. remap + stamp
// forkedFrom? Take a plain session, fork it, then fork the fork.
import { Session, transcriptPath } from './lib.mjs';
import { forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

const OUT = '/tmp/tdag-sdk-spike/out';
const WORK = '/tmp/tdag-sdk-spike/work/s4';
mkdirSync(OUT, { recursive: true });
const prev = JSON.parse(readFileSync(`${OUT}/02.json`, 'utf8'));
const SOURCE = prev.source.session_id; // plain session, 3 turns
const prevB = JSON.parse(readFileSync(`${OUT}/02b.json`, 'utf8'));
const FIRST_FORK = prevB.E2_plain_source_fork.session_after; // Options.forkSession of plain source, no stamps

function rows(sid) {
  const p = transcriptPath(WORK, sid);
  if (!existsSync(p)) return { exists: false };
  const parsed = readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  return {
    rows: parsed.length,
    messages: parsed.filter((r) => (r.type === 'user' || r.type === 'assistant') && r.uuid).map((r) => ({
      type: r.type, uuid: r.uuid, parentUuid: r.parentUuid,
      text: typeof r.message?.content === 'string' ? r.message.content : r.message?.content?.find?.((b) => b.type === 'text')?.text,
      forkedFrom: r.forkedFrom,
    })),
  };
}
function points(msgs) {
  const idx = (t) => msgs.findIndex((m) => typeof m.message?.content === 'string' && m.message.content.startsWith(t));
  const lastAssistantAfter = (i) => {
    let last = null;
    for (let j = i + 1; j < msgs.length; j++) {
      if (msgs[j].message?.role === 'user') break;
      if (msgs[j].message?.role === 'assistant') last = msgs[j];
    }
    return last?.uuid;
  };
  const p = {};
  msgs.forEach((m, i) => { if (typeof m.message?.content === 'string') p[m.message.content.slice(0, 30)] = { uuid: m.uuid, assistant: lastAssistantAfter(i) }; });
  return p;
}

const facts = {};
// Source and first fork lineage.
facts.plain_source = { id: SOURCE, rows: rows(SOURCE) };
facts.first_fork = { id: FIRST_FORK, rows: rows(FIRST_FORK) };
const firstMsgs = await getSessionMessages(FIRST_FORK, { dir: WORK });
const fp = points(firstMsgs);
facts.first_fork_points = fp;

// Fork the fork at its turn-2 assistant.
const forkPoint = Object.values(fp).find((v) => v.assistant)?.assistant ?? null;
// pick the assistant of the "two" turn if present
const two = Object.entries(fp).find(([k]) => k.includes('two'))?.[1];
facts.fork_point = two?.assistant ?? forkPoint;
const s = new Session({ cwd: WORK, resume: FIRST_FORK, resumeSessionAt: facts.fork_point, forkSession: true, maxTurns: 2 }).start();
const r = await s.send('Reply with exactly: second-fork');
await s.close();
await new Promise((r) => setTimeout(r, 500));
facts.second_fork = { id: s.sessionId, result: r.result.result, rows: rows(s.sessionId) };

// Standalone fork at an assistant uuid: fresh UUIDs + stamps?
const f = await forkSession(SOURCE, { dir: WORK, upToMessageId: (await getSessionMessages(SOURCE, { dir: WORK }))[2]?.uuid });
facts.standalone_fork_at_assistant = { id: f.sessionId, rows: rows(f.sessionId) };

writeFileSync(`${OUT}/08.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify({
  plain_source_id: SOURCE,
  plain_source_stamps: facts.plain_source.rows.messages.filter((m) => m.forkedFrom).length,
  first_fork_id: FIRST_FORK,
  first_fork_stamps: facts.first_fork.rows.messages.filter((m) => m.forkedFrom).length,
  first_fork_uuids: facts.first_fork.rows.messages.map((m) => ({ t: m.type, u: m.uuid.slice(0, 8), text: (m.text || '').slice(0, 10) })),
  fork_point: facts.fork_point,
  second_fork_id: facts.second_fork.id,
  second_fork_stamps: facts.second_fork.rows.messages.filter((m) => m.forkedFrom).length,
  second_fork_chain: facts.second_fork.rows.messages.map((m) => ({ t: m.type, u: m.uuid.slice(0, 8), text: (m.text || '').slice(0, 10), from: m.forkedFrom ? m.forkedFrom.messageUuid.slice(0, 8) : null })),
  standalone_at_assistant: {
    id: facts.standalone_fork_at_assistant.id,
    stamps: facts.standalone_fork_at_assistant.rows.messages.filter((m) => m.forkedFrom).length,
    chain: facts.standalone_fork_at_assistant.rows.messages.map((m) => ({ t: m.type, u: m.uuid.slice(0, 8), from: m.forkedFrom ? m.forkedFrom.messageUuid.slice(0, 8) : null })),
  },
}, null, 2));
