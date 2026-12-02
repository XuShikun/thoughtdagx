# thoughtdag 0.5.29 的 DSH 集成 vs DSH 0.2.3-alpha.3

研究 ticket：XuShikun/thoughtdagx#7。范围：只做事实梳理，不改产品代码、不改包清单、不合并。

方法：静态阅读 thoughtdag `0.5.29` 的 `dsh/lib/*`、`dsh/package.json`，DSH 运行时 `0.2.3-alpha.3` 的源码（`../deepseek-harness`），以及 `../3rdparty/relay-dsh-plugin-claude`。本次没有启动 DSH 或画布做运行时验证；凡是只能由源码推断、尚未实际跑过的结论，都在文末“未验证假设”里单列。

## 摘要

- thoughtdag 0.5.29 的 host/client 集成仍按 DSH 0.1.x 的会话形状编写：`header.meta.cwd`、`session.displayTitle`、`sessions.list` 快照里的 `current`、`sessions.open/select` 在 0.2.3 都已不存在或被替换。结果是“当前会话”永远读不到、导出 JSONL 丢 `cwd`、从画布跳回对话会抛错。
- 0.2.3 的 `SessionHeader` 是扁平的（`cwd`、`parentSession?`、`isSeeded`、`origin?`、`agentPreset?`），会话格式版本为 4；普通 fork 不写 `parentSession`，只写 `isSeeded: true` 和 `inheritedEventCount`。凡是依赖 `parentSession` 还原会话树的地方都会在普通 fork 上断链。
- 0.2.3 把“当前选中会话”所有权限交给 `ctx.uiSession` / `ctx.uiWorkspace`：`uiWorkspace.openSession(id)` 负责导航，`uiSession.adapter.current` 或 `retainInfo(...).retainedBy.mainView` 负责读当前选择。`ISessions` 自己不再有 `current` / `open` / `select`。
- 侧边栏 slot（`main`、`sidebar.panellist`）、`locale.register`、`layout.selectPanel`、`uiWorkspace.pickDirectory`、`ctx.sessionController.*`、`agent.inject/whenIdle/cancel`、`session/event`、`agent/assistant-stream` 都还在；thoughtdag 的面板入口和 turn 驱动主体可以保留。真正需要改的是元数据读取、导航、preset、权限和兼容性声明。
- relay 的 `llm/stream` 拦截、`ClaudeLinkStore`、确定性 import id、单向快照 import、`approval.request` / `userQuestions.ask` 桥都可以迁移到 0.2.3；但它的 `relay-claude` preset 仍靠旧版 `$DSH_HOME/.agent-presets/<id>/` 目录装载，0.2.3 已明确“没有代码再读这个目录”，必须改成声明式 preset 行。relay 客户端 `model-selection.mjs` 也用了已删除的 `list.current`。

---

## A. thoughtdag 0.5.29 对 DSH 0.2.3-alpha.3 的差距

### A.0 基线

- thoughtdag：`dsh/package.json:3` 版本 `0.5.29`；host 半在 `dsh/lib/index.js`，client 半在 `dsh/lib/client.js`；`dsh.client.platform = "web"`、`immediately: false`（`dsh/package.json:40-48`）。
- DSH：`../deepseek-harness/package.json:3` 版本 `0.2.3-alpha.3`；会话逻辑格式 `SESSION_FORMAT_VERSION = 4`（`../deepseek-harness/packages/core/session/src/types.ts:90`）。
- thoughtdag 的 DSH 会话读取有两套：活会话读 `ctx.sessions.list()` / `session.snapshotEvents()`；冷会话直接扫 `$DSH_HOME/sessions` 并解 zstd（`dsh/lib/index.js:1377-1414`、`269-401`）。第二套绕开了 DSH 的持久化抽象，是最容易随格式变化而坏的部分。

### A.1 会话元数据与导航

