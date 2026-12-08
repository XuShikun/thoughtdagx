// Project DSH session events into the canvas contract's turn snapshots.
//
// The DSH session log is append-only and authoritative; this module is the
// read direction. It is pure: raw events in, a `SessionSnapshot`-shaped value
// out, so S2 can hold it against the real fixture shapes without an HTTP
// round-trip or a live harness.
//
// Rules (ADR 0005):
//   - a turn is opened by `turn/start`; only a `user/message` whose
//     `source.kind` is `user` (or absent) is its question — the harness
//     injects plugin/skill-catalog user-role messages that are template, not
//     conversation;
//   - the answer is the assistant text parts, folded in order; reasoning is
//     never the answer;
//   - tool calls pair with results by call id; nested run_code dispatches are
//     tools too (that is where DSH's file work happens);
//   - a turn is terminal only on `turn/end`; a log cut mid-turn stays running,
//     which is the honest reading after a host crash;
//   - the cursor is the largest durable `seq`, so a subscriber resumes with
//     `since = cursor` and a duplicate or out-of-order event changes nothing.

export function turnIdOf(index) {
  return `turn-${index}`
}

/** Turn boundaries of a durable log: where each turn starts and ends (seq),
 *  and the id of the user message. A fork may only cut at an endSeq (DSH
 *  rejects a boundary inside an open turn), and the retained turn's last
 *  chain entry — its `turn/end` — is the cut a branch keeps. */
export function turnBoundariesOf(events) {
  const turns = new Map()
  for (const event of events ?? []) {
    if (!event || typeof event.type !== 'string') continue
    const n = event.data?.turn
    if (event.type === 'turn/start' && typeof n === 'number') {
      turns.set(n, { turn: n, startSeq: event.seq, endSeq: null, userMessageId: null })
    } else if (event.type === 'turn/end' && typeof n === 'number' && turns.has(n)) {
      turns.get(n).endSeq = event.seq
    } else if (event.type === 'user/message' && (event.data?.source?.kind ?? 'user') === 'user') {
      const openTurn = [...turns.values()].reverse().find((turn) => turn.endSeq === null)
      if (openTurn && openTurn.userMessageId === null) openTurn.userMessageId = event.data?.id ?? null
    }
  }
  return [...turns.values()]
}

const REASON_STATUS = Object.freeze({
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
})

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function textOr(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

/** Text under a DSH content array. Text parts only; images become an honest
 *  marker; reasoning is dropped before the nested fallback can read its `text`
 *  as an answer. */
export function partsText(content, depth = 0) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || depth > 2) return ''
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    else if (part.type === 'image') parts.push('[image omitted]')
    else if (part.type === 'reasoning') continue
    else {
      const nested = partsText(part.text ?? part.content, depth + 1)
      if (nested) parts.push(nested)
    }
  }
  return parts.join('\n')
}

/** The harness's token counts for one model attempt, in the canvas vocabulary.
 *  Only reported fields are copied; `totalTokens` is the adapter's exact total,
 *  never a sum this module invents. The route is read from the assistant
 *  message's source, and `raw` is kept for the detail panel (#45). */
function usageOf(data) {
  const usage = data?.usage
  if (!usage || typeof usage !== 'object') return undefined
  const mapped = {}
  if (typeof usage.inputTokens === 'number') mapped.uncachedInputTokens = usage.inputTokens
  if (typeof usage.cacheReadTokens === 'number') mapped.cacheReadTokens = usage.cacheReadTokens
  if (typeof usage.cacheWriteTokens === 'number') mapped.cacheWriteTokens = usage.cacheWriteTokens
  if (typeof usage.outputTokens === 'number') mapped.outputTokens = usage.outputTokens
  if (typeof usage.reasoningTokens === 'number') mapped.reasoningTokens = usage.reasoningTokens
  if (typeof usage.totalTokens === 'number') mapped.totalTokens = usage.totalTokens
  const source = data?.message?.source
  if (source?.kind === 'model' && typeof source.provider === 'string' && typeof source.model === 'string') {
    mapped.routes = [{ provider: source.provider, model: source.model }]
  }
  if (Object.keys(mapped).length === 0) return undefined
  mapped.raw = usage
  return mapped
}

