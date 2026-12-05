# Reference depth is fixed by the stroke; injection is a dotted full reference

Cross-boundary edges carry context by stroke: solid means the same managed context (session continuation or canvas mainline), **dashed** is a single-turn reference, and **dotted** is a full reference or an injection. A reference's depth is chosen by the creation gesture and never toggled afterwards: a plain drag yields a full reference (dotted; the whole ancestor chain Q/A plus the source turn's Q/A), while `Alt`+drag yields a single-turn reference (dashed; the source turn's Q/A plus the upstream question trail, questions only). Injection is also dotted because it delivers the target's complete compiled context. It is distinguished from a reference by direction (`session turn → canvas node` versus `canvas node/material → pending turn`), target (a pending turn), and lifecycle (a reference is rebuilt per bypass turn; an injection freezes on send), not by a further stroke. Depth remains an edge attribute (`contextDepth: 'full'`), not a structural conversion, and a canvas node never stores a reference list.

**Consequences**

- References stay edge-derived: `partitionContext` rebuilds them from cross-context edges, and a bypass node renders no reference list or reference blocks. Adding a reference means drawing an edge; changing its depth means deleting and redrawing it.
- Dedupe follows depth: a deeper full reference absorbs references to its ancestors, and a shallower reference is refused while a deeper full reference exists. A single-turn reference does not absorb ancestor answers because its trail carries questions only.
- The existing "full" UI path is retired: `setEdgeStructural` and the depth chip no longer turn a reference solid, and `setCrossLinkDepth` is not a depth control (it is unused and may be removed). Solid conversion remains only for edges that genuinely become same-context structure.
- An edge points at a session turn; the node it lands on carries the session/frame identity. Multi-session references stay out of scope; if a session itself later becomes a reference source, a `sourceKind` field is added then, not now.
- Cross-boundary ancestry comes from the DSH session turn sequence, because the session store is the source of truth and the canvas is a projection (ADR 0005). It must not be derived from canvas `walkUpAncestors`; the payload format and derivation are settled in the injection-payload ticket.
- Full/dotted exists only across a mechanism boundary: a session turn into a canvas node, or a canvas node/material into a pending turn. Within one session or one canvas mainline, solid already carries the context; a full reference there would duplicate it. Single-turn dashed references remain available within a canvas. (Amended by ADR 0007.)
- This amends the earlier edge-grammar decision that references and injection share one ordinary dashed stroke with no third stroke.

**Considered and rejected**

- **A depth toggle or "full" button on the node**: it duplicates state already expressed by the edge and invites a node-level reference list. The gesture that creates the edge is the only place depth is chosen.
- **Computing depth automatically**: token cost would become a heuristic the user cannot control, and "how much of the conversation to carry" is a user decision.
- **Making a full reference solid**: solid already means the same managed context; converting a cross-boundary reference to solid would claim a continuation that does not exist.
- **A separate stroke for injection**: injection and a full reference carry the same depth, so a distinct stroke would imply a content difference that is not there. Direction, target, and freeze semantics carry the distinction.
