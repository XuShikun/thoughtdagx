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
Whether this plugin may write to a session now (`owned`) or only observe it (`observed`).
_Avoid_: lock, ownership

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

**Live mirror**:
A read-only projection of a session owned by someone else.
_Avoid_: import (an import is a one-time snapshot)

**Retro-import**:
A one-time snapshot of an external session into a new DSH session, linked back to the original provider session.
_Avoid_: sync, adopt

**Provider session**:
The provider's own session identity (for Claude, its session uuid); never the canvas identity.
_Avoid_: agent session
