# Models and permissions are provider facts surfaced through optional contract methods

A started session keeps its provider and working directory locked (ADR 0010), but its model and permission mode stay switchable. Both switches are optional `SessionProvider` methods: `setModel`/`listModels` and `setPermissionMode`. A provider that does not implement them — or a session whose snapshot does not declare `modelSwitch`/`permissionSwitch` — hides the entry in the canvas instead of emulating the switch. The canvas lists only the current session provider's model group; DSH's native session view keeps its own global picker.

**Model catalog**

- The route registered with the DSH LLM registry carries the same name as the agent preset (`claude`). If the relay plugin already registered that route, the host does not replace it; otherwise it registers a catalog-only adapter whose `stream()` reports `unsupported`.
- The catalog starts from the static alias table `sonnet`, `opus`, `haiku`. No resident probe is started to learn the catalog.
- When a live runtime already exists, the host calls its `supportedModels()` and refreshes the cached catalog. A failed refresh keeps the previous cache. The canvas never starts a runtime to populate the list.
- v1 may disagree with an account's exact entitlements; the live refresh converges it. Consumer plan availability remains a non-decision.

**Permissions**

- Canvas modes `ask` / `auto` / `allow` map to DSH permission presets `workspace-write` / `auto` / `danger-full-access`. The reverse read maps `danger-full-access` to `allow`, `auto` to `auto`, and everything else to `ask`.
- `workspace-write` is an approval policy: it controls what Claude may change without asking. It is **not** an OS-level sandbox and does not put Claude's own tools under the DSH shell sandbox. v1 passes no SDK `SandboxSettings`; an OS-level mapping is left to later validation. The UI and README state this difference.
- A harness without the named preset answers `unsupported` rather than silently choosing a different mode.

**Credentials and plugin settings**

- Authentication stays with Claude Code's local mechanism (local login, `ANTHROPIC_API_KEY`, `apiKeyHelper`, cloud-provider environment). The plugin does not register a configurable provider, does not appear in Settings → Models, and does not copy credentials into DSH settings.
- The plugin's own runtime parameters — runtime cap, idle timeout, and the queue-at-cap backpressure policy — live in the plugin's Cordis `config`, not in DSH settings. Provider configuration belongs to the adapter declaration; the two layers are not mixed.

**Consequences**

- The canvas cannot offer a switch the host cannot perform: an absent optional method is a hidden entry, not a failing button.
- The static alias table is a floor, not a promise of entitlement; a live runtime is the authoritative source once it exists.
- Permission copy must never imply that choosing `workspace-write` confines Claude's tools to the DSH shell sandbox.
