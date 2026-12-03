// Q5: how the transcript grows during a turn, and what a concurrent reader sees.
import { Session, transcriptPath } from './lib.mjs';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, rmSync, statSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
mkdirSync(OUT, { recursive: true });
const WORK = '/tmp/tdag-sdk-spike/work/s7';
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const facts = { samples: [] };

const s = new Session({ cwd: WORK, maxTurns: 2 }).start();
const started = Date.now();
const path = () => transcriptPath(WORK, s.sessionId);
const poll = () => {
  const p = path();
  if (!existsSync(p)) return { t: Date.now() - started, exists: false };
  const st = statSync(p);
  const raw = readFileSync(p, 'utf8');
  const lines = raw.split('\n');
  const last = lines.filter(Boolean).slice(-1)[0] ?? '';
  let lastParses = false;
  try { JSON.parse(last); lastParses = true; } catch {}
  return {
    t: Date.now() - started, exists: true, bytes: st.size, rows: lines.filter(Boolean).length,
    lastLineParses: lastParses, lastLineBytes: last.length,
  };
};

// Before the first turn.
facts.before_turn = poll();

const uuid = randomUUID();
const turnPromise = s.send('Write a 600-word story about a lighthouse keeper. Output only the story.', uuid);

let midRead = null;
const timer = setInterval(async () => {
  facts.samples.push(poll());
  if (!midRead && facts.samples.length === Math.floor(20)) {
    try {
      const msgs = await getSessionMessages(s.sessionId, { dir: WORK });
      midRead = {
        t: Date.now() - started,
        count: msgs.length,
        lastRoles: msgs.slice(-3).map((m) => m.message?.role),
        lastText: typeof msgs.at(-1)?.message?.content === 'string' ? msgs.at(-1).message.content.slice(0, 40) : undefined,
      };
    } catch (e) { midRead = { t: Date.now() - started, error: `${e.name}: ${e.message}` }; }
  }
}, 150);

const r = await turnPromise;
clearInterval(timer);
const done = poll();
facts.turn = { uuid, ms: Date.now() - started, subtype: r.result.subtype, user_message_uuid: r.result.user_message_uuid, result_len: r.result.result?.length };
facts.after_turn = done;
facts.midTurnRead = midRead;
facts.firstExistingSample = facts.samples.find((x) => x.exists) ?? null;
facts.firstAssistantSample = null; // rows only; assistant content appears via full read below
facts.maxBytes = Math.max(0, ...facts.samples.filter((x) => x.exists).map((x) => x.bytes));
facts.bytesAtMid = facts.samples[Math.floor(facts.samples.length / 2)];

// A second, quick turn: watch whether the file only grows at turn end.
const samples2 = [];
const t2start = Date.now();
const p2 = s.send('Reply with exactly: quick');
const timer2 = setInterval(() => samples2.push({ ...poll(), t: Date.now() - t2start }), 100);
await p2;
clearInterval(timer2);
facts.secondTurn = { samples: samples2, final: poll() };
await s.close();

writeFileSync(`${OUT}/04.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify({
  before_turn: facts.before_turn,
  turn: facts.turn,
  after_turn: facts.after_turn,
  midTurnRead: facts.midTurnRead,
  sampleCount: facts.samples.length,
  firstExisting: facts.firstExistingSample,
  maxBytes: facts.maxBytes,
  sampleEvery10th: facts.samples.filter((_, i) => i % 10 === 0),
  secondTurnSamples: facts.secondTurn.samples.filter((_, i) => i % 5 === 0),
}, null, 2));
