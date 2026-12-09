# ThoughtDAG × DSH canvas

Vocabulary for the unified canvas: DSH agent sessions and canvas-native conversations on one canvas.

## Language

**Session**:
A DSH session — the unit of agent context; the canvas groups its turns in one frame.
_Avoid_: conversation (for agent sessions), thread

**Blank session**:
A DSH session with no started turn; the canvas shows it as an empty frame and may reconfigure it until its first turn starts.
_Avoid_: draft session, empty session

**Turn**:
One user message and its assistant response inside a session; the canvas node.
_Avoid_: message, round, exchange

**Turn payload**:
The single user message sent for one turn: the cross-boundary staged context plus the question. It never repeats the target session's own history.
_Avoid_: prompt, context dump

**Turn usage**:
The provider-reported token accounting for one completed turn; the canvas displays only reported buckets and never estimates them.
_Avoid_: cost, metrics

**Context footprint**:
The prompt size of the latest completed turn, summed from its reported input and cache buckets; it is not a share of the context window.
_Avoid_: context window usage, context percentage

**Compaction boundary**:
A point where the provider rebuilt the session context, so earlier turns are no longer sent verbatim; it is an event, not a turn.
_Avoid_: compacted turn, summary turn

**Session provider**:
The canvas-facing contract that creates, reads, forks, and drives sessions; the host implements it over DSH.
_Avoid_: adapter, client

**Session driver**:
The host-side contract that executes one provider's turns inside a DSH preset; the Claude driver runs the Agent SDK.
_Avoid_: provider, backend

**Runtime**:
The live provider executor for one session: a resolved DSH agent or an SDK process. It starts on the first turn, is kept while a turn, approval or subagent is running, is released after ten idle minutes or on teardown, and is rebuilt with `resume` on the next turn. Live runtimes are bounded host-wide by a capacity.
_Avoid_: process (a runtime may be an in-process agent), client, connection

**Lease**:
Whether this plugin may write to a session now (`owned`) or only observe it (`observed`); a locked import is `observed`.
_Avoid_: lock (a lock explains why a session is observed), ownership

**Link**:
The host-side mapping from a DSH session to a provider session, including per-turn anchors.
_Avoid_: mapping, binding (binding is the canvas-home relation)

**Turn anchor**:
The provider-native positions for one turn: the user-message uuid used by file rewind, and the last chain entry used as a fork cut.
_Avoid_: checkpoint, cursor

**Pending turn**:
A turn the composer has created before the session names it: its question and staged context are already on the canvas, and the node keeps its place when the host returns the turn id.
_Avoid_: draft, composer state

**Staged context**:
The cross-boundary materials and references assembled for a pending turn before send.
_Avoid_: injected history, context snapshot

**Converted session**:
A session turned into canvas-native compiled context; it keeps its frame and turn chain but no longer follows a runtime.
_Avoid_: detached session, frozen session

**Import**:
The one-time takeover of an external provider session: its transcript is seeded into a new DSH session, the provider session is linked, and that DSH session becomes the sole writer.
_Avoid_: mirror, sync, adopt, snapshot

**Locked session**:
An imported session whose source may still have another writer, or whose idleness could not be confirmed; it is a read-only snapshot until explicitly unlocked.
_Avoid_: observed session, mirror

**Unlock**:
The explicit re-check that turns a locked import into an owned session once the source is idle and has not diverged. When idleness cannot be proven, a force-unlock after an explicit warning records a `user-override` lock fact instead.
_Avoid_: adopt

**Home canvas**:
The single canvas that owns a session's editable frame and pending turns; other canvases show the session as a read-only link.
_Avoid_: source canvas, mirror

**Read-only link**:
A session shown on a non-home canvas as a read-only projection; it cannot stage, inject, or send.
_Avoid_: mirror, import

**Import generation**:
The ordinal of an import of the same provider session; a later generation is a new DSH session, not an update of the earlier one.
_Avoid_: re-import (when it means sync)

**Upstream session**:
A session in the provider's parent chain behind the session being imported. Importing with upstream seeds each ancestor root-first as its own DSH session; the chain stops at a root or at a session already imported as `ready`.
_Avoid_: parent turn, history (the upstream is whole sessions, not a pick of earlier turns)

**Import batch**:
The ordered takeovers one import-dialog run performs: ancestors root-first, then the target. Stopping prevents the next step from starting but never aborts the step in flight; a failed or stopped step leaves later steps unstarted and recoverable.
_Avoid_: bulk import, sync

**Divergence**:
The provider session's leaf has moved past the anchor the imported DSH session last wrote, because another writer appended turns.
_Avoid_: conflict (a lease conflict is a different thing)

**Branch**:
A new session forked at a turn that is kept; the source session is unchanged and the working tree is not restored.
_Avoid_: fork (the provider primitive), split

**Redo**:
The action that forks before a turn, discards that turn and later turns in the new session, and restores the files touched by that turn to their state before its user message.
_Avoid_: retry, regenerate (those keep the turn), rewind (file-only)

**File rewind**:
Restoring only the files touched by a turn's main-conversation Write/Edit to their state before its user message; it does not change the conversation.
_Avoid_: rollback (implies the conversation too), undo

**File restore**:
The standalone advanced repair action: a file rewind applied in place on an owned session, with no fork and no new session. Offered only for a completed turn with a child-native checkpoint; the conversation stays at the head and the frame is marked file-state stale.
_Avoid_: redo without a fork (no child exists), truncate

