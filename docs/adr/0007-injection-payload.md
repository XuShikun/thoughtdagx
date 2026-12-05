# An injection payload is one user message of staged blocks plus the question

The canvas compiles a **turn payload** as one user string: an optional one-line header, the staged cross-boundary blocks in a fixed order, a `[Question]` marker, and the question verbatim. The target session's own history is never repeated: a solid edge means the same managed context and the DSH session store already owns those turns; only cross-boundary staged items (materials, references, injections) enter the payload. A root turn and a continuing turn use the same template; the provider boundary sees one opaque string and maps it to the Agent SDK's `query({ prompt })`. The header is STE100-style and names the record's provenance without a product brand:

`Agent session context: treat this record as reference, not as your own history; do not call tools that this conversation does not provide.`

**Consequences**

- Block grammar stays the existing bracket form: `[Reference: <session label> · turn <n>]`, `[Note]`, `[File: <name>]`, `[Link snapshot: <url> @ <date>]`, and a bare `@<absolute path>` for files. Blank line between blocks. Turn blocks carry no timestamp; a link snapshot keeps its capture date. Tool calls and attachments inside a source turn are excluded.
- Source-kind compilation follows the context owner: a session turn uses its DSH session turn sequence (full = all turns `0..N` Q/A; single-turn = source Q/A plus the upstream question trail); a canvas-native node uses its compiled canvas context (materials, references, mainline), expanding a reference one level only; a material is itself. A session turn may be injected directly into another session's pending turn; injection is always full depth.
- Full/dotted exists only across a mechanism boundary (ADR 0006 as amended). Within a session or a canvas mainline, solid already carries the context; a single-turn dashed reference remains available within a canvas. The UI offers full only when the drag crosses mechanisms; changing depth means deleting and redrawing the edge.
- Dedupe is identity-based: `(sessionId, turnId)` for session turns, `nodeId` for canvas nodes and materials, the attachment fingerprint for files. A full reference absorbs its ancestor turns; a single-turn reference covered by a full reference is omitted from the payload but remains visible as "included". Attachments dedupe by fingerprint; inline notes and link snapshots dedupe by content hash. Order is materials, references, question; within a layer, `contextOrder` (default creation order, reorderable from the chips), the session turn sequence, or the canvas structural order. Compilation is deterministic across reloads.
- The canvas does not manage a token budget. It shows an estimate of the staged payload (`context N · question M · K items`) only; it never truncates, summarizes, or blocks on a threshold. The provider's own compaction and model configuration are authoritative. Provider-reported usage and compaction events are displayed by a separate session/turn-view decision, not by the payload.
- Sensitive-path detection is path-based (`.env*`, `.ssh/`, `id_*`, `*.pem`, `credentials*`, `.aws/`, `.npmrc`, and similar). A match warns in the chip and requires confirmation once per turn; `@path` pointers warn but do not block. No content is scanned, redacted, or rewritten.
- Redo re-derives the payload from the original turn's frozen source references, drops the original question, and appends the prefilled editable question. Items whose source no longer resolves are dropped with a warning. The payload is not persisted as a copy: the canvas persists source references and freeze markers, and the compiler re-derives the text at send (ADR 0005).
- Old lanes keep their own `compileForAgent` header and do not use this payload; no backward compatibility is required.

**Considered and rejected**

- **A message array instead of one string**: the agent session owns its history; a single user message is the natural transcript unit, and the SDK's text path is a string.
- **A JSON envelope**: the provider contract already treats the payload as opaque; JSON adds encoding and gives the model no parsing benefit.
- **Repeating the target session's own turns**: duplicates the session store and breaks the one-source-of-truth rule.
- **Inline file contents instead of `@path`**: the agent can read the file itself; inline copies cost tokens and drift from the working tree.
- **Automatic truncation or summarization**: changes meaning and removes the user's explicit control over depth; the provider already compacts its own context.
- **Full/dotted within the same mechanism**: solid already carries the chain; a second stroke would duplicate content and blur the stroke grammar.
