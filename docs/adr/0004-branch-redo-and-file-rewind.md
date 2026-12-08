# A fork is the only cut; redo restores files, deletion never enters a live session

DSH sessions are append-only and the canvas is not a writer, so the canvas never truncates a conversation in place. Moving back to an earlier turn always creates a new DSH session and a new provider session. A turn offers two actions: **Branch** forks at turn N and keeps turn N, leaving the working tree as it is; **Redo** forks before turn N, drops turn N and everything after it from the new session, and restores the files touched by turn N to their state before its user message. Redo is offered only when a file checkpoint exists and can be rewound; it never silently degrades to a file-less branch. The host composes fork and file rewind into one recipe, while the provider contract keeps `fork`, `previewRewind`, and `applyRewind` as separate primitives. Deletion follows the same mechanism boundary: cascade only along solid structural edges, never into a live session; a live turn is removed only by removing its whole frame (unbind), and a pending turn is discarded only after explicit confirmation.

**Consequences**

- The old session is never mutated or deleted. A redo leaves the old session and its turns in place, marks turns from N onward `fileStateStale`, and shows a banner on the old frame; the user may unbind the frame explicitly.
- Branch and redo both create a new session and a new frame; the canvas edge from turn N (branch) or turn N−1 (redo) is solid. Downstream forks of the old session remain valid.
- The host ledger is authoritative for the redo record and the stale marker; canvas nodes persist only DSH `sessionId`/`turnId` and display flags.
- File rewind covers only files touched by main-conversation Write/Edit. Bash-created or externally modified files are not restored; the confirmation dialog states this.
- A shared cwd is checked before apply: a confirmed live writer refuses (`cwd-busy`); an unconfirmed writer warns and requires explicit acknowledgment. Preview is always allowed.
- Rewind requires `owned`; locked/observed imports and converted sessions have no file rewind in the UI. Conversion discloses that it loses file rewind.
- A running turn blocks redo until stop or turn end; a pending turn does not block it and is unaffected; divergence blocks apply until resolved; a missing anchor disables the action with a reason.
- Fork failure leaves files untouched. Rewind failure after a successful fork leaves the child session with a gated pending turn and a `partial` record; there is no automatic rollback or self-built snapshot.
- v1 uses standalone `forkSession` and does not copy inherited file checkpoints (`forkCopiesFileHistory: false`); the child's own new turns are expected to create their own checkpoints, to be verified before implementation.
- Deleting an ordinary node removes its incident edges and leaves no dangling edge; removing a session frame (unbind) likewise removes the frame, its turn nodes, and every incident edge, including crossing reference/injection edges. The canvas never leaves a dangling edge. Deleting a canvas or removing a frame discards its unsent pending turns after explicit confirmation. (Amended by ADR 0005: the earlier "keep and draw broken" rule for frame/session-level removal is retired — unbind is a clean removal, and the session survives only in the host registry.)

**Considered and rejected**

- **In-place truncation of the same session**: DSH is append-only and the canvas is not a writer; truncating only the provider session would fork the conversation from DSH's projection. Rejected.
- **Standalone file rewind without a fork**: rewind restores files but leaves the conversation at the head, so the retained conversation and the working tree no longer agree. It survives only as an advanced repair action, not the product's "redo".
- **Rebinding the frame to an earlier turn**: it would make one frame show a different session identity, break multi-canvas read-only links, and blur lineage. Rejected.
- **Automatic rollback or internal snapshots**: duplicates the provider's checkpoint store and creates a second source of truth; the confirmation flow and VCS/backup guidance are the recovery path.

**Amendment (#38): the advanced repair action**

The standalone file restore is implemented as the advanced repair action described above. It is offered only on an `owned` session for a completed turn with a child-native checkpoint, and it runs the same dry-run and shared-cwd rules as the redo's file half. It neither forks nor edits the conversation; a success marks the frame `fileStateStaleFromTurnId` so the retained conversation is visibly out of step with its working tree, and a failure leaves the session and the conversation intact while recording `failed` in the rewind ledger and marking the frame stale, since the primitive may have written some files before it threw.
