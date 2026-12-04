# standalone fork 子会话的新轮次 checkpoint 与 rewind 行为

Ticket: [Research：standalone fork 子会话的新轮次 checkpoint 与 rewind 行为](https://github.com/XuShikun/thoughtdagx/issues/17)
上游事实来源：[Claude Agent SDK 0.3.335 spike](https://github.com/XuShikun/thoughtdagx/blob/research/claude-sdk-8/docs/research/claude-sdk-spike/README.md)（#8）

本目录回答一个具体问题：`forkSession()` 产生的子会话没有继承 `~/.claude/file-history/<child-id>/`，
那么子会话**自己运行的新轮次**会不会建立 checkpoint、能不能被 `rewindFiles()` 回退，以及 #9 的
「分支/重做」在 child 上还能不能再次执行。

## 环境

| 项 | 值 |
| --- | --- |
| SDK | `@anthropic-ai/claude-agent-sdk@0.3.335` |
| CLI | 本机 `claude` 2.1.335（与 SDK `manifest.json` 的 `version` 一致；通过 `pathToClaudeCodeExecutable` 指定，未安装 400MB 的可选原生包） |
| Node | v26.13.1（SDK `engines.node >= 18.14`） |
| OS | Linux |
| 鉴权 | `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY`（网关） |
| 模型 | `deepseek-v4.1-flash`（任何支持工具调用的模型均可；结论在 CLI 侧） |
| 隔离 | 独立 `HOME=/tmp/tdag-fork-rewind/home`、独立临时工作区；`settingSources: []`；`canUseTool` 只放行工作区内的 Write/Edit/Read |
| 并发 | 单会话单写者；未测试并发轮次 |

所有结论对 `0.3.335` 负责；没有用本机 0.3.274 的行为作依据。

## 结论速览

**可以依赖**

- standalone `forkSession(sourceId)` **不复制** file-history：fork 后 child 的
  `~/.claude/file-history/<child-id>/` 不存在，child transcript 里也没有 `file-history-*` 行。
- child 以 `enableFileCheckpointing: true` 运行**新的 user turn** 时，会为这一轮**自建** checkpoint：
  路径 `~/.claude/file-history/<child-id>/<contenthash>@v1`，锚点是**该轮发送的 user message uuid**。
- child 内 `rewindFiles(newUserMessageId, {dryRun:true})` 返回 `canRewind:true`；真实 rewind 把文件
  恢复到该轮开始前的状态，并且可以**重复**（再发一轮、再 rewind 也成立）。
- 因此 #9 的「分支/重做」在 child 上对 **child 自己跑过的轮次**可以再次执行。

**不能依赖**

- 不能依赖 fork 继承 checkpoint；也不能在 child 里 rewind **继承前缀**的轮次（原始 uuid 与重映射后的
  uuid 都返回 `No file checkpoint found for this message.`）。
- 不能依赖 `enableFileCheckpointing` 跨 `query()` 持久化：每次 resume/新建 runtime 都必须显式传；
  不传时 `rewindFiles` 返回 `File rewinding is not enabled.`。
- 不能把 rewind 理解成“重放该轮修改”：它是**回到该轮 user message 之前**（撤销该轮对文件的修改）。
- `sessionStore` 与 `enableFileCheckpointing` 不兼容（SDK 直接抛错），不能走 store 路径绕过。

**需要兜底**

- host/画布账本必须记录每个 turn 的 **checkpoint owner**（属于当前 session，还是 fork 前缀）。child 中
  的继承轮次禁用「重做」，只保留「分支」；错误原因用 `inherited-no-checkpoint`（`anchor-missing` /
  `rewind-unavailable` 的特化），并可引导用户回到拥有 checkpoint 的祖先会话。
- 每次启动/恢复 child runtime 都显式传 `enableFileCheckpointing: true`。
- 共享 cwd 的外部修改仍不检测（#8 F2）；child 自建 checkpoint 不改变这条。

## 事实表

| # | 问题 | 结论 | 证据等级 | 来源 |
| --- | --- | --- | --- | --- |
| Q1 | `forkSession()` 是否复制 file-history？ | **否。** fork 后 `file-history/<child-id>/` 为 `null`（目录不存在）；child transcript 无 `file-history-*` 行；`rewindFiles` 对原 uuid 和 remapped uuid 都返回 `canRewind:false / No file checkpoint found for this message.` | 运行时 + 代码 | `evidence/01-standalone-fork-newturn.json`（`fork`、`rewind_dry_run`）；`sdk.d.ts` 的 `forkSession` 注释；`sdk.mjs` 的 `IG()` |
| Q2 | child 的新 turn 在 `enableFileCheckpointing:true` 下是否自建 checkpoint？路径/消息 id？ | **是。** 新 turn 编辑 `f.txt` 后出现 `~/.claude/file-history/<child-id>/9e9aee22fc574756@v1`（3 字节 = `two`，即编辑前内容）；transcript 的 `file-history-snapshot.messageId` = 新 turn 的 user uuid；`file-history-delta.snapshotMessageId` 也指向该 user uuid，`trackingPath: f.txt` | 运行时 | `evidence/01-checkpoint-internals.txt`；`evidence/01-standalone-fork-newturn.json`（`child_new_turn`） |
| Q3 | child 内 dry-run / 真实 rewind 新 turn？ | **可以。** dryRun：`{canRewind:true, filesChanged:[".../f.txt"], insertions:1, deletions:1}`；真实 rewind：`{canRewind:true, skippedLinks:0}`，`f.txt` 从 `three` 恢复为 `two` | 运行时 | `evidence/01-standalone-fork-newturn.json`（`rewind_dry_run`、`rewind_real_new_turn`） |
| Q4 | 是否存在 `Options.forkSession` 之外“只给新轮次建 checkpoint、不复制继承快照”的 fork 方式？ | **standalone `forkSession()` 本身就是。** 公开 fork 面只有两个：standalone `forkSession()`（不复制）与 `Options.forkSession` + `resume`（复制）；`resumeSessionAt` 不带 `forkSession` 是同一 session id 的原地截断，不是新 child；`sessionStore` + checkpointing 直接报错。没有“只复制新轮次/不复制继承快照”的额外开关，也不需要 | 代码 + 既有运行时 | `sdk.d.ts` 的导出/选项注释；`sdk.mjs` 的 fork 实现与 sessionStore 报错；#8 spike `01c` |
| Q5 | child 不能 rewind 新 turn 时，#9 的“分支/重做”还能否在 child 上再次重做？UI 如何降级？ | **能，对新轮次能；对继承前缀不能。** 实测 child 的第二轮（`f.txt` = `four`）dryRun/真实 rewind 都 `canRewind:true`，恢复到 `two`。继承前缀轮次（含 remapped uuid）不可 rewind | 运行时 + 设计推断 | `evidence/01-standalone-fork-newturn.json`（`child_second_rewind`、`rewind_dry_run`）；#9 Resolution |

### checkpoint 的锚点细节

- 目录：`~/.claude/file-history/<session-id>/`；文件名 `<内容哈希>@v<N>`，每个 session 目录的版本号
  从 `v1` 起算（源会话同一文件是 `@v2`，child 是 `@v1`）。
- transcript 行：
  - `file-history-snapshot` 的 `messageId` = 该轮 **user message uuid**；
  - `file-history-delta` 的 `messageId` = 执行 Write/Edit 的 **assistant 消息 uuid**，
    `snapshotMessageId` = 该轮 user uuid。
  - `rewindFiles(userMessageId)` 命中的是 snapshot 的 `messageId`。
- 备份内容是**修改前**的文件字节；所以 rewind 到某轮 = 恢复该轮开始前的文件状态。

## 机制边界与对 #9 的影响

### fork 后的 checkpoint 归属

| 轮次 | child 内可 rewind？ | #9「重做」 | #9「分支」 |
| --- | --- | --- | --- |
| 继承前缀（fork 切点之前） | 否（`No file checkpoint found`） | 不可用；禁用并显示 `inherited-no-checkpoint` | 可用（fork 不需要 checkpoint） |
| child 自己运行的新轮次 | 是 | 可用；实测可重复 | 可用 |

- 如果 child fork 后还没跑过任何新轮次，整个 child 没有 file-history 目录，所有 rewind 都不可用。
- child 自己重做某个新轮次时，流程不变：`previewRewind(child, N)` → fork child at N−1 → `applyRewind(child, N)`。
  新产生的 grandchild 同样只继承对话前缀、没有 checkpoint；**每一代的继承前缀都不可 rewind，只有该代
  自己跑过的轮次可 rewind**。
- 这不要求按 session 降级整个能力；只需按 turn 区分 checkpoint owner。

### UI 降级（#9 / #10）

- 细化 #9 的 `canRewind:false` 原因映射：child 中的继承前缀轮次 → `inherited-no-checkpoint`，
  文案说明“该轮来自 fork 前缀，文件回退需回到源会话”；「重做」禁用，「分支」保留。
- 数据模型：每个 turn 除 `userMessageUuid` 外，记录 `checkpointOwnerSessionId`（或等价的
  `nativeToSession: boolean` + `forkGeneration`）。画布仍只存 `sessionId`/`turnId` 与展示标记，
  不把 provider id/锚点搬进画布（#5/#6/#10 不变）。
- 无需把“child 新轮次可再次 redo”降级为 capability flag；它在 0.3.335 上成立。需要兜底的只是
  “继承前缀轮次的 redo”。

## 复现

### 布局与安装

```bash
mkdir -p /tmp/tdag-fork-rewind/{scripts,home,work,out}
cd /tmp/tdag-fork-rewind
npm init -y
npm install --omit=optional --no-audit --no-fund @anthropic-ai/claude-agent-sdk@0.3.335
# 脚本通过 pathToClaudeCodeExecutable 使用本机 claude 2.1.335；
# 若本机没有，安装可选原生包或把 CLAUDE_BIN 指向同版本 CLI。
cp <repo>/docs/research/standalone-fork-rewind/scripts/*.mjs scripts/
```

### 运行

```bash
cd /tmp/tdag-fork-rewind
HOME=/tmp/tdag-fork-rewind/home \
  CLAUDE_BIN=/path/to/claude-2.1.335 \
  node scripts/01-standalone-fork-newturn.mjs
```

脚本会依次：

1. 源会话两个 checkpoint 轮次：Write `f.txt=one`，Edit 为 `two`；关闭。
2. `forkSession(sourceId, {dir})`，记录 child 的 file-history（应为 null）与 transcript。
3. resume child，`enableFileCheckpointing:true`，新轮次 Edit 为 `three`。
4. 对继承 uuid、remapped uuid、新轮次 uuid 分别 dry-run；对新轮次真实 rewind（应回到 `two`）。
5. 再发一轮 Edit 为 `four`，再次 dry-run + 真实 rewind（应回到 `two`）。
6. 对照：child 以 `enableFileCheckpointing:false` resume，dry-run 应返回
   `File rewinding is not enabled.`。

### 产物

| 文件 | 内容 |
| --- | --- |
| `scripts/01-standalone-fork-newturn.mjs` | 复现脚本 |
| `evidence/01-run.txt` | 完整 stdout |
| `evidence/01-standalone-fork-newturn.json` | 结构化事实（session id、uuid、文件内容、file-history 树、transcript 摘要、各次 rewind 结果） |
| `evidence/01-checkpoint-internals.txt` | child checkpoint 目录、备份字节、`file-history-snapshot`/`delta` 原始行 |

## 未验证 / 仅推断

- CLI 二进制内部“懒创建 file-history”的精确代码路径不在 JS bundle 中；Q2/Q3 是**运行时**结论，
  不是逐行读 CLI 源码得出的。
- 新轮次**不修改任何文件**时 dry-run 的返回形态（是否 `canRewind:true` 且 `filesChanged` 为空）未测。
- 新建文件/删除文件的 child 新轮次边界沿用 #8 的源会话结论（`06`），本 ticket 未重复测。
- NotebookEdit、子 agent 编辑是否进入 checkpoint 仍未实测（#8 的未验证项不变）。
- `Options.forkSession` 复制 checkpoint 的精确集合与时序沿用 #8 `01c`，本 ticket 未重测。
- 并发 child 轮次/多 writer 未测；本实验单写者。

## 对下游 ticket 的一句话约束

- **#9**：standalone fork 的 child 自建新轮次 checkpoint 成立；「重做」在 child 上仅对 child-native
  轮次可用，继承前缀轮次只能「分支」。ADR 0004 的 `forkCopiesFileHistory:false` 不需要改。
- **#10**：turn 账本增加 checkpoint owner（或 `nativeToSession`），用于禁用继承轮次的 redo；
  存储模型其余不变。
