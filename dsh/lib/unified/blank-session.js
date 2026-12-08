// The blank-session half of a provider driver (ADR 0010, #28).
//
// A blank session is a real DSH session with no started turn. The canvas
// creates it when the new-session dialog is confirmed, not when the frame is
// placed; until the first turn starts the canvas may:
//
//   - change provider: DSH reuses the same session id, so the frame does not
//     move; the returned id must still be the one we asked for (a reused
//     blank that has silently started is replaced by a fresh id — archive
//     that one and report the conflict);
//   - change cwd: a session's cwd is fixed at creation, so the host mints a
//     replacement blank in the new workspace, copies the old title through
//     `session/rename`, and archives the old blank. The frame rebinds to the
//     replacement; the old one is never reused;
//   - change model/permission (and a title): both remain switchable and are
//     applied to the same session;
//   - discard: canceling the empty frame archives the blank. Imported or
//     observed sessions answer `not-canvas-created`; a session whose first
//     turn started answers `session-started` and keeps its frame.
//
// The driver owns no session facts itself: it reads and writes through the
// injected `host`, which is the DSH adapter (dsh-blank-host.js in production).
// Every mutating call for one session runs through `serialize`, the driver's
// single-writer queue; the send half (#30) must share that queue so a send
// and a reconfigure of the same session cannot interleave (ADR 0010).

import { ERROR_CODES, SessionError, createSessionQueue, messageOf, unsupported } from './contract.js'

const KNOWN_ERRORS = new Set(ERROR_CODES)
const SESSION_CONFLICT = 'session/conflict'
const PRESET_LOCKED = 'agent-preset/locked'

/**
 * The host adapter the driver needs. Implemented by dsh-blank-host.js for a
 * real harness and by the S2 fake:
 *
 *   resolveWorkspace(cwd) -> { workspaceId, cwd } | null
 *   createSession({ workspaceId?, cwd?, sessionId?, agentPreset? })
 *                         -> { sessionId }
 *   sessionFacts(sessionId) -> null | {
 *     blank, cwd, title, provider, model, permissionMode, workspaceId?
 *   }
 *   renameSession(sessionId, title) -> void
 *   setModel(sessionId, model) -> void
 *   setPermissionMode(sessionId, mode) -> void
 *   archiveSession(sessionId) -> void
 *
 * The three config writers are optional; when absent the driver reports the
 * skipped setting as a warning instead of failing a create that already
 * happened.
 *
 * @param {object} options
 * @param {object} options.host - the host adapter above.
 * @param {string} [options.provider] - this driver's provider/preset name.
 * @param {(sessionId: string, task: () => Promise<any>) => Promise<any>} [options.serialize]
 * @param {(sessionId: string) => boolean | Promise<boolean>} [options.isCanvasCreated]
 *   - whether the session was minted by the canvas's dialog (bridge create).
 *   Unknown sessions answer false, so imported/observed blanks are never
 *   discarded by a driver that was not told their origin.
 * @returns {object} a SessionDriver carrying the blank capabilities.
 */
