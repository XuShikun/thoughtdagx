# Runtime is created lazily, released when idle, and bounded by a host-wide cap

A Claude-backed session starts its SDK subprocess only when its first turn begins. The host releases that runtime after ten minutes without a running turn, a pending approval, or a running subagent, and immediately when the frame or canvas closes, the session is archived or converted, or `releaseRuntime` is called. At most four runtime slots exist per DSH host by default (configurable); a slot normally holds a live runtime, and a host-fork subagent (#50) reserves one without starting a DSH runtime of its own. When a turn needs a runtime at the cap, the host evicts the least-recently-used idle runtime; if every runtime is busy, the turn waits in that session's serial queue while the canvas shows a waiting state. Turns are never rejected because of the cap. No process pool is used in v1.

**Consequences**

- Peak SDK memory is bounded by the cap (four runtimes ≈ 850 MB of baseline RSS) instead of growing with the number of session frames.
- A released runtime is rebuilt with `query({ resume })` on the next turn. The canvas shows a resuming state during the 1–2 s spawn/resume instead of appearing frozen.
- Running turns, pending approvals, and running subagents are never evicted, so the cap can delay work but never lose it.
- The cap is per DSH host process and is shared by every window and tab; it does not count DSH-native provider runtimes.
- Native Agent subagents share the parent session's SDK process and take no extra slot. A host-fork fallback that spawns its own process takes one.
- Streaming backpressure (host-side coalescing/limiting, canvas-side rAF batching) and frame virtualization are implementation guidelines, not part of this decision.
- The idle timeout and cap are configuration; changing them does not change the contract.

**Considered and rejected**

- **Release after every turn**: saves memory but adds a 1–2 s spawn/resume to every turn; rejected.
- **Keep runtimes alive until explicit close**: memory grows without bound with the number of session frames; rejected.
- **Process pool**: transcript and anchor state are session-bound, so pooling is complex with little benefit; rejected.
- **Reject new turns at the cap**: loses user work; queueing is safer.
- **Per-window cap**: the DSH host is one process shared by all clients, so a per-window count would overcommit.
- **Evict a running runtime**: loses an in-flight turn.
