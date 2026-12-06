# Create the blank session at confirm and configure it until its first turn

The new-session dialog creates the DSH session when the user confirms, not when the first turn is sent. That session is **blank** — it has no started turn. Until its first turn starts, the canvas may change its provider (agent preset) in place, and may change its cwd by creating a replacement blank and archiving the old one. The first turn locks both: DSH refuses `agentPresets.select` with `agent-preset/locked`. Model and permission mode stay switchable. Canceling an empty frame archives its blank session; DSH 0.2.3 has no public hard delete, so the session file remains on disk.

**Consequences**

- The canvas keeps a real `sessionId` from birth. Frames, pending turns, the host session registry, recovery, and other canvases never need a draft or reserved-but-nonexistent identity.
- A blank session exists before the first message. It starts no SDK runtime and is hidden in the sidebar unless it is the current blank; only the selected blank is visible in the DSH workspace tree.
- A provider change returns the same `sessionId`: the host reuses the blank through `sessionController.create({ sessionId, agentPreset })`, which re-selects the preset and logs `agent-preset/selected` before the first turn. A cwd change returns a new `sessionId`: the host creates a replacement blank, applies the old title, model, and permission mode, and archives the old blank. The canvas rebinds the frame and pending-turn to the returned id; node ids and incident edges stay stable because the pending node is canvas-owned and unchanged.
- The SessionProvider gains optional `reconfigureBlankSession(sessionId, input)` and `discardBlankSession(sessionId)`, capability-gated by `blankReconfigure` and `blankDiscard`. The host owns the DSH mechanics and serializes them with sends under the session's single-writer queue.
- Canceling checks blankness atomically, then archives through `workspace/archiveSession`. A session that has started a turn — including one started from the sidebar — returns `invalid-state` with reason `session-started`, and the frame stays as a normal session frame.
- A send that starts first wins the race: a later config change fails as `invalid-state` and the canvas refreshes to the locked state. A cwd replacement creates the new blank before archiving the old one, so a create failure never loses the pending question or staged payload.

**Considered and rejected**

- **Deferred creation with a canvas draft id**: extends provisional identity into the canvas document, the host registry, recovery, and every other canvas; the first send also becomes a create-plus-send transaction.
- **Pre-minted `sessionId` with deferred creation**: relies on the undocumented "create under a caller-named id" path and adds a reserved-but-nonexistent session state that DSH, the sidebar, and the registry do not understand.
- **Uniform replacement for every parameter change**: unnecessary `sessionId` churn; DSH already supports in-place preset re-selection before the first turn.
- **Physical deletion of the canceled blank's session file**: writes DSH persistence from the plugin, violating the single-writer and storage-ownership boundary; v1 accepts the archived file residue.
- **Refusing a cwd change while the blank is open in the main view, or navigating that view**: adds cross-plugin client-state coupling or canvas-controlled navigation for an edge with no data loss.
- **Navigating the main view when the canvas creates a session**: the canvas would steal focus; the explicit "open in session view" action remains the only navigation path.