| # | 主题 | thoughtdag 现状 | DSH 0.2.3-alpha.3 实际 | 影响 | 必须的改动 |
|---|---|---|---|---|---|
| 1 | `header.meta.cwd` | `sessionSummary()` 读 `header.meta.cwd`（`dsh/lib/index.js:194`）；`sessionToJsonl()` 也读 `meta.cwd`（`:214`） | `SessionHeader` 是扁平的，`cwd` 直接在 `header.cwd`（`../deepseek-harness/packages/core/session/src/types.ts:105-110`）；`session.header.meta` 不存在 | `/sessions` 返回的所有活会话 `cwd` 都是 `null`；`/sessions/:id/log` 导出的 JSONL 首行没有 `cwd`，画布导入活会话时拿不到项目目录。`cwdOfSession()` 已经写了正确回退（`dsh/lib/index.js:1277`），但只被 why 层使用 | 统一改读 `header.cwd`；`sessionToJsonl` 写 `hdr.cwd` |
| 2 | `session.displayTitle` | `sessionSummary()` 读 `session.displayTitle`（`dsh/lib/index.js:193`） | `Session` 实例没有 `displayTitle`（`../deepseek-harness/packages/core/session/src/index.ts:304-490`）；标题在 `ctx.sessionTitle.get(session)?.title`（`.../packages/session/session-title/src/index.ts:393`、`types.ts:41-48`），客户端 `SessionSummary.displayTitle` 才有（`.../api/session-controller/src/client/sessions/service.ts:33`） | 活会话标题恒为 `null`；画布“镜像当前会话”只能显示 id | host 侧用 `ctx.sessionTitle?.get(session)?.title`，或读 `sessionProjectionCache.cachedSnapshot(header, ['title'])`（`.../session-projection-cache/src/index.ts:162`）；没有 title 服务时回退 id/cwd |
| 3 | `sessions.list` 快照的 `current` | `currentSession()` 从快照取 `snapshot.current`（`dsh/lib/client.js:44-50`） | `SessionListState` 只有 `{ids, byId, phase, projectionsBySession}`（`.../api/session-controller/src/client/sessions/service.ts:62-72`），没有 `current` | `td:current-session` 永远发 `null`；面板打开、`td:request-current` 后画布都不知道该镜像谁 | 当前选择从 `ctx.uiSession.adapter.current` 读（`.../client/ui-session/src/client/index.ts:308-311`、`:445-450`）；React 组件内用 `useSessions` + `ctx.sessions.retainInfo(id).getSnapshot().retainedBy.mainView`（`.../client/contract/sessions.ts:92`） |
| 4 | `sessions.open` / `sessions.select` | `td:select-session` 调 `ctx.sessions.open ?? ctx.sessions.select`（`dsh/lib/client.js:254-258`） | `ISessions` 没有 `open` / `select`（`.../client/contract/sessions.ts:76-189`）；导航是 `ctx.uiWorkspace.openSession(target)`（`.../client/ui-workspace/src/client/navigation.ts:42-47`、`:302`） | 画布 fork / continue 之后点“回到对话”会抛 `select is not a function`；面板不切换，用户停在画布 | 改调 `ctx.uiWorkspace.openSession(event.data.session)`；它内部会 retain 并切换主区 |
| 5 | 普通 fork 的 `parentSession` | `sessionSummary()` 只在 `header.parentSession` 存在时返回（`dsh/lib/index.js:195`）；JSONL 同样（`:218`）；fork 路由在响应里临时带 `parent`（`:1684-1686`） | `SessionHeader.parentSession` 只用于“子代理的创建者”或 `origin:'side'` 的旁路对话；普通 fork 明确省略（`.../core/session/src/types.ts:112-116`）；`sessionController.fork` 只在 `origin === 'side'` 时写（`.../api/session-controller/src/commands.ts:305-307`）；列表的 `parentId` 也只来自这个字段（`.../api/session-controller/src/list.ts:340-346`） | 普通 fork 刷新/重启后，`/sessions` 和客户端列表都看不到父子关系；画布若只从 DSH 重建会话树会断链 | 画布自己持久化 fork 关系（fork 响应里有 `parent`）；DSH 侧只用 `isSeeded` + `inheritedEventCount` 判断继承前缀，不把 `parentSession` 当通用血缘 |
| 6 | `isSeeded` / `inheritedEventCount` | 导出时写 `seedLength: session.inheritedEventCount`（`dsh/lib/index.js:219`）；SPA 适配器读 `cwd`、`title`，但不读 `seedLength`（`src/lib/adapters/dsh-session.ts:210-216`；全仓库没有 `seedLength`/`isSeeded` 消费点） | `Session.inheritedEventCount` 存在（`.../core/session/src/index.ts:326`）；`header.isSeeded` 表示有继承前缀（`.../types.ts:117-121`）；本地物理格式把切点写成 `session/end-seed` 事件，而不是头里的 `seedLength`（`.../session/src/index.ts:428`、`.../session-persistence-jsonl/src/format.ts:84-99`） | 导出的 `seedLength` 对画布没有实际作用：fork 继承的父轮次会被当成子会话自己的轮次展示；如果画布需要“从 fork 点开始”，必须消费这个字段 | 在 SPA 的 DSH 适配器里用 `seq < seedLength` 区分继承前缀；导出侧同时写 `isSeeded` 和新格式的 `session/end-seed`，或明确固定为旧方言 |
| 7 | 创建时指定 `agentPreset` | `sessionCreateRequest(cwd)` 只返回 `{workspaceId}` 或 `{cwd}`（`dsh/lib/index.js:1085-1097`）；`runAgentTurn` 调 `sessionController.create(...)` 时不传 preset（`:1126`） | `SessionCreateRequest` 支持 `agentPreset`（`.../api/session-controller/src/types.ts:260-269`）；创建会走 `composeAgent(agentPreset)` 挂载 preset（`.../api/session-controller/src/agent.ts:263-277`），返回 `agentPreset`（`types.ts:271-277`）；header 记录 preset（`.../core/session/src/types.ts:134-140`） | 画布无法让新会话跑在指定 preset（例如 relay-claude）下；只能落到部署默认 preset。对“执行层换成 Claude Agent SDK”的 provider 来说，这是硬缺口 | `sessionCreateRequest` 接收并透传 `agentPreset`；画布新建会话时在 create 请求里带上 provider 对应的 preset |
| 8 | 会话开始后切换 preset | thoughtdag 完全没有调用 `agentPresets` | `agentPresets.select(agent, id)` 只在首轮之前可用；`openTurnStartSeq !== null` 或 `lastTurn > 0` 抛 `agent-preset/locked`（`.../preset/agent-preset-registry/src/index.ts:376-386`）；UI 的 preset chip 也只在会话未开始时出现（`.../client/ui-agent-preset/src/client/AgentPresetSeat.tsx`） | 如果画布试图在已有轮次的会话上改 provider/preset，会得到一个 `agent-preset/locked`；只能新建会话 | 在创建时锁定 provider/preset；已开始的会话不允许切换，画布 UI 要在创建前让用户选 |
| 9 | 导出的 JSONL 头 | `sessionToJsonl()` 写 `{type:'session', version:0, id}` + 可选 `cwd`/`parentSession`/`seedLength`（`dsh/lib/index.js:208-225`），注释称“mirrors the on-disk session.jsonl.zstd rows” | 0.2.3 本地物理头是 v4：`{type:'session', version:4, id, createdAt, cwd?, parentSession?, isSeeded, origin?, delegationDepth, agentPreset?}`（`.../session-persistence-jsonl/src/format.ts:84-99`、`.../core/session/src/types.ts:90`）；`seedLength` 只出现在 DeepSeek 远端日志的 wire header（`.../session-log-deepseek/src/index.ts:84`） | 注释已经过时：活会话导出是 v0 方言，冷会话 `/disksessions/:id/log` 返回的是 v4 原文。画布会同时收到两种头；如果将来按 v4 校验会直接读不了活会话 | 二选一：把导出升级成 v4（含 `isSeeded`、`session/end-seed`），或保留 v0 但删掉“与磁盘一致”的承诺并在适配器里显式兼容两种头 |

