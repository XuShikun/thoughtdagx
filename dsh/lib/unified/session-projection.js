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

/** The harness's token counts, in the canvas vocabulary. `raw` is kept for
 *  the detail panel (#45); the frame cards never render it. */
function usageOf(data) {
  const usage = data?.usage
  if (!usage || typeof usage !== 'object') return undefined
  const mapped = {}
  if (typeof usage.inputTokens === 'number') mapped.uncachedInputTokens = usage.inputTokens
  if (typeof usage.cacheReadTokens === 'number') mapped.cacheReadTokens = usage.cacheReadTokens
  if (typeof usage.cacheWriteTokens === 'number') mapped.cacheWriteTokens = usage.cacheWriteTokens
  if (typeof usage.outputTokens === 'number') mapped.outputTokens = usage.outputTokens
  if (typeof usage.reasoningTokens === 'number') mapped.reasoningTokens = usage.reasoningTokens
  const total = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']
    .reduce((sum, key) => sum + (typeof usage[key] === 'number' ? usage[key] : 0), 0)
  if (total > 0) mapped.totalTokens = total
  if (Object.keys(mapped).length === 0) return undefined
  mapped.raw = usage
  return mapped
}

function resultFailed(data) {
  if (data?.error) return true
  const parts = data?.message?.content
  return Array.isArray(parts) && parts.some((part) => (
    part && typeof part === 'object' && part.isError === true
  ))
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

function compactionOf(event, turnIndex, seq) {
  const data = event.data ?? {}
  const record = {
    compactionId: textOr(data.compactionId, textOr(data.id, `compaction-${seq}`)),
    turnId: turnIndex === null ? null : turnIdOf(turnIndex),
    trigger: textOr(data.trigger, 'auto'),
    outcome: data.outcome === 'failed' ? 'failed' : data.outcome === 'cancelled' ? 'cancelled' : 'completed',
  }
  const before = numberOr(data.beforeTokens, numberOr(data.tokensBefore, undefined))
  const after = numberOr(data.afterTokens, numberOr(data.tokensAfter, undefined))
  const dropped = numberOr(data.droppedTokens, numberOr(data.tokensDropped, undefined))
  if (before !== undefined) record.beforeTokens = before
  if (after !== undefined) record.afterTokens = after
  if (dropped !== undefined) record.droppedTokens = dropped
  if (typeof data.error === 'string') record.error = data.error
  return record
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
        const usage = usageOf(data)
        if (usage) turn.usage = usage
        break
      }

      case 'tool/call': {
        const index = numberOr(data.turn, currentTurn)
        const turn = index === null ? null : ensureTurn(index)
        const callId = data.callId
        if (!turn || typeof callId !== 'string') break
        const tool = {
          id: callId,
          name: textOr(data.name, 'tool'),
          status: 'running',
        }
        const input = parseArguments(data.arguments)
        if (input !== undefined) tool.input = input
        turn.tools.push(tool)
        tools.set(callId, tool)
        break
      }

      case 'tool/result': {
        const callId = data.message?.source?.callId ?? data.callId
        const tool = typeof callId === 'string' ? tools.get(callId) : undefined
        if (!tool) break
        tool.status = resultFailed(data) ? 'failed' : 'completed'
        if (tool.status === 'failed') tool.isError = true
        const result = partsText(data.message?.content)
        if (result) tool.result = result
        break
      }

      case 'tool/code-dispatch':
      case 'tool/ptc-dispatch': {
        const index = currentTurn ?? lastIndex(turns)
        const turn = index === null ? null : ensureTurn(index)
        if (!turn || typeof data.subCallId !== 'string') break
        let tool = tools.get(data.subCallId)
        if (!tool) {
          tool = { id: data.subCallId, name: textOr(data.name, 'tool'), status: 'running' }
          turn.tools.push(tool)
          tools.set(data.subCallId, tool)
        }
        tool.status = data.isError === true ? 'failed' : 'completed'
        if (data.isError === true) tool.isError = true
        if (data.arguments !== undefined) tool.input = data.arguments
        const result = partsText(data.content)
        if (result) tool.result = result
        break
      }

      case 'tool/code-dispatch-start':
      case 'tool/ptc-dispatch-start': {
        const index = currentTurn ?? lastIndex(turns)
        const turn = index === null ? null : ensureTurn(index)
        if (!turn || typeof data.subCallId !== 'string') break
        if (tools.has(data.subCallId)) break
        const tool = { id: data.subCallId, name: textOr(data.name, 'tool'), status: 'running' }
        if (data.arguments !== undefined) tool.input = data.arguments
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

      case 'compaction/summary': {
        const index = numberOr(data.turn, currentTurn)
        const record = compactionOf(event, index, seq)
        const turn = index === null ? null : ensureTurn(index)
        if (turn) turn.compaction = record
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
    .map((turn) => ({ ...turn, tools: turn.tools.map((tool) => ({ ...tool })) }))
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
      lease: facts.lease ?? 'owned',
      link: facts.link ?? 'linked',
      status,
      cursor,
      capabilities: facts.capabilities ?? {},
      turns: projectedTurns,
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
        const call = { id: data.callId, name: textOr(data.name, 'tool'), status: 'running' }
        const input = parseArguments(data.arguments)
        if (input !== undefined) call.input = input
        this.tools.set(data.callId, call)
        return [withRevision({ type: 'tool', turnId: turnIdOf(index), call })]
      }

      case 'tool/result': {
        const index = numberOr(data.turn, this.currentTurn)
        const callId = data.message?.source?.callId ?? data.callId
        if (index === null || typeof callId !== 'string') return []
        const known = this.tools.get(callId)
        const failed = resultFailed(data)
        const call = {
          id: callId,
          name: textOr(known?.name, 'tool'),
          status: failed ? 'failed' : 'completed',
        }
        if (failed) call.isError = true
        const result = partsText(data.message?.content)
        if (result) call.result = result
        this.tools.set(callId, call)
        return [withRevision({ type: 'tool', turnId: turnIdOf(index), call })]
      }

      case 'tool/code-dispatch':
      case 'tool/ptc-dispatch': {
        const index = numberOr(data.turn, this.currentTurn)
        if (index === null || typeof data.subCallId !== 'string') return []
        const failed = data.isError === true
        const call = {
          id: data.subCallId,
          name: textOr(data.name, 'tool'),
          status: failed ? 'failed' : 'completed',
        }
        if (failed) call.isError = true
        if (data.arguments !== undefined) call.input = data.arguments
        const result = partsText(data.content)
        if (result) call.result = result
        this.tools.set(data.subCallId, call)
        return [withRevision({ type: 'tool', turnId: turnIdOf(index), call })]
      }

      case 'tool/code-dispatch-start':
      case 'tool/ptc-dispatch-start': {
        const index = numberOr(data.turn, this.currentTurn)
        if (index === null || typeof data.subCallId !== 'string') return []
        const call = { id: data.subCallId, name: textOr(data.name, 'tool'), status: 'running' }
        if (data.arguments !== undefined) call.input = data.arguments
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

      case 'compaction/summary': {
        const index = numberOr(data.turn, this.currentTurn)
        return [withRevision({ type: 'compaction', compaction: compactionOf(event, index, revision ?? 0) })]
      }

      default:
        return []
    }
  }
}
