# 原型：会话在画布上的视觉模型（v3 · Frame 分区）

> **PROTOTYPE / 一次性产物。** 不是产品代码，不接真实数据，不承诺交互完整。
> 对应 ticket：[原型：会话在画布上的视觉模型（frame vs spine）](https://github.com/XuShikun/thoughtdagx/issues/3)

## 结论（先看这里）

评审后选定 **Frame 分区**：

- **一个 session = 一个分区**，分区粒度是 session，不是单轮，也不是多个 session 混在一个框里。
- 分区内部是该 session 的**轮次链**：每一轮是一个原生 thoughtdag Q&A 节点，轮次之间用**实线**按 parent → child 续接。
- 从某一轮**分支**总是产生**新会话**，即一个新的分区；分支边是**实线**结构边，不画「继承前缀」。
- **转为 compiled context 是 session 级、原地发生**：分区保留，分区样式与 live agent session 区分；内部节点从 agent 轮次变成原生画布对话节点，轮次链不变，仍然可编辑、可重建。
- agent 节点与普通对话节点**不靠文字区分**，靠节点视觉签名；普通节点保持现有原生对话节点的样子。

Spine 与 Ribbon 保留为已否决的结构对照（`?variant=B|C`，默认 `A`），不再代表最终设计。

## 为什么选 Frame

| 维度 | A · Frame 分区 | B · Spine 脊线 | C · Ribbon 泳道 |
| --- | --- | --- | --- |
| session 边界 | 最强（区域） | 中（脊线 + 标题） | 强（泳道 + 左栏） |
| 与现有原语的关系 | 直接复用 Frame 的空间语汇 | 复用 Column-Tree 的线性语汇 | 与现有纵向列方向相反 |
| 会话内分叉不存在后的必要性 | 分区仍然必要 | 脊线变得冗余 | 泳道仍可用于高密度，但代价高 |
| 多 session 自由排布 | 强 | 弱 | 弱 |
| 跨 session 分支 | 中（从轮次出发） | 强 | 弱（跨泳道） |
| 实施成本 | 低 | 中 | 高 |

**决定：A。** 会话内不能分叉之后，Spine 想表达的那条「主脊线」已经等同于一条普通的轮次链，额外画一条脊线是重复编码。Frame 本身就是 thoughtdag 原生的分区语汇，用户已经把「一片区域 = 一个主题」当作空间习惯；把「一片区域 = 一个 session」叠加到这个习惯上，比引入一条新的纵向骨架更自然。C 的泳道适合未来「大量并行会话」的密度视图，不适合作为主画布。

## 本 issue 定下的规则

### 1. 分组粒度：一个 session 一个分区

- 一个 session 导入后本来就是 **N 个原生 Q&A 节点 + N−1 条续接边**（`src/lib/adapters/claude-code-session.ts` 的 `buildGraphFromTurns` 对每个 turn 调 `makeNode`，再 `link(parent, node)`）。因此「分区里有多个节点」不是多个对话，而是同一个 session 的多个轮次。
- 分区头部承载 session 身份：provider、cwd、状态、成本/上下文、导入来源，以及「转为 compiled context」入口。
- 分区必须能折叠；折叠后只保留头部和一行摘要。

**实现约束：** 原生 `FrameNode` 只是「有标签的背景区域」，没有成员语义：

- `src/components/FrameNode.tsx:11` 明确写了 frame 没有 handle、不能连线、不进入上下文、在节点后面；
- `frameCarry` 只控制拖动 frame 时是否带动框内节点（`src/components/FrameNode.tsx:35`），不是归属关系；
- `src/lib/layout.ts:560` 说明布局完全不碰 frame，被布局移走的节点由用户自己重新框。

所以 session 分区不能直接等同现有 FrameNode。建议把它做成**绑定 sessionId、由成员节点边界推导的容器**：布局移动成员后重算 bounds；普通手绘 frame 继续保留「用户自己负责」的语义。这是 #10（画布数据模型）或后续实现 task 的输入，不在本 issue 里定代码结构。

### 2. 分支：新会话 + 实线，不画继承前缀

- Claude Agent SDK 的 `forkSession(sessionId, opts?)` 从某个点分出一个**新 session**，不存在同一 session 内的并行分支。
- 画布上「从第 #2 轮分支」= 从源轮次拉一条**实线**到新分区的第一轮；两者共享上游节点，这正是现有实线「结构关系 / 完整上下文继续」的语义。
- 不画「继承前缀」条：上游链已经在画布上，前缀是重复编码，也会让「直接在画布某轮 fork」多一步操作。
- 分区头可以写「从 #2 分支 · 新会话」作为来源说明，但不需要把继承轮次再画一遍。

**实现约束：** 不画前缀不等于导入层可以忽略继承。若子会话 transcript 包含继承来的轮次，导入器必须消费 `isSeeded` / `inheritedEventCount` 并跳过它们，否则画布会出现重复的上游链。这属于 #6（双向导入、血缘账本与画布绑定），不是视觉前缀。

### 3. 节点表示：样式区分，不加文字标签

- agent 轮次和普通对话节点都是原生 `thought` 节点，信息结构相同：标题、正文、token/工具调用 chips、轮次号。
- 不使用「会话轮次」「agent 节点」这类 eyebrow 文字。session 身份由分区头部承担。
- agent 节点使用**左侧 rail 的变体**：在现有 3px 左条内侧再加一条很细的内轨，形成可辨识但不喧宾夺主的签名；root / branch / pending 继续沿用现有 accent / warm / dashed 语汇。
- 普通对话节点保持灰色左条；converted 后的节点也回到普通节点样式（因为它已经是画布原生节点）。
- 原生对话节点的视觉可以调整，但调整应发生在现有 `root-node` / `orange-node` / `human-node` / `evaluator-node` 的 rail/边框体系内，不新增一套并行的节点类型。

### 4. 转换：session 级、原地、保留结构

「转为 compiled context」针对整个 session，不是单轮：

- **分区保留**，作为 session 边界和来源标记；
- 分区样式与 live agent session 区分：live 用原有的虚线 frame + 运行状态；converted 用中性实线 frame +「画布管理 / 可编辑」状态，不加锁、不加斜纹；
- 内部节点**原地转换**为原生画布对话节点：仍是同一条轮次链，仍然是 Q&A 卡片，只是不再跟随运行器，变为可编辑、可重建；
- 不把整条链压成一张「已转换」卡片，也不复制出一个新 frame；原地转换保留用户的空间记忆和 lineage。

### 5. 连线：本 issue 只保证分组能承载边

- **续接**：实线；**分支 → 新会话**：实线；两者都是结构关系。
- **引用 / 只读摘要**：虚线（`isCrossLink`）。
- **注入**：最终笔画由 #4 决定。按现有「实线 = 上下文真的流过去」的规则，如果注入是把材料真正喂进目标轮次，它更接近实线；如果实现为临时附件而非持久 wire，则需要另一种 affordance，而不是第三种笔画。
- 本 issue 不新增线型，只要求轮次/分区上有稳定的边端口。

## 本 issue 的范围

| 内容 | 归属 |
| --- | --- |
| session 用分区表达、分区粒度 = session | **#3（本 issue）** |
| 分区内是原生轮次链、轮次间实线 | **#3** |
| 分支 = 新会话、分支边实线、不画继承前缀 | **#3** |
| agent / 普通节点的样式区分原则（不加文字） | **#3** |
| 转换后保留 frame、内部保持原生轮次链、原地转换 | **#3** |
| 最终连线语义、端口、是否需要第三种线 | #4 |
| 轮次详情与工具活动视图 | #11 |
| 侧边栏导入入口与导入对话框 | #12 |
| 旁路对话（引用边 + 对话节点） | #13 |
| 注入载荷格式（对话/材料/文件/@path） | #14 |
| 新建会话与 provider 选择 | #15 |
| SessionProvider 抽象与运行时所有权 | #5 |
| 双向导入、血缘账本、继承轮次去重 | #6 |
| session frame 的绑定、布局后重算 bounds | #10 或后续实现 task |

**本 issue 不需要考虑的：**

- 连线到底有几种、注入/引用/分支的最终笔画与端口规则（#4）；
- 导入对话框的字段、选择器、错误态（#12）；
- 导入时如何识别并跳过继承轮次（#6）；
- 轮次展开后的工具调用/审批/文件变更详情（#11）；
- 新建会话时 provider 如何锁定（#15）；
- session frame 在 `autoLayout` 后的具体重排算法（实现 task）。

## 与现有代码的对应关系

- **轮次节点**：`src/lib/adapters/claude-code-session.ts` 的 `buildGraphFromTurns` 已经做到「一个 turn = 一个 `thought` 节点」，并用 parent → child 连接。本 issue 不引入新的节点类型。
- **分支边**：`src/lib/adapters/shared.ts` 的 `turnsToBranch` 从画布锚点建立普通 `smoothstep` 边，没有 `isCrossLink`；`ThoughtEdgeView` 把非 cross 边画成实线。分支边不需要新代码路径。
- **节点样式**：`src/components/ThoughtNode.tsx:440` 按 `isRoot` / `isBranch` / `isHuman` / `isEvaluator` 套 class；`src/index.css:313` 起用 `::before` 画左侧 rail。agent 节点目前只有 `agentSession` 数据（`src/types.ts`），没有专门视觉 class；本 issue 建议增加一个 rail 修饰 class，而不是加文字。
- **Frame**：`FrameNode` 无成员语义、布局不碰 frame；session 分区需要新的绑定/派生容器，不能直接复用现有 frame 的「用户自己负责」语义。
- **转换**：转换后节点仍是原生 `thought` 节点；变化的是所有权/状态和 frame 样式，不是节点结构。

## 怎么看

直接双击 `index.html`，或在本目录起一个静态服务器：

```bash
python3 -m http.server 4173
# http://localhost:4173/
```

- 默认是选定的 **A · Frame 分区**；
- 顶栏「工作层 / 地图层」模拟语义缩放：地图层缩小画布、隐藏细节、保留轮次标题与分组；
- 点分区头部折叠/展开；折叠后内部边自动隐藏；
- 点任意 live 分区头部的「转为上下文」，观察**原地转换**：frame 保留、轮次链不变、节点变成普通画布节点；刷新页面即可回到未转换状态；
- 「从侧边栏导入」打开导入弹层（只改本地状态）；
- `?variant=B` / `?variant=C` 查看已否决的结构对照；页面会显示「已否决」横幅，不要按它们的连线/转换细节评审；
- `?converted=s1`、`?collapsed=s1` 可直接落到「已转换 / 已折叠」状态，方便截图评审；
- `?zoom=map` 可直达地图层。

## 覆盖清单

- session header：provider、cwd、标题、状态（运行中/空闲/等待审批）、成本/上下文、导入来源；
- 一个 session 一个分区；分区内是轮次链，轮次间实线；
- 分支总是新会话，分支边实线，不画继承前缀；
- agent 轮次与普通对话节点的视觉区分：仅靠左侧 rail 变体，不加文字 eyebrow；
- 「转为 compiled context」原地发生：frame 保留、样式区分、内部仍是原生轮次链、可编辑/可重建；
- 折叠、地图层（语义缩放）；
- 同一画布多 session、跨 session 森林；
- 「转为上下文 / compiled context」（分区头）与「从侧边栏导入」（顶栏 + 左栏逐条导入）两个入口；
- 引用用虚线并标注「语义见 #4」；注入不画边，留待 #4/#14。

## 已知限制

- 纯静态 mock，不接真实 DSH/SDK 数据；成本、token、状态均为示例；
- B/C 是已否决的 v2 结构对照，只保留分组骨架，连线/前缀/转换细节不代表最终结论；
- 折叠只隐藏视觉，不做布局重排；真实实现需要和 autoLayout 协同；
- 地图层只是「缩小 + 隐藏细节」，没有做缩略图/可见性裁剪；
- session frame 的绑定与 bounds 重算未实现，只在 README 里记录约束；
- 转换按钮只切换本地视觉状态，不执行真实的 compiled context 重建；所有 live 分区都可点击，未处理「包含待输入轮次时是否允许转换」的规则（属于 #5/#15）；
- 未覆盖 #11（轮次详情）、#12（导入对话框）、#15（新建会话流程）的具体交互，只留了入口位置；
- 未覆盖 #4 的连线语义、#6 的继承轮次去重、#14 的注入载荷。