### A.2 会话读写、事件与权限

| # | 主题 | thoughtdag 现状 | DSH 0.2.3-alpha.3 实际 | 影响 | 必须的改动 |
|---|---|---|---|---|---|
| 10 | `/sessions`、`/sessions/:id/log` 读路径 | 活会话走 `ctx.sessions.list()` + `sessionToJsonl()`（`dsh/lib/index.js:1422-1440`）；冷会话走 `findSessionFiles` + 解 zstd（`:269-401`、`:1377-1414`） | 服务层仍在：`ctx.sessions.list()`、`Session.snapshotEvents()`（`.../core/session/src/index.ts:458`）；另外 0.2.3 暴露了 `sessionController.events` / `follow` / `state` / `projections` 这些冷读、订阅和投影接口（`.../api/session-controller/src/index.ts:501-600`） | 读路径本身能跑，但自己扫盘会随格式迁移（v2→v3→v4、`session/end-seed`）失效；而且 `/sessions` 的元数据错误会把图谱索引带偏 | 冷读改用 `sessionController.events` / `follow` 或 `sessionPersistence.stat/list`（`.../session-persistence/src/index.ts:233`）；保留自建 HTTP 只作为同源 SPA 的薄封装 |
| 11 | fork 路由 | `POST /sessions/:id/fork` 支持 `afterTurn`/`atSeq`，调 `sessionController.fork({sessionId, atSeq})`（`dsh/lib/index.js:1668-1686`） | 同名服务方法存在（`.../api/session-controller/src/index.ts:426`）；`atSeq` 是包含式切点，`inheritedEventCount = boundary + 1`（`.../commands.ts:302`） | 路由本身兼容；但返回的 child header 没有 `parentSession`（见 #5），画布不能靠 DSH 恢复血缘 | 保留路由；在画布侧记录 `parent`；不要期待 child header 带父 id |
| 12 | `inject` / `followup` 路由 | `inject` 直接 `agent.inject(message)`（`dsh/lib/index.js:1695`）；`followup` 走 `sessionController.prompt(...)`（`:1702`） | `Agent.inject`、`Agent.whenIdle`、`Agent.cancel` 仍在（`.../core/agent/src/runtime-types.ts:213-271`）；`sessionController.prompt` 仍在（`.../api/session-controller/src/index.ts:437`） | 兼容；`inject` 不唤醒、`prompt` 唤醒的语义与 0.1.x 一致 | 不需要改；注意 `inject` 的 message `source.rpcId` 仍是识别自己轮次的关键（`.../commands.ts:431`），0.2.3 仍然支持 |
| 13 | `session/event` 订阅 | `runAgentTurn` 订阅 `session/event` 找 `turn/start`、`user/message`（`dsh/lib/index.js:1184`） | `session/event` 是观察者事件，签名 `(session, event)`（`.../core/session/src/index.ts:85`）；种子事件不会发布（`:335`）；`assistant/chunk` 已不是已知事件类型，临时增量走 `agent/assistant-stream`（`.../core/agent/src/runtime-types.ts:392-400`） | 自己发起的活轮次仍能正常工作；但如果画布把“订阅到事件”当成“拿到完整历史”，冷会话/导入会话的继承前缀不会补发 | 初始历史单独读 `snapshotEvents()` 或 `sessionController.events/follow`；`session/event` 只用于活增量 |
| 14 | `agent/assistant-stream` | 监听 `{agent, frame}`，用 `frame.turn`、`frame.attemptId`、`frame.chunk` 拼增量（`dsh/lib/index.js:1176-1190`） | 帧形状一致：`start` 带 `attemptId/revision/turn/step`，`chunk` 带 `chunk`，`end` 带 `outcome`（`.../core/agent/src/runtime-types.ts:152-186`） | 兼容。注释里“0.1.5-rc.3 起增量不再是日志行”仍然成立 | 不需要改；继续保持“只跟随自己 turn”的过滤 |
| 15 | 权限 preset | `canvasPermission` 调 `presets.apply(session, name, ...)`（`dsh/lib/index.js:1064`），并直接读 `presets.names` / `presets.current`（`:1059-1060`） | `names`、`catalog()`、`current()`、`set(session, name)` 是公开的（`.../interaction/permission-presets/src/index.ts:291-299`、`:470`）；`setPreset({sessionId, preset})` 是 Remote（`:326`）；`apply(...)` 是 `private`（`:475`） | `apply` 目前靠 TS `private` 只是编译期约束，运行时还能调；但这是未承诺的内部方法，换成真正 `#private` 或重命名就断 | 同进程 host 改用公开的 `presets.set(session, name)`；跨进程/客户端走 `setPreset`。`ctx.approval.setPolicy(agent, policy)` 仍在（`.../user-approval/src/index.ts:212`） |
| 16 | trusted Host fence | `trustedHosts` 默认 `localhost`/`127.0.0.1`，可配置扩展；不匹配返回 403（`dsh/lib/index.js:1365-1372`） | 没有找到 DSH 提供等价的公共“Host 白名单”API；webserver 只管绑定地址/loopback 判定（`.../host/webserver/src/index.ts:272-303`） | 这是 thoughtdag 自建 HTTP 路由的防线，0.2.3 没有让它失效；但通过反向代理/隧道访问时 Host 不是 loopback，仍会 403（与旧版行为相同） | 保留；把 `trustedHosts` 作为部署配置写进文档。若将来改用 DSH Remote/`webServer` 路由，再评估是否能复用宿主策略 |
| 17 | 审批与提问桥 | `ctx.on('approval/request', ..., true)` 与 `ctx.on('user-questions/request', ..., true)`，把请求转给画布并等待人选（`dsh/lib/index.js:973-1048`） | 两个 waterfall 事件仍在（`.../user-approval/src/types.ts:87`、`.../user-questions/src/types.ts:174`）；`ctx.approval.request({agent,...})` 要求 open turn（`.../user-approval/src/index.ts:243-247`）；`ctx.userQuestions.ask` 拒绝非 live root agent（`.../user-questions/src/index.ts:315` 注释） | 兼容；画布的“画布内审批/表单”模式可以保留 | 不需要改；确保只拦截自己 turn 的请求（现有 `canvasTurnOf` 逻辑仍成立） |
| 18 | 客户端模块元数据 | `dsh.client.inject` 列了 `@deepseek-ai/dsh-client-modules`、`@deepseek-ai/dsh-api-session-controller`、`@deepseek-ai/dsh-client-connection`、`@deepseek-ai/dsh-client-ui-workspace`（`dsh/package.json:40-48`） | 0.2.3 的 client module metadata 仍是 `dsh.client`（`docs/upgrade-guide/v0.2.2-rc.2/client-module-metadata/guide.md`）；`uiWorkspace` 客户端服务存在（`.../client/ui-workspace/src/client/navigation.ts:42`） | 元数据格式本身兼容；但 `inject` 里没有 `ui-session`，若要读 `uiSession.adapter.current` 需要补依赖（或者只依赖 `sessions` + `retainInfo`） | 增加 `@deepseek-ai/dsh-client-ui-session`（如采用 `uiSession` 方案）；其余保持不变 |

