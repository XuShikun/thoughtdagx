# 跨边界边的视觉与交互 · 最终设计（ticket #4）

> **PROTOTYPE — 一次性代码，不合并。** 本目录是 ticket #4 的决策记录与可点击原型。
> 设计已定稿：**单一模型**，不再是 A/B/C 三种注入结构。
> 真实实现落在 `src/components/ThoughtEdgeView.tsx`、画布节点层与 `SessionProvider`。

## 0. 一句话结论

**同一上下文内用实线；agent session 与画布 compiled-context 节点之间的任何边都用普通虚线。**
注入不是一种新的线型，而是“画布节点 → session 待输入轮”的跨边界虚线；
没有注入按钮、没有 composer、没有独立的“发送注入”。连线即注入，session 自己的下一次发送就是提交，提交后源节点与边一起冻结。
分支是 session 级血缘（新 session，不携带画布 compiled context），沿用 #3 的实线，不属于这里说的跨边界。

## 1. 本 issue（#4）决定了什么

| 决定 | 结论 |
| --- | --- |
| 边语法 | 实线 = session 级结构关系（续接/分支）；虚线 = agent session 与画布 compiled-context 之间的引用/注入。不新增第三种笔画、颜色或端口形状。 |
| 引用 | session 轮 → 画布对话节点，普通虚线，只读；默认摘要引用，可选全文；工具调用默认不进入引用块。 |
| 注入 | 画布节点/材料 → session 的 pending turn，普通虚线；方向指向待输入轮，不进入“合并序号”。 |
| 注入入口 | 没有注入按钮。画线或 `@` 提及即注入；pending turn 的上下文行显示“将发送 N tokens · M 项”，点开是只读载荷预览。 |
| 注入目标 | 只能是尚未产生 assistant 回复的 pending turn；新 session 的根轮是特例。已完成轮次永不能注入。 |
| 冻结 | 发送后，**源节点和注入边一起冻结**（全局规则）。不引入 per-edge 快照或 drift 状态。 |
| 回流 | 禁止“画布分支 → 同一 session”的回流连线；改为**子 agent 派发**。结果作为工具结果回到主会话，不画回流线。 |
| 错误态 | 已完成轮次、已归档会话、语义环、冻结后编辑，各有明确提示。 |

## 2. 其他 issue 的约束

本 issue 不重新讨论这些决定，只消费它们；仍开放的 ticket（#14、#5、#10、#6、#9、#11、#13、#15）只提供已对齐的边界，细节仍归各自 ticket。