/** One turn can bill several model attempts. A bucket is a turn fact only when
 *  every attempt reported it; summing a partial bucket would fill the missing
 *  attempts with an implicit zero, which is an estimate. A missing attempt
 *  therefore makes the whole count unavailable, and an aggregate with no exact
 *  count at all is unreported rather than a record of raw payloads. The rule
 *  mirrors DSH's own `TurnTokenUsage`. */
function aggregateUsage(attempts) {
  if (attempts.length === 0) return undefined
  if (attempts.length === 1) return attempts[0] === undefined ? undefined : { ...attempts[0] }
  const every = (key) => attempts.every((attempt) => attempt !== undefined && typeof attempt[key] === 'number')
  const aggregate = {}
  for (const key of ['uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens']) {
    if (every(key)) aggregate[key] = attempts.reduce((sum, attempt) => sum + attempt[key], 0)
  }
  if (every('totalTokens')) {
    aggregate.totalTokens = attempts.reduce((sum, attempt) => sum + attempt.totalTokens, 0)
  }
  if (attempts.every((attempt) => Array.isArray(attempt?.routes) && attempt.routes.length > 0)) {
    const routes = []
    const seen = new Set()
    for (const route of attempts.flatMap((attempt) => attempt.routes)) {
      const key = `${route.provider}\u0000${route.model}`
      if (seen.has(key)) continue
      seen.add(key)
      routes.push(route)
    }
    aggregate.routes = routes
  }
  if (Object.keys(aggregate).length === 0) return undefined
  aggregate.raw = attempts.map((attempt) => attempt?.raw)
  return aggregate
}

/** The turn that owns a compaction. `turn: null` is a standalone transaction
 *  between turns; absent falls back to the open turn, if any. */
function compactionOwner(data, fallback) {
  if (data.turn === null) return null
  const index = numberOr(data.turn, fallback)
  return index === null ? null : turnIdOf(index)
}

/** The display record assembled when the lifecycle closes. DSH reports no
 *  provider-exact before/after/dropped counts, so absence stays absence;
 *  `shadowedTokenCount` is a host-side estimate and is never copied. */
function compactionRecord(compactionId, state, end, seq) {
  const record = {
    compactionId,
    turnId: compactionOwner(end ?? {}, state?.turnIndex ?? null),
    trigger: state?.command || end?.sourceCommandId ? 'manual' : 'auto',
    outcome: typeof end?.error === 'string' ? 'failed' : 'completed',
    seq,
  }
  for (const key of ['beforeTokens', 'afterTokens', 'droppedTokens']) {
    if (typeof end?.[key] === 'number') record[key] = end[key]
  }
  if (typeof end?.error === 'string') record.error = end.error
  return record
}

function resultFailed(data) {
  if (data?.error) return true
  const parts = data?.message?.content
  return Array.isArray(parts) && parts.some((part) => (
    part && typeof part === 'object' && part.isError === true
  ))
}

/** One tool record, whether opened by a call or a nested dispatch. */
function newTool(callId, name, input) {
  const tool = { id: callId, name: textOr(name, 'tool'), status: 'running' }
  if (input !== undefined) tool.input = input
  return tool
}

/** Finish a tool in place: result status, error marker and payload. */
function finishTool(tool, failed, result, input) {
  tool.status = failed ? 'failed' : 'completed'
  if (failed) tool.isError = true
  if (input !== undefined) tool.input = input
  if (result) tool.result = result
  return tool
}

function parseArguments(argumentsJson) {
  if (typeof argumentsJson !== 'string' || argumentsJson === '') return undefined
  try { return JSON.parse(argumentsJson) } catch { return undefined }
}

function nextIndex(turns) {
  let max = 0
  for (const index of turns.keys()) max = Math.max(max, index)
  return max + 1
}

function lastIndex(turns) {
  let max = null
  for (const index of turns.keys()) max = max === null ? index : Math.max(max, index)
  return max
}

/**
 * Project a durable event list into a `SessionSnapshot`-shaped value.
 *
 * @param {object[]} events - DSH rows in log order.
 * @param {object} [facts] - host facts: sessionId, provider, title, cwd,
 *   blank, lease, link, capabilities, status.
 * @returns {{ snapshot: object, cursor: number }}
 */
