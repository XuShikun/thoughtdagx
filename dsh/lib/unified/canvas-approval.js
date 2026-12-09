// A canvas-launched turn's approvals belong to the DSH session composer (#46).
//
// The legacy canvas can start an agent turn of its own (`/stream`). It is not
// a unified session frame and has no session view beside it, but its approval
// still has exactly one answer entry: the harness's own composer takeover.
// This observer sits in front of the native handler and never answers. It
// publishes a read-only reminder on the turn's stream, delegates immediately
// with `next()`, and records the composer's outcome for the node's audit.
//
// The canvas may hide while the person answers (the node's "handle in
// session" action); the iframe stays mounted, so the turn and this observer
// stay alive. A session the canvas did not launch passes straight through.

const APPROVAL_OUTCOMES = new Set(['allowed-once', 'allowed-session', 'rejected', 'cancelled'])

/** The harness's native decision, normalized for the canvas record. */
export function decisionOf(outcome) {
  if (typeof outcome === 'string' && APPROVAL_OUTCOMES.has(outcome)) return outcome
  if (outcome === false) return 'rejected'
  if (outcome === undefined || outcome === null) return 'cancelled'
  return 'allowed-once'
}

function questionsOf(req) {
  return (Array.isArray(req.questions) ? req.questions : []).filter(q => q && typeof q.id === 'string').map(q => ({
    id: q.id, question: String(q.question ?? ''),
    ...(typeof q.header === 'string' ? { header: q.header } : {}),
    ...(typeof q.detail === 'string' ? { detail: q.detail } : {}),
    options: (Array.isArray(q.options) ? q.options : []).filter(o => o && typeof o.label === 'string').map(o => ({ label: o.label, ...(typeof o.description === 'string' ? { description: o.description } : {}) })),
    multiSelect: !!q.multiSelect, custom: true,
  }))
}

/** The answers the composer returned, rendered for the node's record. */
function answerSummary(questions, outcome) {
  const given = outcome && typeof outcome === 'object' && Array.isArray(outcome.answers) ? outcome.answers : []
  const answers = questions.map((q) => {
    const a = given.find(x => x && x.id === q.id)
    const selected = Array.isArray(a?.selected) ? a.selected.filter(x => typeof x === 'string' && q.options.some(o => o.label === x)) : []
    const custom = typeof a?.custom === 'string' && a.custom.trim() ? a.custom.trim() : undefined
    return { id: q.id, selected, ...(custom !== undefined ? { custom } : {}) }
  })
  const shown = answers.filter(a => a.selected.length || a.custom)
    .map(a => `${questions.find(q => q.id === a.id)?.header ?? a.id} → ${[...a.selected, ...(a.custom ? [a.custom] : [])].join(', ')}`)
    .join('; ')
  return { answered: given.length > 0, value: shown || null }
}

/**
 * @param {object} options
 * @param {object} options.ctx - the plugin context's event waterfall.
 * @param {(agent: object) => object|null} options.turnOf - the canvas turn a
 *   request belongs to, or null for another turn or no canvas.
 * @param {(name: string, args: unknown) => string} options.queryOf - the
 *   short line the node shows under the tool name.
 * @param {() => string} options.idOf - a fresh record id.
 */
export function installCanvasApprovalObserver({ ctx, turnOf, queryOf = () => '', idOf }) {
  if (!ctx || typeof ctx.on !== 'function') return () => {}

  const offApproval = ctx.on('approval/request', async function (req, next) {
    const entry = turnOf(req?.agent)
    if (!entry) return next()
    const call = req.callId !== undefined ? entry.calls?.get(req.callId) : undefined
    const name = call?.name ?? req.toolName
    const args = typeof call?.arguments === 'string' ? call.arguments : (call?.arguments ? JSON.stringify(call.arguments) : null)
    const id = idOf()
    entry.emit({ approval: {
      id, toolName: req.toolName, callId: req.callId ?? null, reason: req.reason ?? null,
      name, query: call ? queryOf(name, call.arguments) : '', arguments: args,
    } })
    let outcome
    try {
      outcome = await next()
    } catch (error) {
      entry.emit({ approvalDecided: { id, outcome: 'cancelled' } })
      throw error
    }
    entry.emit({ approvalDecided: { id, outcome: decisionOf(outcome) } })
    return outcome
  }, true)

  const offQuestions = ctx.on('user-questions/request', async function (req, next) {
    const entry = turnOf(req?.agent)
    if (!entry) return next()
    const questions = questionsOf(req)
    if (questions.length === 0) return next()
    const id = idOf()
    entry.emit({ approval: {
      id, kind: 'form', toolName: 'ask_user_question', callId: req.callId ?? null, reason: null,
      name: 'ask_user_question', query: questions.map(q => q.question).join('\n'), arguments: null, questions,
    } })
    let outcome
    try {
      outcome = await next()
    } catch (error) {
      entry.emit({ approvalDecided: { id, outcome: 'cancelled' } })
      throw error
    }
    const summary = answerSummary(questions, outcome)
    entry.emit({ approvalDecided: { id, outcome: summary.answered ? 'answered' : 'cancelled', value: summary.value } })
    return outcome
  }, true)

  return () => {
    offApproval?.()
    offQuestions?.()
  }
}
