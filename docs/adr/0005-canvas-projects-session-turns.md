# The canvas projects session turns; the host registry owns session facts

A session turn is not canvas content. The DSH session store is the only source of truth for a turn's question, answer, tools, approvals, and usage; the canvas renders it from host snapshots and events and persists only `sessionId`, `turnId`, `index`, and display state. Facts that must outlive any canvas — import source, lineage, home canvas, lock, divergence, provider anchors, and branch/rewind/subagent records — live in a host-side **session registry** (a versioned, atomically replaced JSON file in the plugin data directory). The **canvas document** (IndexedDB, one versioned document per canvas) is authoritative only for canvas-owned state: layout, edges, frames, collapse, freeze, injection edges, pending turns, and canvas-native nodes. Provider ids and anchors never enter canvas data. The one turn whose content the canvas owns is the **pending turn**; it moves to the session on send while keeping its node id.

**Consequences**

- Reconcile is by `(sessionId, turnId)`: a DSH turn missing from the canvas is appended to its frame (DSH is the only writer); a canvas turn missing from DSH becomes an `unavailable` placeholder and is never silently deleted. The canvas never polls provider transcripts.
- A host fact is written before the canvas projection of it; on reload the canvas re-derives from the host. If the host is unreachable the canvas degrades to read-only: layout remains usable, session content shows as unavailable, and sending is disabled. A corrupt registry is set aside, not overwritten; affected frames become `unregistered` and require re-import.
- Unbinding a session frame is a clean canvas removal — frame, turn nodes and every incident edge, including crossing reference/injection edges. The session survives in the registry with `homeCanvasId: null`; a canvas may later take it back only through an explicit "make home" action. This amends ADR 0004's "keep and draw broken" rule.
- Sending is the commit boundary for a pending turn: its node id is kept, `turnId`/`index` are attached when the turn starts, and it can no longer be resurrected as a pending turn. Undo covers canvas-local state only; send, freeze, fork, rewind, import, conversion, unbind, and lease/lock/divergence changes never enter the undo stack.
- Multiple canvases follow the same session through host broadcast and a monotonic revision; only the home canvas may stage or send, and other canvases show read-only links. Within one browser, a canvas has a single writing tab (Web Locks); a second tab is read-only until it takes over.
- The registry never auto-deletes a record: a record whose DSH session disappears is marked `orphaned`, keeping its provider anchors and lineage until the user explicitly forgets it.
- Legacy thoughtdag IndexedDB data is not read or migrated: the new plugin uses its own key namespace and `schemaVersion`, and old keys are only offered for explicit cleanup.
- The registry is one JSON file in v1; its growth limit and future schema migration are deliberately left to measurement.

**Considered and rejected**

- **Canvas copies of turn content**: two sources of truth, drift against sidebar/external writes, and a large persisted payload; the provider transcript is also not a real-time source (the SDK spike).
- **Registry in IndexedDB only**: sessions must be addressable without any canvas, and a browser-local store cannot be the host's authority.
- **Everything on the host, including canvas documents**: a larger change with no v1 benefit; canvas layout is browser-local presentation state.
- **Tombstone or hidden frame on unbind**: the user chose clean removal; crossing edges are reference/injection relations, not history worth keeping dangling.
- **Last-write-wins across tabs**: layout edits have no merge semantics; a single writer is the honest model.
- **Auto-GC of orphaned registry records**: would destroy the anchors and lineage needed for diagnosis and re-import.