| Issue | 决策 / 待定边界 | 对 #4 的约束 |
| --- | --- | --- |
| [产品语义基线（Q1–Q13）](https://github.com/XuShikun/thoughtdagx/issues/2) | 一张画布 + session 一等分组；session 级 provider、创建时锁定；执行层换 Claude Agent SDK；双向导入；单会话旁路；对话分支与文件回退解耦；显式新建会话。 | 注入只发生在“画布 compiled-context 节点/材料”与“session 轮次”之间，不引入第二套执行模型。 |
| [原型：会话在画布上的视觉模型（frame vs spine）](https://github.com/XuShikun/thoughtdagx/issues/3) | 选定 Frame 分区；一个 session 一个分区，分区内是原生轮次链；分支 = 新 session + 实线、无继承前缀；agent/普通节点仅样式区分；转换 session 级、原地、保留 frame 与轮次链。 | session 身份由 frame 承担；跨 frame 的上下文边（引用/注入）一律虚线，分支边仍按 #3 为实线；#3 明确把“注入边”留给 #4，本 issue 现在把它定为普通虚线。 |
| [Grilling：注入载荷格式（对话/材料/文件，@path 指针）](https://github.com/XuShikun/thoughtdagx/issues/14) | 载荷模板、来源标注、拼接顺序、token 预算、截断/去重、敏感路径、root vs continuing 的格式一致性。 | #4 只定“怎么显示、怎么冻结、怎么触发”，不写死序列化细节；`@path` 只是指针，不再附加“你可以读这些文件”的提示词。 |
| [Grilling：SessionProvider 抽象与运行时所有权](https://github.com/XuShikun/thoughtdagx/issues/5) | DSH 持有 session 写权；外部 provider 走 preset + LLM adapter；画布是客户端；每 session 串行队列；fork/rewind/cancel 接口。 | 运行时必须把跨边界入边排除在“唯一入边 = 续接”的判断之外；continuing 时也要发送 staged context；子 agent 执行归 provider。 |
| [Grilling：画布数据模型与持久化（投影/账本/恢复）](https://github.com/XuShikun/thoughtdagx/issues/10) | session 轮次是投影还是副本；注册表/账本；重启恢复；删除/解绑保留；undo/redo 边界。 | 需要存：冻结标记（源节点 + 边）、注入边的目标轮、子 agent 运行记录（fork session id、fork point、结果、工具足迹）。 |
| [Grilling：双向导入、血缘账本与画布绑定](https://github.com/XuShikun/thoughtdagx/issues/6) | 导入、血缘、继承轮次去重、画布绑定。 | 注入边是画布自有的跨边界关系，不写进运行器账本；引用边来自运行器历史时要保留 `importSource` 血缘。 |
| [Grilling：文件回退、删除语义与共享工作区安全](https://github.com/XuShikun/thoughtdagx/issues/9) | 文件 checkpoint/rewind、删除节点与回退的关系、共享 cwd 安全。 | 冻结源节点不等于回退文件；`@path` 指向的文件在运行时读取，历史记录以工具输出为准。 |
| [原型：会话轮次详情与工具活动视图](https://github.com/XuShikun/thoughtdagx/issues/11) | 轮次详情、工具活动、成本/token。 | 点击已注入的 agent 轮次时，详情面板展示**冻结载荷**；子 agent 结果以工具调用/子分支的形式出现。 |
| [原型：旁路对话（引用边 + 对话节点）](https://github.com/XuShikun/thoughtdagx/issues/13) | 单 session 旁路对话：引用边 + 对话节点。 | 旁路对话与“引用”共用同一种虚线；旁路不会把结果自动回流到 session，回流走 #4 的子 agent 规则。 |
| [原型：新建会话与 provider 选择](https://github.com/XuShikun/thoughtdagx/issues/15) | 新建会话入口、provider 选择、根轮 pending。 | 新 session 根轮可直接接收注入；已有 session 先建 pending turn。 |

## 3. 最终交互模型

### 3.1 一条边规则

| 边 | 笔画 | 方向 | 语义 |
| --- | --- | --- | --- |
| 续接 | 实线 accent | 父轮 → 子轮 | 同一 session，下游承继完整上下文。 |
| 分支 | 实线 accent | 源轮 → 新 session 根轮 | fork 新 session；原 session 不变。 |
| 引用 | 虚线 gray | session 轮 → 画布对话节点 | 只读摘要；默认 `[Reference]` 块，可选全文；一级引用。 |
| 注入 | 虚线 gray | 画布节点/材料 → pending turn | 一次性进入下一轮 user message；发送后冻结。 |

不新增：青色双轨、圆形插口、方形舱口、第三种线型、独立的注入 composer。
方向 + 目标节点类型已经能区分“引用”和“注入”；再加视觉只会增加噪声。

“合并序号”只属于同一上下文内的多条结构入边；注入边不参与合并序号，注入项的先后顺序由 pending turn 的上下文行按组装顺序编号。

### 3.2 pending turn = 原生下一步输入

pending turn 不是草稿卡，也不是材料托盘，而是原生的下一步输入：

- 问题输入框里只有用户自己的问题；
- 上方一行只读的上下文摘要：**“将发送 N tokens · M 项”**；
- 上下文行里以 chip 列出注入项，点开是只读载荷预览；
- 文档以原生附件 chip 出现，正文只发 `@<绝对路径>`；
- 没有“发送注入”按钮；session 自己的“发送”就是唯一的提交动作；
- 点击已发送的 agent 轮次，详情面板展示**发送时冻结的载荷**。

这与原生 `FollowUpInput` 的“will send N tokens · M items”预览是同一个交互，只是上下文来源多了跨边界的虚线。

### 3.3 载荷由源类型决定

| 源 | 进入 user message 的形态 | UI |
| --- | --- | --- |
| 画布对话节点 | `[Reference: 标题]` + 来路 + Q/A（默认摘要；可选全文） | 引用 chip + 只读预览 |
| 材料/笔记 | `[Note: 标题]` + 正文（或按 #14 决定） | 材料 chip |
| 文档/附件 | `@<绝对路径>`，文件写到 session cwd；**不再附加“你可以读这些文件”的提示词** | 原生附件 chip |
| 子 agent 结果 | 工具结果消息（`[Subagent result: ...]`，或 provider 工具结果） | “工具结果”chip + 子分支 |

用户自己的问题/解释保留在输入框；注入载荷在后台按顺序组装到它之前。具体模板、token 预算、截断、去重、敏感路径过滤归 #14。

### 3.4 冻结：全局、源点 + 边

发送 pending turn 的那一刻：

- 该轮的注入边进入 **frozen** 状态：仍是虚线，但不再可改、不可断开，作为“这一轮确实收到了这些内容”的历史记录；
- 所有参与该轮载荷的**源节点**进入冻结：Q/A、附件、标题、引用深度都不可编辑；
- 冻结是**全局**的：一个节点一旦被注入过，它在画布上就是只读的，不区分是哪条边、哪一轮；
- 节点位置、选中、折叠仍可改；冻结只锁内容。

为什么不做 per-edge 快照 / drift：用户明确选择“全局冻结源点 + 边”，语义简单、可解释；agent 无法感知发送后的上游变化，允许编辑只会让画布声称一件 session 里并不存在的事。

逃生口：

- 想继续改内容：先**复制节点**，用副本接下一轮；
- 想改写已发送的轮次：走 rewind/fork（另一条语义，不是注入）；
- 想从未来轮次移除：断开**尚未发送**的边；已发送的边只能查看，不能改写历史。

文档的例外：冻结的是画布节点/指针，不是磁盘文件。`@path` 在运行时读取；文件之后被外部修改，不影响已发送轮次的历史记录（历史以工具输出为准）。

### 3.5 环与子 agent 回流

**禁止**：一个画布节点的上游闭包里如果含有来自 session S 的虚线引用，就不能再把它注入回 S 的 pending turn。

原因：

- 语义上，S 的下一轮会依赖一个“由 S 的上一轮派生出来的分支”，形成环；
- 原生算法不会无限递归（`partitionContext` 把 `isCrossLink` 排除在结构走查之外，引用只展开一层），但任何把整张图当 DAG 的血缘/重放/布局算法都要额外小心；
- 这个环通常意味着用户真正想要的是“把探索结果带回会话”，而不是“把探索分支当成上下文”。

替代：**子 agent 派发**。

1. 选中一个画布对话节点，它的上游必须含有一条指向 agent 轮次的虚线引用；
2. 右键或节点头部的显式图标：**“作为子 agent 运行…”**；
3. 宿主从被引用的轮次 fork 出一个子 agent session（`forkSession(sessionId, { upToMessageId })`，或运行时 `--resume-session-at` + `--fork-session`）；
4. 把该节点的 compiled context 作为子 agent 的输入，独立运行；
5. 结果作为**工具结果**回到主会话的下一轮，画布上以“子 agent 结果”子分支出现；
6. **不画回流连线**；源分支节点及其上游改成“已派发”的视觉效果（rail + badge + 只读），而不是新增第三种边。

为什么不是回流引用：

- 回流引用仍然是上下文关系，会让主会话的下一轮“自动带上”探索分支，且与“分支是从主会话派生的”形成语义环；
- 工具结果是单向的、可记录的、可重放的，符合“探索 → 结论 → 回到执行”的心智模型。

### 3.6 错误态

| 场景 | 表现 |
| --- | --- |
| 注入已完成轮次 | 拒绝；提示“已完成轮次不能注入：修改它属于 rewind/fork，不是注入”。 |
| 注入已归档会话 | 拒绝；提示“目标会话已归档（只读），先恢复会话”。 |
| 语义环 | 拒绝并解释；高亮“作为子 agent 运行…”入口。 |
| 冻结后编辑源节点 | 拒绝；提示“已注入并冻结；若要修改，先复制节点或 fork 会话”。 |
| 多条结构入边 | 注入边不计入“唯一入边 = 续接”；只有实线结构边参与该判断。 |
| 目标没有 pending turn | 先新建 pending turn；新 session 的根轮是特例，可直接注入。 |

## 4. 原型怎么跑

```bash
cd docs/request/prototypes/cross-boundary-edges
python3 -m http.server 4174
# 打开 http://localhost:4174/
```

也可以直接双击 `index.html`（无构建、无依赖）。

### 演示状态

| URL | 作用 |
| --- | --- |
| `?state=pending`（默认） | 待输入轮：note + doc 已注入；conv 只引用、不回流。 |
| `?state=sent` | 已发送：注入边与源节点冻结；点击 sent 轮次查看冻结载荷。 |
| `?state=cycle` | 尝试把 conv 注入回 s1：显示环路错误 + 子 agent 建议。 |
| `?state=subagent` | 子 agent 已运行：源分支 + 上游换成“已派发”视觉；结果作为子分支/工具结果出现。 |
| `?state=archived` | 向已归档会话注入：错误态。 |
| `?state=completed` | 向已完成轮次注入：错误态。 |
| `?zoom=map` | 地图层（语义缩放）。 |

页面底部的 PROTOTYPE 工具条可切换这些状态；它不属于设计。

### 可操作项

- 点边 → 选中，浮出 chip：语义、token、查看载荷 / 断开（未发送）/ 已冻结（已发送）。
- 点 pending turn 或 sent turn → 右侧只读载荷面板；不是 composer。
- 点上下文行里的 chip → 查看单项载荷。
- pending turn 的 `@` → 源列表；note/doc 行显示当前接入状态，点击可切换接入/断开；选 conv 会触发环路错误。
- conv 的“作为子 agent 运行…” → 点击后进入子 agent 状态；源分支与上游 #3 变成只读。
- 已冻结源节点的“编辑” → 错误提示。
- 点空白 → 取消选中/关闭面板。

## 5. 与真实代码的对应

| 原型 | 真实位置 |
| --- | --- |
| 实线/虚线/引用语义 | `src/components/ThoughtEdgeView.tsx`（`isCrossLink`、转换 chip、合并序号） |
| 引用块 | `src/store/context-builder.ts` 的 `referenceBlockContent`（Q/A + trail，一级） |
| 材料分类 | `src/lib/graph.ts` 的 `partitionContext`（材料无论笔画都按 materials 处理） |
| `@` 画线 | `src/lib/mentions.ts` + `src/store/slices/llm.ts`（mention 补真实虚线引用边） |
| 下一步输入/预览 | `src/components/focus-panel/FollowUpInput.tsx`（“will send N tokens · M items”） |
| 注入边默认 | `src/store/slices/nodes.ts`（材料默认实线；本设计有意改为跨边界虚线） |
| 运行时路由 | `src/lib/agents/agent-runtime.ts:190`（唯一入边判断）与 `:343`（continuing 只发问题） |
| fork | `runtime/agents/claude.cjs:163`（`--resume-session-at` + `--fork-session`） |
| 子 agent 导入 | `src/lib/adapters/shared.ts` 的 `attachSubagentBranches` / `adoptSubagentSessions`；`scripts/test-subagents.mjs` |
| 子 agent 视觉 | 复用现有 branch child：`importSource.subagent`、`isBranch`、工具足迹 attachments |

## 6. 子 agent 兜底方案的源码分析

### 6.1 SDK 能力

- `forkSession(sessionId, opts?)`，支持 `upToMessageId`（CHANGELOG:1514、143）；本仓库 `runtime/agents/claude.cjs` 已用 CLI 的 `--resume` + `--resume-session-at` + `--fork-session`，`scripts/test-claude-fork.mjs` 已验证“在某一轮 fork 出新 session”。
- 原生子 agent：`task_started`、`agent_id` / `parent_agent_id`、`listSubagents()`、`getSubagentMessages()`；子 agent 的 transcript 存在 `subagents/*`。
- SDK 的 `Agent`/`Task` 工具调用会出现在父 session 的 transcript 里（`tool_use` + `tool_result`），relay 插件的 `normalizeSdkMessage` 把它映射成 DSH 的 `toolUse` item（`sdk-client.mjs:448-477`）。
- `createSdkMcpServer()` + `tool()` 可在进程内注册工具；relay 插件已经用这个模式暴露 DSH 工具（`sdk-client.mjs:357-380`）。

### 6.2 两条路的差别

| | 宿主跑 fork 子 agent（本设计 v1） | SDK MCP tool / 原生 Agent tool |
| --- | --- | --- |
| 触发 | UI 直接触发，确定 | 模型决定调用；UI 只能提示/预填 |
| 父 session 记录 | **没有**原生 `tool_use`；宿主把结果作为 user/tool result 消息追加 | 有原生 `tool_use` / `tool_result` |
| 子 transcript | fork 出的独立 session，磁盘上有完整记录 | `subagents/*`，`getSubagentMessages()` 可读 |
| 画布可视化 | 宿主存 `SubagentRun` 链接，画成 branch child | 可由 `task_started`/`agent_id` 自动关联 |
| 复杂度 | 低，适合 v1 | 中；需要工具定义 + 模型配合 |

**结论**：兜底方案是“有记录、可可视化”的，但记录在**画布/宿主侧**（fork session id + fork point + 结果 + 工具足迹），不是父 session 的原生工具调用。若未来要求“父 session transcript 里必须有一条真正的 tool_use”，再升级到 MCP tool；这不影响本 issue 的边语法。

### 6.3 relay 插件与 thoughtdagx 的现状

- relay 的 native import 明确排除 sidechain/session 子路径（`docs/spec/claude-native-session-import.md`），只投影顶层 user/assistant/tool 消息；所以它显示 Agent 调用，但不显示子 agent 内部 transcript。
- thoughtdagx 更完整：`ClaudeSessionCollector` 把 Agent 调用读成 `SubagentRun`，`adoptSubagentSessions` 采纳 sidechain 文件，`attachSubagentBranches` 把每个子 agent 画成父轮旁的 branch child（`scripts/test-subagents.mjs`）。
- 因此“子 agent 的调用有记录”对原生 Agent/Task 成立；对宿主 fork，记录在 fork session 与画布账本里，需要宿主自己落 `SubagentRun`。

## 7. 交给其他 issue 的细节

- **#14**：`[Reference]` / `[Note]` / `@path` 的精确模板、来源标注、时间戳、拼接顺序、token 预算、截断/摘要、去重、敏感路径、root vs continuing。
- **#5**：`agentOutbound` 只数实线结构入边；continuing 时也发送 staged context；子 agent 的 fork/运行/取消/流式；工具结果如何写回主会话。
- **#10**：冻结标记、注入边目标轮、子 agent 运行记录的持久化；重启/导入后的恢复；undo/redo 边界。
- **#11**：轮次详情里的冻结载荷、工具活动、子 agent 结果详情。
- **#6**：引用边的 `importSource` 血缘；注入边不写运行器账本。
- **#9**：`@path` 文件与 rewind/删除的关系。
- [#16 Grilling：子 agent 派发与结果回流](https://github.com/XuShikun/thoughtdagx/issues/16)：宿主 fork 兜底、`SubagentRun` 记录、视觉、失败/流式/权限；是否升级到 MCP tool 另行决定。

## 8. 已知取舍

- **全局冻结**比 per-edge 快照简单，但一个源节点被任意一轮注入后就不能再编辑；共享源需要复制节点。这是用户明确选择的语义。
- **`@path` 不做提示词包装**：文件指针本身就是 agent 的输入；不同 agent 是否会自动读取由 provider/模型决定，不在画布层加提示。
- **引用默认摘要**：全文会让 token 与“只读摘要”语义冲突；全文是显式选项，归 #14。
- **子 agent 兜底不是原生 tool_use**：父 session 的记录是“结果消息”，不是工具调用；可视化依赖画布账本。升级路径已留。
- **原型是静态的**：手写坐标、内存状态、无真实 store；刷新即重置。拖拽建边、多选、键盘、深色主题、移动端未覆盖。
- **frame 内的子 agent 子分支**：原型把结果 child 放在 session frame 内、父轮右侧；真实实现若空间不足，可以放到 frame 外并保留 branch 边。

## 9. 文件

- `index.html` — 外壳、状态切换、SVG 箭头 marker
- `styles.css` — 画布、节点、边、冻结/子 agent 视觉、只读载荷面板
- `app.js` — 演示数据、单一模型渲染、状态与交互

全部为一次性原型；验证后的结论写回 ticket #4，代码不进入主分支。
