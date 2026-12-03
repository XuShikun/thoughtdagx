// Shared harness for the Agent SDK 0.3.335 spike (ticket #8).
// One Session drives one CLI process over streaming input, so a turn's result
// and the live control channel (rewindFiles) can be used in the same process.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

export const CONFIG_HOME = '/tmp/tdag-sdk-spike/home';

export function childEnv(extra = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^CLAUDE/i.test(k))
  );
  env.HOME = CONFIG_HOME;
  return { ...env, ...extra };
}

// Approve only file tools that touch a path inside the session's work dir.
// Everything else is denied; no shell runs in this spike.
export function scopedTools(workDir) {
  const root = resolve(workDir) + '/';
  const inside = (p) => typeof p === 'string' && resolve(p).startsWith(root);
  return async (name, input) => {
    if (name === 'Write' || name === 'Edit' || name === 'Read' || name === 'NotebookEdit') {
      const p = input?.file_path ?? input?.notebook_path;
      if (inside(p)) return { behavior: 'allow', updatedInput: input };
      return { behavior: 'deny', message: `outside work dir: ${p}` };
    }
    return { behavior: 'deny', message: `tool not allowed in spike: ${name}` };
  };
}

export function transcriptPath(cwd, sessionId) {
  const enc = cwd.replace(/[^A-Za-z0-9]/g, '-');
  return `${CONFIG_HOME}/.claude/projects/${enc}/${sessionId}.jsonl`;
}

export function fileHistoryDir(sessionId) {
  return `${CONFIG_HOME}/.claude/file-history/${sessionId}`;
}

export function userMessage(text, uuid = randomUUID()) {
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid };
}

export class Session {
  constructor(options) {
    this.options = options;
    this.pending = [];        // user messages waiting to be yielded
    this.waiters = [];        // resolvers waiting for a pending message
    this.closed = false;
    this.turns = [];          // per-turn results
    this.sessionId = null;       // always take the CLI's init session_id
    this.requestedResume = options.resume ?? options.sessionId ?? null;
    this.messages = [];
    this.ended = false;
  }

  #push(msg) {
    const w = this.waiters.shift();
    if (w) w(msg); else this.pending.push(msg);
  }

  #next() {
    if (this.pending.length) return Promise.resolve(this.pending.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((r) => this.waiters.push(r));
  }

  async *#input() {
    while (true) {
      const msg = await this.#next();
      if (msg === null) return;
      yield msg;
    }
  }

  start() {
    const input = this.#input();
    this.q = query({ prompt: input, options: {
      cwd: this.options.cwd,
      env: childEnv(this.options.env),
      settingSources: [],
      canUseTool: scopedTools(this.options.cwd),
      maxTurns: this.options.maxTurns ?? 8,
      ...(this.options.resume ? { resume: this.options.resume } : {}),
      ...(this.options.resumeSessionAt ? { resumeSessionAt: this.options.resumeSessionAt } : {}),
      ...(this.options.resumeDropsTurn ? { resumeDropsTurn: this.options.resumeDropsTurn } : {}),
      ...(this.options.forkSession ? { forkSession: true } : {}),
      ...(this.options.enableFileCheckpointing === false ? {} : { enableFileCheckpointing: true }),
      ...(this.options.extraOptions ?? {}),
    }});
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

  // Send one user turn; resolves with the SDK result message.
  send(text, uuid = randomUUID()) {
    const msg = userMessage(text, uuid);
    let resolveResult;
    const p = new Promise((r) => (resolveResult = r));
    const turn = { text, uuid, done: false, resolve: resolveResult, result: null, sentAt: Date.now() };
    this.turns.push(turn);
    this.#push(msg);
    return p.then((result) => {
      turn.sessionId = result.session_id ?? this.sessionId;
      return { uuid, result, sessionId: turn.sessionId, turn };
    });
  }

  async close() {
    this.closed = true;
    for (const w of this.waiters) w(null);
    this.waiters = [];
    try { await this.consumer; } catch {}
    return this;
  }
}