### A.3 仍然可用的集成面（可以保留）

- 面板入口：`main` 是 keyed slot（`.../client/ui-layout/src/client/index.ts:75`），`sidebar.panellist` 是 list slot（`.../client/ui-sidebar/src/client/contract/slots.ts:53`）。thoughtdag 的注册参数（`name`/`key`/`id`/`order`/`locale`/`label`/`inject`）与 0.2.3 自带面板一致（对照 `.../client/ui-plugin-manager/src/client/index.ts:186-192`、`:137-143`），见 `dsh/lib/client.js:168-169`。
- `ctx.locale.register/bind`、`ctx.layout.selectPanel(panelId | null)`（`.../client/ui-layout/src/client/service.ts:36`、`:72`）、`ctx.uiWorkspace.pickDirectory()`（`.../client/ui-workspace/src/client/navigation.ts:122`、`:434`）都还在。
- `ctx.sessionController` 的 `list/search/create/selectModel/modelCatalog/resolveAgent/fork/prompt/cancel`，`ctx.agents.get/list/resolve`，`agent.inject/whenIdle/cancel` 都还在（`.../api/session-controller/src/index.ts:254-489`；`.../core/agent/src/index.ts:421-470`；`.../core/agent/src/runtime-types.ts:213-271`）。
- `session/event`、`agent/assistant-stream`、`agent/created`、`agent/disposed` 仍在；`assistant/chunk` 已不在 `KNOWN_SESSION_EVENT_TYPES`（`.../core/session/src/known-event-types.ts:22-58`）。

### A.4 版本与兼容性

- 0.2.3 的插件兼容性只看 `engines.dsh`，没有它才看 `@deepseek-ai/dsh*` 的 peer ranges，并且 `includePrerelease: true`（`.../boot/app-boot/src/plugin-compatibility.ts:56-79`）。官方发布文档同样只描述这两条规则（`../deepseek-harness/docs/user/develop/basic/publish.md:66`）。
- thoughtdag 的 `dsh.compatibility.dshReleases`（`dsh/package.json:50-55`，只列到 `0.1.5-rc.3`）在 0.2.3 没有任何读取点；对 DSH 源码全量搜索没有命中该字段。它现在是死元数据，不会阻止加载，也不会表达支持范围。
- 真正决定能否加载的是 peer ranges：`@deepseek-ai/dsh-* >=0.1.2-rc.1`（`dsh/package.json:67-77`）。`semver.satisfies('0.2.3-alpha.3', '>=0.1.2-rc.1', {includePrerelease:true})` 为真，所以 0.2.3 会认为它兼容——尽管代码并没有真正适配 0.2.3。这是“能装上但行为坏”的状态。
- 建议（实现 ticket 决策）：加 `"engines": { "dsh": ">=0.2.3-alpha.3 <0.3.0" }`，并把 peer ranges 提到同一最低版本；`dshReleases` 可删或保留为历史说明，但不能作为兼容性依据。
- DSH 自身 Node engines 为 `^24.22.3 || >=26.13.1`（`../deepseek-harness/package.json`），与 thoughtdag `dsh/package.json:14` 的 `^22.19.0 || >=24.0.0` 不同；插件包不需要跟宿主完全一致，但实现/测试环境要以宿主为准。

---

## B. relay-dsh-plugin-claude 的可复用模式

### B.1 `relay-claude` preset 如何注册，`llm/stream` 如何按 preset 拦截

注册路径（relay 侧）：

