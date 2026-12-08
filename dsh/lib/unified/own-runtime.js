// The own-runtime binding for the shared writer detector (#40, ADR 0003).
//
// The provider CLI's live registry names a pid; excluding "our own runtime"
// therefore needs a proof that the pid belongs to a runtime this plugin
// manages. Neither fact alone is enough:
//
//   - pid ancestry alone proves the process was spawned under this host, but
//     a CLI run in a DSH terminal is also a descendant and must stay an
//     external writer;
//   - the provider-session link alone names a session a runtime serves, but a
//     second CLI can resume the same provider session, which is exactly the
//     `source-busy` case.
//
// The predicate requires both: the record's process is in this host's tree
// AND its provider session is currently served by one of the runtime
// manager's live runtimes. A CLI wrapper may spawn the native binary as its
// own child, so the walk follows any depth; a cycle or an unreadable parent
// chain is "not ours", never an error that silently unlocks.
//
// Failure stays conservative: an unreadable registry or an unprovable link
// leaves the record in the detector's normal tri-state (a live record then
// locks as `source-busy`). Only a proven managed runtime is excluded.

import { readFileSync } from 'node:fs'
import { defaultPidDomain } from './source-liveness.js'

/**
 * Read the parent pid from `/proc/<pid>/stat` (field 4). A missing process
 * answers `null`; a platform or read that cannot prove the chain answers
 * `undefined`.
 */
export function defaultReadProcessParent(pid, {
  platform = process.platform,
  readFileSync: readText = readFileSync,
} = {}) {
  if (platform !== 'linux') return undefined
  let stat
  try {
    stat = readText(`/proc/${pid}/stat`, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return null
    return undefined
  }
  const close = stat.lastIndexOf(')')
  if (close < 0) return undefined
  // After `) ` the fields start at field 3 (state); field 4 is the parent pid.
  const fields = stat.slice(close + 2).split(' ')
  const parent = Number(fields[1])
  return Number.isInteger(parent) && parent > 0 ? parent : undefined
}

/**
 * Build the `isOwnRuntime` predicate the liveness detector calls with one
 * provider-registry record.
 *
 * @param {object} [options]
 * @param {number} [options.ownPid] - the host process's pid.
 * @param {string|null} [options.ownPidDomain] - the host's pid-domain stamp;
 *   a record from another domain cannot name a process in our tree.
 * @param {(providerSessionId: string) => boolean} options.hasOwnRuntimeFor -
 *   whether a live runtime this plugin manages currently serves the provider
 *   session. Required: ancestry without a managed runtime is not ownership.
 * @param {(pid: number) => number|null|undefined} [options.readPpid] - the
 *   parent of `pid`, injected for tests.
 * @param {number} [options.maxDepth] - defence against a pathological tree.
 * @returns {(record: object) => boolean}
 */
export function createOwnRuntimePredicate({
  ownPid = process.pid,
  ownPidDomain = defaultPidDomain(),
  hasOwnRuntimeFor,
  readPpid = defaultReadProcessParent,
  maxDepth = 64,
} = {}) {
  if (typeof hasOwnRuntimeFor !== 'function') {
    throw new TypeError('createOwnRuntimePredicate needs hasOwnRuntimeFor')
  }
  if (!Number.isInteger(ownPid) || ownPid <= 0) {
    throw new TypeError('createOwnRuntimePredicate needs a positive ownPid')
  }

  return function isOwnRuntime(record) {
    const pid = Number(record?.pid)
    if (!Number.isInteger(pid) || pid <= 0) return false
    if (pid === ownPid) return true

    // Another process domain cannot be inspected here; its record is not
    // proof of our own runtime.
    if (typeof record.pidDomain === 'string' && record.pidDomain !== '' && ownPidDomain) {
      if (record.pidDomain !== ownPidDomain) return false
    }

    const seen = new Set([pid])
    let current = pid
    for (let depth = 0; depth < maxDepth; depth++) {
      const parent = readPpid(current)
      if (!Number.isInteger(parent) || parent <= 0) return false
      if (parent === ownPid) {
        // Proven descendant. It is ours only while a managed runtime serves
        // this provider session; a throwing ledger stays unprovable upstream.
        return hasOwnRuntimeFor(record.sessionId) === true
      }
      if (parent === 1 || seen.has(parent)) return false
      seen.add(parent)
      current = parent
    }
    return false
  }
}
