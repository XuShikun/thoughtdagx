# 子 agent 派发：画布状态 · 可点击原型（ticket #22）

> **PROTOTYPE — 一次性代码，不合并。** 本目录是 ticket #22 的讨论道具。
> 语义来源是 [决定 #16 / ADR 0008](../../../adr/0008-native-subagent-for-branch-return.md)：
> 原生 Agent 子代理、同一轮的原生 `tool_result`、`SubagentRun` 注册表。
> #22 只决定**画布上怎么显示、怎么交互**，不重新讨论运行时语义。

## 0. 这句话在原型里怎么落地

**一次派发 = 会话里的一个普通轮次（dispatch turn）里的一次 Agent 工具调用。**
源分支 B 的编译载荷不进会话历史；子代理零上下文启动，通过 `get_canvas_branch` 读取。
结果作为这一轮的 `tool_result` 回到会话，**就显示在这一轮的 Agent 卡片里**。

因此：

- 画布**不生成独立的结果 child**，也没有**返回轨道**。
- `SubagentRun.sourceBranchNodeId` 仍记录 B：血缘在运行记录里，不在画布上再画一遍。
- B 的根节点只保留一个**状态徽章**（「已派发 · 已完成」等），点击跳到第 4 轮的 Agent 卡片。

## 1. 演示场景

| 对象 | 内容 |
| --- | --- |
| 会话 S | 「检索策略评估」，Agent SDK，4 轮；#1–#3 已完成，#4 是 dispatch turn |
| 分支 B | 「两路口径各自适合什么决策？」，引用 S #2；根节点 + 一条同分支追问 |
| 子代理 | `canvas-subagent`，零上下文，只读 `get_canvas_branch`，前台运行 |
| Agent 卡片 | 第 4 轮里的原生工具调用卡；`tool_use` / `tool_result`、状态、结果全文都在这里 |
| 分支徽章 | B 根节点上的「已派发 · 状态」，点击跳到 #4；替代返回轨道 |

## 2. 状态机（原型覆盖）

| `?state=` | 含义 | 第 4 轮 | 重试入口 |
| --- | --- | --- | --- |
| `idle` | 未派发 | 普通待输入轮 | — |
| `prefill` | 从 B 发起派发 | 预填指令 + 分支引用 chip；B 标记「待派发」 | — |
| `running` | 前台运行 | Agent 卡片 `tool_use`，计时器；无流式 | 无（可取消） |
| `approval` | 子代理请求审批 | Agent 卡片内只读审批记录；横幅入口 | 无 |
| `completed` | 完成 | `tool_result` + 摘要 + 结果全文 | 无 |
| `empty` | completed 但空结果 | 空 `tool_result` | 新运行 |
| `failed` | 运行失败 | `is_error` + 错误信息 | 新运行 |
| `permission` | 工具权限被拒绝 | `is_error`，审批记录保留 | 新运行 |
| `cancelled` | 用户取消（`stopTask`） | `is_error`，轨迹保留 | 新运行 |
| `timeout` | 超过 30:00 | `is_error`，host 已 `stopTask` | 新运行 |
| `collapsed` | 折叠 Agent 卡片 | 一行摘要；展开/运行记录 | — |
| `retry` | 重试已预填 | 旧 #4 保留失败记录；#5 是新 dispatch turn | 旧结果标记「重试已预填」 |

所有结果态都留在第 4 轮里；没有结果卡，所以也没有「隐藏/恢复结果卡」。
折叠替代了原来的 dismiss：记录永远在 dispatch turn，只是显示收起来。

## 3. 已经拍板的点

1. **结果归属**：结果就是 dispatch turn 的 `tool_result`，显示在该轮 Agent 卡片内；不再多一张结果卡。
2. **返回轨道**：不要。画布没有从 session 回到 B 的线；B 靠状态徽章 + 运行记录保持可追溯。
3. **重试形态**：重试 = 预填一个新的 dispatch turn（#5），旧 `tool_result` 保留，不覆盖。
4. **取消入口**：画布允许取消，但只保留一处——Agent 卡片内的「取消运行」。
5. **审批入口**：横幅 + Agent 卡片；最终回答仍只在会话视图的 composer takeover。
6. **dismiss**：删除，改为 Agent 卡片的折叠/展开。
7. **运行中进度**：elapsed + 30:00 上限；v1 没有流式输出。
8. **空结果/权限拒绝/超时/中止**：统一「重试 = 新运行，不覆盖旧记录」。
9. **派发单位**：一次派发 = 整条分支（根 + 追问）；入口只画在分支根节点上，追问是载荷的一部分。

## 4. 与其他决策的边界

- **#11（轮次详情/工具活动）**：Agent 卡片的「运行记录」打开一个最小 inspector；完整工具活动仍归 #11。
- **#13（引用边 + 对话节点）**：B → S#2 的引用仍是一条单轮虚线；派发没有新增第三种边。
- **#4（跨边界边）**：「不画回流线」的原则保留，而且这次连半边返回轨道也不要。
- **单写者**：画布只能显示和发起；审批与取消的最终回答入口仍是会话视图。

## 5. 运行

```bash
cd docs/request/prototypes/subagent-dispatch
python3 -m http.server 4176 --bind 127.0.0.1
# http://127.0.0.1:4176/?state=running
# http://127.0.0.1:4176/?state=collapsed
```

纯静态 HTML/CSS/JS，无构建、无依赖。底部 PROTOTYPE bar 是演示 chrome，不属于设计。

## 6. 文件

- `index.html` — 外壳、图例、状态切换器、SVG 箭头 marker。
- `styles.css` — 纸/墨色板、frame、节点、边、Agent 卡片、inspector、toast。
- `app.js` — 场景数据、12 个状态、卡片构造与交互。
