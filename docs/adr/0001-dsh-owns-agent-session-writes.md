# DSH owns agent session writes; the canvas is a client

Canvas agent sessions are DSH sessions, and the DSH session store is the only writer. A Claude-backed session is a DSH session carrying a Claude agent preset; the Claude Agent SDK runs inside the plugin host as that preset's `llm/stream` adapter, one SDK subprocess per session. The canvas never appends session events and never spawns a competing runtime — it reads snapshots/events and drives turns through the host's client contract.

**Consequences**

- Fork, continue, cancel, and approval flow through `sessionController` / `agent` / the approval waterfall, so the sidebar, projection cache, titles, and navigation keep working unchanged.
- Provider session ids and per-turn anchors live in the host's link ledger, not in canvas data; the canvas identifies a session by DSH `sessionId` and a turn by a host-derived `turnId`.
- An external session can be observed read-only (`lease: observed`) until the plugin acquires the write lease; importing it as a snapshot does not by itself grant the lease.
- Considered and rejected: the plugin host owning its own Claude runtime and importing into DSH (two writers, duplicate session stores); a hybrid where canvas-created sessions stay canvas-owned while DSH-native sessions are DSH-owned (two ownership models on one canvas).
