// Q1: does Options.forkSession copy file-history checkpoints? Session C writes
// a file, forks at the edit turn, then tries rewindFiles in the fork.
import { Session, transcriptPath, fileHistoryDir } from './lib.mjs';
import { mkdirSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
const WORK = '/tmp/tdag-sdk-spike/work/s3';
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
mkdirSync(OUT, { recursive: true });
const facts = {};

const tree = (dir) => existsSync(dir) ? readdirSync(dir) : null;
const tx = (sid, cwd) => {
  const p = transcriptPath(cwd, sid);
  return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).length : 0;
};

// Session C: write then edit.
const c = new Session({ cwd: WORK, maxTurns: 6 }).start();
const w1 = randomUUID();
await c.send('Use the Write tool to create c.txt whose content is exactly: alpha\nDo not use any other tool.', w1);
const w2 = randomUUID();
await c.send('Use the Edit tool to replace alpha with beta in c.txt. Read it first if needed.\nDo not use any other tool.', w2);
facts.session_c = {
  session_id: c.sessionId,
  w1, w2,
  c_txt: readFileSync(join(WORK, 'c.txt'), 'utf8'),
  rows: tx(c.sessionId, WORK),
  file_history: tree(fileHistoryDir(c.sessionId)),
};
await c.close();
await new Promise((r) => setTimeout(r, 500));

// Fork at w2 and try a rewind inside the fork.
const f = new Session({ cwd: WORK, resume: c.sessionId, resumeSessionAt: w2, forkSession: true, maxTurns: 3 }).start();
facts.fork = { new_session_id: null, file_history_before: null, rewind: null };
const f1 = randomUUID();
const r = await f.send('Reply with exactly: forked');
facts.fork.new_session_id = f.sessionId;
facts.fork.is_new = f.sessionId !== c.sessionId;
facts.fork.file_history_before = tree(fileHistoryDir(f.sessionId));
facts.fork.rows = tx(f.sessionId, WORK);
facts.fork.rewind_to_w1 = await f.q.rewindFiles(w1, { dryRun: true });
facts.fork.rewind_to_w2 = await f.q.rewindFiles(w2, { dryRun: true });
facts.fork.rewind_real_to_w1 = await f.q.rewindFiles(w1);
facts.fork.c_txt_after = existsSync(join(WORK, 'c.txt')) ? readFileSync(join(WORK, 'c.txt'), 'utf8') : null;
facts.fork.file_history_after = tree(fileHistoryDir(f.sessionId));
await f.close();

writeFileSync(`${OUT}/01c.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify(facts, null, 2));
