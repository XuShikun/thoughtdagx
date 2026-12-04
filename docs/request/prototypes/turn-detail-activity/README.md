# 原型：会话轮次详情与工具活动视图

> **一次性原型，不要合并。** 它只回答 [ticket #11](https://github.com/XuShikun/thoughtdagx/issues/11) 的问题：一轮 agent 会话被点开时，里面应该长什么样、按什么层级读。
> 本目录只有静态 HTML/CSS/JS 和本地 fixture；不调用 host、不落盘、不是实现代码。

关联决策：#2（基线 Q1–Q13）、#3（frame 分区）、#4（边语法）、#5（事件词汇）、#6（导入即接管）、#9（分支 / 重做）、#10 与 ADR 0005（画布投影 DSH turn，host registry 为事实源）。

## 怎么跑

```bash
cd docs/request/prototypes/turn-detail-activity
python3 -m http.server 4174
# 打开 http://127.0.0.1:4174/
```

也可以直接双击 `index.html`；本地静态资源没有跨域依赖。

原型自带的操作条不属于设计：

- 底部中间 `‹ A · 时间线 ›`：切换三种信息层级；键盘 `←` / `→`。
- 底部左侧 `场景`：切换已完成 / 运行中 / 等待审批 / 长输出 / 失败 / 锁定只读。
- 右上 `工作层 / 地图层`：语义缩放；`↺ 重置演示` 恢复初始状态。

URL 参数可复现某个画面：`?variant=B&state=approval&zoom=map&node=s2-3&panel=0`；`?session=s2` 直接打开 mock 会话视图。

截图：

| 变体 | 画面 |
| --- | --- |
| A | ![A 时间线](shots/A-complete.png) |
| A | ![A 等待审批](shots/A-approval.png) |
| A | ![会话视图中的审批](shots/session-approval.png) |
| B | ![B 等待审批](shots/B-approval.png) |
| B | ![B 长输出](shots/B-long-output.png) |
| C | ![C 运行中](shots/C-running.png) |

## 要回答的问题

> 会话轮次详情面板如何展示 user / assistant / thinking / tool call / tool result / diff / error / token-cost？只读与可编辑边界在哪里？审批（permission / plan mode）如何出现，画布失焦时如何提醒？如何跳回侧栏“在会话中打开”？长工具输出如何折叠、搜索、复制？语义缩放下的摘要态是什么？

## HITL 决议（2026-12-04）

ticket #11 已无待决策项，以下为终版口径；B/C 只保留为原型里的对照变体，不要求在 v1 实现。

1. **默认阅读顺序是 A · 时间线。** 与业界 agent 会话的时间顺序一致，也与 DSH 原生会话的“问题 → 过程 → 回答”顺序一致。B（结论优先）和 C（胶片）是评审用的对照，不是 v1 的默认视图。
2. **“在会话中打开”直接跳到侧边栏的会话视图**，不是只高亮侧栏行。画布状态保留；从会话视图返回后回到原画布位置。原型用全屏 mock 会话视图模拟，URL 参数 `?session=s2` 可复现。
3. **审批与 DSH 原生会话一致：只在会话视图的 composer 中回答。** 画布详情里的 pending 审批是只读记录 + “在会话中处理”入口；不在画布里提供允许/拒绝按钮，避免第二个回答入口。解决后的审批作为审计记录保留。按钮文案对齐原生：`拒绝` / `允许一次` / `始终允许`。
4. **提醒强度对齐原生会话行状态**：侧栏行 warning 圆点 + “待审批”，frame chip 和轮次角标是画布本地定位；不再改浏览器 tab 标题。顶部提示条只做“去会话处理”的跳转，不承载审批动作。
5. **地图层摘要卡只读**：摘要 + “打开详情” + “在会话中打开 / 去会话处理”，不直接允许/拒绝。
6. **长输出**：默认折叠且有高度上限；展开后行内搜索、显示命中行数、复制整段；v1 不做跨工具全局搜索。可复用 relay 的 detail 折叠形状和 DSH 原生工具详情的 `pre max-height`。
7. **用量与成本**：采用 DSH 原生的 token 口径（总计、input、cache read/write、output、可选 reasoning、model route）；默认给紧凑摘要，展开看分桶。成本是 host 能提供定价时的可选扩展，不是必填字段。
8. **锁定/接管是会话级动作**，不是轮次级。轮次面板只显示只读说明；“重新检查并接管”放在会话视图的锁定提示里。

### 实现指针

以下路径相对工作区根（仓库的上一级 `dsh/`）：

- 多轮活动行（展开/折叠、状态点、detail）：`3rdparty/relay-dsh-plugin-claude/src/client/ClaudeActivityView.tsx`、`ClaudeActivityView.module.css`。
- DSH 原生轮次过程（折叠 header、运行中 detail、工具分类）：`deepseek-harness/packages/client/ui-chat/src/client/chat/ChatGroupSeat.tsx`、`TurnProcessNodeView.tsx`、`deepseek-harness/packages/client/ui-chat/src/client/conversation-nodes/process-activity.ts`。
- 审批卡与 composer takeover：`deepseek-harness/packages/client/ui-approval/src/client/ApprovalCard.tsx`、`ApprovalPanel.tsx`、`index.ts`；`deepseek-harness/packages/client/ui-chat/src/client/chat/ChatView.tsx` 里“审批和提问接管 composer，不再画 inline flow card”的注释是边界依据。
- 侧栏 pending 状态：`deepseek-harness/packages/client/ui-workspace/src/client/rows/Rows.tsx` 的 `sessionStatuses()`（pending 优先、warning 点），文案在 `ui-workspace/src/client/locales.ts`。
- 每轮用量：`deepseek-harness/packages/client/ui-chat/src/client/chat/TurnUsagePanel.tsx`、`StatsPills.tsx`。
- 跳回会话视图：`deepseek-harness/packages/client/ui-workspace/src/client/navigation.ts` 的 `openSession(target)`；不要自绘第二套 session view。

## 三种信息层级

三种变体不是三套皮肤，而是三种**阅读顺序**。它们共用同一份轮次记录、同一套原子（问题、思考、工具、审批、diff、错误、用量），差别只在谁先出现。

### A · 时间线（时间顺序）

```
问题
思考（折叠）
助手文本 1
工具 Read（折叠）
工具 Grep（折叠）
助手文本 2
工具 Edit → diff（可展开）
审批（已解决）
工具 Bash（折叠）
文件变更
本轮用量
```

- 优化“这一轮到底发生了什么”的因果阅读；用户提问、模型推理、工具调用、文本回答按事件流交错。
- 思考默认折叠，保留行内 token / 耗时；工具行默认折叠，只显示名字、目标、状态、耗时。
- 工具展开后是参数、输出/diff、搜索框（长输出）、复制。运行中的输出带光标行，且注明“输出按事件流追加”。
- 适合排障与审计，但**结论沉底**：一轮很长时要滚很久才看到最后回答。

### B · 结论优先（审阅顺序）

```
实时行（仅运行中）
回答卡：问题一行 + 回答全文
计划与审批
工具活动：按工具名分组 + 全部/写操作/失败筛选
文件变更：+N −N，按文件展开 diff
用量与元数据
原始事件（折叠）
```

- 优化“这一轮得出了什么、改了什么、代价多少”的审阅；回答永远第一屏。
- 工具不按时间铺开，而是按工具名聚合（`Read 1 次`、`Bash 2 次 · 1 失败`），需要时再展开某一次调用。这是“审阅”和“回放”的取舍：时间顺序被牺牲，扫描成本降低。
- 审批和计划并排放在回答之后：plan mode 的 plan 是一等公民，不是工具输出。
- 底部原始事件只给调试用，默认折叠。

### C · 胶片（聚焦顺序）

```
[1/13 Q] [2/13 T] [3/13 A] [4/13 A] [5/13 Read] [6/13 Grep] [7/13 Bash] [8/13 Σ]
选中卡片 → 下方完整详情
```

- 优化“在一轮内部跳转”：每个事件是一张可点的卡，当前卡高亮；`‹ 上一个 / 下一个 ›` 顺序移动。
- 默认选中最后一个助手文本；运行中默认跟随最新步骤（可取消“跟随运行中的最新步骤”）。
- 卡片本身只给类型、目标、状态；完整内容在下方详情区。适合长轮次的快速定位，但事件之间的上下文连续性弱于 A。

## 场景覆盖

| 场景 | 看什么 |
| --- | --- |
| 已完成 | 思考折叠、工具折叠、回答、已解决审批、文件 diff、用量 |
| 运行中 | 流式回答光标、运行中工具、实时耗时、停止本轮；C 的跟随开关 |
| 等待审批 | 顶部提示条、sidebar 圆点 + “待审批”、frame chip、节点角标；面板内是只读审批记录 + “在会话中处理”；会话视图里是 composer takeover 审批卡 |
| 长输出 | 输出折叠高度、行内搜索（命中计数）、复制、深色终端输出 |
| 失败 | 工具错误行、错误输出、轮次错误块、失败状态在节点/面板/侧栏的传播 |
| 锁定只读 | 锁定 note、无“编辑”入口、只读 footer；会话视图的锁定提示里才有“重新检查并接管” |

审批的提醒是**分层**的，不依赖面板是否打开，强度对齐 DSH 原生会话行（pending 优先，warning 点 + “待审批”）：

1. 画布顶部 amber 提示条，只提供“去会话处理”的跳转，不承载允许/拒绝。
2. 会话节点右下角数字角标；节点边框转 amber。
3. 侧栏会话行 warning 圆点 + “待审批”标签。
4. frame 头 `1 个审批等待` chip。
5. 地图层摘要浮层里给“去会话处理”；不直接给允许/拒绝。

**不做的提醒**：不改浏览器 tab 标题（DSH 原生也没有 tab 级 pending badge）；v1 不做声音 / 系统通知。

## 终版行为（原型已体现）

1. **详情面板是只读投影。** 已发送轮次不可原地编辑；问题旁的“编辑”打开的是“重做”说明（fork + `previewRewind`），不是就地编辑框。分支是另一个入口，不改变文件。
   > 关联 ticket #17 的 research 补充：checkpoint 属于创建它的 session；standalone fork 的 child 不继承 file-history，所以在 child 内对继承前缀轮次 rewind 会 `anchor-missing`。重做必须路由回 checkpoint owner（#9 的 recipe 本就在源 session 上 `applyRewind`）；只有 UI 在 child 内展示继承轮次时，才需要降级为仅分支。本原型 fixture 都在同一会话内，未模拟 owner 路由。
2. **审批在画布上是只读事件，回答入口只在会话视图。** 画布展开后是工具、参数、原因和“在会话中处理”；pending 时不出现允许/拒绝按钮。会话视图里审批接管 composer，用原生文案 `拒绝` / `允许一次` / `始终允许`。解决后画布保留 outcome 与时间作为审计记录。
3. **plan mode 的 plan 单独成块**，与审批相邻，不塞进工具输出。
4. **长输出三段式**：默认折叠 + 有高度上限；展开后行内搜索并显示命中行数；复制整段输出。
5. **“在会话中打开”是面板头的常驻动作，直接跳到侧边栏的会话视图**（原型用全屏 mock 模拟），不是只高亮侧栏行。画布状态保留，从会话视图返回后回到原位置。
6. **地图层不打开完整面板**，只给摘要卡（问题、回答摘要、工具/文件/token/成本、“打开详情”、“在会话中打开”）。有 pending 审批时摘要卡只给“去会话处理”，不直接允许/拒绝；点“打开详情”回到工作层。
7. **用量是轮次级元数据**：输入、输出、缓存读取、用时、成本、上下文；A 放底部，B 放“用量与元数据”区，C 是最后一帧。

## 事件词汇映射（#5 → 面板）

| #5 事件 | A 时间线 | B 结论优先 | C 胶片 |
| --- | --- | --- | --- |
| `turn-start` | 问题 + 轮次头 | 回答卡的问题行 | 第 1 帧 `Q` |
| `thinking-delta` | 可折叠思考行 | 不单独出现（原始事件里） | `T` 帧 |
| `text-delta` | 助手气泡（流式光标） | 回答卡正文 | `A` 帧 |
| `tool-start` | 工具行出现，状态“运行中” | 工具活动分组内的一行 | 工具帧，实时圆点 |
| `tool-result` | 展开后的输出 / diff | 展开某次调用后出现 | 工具帧详情 |
| `approval-request` | 只读审批记录 + “在会话中处理” | “计划与审批”区的只读待处理卡 | `!` 帧 |
| `approval-resolved` | 同一条记录变成已允许/已拒绝 | 同左 | 同左 |
| `usage` | 底部用量网格 | “用量与元数据” | `Σ` 帧 |
| `turn-end` / error | 错误块 / 状态 chip | 回答卡下方错误块 | `!` 错误帧 |
| `raw` | 原始事件折叠 | 原始事件折叠 | 不在胶片中（避免噪声） |

轮次元数据（model、permission mode、开始/结束、session/turn id）在 B、C 的元数据区展示；A 只保留状态与用量，避免打断事件流。

## 与现有组件的关系

- `AgentTrace` 已经有“工具行 + 状态 + 展开详情”的形状，A 基本是它的纵向事件版；B 的分组表是新的。
- `ApprovalCard` 的 yes/no、select、input、form、allow once/session 交互只在会话视图的 composer 区域复用；画布不挂交互式审批卡。本原型只演示 Write 审批。
- `ReasoningDisclosure` 对应 A 的折叠思考行；C 的 `T` 帧是同一份内容的另一层入口。
- `focus-panel` 现有的 `AgentSessionLine / QuestionSection / ResponseSection / Attachments` 对应 B 的回答卡、问题行、文件区；面板头动作对应现有 header actions。

## 实现时保持的边界

- **画布是只读投影，会话视图是唯一写入面。** 画布里不出现允许/拒绝、不出现就地编辑；所有会改变会话或文件的操作都跳到会话视图（或到专门的确认对话框），并明确写出副作用。
- **不要自绘第二套 session view。** 跳转用 host 的 `openSession(target)`；审批卡复用 `ApprovalCard` / `ApprovalPanel`，只在会话 composer 区域挂载。
- **pending 状态以会话行原语为准。** session 行状态的优先级、warning 点、“待审批”/“等待审批”文案都跟 `Rows.tsx` / `locales.ts` 走；画布只消费这个状态，不另造一套严重度。
- **长输出不做全局搜索。** v1 只对单次工具输出做行内搜索与复制；跨工具搜索留给后续。
- **成本是可选字段。** token 分桶是必填（宿主能给的范围内），cost 只有 host 提供定价时才显示；不要把成本算进协议必填字段。
- **B/C 不是 v1 契约。** 只有 A 的阅读顺序是默认；B/C 保留为原型对照，若后续要做，按同一份事件词汇重新实现。

## 原型没有做的事

- 没有 host、没有持久化、没有真实 SDK 事件；所有数据是 fixture。
- mock 会话视图只模拟“审批接管 composer”和多轮时间线，不实现输入、发送、停止、真实 streaming；也不含 session 搜索、切换、新建等 host 侧能力。
- 停止本轮、批准/拒绝、重做、分支都是本地状态模拟；不写 registry、不 fork、不回退文件。
- 没有做移动端与窄屏适配（< 1000px 时面板会盖住画布，属于预期）。
- 没有实现审批的 select / input / form 变体，只演示 Write 的 yes/no。
