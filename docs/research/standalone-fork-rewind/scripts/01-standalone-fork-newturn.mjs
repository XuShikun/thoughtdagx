// Ticket #17: standalone forkSession() child -> does a NEW turn get its own
// file-history checkpoint, and can rewindFiles() restore it?
//
// Layout (fixed): /tmp/tdag-fork-rewind/{home,work,out,scripts}
// Run: HOME=/tmp/tdag-fork-rewind/home node scripts/01-standalone-fork-newturn.mjs
import { query, forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import {
  mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const CONFIG_HOME = '/tmp/tdag-fork-rewind/home';
const WORK = '/tmp/tdag-fork-rewind/work/s1';
const OUT = '/tmp/tdag-fork-rewind/out';
const CLAUDE_BIN = process.env.CLAUDE_BIN
  || '/home/10308097@zte.intra/.config/nvm/versions/node/v26.13.1/bin/claude';

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function childEnv(extra = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^CLAUDE/i.test(k)),
  );
  env.HOME = CONFIG_HOME;
  return { ...env, ...extra };
}

function scopedTools(workDir) {
  const root = resolve(workDir) + '/';
  const inside = (p) => typeof p === 'string' && resolve(p).startsWith(root);
  return async (name, input) => {
    if (['Write', 'Edit', 'Read', 'NotebookEdit'].includes(name)) {
      const p = input?.file_path ?? input?.notebook_path;
      if (inside(p)) return { behavior: 'allow', updatedInput: input };
      return { behavior: 'deny', message: `outside work dir: ${p}` };
    }
    return { behavior: 'deny', message: `tool not allowed in this experiment: ${name}` };
  };
}

function transcriptPath(cwd, sessionId) {
  const enc = cwd.replace(/[^A-Za-z0-9]/g, '-');
  return `${CONFIG_HOME}/.claude/projects/${enc}/${sessionId}.jsonl`;
}

function fileHistoryDir(sessionId) {
  return `${CONFIG_HOME}/.claude/file-history/${sessionId}`;
}

function tree(dir) {
  if (!existsSync(dir)) return null;
  return readdirSync(dir).map((name) => {
    const p = join(dir, name);
    const st = statSync(p);
    return { name, size: st.size, mtime: st.mtimeMs };
  });
}

function transcriptFacts(cwd, sessionId) {
  const p = transcriptPath(cwd, sessionId);
  if (!existsSync(p)) return { path: p, exists: false };
  const rows = readFileSync(p, 'utf8').split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return { __parseError: true }; }
  });
  return {
    path: p,
    exists: true,
    bytes: statSync(p).size,
    rowCount: rows.length,
    userRows: rows.filter((r) => r.type === 'user' && r.message)
      .map((r) => ({ uuid: r.uuid, parentUuid: r.parentUuid, forkedFrom: r.forkedFrom ?? null })),
    checkpointRows: rows.filter((r) => String(r.type).startsWith('file-history'))
      .map((r) => ({ type: r.type, messageId: r.messageId, uuid: r.uuid,
        snapshot: r.snapshot ? Object.keys(r.snapshot) : undefined })),
  };
}

function userMessage(text, uuid = randomUUID()) {
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid };
}

class Session {
  constructor(options) {
    this.options = options;
    this.pending = [];
    this.waiters = [];
    this.closed = false;
    this.turns = [];
    this.sessionId = null;
    this.messages = [];
    this.ended = false;
  }
  #push(msg) { const w = this.waiters.shift(); if (w) w(msg); else this.pending.push(msg); }
  #next() {
    if (this.pending.length) return Promise.resolve(this.pending.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((r) => this.waiters.push(r));
  }
  async *#input() {
    while (true) { const msg = await this.#next(); if (msg === null) return; yield msg; }
  }
  start() {
    const input = this.#input();
    this.q = query({ prompt: input, options: {
      cwd: this.options.cwd,
      env: childEnv(this.options.env),
      settingSources: [],
      pathToClaudeCodeExecutable: CLAUDE_BIN,
      canUseTool: scopedTools(this.options.cwd),
      maxTurns: this.options.maxTurns ?? 8,
      enableFileCheckpointing: this.options.enableFileCheckpointing !== false,
      ...(this.options.resume ? { resume: this.options.resume } : {}),
    } });
    this.consumer = (async () => {
      for await (const m of this.q) {
        this.messages.push(m);
        if (!this.sessionId && m.session_id) this.sessionId = m.session_id;
        if (m.type === 'result') {
          const t = this.turns.find((x) => x.done === false);
          if (t) { t.result = m; t.done = true; t.resolve(m); }
        }
      }
      this.ended = true;
    })().catch((e) => { this.ended = true; this.endError = e; });
    return this;
  }
  send(text, uuid = randomUUID()) {
    const msg = userMessage(text, uuid);
    let resolveResult;
    const p = new Promise((r) => (resolveResult = r));
    const turn = { text, uuid, done: false, resolve: resolveResult, result: null };
    this.turns.push(turn);
    this.#push(msg);
    return p.then((result) => ({ uuid, result, sessionId: result.session_id ?? this.sessionId }));
  }
  async close() {
    this.closed = true;
    for (const w of this.waiters) w(null);
    this.waiters = [];
    try { await this.consumer; } catch {}
  }
}

const facts = {};
const log = (k, v) => { facts[k] = v; console.log('###', k, JSON.stringify(v, null, 2)); };