1. `host-plugin.js:28` 先 `installManagedPreset(source, "relay-claude")`，再激活 `createClaudeExecutionPlugin` 和 `createDshClaudePlugin`（`host-plugin.js:24-37`）。
2. `installManagedPreset` 把 `presets/relay-claude/{agent.cordis.yml,preset.yml,.relay-managed}` 复制到 `$DSH_HOME/.agent-presets/relay-claude`（`preset.js:5-19`）。`preset.yml` 只写 `name: Claude Code`、`description`、`order: 3`；`agent.cordis.yml` 是空数组 `[]`（`presets/relay-claude/`）。
3. 这是一个“旧版磁盘 preset”：0.2.3 的官方文档明确写 “Nothing reads that directory any more”，并给出迁移方式——改成 `@deepseek-ai/dsh-agent-preset` 的声明式行（`.../packages/preset/agent-preset/skills/dsh-doc/references/compositions.md:65`）。声明式行的配置是 `{id, name, description, order, plugins}`（`.../packages/preset/agent-preset/src/index.ts:14-31`），由 registry 的 `register` 装载（`.../agent-preset-registry/src/index.ts:107`）。
4. 结论：relay 的 preset 在 0.2.3 **不会出现在 roster 里**；用 `agentPreset: "relay-claude"` 创建新会话会因为没有这个 preset 而失败，预期错误码是 `agent-preset/not-found`（`.../agent-preset-registry/src/types.ts:68`）。已经通过 import 写入了 `header.agentPreset = "relay-claude"` 的会话仍会被 `effectivePreset()` 识别（见下），所以“导入的会话能用、新建的原生会话不能选 relay”是当前状态。

`llm/stream` 拦截（relay 侧）：

```js
// dsh-plugin.js:38-42
defer(ctx.on("llm/stream", (options, next) => {
  if (options.purpose || !options.sessionId) return next();
  const agent = ctx.agents.get(options.sessionId);
  return agent && adapter.servesAgent(agent) ? adapter.stream(options) : next();
}, { global: true, prepend: true }));
```

- `servesAgent(agent)` 的唯一判据是 `effectivePreset(agent.session) === 'relay-claude'`（`claude-adapter.js:84-85`）。
- `effectivePreset(session)` 先扫描日志里最后一条 `agent-preset/selected`，再回退到 `session.header.agentPreset`（`claude-adapter.js:774-780`）。所以 import 会话即使没有 `agent-preset/selected` 事件，只要 header 写了 preset，也会被接管。
- 适配器通过 `ctx.llm.registerAdapter(['relay-claude'], adapter)` 注册（`dsh-plugin.js:29`）；0.2.3 仍有 `LlmRuntime.registerAdapter`（`.../packages/llm/llm/src/index.ts:383`）和 `llm/stream`（`:78`）。
- 可复用性：**是**。这是“provider 作为 DSH 的 LLM adapter + preset，DSH 仍拥有 Session 写权”的标准形态，正好符合单写者约束。

### B.2 `ClaudeLinkStore` 与会话映射

- 存储是一个 JSON 文件：`{ version: 1, sessions: { [dshSessionId]: { claudeSessionId, config, bindingMode, importState? } } }`；写入走临时文件 + rename，权限 `0600`（`claude-link-store.js:28`）。
- `bindingMode` 只允许 `"native"` 或 `"imported"`（`claude-link-store.js:48`）。
- 确定性 import id：`claude-import-` + `sha256(String(claudeSessionId)).hex.slice(0, 24)`（`claude-import.mjs:141-143`）。同一个 Claude session 重复导入会落到同一个 DSH session id，从而幂等。
- import 状态机：`reserved → session-created → hydrated → attached → committed`（`claude-import.mjs:6`）。每一步只在 `before(current, next)` 时推进，已 `committed` 直接复用（`claude-import.mjs:116-132`）。
- 可复用性：**概念直接复用**。画布的 SessionProvider 可以照搬“providerSessionId ↔ dshSessionId + config + bindingMode + importState”的映射；但键名、文件位置和加密/权限策略应按画布自身需求重定。

### B.3 单向快照 import 与 workspace attach

`ClaudeWorkspaceImporter.importSession` 的流程（`claude-import.mjs:90-136`）：

1. `runtime.readSession(sessionId, { cwd })` 一次性读取 Claude session 的元数据和消息（`claude-import.mjs:100`；SDK 侧在 `sdk-client.mjs:59-66`，依赖 `listSessions` / `getSessionInfo` / `getSessionMessages`）。
2. 把 Claude 消息转换成 DSH 事件 seed（`dsh-import-target.js:80` 的 `buildClaudeHistorySeed`）。
3. `DshClaudeImportTarget.prepare`：
   - 如果该 id 已有 live agent，直接复用；
   - 否则如果持久化里已有该 id，用 `agents.resume`；
   - 否则 `agents.create({ sessionId, seed, agentOptions, meta: { cwd, createdAt, agentPreset: CLAUDE_PRESET } })`（`dsh-import-target.js:16-42`）。
4. `hydrate`：`applySessionTitle`、`ctx.sessions.flush(session)`、`sessionProjectionCache.write(session)`（`dsh-import-target.js:43-54`）。
5. `attach`：`workspaceRegistry.resolveByPath(workspaceCwd)`，找不到就报错；找到后 `workspace.attachSession(sessionId)`（`dsh-import-target.js:55-60`）。
6. `finalize`：再次 flush（`:61-65`）；失败时 `release` dispose 掉本次创建的 handle（`:66-68`）。

关键事实：

- **这是单向快照，不是实时同步。** 读取只发生一次；导入后 DSH session 成为独立副本，Claude 侧之后的改动不会回流。后续 DSH 轮次通过 relay adapter 发给 Claude，但不会把 Claude 的旧历史与新 DSH 事件合并。
- **workspace attach 是导入事务的一部分**，不是“挂上 workspace 后自动同步”。如果 cwd 没有注册为 DSH workspace，导入直接失败（`dsh-import-target.js:56`）。客户端在导入后会 `refreshImportedWorkspace` 刷新 sessions/workspaces 列表（`src/client/index.ts:51`）。
- 0.2.3 的依赖 API 都还在：`sessionProjectionCache.write`（`.../session-projection-cache/src/index.ts:257`）、`workspaceRegistry.resolveByPath` / `attachSession`（`.../workspace/src/index.ts:533`、`.../types.ts:126`）、`sessionPersistence.list`（`.../session-persistence/src/index.ts:233`）、`ctx.sessions.flush`（`.../core/session/src/index.ts:1088`）、`agents.create` 的 `meta.agentPreset`（`.../core/agent/src/index.ts:66-88`）。
- **风险**：relay 用 `ctx.agents.create({ meta: { agentPreset } })` 直接建 agent，绕过了 `sessionController` 的 `composeAgent`（`.../api/session-controller/src/agent.ts:263-277`）。结果是 header/projection 记录了 preset，但没有真正 `agentPresets.mount()`，`composedPreset(agent.ctx)` 和 `agentPresets.serviceFor(...)` 都是空的。对 relay 这种“preset 插件列表为空、能力全在 host adapter”的形态影响小；对画布这种可能依赖 preset 内服务的 provider 不能照抄。这是本次未运行验证的风险点。

