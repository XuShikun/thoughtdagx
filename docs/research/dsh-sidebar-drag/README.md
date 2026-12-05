# DSH 0.2.3 侧边栏会话行的拖拽与常驻行操作

研究 ticket：XuShikun/thoughtdagx#18。目标版本：DSH `0.2.3-alpha.3`（`../deepseek-harness/package.json:3`）。方法：静态阅读 DSH 源码与测试，加一份最小运行时探针验证「顶层文档拖进同源 iframe」这一个浏览器行为；没有启动 DSH 应用，没有写产品代码。凡是只能由源码推断、没有实际跑过的结论，单列在文末「未验证假设」。

本 ticket 要回答四个问题：

1. 插件能否让整行（或行内 handle）成为 HTML5 drag source，并携带 session id；
2. `sidebar.workspaces.session.row.action` 是否常驻、可点击、随会话状态更新，能否放「定位图标」；
3. 会话右键菜单是否与行内「更多」共享 `ctx.contextMenus.register({ target: 'session' })`，插件能否替换或扩展「更多」；
4. 若整行不可拖拽，最小可行替代是什么。

## 结论摘要

1. **整行已经是 drag source，不需要插件加工。** 非 blank、非 archived 的会话行 `draggable=true`，`dragstart` 把 `application/x-dsh-session` 设为 session id；可重排时 `effectAllowed='copyMove'` 并额外写 `text/plain`，不可重排时 `effectAllowed='copy'`。DSH 自己的 `ui-subagent` 就用这个 MIME 接住了会话行拖拽。插件不能替换/扩展这个行级行为。
2. **`sidebar.workspaces.session.row.action` 常驻挂载、可点击、能随注入的 Host 状态重渲染，但视觉上只在悬停/键盘聚焦/菜单打开时出现；触屏设备默认隐藏。** 它不是「常驻可见的定位图标」，只是 hover 快捷按钮。常驻可见的 `sidebar.session.row.trailing` 明确是非交互图标，且悬停时会被隐藏；`leading` 只在 idle 时渲染。**0.2.3 没有「常驻且可点击」的行内座位。**
3. **右键菜单与「更多」共用同一个 `ctx.contextMenus` target kind `session`。** 插件用 `ctx.contextMenus.register({ target: 'session' })` 加结构化菜单项（推荐），或用 legacy slot `sidebar.workspaces.session.menu.item` 加 React 行；两者都出现在右键和「更多」里。内置项不能被替换（重复 id 抛错），「更多」触发器本身是单一定义的 `contextMenu.button` Factory，也不能被插件替换。
4. **整行可拖拽，所以不需要退化；只在无法拖的地方退化为纯菜单**：blank 行、archived 行、搜索结果行、触屏设备。自建 drag handle 技术上可行（在 `row.action` 渲染 `draggable` 节点），但没有增益，且必须 `stopPropagation` 才能不和行级 handler 冲突，不推荐。
5. **拖进画布 iframe 在 Chromium 下可用**（探针实测：同源 iframe 的 drop handler 能读到 `application/x-dsh-session`）；另有一个更稳的兜底：顶层文档在拖拽期间覆盖一层透明 drop 区，接到 drop 后用现有 `postMessage` 通道把 id 送进 iframe。

## A. 整行拖拽

### A.1 事实

`SessionNodeItem` 是侧边栏工作区树里的顶层会话行：

- `draggable = !row.blank && !row.archived`（`packages/client/ui-workspace/src/client/rows/Rows.tsx:557`）。blank（还没有首条 prompt）与 archived 行不能拖。
- `dragstart` 无条件写拖拽数据；`drag` 只控制重排，不控制是否能拖（`Rows.tsx:600-610`）：
  - `effectAllowed = reorderDraggable ? 'copyMove' : 'copy'`
  - `setData('application/x-dsh-session', node.id)`
  - 只有可重排时才额外 `setData('text/plain', node.id)`