// --- Source session: two checkpointed turns ---
const w1 = randomUUID();
const w2 = randomUUID();
const src = new Session({ cwd: WORK, maxTurns: 8 }).start();
await src.send('Use the Write tool to create f.txt whose content is exactly: one\nDo not use any other tool.', w1);
await src.send('Use the Edit tool to replace one with two in f.txt.\nDo not use any other tool.', w2);
const sourceId = src.sessionId;
log('source', {
  sessionId: sourceId,
  w1, w2,
  f_content: readFileSync(join(WORK, 'f.txt'), 'utf8'),
  file_history: tree(fileHistoryDir(sourceId)),
  transcript: transcriptFacts(WORK, sourceId),
});
await src.close();
await sleep(500);

// --- Standalone fork: new transcript, no file-history copy ---
const forked = await forkSession(sourceId, { dir: WORK });
const childId = forked.sessionId;
const childRows = await getSessionMessages(childId, { dir: WORK });
const childUserMsgs = childRows.filter((r) => r.type === 'user');
const remappedW1 = childUserMsgs.find((r) => JSON.stringify(r.message).includes('create f.txt'))?.uuid ?? null;
log('fork', {
  sourceId, childId,
  child_file_history: tree(fileHistoryDir(childId)),
  child_transcript: transcriptFacts(WORK, childId),
  child_user_uuids: childUserMsgs.map((r) => ({ uuid: r.uuid, snippet: JSON.stringify(r.message).slice(0, 80) })),
  remappedW1,
  getSessionMessages_count: childRows.length,
});

// --- Child resumes and runs a NEW turn ---
const w3 = randomUUID();
const child = new Session({ cwd: WORK, resume: childId, maxTurns: 8 }).start();
const r3 = await child.send('Use the Edit tool to replace two with three in f.txt.\nDo not use any other tool.', w3);
log('child_new_turn', {
  requestedUuid: w3,
  result_subtype: r3.result?.subtype,
  is_error: r3.result?.is_error,
  user_message_uuid: r3.result?.user_message_uuid,
  session_id: r3.sessionId,
  f_content: readFileSync(join(WORK, 'f.txt'), 'utf8'),
  child_file_history_after_turn: tree(fileHistoryDir(childId)),
  child_transcript_after_turn: transcriptFacts(WORK, childId),
});

// --- Rewind attempts in the child ---
const dryInheritedOriginal = await child.q.rewindFiles(w1, { dryRun: true }).catch((e) => ({ threw: `${e.name}: ${e.message}` }));
const dryInheritedRemapped = remappedW1
  ? await child.q.rewindFiles(remappedW1, { dryRun: true }).catch((e) => ({ threw: `${e.name}: ${e.message}` }))
  : 'no remapped uuid';
const dryNewTurn = await child.q.rewindFiles(w3, { dryRun: true }).catch((e) => ({ threw: `${e.name}: ${e.message}` }));
log('rewind_dry_run', {
  inherited_original_uuid: dryInheritedOriginal,
  inherited_remapped_uuid: dryInheritedRemapped,
  new_turn_uuid: dryNewTurn,
  f_content_before_real: readFileSync(join(WORK, 'f.txt'), 'utf8'),
});

const realNewTurn = await child.q.rewindFiles(w3, { dryRun: false }).catch((e) => ({ threw: `${e.name}: ${e.message}` }));
log('rewind_real_new_turn', {
  result: realNewTurn,
  f_content_after_real: readFileSync(join(WORK, 'f.txt'), 'utf8'),
  child_file_history_after_rewind: tree(fileHistoryDir(childId)),
});

// --- Can the child redo again? (new turn after a rewind, then rewind again) ---
const w5 = randomUUID();
const r5 = await child.send('Use the Edit tool to replace two with four in f.txt.\nDo not use any other tool.', w5);
const fAfterTurn5 = readFileSync(join(WORK, 'f.txt'), 'utf8');
const dryW5 = await child.q.rewindFiles(w5, { dryRun: true }).catch((e) => ({ threw: `${e.name}: ${e.message}` }));
const realW5 = await child.q.rewindFiles(w5, { dryRun: false }).catch((e) => ({ threw: `${e.name}: ${e.message}` }));
log('child_second_rewind', {
  requestedUuid: w5,
  result_subtype: r5.result?.subtype,
  f_content_after_turn5: fAfterTurn5,
  dry_w5: dryW5,
  real_w5: realW5,
  f_content_after_second_rewind: readFileSync(join(WORK, 'f.txt'), 'utf8'),
  child_file_history_final: tree(fileHistoryDir(childId)),
});

await child.close();
await sleep(300);

// --- Control: what if checkpointing is NOT enabled in the child resume? ---
const w6 = randomUUID();
const childNoCp = new Session({ cwd: WORK, resume: childId, maxTurns: 8, enableFileCheckpointing: false }).start();
const r6 = await childNoCp.send('Say the single word: ok. Do not use any tool.', w6);
const dryNoCp = await childNoCp.q.rewindFiles(w6, { dryRun: true }).catch((e) => ({ threw: `${e.name}: ${e.message}` }));
log('child_without_checkpointing', {
  result_subtype: r6.result?.subtype,
  dry_w6: dryNoCp,
});
await childNoCp.close();

writeFileSync(`${OUT}/01-standalone-fork-newturn.json`, JSON.stringify({ facts, messages: {
  child_tail: child.messages.slice(-6).map((m) => ({ type: m.type, subtype: m.subtype, uuid: m.uuid })),
} }, null, 2));
console.log('WROTE', `${OUT}/01-standalone-fork-newturn.json`);
