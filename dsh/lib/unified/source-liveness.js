// Source liveness and writer detection (#27).
//
// The provider CLI writes a live-session registry under
// `~/.claude/sessions/<pid>.json` (pid, session id, cwd, process start time,
// and the pid domain). This host capability reads that registry when a caller
// explicitly asks — import, "recheck and take over", or the divergence check
// before a send/fork — and never polls.
//
// The answer is deliberately tri-state (ADR 0003):
//
//   live     a record for the source is proven to be its process → the
//            caller locks the import as `source-busy`;
//   unknown  a matching record's identity cannot be proven, the registry is
//            unreadable or unparsable, a record belongs to another process
//            domain, or the host ledger cannot say whether a record is our
//            own runtime → the caller locks as `unverified`;
//   none     the registry is readable and holds at least one valid record,
//            but none matches → the caller may take an owned lease.
//
// "No record" is never inferred from a missing, empty, or damaged registry.
// The format is undocumented, so read or parse failure never counts as
// absence: a single unreadable, unparsable, or schema-drifted record makes the
// whole read `unknown`. The "at least one valid record" probe keeps an empty
// registry from reading as "nobody is using it". The plugin's own runtime is
// excluded by the injected `isOwnRuntime` binding (production supplies
// `createOwnRuntimePredicate`: process ancestry plus a live managed runtime
// for the provider session) and by the host process's own pid; a ledger
// failure reads as unknown, never as "not ours". `status: "idle"` does not
// unlock a live process: the process can still write.

import { readdir, readFile } from 'node:fs/promises'
import { readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SessionError } from './contract.js'

/** The provider registry directory name under the Claude config dir. */
export const SESSIONS_DIRNAME = 'sessions'

/** The import lock fact each liveness state maps to (ADR 0003). */
export const SOURCE_LOCK_REASON = Object.freeze({
  live: 'source-busy',
  unknown: 'unverified',
  none: null,
})

/** The shared-cwd check result each liveness state maps to. `unverified`
 *  means the caller must ask the user to confirm explicitly. */
export const CWD_CHECK_REASON = Object.freeze({
  live: 'cwd-busy',
  unknown: 'unverified',
  none: null,
})

/** The Claude CLI's live-session registry directory. `CLAUDE_CONFIG_DIR`
 *  moves the whole config directory, so the registry moves with it. */
export function defaultClaudeSessionsDir({ env = process.env, home = homedir() } = {}) {
  const configDir = typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR !== ''
    ? env.CLAUDE_CONFIG_DIR
    : join(home, '.claude')
  return join(configDir, SESSIONS_DIRNAME)
}

/** The pid-domain stamp the CLI writes (`linux:<machine-id>:pid:<ns>`). A
 *  record from another domain names a process we cannot inspect locally. */
export function computePidDomain({ platform, machineId, pidNamespace } = {}) {
  if (!platform) return null
  const parts = [platform]
  if (machineId) parts.push(machineId)
  if (pidNamespace) parts.push(`pid:${pidNamespace}`)
  return parts.join(':')
}

/** The host's own pid domain, computed from `/proc/self/ns/pid` and the
 *  machine id. Returns null where the platform exposes no stable stamp; a
 *  record that carries a domain then reads as `unknown`, never `none`. */
export function defaultPidDomain({
  platform = process.platform,
  readFileSync: readText = readFileSync,
  readlinkSync: readLink = readlinkSync,
} = {}) {
  if (platform !== 'linux') return null
  let machineId = null
  try {
    machineId = readText('/etc/machine-id', 'utf8').trim()
  } catch {
    try {
      machineId = readText('/var/lib/dbus/machine-id', 'utf8').trim()
    } catch {
      machineId = null
    }
  }
  let pidNamespace = null
  try {
    pidNamespace = readLink('/proc/self/ns/pid')
  } catch {
    pidNamespace = null
  }
  if (pidNamespace && pidNamespace.startsWith('pid:')) pidNamespace = pidNamespace.slice('pid:'.length)
  return computePidDomain({ platform, machineId, pidNamespace })
}

/** The process start time as `/proc/<pid>/stat` field 22 (clock ticks since
 *  boot), or null when the process does not exist. A read we cannot perform
 *  throws, so the caller treats it as unprovable rather than absent. */