### B.4 审批桥（`ctx.approval.request` / `userQuestions.ask`）

- SDK 的 `canUseTool` 在 `sdk-client.mjs:178` 注册，`requestPermission` 把每次权限询问变成 `tool/requestApproval` 或 `tool/requestUserInput`（`sdk-client.mjs:185-208`），并 emit 给 relay 的 host 插件。
- `handleClaudeSdkRequest` 按 `request.params.sessionId` 找到 owning DSH session 和 live agent（`claude-tools.js:1-9`）：
  - `tool/requestApproval` → `ctx.approval.request({ agent, toolName, reason, signal })`，`allowed-once` 映射为 `accept`，其余映射为 `decline`（`claude-tools.js:11-23`）。
  - `tool/requestUserInput` → `ctx.userQuestions.ask({ agent, questions, signal })`，把答案按问题 id 归一化后回给 SDK（`claude-tools.js:25-33`）。
- 0.2.3 语义：`approval.request` 要求 open turn（`.../user-approval/src/index.ts:243-247`），SDK 工具调用发生在 DSH 的 turn 内，满足；`userQuestions.ask` 只接受 live root agent，显式 subagent 会被拒绝（`.../user-questions/src/index.ts:315`）。
- 可复用性：**是**，而且与 provider 无关。画布的 SessionProvider 只要在 DSH turn 内执行外部 SDK 的工具调用，就可以用同一对桥把审批/提问交给 DSH 的 UI；画布自己再拦截这两个 waterfall 事件即可。

### B.5 activity view 模式

- relay 把工具活动写成自定义 session 事件 `relay-claude/activity`，`started` / `completed` 两个 phase（`claude-adapter.js:429-446`）；事件里带 `claudeSessionId`、`turnId`、`itemId`、`activity`。
- 因为该事件不在 `KNOWN_SESSION_EVENT_TYPES` 里，relay 在启动时把它 `.add` 进去（`dsh-plugin.js:55-57`）。0.2.3 里该常量运行时仍是可变 `Set`（`.../core/session/src/known-event-types.ts:22`），类型上标成 `ReadonlySet`，所以这是“能跑但依赖实现细节”的做法。
- 客户端注册一个 `ConversationNodeDefinition`：`kind: 'relay-claude-activity'`，`match` 事件类型，`start`/`update` 按 `itemId` 合并，`buildViewNode` 产出 chat 节点（`src/client/claude-activity.ts:44-80`）；slot 是 `conversation.chat.node`（`src/client/index.ts:35-38`）；渲染用 `DisclosureRow` + `StateDot`（`src/client/ClaudeActivityView.tsx:16-45`）。
- 可复用性：如果画布要在 DSH 原生对话里显示外部 provider 的工具活动，这个模式可直接用；如果画布是独立 UI，则更简单：订阅 `session/event`，在画布自己的节点里渲染，不必注册 chat slot，也不必改全局事件类型集合。

### B.6 可复用性 / 版本依赖 / 单写者冲突

| 部分 | 可复用 | 依赖 DSH ≤0.1.6 | 与“画布作为 writer”冲突 |
|---|---|---|---|
| 旧版 `.agent-presets` 目录 | 否 | 是 | 否 |
| `llm/stream` 按 effective preset 拦截 | 是 | 否 | 否（它本身就是唯一 writer） |
| `ClaudeLinkStore` 映射 | 是（概念） | 否 | 否 |
| 确定性 import id + 状态机 | 是 | 否 | 否 |
| 单向快照 import target | 是（需适配） | 部分：`agents.create` 绕过 preset composition | 导入必须是新 session；写已有 live session 会冲突 |
| `approval.request` / `userQuestions.ask` 桥 | 是 | 否 | 否 |
| `relay-claude/activity` 事件 + chat view | 是（若在 DSH 内渲染） | 否 | 会往 session log 追加事件；画布若也追加就冲突 |
| relay 客户端 `model-selection.mjs` | 否 | 是：使用 `sessions.list` 快照的 `current`（`model-selection.mjs:10`、`:25`） | 否 |
| `conversation.chat.node` 渲染器 | 是 | 否 | 否 |

“单写者”具体指：DSH 的 `SessionStore` 对一个 session 只允许一个写入者；relay 的 adapter 通过 `llm/stream` 成为该 session 的唯一模型/工具执行者，并向 log 追加 activity。画布如果也直接 `session.append(...)` 或创建第二个 agent 持有同一 session，就会和 DSH 的 writer 争用。正确做法是：画布要么作为读者（`session/event` / `follow`），要么把自己的 provider 做成一个 preset/adapter，由 DSH 继续持有写权。

---

## C. 设计含义（SessionProvider 与导入 ticket 能依赖什么）

### C.1 可以依赖

