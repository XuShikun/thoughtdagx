// The DSH adapter behind the projection driver (#29).
//
// `events` is the durable log reader the plugin already uses (the live store
// first, then the zstd file), and `sessionFacts` is the blank host's DSH fact
// reader. `subscribeEvents` is the only new seam: it forwards the harness's
// process-local rows to the driver without interpreting them.
//
// A durable-only session (host restarted, no live agent yet) has no blank-host
// facts; its header and title arrive in the event log and are projected there.
// That is why this adapter does not synthesize facts from disk.

export function createDshProjectionHost({
  ctx,
  logger = console,
  blankHost,
  readEvents,
} = {}) {
  if (!ctx) throw new TypeError('createDshProjectionHost needs a Cordis context')

  const sessionFacts = typeof blankHost?.sessionFacts === 'function'
    ? (sessionId) => blankHost.sessionFacts(sessionId)
    : async () => null

  async function events(sessionId) {
    if (typeof readEvents !== 'function') return null
    try {
      return await readEvents(sessionId)
    } catch (error) {
      logger.warn?.(`[dsh-unified-canvas] could not read the log of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  function subscribeEvents(sessionId, onEvent) {
    if (typeof ctx.on !== 'function') return null
    const offs = []
    const offSession = ctx.on('session/event', (session, event) => {
      if (session?.id === sessionId && event) onEvent(event)
    })
    if (typeof offSession === 'function') offs.push(offSession)
    else if (typeof offSession?.dispose === 'function') offs.push(() => offSession.dispose())

    // DSH 0.1.5-rc.3+ publishes token deltas process-locally instead of writing
    // them to the log. Only frames belonging to this session are forwarded;
    // the start frame names the turn an attempt belongs to.
    const attempts = new Map()
    const offStream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (agent?.session?.id !== sessionId || !frame) return
      if (frame.type === 'start') {
        if (typeof frame.turn === 'number') attempts.set(frame.attemptId, frame.turn)
        return
      }
      if (frame.type === 'end') {
        attempts.delete(frame.attemptId)
        return
      }
      const turn = attempts.get(frame.attemptId)
      if (turn === undefined || !frame.chunk) return
      onEvent({ type: 'assistant/chunk', data: { turn, chunk: frame.chunk } })
    })
    if (typeof offStream === 'function') offs.push(offStream)
    else if (typeof offStream?.dispose === 'function') offs.push(() => offStream.dispose())

    return () => {
      for (const off of offs) {
        try { off() } catch { /* an already-disposed effect */ }
      }
    }
  }

  return { sessionFacts, events, subscribeEvents }
}
