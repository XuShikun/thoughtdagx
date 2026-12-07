// The in-memory canvas registry seam for the #25 bridge.
//
// The authoritative registry (versions, lock/divergence, anchors, lineage)
// lives in session-registry.js over ctx.storageDomain (#26); this small
// in-memory implementation is the injected fallback for hosts that supply
// their own (and for the S2 fakes). It carries only the facts the navigation
// actions read and the brand-new session records create/fork/import leave
// behind.

import { SessionError, sessionState } from './contract.js'

export function createMemoryRegistry(seed = {}) {
  const records = new Map()
  for (const [sessionId, record] of Object.entries(seed.sessions ?? {})) {
    records.set(sessionId, { sessionId, homeCanvasId: null, provider: null, ...record })
  }

  return {
    get(sessionId) {
      return records.get(sessionId) ?? null
    },

    stateOf(sessionId) {
      return sessionState(records.get(sessionId) ?? null)
    },

    put(sessionId, patch) {
      records.set(sessionId, { ...(records.get(sessionId) ?? { sessionId }), ...patch })
      return records.get(sessionId)
    },

    forget(sessionId) {
      records.delete(sessionId)
    },

    /** Conditional placement: refuse when another canvas already owns the
     *  session. Initial binding uses this, never an overwrite. */
    setHomeCanvas(sessionId, canvasId) {
      const record = records.get(sessionId)
      if (record?.homeCanvasId && record.homeCanvasId !== canvasId) {
        throw new SessionError(
          'home-conflict',
          `session ${sessionId} already belongs to ${record.homeCanvasId}`,
          { sessionId, homeCanvasId: record.homeCanvasId, requested: canvasId },
        )
      }
      const previous = record?.homeCanvasId ?? null
      records.set(sessionId, { ...(record ?? { sessionId }), homeCanvasId: canvasId })
      return { previous }
    },

    /** Explicit migration: move the home and report where it came from. */
    moveHomeCanvas(sessionId, canvasId) {
      const record = records.get(sessionId)
      const previous = record?.homeCanvasId ?? null
      records.set(sessionId, { ...(record ?? { sessionId }), homeCanvasId: canvasId })
      return { previous }
    },

    sessionsOnCanvas(canvasId) {
      return [...records.values()]
        .filter((record) => record.homeCanvasId === canvasId)
        .map((record) => record.sessionId)
    },
  }
}
