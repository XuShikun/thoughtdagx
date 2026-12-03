// Minimal smoke: can the installed SDK 0.3.335 reach the configured gateway
// and run one turn? Parameterized separately from the file-checkpoint tests.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'tdag-smoke-'));
// Strip the harness's own CLAUDE* vars from the child, keep the gateway auth.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^CLAUDE/i.test(k))
);
cleanEnv.PATH = process.env.PATH;
cleanEnv.HOME = process.env.HOME;

const started = Date.now();
for await (const m of query({
  prompt: 'Reply with exactly: pong',
  options: {
    cwd,
    env: cleanEnv,
    settingSources: [],
    // No tool use in this connectivity check: every tool request is denied.
    canUseTool: async (name) => ({ behavior: 'deny', message: `smoke does not use tools (${name})` }),
    maxTurns: 1,
  },
})) {
  if (m.type === 'system' && m.subtype === 'init') {
    console.log('INIT', JSON.stringify({ session_id: m.session_id, model: m.model, cwd: m.cwd, tools: m.tools?.length }));
  } else if (m.type === 'result') {
    console.log('RESULT', JSON.stringify({ subtype: m.subtype, result: m.result, is_error: m.is_error, uuid: m.user_message_uuid, ms: Date.now() - started }));
  } else if (m.type === 'assistant') {
    const text = m.message?.content?.filter((b) => b.type === 'text').map((b) => b.text).join('');
    console.log('ASSISTANT', JSON.stringify({ text, uuid: m.uuid, session_id: m.session_id }));
  }
}
console.log('cwd', cwd);
