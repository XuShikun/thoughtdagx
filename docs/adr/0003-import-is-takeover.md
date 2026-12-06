# Import is a one-time takeover; read-only is a lock, not a mirror

An external provider session is imported by creating a new DSH session with a deterministic id, seeding the provider transcript once, and linking the provider session; the DSH session is the sole writer from then on. There is no live-mirror mode and no user-visible mirror/snapshot choice. When the source session may still have another writer, or its idleness cannot be confirmed, the imported session starts `locked`: a read-only snapshot that does not follow later source turns until the user explicitly re-checks and takes over. Import continues the original provider conversation, so the user is told that the DSH session is new, that it carries the original conversation, and that the original CLI must not be opened concurrently.

**Consequences**

- Import is a copy of history plus a takeover of the provider session, never a sync. DSH remains the only writer; the plugin never appends session events and never follows the source file after import.
- The external lifecycle collapses to `imported` with `lease: owned | observed`: `observed` now means locked, not a second read-only mode. A locked session is a snapshot; divergence detection (the provider leaf moved past our last anchor) blocks writes and offers an explicit re-import as a new generation.
- Import is idempotent per `(provider, providerSessionId, generation)`: importing the same source again opens the existing DSH session. A re-import after divergence or conversion creates generation + 1 and leaves the earlier session untouched.
- Writer detection reads the provider CLI's live session registry (`~/.claude/sessions/<pid>.json`: pid plus process start time) and follows the same tri-state the CLI uses: a proven live holder locks the import as `source-busy`; an unprovable candidate, an unreadable or unparsable registry, or a record from another process domain locks it as `unverified`; only a readable registry with no matching record permits `owned`. The registry is undocumented, so read or parse failure never counts as absence. An `unverified` import can be force-unlocked after an explicit warning (recorded as `user-override`), but `source-busy` cannot, and a later proven holder locks it again. Writers that never register — CLI versions older than the registry — are undetectable; that risk is accepted and covered by the import warning that the original CLI must not be opened concurrently.
- Deleting the DSH session, its frame, or its canvas never deletes the provider session; the provider session is foreign data.
- `lease`/`link` remain orthogonal and capability is not gated by origin (ADR 0002); this decision changes how an external session reaches `owned`, not what `owned` can do.
- The provider session id, import source, anchors, lock and divergence facts live in the host session registry; canvas nodes carry only DSH `sessionId`/`turnId` (ADR 0001).

**Considered and rejected**

- **Live mirror with continuous synchronization**: the research showed import is copy, not sync, and one session must have one writer; syncing a foreign transcript into a DSH session would either create a second writer or require continuous import, and the provider transcript is not real-time.
- **Separate mirror → adopt two-step**: it creates a second session with the same context and leaves the user unaware that adoption made a new session; two agents sharing context and cwd raise the concurrent-write risk this decision removes.
- **Fork on import**: it duplicates the context into a new provider session, so the original and the copy can both write the same cwd/files; it also conflicts with not rebuilding the provider fork tree.
