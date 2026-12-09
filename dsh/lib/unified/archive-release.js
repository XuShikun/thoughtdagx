// Archive releases a session's runtime immediately (#43).
//
// The harness keeps an archived session and its slot; only unarchive restores
// it. A runtime is a live provider process behind a DSH session, so excluding
// the session from the workspace is a teardown, not a pause: the process must
// not linger until the idle sweep. Unarchive is the opposite direction and
// deliberately does nothing — the next send resumes the session lazily, the
// same path every cold session takes.
//
// The workspace registry is the authority. `domain/changed` carries the whole
// workspace state, so this observer diffs `archivedSessionIds` against its
// last read instead of trusting an event payload shape.

/**
 * @param {object} options
 * @param {object} options.ctx - host context with `on('domain/changed')`.
 * @param {object} options.workspaceRegistry - exposes `archivedSessionIds`.
 * @param {(sessionId: string) => void} options.release - runtime teardown.
 * @param {object} [options.logger]
 * @returns {() => void} unsubscribe.
 */
export function observeArchivedRuntimes({
  ctx,
  workspaceRegistry,
  release,
  logger = console,
} = {}) {
  if (!ctx || typeof ctx.on !== 'function' || !workspaceRegistry) return () => {}

  const readArchived = () => new Set((workspaceRegistry.archivedSessionIds ?? []).map(String))
  let known = readArchived()

  const off = ctx.on('domain/changed', (change) => {
    if (change?.domain !== 'workspace' || change.table !== '' || change.operation !== 'put') return
    const next = readArchived()
    for (const sessionId of next) {
      if (known.has(sessionId)) continue
      try {
        release?.(sessionId)
      } catch (error) {
        // One archived session's teardown must not hide another's.
        logger.warn?.(`[dsh-unified-canvas] could not release archived session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    known = next
  })

  return () => {
    if (typeof off === 'function') off()
    else if (typeof off?.dispose === 'function') off.dispose()
  }
}
