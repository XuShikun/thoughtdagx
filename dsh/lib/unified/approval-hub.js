// The host's read-only approval observer (#46).
//
// The canvas never answers an approval: the person's answer entry is the DSH
// session composer. This hub sits in front of the harness's own handler to do
// two things the canvas needs:
//
//   - hold the session's runtime while a request is pending, so the ten-minute
//     idle sweep cannot release a runtime that is waiting on a person;
//   - publish the request and its later resolution as read-only records, so
//     every open canvas can show the reminder and the audit trail.
//
// It delegates immediately (`next()`) and never resolves the request itself.
// The outcome it records is the native handler's own answer. A non-unified
// session (one the registry does not know) passes straight through.

let sequence = 0

const DECISIONS = new Set(['allowed-once', 'allowed-session', 'rejected', 'cancelled'])

function nextId(kind) {
  sequence += 1
  return `approval-${kind}-${sequence}`
}

/** A short, display-safe hint about what the tool will touch. */
function commandOf(req) {
  const input = req?.input
  if (!input || typeof input !== 'object') return undefined
  for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description']) {
    if (typeof input[key] === 'string' && input[key]) return input[key]
  }
  return undefined
}

function questionText(questions) {
  return (Array.isArray(questions) ? questions : [])
    .map((question) => (question && typeof question.question === 'string' ? question.question : ''))
    .filter(Boolean)
    .join('\n')
}

function decisionOf(outcome, kind) {
  if (kind !== 'approval') {
    const answers = outcome && typeof outcome === 'object' && Array.isArray(outcome.answers)
      ? outcome.answers
      : []
    return answers.length > 0 ? 'answered' : 'cancelled'
  }
  if (typeof outcome === 'string' && DECISIONS.has(outcome)) return outcome
  if (outcome === false) return 'rejected'
  if (outcome === undefined || outcome === null) return 'cancelled'
  return 'allowed-once'
}

/**
 * @param {object} options
 * @param {object} [options.runtimes] - the runtime manager's `hold`/`unhold`.
 * @param {(sessionId: string) => boolean} [options.isUnified] - only sessions
 *   the registry knows are observed; everything else passes through.
 * @param {(sessionId: string) => string|null} [options.turnOf] - the in-flight
 *   turn the approval belongs to.
 * @param {(sessionId: string, event: object) => void} [options.publish] - the
 *   observation signal. The host index turns any event into a payload-free
 *   snapshot refresh; the approval payload itself never rides the client
 *   event stream (ADR 0014).
 */
export function createApprovalHub({
  runtimes = null,
  isUnified = () => true,
  turnOf = () => null,
  publish = () => {},
  logger = console,
} = {}) {
  // id → { sessionId, request }. `all` keeps resolved records for the audit;
  // `pending` is what the canvas shows as a reminder.
  const all = new Map()
  const pending = new Map()

  const copy = (request) => ({ ...request, ...(Array.isArray(request.options) ? { options: [...request.options] } : {}) })

  async function observe(req, next, kind) {
    const sessionId = req?.agent?.id
    if (typeof sessionId !== 'string' || sessionId === '' || !isUnified(sessionId)) {
      return next()
    }
    const id = nextId(kind)
    const turnId = turnOf(sessionId) ?? ''
    const request = kind === 'approval'
      ? {
        id,
        turnId,
        tool: typeof req.toolName === 'string' && req.toolName ? req.toolName : 'tool',
        ...(commandOf(req) !== undefined ? { command: commandOf(req) } : {}),
        ...(typeof req.reason === 'string' && req.reason ? { reason: req.reason } : {}),
      }
      : {
        id,
        turnId,
        tool: 'ask_user_question',
        ...(questionText(req.questions) ? { command: questionText(req.questions) } : {}),
        options: (Array.isArray(req.questions) ? req.questions : [])
          .flatMap((question) => (Array.isArray(question?.options) ? question.options : []))
          .map((option) => option?.label)
          .filter((label) => typeof label === 'string' && label !== ''),
      }

    const record = { sessionId, request }
    all.set(id, record)
    pending.set(id, record)
    const token = `approval:${id}`
    try { runtimes?.hold?.(sessionId, token) } catch (error) {
      logger.warn?.(`[approval-hub] hold failed: ${error?.message ?? error}`)
    }
    try { publish(sessionId, { type: 'approval', turnId, request: copy(request) }) } catch { /* one canvas must not break the turn */ }

    try {
      const outcome = await next()
      request.decision = decisionOf(outcome, kind)
      try {
        publish(sessionId, { type: 'approval-resolved', approvalId: id, decision: request.decision })
      } catch { /* a dead stream is not a turn failure */ }
      return outcome
    } catch (error) {
      // A withdrawn request is still a resolution: the canvas must stop
      // showing the reminder even though the native handler raised.
      if (request.decision === undefined) {
        request.decision = 'cancelled'
        try {
          publish(sessionId, { type: 'approval-resolved', approvalId: id, decision: 'cancelled' })
        } catch { /* ignore */ }
      }
      throw error
    } finally {
      pending.delete(id)
      try { runtimes?.unhold?.(sessionId, token) } catch (error) {
        logger.warn?.(`[approval-hub] unhold failed: ${error?.message ?? error}`)
      }
    }
  }

  /** Register both harness request surfaces. Returns an unsubscribe. */
  function install(ctx) {
    if (!ctx || typeof ctx.on !== 'function') return () => {}
    const offApproval = ctx.on('approval/request', (req, next) => observe(req, next, 'approval'), true)
    const offQuestions = ctx.on('user-questions/request', (req, next) => observe(req, next, 'question'), true)
    return () => {
      offApproval?.()
      offQuestions?.()
    }
  }

  const ofSession = (map, sessionId) => [...map.values()]
    .filter((record) => record.sessionId === sessionId)
    .map((record) => copy(record.request))

  return {
    install,
    /** Requests waiting on a person right now. */
    pendingOf: (sessionId) => ofSession(pending, sessionId),
    /** Every request the host has seen, resolved or not (the audit trail). */
    allOf: (sessionId) => ofSession(all, sessionId),
    /** One `{ sessionId, count }` row per session waiting on a person. The
     *  DSH sidebar reads this small list to badge its own session rows; it
     *  never needs the request payloads (#46). */
    pendingSummary() {
      const counts = new Map()
      for (const record of pending.values()) {
        counts.set(record.sessionId, (counts.get(record.sessionId) ?? 0) + 1)
      }
      return [...counts].map(([sessionId, count]) => ({ sessionId, count }))
    },
  }
}
