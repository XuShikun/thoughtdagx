# dsh-unified-canvas

This directory is the DeepSeek Harness plugin of [ThoughtDAG](../README.md), published to npm as `dsh-unified-canvas`, starting a 0.6.0 version line; the ThoughtDAG build it embeds is the one in this tree.

ThoughtDAG for DeepSeek Harness: open DSH sessions (live or on disk) as
editable thought graphs on ThoughtDAG's infinite canvas — from inside the
harness UI.

Source, releases and issues live at **[github.com/chenxiachan/thoughtdag](https://github.com/chenxiachan/thoughtdag)**. If the plugin helps you, a star there helps others find it.

This is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
plugin (a Cordis plugin distributed as an npm package), built on the same shell
pattern as [dsh-synapse](https://github.com/liangmianya/dsh-synapse): the host
half mounts the ThoughtDAG SPA under a configurable prefix (default `/thoughtdag/`) on the EXISTING harness
web server (no second process, no second port), and the client half adds a
**ThoughtDAG** entry to the harness sidebar (beside Plugins) that shows the
canvas in the main column, in a same-origin iframe.

> The entry is the host's own panel mechanism (`sidebar.panellist` plus the
> root `main` panel slot), so it is there before any session is open and
> follows the host's language and theme. The iframe stays in the plugin's own
> layer, laid over the panel while it is selected, so switching never reloads
> the canvas. (0.4.19 to 0.5.18 floated a 对话 | 思维图 switch over the top
> strip instead; every placement collided with host chrome somewhere, see
> #55, #61, #63, #73. Hosts without the panel slot still get that switch.)

## What works

- `dsh plugin --profile web add dsh-unified-canvas` installs the plugin from npm; every GitHub release also carries `dsh-unified-canvas-<version>.tgz`, and the same command takes that file's URL (`dsh plugin` forwards to pnpm)
- The harness sidebar gains a **ThoughtDAG** entry; selecting it opens ThoughtDAG at
  the configured prefix (default `/thoughtdag/`; same origin — no CORS, no
  second server)
- If the host stops answering, the canvas still loads from the same server and
  shows a diagnostic banner (endpoint + failure) with **Retry**; sending is
  disabled, layout and reading keep working
- The host serves the SPA plus a read-only session bridge:

  Paths below use the default `/thoughtdag` prefix; set `mountPrefix` to move them.

  | Endpoint | Purpose |
  |---|---|
  | `GET /thoughtdag/api/health` | liveness probe: `{ ok, package, version, mountPrefix }`; the canvas uses it to show a read-only banner instead of pretending a write will land |
  | `GET /thoughtdag/api/disksessions` | list durable sessions on disk (id, title, cwd from the session header; newest first) |
  | `GET /thoughtdag/api/disksessions/<id>/log` | one disk session as JSONL — the exact dialect ThoughtDAG's `dsh-session` adapter parses, so a past harness session imports like a local file |
  | `GET /thoughtdag/api/sessions` | list live sessions in this process |
  | `GET /thoughtdag/api/sessions/<id>/log` | one live session's events as JSONL |
  | `GET /thoughtdag/api/sessions/<id>/turns` | turn boundaries (start/end seq, the person's message id) of a live or on-disk session — the fork points a canvas can name |
  | `POST /thoughtdag/api/sessions/<id>/fork` | `{ afterTurn }` or `{ atSeq }` → a child session inheriting the prefix through that completed turn (`sessionController.fork`, so the chat UI lists it) |
  | `POST /thoughtdag/api/sessions/<id>/inject` | `{ text }` or `{ blocks: [{type:'text',text}] }` → model-facing context for the next step (`agent.inject`; no wake; shown in the transcript as injected context from `dsh-unified-canvas`) |
  | `POST /thoughtdag/api/sessions/<id>/followup` | `{ text | blocks, mode?: 'queue' | 'steer' }` → a user prompt through `sessionController.prompt`, exactly as the composer sends one |
  | `GET /thoughtdag/api/roots` · `GET /thoughtdag/api/roots/<key>/list\|head\|read\|range` | the other agents' session directories on this machine (`claude-projects` = `~/.claude/projects`, `codex-sessions` = `~/.codex/sessions`) with the desktop bridge's file primitives, so Session Atlas inside the harness lists all three sources and mirrors a Claude Code or Codex session as the desktop does; `rel` never escapes its root |
  | `GET /thoughtdag/api/models` | the harness's model catalog in the SPA's list shape (`<provider>/<model>` ids, the harness default) |
  | `POST /thoughtdag/api/stream` · `POST /thoughtdag/api/claude` | the SPA's own proxy protocol, answered on the harness's providers and credentials (`ctx.llm.stream`); the embedded SPA is built with a relative `VITE_API_BASE=.` under the mount prefix, so its model picker and every canvas-native generation (summaries, condensing, a canvas that is not a mirrored session) run on the harness's models. These calls do not enter a session log; a mirrored session's turns go through `/followup` |
  | `harness/agent` (a catalog entry) | pick it in the picker and the question goes INTO the harness: a fresh session per call, the canvas's wired context injected first (`agent.inject`, source `dsh-unified-canvas`), the question as a user follow-up, the harness's own agent loop with tools; text, reasoning and tool calls stream back as the SPA's frames, the first frame names the session (`{ harnessSession }`) and, once the question enters the surface, the turn it created (`{ harnessTurn: { turn, userMessageId, seq } }`), so the canvas can mark its node as that turn's mirror instead of receiving it twice. The session stays in the Chat and the atlas. `harness: { cwd }` sets the session's working directory (the canvas passes the project it mirrors, else the current chat session's); `harness: { session }` continues a mirrored session instead of forking a fresh one (a tail follow-up); `images` (base64) are admitted through the controller's prompt and a vision model is selected for that turn, so a picture the canvas holds is read by the harness's own eyes |
  | `POST /thoughtdag/api/fetch-url` | the SPA's link snapshot (`{ url }` → `{ title, text, fetchedAt, html? }`) through the harness's bounded, credential-free fetcher (`ctx.web.fetch`) |

  Disk logs are zstd *concatenated-frame* files; the bridge locates frame
  boundaries structurally and decodes each with `node:zlib` (the same walk the
  DSH persistence backend performs), so no external zstd binary or native
  module is needed.
- The bridge is Host-header fenced (localhost/127.0.0.1 + `trustedHosts`)

## Mounting and configuration

`cordis.patch.yml` inserts the plugin with `mountPrefix: /thoughtdag`. Change
that value (and restart the harness) to serve the canvas elsewhere:

```yaml
- insert:
    - id: unified-canvas
      name: dsh-unified-canvas
      config:
        mountPrefix: /canvas
```

The host registers the page, assets and API under that prefix and advertises
the effective value to the browser half as the `__DSH_UNIFIED_CANVAS__` boot
global, so the iframe follows without rebuilding the SPA. The SPA itself is
built with a relative base and relative API paths for the same reason.

`trustedHosts` adds extra authorities to the API's Host-header fence;
`localhost` and `127.0.0.1` are always accepted.

## Models, permissions, credentials

Once a canvas session has started, its provider and working folder are locked,
but its model and permission mode stay switchable from the frame's header
(ADR 0013). Both are optional surfaces: a host that cannot perform the switch
hides the entry rather than offering a failing control.

- The canvas lists only the current session provider's model group. The
  catalog starts from the static aliases `sonnet`, `opus`, `haiku` — no
  resident probe is started for it — and a live runtime refreshes the cache
  through `supportedModels()`. DSH's native session view keeps its global
  model picker.
- The provider route is registered with the DSH LLM registry under the same
  name as the agent preset (`claude`). An already-registered route (the relay
  plugin's, for instance) is not replaced.
- Permission modes `ask` / `auto` / `allow` map to the DSH presets
  `workspace-write` / `auto` / `danger-full-access`. **`workspace-write` is an
  approval policy, not an OS-level sandbox**: it controls what Claude changes
  without asking, and it does not put Claude's tools under the DSH shell
  sandbox. v1 passes no SDK `SandboxSettings`.
- Credentials stay with Claude Code's own local mechanism (local login,
  `ANTHROPIC_API_KEY`, `apiKeyHelper`, cloud-provider environment). The plugin
  does not register a configurable provider and copies no credential into DSH
  settings.
- The plugin's runtime parameters live in its own Cordis `config`, never in
  DSH settings:

  ```yaml
  config:
    # Host-wide live-runtime cap (default 4).
    runtimeCapacity: 4
    # Idle time before a runtime is released (default 10 minutes).
    runtimeIdleMs: 600000
  ```

  When the cap is reached, the least-recently-used idle runtime is evicted;
  if every runtime is busy, the turn waits in its session's queue. That
  queue-at-cap behavior is the plugin's backpressure policy — turns are never
  rejected because of the cap (ADR 0011).

### Branch return as a subagent

A semantic cycle (a branch that would send back into the session it came from)
is dispatched as a subagent run (ADR 0008, #47/#50). Two runners can answer it:

- **host fork (default)**: the harness runs an external Claude Code subagent
  through `ctx.subagents` on the compiled branch payload. It is wired whenever
  the harness registers an external subagent provider
  (`@deepseek-ai/dsh-subagent-claude-code`); the run takes its own reserved
  runtime slot (no DSH runtime is started for it) and the parent runtime is
  held for the run's life. That provider is unattended: a tool that would need
  human approval is denied, and a run the denial ends is recorded as
  `permission`; a denial the subagent works around still completes with its
  report.
- **native Agent tool**: the session model calls the Agent tool on a
  `canvas-subagent` definition. The adapter supplies the SDK `agents` entry and
  the read-only `get_canvas_branch` tool. It is **off by default** because the
  dispatch turn is executed by the session's LLM provider and the bundled
  relay does not forward `agents`; a host that owns that query sets
  `subagentNativeTurn` (the executor of the dispatch turn) and the plugin
  builds the runner around it. The branch tool requires a per-run token that
  only the subagent's definition carries, so the dispatch turn's model cannot
  read the payload into the session history.

```yaml
config:
  # native runner | false. Unset: built when subagentNativeTurn is supplied.
  subagentNative: null
  # the executor of the dispatch turn's SDK query (provider-owned)
  subagentNativeTurn: null
  # SDK handle / approval route / cwd reader for that built runner
  subagentSdk: null
  subagentApprove: null
  subagentCwdOf: null
  # fallback runner | false. Default: the DSH host-fork adapter when available.
  subagentFallback: null
  # external provider name for the host fork (default: claude-code)
  subagentFallbackProvider: claude-code
  # resolve the branch bytes yourself instead of the dispatched payload
  subagentResolvePayload: null
  # run timeout (default: 30 minutes)
  subagentTimeoutMs: 1800000
```

The action appears when at least one runner can be built
(`capabilities.nativeSubagent`): the host fork when the harness registers an
external subagent provider, the native runner when a turn executor is
supplied. With neither, it stays false — an unconfigured host whose provider
cannot run either path does not advertise the action. `subagentNative` and
`subagentFallback` also accept a full `{ run(ctx), cancel(ctx) }` runner, or
`false` to disable that path.

The host-fork provider reports a denial only when it ends the run (it does not
expose the tools a successful run was denied), so `permission` is the outcome
of a run the denial stopped, not of every denied tool call.

`npm --prefix dsh run verify:subagent` is the opt-in S3 smoke against a running
`dsh web`: one completed dispatch and one failed dispatch (an empty compiled
payload, which the runner rejects). It spends one model run and is never part
of the default test gate. `BRIDGE` names the canvas bridge base (default
`http://127.0.0.1:3080/thoughtdag/api/canvas`); when the host requires
authentication, `BRIDGE_TOKEN` takes the launch token `dsh web` prints and
exchanges it for the API cookie. `SMOKE_CWD` and `SMOKE_PROVIDER` name the new
session's registered workspace and agent preset (defaults: the current
directory and `claude`).

## Verified (2026-12)

- `npm run dsh:build && node dsh/scripts/smoke.mjs` opens an empty canvas in a
  harness-like page under a non-default prefix, asserts the iframe is
  same-origin on that prefix, that the host tab title is unchanged, and that a
  failing `/health` route produces the read-only banner with sending disabled

## Verified (2026-09)

- installed into the local `web` profile via `dsh plugin --profile web add <dir>`
- a fresh web-profile boot serves `/thoughtdag/` (SPA) and the bridge API; the
  index injection table lists `dsh-unified-canvas/client.js`
- headless-browser walk: the ThoughtDAG entry appears in the sidebar, selecting it lays the
  same-origin iframe over the main column, and ThoughtDAG boots inside it
- fetching the bridge from INSIDE the thoughtdag origin works with no extra
  auth: `GET /thoughtdag/api/disksessions` lists every on-disk session (new
  sessions created by the running instance appear automatically) and
  `GET .../log` returns the full event stream
- real session logs decode correctly (multi-frame zstd → 15k+ JSONL lines,
  identical to the `zstd` CLI)
- the live bridge (`/api/sessions`) reflects the running instance's active
  session as soon as the GUI opens one (verified: opening the UI surfaces the
  auto-created session with its live seq), complementing the disk archive

### Canvas-side import

When a turn launched from the canvas needs the person's approval (the
harness's sandbox asking to escalate, a policy hook answering `ask`), the
plugin observes the request ahead of the harness's own panel, streams it to
the canvas as a read-only `approval` frame, and hands the request straight
to the native handler. The node shows the tool, command and reason with a
「去会话处理」 action that switches the harness to the turn's session; the
person answers in the session composer's takeover, and the composer's
outcome comes back to the node as the turn's record. The canvas never
answers, and there is no approval answer route. A canvas for another turn
passes through unchanged.

Inside the iframe the canvas runs with this bridge as its session source
(the SPA is built with the relative `VITE_DSH_BRIDGE=api`): Session Atlas
lists the harness's sessions beside Claude Code's, Codex's and Pi's (served by
this host from their directories), opens one as a graph, and follows it
live by polling the session's seq. The client half tells the canvas which
session the chat shows (`td:current-session`) and switches the chat when the
canvas names one (`td:select-session`).

## The why layer inside the harness

The plugin bundles the `thoughtdag` CLI's library (`lib/why.mjs`, built at pack time) and answers the same four questions over the same `~/.thoughtdag` index — no CLI or MCP install needed:

| Surface | What |
|---|---|
| Native tools | `why_check(path)`, `why_file(path, include_read?, limit?)`, `why_find(phrase, in?, limit?)`, `why_recall(session, turn)` — the agent calls them like any harness tool; relative paths resolve against the session's working directory |
| `/why <path \| url \| arxiv:id>` | a person asks from the chat; the answer is the CLI's `why` output, no model message |
| System-prompt section | four lines telling the model to `why_check` before editing a file with history and how to read the other three |

Both are on by default; `whyTools: false` / `whyPrompt: false` in the plugin config turn them off.

## Not yet (roadmap)

- Canvas why panel (a node's file → its history through `/thoughtdag/api`)
- Canvas UI for the write bridge: name a fork point on a node, hand a compiled context to `inject`, continue with `followup`; the client already switches the chat to a session the canvas names (`td:select-session`)
- `replace`: shadow a surface range from the canvas (DSH's compaction primitive); needs a live check of how the chat renders a replaced range
- Theme sync of the canvas itself with the harness UI (the sidebar entry already follows the host's language and theme)
- Open the chat's current session on the canvas automatically when the view switches

## Development

```bash
# browser smoke: build first, then open the stand-in host
npm run dsh:build
node dsh/scripts/smoke.mjs

# 1. build the embedded ThoughtDAG SPA with a relative base (from the repo root)
npm run dsh:build            # writes dsh/dist-app, which git ignores

# 2. install into a profile from this directory (pnpm link)
dsh plugin --profile web add /abs/path/to/thoughtdag/dsh

# 3. restart the profile's web app; the switch floats at the top of the page
```

The script drives `tsc`, `vite` and `esbuild` through Node directly, so the
same code path builds on Windows, macOS and Linux. Always run it as
`npm run dsh:build` instead of passing the flags through Git Bash by hand:
MSYS path conversion rewrites absolute-looking flags; the npm script keeps the
relative base intact, and a relative base is what lets one build follow any
configured mount prefix.

While developing, the profile keeps a pnpm *link* to this directory, so edits
to `lib/` apply on the next restart without reinstalling.

License: MIT
