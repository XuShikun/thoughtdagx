# Usage and compaction are display-only projections, and compaction is a first-class client event

The canvas shows provider-reported token usage and compaction as read-only projections: the session frame header carries the latest completed turn's context footprint and the latest completed compaction chip, while the turn detail footer carries per-turn usage and its timeline carries a compaction item. The canvas never estimates a missing number, never shows a context-window percentage without an authoritative denominator, and never offers a manual compact action in v1; density follows DSH's `performanceUsage` setting. Compaction is a first-class client event, not a `raw` payload: the host `SessionDriver` normalizes DSH's native `compaction/*` lifecycle and the Claude SDK's `system/compact_boundary` into `{ compactionId, turnId | null, trigger, beforeTokens?, afterTokens?, droppedTokens?, outcome, error? }`. The `usage` event keeps the shape of DSH's `TurnTokenUsage` (`uncachedInputTokens`, `outputTokens`, `totalTokens`, optional cache read/write, optional reasoning, optional routes) plus an optional `costUsd`; provider-specific fields stay in `raw`.

**Consequences**

- ADR 0002's client event vocabulary is extended with `compaction`; the ceiling is now turn/text/thinking/tool/approval/usage/compaction/end.
- Only provider-exact counts are displayed. The Claude SDK boundary reports `trigger` and `pre_tokens` only; the `postTokens`/`droppedTokens` figures from the CLD-SES-005 run are harness measurements, not boundary fields, so v1 shows at most "compacted · before N".
- DSH's `compaction/summary.shadowedTokenCount` is a fixed-estimator price, not provider-exact, so it is not mapped to `droppedTokens`; it stays in the host compaction record.
- A capability declaration distinguishes "provider does not support this" (block absent) from "supported but missing for this turn" (shows "unreported"/`—`); compaction absence is normal and never labeled unreported.
- A between-turn compaction (`turn: null`) is anchored to the next turn's detail and marked by a non-interactive tick on the frame's turn chain; it never becomes a canvas node, preserving one node per turn.
- Locked imports, read-only links and converted sessions keep their historical projection read-only; conversion produces no new usage or compaction events.
- The canvas adds no manual compact action in v1; the session view remains the only command surface. A future provider capability may expose it.

**Considered and rejected**

- **Carrying compaction in `raw`**: the canvas would have to interpret provider-specific payloads for a user-visible state, contradicting ADR 0002's rule.
- **Hanging compaction on `turn-end` metadata**: compaction is not a turn fact and can occur between turns.
- **A standalone compaction node on the canvas**: the node layer is turn-only; compaction does not change turn order or edges.
- **A session-level usage dialog**: turn detail already owns the buckets; a second aggregate view adds a redundant surface.
- **Deriving `afterTokens`/`droppedTokens` from the next turn's prompt**: an inference, not a provider report, and would misrepresent the boundary.
- **Manual compact from the canvas**: compaction is provider-owned; duplicating the command outside the session view adds a second write path.
- **A canvas-specific density toggle**: DSH's `performanceUsage` already defines the user's preference.