- **DSH 持有 Session 写权。** 外部 provider 走 `ctx.llm.registerAdapter` + 一个 preset，不自己写 session log。这样 fork、resume、projection、title、follow 都继续由 DSH 维护。
- **创建/继续会话的公开入口**：`sessionController.create({ workspaceId | cwd, sessionId?, agentPreset? })`、`fork({ sessionId, atSeq?, origin? })`、`prompt(...)`、`selectModel(...)`、`resolveAgent(...)`、`modelCatalog()`。
- **活事件**：`session/event`（`(session, event)`）+ `agent/assistant-stream`（`{agent, frame}`）。`frame` 形状已验证与 thoughtdag 现有代码兼容。
- **冷读**：`Session.snapshotEvents()`、`sessionController.events/follow/state/projections`、`sessionPersistence.stat/list`、`sessionProjectionCache.cachedSnapshot`。
- **导航与当前选择**：`uiWorkspace.openSession(id)`、`uiSession.adapter.current`、`useSessions` + `retainInfo(...).retainedBy.mainView`。
- **preset**：`agentPresets.register/mount/select/presetForSession`；创建时传 `agentPreset`，返回实际 preset；首轮后锁定。
- **workspace**：`workspaceRegistry.resolveByPath(path)`、`workspace.attachSession(id)`；导入/新建会话要加入侧边栏时必须用这两个。
- **审批/提问**：`ctx.approval.request({agent, toolName, reason, signal})`、`ctx.userQuestions.ask({agent, questions, signal})`，两者都 fail-closed，且要求 live root agent + open turn。
- **UI 承载**：`main` / `sidebar.panellist` slot、`locale`、`layout.selectPanel`、`uiWorkspace.pickDirectory` 都还在，画布的面板入口可以原样保留。

### C.2 不能依赖

- `header.meta.*`（尤其 `meta.cwd`）；`session.displayTitle`；`sessions.list` 快照的 `current`；`sessions.open` / `sessions.select` / `sessions.current`。
- 普通 fork 的 `header.parentSession` / `SessionSummary.parentId`。血缘必须画布自己记；DSH 只保证 `isSeeded` + `inheritedEventCount`。
- `dsh.compatibility.dshReleases`：0.2.3 不读。兼容性只能靠 `engines.dsh` 或 DSH peer ranges。
- 旧版 `$DSH_HOME/.agent-presets/<id>/` 目录：0.2.3 没有读取点。preset 必须是声明式行或 bundle。
- `permissionPresets.apply(...)`：TS `private`，不是公开契约。用 `set(session, name)` 或 Remote `setPreset`。
- `assistant/chunk` 日志事件、`tool/code-dispatch-start` 事件：不在 0.2.3 的 `KNOWN_SESSION_EVENT_TYPES` 里。
- 自己扫描 `$DSH_HOME/sessions` + 解 zstd 作为长期读路径：0.2.3 已经把格式迁移、`session/end-seed`、projection cache 都收进服务层，自己解析会持续追格式。
- 一个 session 两个 writer：包括“导入到已有 live session”“画布直接 append 事件”“同时挂两个 provider adapter”。

### C.3 对导入 ticket 的具体建议

1. **导入是复制，不是同步。** 先生成确定性的新 DSH session id（可照 relay 的 `sha256(providerSessionId).slice(0,24)`），再 seed、flush、写 projection cache、attach workspace。不要复用已有 live session id。
2. **导入事务要有状态机**（reserved → created → hydrated → attached → committed），并在失败时 dispose 本次创建的 agent；否则会留下半成品 session。
3. **provider 会话的“后续写入”归 provider adapter**，不归导入器。导入器只负责一次性把历史变成 DSH 事件；之后的轮次走 provider 的 `llm/stream`。
4. **血缘另存**：导入时如果 provider 给了 `forkedFrom`/parent 信息，画布自己持久化；不要指望 DSH header 的 `parentSession` 在普通 fork 上出现。
5. **workspace 是硬条件**：导入前先 `resolveByPath`，没有注册 workspace 就提示用户先注册，而不是静默创建一个游离 session。

---

## D. 未验证假设

以下结论来自静态源码阅读，本次没有启动 DSH 0.2.3-alpha.3 或 thoughtdag 做运行时验证：

1. **旧 preset 目录确实不被 0.2.3 读取。** 依据是 DSH 自带文档的明确表述（`.../packages/preset/agent-preset/skills/dsh-doc/references/compositions.md:65`）和源码中没有任何读取 `.agent-presets` 的路径；没有实际把 relay 装进 0.2.3 观察 roster。
2. **`agents.create({ meta: { agentPreset } })` 绕过 preset composition 的实际影响。** 已确认代码路径不调用 `composeAgent`/`agentPresets.mount`；但没有验证 0.2.3 的 UI 或后续 `select` 是否会对“header 有 preset、ctx 没有 binding”的 session 报错。relay 的 import 目前依赖“header 回退”工作。
3. **`SessionSummary.projectionValues.agentPreset` 的可用性。** relay 的 `sessionPreset()` 依赖列表行里带这个投影值（`dsh-client-compat.mjs:4`）；projection 由 `agent-preset-registry` 注册，但是否所有列表场景都会带回没有实测。
4. **`KNOWN_SESSION_EVENT_TYPES` 的可变性是实现细节。** 运行时是 `new Set(...)`，`.add` 可用；类型是 `ReadonlySet`。这不是 DSH 承诺的扩展点，未来可能改成 frozen set。
5. **trusted Host fence 与 DSH webserver 的关系。** 没有找到 DSH 公共的 Host 白名单 API；不排除宿主内部有别的校验。当前结论只覆盖“thoughtdag 自建路由仍需自己的 fence”。
6. **普通 fork 不写 `parentSession` 是否是永久契约。** 类型注释明确说普通 fork 省略、历史 fork 可能保留；按契约处理，但没有跨版本验证。
7. **thoughtdag SPA 对 v4 磁盘头的完整行为。** 已确认适配器只读 `type`/`id`/`cwd`，不校验 `version`、不消费 `seedLength`（`src/lib/adapters/dsh-session.ts:210-216`）；但 fork 继承前缀在 UI 上如何呈现没有实际跑过。
8. **relay 的 `src/client` 其余部分在 0.2.3 的可用性。** 只确认了 `conversation.chat.node`、`layout`/`slots`/`locale` 等名称存在；没有逐个验证 `withConversationRuntime` 的双代兼容分支在 0.2.3 一定走 `uiConversation`。

