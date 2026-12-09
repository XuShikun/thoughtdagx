// Divergence: the one comparison between a provider session and its import
// baseline (#42, ADR 0003).
//
// An import is a one-time takeover, not a mirror. Once the DSH session exists,
// the provider session is foreign data that must not move: if its current
// main-chain leaf is not the leaf we imported (or, for an old record, the last
// provider anchor we recorded), a later external turn exists. Writes are then
// blocked as `divergence` until the person chooses one of the two exits:
// re-import as generation + 1, or explicitly ignore the external turns.
//
// The comparison runs only at the points the ticket names — before an import,
// an explicit "recheck and take over", and every send/fork. There is no timer
// and no read on a plain open: the projection reads registry facts, not the
// source file.
//
// Detection is sticky. Once a mismatch is persisted, `check` answers it
// without reading the source again; only an explicit exit clears it. A source
// that cannot be read is treated as "cannot prove divergence", never as a
// match or as a reason to block: the external session may legitimately be gone.

/**
 * The leaf named by the latest turn that carries a provider anchor. A turn
 * prefers its `fork` (last chain entry) over its `rewind` (user message). The
 * order is the provider's own index, falling back to the numeric DSH turn id.
 *
 * @param {Array<{turnId?: string, providerIndex?: number|null, rewind?: string|null, fork?: string|null}>} anchors
 * @returns {string|null}
 */
export function lastAnchorLeafOf(anchors) {
  let best = null
  for (let position = 0; position < (anchors?.length ?? 0); position++) {
    const anchor = anchors[position]
    const leaf = anchor?.fork ?? anchor?.rewind ?? null
    if (typeof leaf !== 'string' || leaf === '') continue
    const index = Number.isInteger(anchor.providerIndex)
      ? anchor.providerIndex
      : Number.parseInt(String(anchor.turnId ?? '').replace(/^.*?(\d+)$/, '$1'), 10)
    const order = Number.isFinite(index) ? index : position
    // Later entries win ties, so the last recorded turn anchors the session.
    if (!best || order >= best.order) best = { order, leaf }
  }
  return best?.leaf ?? null
}

/**
 * Create the shared divergence tracker.
 *
 * @param {object} options
 * @param {{ read: (request: object) => Promise<object> }} options.source
 * @param {object} options.registry - the session registry.
 * @param {string} [options.provider] - the default provider id.
 * @param {object} [options.logger]
 */
export function createDivergenceTracker({
  source,
  registry,
  provider: defaultProvider = 'claude',
  logger = console,
} = {}) {
  if (!source || typeof source.read !== 'function') throw new TypeError('divergence needs a source')
  if (!registry) throw new TypeError('divergence needs a registry')

  function sourceFacts(record) {
    const providerSessionId = record?.providerSessionId ?? record?.importSource?.providerSessionId ?? null
    if (typeof providerSessionId !== 'string' || providerSessionId === '') return null
    return {
      provider: record?.provider ?? record?.importSource?.provider ?? defaultProvider,
      providerSessionId,
      cwd: record?.importSource?.cwd ?? undefined,
    }
  }

  /** The baseline: the persisted import leaf, else the last anchored turn.
   *  An old record with neither cannot be compared, and stays uncompared. */
  function baselineLeafOf(sessionId, record = registry.get(sessionId)) {
    const imported = record?.importSource?.leaf
    if (typeof imported === 'string' && imported !== '') return imported
    const anchors = typeof registry.turnAnchorsOf === 'function'
      ? registry.turnAnchorsOf(sessionId)
      : []
    return lastAnchorLeafOf(anchors)
  }

  /** Read the source's current leaf once. Unreadable or empty is `null`: the
   *  caller can neither prove a match nor a divergence. */
  async function currentLeafOf(sessionId) {
    const record = registry.get(sessionId)
    if (!record) return null
    const facts = sourceFacts(record)
    if (!facts) return null
    try {
      const transcript = await source.read(facts)
      const leaf = transcript?.leaf
      return typeof leaf === 'string' && leaf !== '' ? leaf : null
    } catch (error) {
      logger?.debug?.(
        `[dsh-unified-canvas] divergence check skipped for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      )
      return null
    }
  }

  /** Compare the source's current leaf with the baseline, without persisting. */
  async function detect(sessionId) {
    const record = registry.get(sessionId)
    if (!record) return null
    const anchorLeaf = baselineLeafOf(sessionId, record)
    if (!anchorLeaf) return null
    const providerLeaf = await currentLeafOf(sessionId)
    if (!providerLeaf || providerLeaf === anchorLeaf) return null
    return { providerLeaf, anchorLeaf }
  }

  /** The persisted divergence, else a fresh comparison (persisted on a
   *  mismatch). A persisted divergence is sticky until an explicit exit. */
  async function check(sessionId) {
    const persisted = registry.get(sessionId)?.divergence ?? null
    if (persisted) return persisted
    const found = await detect(sessionId)
    if (!found) return null
    await registry.put(sessionId, { divergence: found })
    return found
  }

  function of(sessionId) {
    return registry.get(sessionId)?.divergence ?? null
  }

  async function clear(sessionId) {
    await registry.put(sessionId, { divergence: null })
  }

  return { detect, check, of, clear, currentLeafOf, baselineLeafOf }
}
