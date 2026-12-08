# DSH owns agent session writes; the canvas is a client

Canvas agent sessions are DSH sessions, and the DSH session store is the only writer. A Claude-backed session is a DSH session carrying a Claude agent preset; the Claude Agent SDK runs inside the plugin host as that preset's `llm/stream` adapter, one SDK subprocess per session. The canvas never appends session events and never spawns a competing runtime — it reads snapshots/events and drives turns through the host's client contract.

**Consequences**

- Fork, continue, cancel, and approval flow through `sessionController` / `agent` / the approval waterfall, so the sidebar, projection cache, titles, and navigation keep working unchanged.
- Provider session ids and per-turn anchors live in the host's link ledger, not in canvas data; the canvas identifies a session by DSH `sessionId` and a turn by a host-derived `turnId`.
- An external session can be observed read-only (`lease: observed`) until the plugin acquires the write lease; importing it as a snapshot does not by itself grant the lease.
- Provider configuration follows this adapter boundary rather than a second DSH-managed path: the route is registered with the LLM registry, its model list comes from the adapter, and authentication stays with Claude Code's own local mechanism. The v1 scope and its known approximations (model-picker filtering, `permissionMode`-only mapping) are recorded in the SessionProvider contract ticket (#5) addendum of 2026-12-06 and ADR 0013: the canvas maps its permission modes to DSH presets, and `workspace-write` is Claude's approval policy, not an OS-level sandbox, so Claude's tools are not bound by the DSH shell sandbox.
- Considered and rejected: the plugin host owning its own Claude runtime and importing into DSH (two writers, duplicate session stores); a hybrid where canvas-created sessions stay canvas-owned while DSH-native sessions are DSH-owned (two ownership models on one canvas).
