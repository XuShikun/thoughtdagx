// Q6: one session's process footprint, cancel by abortController, and
// Query.interrupt() on a running turn.
import { Session, transcriptPath } from './lib.mjs';
import { execSync } from 'node:child_process';
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const OUT = '/tmp/tdag-sdk-spike/out';
mkdirSync(OUT, { recursive: true });
const WORK = '/tmp/tdag-sdk-spike/work/s8';
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const facts = {};

function processes() {
  const out = execSync('ps -eo pid,ppid,rss,etime,args', { encoding: 'utf8' });
  const all = out.split('\n').slice(1).map((l) => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return m && { pid: +m[1], ppid: +m[2], rssKb: +m[3], etime: m[4], cmd: m[5] };
  }).filter(Boolean);
  const descendants = [];
  const collect = (pid) => { for (const p of all.filter((x) => x.ppid === pid)) { descendants.push(p); collect(p.pid); } };
  collect(process.pid);
  return {
    claude: descendants.filter((p) => /claude|agent-sdk/.test(p.cmd)).map((p) => ({ pid: p.pid, ppid: p.ppid, rssKb: p.rssKb, etime: p.etime, cmd: p.cmd.slice(0, 140) })),
    others: descendants.filter((p) => !/claude|agent-sdk/.test(p.cmd)).map((p) => ({ pid: p.pid, ppid: p.ppid, rssKb: p.rssKb, cmd: p.cmd.slice(0, 100) })),
    descendants: descendants.length,
  };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const settle = (p, ms) => Promise.race([
  p.then((r) => ({ state: 'resolved', result: { subtype: r.result.subtype, is_error: r.result.is_error, text: r.result.result?.slice(0, 60), uuid: r.result.user_message_uuid } })),
  new Promise((res) => setTimeout(() => res({ state: 'pending' }), ms)),
]);

// ── normal spawn cost ──
const spawnStart = Date.now();
const s = new Session({ cwd: WORK, maxTurns: 2 }).start();
const t1 = await s.send('Reply with exactly: one');
facts.spawn_to_result_ms = Date.now() - spawnStart;
facts.during_first_turn = processes();
const pid = facts.during_first_turn.claude[0]?.pid ?? null;
facts.proc_present = pid ? alive(pid) : null;
await s.close();
await new Promise((r) => setTimeout(r, 1000));
facts.after_close = { pid, alive: pid ? alive(pid) : null, processes: processes() };

// ── cancel by abortController ──
const ac = new AbortController();
const c = new Session({ cwd: WORK, maxTurns: 3, extraOptions: { abortController: ac } }).start();
const cStart = Date.now();
const pending = c.send('Count slowly from 1 to 300, one number per line.');
await new Promise((r) => setTimeout(r, 1500));
facts.before_abort = processes();
const cpid = facts.before_abort.claude[0]?.pid ?? null;
ac.abort();
facts.abort = { at: Date.now() - cStart, settle: await settle(pending, 5000) };
await new Promise((r) => setTimeout(r, 1000));
facts.after_abort = {
  consumerEnded: c.ended, endError: c.endError ? `${c.endError.name}: ${c.endError.message}` : null,
  pidAlive: cpid ? alive(cpid) : null, processes: processes(),
  messagesSeen: c.messages.length,
};
try { await c.close(); } catch (e) { facts.closeAfterAbortError = `${e.name}: ${e.message}`; }

// ── interrupt() mid-turn ──
const i = new Session({ cwd: WORK, maxTurns: 3 }).start();
const iStart = Date.now();
const ipending = i.send('Count slowly from 1 to 300, one number per line.');
await new Promise((r) => setTimeout(r, 1500));
facts.before_interrupt = processes();
await i.q.interrupt();
facts.interrupt = { at: Date.now() - iStart, settle: await settle(ipending, 8000) };
await new Promise((r) => setTimeout(r, 1000));
facts.after_interrupt = {
  consumerEnded: i.ended, endError: i.endError ? `${i.endError.name}: ${i.endError.message}` : null,
  processes: processes(),
  messagesSeen: i.messages.length,
  tailTypes: i.messages.slice(-6).map((m) => `${m.type}${m.subtype ? ':' + m.subtype : ''}`),
};
try { await i.close(); } catch (e) { facts.closeAfterInterruptError = `${e.name}: ${e.message}`; }

// Transcript tails.
function tail(sessionId) {
  const p = transcriptPath(WORK, sessionId);
  if (!existsSync(p)) return { exists: false };
  const rows = readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { __bad: true }; } });
  return {
    rows: rows.length, bad: rows.filter((r) => r.__bad).length,
    tail: rows.slice(-8).map((r) => ({ type: r.type, subtype: r.subtype, is_error: r.is_error, uuid: r.uuid, interrupted: r.interrupted, message: typeof r.message?.content === 'string' ? r.message.content.slice(0, 50) : undefined })),
  };
}
facts.cancelled_transcript = tail(c.sessionId);
facts.interrupted_transcript = tail(i.sessionId);

writeFileSync(`${OUT}/05.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify(facts, null, 2));
