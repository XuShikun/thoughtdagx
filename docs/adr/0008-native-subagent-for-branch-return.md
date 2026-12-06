# A same-session branch returns through a native subagent, not a fork

A canvas branch that references an owned agent session and would otherwise send back into that session is dispatched to a **canvas subagent** under that session. The session's model starts the run in a **dispatch turn** by invoking the provider's native Agent tool with a zero-context agent definition; the subagent loads the branch's compiled payload itself through a read-only canvas tool and returns its report. The run is foreground: the Agent tool's `tool_result` is the report, and the session's model can use it in the same turn. No new top-level provider session is created; the subagent's transcript is a sidechain under the session's provider session. The host registry owns a **subagent run** record; the canvas owns only its display state, shown in the dispatch turn's **Agent card**, plus a status badge on the source branch. This replaces the host-fork path of #4 for same-session returns; the host fork remains a fallback.

**Consequences**

- The dispatch turn carries a branch reference, not the branch payload. The subagent resolves the branch through a read-only canvas tool, so the session's history does not absorb the branch's content and the model cannot silently paraphrase it. The subagent starts without the session's message history or rendered system prompt; it runs with the session's model, tool pool, and permission policy, minus the Agent tool to prevent recursion.
- The native path requires the Claude adapter to pass the canvas-subagent definition through the SDK's `agents` option and to leave the Agent tool available. The dispatch turn goes through the provider's approval unless the adapter scopes an allow rule for the canvas-subagent call.
- v1 is foreground-only. The adapter does not forward `task_started`/`task_progress`/`task_notification` and ignores `parent_tool_use_id`, so background returns and subagent streaming are deferred; a backgrounded run would complete without a result the canvas can project.
- The host applies a configurable timeout (default 30 minutes) to a foreground run; on expiry it stops the task and records `timeout`. The user can cancel the dispatch turn; the run is `cancelled`. There is no automatic retry.
- The run is recorded in the host registry: id, parent session, source branch, provider agent id, tool-use id, status (`running`/`completed`/`failed`/`cancelled`/`timeout`), timestamps, result, usage when reported, sidechain path, and error. Canvas nodes store only `subagentRunId` and display state.
- The result is a native `tool_result`; it cannot be edited or rejected because DSH is the sole writer. Retry is a new run; the Agent card can be collapsed but the record stays. Failure, empty output, permission denial, cancellation, and timeout surface in the dispatch turn's Agent card.
- The source branch and its upstream are read-only once dispatched; the input is frozen. A later change needs a new branch. This matches the frozen source of an injection.
- The canvas draws no context edge back into the session and creates no result child. The result stays in the dispatch turn: it is a normal session turn with an Agent tool_use card, and that card holds the status, error, and full report. The source branch carries only a status badge that jumps to the turn; lineage remains in the run record's `sourceBranchNodeId`.
- The subagent's file edits are not covered by redo or file rewind (#9); the Agent card discloses this. Its tool approvals bubble to the session view, where the composer takeover is the only place to answer (#11).
- Dispatch requires an `owned` target session; locked/observed imports, converted sessions, and divergent sessions are blocked until resolved. A branch without a reference to the target agent session, or a material-only branch, injects normally instead.
- The host fork remains the fallback when the native Agent tool is unavailable (provider or adapter gap, or a target session that cannot be dispatched): the host runs an external subagent on the branch payload and records the same run. The fallback may create a provider session and is not the primary path.

**Considered and rejected**

- **Host fork of the referenced turn (#4's v1)**: it creates a new top-level provider session and a separate run; the branch payload is self-contained, and the chosen native child run keeps the session clean and yields a real tool result. Kept only as a fallback.
- **Model-facing `subagent_type: 'fork'`**: it inherits the session's current head, not the branch's referenced turn, so it sees turns the branch never referenced; the SDK exposes no public fork overrides, the relay drops its notifications, and it is background-only. Deferred.
- **An SDK MCP tool that runs a nested query**: it is host-controlled but creates a top-level provider session, which is the shape this decision avoids.
- **Background `task_notification` return**: closer to `/subtask` and the original "next turn" idea, but the relay drops the events and ignores `parent_tool_use_id`; foreground `tool_result` is the supported path now. Deferred with the adapter work.
- **Putting the branch payload into the dispatch turn**: it would put the branch's content into the session's history and let the model paraphrase it; the branch reference plus the read-only canvas tool keeps the payload out and byte-exact.

**Status**

Accepted 2026-12-06. Supersedes the host-fork path of #4 for same-session returns; #4's "no return edge" remains. Amended by the subagent-dispatch prototype (#22): the result is shown in the dispatch turn's Agent card, so there is no result child and no return rail; the source branch keeps only a status badge that jumps to the turn. Prototype archived on the throwaway branch `prototype/subagent-dispatch`.