export function projectDshEvents(events, facts = {}) {
  const turns = new Map()
  const tools = new Map()
  // Compactions are durable only once their lifecycle closes; an open
  // start/summary is not a fact yet (ADR 0009).
  const compactionStates = new Map()
  const compactions = new Map()
  let currentTurn = null
  let title = textOr(facts.title, null)
  let cwd = textOr(facts.cwd, null)
  let cursor = 0
  let fallbackSeq = 0

  const ensureTurn = (index) => {
    if (typeof index !== 'number' || !Number.isFinite(index)) return null
    let turn = turns.get(index)
    if (!turn) {
      turn = { turnId: turnIdOf(index), index, status: 'running', tools: [] }
      turns.set(index, turn)
    }
    return turn
  }

  for (const event of events ?? []) {
    if (!event || typeof event.type !== 'string') continue
    const seq = typeof event.seq === 'number' ? event.seq : ++fallbackSeq
    if (seq > cursor) cursor = seq
    const data = event.data ?? {}

    switch (event.type) {
      case 'session':
        if (!cwd && typeof event.cwd === 'string') cwd = event.cwd
        if (!title && typeof event.title === 'string') title = event.title
        break

      case 'session/title':
        if (!title && typeof data.title === 'string') title = data.title
        break

      case 'turn/start': {
        const index = numberOr(data.turn, null)
        if (index === null) break
        currentTurn = index
        ensureTurn(index)
        // A between-turn compaction belongs to the detail of the turn that
        // follows it. This is display placement; `turnId` stays null.
        for (const record of compactions.values()) {
          if (record.turnId === null && record.nextTurnId === undefined) {
            record.nextTurnId = turnIdOf(index)
          }
        }
        break
      }

      case 'user/message': {
        const kind = data.source?.kind
        if (kind !== undefined && kind !== 'user') break
        const question = partsText(data.content).trim()
        if (!question) break
        const index = numberOr(data.turn, currentTurn ?? nextIndex(turns))
        const turn = ensureTurn(index)
        if (!turn) break
        turn.question = question
        currentTurn = index
        break
      }

      case 'assistant/message': {
        const index = numberOr(data.turn, currentTurn)
        const turn = index === null ? null : ensureTurn(index)
        if (!turn) break
        const answer = partsText(data.message?.content).trim()
        if (answer) turn.answer = turn.answer ? `${turn.answer}\n\n${answer}` : answer
        // Every assistant message is one billed model attempt. An attempt that
        // reported no usage is kept as a gap so the turn total cannot silently
        // sum only the attempts that did report.
        turn.usageAttempts = [...(turn.usageAttempts ?? []), usageOf(data)]
        turn.usage = aggregateUsage(turn.usageAttempts)
        if (turn.usage === undefined) delete turn.usage
        break
      }

      case 'tool/call': {
        const index = numberOr(data.turn, currentTurn)
        const turn = index === null ? null : ensureTurn(index)
        const callId = data.callId
        if (!turn || typeof callId !== 'string') break
        const tool = newTool(callId, data.name, parseArguments(data.arguments))
        turn.tools.push(tool)
        tools.set(callId, tool)
        break
      }

      case 'tool/result': {
        const callId = data.message?.source?.callId ?? data.callId
        const tool = typeof callId === 'string' ? tools.get(callId) : undefined
        if (!tool) break
        finishTool(tool, resultFailed(data), partsText(data.message?.content))
        break
      }

      case 'tool/code-dispatch':
      case 'tool/ptc-dispatch': {
        const index = currentTurn ?? lastIndex(turns)
        const turn = index === null ? null : ensureTurn(index)
        if (!turn || typeof data.subCallId !== 'string') break
        let tool = tools.get(data.subCallId)
        if (!tool) {
          tool = newTool(data.subCallId, data.name, data.arguments)
          turn.tools.push(tool)
          tools.set(data.subCallId, tool)
        }
        finishTool(tool, data.isError === true, partsText(data.content), data.arguments)
        break
      }

      case 'tool/code-dispatch-start':
      case 'tool/ptc-dispatch-start': {
        const index = currentTurn ?? lastIndex(turns)
        const turn = index === null ? null : ensureTurn(index)
        if (!turn || typeof data.subCallId !== 'string') break
        if (tools.has(data.subCallId)) break
        const tool = newTool(data.subCallId, data.name, data.arguments)
        turn.tools.push(tool)
        tools.set(data.subCallId, tool)
        break
      }

      case 'turn/end': {
        const index = numberOr(data.turn, currentTurn)
        const turn = index === null ? null : ensureTurn(index)
        if (turn) turn.status = REASON_STATUS[data.reason] ?? 'failed'
        if (index === currentTurn) currentTurn = null
        break
      }

      case 'compaction/start': {
        const compactionId = textOr(data.compactionId, `compaction-${seq}`)
        compactionStates.set(compactionId, {
          command: textOr(data.sourceCommandId, null),
          turnIndex: compactionOwner(data, currentTurn) === null
            ? null
            : numberOr(data.turn, currentTurn),
        })
        break
      }

      case 'compaction/summary': {
        const compactionId = textOr(data.compactionId, `compaction-${seq}`)
        const state = compactionStates.get(compactionId) ?? { command: null, turnIndex: null }
        if (typeof data.sourceCommandId === 'string') state.command = data.sourceCommandId
        // The summary's inputs are host diagnostics: `shadowedTokenCount` is an
        // estimate and is deliberately not mapped to `droppedTokens`.
        compactionStates.set(compactionId, state)
        break
      }

      case 'compaction/end': {
        const compactionId = textOr(data.compactionId, `compaction-${seq}`)
        const state = compactionStates.get(compactionId)
        const record = compactionRecord(compactionId, state, data, seq)
        compactions.set(compactionId, record)
        compactionStates.delete(compactionId)
        if (record.turnId) {
          const turn = turns.get(Number(record.turnId.slice('turn-'.length)))
          if (turn) turn.compaction = record
        }
        break
      }

      default:
        // request/*, step/*, permission presets, chunks: transport or
        // scheduling, not conversation.
        break
    }
  }

  const projectedTurns = [...turns.values()]
    .sort((left, right) => left.index - right.index)
    .map((turn) => {
      const { usageAttempts, ...rest } = turn
      return { ...rest, tools: turn.tools.map((tool) => ({ ...tool })) }
    })
  const projectedCompactions = [...compactions.values()]
    .sort((left, right) => numberOr(left.seq, 0) - numberOr(right.seq, 0))
  const running = projectedTurns.some((turn) => turn.status === 'running')

  const lifecycle = facts.status
  let status
  if (lifecycle === 'tombstone' || lifecycle === 'unregistered' || lifecycle === 'archived'
    || lifecycle === 'converted' || lifecycle === 'orphaned') {
    status = lifecycle
  } else if (facts.blank === true) {
    status = 'blank'
  } else {
    status = running ? 'running' : 'idle'
  }

  return {
    snapshot: {
      sessionId: facts.sessionId,
      provider: facts.provider ?? 'claude',
      ...(title ? { title } : {}),
      ...(cwd ? { cwd } : {}),
      // Model and permission stay switchable after the first turn (#31); the
      // frame needs their current values to render the selectors.
      ...(typeof facts.model === 'string' ? { model: facts.model } : {}),
      ...(typeof facts.permissionMode === 'string' ? { permissionMode: facts.permissionMode } : {}),
      lease: facts.lease ?? 'owned',
      link: facts.link ?? 'linked',
      status,
      cursor,
      capabilities: facts.capabilities ?? {},
      turns: projectedTurns,
      ...(projectedCompactions.length > 0 ? { compactions: projectedCompactions } : {}),
    },
    cursor,
  }
}