export function createBlankSessionDriver({
  host,
  provider = 'claude',
  serialize = createSessionQueue(),
  isCanvasCreated = () => false,
} = {}) {
  if (!host) throw new TypeError('createBlankSessionDriver needs a host adapter')

  function requireMethod(method, action = method) {
    if (typeof host[method] !== 'function') throw unsupported(action)
    return host[method].bind(host)
  }

  async function readFacts(sessionId) {
    const facts = await requireMethod('sessionFacts')(sessionId)
    if (!facts) throw new SessionError('not-found', `no such session: ${sessionId}`, { sessionId })
    return facts
  }

  function requireBlank(facts, sessionId) {
    if (!facts.blank) {
      throw invalidState('session-started', `session ${sessionId} has started a turn`, { sessionId })
    }
  }

  /** A create request always names where the session lives: the workspace id
   *  when the folder is registered, the folder only when it is not. A reuse
   *  request names the existing session and keeps its location. */
  function createRequest({ workspaceId, cwd, sessionId, agentPreset }) {
    const request = {}
    if (agentPreset) request.agentPreset = agentPreset
    if (workspaceId) request.workspaceId = workspaceId
    else if (cwd) request.cwd = cwd
    if (sessionId) request.sessionId = sessionId
    return request
  }

  async function createSession(request) {
    const created = await requireMethod('createSession')(request)
    if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
      throw new SessionError('internal', 'the host created a session without a sessionId', { request })
    }
    return created
  }

  /** Apply the optional per-session settings a create/reconfigure carries.
   *  The session already exists, so a failed setting is a warning on a
   *  successful result, never a lost session. */
  async function applyConfig(sessionId, { title, model, permissionMode }) {
    const warnings = []
    if (title !== undefined && title !== null) {
      try { await requireMethod('renameSession')(sessionId, title) }
      catch (error) { warnings.push(`could not rename ${sessionId}: ${messageOf(error)}`) }
    }
    if (model !== undefined && model !== null) {
      try { await requireMethod('setModel')(sessionId, model) }
      catch (error) { warnings.push(`could not set the model on ${sessionId}: ${messageOf(error)}`) }
    }
    if (permissionMode !== undefined && permissionMode !== null) {
      try { await requireMethod('setPermissionMode')(sessionId, permissionMode) }
      catch (error) { warnings.push(`could not set the permission mode on ${sessionId}: ${messageOf(error)}`) }
    }
    return warnings
  }

  function resultOf(sessionId, warnings) {
    return warnings.length ? { sessionId, warning: warnings.join('; ') } : { sessionId }
  }

  async function archiveQuietly(sessionId) {
    try {
      await requireMethod('archiveSession')(sessionId)
      return null
    } catch (error) {
      return messageOf(error)
    }
  }

  /** Re-select the provider in place. DSH returns the requested id while the
   *  named session is still reusable; a different id means the harness minted
   *  a fresh session (the old one had started), so archive that fresh session
   *  and refuse — the canvas must not adopt an id it did not plan for. */
  async function reSelect(sessionId, facts, agentPreset) {
    let reused
    try {
      reused = await createSession(createRequest({
        workspaceId: facts.workspaceId ?? null,
        cwd: facts.cwd ?? null,
        sessionId,
        agentPreset,
      }))
    } catch (error) {
      throw mapHostError(error, { sessionId, cwd: facts.cwd ?? null })
    }
    if (reused.sessionId !== sessionId) {
      await archiveQuietly(reused.sessionId)
      throw invalidState('session-started', 'the harness did not reuse the blank session', {
        sessionId,
        returnedSessionId: reused.sessionId,
      })
    }
    return reused
  }

  /** A cwd change cannot move an existing session. Mint a replacement in the
   *  new workspace, carry the old title/model/permission over, then archive
   *  the old blank. Only after the replacement exists does the old session
   *  lose anything; a conflict leaves the original frame and parameters
   *  exactly as they were. */
  async function replaceCwd(sessionId, facts, input, agentPreset) {
    const workspace = await requireMethod('resolveWorkspace')(input.cwd)
    if (!workspace?.workspaceId) {
      throw new SessionError('workspace-unregistered', `not a registered workspace: ${input.cwd}`, { cwd: input.cwd })
    }
    let replacement
    try {
      replacement = await createSession(createRequest({
        workspaceId: workspace.workspaceId,
        agentPreset,
      }))
    } catch (error) {
      throw mapHostError(error, { sessionId, cwd: input.cwd })
    }
    if (replacement.sessionId === sessionId) {
      throw new SessionError('invalid-state', 'the host reused the original session for a cwd change', {
        sessionId,
        cwd: input.cwd,
        returnedSessionId: replacement.sessionId,
      })
    }
    const warnings = await applyConfig(replacement.sessionId, {
      title: input.title ?? facts.title ?? null,
      model: input.model ?? facts.model ?? null,
      permissionMode: input.permissionMode ?? facts.permissionMode ?? null,
    })
    if (warnings.length) {
      // The replacement is only adoptable once it carries the old session's
      // title/model/permission. A partial copy is not a replacement: take it
      // back out and leave the original frame and parameters untouched.
      const cleanup = await archiveQuietly(replacement.sessionId)
      throw new SessionError(
        'internal',
        `could not configure the replacement blank: ${warnings.join('; ')}`,
        {
          sessionId,
          replacementSessionId: replacement.sessionId,
          warnings,
          ...(cleanup ? { archiveWarning: cleanup } : {}),
        },
      )
    }
    const archiveWarning = await archiveQuietly(sessionId)
    return resultOf(
      replacement.sessionId,
      archiveWarning ? [`could not archive ${sessionId}: ${archiveWarning}`] : [],
    )
  }

  return {
    provider,

    capabilities() {
      return {
        blankReconfigure: typeof host.createSession === 'function' && typeof host.sessionFacts === 'function',
        blankDiscard: typeof host.archiveSession === 'function' && typeof host.sessionFacts === 'function',
        // Model and permission remain switchable after the first turn; only
        // the provider/cwd lock at that point (ADR 0010).
        modelSwitch: typeof host.setModel === 'function',
        permissionSwitch: typeof host.setPermissionMode === 'function',
      }
    },

    /** Change the model of a session that has already started. Serialized
     *  with every other write to the same session, exactly like configure. */
    async setModel(sessionId, model) {
      return serialize(sessionId, () => requireMethod('setModel')(sessionId, model))
    },

    /** Change the permission preset of a session that has already started. */
    async setPermissionMode(sessionId, mode) {
      return serialize(sessionId, () => requireMethod('setPermissionMode')(sessionId, mode))
    },

    serialize,

    /** Create the blank the dialog confirmed. The cwd must be a registered
     *  workspace: the sidebar's grouping follows the workspace id, and the
     *  dialog offers only registered workspaces. */
    async create(input = {}) {
      if (typeof input.cwd !== 'string' || input.cwd === '') {
        throw new SessionError('bad-request', 'create needs a cwd', { cwd: input.cwd ?? null })
      }
      const workspace = await requireMethod('resolveWorkspace')(input.cwd)
      if (!workspace?.workspaceId) {
        throw new SessionError('workspace-unregistered', `not a registered workspace: ${input.cwd}`, { cwd: input.cwd })
      }
      const created = await createSession(createRequest({
        workspaceId: workspace.workspaceId,
        agentPreset: input.provider ?? provider,
      }))
      const warnings = await applyConfig(created.sessionId, {
        title: input.title,
        model: input.model,
        permissionMode: input.permissionMode,
      })
      return resultOf(created.sessionId, warnings)
    },

    /** Reconfigure a blank before its first turn. The provider may change in
     *  place; a cwd change replaces the blank; model/permission/title are
     *  always applied. A started session is refused. */
    async reconfigureBlankSession(sessionId, input = {}) {
      return serialize(sessionId, async () => {
        const facts = await readFacts(sessionId)
        requireBlank(facts, sessionId)
        const nextProvider = input.provider ?? facts.provider ?? provider
        const cwdChanged = typeof input.cwd === 'string' && input.cwd !== '' && input.cwd !== facts.cwd
        if (cwdChanged) return replaceCwd(sessionId, facts, input, nextProvider)
        if (input.provider !== undefined && input.provider !== facts.provider) {
          await reSelect(sessionId, facts, nextProvider)
        }
        const warnings = await applyConfig(sessionId, {
          title: input.title,
          model: input.model,
          permissionMode: input.permissionMode,
        })
        return resultOf(sessionId, warnings)
      })
    },

    /** Cancel the empty frame: archive the blank. Archival is the harness's
     *  only removal; the session and its workspace slot stay, and an
     *  unarchive restores reuse. Imported/observed sessions and sessions
     *  whose first turn started are refused with their reason. */
    async discardBlankSession(sessionId) {
      return serialize(sessionId, async () => {
        const facts = await readFacts(sessionId)
        // Origin is checked before blankness: the canvas may only archive what
        // it created, even when that session has also started a turn.
        if (!(await isCanvasCreated(sessionId))) {
          throw invalidState('not-canvas-created', `session ${sessionId} was not created by the canvas`, { sessionId })
        }
        requireBlank(facts, sessionId)
        try {
          await requireMethod('archiveSession', 'discardBlankSession')(sessionId)
        } catch (error) {
          if (error instanceof SessionError) throw error
          const dshCode = errorCodeOf(error)
          throw new SessionError(
            'invalid-state',
            `could not archive blank session ${sessionId}: ${messageOf(error)}`,
            { sessionId, ...(dshCode ? { dshCode } : {}) },
          )
        }
      })
    },
  }
}

