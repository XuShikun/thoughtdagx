# SessionProvider is split into a client contract and a host driver, with lease and link as orthogonal state

The canvas consumes a `SessionProvider` contract keyed by DSH `sessionId` and host-derived `turnId`; the host implements a `SessionDriver` per provider (Claude now; native DSH and other CLIs later). Provider-native identities and per-turn cut anchors stay in the host's link ledger: each turn records a rewind anchor (the provider user-message uuid) and a fork anchor (the last chain entry of the retained turn). A session's `lease` (`owned` | `observed`) gates writes and its `link` (`linked` | `unlinked`) gates fork; neither is derived from where the session came from, so an imported Claude session has the same capabilities as a created one once it is linked and leased.

**Consequences**

- Providers without file rewind declare `rewindFiles: false`; providers that cannot expose per-turn cut anchors cannot support fork. The two anchor kinds are required because `rewindFiles` is anchored on the user message while `resumeSessionAt`/`forkSession` must cut on the retained turn's last chain entry — cutting on the user message drops that turn's answer.
- The client event vocabulary (turn/text/thinking/tool/approval/usage/end) is the ceiling; provider-specific payloads travel in `raw` until the vocabulary is versioned.
- Subagent execution, queueing, and external-session discovery are capability-gated optional surfaces; subagent results must be written back through DSH (`inject`/`prompt`), never by appending the session log.
- Native DSH is the degenerate driver: `link` is identity, fork is `sessionController.fork`, `rewindFiles` is false, and approvals/questions are already DSH's.
- Considered and rejected: one interface spanning client and host (mixes UI reads with process lifetime); gating capabilities by session origin (a native Claude session imported as a snapshot is not intrinsically less capable — only its lease and link differ).
