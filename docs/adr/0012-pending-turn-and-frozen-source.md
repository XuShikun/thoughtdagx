# A pending turn is canvas document state; a frozen source is a setting

A send creates the pending turn in the canvas document before the host is prompted. The ref carries the stable node id, the question, its frame and turn index, and the pending turn id that doubles as the send idempotency key. `submittedAt` is stamped at submit time and the ref is written durably before the prompt is issued: on reload the canvas re-seeds every pending ref, adopts a host turn at the ref's index with the same question as the produced turn (even if that session is now locked or converted), and otherwise re-drives only the submitted refs with the same idempotency key. The node keeps its id either way. Adoption also covers a host restart that lost its in-memory idempotency table. An unsent draft is restored but never fired. When the session is locked, converted or unreachable the pending node stays; the frame exposes a specific disabled reason instead of a generic "not writable".

Sending a canvas node into a turn freezes it: `frozenAt` marks the source read-only until an explicit unfreeze. `frozenAt` is classified as a setting by the history slice, so undo/redo can neither freeze nor unfreeze — the frozen fact belongs to the send, not to the editing timeline. Every manual editing entry point (question, response, in-place rerun) refuses a frozen node with the same message; automatic reruns skip silently so one upstream change does not toast per node. The compiled source reference a turn carries, and its minimal persisted shape, are #34's to define; this decision only fixes the canvas-side facts (ADR 0007's payload is unchanged).

Unbinding removes the frame, its turn refs and its pending refs from the document and releases the runtime immediately; the DSH session stays in the registry. Deleting a canvas (from the switcher or an atlas recast) deletes its document, so no dangling pending refs survive either; the confirm names how many pending turns go with it.

**Consequences**

- A reload is safe at any point of a send: before the prompt the node is a draft, after it is an idempotent retry.
- Undo never resurrects an editable copy of content that already left the canvas, and unfreezing is always a deliberate act.
- A send freezes exactly the source node ids the payload compiler included. A node id the app was explicitly given but cannot resolve yet stays frozen (a named source is still a source); a resolved source the compiler refuses (archived, not completed) is neither frozen nor written as a frozen ref. Frozen source refs live beside the pending ref, whose #32 shape is unchanged.
- A send refused by the composer's own checks never becomes pending, so only the checked reasons are ever shown. A send the host rejects after submission withdraws the optimistic node (nothing durable became of it) but leaves its sources frozen; a resume failure keeps the pending node because the host may already hold the turn. Either way the person's source stays frozen until they explicitly unfreeze.

**Considered and rejected**

- **Persist pending turns only after the send resolves**: a reload mid-send would lose the node and the idempotency key; rejected.
- **Treat `frozenAt` as content**: undo could unfreeze a sent source, defeating the invariant; rejected.
- **Auto-fire every restored pending turn**: a draft the person never sent would run on reload; rejected.