export function defaultReadProcessStart(pid, {
  platform = process.platform,
  readFileSync: readText = readFileSync,
  kill = process.kill,
} = {}) {
  if (platform !== 'linux') {
    // No /proc: the pid can be alive, but its start time cannot be compared,
    // so the identity is unprovable (undefined), not absent (null).
    try {
      kill(pid, 0)
      return undefined
    } catch (error) {
      return error?.code === 'ESRCH' ? null : undefined
    }
  }
  let stat
  try {
    stat = readText(`/proc/${pid}/stat`, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return null
    throw error
  }
  const close = stat.lastIndexOf(')')
  if (close < 0) throw new Error(`unreadable /proc/${pid}/stat`)
  const fields = stat.slice(close + 2).split(' ')
  // fields[0] is field 3 (state); starttime is field 22 → index 19.
  return fields[19] ?? null
}

function isPid(value) {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(n) && n > 0
}

/** A record is usable when it names a pid and a provider session. A record
 *  without them is schema drift, not evidence of absence. */
function isValidRecord(value) {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && isPid(value.pid)
    && typeof value.sessionId === 'string'
    && value.sessionId !== ''
}

/**
 * @typedef {object} LivenessHolder
 * @property {number} pid
 * @property {string} sessionId
 * @property {string|null} cwd
 * @property {string|null} status - the CLI's reported status; never used to
 *   prove absence (`idle` can still write).
 * @property {'live'|'unknown'|'stale'} proof
 * @property {string|null} why - `cross-domain` or `unprovable-holder` for
 *   `unknown`.
 */

/**
 * @typedef {object} SourceLivenessResult
 * @property {'live'|'unknown'|'none'} state
 * @property {'source-busy'|'unverified'|null} reason - the registry's
 *   `lockReason` for an import.
 * @property {'owned'|'observed'} lease - what the caller may take.
 * @property {LivenessHolder[]} holders - matching records, own runtime
 *   excluded.
 * @property {{ providerRegistry: 'read'|'empty'|'degraded'|'unreadable',
 *   invalid: number, error: string|null, why: string|null }} detail
 */

/**
 * @typedef {object} CwdLivenessResult
 * @property {'live'|'unknown'|'none'} state
 * @property {'cwd-busy'|'unverified'|null} reason
 * @property {boolean} requiresConfirmation - true for `unknown`: the caller
 *   must ask the user before applying a file rewind.
 * @property {LivenessHolder[]} holders
 * @property {{ providerRegistry: 'read'|'empty'|'degraded'|'unreadable',
 *   invalid: number, error: string|null, why: string|null }} detail
 */

/**
 * Create the shared liveness detector.
 *
 * @param {object} [options]
 * @param {string} [options.registryDir] - the provider's live-session registry.
 * @param {number} [options.ownPid] - the host process's pid (excluded).
 * @param {string|null} [options.ownPidDomain] - the host's pid-domain stamp.
 * @param {(record: object) => boolean} [options.isOwnRuntime] - the host
 *   ledger's binding: a registry record that is our own runtime (the pid we
 *   spawned for a bound provider session). The host process's own pid is
 *   always excluded in addition to this predicate. A throwing predicate
 *   reads as unknown, never as "not ours".
 * @param {object} [options.logger] - Cordis-style logger; defaults to console.
 * @returns {{ checkSource: (input: { providerSessionId: string }) => Promise<SourceLivenessResult>, checkCwd: (input: { cwd: string }) => Promise<CwdLivenessResult>, stats: { reads: number } }}
 *   the detector. Each explicit check reads the registry once; nothing polls.
 */
export function createSourceLiveness({
  registryDir = defaultClaudeSessionsDir(),
  ownPid = process.pid,
  ownPidDomain = defaultPidDomain(),
  isOwnRuntime = () => false,
  readDir = readdir,
  readFile: readText = readFile,
  readProcessStart = defaultReadProcessStart,
  logger = console,
} = {}) {
  const stats = { reads: 0 }

  /** Read the provider's live-session registry once. Any unreadable,
   *  unparsable, or schema-drifted record makes the whole read unusable
   *  (`degraded`), because the undocumented format must fail closed. */
  async function readProviderRegistry() {
    stats.reads++
    let names
    try {
      names = await readDir(registryDir)
    } catch (error) {
      return { ok: false, providerRegistry: 'unreadable', records: [], invalid: 0, error }
    }

    const records = []
    let invalid = 0
    for (const entry of [...names].sort()) {
      const name = typeof entry === 'string' ? entry : entry?.name
      if (typeof name !== 'string' || !name.endsWith('.json')) continue
      let raw
      try {
        raw = await readText(join(registryDir, name), 'utf8')
      } catch (error) {
        invalid++
        logger?.warn?.(`[dsh-unified-canvas] liveness record unreadable: ${name}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        invalid++
        logger?.warn?.(`[dsh-unified-canvas] liveness record unparsable: ${name}`)
        continue
      }
      if (!isValidRecord(parsed)) {
        invalid++
        logger?.warn?.(`[dsh-unified-canvas] liveness record has drifted schema: ${name}`)
        continue
      }
      records.push({ ...parsed, pid: Number(parsed.pid) })
    }

    // A damaged record could be the very source we are asking about, so the
    // read never counts as absence.
    if (invalid > 0) {
      return { ok: false, providerRegistry: 'degraded', records, invalid, error: null }
    }
    if (records.length === 0) {
      return { ok: false, providerRegistry: 'empty', records, invalid, error: null }
    }
    return { ok: true, providerRegistry: 'read', records, invalid, error: null }
  }

  /** `own` (the host process or a ledger-bound runtime), `external`, or
   *  `unprovable` when the ledger binding itself fails. An unprovable
   *  binding is never treated as "not ours": it reads as unknown. */
  function ownness(record) {
    if (record.pid === ownPid) return 'own'
    try {
      return isOwnRuntime(record) === true ? 'own' : 'external'
    } catch {
      return 'unprovable'
    }
  }

  /** Prove one matching record: live (pid alive, same start time, same pid
   *  domain), unknown (identity unprovable), or stale (the record's process
   *  is gone or the pid was reused). */
  function proofOf(record) {
    if (!isPid(record.pid)) return { proof: 'unknown', why: 'unprovable-holder' }
    if (record.procStart === undefined || record.procStart === null || record.procStart === '') {
      return { proof: 'unknown', why: 'unprovable-holder' }
    }
    if (typeof record.pidDomain === 'string' && record.pidDomain !== '') {
      if (!ownPidDomain || record.pidDomain !== ownPidDomain) {
        return { proof: 'unknown', why: 'cross-domain' }
      }
    }
    // A record without a domain predates the stamp. Its pid and start time
    // are still checked locally; a record WITH a domain we cannot match is
    // unprovable above, never treated as absent.
    let start
    try {
      start = readProcessStart(record.pid)
    } catch {
      return { proof: 'unknown', why: 'unprovable-holder' }
    }
    if (start === undefined) return { proof: 'unknown', why: 'unprovable-holder' }
    if (start === null) return { proof: 'stale' }
    if (String(start) !== String(record.procStart)) return { proof: 'stale' }
    return { proof: 'live' }
  }

  function classify(matches) {
    const holders = []
    let live = false
    let unknownWhy = null
    for (const record of matches) {
      const owner = ownness(record)
      if (owner === 'own') continue
      const verdict = owner === 'unprovable'
        ? { proof: 'unknown', why: 'ledger-unavailable' }
        : proofOf(record)
      holders.push({
        pid: record.pid,
        sessionId: record.sessionId,
        cwd: typeof record.cwd === 'string' ? record.cwd : null,
        status: typeof record.status === 'string' ? record.status : null,
        proof: verdict.proof,
        why: verdict.why ?? null,
      })
      if (verdict.proof === 'live') live = true
      else if (verdict.proof === 'unknown' && unknownWhy === null) unknownWhy = verdict.why
    }
    if (live) return { state: 'live', holders, why: null }
    if (unknownWhy !== null) return { state: 'unknown', holders, why: unknownWhy }
    return { state: 'none', holders, why: null }
  }

  function detailOf(registry, why) {
    return {
      providerRegistry: registry.providerRegistry,
      invalid: registry.invalid,
      error: registry.error ? (registry.error instanceof Error ? registry.error.message : String(registry.error)) : null,
      why,
    }
  }

  /** Classify one read registry for the records the caller selected. A
   *  registry that cannot be trusted reads as `unknown` regardless of the
   *  matches. */
  function answerOf(registry, records, reasons) {
    if (!registry.ok) {
      return {
        state: 'unknown',
        reason: reasons.unknown,
        holders: [],
        detail: detailOf(registry, `provider-registry-${registry.providerRegistry}`),
      }
    }
    const result = classify(records)
    return {
      state: result.state,
      reason: reasons[result.state],
      holders: result.holders,
      detail: detailOf(registry, result.why),
    }
  }

  /** Read once and classify the records matching `match`. */
  async function evaluate(match, reasons) {
    const registry = await readProviderRegistry()
    return answerOf(registry, registry.ok ? registry.records.filter(match) : [], reasons)
  }

  async function checkSource({ providerSessionId } = {}) {
    if (typeof providerSessionId !== 'string' || providerSessionId === '') {
      throw new SessionError('bad-request', 'checkSource needs a providerSessionId')
    }
    const result = await evaluate(
      (record) => record.sessionId === providerSessionId,
      SOURCE_LOCK_REASON,
    )
    return { ...result, lease: result.state === 'none' ? 'owned' : 'observed' }
  }

  /** The scan path (#41): one registry read, one tri-state answer per source.
   *  A list is not an explicit import decision, so nothing here holds, locks
   *  or writes; the real check still runs at import. */
  async function checkSources(providerSessionIds = []) {
    const ids = [...new Set((Array.isArray(providerSessionIds) ? providerSessionIds : [])
      .filter((id) => typeof id === 'string' && id !== ''))]
    const answers = new Map()
    if (ids.length === 0) return answers
    const registry = await readProviderRegistry()
    for (const id of ids) {
      const records = registry.ok
        ? registry.records.filter((record) => record.sessionId === id)
        : []
      answers.set(id, answerOf(registry, records, SOURCE_LOCK_REASON))
    }
    return answers
  }

  async function checkCwd({ cwd } = {}) {
    if (typeof cwd !== 'string' || cwd === '') {
      throw new SessionError('bad-request', 'checkCwd needs a cwd')
    }
    const result = await evaluate((record) => record.cwd === cwd, CWD_CHECK_REASON)
    return { ...result, requiresConfirmation: result.state === 'unknown' }
  }

  return {
    checkSource,
    checkSources,
    checkCwd,
    /** One registry read per explicit check; there is no polling or cache. */
    get stats() {
      return { reads: stats.reads }
    },
  }
}