- 数据 type 是公开导出的 `SessionDragType = 'application/x-dsh-session'`，注释明确写了「drop target outside the list that accepts the Session sets `dropEffect` to `copy`」（`packages/client/ui-workspace/src/client/contract/slots.ts:100-105`）。
- 第一方已经有消费者：`ui-subagent` 的右侧栏 drop zone 用同一 MIME 接收会话 id（`packages/client/ui-subagent/src/client/sidebar-chat/SessionDropZone.tsx:12`、`.../sidebar-chat/index.tsx:179-205`，`getData` 在 `:192`）。
- 行级拖拽是 `ui-workspace` 的私有实现，没有 slot、Factory 或事件让插件替换它；插件能加的只有行内独立节点。

### A.2 插件自建 handle 是否可行

技术上可行，但没必要：

- 在 `sidebar.workspaces.session.row.action` 或 `sidebar.session.row.trailing` 里渲染一个 `draggable=true` 的节点即可开始自己的 drag。
- 它是 DOM 子节点，`dragstart` 会冒泡到行的 React handler，行级 handler 会再次 `setData('application/x-dsh-session', row.id)`。若 handle 想携带别的 payload，必须 `event.stopPropagation()`；这会绕开 `ui-workspace` 的重排逻辑。
- 行本身就是 source，且整个行（包括标题、空白区、按钮）都能起拖，handle 不增加可发现性，只增加冲突面。

### A.3 哪些行不能拖

| 行 | 可拖 | 菜单 | 备注 |
|---|---|---|---|
| 工作区树里的普通会话 | 是 | 是 | `draggable = !blank && !archived` |
| blank 会话（无首条 prompt） | 否 | 有「更多」，但 `getTriggerProps` 传 `undefined`，所以行没有右键菜单（`Rows.tsx:592`）；行 action 也不渲染（`Rows.tsx:678` 被 `!row.blank` 包住） | 没有可导入的轮次 |
| archived 会话 | 否 | 是（可 unarchive） | 行 action 仍渲染（`!row.blank`），但拖不动 |
| 搜索结果行 | 否 | 无 | `SearchResultItem` 没有 `draggable`，也没有 `contextMenu.button` / `row.action`（`Rows.tsx:436-490`；渲染处 `WorkspaceBrowser.tsx:862-871`） |
| 触屏设备 | HTML5 DnD 不可用 | 是 | 见 B.3 |

还有一个环境约束：拖拽目标只有在画布 panel 打开、canvas iframe 存在时才有意义；侧边栏在 panel 模式下仍然可见，但对话视图打开时主区是对话，没有画布 drop 区。

## B. `sidebar.workspaces.session.row.action`

### B.1 契约

声明（`slots.ts:220-230`）：

> The hover buttons at the end of one Session row, in ascending `order`, after the "..." menu trigger. … Hoverless devices hide this slot; contribute the action to the menu list as well for touch access.

- 每个 entry 渲染一个 icon button（或返回 null），owner props 只有 `{ sessionId, displayTitle }`（`slots.ts:93-99`）。
- 点击不会打开行：整条 action strip 有 `onClick={e => e.stopPropagation()}`（`Rows.tsx:677`）。
- entry 自己的行为与状态放在注册的 `inject` face 里；`inject` 可以给 `hooks: HostObservable<T>`，这是随宿主状态重渲染的通道。内置 pin 按钮就是这么读 `pinned` / `archived` 的（`slots.ts:378-391`，`PinSession.tsx`）。

### B.2 渲染与可见性

- 对每个非 blank 行，`row.action` 都挂在 `rowQuickActions` 里，和「更多」触发器同一个 `rowActions` 容器（`Rows.tsx:678-686`）。列表没有虚拟化，进入 DOM 的行都会挂载它。
- 容器默认 `display: none`（`Rows.module.css:254-259`）；只有以下情况显示（`Rows.module.css:303-311`）：
  - `@media (hover: hover)` 且行 hover；
  - 行菜单打开（`menuOpen`）；
  - 键盘输入模态下 `focus-within`。
