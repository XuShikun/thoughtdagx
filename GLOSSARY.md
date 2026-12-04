# ThoughtDAG × DSH canvas

Vocabulary for the unified canvas: DSH agent sessions and canvas-native conversations on one canvas.

## Language

**Session**:
A DSH session — the unit of agent context; the canvas groups its turns in one frame.
_Avoid_: conversation (for agent sessions), thread

**Turn**:
One user message and its assistant response inside a session; the canvas node.
_Avoid_: message, round, exchange

**Session provider**:
The canvas-facing contract that creates, reads, forks, and drives sessions; the host implements it over DSH.
_Avoid_: adapter, runtime

**Session driver**:
The host-side contract that executes one provider's turns inside a DSH preset; the Claude driver runs the Agent SDK.
_Avoid_: provider, backend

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
A turn whose question and staged context exist on the canvas but have not been sent to the session.
_Avoid_: draft, composer state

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
The explicit re-check that turns a locked import into an owned session once the source is idle and has not diverged.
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

**Divergence**:
The provider session's leaf has moved past the anchor the imported DSH session last wrote, because another writer appended turns.
_Avoid_: conflict (a lease conflict is a different thing)

**Provider session**:
The provider's own session identity (for Claude, its session uuid); never the canvas identity.
_Avoid_: agent session
