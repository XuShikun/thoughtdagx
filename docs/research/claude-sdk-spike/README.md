# Claude Agent SDK 0.3.335 实测：fork / checkpoint / 血缘 / 并发

Ticket: [Task：Claude Agent SDK ≥0.3.334 真实 spike（fork/checkpoint/lineage/concurrency）](https://github.com/XuShikun/thoughtdagx/issues/8)

本目录是一次真实 SDK spike 的事实表、最小复现脚本与原始日志。目的是给
[SessionProvider 抽象与运行时所有权](https://github.com/XuShikun/thoughtdagx/issues/5)、
[双向导入、血缘账本与画布绑定](https://github.com/XuShikun/thoughtdagx/issues/6)、
[文件回退、删除语义与共享工作区安全](https://github.com/XuShikun/thoughtdagx/issues/9)、
[画布数据模型与持久化](https://github.com/XuShikun/thoughtdagx/issues/10)
提供“可以依赖 / 不能依赖 / 需要兜底”的依据。

## 环境

| 项 | 值 |
| --- | --- |
| SDK | `@anthropic-ai/claude-agent-sdk@0.3.335`（`manifest.json` 内置 CLI 2.1.335） |
| 交叉进程 CLI | 本机 `claude` 2.1.332（仅用于 07 的共享文件测试） |
| Node | v24.19.0（SDK `engines.node >= 18.14`） |
| OS | Linux |
| 鉴权 | `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY`（网关） |
| 模型 | `deepseek-v4.1-flash`（任何支持工具调用的模型均可；本报告的事实都在 CLI 侧，不依赖模型品牌） |
| 隔离 | 独立 `HOME=/tmp/tdag-sdk-spike/home`、独立临时工作区；未加载用户 settings（`settingSources: []`） |
| 权限 | 未使用 `bypassPermissions`；`canUseTool` 只放行临时工作区内的 Write/Edit/Read，Bash 只放行 06 里一条精确命令 |

`0.3.274` 的行为没有作为依据。所有结论都来自 0.3.335。

### 复现

```bash
mkdir -p /tmp/tdag-sdk-spike && cd /tmp/tdag-sdk-spike
npm init -y && npm install @anthropic-ai/claude-agent-sdk@0.3.335
# 把本目录的 scripts/ 放进去，保持 /tmp/tdag-sdk-spike/{scripts,home,work,out}
mkdir -p scripts home work out && cp <repo>/docs/research/claude-sdk-spike/scripts/*.mjs scripts/
# 需要网关鉴权环境变量；脚本会剥掉 CLAUDE* 变量，只把 ANTHROPIC_* 传给子进程
HOME=/tmp/tdag-sdk-spike/home node scripts/01-checkpoints-and-fork.mjs
```

脚本里的绝对路径（`/tmp/tdag-sdk-spike/...`）按上面的布局固定；换目录时改 `scripts/lib.mjs`
里的 `CONFIG_HOME` 与各脚本顶部的 `WORK`/`OUT`。`scripts/smoke.mjs` 只验证连通性。

| 脚本 | 回答 | 日志 |
| --- | --- | --- |
| `smoke.mjs` | 网关能否跑通一轮 | `evidence/` 无（见 01 日志的 init） |
| `01-checkpoints-and-fork.mjs` | rewind 的范围/恢复/删除；standalone fork | `evidence/01.json` |
| `01b-options-fork.mjs` | `Options.forkSession` 的会话 id 与 uuid | `evidence/01b.json` |
| `01c-fork-checkpoint.mjs` | `Options.forkSession` 是否带 checkpoint | `evidence/01c.json` |
| `01d-standalone-fork-fh.mjs` | standalone fork 无 checkpoint 且无法 rewind | `evidence/01d.json` |
| `02-resume-drops-turn.mjs` | `resumeDropsTurn` 的多轮拒绝形态 | `evidence/02.json` |
| `02b-single-turn-drop.mjs` | 只允许丢最后一轮；原地截断 | `evidence/02b.json` |
| `03-concurrency-shared-cwd.mjs` | 并发 resume；共享 cwd 的外部修改 | `evidence/03.json` |
| `04-transcript-timing.mjs` | transcript 写入时序与中途读取 | `evidence/04.json` |
| `05-resource-cancel.mjs` | 进程开销、abort、`interrupt()` | `evidence/05.json` |
| `06-rewind-boundary.mjs` | 覆盖已有文件、Bash 文件边界、禁用 checkpoint | `evidence/06.json` |
| `07-cross-process.mjs` | SDK 与 CLI 共享同一 transcript | `evidence/07.json` |
| `08-fork-of-fork.mjs` | `Options.forkSession` 在什么情况下重映射 uuid | `evidence/08.json` |

## 结论速览

**可以依赖**

- `rewindFiles(userMessageId, {dryRun})` 以“画布发出的 user message uuid”为锚点，恢复**主对话**
  Write/Edit 触碰过的文件；文件在轮次前不存在则删除，存在则恢复旧内容。
- standalone `forkSession()` 总是产生新会话、新 uuid，并给每条被复制的消息行盖
  `forkedFrom: {sessionId, messageUuid}`；它**不复制** file-history。
- `Options.forkSession`（`forkSession: true` + `resumeSessionAt`）产生新会话，并且**复制**
  file-history，新会话里可以继续 rewind。
- `resumeDropsTurn` 的拒绝是确定性的，形态稳定：`subtype: error_during_execution`、
  `is_error: true`、`errors[0]` 以 `Resume rejected by --resume-drops-turn:` 开头。
- SDK 与 CLI 共用 `~/.claude/projects/<encoded-cwd>/<id>.jsonl`：CLI 能 resume SDK 会话，SDK 的
  `getSessionMessages` / `getSessionInfo` / `listSessions` 能读 CLI 创建的会话。

**不能依赖**

- 不能依赖 SDK 串行化同一 session 的写入：两个并发 `query({resume})` 都会成功，各写一条分支。
- 不能依赖 `Options.forkSession` 的 uuid / `forkedFrom` 语义稳定：纯原生会话 fork 会保留原
  uuid 且不盖 `forkedFrom`；对“已经带 `forkedFrom` 的会话”再 fork 才重映射并盖 `forkedFrom`。
- 不能依赖 rewind 检测共享 cwd 的外部修改：外部改动会被直接覆盖/删除，`canRewind` 仍为 true。
- 不能依赖 transcript 实时反映流式输出：一轮结束时才落大部分 assistant 内容，中途读只看到 user 行。
- 不能依赖 abort 会让进行中的 turn promise 落地：`abortController.abort()` 会杀掉进程，但
  `send()` 的 promise 永远 pending。
- 不能依赖 `forkedFrom` 作为导入去重的唯一键（见上）。

**需要兜底**

- 每个 session 在画布侧维护**唯一写者/串行队列**（#5）。并发 resume 不报错，只会静默产生两条分支，
  `getSessionMessages` 只返回最新叶子的那条。
- rewind 前先 `dryRun`，并在共享 cwd 上做租约/活动会话检查与警告或拒绝（#9/Q12）。Bash 等其它工具
  写的文件不在 rewind 范围内。
- 导入时不能只看 `forkedFrom`：对 `Options.forkSession` 的纯原生 fork，继承轮次的 uuid 与源会话完全
  相同，必须用血缘账本/前缀比对去重（#6）。
- 取消分两种：`interrupt()` = 停这一轮、进程保留；`abortController.abort()` = 拆会话、进程退出。
  两者都要由画布侧把挂起的 turn promise 收尾，并把 `[Request interrupted by user]` 这种合成 user 行
  在导入时过滤（#6/#10）。
- 画布的 rewind 锚点必须持久化“该轮发送时的 user message uuid”；它同时是 `rewindFiles` 与
  `resumeSessionAt`/`resumeDropsTurn` 的输入（#10）。

## 事实表

### F1. fork 与 file checkpoint（#8 问题 1）

| 操作 | 文档 | 实测 | 结论 |
| --- | --- | --- | --- |
| standalone `forkSession(sessionId, {upToMessageId})` | “Forked sessions start without undo history (file-history snapshots are not copied)” | 新会话 `file-history` 目录不存在（`01.json`、`01d.json`）；在 fork 里按原 uuid 或新 uuid 调 `rewindFiles` 都 `No file checkpoint found`；真实 rewind 直接抛错 | 不复制 checkpoint；需要文件回退时要么用 `Options.forkSession`，要么自己重建 |
| `Options.forkSession` + `resumeSessionAt` | 未在类型注释里承诺 | 新会话自己的 `~/.claude/file-history/<new-id>/` 里有快照；fork 内 `rewindFiles` 到写文件前的 uuid 会删除文件，到编辑前的 uuid 会把内容恢复为 alpha（`01c.json`） | 复制 checkpoint，可继续 rewind |
| 两者的 transcript | — | standalone：新 uuid + 每条消息 `forkedFrom`；`Options.forkSession`（纯原生源）：原 uuid、无 `forkedFrom`（`01b.json`、`08.json`） | 见 F4 |

补充：`forkSession()` 的 `upToMessageId` 是**包含**切点的那条消息；切在 user 消息上，fork 会包含这条
user 消息但不含它的回答（`01.json`）。要“保留第 N 轮”，切点应选第 N 轮的**最后一条链上条目**（通常是
最后一个 assistant 条目），与 `resumeSessionAt` 的要求一致。

### F2. `rewindFiles` 的范围与语义（#8 问题 2）

| 场景 | 实测 | 日志 |
| --- | --- | --- |
| dry run | 返回 `{canRewind: true, filesChanged, insertions, deletions}`，文件不动 | `01.json` |
| 真 rewind | 返回 `{canRewind: true, skippedLinks}`；被该轮创建的 `a.txt` 被删除；未触碰的 `seed.txt` 不变 | `01.json` |
| 覆盖已有文件 | 预置 `note.txt=original`，轮次改成 `changed`；rewind 到该轮 user uuid 后恢复为 `original` | `06.json` |
| Bash 创建的文件 | `echo hi > bashfile.txt` 创建的文件不在 `filesChanged`，rewind 后仍存在 | `06.json` |
| 未知 user uuid（dry run） | `{canRewind: false, error: "No file checkpoint found for this message."}` | `06.json` |
| 未知 user uuid（真 rewind） | 直接抛 `Error: No file checkpoint found for this message.` | `01d.json` |
| 关闭 checkpointing | `{canRewind: false, error: "File rewinding is not enabled."}` | `06.json` |
| 共享 cwd 的外部修改 | 轮次后把 `shared.txt` 改成 `external-change`，再 rewind 到该轮开始：文件被删除，`canRewind: true`，没有任何警告 | `03.json` |

边界：文档说明只覆盖**主对话**的 Write/Edit/NotebookEdit，子 agent 的修改不在内。本次实测了
Write/Edit；NotebookEdit 与子 agent 边界是“文档保证、未实测”。

### F3. `resumeDropsTurn` 与截断（#8 问题 3）

- `resumeSessionAt` 指定“保留到的链上条目”；`resumeDropsTurn` 声明“被丢弃的那一轮的 prompt uuid”。
  校验范围是**切点之后的全部条目**，因此只有“丢弃当前会话最后一轮”才能通过声明校验。
- 丢弃多轮（或声明的轮次与切点后第一条不匹配）会被拒绝：

  ```json
  {
    "type": "result",
    "subtype": "error_during_execution",
    "is_error": true,
    "errors": ["Resume rejected by --resume-drops-turn: ... range does not start with the declared turn prompt; first discarded entry ..."]
  }
  ```

  拒绝结果**不带** `user_message_uuid`；`query()` 的可迭代对象不抛异常，调用方要读 result。
- 合法用法：切在倒数第二轮的最后条目，`resumeDropsTurn` = 最后一轮的 prompt uuid。fork 成功，新会话
  只含第 1..N-1 轮 + 新 turn（`02b.json` A2）。
- 省略 `resumeDropsTurn` = 不校验的截断；可以一次丢弃多轮，适合“在任意轮分支”。（`02b.json` C2）
- 不带 `forkSession: true` 的截断是**原地**的：session id 不变，新分支追加到同一个 jsonl，旧分支的
  行仍在文件里（`02b.json` D2）。
- 切点必须是“保留轮次的最后一条链上条目”。切在该轮 user 消息上会把这一轮的回答也丢掉，且校验会报
  `range does not start with the declared turn prompt`（第一次 02 运行即此失败）。

### F4. uuid 回显与血缘（#8 问题 3）

`user_message_uuid` 回显：

- 成功结果回显发送时提供的 uuid（`user_message_uuid` 与 `user_message_uuids`）——`01/02/03` 全部一致。
- `interrupt()` 产生的 `error_during_execution` 结果也带 `user_message_uuid`（`05.json`）。
- `resumeDropsTurn` 拒绝的结果**不带**（`02b.json` B2）。

`forkedFrom`：

- standalone `forkSession()`：每条被复制的 user/assistant 消息行都有
  `forkedFrom: {sessionId: <源会话>, messageUuid: <源条目 uuid>}`；uuid 全新、`parentUuid` 链重建。
  非消息行（attachment、custom-title 等）也会被复制，但不一定带 `forkedFrom`（`01.json`、`01d.json`）。
- `Options.forkSession` 对**纯原生源**：uuid 与源完全相同，且没有 `forkedFrom`（`01b.json`、`08.json`）。
- `Options.forkSession` 对**已经含 `forkedFrom` 的源**（即源本身是 standalone fork）：uuid 会重新映射，
  并盖上指向直接源的 `forkedFrom`（`02b.json` A2/C2 的源来自 standalone fork；`08.json` 验证纯原生
  fork 的 fork 仍然保留 uuid、无 stamp）。
- 结论：`forkedFrom` 只在 standalone `forkSession()` 和“fork 的 fork”上出现；不能作为导入去重的唯一依据。

### F5. 并发 `query({resume})`（#8 问题 4）

- 两个独立进程同时 `resume` 同一 session，各自发一轮：都拿到同一个 `session_id`，两轮都成功
  （约 3 秒），没有锁、没有错误、没有告警。
- 同一个 jsonl 被两个进程追加：44 行，0 行解析失败；两条 user 消息挂在同一个父条目下，形成两条并行分支。
- 事后 `getSessionMessages()` 只返回**最新叶子**那条分支（本次是 alpha），另一条被静默忽略。
- 结论：SDK/CLI 不提供单写者保证；画布必须自己做每 session 串行队列。观察到的“没有损坏”不是保证。

### F6. transcript 读写时序与跨进程共享（#8 问题 5）

- 新一轮开始前文件不存在；发送后约 1.3 秒出现，先写入约 73KB 的启动/附件行，随后在整轮期间保持
  73KB 不变，直到结果产生时跳到约 134KB。也就是说 assistant 的正文主要在轮末落盘，不是实时流式写入。
- 轮次中途调用 `getSessionMessages()` 只返回 1 条（刚发的 user 消息），看不到正在生成的 assistant 内容。
- 150ms 采样的最后一行始终可解析；没有观察到半行写入（这是采样结论，不是原子性保证）。
- 跨进程：本机 CLI 2.1.332 `--resume` 了 SDK 创建的会话并成功追加；SDK 的 `getSessionMessages` /
  `getSessionInfo` / `listSessions` 都能读 CLI `--session-id` 创建的会话。编码后的 cwd 路径与文件格式一致。
- 结论：实时视图应吃 SDK 事件流；jsonl 适合导入/恢复/对账，不适合高频轮询（单轮启动就 70KB+）。

### F7. 资源与取消（#8 问题 6）

| 项 | 实测 |
| --- | --- |
| 进程模型 | 每 session 一个 CLI 子进程（`.../@anthropic-ai/claude-agent-sdk-linux-x64/claude --output-format stream-json ...`） |
| 内存 | 单进程约 213 MB RSS（212–218 MB） |
| 启动 | `send()` 到首个结果约 2.8 秒（网关+模型延迟在内） |
| `close()` | 进程在 1 秒内消失 |
| `abortController.abort()` | 进程被杀；迭代器以 `Error: Claude Code process aborted by user` 结束；**进行中的 turn promise 永远 pending**；transcript 没有 assistant 行，也没有中断标记 |
| `Query.interrupt()` | 进程保留、会话可继续；该轮以 `error_during_execution` / `is_error: true` 结束且回显 `user_message_uuid`；transcript 追加一条合成 user 行 `[Request interrupted by user]` |

取消语义因此要分两层：画布“停止这一轮”用 `interrupt()`；“销毁会话/换 provider”用 abort。
两种情况下画布都要自己把挂起的 turn promise 结算掉（成功、错误或取消），不能等 SDK。

## 对下游 ticket 的约束

- **#5 SessionProvider**：接口里的 `fork` 要显式区分 standalone（血缘 + 无 checkpoint）与
  `Options.forkSession`（checkpoint + uuid 语义不稳定）；`cancel` 要分 interrupt/abort；每 session
  必须串行写。`sendTurn` 的返回要带 `user_message_uuid`，因为 rewind/truncate 都以它为锚。
- **#6 双向导入/血缘**：纯原生 `Options.forkSession` 的继承轮次 uuid 与源相同且无 `forkedFrom`，
  不能只靠文件内字段去重；需要源会话账本 + 前缀比对。导入要过滤 `[Request interrupted by user]`。
- **#9 文件回退安全**：rewind 不检测外部修改，也不覆盖 Bash 等非编辑工具写的文件；必须先 `dryRun`，
  并在共享 cwd 上有活动会话时警告/拒绝（Q12 已定方向，这里是实测依据）。
- **#10 数据模型/持久化**：每轮持久化 `userMessageUuid`；记录 fork 用的是哪种 surface；会话投影取
  “最新叶子”链（旧分支行仍在 jsonl）；中断行与合成消息要有明确标记。
- **#14 注入载荷**：不受本 spike 影响（注入消息仍以画布侧 user message 发送）。

## 未验证 / 仅文档

- NotebookEdit 的 rewind 边界；子 agent 的编辑是否完全排除在 rewind 外（文档如此，未实测）。
- `Options.forkSession` 复制 checkpoint 的精确集合与时序（只验证了“fork 内可 rewind 到 fork 前”）。
- 超大 transcript（>2 GiB）、数百并发 session、长期运行的内存/句柄行为。
- 不同网关/模型下工具调用质量对 rewind 测试的影响；CLI 侧结论不依赖模型。