- 触屏（`@media (hover: none)`）：容器显示，但 quick actions 默认 `display: var(--workspace-touch-action-display, none)`，只有内置 pin 通过 `.pinnedAction` 把自己打开（`Rows.module.css:326-349`）。契约明确要求插件「同时把动作贡献到菜单列表，供触屏使用」。

**因此：DOM 常驻、可点击、可更新；视觉上不是常驻。** 把它当「导入后的定位图标」会得到：桌面只有悬停时出现，触屏不出现。

### B.3 为什么没有「常驻 + 可点击」的替代座位

| 座位 | 常驻可见 | 可点击 | 备注 |
|---|---|---|---|
| `sidebar.workspaces.session.row.action` | 否（hover/focus/menu） | 是 | 触屏默认隐藏 |
| `sidebar.session.row.trailing` | 是（非 hover 时） | **否** | 契约：Non-interactive icons；`hover` / `focus-within` / 菜单打开时 `display:none`（`Rows.module.css:314-317`）；触屏保留，但只是装饰（`slots.ts:168-176`） |
| `sidebar.session.row.leading` | 仅 idle 时 | 否（装饰） | 状态点会顶掉它；archived 行留空（`slots.ts:159-166`） |
| `sidebar.session.row.hover` | 否（hover card 打开时） | 内容可交互，但只在 hover card 打开时挂载 | `slots.ts:177-180` |
| `sidebar.workspaces.session.menu.item` | 菜单内 | 是 | 只出现在菜单里 |

结论：原型 #12 的「会话行常驻一个画布图标，点击定位到对应卡；菜单不再重复」在 0.2.3 没有单一控件能实现。可落地的最小组合是：

- **状态标记**：`sidebar.session.row.trailing` 放一个非交互的「已在画布」glyph（常驻可见，悬停时让位给行 action）；
- **点击动作**：`ctx.contextMenus.register({ target: 'session' })` 放「在画布中定位」，全平台可达；
- **桌面快捷**（可选）：`sidebar.workspaces.session.row.action` 再放一个 hover 定位按钮。

如果坚持「菜单不再重复」，就只能接受 hover-only 的定位按钮 + 触屏走其它入口，或者改原型。

## C. 会话菜单与「更多」

### C.1 同一个菜单

- 行内「更多」由 `renderFactorySlot('contextMenu.button', { target: { kind: 'session', value: { sessionId, displayTitle } }, opener })` 渲染（`Rows.tsx:678-682`）。
- 行本身用 `getTriggerProps` 绑定右键和键盘（`ContextMenu` / `Shift+F10`）到同一个 target kind `session`（`Rows.tsx:592`；`packages/client/ui-context-menu/src/client/trigger.ts:33-42`）。
- 两者都走 `ui-context-menu` 的同一个 `MenuRegistry`；`ContextMenuButton` 只在 target kind 没有贡献时隐藏（`Button.tsx:36`）。`ui-workspace` 总会注册 session 贡献（`packages/client/ui-workspace/src/client/session-actions/context-menus.tsx:22-44`，注册调用 `.../src/client/index.ts:402`），所以「更多」始终可见。
- 因此：**右键、「更多」、键盘打开的是同一份菜单、同一组 provider。** 插件注册一次 `target: 'session'`，三个入口都生效。

### C.2 扩展方式

推荐：结构化数据项

```ts
ctx.contextMenus.register({
  id: 'thoughtdag.import-session', target: 'session', order: 500,
  // observe: 需要随状态变化时列出 HostObservable
  resolve: ({ sessionId, displayTitle }) => [{
    id: 'import', label: t('menu.importSession'),
    icon: { key: 'thoughtdag.canvas' },      // 需要在 contextMenu.icon 注册同 key 的图标
    separatorBefore: true,
    run: () => { /* 打开导入向导 */ },
  }],
})
```