**File-state stale**:
A turn or session whose conversation remains but whose file changes have been undone by a later redo or file rewind.
_Avoid_: dirty, out of sync

**Partial redo**:
A redo whose child session exists but whose file rewind failed or skipped links. The child is kept and gated: it cannot take a turn until the person retries the rewind or keeps the current files.
_Avoid_: failed redo (the child is not discarded), rollback

**Writer check**:
The shared-cwd liveness probe a redo runs before forking: `clear` proceeds, `busy` refuses, and `unverified` requires an explicit acknowledgment.
_Avoid_: lock, mutex

**Branch cut**:
The turn boundary where a fork is taken: a branch keeps turn N and cuts after it; a redo cuts before turn N.
_Avoid_: checkpoint, cursor

**Inherited prefix**:
The turns a branch child shares with its source through the cut; they exist in the child's DSH log but only the source frame draws them, so the canvas never duplicates the history.
_Avoid_: copied history, replayed prefix

**Seed**:
Creating a branch child's provider session from the source's DSH-side history instead of a provider fork; used when the source has no provider link, and as the repair path for an unlinked half-built child (the canvas forks a seeded replacement and drops the broken frame, while the broken session stays in the sidebar).
_Avoid_: copy, clone

**Provider session**:
The provider's own session identity (for Claude, its session uuid); never the canvas identity.
_Avoid_: agent session

**Session frame**:
The canvas region that groups one session's turn nodes; its bounds are derived from its members, not stored as free geometry.
_Avoid_: session group, container

**Empty frame**:
A session frame whose session is still blank; it holds the pending first turn.
_Avoid_: draft frame, placeholder session

**Unbind**:
Removing a session's frame, all its turn nodes and incident edges from a canvas; the session survives in the host registry.
_Avoid_: delete session, detach (a converted session is detached from a runtime, not unbound)

**Session conversion**:
Turning one DSH session in place into canvas compiled context: the frame and turn chain stay, the unsent pending turn becomes a canvas-native pending node, and the DSH session is retained as a read-only source. The registry records `converted.canvasId`, releases the home and observes the lease; the converted turns can be sent, forked or file-rewound no further.
_Avoid_: migration (the home moved in the past; this changes what the session is), export (nothing leaves the canvas)

**Canvas document**:
The per-canvas persisted record of frames, nodes, edges, layout, pending turns and canvas-owned state; it holds no session turn content.
_Avoid_: canvas (a canvas is the document plus its runtime projection), project

**Session registry**:
The host-side authoritative record of sessions, imports, lineage, home canvas, lock/divergence, provider anchors, and branch/rewind/subagent facts.
_Avoid_: link ledger (that is the provider-anchor half), database

**Projection**:
A session's turns as rendered from DSH snapshots and events rather than stored copies.
_Avoid_: mirror, snapshot

**Approval observation**:
The host's read-only record of an approval request or agent question raised during a session turn; it carries the request, its turn, and (after the person answers in the DSH composer) the decision, and the canvas never answers it.
_Avoid_: approval card, approval action

**Orphaned session**:
A session registry record whose DSH session no longer exists; kept for lineage and re-import until explicitly forgotten.
_Avoid_: deleted session

**Unregistered session**:
A session the registry cannot vouch for because its record is corrupt or missing; the canvas keeps the last projection read-only and offers re-import, but not writes.
_Avoid_: orphaned (the DSH session is missing there, not the registry record)

**Tombstone**:
A session frame whose DSH session was deleted; it keeps the last projection read-only until unbound or removed from the canvas.
_Avoid_: orphaned, archived

**Subagent run**:
One execution of a canvas branch by a subagent under a session; its result is the dispatch turn's `tool_result`, and its host-side record is not a session turn.
_Avoid_: fork run, child session

**Host fork fallback**:
The dispatch path used when the provider's native Agent tool or a dispatchable target session is unavailable: the host runs an external subagent on the branch payload and records the same `SubagentRun`; it may create a provider session and is not the primary path (ADR 0008).
_Avoid_: synthetic run, second-class run

**Dispatch turn**:
The session turn in which the session's model starts a subagent run; it references the source branch but does not carry the branch's payload, and its Agent card shows the run's result.
_Avoid_: spawn turn, dispatch message

**Canvas subagent**:
The role a session uses to run a branch on its behalf; it starts without the session's message history and loads the branch's compiled payload itself.
_Avoid_: worker, agent definition

**Agent card**:
The dispatch turn's native Agent tool-use card; it shows the subagent run's status, errors, and full result, and can be collapsed without losing the record. It is part of the turn, not a separate canvas node.
_Avoid_: result card, result child, subagent result card

**Injection**:
The one-time transfer of a canvas node's context into a session turn; it is a canvas-owned relation, not session history.
_Avoid_: mirror, sync

**Frozen source**:
A node whose content has been sent in an injection; it stays read-only globally until explicitly unfrozen.
_Avoid_: locked (a locked session is a lease state), archived

**Frozen source reference**:
The persisted record a sent turn keeps of one source it carried: source kind, source id, node or turn identity, and freeze time. Redo re-derives the payload from it; it never stores the source's content.
_Avoid_: payload snapshot, copied context

**Full reference**:
A cross-mechanism reference that carries the source turn's whole ancestor chain Q/A; dotted, and fixed by the creation gesture.
_Avoid_: deep reference, full edge

**Single-turn reference**:
A cross-mechanism reference that carries the source turn's Q/A plus the upstream question trail; dashed.
_Avoid_: quote reference, shallow reference