## E. 参考文件

thoughtdag：

- `dsh/lib/index.js`（host 半：`sessionSummary` 188-200、`sessionToJsonl` 208-225、审批桥 973-1048、`canvasPermission` 1051-1072、`sessionCreateRequest` 1085-1097、`runAgentTurn` 1101-1245、路由 1365-1705）
- `dsh/lib/client.js`（client 半：inject 42、当前会话 44-50、面板 slot 149-175、`td:select-session` 254-258）
- `dsh/package.json`（版本 3、client 元数据 40-48、compatibility 50-55、peers 67-77）
- `src/lib/adapters/dsh-session.ts`（DSH 日志适配器 210-260）
- `src/lib/atlas/dsh-bridge.ts`（活/磁盘会话索引 70-84）

DSH 0.2.3-alpha.3（`../deepseek-harness`）：

- `packages/core/session/src/types.ts`（`SESSION_FORMAT_VERSION` 90、`SessionHeader` 95-140）
- `packages/core/session/src/index.ts`（`session/event` 85、`firstLiveSeq`/`inheritedEventCount` 326-353、`snapshotEvents` 458、`flush` 1088）
- `packages/core/session/src/known-event-types.ts`（22-58）
- `packages/api/session-controller/src/types.ts`（`SessionCreateRequest` 260-269）
- `packages/api/session-controller/src/commands.ts`（create 120-160、fork 231-334）
- `packages/api/session-controller/src/agent.ts`（`composeAgent` 263-277）
- `packages/api/session-controller/src/client/sessions/service.ts`（`SessionSummary` 25-55、`SessionListState` 62-72）
- `packages/api/session-controller/src/client/contract/sessions.ts`（`ISessions` 76-189）
- `packages/api/session-controller/src/list.ts`（`parentSessionId` 340-345）
- `packages/client/ui-session/src/client/index.ts`（adapter current 308-311、当前选择推导 445-450）
- `packages/client/ui-workspace/src/client/navigation.ts`（`openSession` 42-47、302；`pickDirectory` 122、434）
- `packages/client/ui-layout/src/client/index.ts`（`main` 75）
- `packages/client/ui-sidebar/src/client/contract/slots.ts`（`sidebar.panellist` 53）
- `packages/client/ui-plugin-manager/src/client/index.ts`（slot 注册样例 137-143、186-192）
- `packages/preset/agent-preset-registry/src/index.ts`（`select` 376-386、`mount` 308、`register` 107）
- `packages/preset/agent-preset/src/index.ts`（声明式 preset 14-31）
- `packages/preset/agent-preset/skills/dsh-doc/references/compositions.md`（旧目录已废弃 65）
- `packages/interaction/permission-presets/src/index.ts`（`names` 291、`catalog` 299、`setPreset` 326、`set` 470、`apply` 475）
- `packages/interaction/user-approval/src/index.ts`（`request` 243、`setPolicy` 212）
- `packages/interaction/user-questions/src/index.ts`（`ask` 315）
- `packages/session/session-title/src/index.ts`（`get` 393）
- `packages/session/session-projection-cache/src/index.ts`（`cachedSnapshot` 162、`write` 257）
- `packages/session/session-persistence/src/index.ts`（`list` 233）
- `packages/session/session-persistence-jsonl/src/format.ts`（v4 物理头 84-99）
- `packages/session/session-log-deepseek/src/index.ts`（远端 wire header `seedLength` 84）
- `packages/workspace/workspace/src/index.ts`（`resolveByPath` 533）、`types.ts`（`attachSession` 126）
- `packages/core/agent/src/index.ts`（`CreateAgentOptions.meta` 66-88、`create` 421）
- `packages/core/agent/src/runtime-types.ts`（assistant-stream 152-186、392-400；inject/whenIdle/cancel 213-271）
- `packages/boot/app-boot/src/plugin-compatibility.ts`（56-79）
- `docs/user/develop/basic/publish.md`（`engines.dsh` 66）
- `docs/upgrade-guide/v0.2.1-alpha.3/plugin-engines-dsh/guide.md`（兼容性规则）

relay（`../3rdparty/relay-dsh-plugin-claude`）：

- `host-plugin.js`（inject 8-19、apply 24-37）
- `preset.js`（旧目录 5-19）
- `presets/relay-claude/`（`preset.yml`、`agent.cordis.yml`、`.relay-managed`）
- `dsh-plugin.js`（`llm/stream` 38-42、`agent/created` 43、`registerAdapter` 29、事件类型 55-57）
- `claude-adapter.js`（`servesAgent` 84-85、`effectivePreset` 774-780、activity 429-446、工具桥 252）
- `claude-tools.js`（审批/提问桥 1-33）
- `claude-link-store.js`（存储 28、bindingMode 48）
- `claude-import.mjs`（状态机 6、`readSession` 100、确定性 id 141-143）
- `dsh-import-target.js`（prepare 16、hydrate 43、attach 55、finalize 61、release 66）
- `sdk-client.mjs`（`canUseTool` 178、`requestPermission` 185-208、`readSession` 59-66）
- `src/client/index.ts`（chat node 35-38、import provider 56-60）
- `src/client/claude-activity.ts`（44-80）
- `src/client/ClaudeActivityView.tsx`（16-45）
- `model-selection.mjs`（`list.current` 10、25）
- `dsh-client-compat.mjs`（`sessionPreset` 4）