- provider 按 `target/id` 去重，重复注册抛 `Duplicate menu contribution`（`packages/client/ui-context-menu/src/client/registry.ts:47`）；内置项因此不能被同 id 覆盖。
- provider 与 action 按 `order` 排序（`registry.ts:75`）。内置：pin 100、rename 200、read-state 250、fork 300、id 450、archive 600（`context-menus.tsx`）。要排在 Archive 前，用 order 500 左右；`separatorBefore` 控制分隔线。
- 图标：`contextMenu.icon` 是 keyed slot，插件可以用自己的 key 注册（参考 `ui-open-in-app/src/client/index.ts:65-70`、`ui-reference/src/client/context-menu.ts:17-19`）。
- 菜单项出现在会话行「更多」、右键、键盘三个入口；不会出现在会话头菜单（那是 `target: 'sessionHeader'`，需要单独注册）。
- 外部插件已有先例：`ui-open-in-app` 同时给 `session` 和 `sessionHeader` 注册（`packages/client/ui-open-in-app/src/client/session-open-with.ts:47-53`）。

备选：legacy React 行

- `sidebar.workspaces.session.menu.item` 是 root list，每个 entry 渲染 `role="menuitem"` 按钮，排在 Archive 之前；契约明确「Built-in actions use ctx.contextMenus; Slot priority cannot replace them」（`slots.ts:187-211`）。
- 它通过 `SessionMenu` 挂进菜单的 keyed `contextMenu.content`（`.../session-actions/SessionMenu.tsx`）。
- 适合需要自定义 React 行（复杂布局、受控输入），普通动作没必要。

### C.3 「更多」能否替换

- 触发器是 `contextMenu.button` Factory。Factory 名称只能有一个定义，第二次注册直接抛 `slot factory "contextMenu.button" already has a definition`（`packages/client/ui-slots/src/client/index.ts:1093`）。插件不能替换它。
- 插件可以在 `row.action` 里加自己的按钮，但不能替换或隐藏内置「更多」；也不能通过 slot priority 替换内置菜单项。
- 唯一可做的是「扩展」：加菜单项（数据或 legacy React 行）。

## D. 拖进画布 iframe

### D.1 画布的结构

thoughtdag 的画布是**同源 iframe**，不在宿主的 React 树里：`dsh/lib/client.js:1-17` 说明 canvas 是 `/thoughtdag/` 的同源 iframe；iframe 由 `.dsh-td-overlay`（`z-index:100`）承载（`dsh/lib/client.js:74`、`:82`、`:94`）。因此从侧边栏拖到画布，实际是「顶层文档的 drag source → 同源 iframe 文档的 drop target」。

### D.2 探针结果

`probe/` 复刻了行级行为：顶层文档一个 `draggable` 行，`dragstart` 只写 `application/x-dsh-session`（不写 `text/plain`），`effectAllowed='copy'`；同一页面内一个同源 iframe 作为 drop target。用 Playwright + 系统 Chrome 138 做真实鼠标拖拽。

结果（`probe/results.json`）：

- **原生跨文档 drop 成功**：iframe 的 `drop` handler 读到 `id = "session-abc"`，`dataTransfer.types` 在 `dragover` 和 `drop` 都包含 `application/x-dsh-session`，`getData` 无异常。
- **顶层 overlay 兜底成功**：拖拽期间在 iframe 上方覆盖顶层透明层，顶层 `drop` 读到 id，`postMessage` 送进 iframe，iframe 收到 `forwarded-drop`。
- 只测了 Chromium（Chrome 138）；见「未验证假设」。

### D.3 推荐落法

首选直接读原生数据：

- 在画布 SPA 的根节点注册 `dragover` / `drop`，`preventDefault()` + `dropEffect='copy'`，`getData('application/x-dsh-session')` 得到 session id，然后走现有的导入向导（与菜单入口共用同一个三步向导）。

兜底（跨浏览器更稳，且不依赖 iframe 内能否读数据）：

- 在 thoughtdag 的 client shim（顶层文档）监听 `document` 的 `dragstart` / `dragend`，`dragstart` 时若 `dataTransfer.getData('application/x-dsh-session')` 非空，就把一个透明 drop 层盖到 canvas iframe 的 viewport 矩形上（z-index 高于 100），拖拽结束移除。
- 顶层 drop 读到 id 后，用已有的 `frame.contentWindow.postMessage(...)` 通道送进 SPA（现有 `td:current-session` 同一条通道，`dsh/lib/client.js:98`），SPA 打开导入向导。
- 这个模式与 DSH 自己的 `ui-subagent` `trackSessionDrags` + `shell.overlay` 一致（`ui-subagent/src/client/sidebar-chat/index.tsx:179-215`）。

