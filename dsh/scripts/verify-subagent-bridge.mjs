// Seam S3 (#50): the subagent bridge against a REAL running harness.
//
// OPT-IN. Not part of any `npm test` gate: it spends one model run, needs a
// live `dsh web` with the canvas plugin mounted, and needs the host's
// subagent adapter (`@deepseek-ai/dsh-subagent-claude-code`) enabled so the
// host-fork fallback is available. Run it by hand:
//
//   node dsh/scripts/verify-subagent-bridge.mjs [sessionId]
//
// Without an argument it creates a blank session on the running harness. It
// dispatches twice through `POST /sessions/<id>/subagent` and reads the run
// ledger back from `GET /sessions/<id>`:
//   1. a normal task: the subagent must report its payload text, `completed`;
//   2. a dispatch with no compiled payload: the runner rejects it, so the run
//      must end `failed` with its reason.
//
// The unattended provider denies interactive tools, but a denial the subagent
// works around still completes with a report, so it is not a reliable smoke
// target; the empty payload is the deterministic failure path.
//
// Env: BRIDGE (default http://127.0.0.1:3080/thoughtdag/api/canvas),
//      BRIDGE_TOKEN (the launch token `dsh web` prints; needed when the host
//      requires authentication — the exchange mints the API cookie),
//      SMOKE_CWD (the new session's working directory; default process.cwd()),
//      SMOKE_PROVIDER (the agent preset the new session runs; default claude),
//      SMOKE_TIMEOUT_MS (default 300000).
import { TERMINAL_SUBAGENT_STATUSES } from '../lib/unified/subagent-driver.js'

const B = (process.env.BRIDGE ?? 'http://127.0.0.1:3080/thoughtdag/api/canvas').replace(/\/+$/, '')
const CWD = process.env.SMOKE_CWD ?? process.cwd()
const PROVIDER = process.env.SMOKE_PROVIDER ?? 'claude'
const TOKEN = process.env.BRIDGE_TOKEN ?? null
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 5 * 60 * 1000)
const TERMINAL = new Set(TERMINAL_SUBAGENT_STATUSES)

let failures = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failures++
  console.log(`${cond ? '✅' : '❌'} ${name}${extra ? ` — ${extra}` : ''}`)
}

/** The signed browser cookie `dsh web` mints at `/?token=...`; the bridge
 *  shares the host's admission, so an authenticated harness needs it. */
let cookie = null
async function signIn() {
  if (TOKEN === null) return
  const origin = new URL(B).origin
  const response = await fetch(`${origin}/?token=${encodeURIComponent(TOKEN)}`, { redirect: 'manual' })
  const minted = response.headers.getSetCookie?.()?.[0]
  if (response.status < 300 || response.status >= 400 || !minted) {
    throw new Error(`token exchange failed: ${response.status} ${response.statusText}`)
  }
  cookie = minted.split(';', 1)[0]
}

async function call(path, init = {}) {
  const response = await fetch(B + path, {
    ...init,
    headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) },
  })
  const text = await response.text()
  let body
  try { body = JSON.parse(text) } catch { body = text }
  // The bridge's HTTP envelope is `{ ok, result }` / `{ ok, error }`; callers
  // here work with the action result directly.
  if (body && typeof body === 'object' && body.ok === true) body = body.result
  return { status: response.status, body }
}
const post = (path, body) => call(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function read(sessionId) {
  const result = await call(`/sessions/${encodeURIComponent(sessionId)}`)
  if (result.status !== 200) throw new Error(`read ${sessionId} failed: ${result.status} ${JSON.stringify(result.body)}`)
  return result.body
}

async function waitFor(sessionId, predicate, what) {
  const deadline = Date.now() + TIMEOUT_MS
  for (;;) {
    const snapshot = await read(sessionId)
    const hit = predicate(snapshot)
    if (hit) return hit
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}; runs: ${JSON.stringify(snapshot.subagentRuns ?? [])}`)
    }
    await sleep(1500)
  }
}

async function dispatch(sessionId, { sourceBranchNodeId, instruction, payload }) {
  const dispatchTurnId = `smoke-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const result = await post(`/sessions/${encodeURIComponent(sessionId)}/subagent`, {
    sourceBranchNodeId, dispatchTurnId, instruction, payload,
  })
  if (result.status !== 200) {
    throw new Error(`dispatch failed: ${result.status} ${JSON.stringify(result.body)}`)
  }
  return { runId: result.body.runId, mode: result.body.mode, dispatchTurnId }
}

/** A new blank session on the running harness. */
async function createSession() {
  const created = await post('/sessions', { provider: PROVIDER, cwd: CWD })
  if (created.status !== 200 || typeof created.body?.sessionId !== 'string') {
    throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`)
  }
  return created.body.sessionId
}

await signIn()
const sessionId = process.argv[2] ?? await createSession()
console.log(`session: ${sessionId}`)
const capabilities = (await read(sessionId)).capabilities ?? {}
ok('the host advertises the subagent action', capabilities.nativeSubagent === true,
  JSON.stringify(capabilities))
if (capabilities.nativeSubagent !== true) {
  console.log('No subagent runner is configured. Enable the host-fork fallback by installing')
  console.log('@deepseek-ai/dsh-subagent-claude-code in the harness profile.')
  process.exit(1)
}

console.log('\n== 1. a completed dispatch ==')
{
  const run = await dispatch(sessionId, {
    sourceBranchNodeId: 'smoke-branch',
    instruction: 'Use the Agent tool: read the canvas branch, follow it, and report.',
    payload: 'This is a smoke test. Reply with exactly the word DONE and change nothing.',
  })
  console.log(`run ${run.runId} (${run.mode})`)
  const settled = await waitFor(sessionId, (snapshot) => {
    const record = (snapshot.subagentRuns ?? []).find((entry) => entry.runId === run.runId)
    return record && TERMINAL.has(record.status) ? record : null
  }, `run ${run.runId} to settle`)
  ok('the run completes', settled.status === 'completed', JSON.stringify(settled))
  ok('the report comes back on the run', typeof settled.result === 'string' && settled.result.trim() !== '',
    JSON.stringify(settled.result))
  ok('the dispatch turn anchors the run', settled.dispatchTurnId === run.dispatchTurnId)
}

console.log('\n== 2. a failed dispatch ==')
{
  const run = await dispatch(sessionId, {
    sourceBranchNodeId: 'smoke-branch-failed',
    instruction: 'Use the Agent tool to run the branch task.',
    payload: '',
  })
  console.log(`run ${run.runId} (${run.mode})`)
  const settled = await waitFor(sessionId, (snapshot) => {
    const record = (snapshot.subagentRuns ?? []).find((entry) => entry.runId === run.runId)
    return record && TERMINAL.has(record.status) ? record : null
  }, `run ${run.runId} to settle`)
  ok('an empty payload fails the run with its reason',
    settled.status === 'failed' && typeof settled.error === 'string' && settled.error !== '',
    JSON.stringify(settled))
}

console.log(`\n${failures === 0 ? 'smoke passed' : `${failures} check(s) failed`}`)
process.exit(failures === 0 ? 0 : 1)