function invalidState(reason, message, detail) {
  return new SessionError('invalid-state', message, { reason, ...detail })
}

/** Map a harness failure onto the closed contract vocabulary. `session/conflict`
 *  is the harness's cwd/session mismatch; it is diagnosable as `invalid-state`
 *  with `dshCode` kept in the detail. */
function mapHostError(error, detail) {
  if (error instanceof SessionError) return error
  const dshCode = errorCodeOf(error)
  const message = messageOf(error)
  if (dshCode === SESSION_CONFLICT) {
    return new SessionError('invalid-state', `the harness refused the session change: ${message}`, {
      ...detail,
      dshCode,
    })
  }
  if (dshCode === PRESET_LOCKED) {
    return invalidState('session-started', `the harness has locked the session preset: ${message}`, {
      ...detail,
      dshCode,
    })
  }
  if (dshCode === 'workspace/unknown') {
    return new SessionError('workspace-unregistered', message, { ...detail, dshCode })
  }
  if (dshCode && KNOWN_ERRORS.has(dshCode) && dshCode !== 'internal') {
    return new SessionError(dshCode, message, { ...detail, dshCode })
  }
  return new SessionError('internal', message, { ...detail, ...(dshCode ? { dshCode } : {}) })
}

function errorCodeOf(error) {
  if (typeof error?.code === 'string') return error.code
  if (typeof error?.detail?.code === 'string') return error.detail.code
  return null
}
