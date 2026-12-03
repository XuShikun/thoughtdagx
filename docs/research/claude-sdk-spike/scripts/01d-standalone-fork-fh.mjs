// Q1 addendum: does the standalone forkSession() copy file-history
// checkpoints, and can the fork rewind to a user message created before it?
import { Session, transcriptPath, fileHistoryDir } from './lib.mjs';
import { forkSession } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
const WORK = '/tmp/tdag-sdk-spike/work/s12';
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const tree = (d) => (existsSync(d) ? readdirSync(d) : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const facts = {};

// Source session writes and edits a file, so it owns a file-history dir.
const s = new Session({ cwd: WORK, maxTurns: 6 }).start();
const w1 = randomUUID();
await s.send('Use the Write tool to create d.txt whose content is exactly: alpha\nDo not use any other tool.', w1);
const w2 = randomUUID();
await s.send('Use the Edit tool to replace alpha with beta in d.txt.\nDo not use any other tool.', w2);
facts.source = {
  id: s.sessionId, w1, w2,
  file: readFileSync(join(WORK, 'd.txt'), 'utf8'),
  file_history: tree(fileHistoryDir(s.sessionId)),
};
await s.close();
await sleep(500);

// Standalone fork: new session file; is file-history copied with it?
const f = await forkSession(s.sessionId, { dir: WORK });
const rows = existsSync(transcriptPath(WORK, f.sessionId))
  ? readFileSync(transcriptPath(WORK, f.sessionId), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : [];
facts.fork = {
  sessionId: f.sessionId,
  transcript_exists: existsSync(transcriptPath(WORK, f.sessionId)),
  file_history: tree(fileHistoryDir(f.sessionId)),
  copied_user_rows: rows.filter((r) => r.type === 'user').map((r) => ({ uuid: r.uuid, forkedFrom: r.forkedFrom })),
};

// Resume the fork and try rewinding to the pre-fork user message, by the
// original uuid and by the fork's own uuid.
const g = new Session({ cwd: WORK, resume: f.sessionId, maxTurns: 2 }).start();
const forkUuid = rows.find((r) => r.type === 'user' && r.forkedFrom?.messageUuid === w1)?.uuid ?? null;
facts.rewind_by_original_uuid = await g.q.rewindFiles(w1, { dryRun: true }).catch((e) => ({ threw: `${e.name}: ${e.message}` }));
facts.rewind_by_fork_uuid = forkUuid
  ? await g.q.rewindFiles(forkUuid, { dryRun: true }).catch((e) => ({ threw: `${e.name}: ${e.message}` }))
  : 'no forked uuid for w1';
facts.rewind_by_original_real = await g.q.rewindFiles(w1, { dryRun: false }).catch((e) => ({ threw: `${e.name}: ${e.message}` }));
facts.d_after_real = existsSync(join(WORK, 'd.txt')) ? readFileSync(join(WORK, 'd.txt'), 'utf8') : null;
facts.fork_file_history_after = tree(fileHistoryDir(f.sessionId));
await g.close();

writeFileSync(`${OUT}/01d.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify(facts, null, 2));