/**
 * The incremental half: one raw DSH event in, the client events it maps to.
 * At most one event comes out, so one durable `revision` maps to one client
 * event and a replayed batch cannot double-append text.
 */
export class DshEventNormalizer {
  constructor() {
    this.currentTurn = null
    this.tools = new Map()
    this.compactionStates = new Map()
  }

  normalize(event) {
    if (!event || typeof event.type !== 'string') return []
    const revision = typeof event.seq === 'number' ? event.seq : undefined
    const withRevision = (value) => (revision === undefined ? value : { ...value, revision })
    const data = event.data ?? {}

    switch (event.type) {
      case 'turn/start': {
        const index = numberOr(data.turn, null)
        if (index === null) return []
        this.currentTurn = index
        return [withRevision({ type: 'turn', turnId: turnIdOf(index), index })]
      }

      case 'user/message': {
        const kind = data.source?.kind
        if (kind !== undefined && kind !== 'user') return []
        const index = numberOr(data.turn, this.currentTurn)
        if (index !== null) this.currentTurn = index
        return []
      }

      case 'assistant/chunk': {
        const index = numberOr(data.turn, this.currentTurn)
        const chunk = data.chunk
        if (index === null || !chunk) return []
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          return [withRevision({ type: 'text', turnId: turnIdOf(index), delta: chunk.text })]
        }
        if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          return [withRevision({ type: 'thinking', turnId: turnIdOf(index), delta: chunk.text })]
        }
        return []
      }

