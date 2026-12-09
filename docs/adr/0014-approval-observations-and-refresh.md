# An approval observation reaches the canvas as a payload-free refresh, never as a write

The canvas shows approvals and agent questions but never answers them: the one answer entry is the DSH session composer. This ADR records the client-side shape of that rule under ADR 0002's vocabulary ceiling (last extended by ADR 0009).

**Decision**

- ADR 0002's client event vocabulary is extended with `refresh`; the ceiling is now turn/text/thinking/tool/approval/usage/compaction/refresh/end.
- `SessionSnapshot.approvals` is the authoritative read-only list of approval observations the host currently knows; `TurnSnapshot.approval` attaches the same record to the turn it belongs to. A record without `decision` is pending; one with `decision` is the audit of an answer given in the DSH composer.
- `refresh` is the only new event (optionally `reason: 'approval'`). It carries no approval payload and no revision: the canvas re-reads the snapshot, so a reminder always follows the host's durable facts instead of a racing broadcast. There is no `approval-resolved` client event; a resolution is just another snapshot change signalled by the same refresh.
- A durable assistant message may carry the turn's complete `thinking` text beside its `delta`. It is detail-timeline content. The map summary is built without it, so reasoning can never leak into the zoomed-out layer.
- The host delegates every request to the native handler (`next()`), publishes nothing writable, and holds the session's runtime under the approval's lifecycle token (ADR 0011) while the request is pending. The bridge keeps `answerApproval` unsupported.

**Consequences**

- The vocabulary extension is recorded here rather than smuggled into a provider payload; provider-specific data still stays in `raw`.
- Freshness depends on a snapshot read per refresh. That read is cheap because the host already caches the transcript scan, and it keeps approval state single-sourced.
- A dead stream is not a turn failure: publishing an observation is best-effort, while the native answer continues.
- Canvas code must not derive an approval answer path from these records; if such a path is ever wanted, it needs a new ADR that changes the writer rule, not a new event.
