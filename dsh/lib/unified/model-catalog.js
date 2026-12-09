// The canvas's model catalog (#31).
//
// The provider route is registered with the DSH LLM registry under the same
// name as the agent preset, so the route the canvas names and the route the
// preset's adapter serves are the same one. The catalog has three sources, in
// priority order:
//
//   1. a live runtime's `supportedModels()` refresh, cached per route;
//   2. the adapter's `listModels()` (the host's declaration);
//   3. the static alias table, so a selector is useful before any runtime
//      exists — no resident probe query is started for it.
//
// `ensureModelRoute` never replaces an adapter another plugin registered: a
// host that already serves the route keeps serving it. The fallback adapter
// advertises the same table and refuses to stream, which is honest because
// the canvas's turns run through the preset's own runtime, not through this
// catalog declaration.

import { SessionError, messageOf } from './contract.js'

/** The static aliases the ticket names: enough for a selector before a live
 *  runtime exists, without pretending to be account-accurate. */
export const STATIC_MODEL_ALIASES = Object.freeze([
  Object.freeze({ id: 'sonnet', name: 'Sonnet' }),
  Object.freeze({ id: 'opus', name: 'Opus' }),
  Object.freeze({ id: 'haiku', name: 'Haiku' }),
])

function normalizeEntry(provider, model) {
  if (!model || typeof model !== 'object') return null
  const id = typeof model.id === 'string' && model.id !== ''
    ? model.id
    : typeof model.value === 'string' && model.value !== ''
      ? model.value
      : null
  if (!id) return null
  const name = typeof model.name === 'string' && model.name !== ''
    ? model.name
    : typeof model.displayName === 'string' && model.displayName !== ''
      ? model.displayName
      : id
  const description = typeof model.description === 'string' && model.description !== ''
    ? model.description
    : undefined
  return {
    provider,
    id,
    name,
    ...(description ? { description } : {}),
  }
}

function normalizeList(provider, models) {
  if (!Array.isArray(models)) return []
  const seen = new Set()
  const out = []
  for (const model of models) {
    const entry = normalizeEntry(provider, model)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push(entry)
  }
  return out
}

/**
 * @param {object} [options]
 * @param {string} [options.provider] - the route this canvas serves.
 * @param {object} [options.llm] - the DSH LLM registry (`listModels`).
 * @param {ReadonlyArray<object>} [options.staticModels] - the alias table.
 * @param {() => Array<{ sessionId?: string, runtime?: object }|object>} [options.liveRuntimes]
 *   - the host's live runtimes; one with `supportedModels()` refreshes the
 *   cache. It is never asked to start a runtime.
 * @returns {{ listModels: (provider: string) => Promise<{ provider: string, models: object[] }>,
 *   refresh: (provider: string, models: ReadonlyArray<object>) => Promise<void>,
 *   staticModels: () => object[] }}
 */
export function createModelCatalog({
  provider = 'claude',
  llm = null,
  staticModels = STATIC_MODEL_ALIASES,
  liveRuntimes = null,
} = {}) {
  const seeds = Object.freeze(normalizeList(provider, staticModels))
  // A live-runtime refresh is the most accurate answer; it is replaced by the
  // next refresh and never invalidated by a later adapter read.
  const refreshed = new Map()

  async function refreshFromLive(route) {
    if (route !== provider || typeof liveRuntimes !== 'function') return
    let entries = []
    try {
      entries = liveRuntimes() ?? []
    } catch {
      return
    }
    for (const entry of entries) {
      const runtime = entry?.runtime ?? entry
      if (typeof runtime?.supportedModels !== 'function') continue
      try {
        const models = await runtime.supportedModels()
        if (Array.isArray(models) && models.length > 0) await refresh(route, models)
      } catch {
        // A live runtime that cannot answer keeps the cached catalog.
      }
    }
  }

  async function listModels(route = provider) {
    if (typeof route !== 'string' || route === '') {
      throw new SessionError('bad-request', 'listModels needs a provider route', { provider: route ?? null })
    }
    // Only the route this canvas serves has runtimes to ask. This never
    // starts one: an idle session reports no entry.
    await refreshFromLive(route)
    const live = refreshed.get(route)
    if (live) return { provider: route, models: live }

    let adapterModels = []
    if (llm && typeof llm.listModels === 'function') {
      try {
        adapterModels = normalizeList(route, await llm.listModels(route))
      } catch {
        // An unreachable adapter is not an empty provider: fall back to the
        // static table so the selector still names its routes.
      }
    }
    const models = adapterModels.length > 0
      ? adapterModels
      : route === provider
        ? [...seeds]
        : []
    return { provider: route, models }
  }

  async function refresh(route, models) {
    if (typeof route !== 'string' || route === '') {
      throw new SessionError('bad-request', 'refresh needs a provider route', { provider: route ?? null })
    }
    const normalized = normalizeList(route, models)
    if (normalized.length > 0) refreshed.set(route, normalized)
  }

  return {
    listModels,
    refresh,
    staticModels: () => [...seeds],
  }
}

/**
 * Register a catalog-only adapter for the preset route when no other plugin
 * already serves it. The DSH native view and the canvas then read one model
 * group; the canvas still filters to the current session's provider.
 *
 * @param {object} options
 * @param {object} options.llm - the DSH LLM registry.
 * @param {string} [options.provider] - the preset route name.
 * @param {ReadonlyArray<object>} [options.staticModels]
 * @returns {{ registered: boolean, reason?: string }}
 */
export function ensureModelRoute({
  llm,
  provider = 'claude',
  staticModels = STATIC_MODEL_ALIASES,
} = {}) {
  if (!llm || typeof llm.registerAdapter !== 'function') {
    return { registered: false, reason: 'unsupported' }
  }
  let providers = []
  try {
    providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  } catch {
    // A registry that cannot list is treated as absent; a duplicate refusal
    // below still leaves the existing adapter untouched.
  }
  if (Array.isArray(providers) && providers.some((entry) => entry?.id === provider)) {
    return { registered: false, reason: 'existing' }
  }

  // Static-only on purpose: the adapter is this route's `llm.listModels`
  // target, so letting the catalog read the registry again would recurse
  // through the adapter it is backing.
  const catalog = createModelCatalog({ provider, staticModels })
  const adapter = {
    providerInfo(route) {
      return { id: route, name: route === provider ? 'Claude Code' : route }
    },
    // The harness resolves this at registration (DSH >= 0.2.2). The catalog
    // adapter runs no model turns, so it owns no retry policy of its own.
    providerRetryPolicy() {
      return undefined
    },
    async listModels(route) {
      return (await catalog.listModels(route)).models
    },
    async resolveModel(route, model) {
      return { provider: route, id: model, name: model }
    },
    async *stream() {
      throw new SessionError('unsupported', 'the canvas catalog adapter does not run model turns', {
        action: 'generateCanvas',
      })
    },
  }
  try {
    llm.registerAdapter([provider], adapter)
    return { registered: true }
  } catch (error) {
    // Two plugins racing for the same route: the first registration wins.
    if (/already registered/i.test(messageOf(error))) {
      return { registered: false, reason: 'existing' }
    }
    throw error
  }
}