      case 'assistant/message': {
        const index = numberOr(data.turn, this.currentTurn)
        if (index === null) return []
        const text = partsText(data.message?.content).trim()
        if (!text) return []
        // Usage arrives on the snapshot; sending it here would share one
        // revision with the text event and the client's gate would drop it.
        // The message is the complete text the chunks streamed as deltas, so
        // the client replaces the transient buffer rather than appending.
        return [withRevision({ type: 'text', turnId: turnIdOf(index), delta: text, replace: true })]
      }

      case 'tool/call': {
        const index = numberOr(data.turn, this.currentTurn)
        if (index === null || typeof data.callId !== 'string') return []
        const call = newTool(data.callId, data.name, parseArguments(data.arguments))
        this.tools.set(data.callId, call)
        return [withRevision({ type: 'tool', turnId: turnIdOf(index), call })]
      }

      case 'tool/result': {
        const index = numberOr(data.turn, this.currentTurn)
        const callId = data.message?.source?.callId ?? data.callId
        if (index === null || typeof callId !== 'string') return []
        const known = this.tools.get(callId)
        const call = finishTool(
          newTool(callId, known?.name, undefined),
          resultFailed(data),
          partsText(data.message?.content),
        )
        this.tools.set(callId, call)
        return [withRevision({ type: 'tool', turnId: turnIdOf(index), call })]
      }

      case 'tool/code-dispatch':
      case 'tool/ptc-dispatch': {
        const index = numberOr(data.turn, this.currentTurn)
        if (index === null || typeof data.subCallId !== 'string') return []
        const call = finishTool(
          newTool(data.subCallId, data.name, data.arguments),
          data.isError === true,
          partsText(data.content),
        )
        this.tools.set(data.subCallId, call)
        return [withRevision({ type: 'tool', turnId: turnIdOf(index), call })]
      }

      case 'tool/code-dispatch-start':
      case 'tool/ptc-dispatch-start': {
        const index = numberOr(data.turn, this.currentTurn)
        if (index === null || typeof data.subCallId !== 'string') return []
        const call = newTool(data.subCallId, data.name, data.arguments)
        this.tools.set(data.subCallId, call)
        return [withRevision({ type: 'tool', turnId: turnIdOf(index), call })]
      }

      case 'turn/end': {
        const index = numberOr(data.turn, this.currentTurn)
        if (index === null) return []
        const outcome = data.reason === 'cancelled' ? 'cancelled'
          : data.reason === 'interrupted' ? 'interrupted'
            : data.reason === 'failed' ? 'failed'
              : 'completed'
        if (index === this.currentTurn) this.currentTurn = null
        return [withRevision({ type: 'end', turnId: turnIdOf(index), outcome })]
      }

      case 'compaction/start': {
        const compactionId = textOr(data.compactionId, `compaction-${revision ?? 0}`)
        this.compactionStates.set(compactionId, {
          command: textOr(data.sourceCommandId, null),
          turnIndex: data.turn === null ? null : numberOr(data.turn, this.currentTurn),
        })
        return []
      }

      case 'compaction/summary': {
        // The summary closes no lifecycle. It is retained for trigger inference
        // only; `shadowedTokenCount` is never copied into an event.
        const compactionId = textOr(data.compactionId, `compaction-${revision ?? 0}`)
        const state = this.compactionStates.get(compactionId) ?? { command: null, turnIndex: null }
        if (typeof data.sourceCommandId === 'string') state.command = data.sourceCommandId
        this.compactionStates.set(compactionId, state)
        return []
      }

      case 'compaction/end': {
        const compactionId = textOr(data.compactionId, `compaction-${revision ?? 0}`)
        const state = this.compactionStates.get(compactionId)
        const compaction = compactionRecord(compactionId, state, data, revision ?? 0)
        this.compactionStates.delete(compactionId)
        return [withRevision({ type: 'compaction', compaction })]
      }

      default:
        return []
    }
  }
}