注意：

- 拖拽只在画布 panel 打开时才有落点；对话视图下没有 canvas iframe。
- 侧边栏和画布要同时可见（panel 模式满足；浮动 overlay 模式下画布盖住主区，侧边栏仍可见）。
- 如果拖到 iframe 内部，顶层文档收不到 `drop`；所以兜底层必须覆盖在 iframe 之上。

## E. 对既有设计/原型的影响

1. **原型 #12 的「常驻可点击定位图标」需要修订**：改为「常驻非交互标记（trailing）+ 菜单动作（全平台）+ 可选 hover 快捷按钮」，或接受 hover-only。这条已作为研究结论记录，建议另开一张 HITL ticket 定最终形态；本 ticket 只留事实。
2. **「菜单不再重复在画布中定位」需要放弃**：至少触屏和无法悬停的场景必须有菜单入口；如果 trailing 只做状态标记，菜单就是唯一点击入口。
3. **拖拽入口的条件要写进原型/实现**：只对工作区树里的普通会话行可用；blank、archived、搜索结果、触屏都要退化到菜单。搜索结果行连菜单都没有，所以「导入」入口只在工作区树行上。
4. **插件依赖要加 `contextMenus`**：thoughtdag 当前 client inject 是 `['sessions','uiWorkspace','slots','locale','layout']`（`dsh/lib/client.js:42`）；要用结构化菜单需加 `contextMenus`（以及按需的 `connection`/`remoteAccess`）。
5. **菜单项与 row action 的状态源**：画布绑定状态（`homeCanvasId`、是否已导入）由 host registry 提供；row action 通过 `inject: { hooks: { ... } }` 订阅，菜单 provider 通过 `observe:` 订阅。不要指望行组件 props 带这些状态（owner props 只有 `sessionId`/`displayTitle`）。

## 未验证假设

- **只验证了 Chromium 138**。Firefox、Safari、DSH Desktop（Electron）下同源 iframe 的自定义 MIME `getData` 没有实测。标准与 Chromium 行为一致，但跨浏览器差异正是推荐 overlay 兜底的原因。
- **没有启动真实 DSH**。行拖拽、row action 挂载、菜单合流均由源码、契约注释和 DSH 自身测试确认；没有在运行中的 0.2.3 应用里用插件实测。
- **没有测试画布 SPA 内实际 drop**。探针只验证浏览器跨文档数据可达；SPA 的 `dragover`/`drop` 接线、导入向导唤起未测。
- **没有测试虚拟列表/长列表**：工作区树当前没有虚拟化，但行在折叠分组里不会挂载；大列表下的表现未测。
- **触屏与「更多」**：HTML5 DnD 在触屏不可用是平台事实；DSH 是否有其它 pointer-based 拖拽通道未在本 ticket 范围内查证。
- **插件替换「更多」**：结论基于 Factory 单定义校验（抛错）；没有实测 HMR/重载时 Factory 的注销与再注册顺序。

## 探针文件

- `probe/index.html`：顶层文档，模拟 `SessionNodeItem` 的拖拽数据与 overlay 兜底。
- `probe/frame.html`：同源 iframe drop target，记录 `dragover` / `drop` 的 types 与 `getData`。
- `probe/run.mjs`：Playwright 真实鼠标拖拽，两个场景（原生跨文档 / 顶层 overlay），输出结果。
- `probe/results.json`：本次运行结果。
- `probe/environment.txt`：Chrome / Node / Playwright 版本。

运行：

```bash
node docs/research/dsh-sidebar-drag/probe/run.mjs
```

（脚本用绝对路径引用 `../deepseek-harness` 的 Playwright 包和 `/usr/bin/google-chrome`，只用于本机复现，不属于产品代码。）
