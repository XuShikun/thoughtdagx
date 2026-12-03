// Q5 cross-process: do the SDK and the CLI read/write the same transcript?
import { Session, transcriptPath } from './lib.mjs';
import { getSessionMessages, getSessionInfo, listSessions } from '@anthropic-ai/claude-agent-sdk';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
const WORK = '/tmp/tdag-sdk-spike/work/s11';
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
mkdirSync(OUT, { recursive: true });
const HOME = '/tmp/tdag-sdk-spike/home';
const facts = {};

function cli(args) {
  return execFileSync('claude', args, {
    cwd: WORK, encoding: 'utf8', timeout: 180000,
    env: { ...process.env, HOME, CLAUDE_CONFIG_DIR: `${HOME}/.claude` },
  });
}

// 1. SDK creates a session.
const s = new Session({ cwd: WORK, maxTurns: 2 }).start();
const r1 = await s.send('Reply with exactly: sdk-one');
await s.close();
await new Promise((r) => setTimeout(r, 500));
facts.sdk_session = { id: s.sessionId, result: r1.result.result, path: transcriptPath(WORK, s.sessionId), exists: existsSync(transcriptPath(WORK, s.sessionId)) };

// 2. The CLI resumes it.
let cliOut, cliErr;
try { cliOut = cli(['-p', 'Reply with exactly: cli-two', '--resume', s.sessionId, '--output-format', 'json']); }
catch (e) { cliErr = { status: e.status, stdout: String(e.stdout ?? '').slice(0, 500), stderr: String(e.stderr ?? '').slice(0, 500) }; }
facts.cli_resume = { out: cliOut?.slice(0, 400), err: cliErr };
facts.after_cli_messages = (await getSessionMessages(s.sessionId, { dir: WORK })).map((m) => ({
  role: m.message?.role, uuid: m.uuid, text: typeof m.message?.content === 'string' ? m.message.content : undefined,
}));

// 3. The CLI creates a session; the SDK reads it.
const cliSid = randomUUID();
let created;
try { created = cli(['-p', 'Reply with exactly: cli-three', '--session-id', cliSid, '--output-format', 'json']); }
catch (e) { created = `ERROR ${e.status}: ${String(e.stderr ?? '').slice(0, 300)}`; }
facts.cli_created = { id: cliSid, out: String(created).slice(0, 300), path: transcriptPath(WORK, cliSid), exists: existsSync(transcriptPath(WORK, cliSid)) };
facts.sdk_reads_cli_session = (await getSessionMessages(cliSid, { dir: WORK })).map((m) => ({
  role: m.message?.role, uuid: m.uuid, text: typeof m.message?.content === 'string' ? m.message.content : undefined,
}));
try { facts.sdk_session_info = await getSessionInfo(cliSid, { dir: WORK }); } catch (e) { facts.sdk_session_info = `${e.name}: ${e.message}`; }
try { facts.sdk_list = (await listSessions({ dir: WORK })).map((x) => ({ id: x.sessionId ?? x.id, summary: x.summary?.slice(0, 40) })); }
catch (e) { facts.sdk_list = `${e.name}: ${e.message}`; }

writeFileSync(`${OUT}/07.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify(facts, null, 2));
