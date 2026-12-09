// The canvas half of the same-session branch return (#47, ADR 0008).
//
// A semantic cycle has exactly one exit: dispatch the branch as a subagent.
// This module owns the pieces that must not drift from the host contract:
//
//   - the read-only canvas tool name the subagent uses to load the branch;
//   - the dispatch instruction template. Its four semantics are mandatory
//     even when a person edits the copy: the branch reference, the read-only
//     canvas tool, zero-context start, and no recursive Agent tool. Only the
//     wording is localizable;
//   - the 30-minute default the Agent card counts against;
//   - the disclosure that subagent file edits sit outside redo/file rewind.
//
// The module is pure (no React, no i18n store) so the client tests can import
// it directly under Node.

import {
  isActiveSubagentStatus,
  type SubagentRun,
  type SubagentRunStatus,
} from './contract';

export const SUBAGENT_TIMEOUT_MS = 30 * 60 * 1000;

/** The read-only canvas tool the subagent calls. It takes the branch node id
 *  and returns the branch payload; the dispatch turn never carries the
 *  payload itself. */
export const CANVAS_BRANCH_TOOL = 'get_canvas_branch';

export type SubagentLang = 'en' | 'zh';

export interface DispatchInstructionInput {
  /** The target `sourceBranchNodeId`; the only reference the turn carries. */
  sourceBranchNodeId: string;
  /** Optional human label for the branch; it never replaces the node id. */
  branchLabel?: string;
  lang?: SubagentLang;
}

/**
 * Build the pre-filled dispatch turn. The instruction names the branch and
 * the read-only tool, states the zero-context start, and disables the Agent
 * tool; those four are the contract, not decoration. A retry gets a fresh
 * instruction and a new dispatch turn.
 */
export function buildDispatchInstruction({
  sourceBranchNodeId,
  branchLabel,
  lang = 'en',
}: DispatchInstructionInput): string {
  const label = branchLabel?.trim();
  const named = label && label !== sourceBranchNodeId
    ? `${sourceBranchNodeId} (${label})`
    : sourceBranchNodeId;

  if (lang === 'zh') {
    return [
      `用 Agent 工具为画布分支 ${named} 在本轮运行一个子代理。`,
      '',
      '把下面的定义交给子代理：',
      `- 分支引用：sourceBranchNodeId = ${sourceBranchNodeId}。派发轮只携带这个引用，不携带分支内容。`,
      `- 读取方式：子代理使用只读画布工具 \`${CANVAS_BRANCH_TOOL}\` 读取该分支的负载；画布是只读的，不要写入或修改画布。`,
      '- 运行上下文：子代理以零上下文开始，不继承会话历史、系统提示、角色或此前的轮次。',
      '- 递归：子代理的 Agent 工具已禁用；不要再派发子代理，也不要尝试自我调用。',
      '- 结果：在本次派发轮中直接给出结果；结果就是派发轮的原生 tool_result，不创建新的画布节点，也不回到源分支。',
    ].join('\n');
  }

  return [
    `Use the Agent tool to run a subagent against canvas branch ${named} in this turn.`,
    '',
    'Give the subagent this definition:',
    `- Branch reference: sourceBranchNodeId = ${sourceBranchNodeId}. The dispatch turn carries that reference only, never the branch payload.`,
    `- Read the branch with the read-only canvas tool \`${CANVAS_BRANCH_TOOL}\`. The subagent's canvas access is read-only; do not write to the canvas.`,
    '- Start with zero context. Do not assume any session history, system prompt, role, or earlier turns.',
    "- The subagent's Agent tool is disabled: it must not spawn another subagent or call itself recursively.",
    '- Report the result in this dispatch turn. The result is the turn\'s native tool result; do not create a result node or a return edge to the source.',
  ].join('\n');
}

/** The disclosure the Agent card always shows (ADR 0008): a subagent's file
 *  edits are outside the canvas's redo/file-rewind account. */
export function subagentDisclosure(lang: SubagentLang = 'en'): string {
  return lang === 'zh'
    ? '子代理的文件修改不随 redo / file rewind 回退。'
    : 'Subagent file edits are outside the redo / file rewind scope.';
}

/** Active means the Agent card must keep its cancel control and the frame
 *  must keep the runtime held. */
export function isActiveRun(run: SubagentRun): boolean {
  return isActiveSubagentStatus(run.status);
}

/** Elapsed seconds of a run, capped at 0 for a not-yet-started record. The
 *  card counts against `SUBAGENT_TIMEOUT_MS`. */
export function subagentElapsedSeconds(run: SubagentRun, now: number = Date.now()): number {
  if (typeof run.startedAt !== 'number') return 0;
  const end = typeof run.endedAt === 'number' ? run.endedAt : now;
  return Math.max(0, Math.floor((end - run.startedAt) / 1000));
}

/** The status order is the closed vocabulary; the card switches on it. */
export const SUBAGENT_STATUSES: readonly SubagentRunStatus[] = [
  'running',
  'approval',
  'completed',
  'empty',
  'failed',
  'permission',
  'cancelled',
  'timeout',
  'interrupted',
];

/** A durable start time; a record without one is older than every record
 *  that has one, never "now". */
const startedAtOf = (run: SubagentRun): number => (
  typeof run.startedAt === 'number' && Number.isFinite(run.startedAt)
    ? run.startedAt
    : Number.NEGATIVE_INFINITY
);

/** Newest-first order. Equal start times fall back to the run id, descending,
 *  so a projection never depends on the host's list order or on chance. */
export function compareSubagentRunsNewestFirst(left: SubagentRun, right: SubagentRun): number {
  const leftTime = startedAtOf(left);
  const rightTime = startedAtOf(right);
  // Compare, never subtract: two undated records would subtract to NaN and
  // skip the run-id tie-break.
  if (leftTime !== rightTime) return rightTime > leftTime ? 1 : -1;
  return right.runId.localeCompare(left.runId);
}

export function sortSubagentRuns(runs: readonly SubagentRun[]): SubagentRun[] {
  return [...runs].sort(compareSubagentRunsNewestFirst);
}

/** Every run a source branch spawned, newest-first. The host ledger is the
 *  only source; the canvas stores no list, current id or count (#48). */
export function subagentRunsForSource(
  runs: readonly SubagentRun[],
  sourceBranchNodeId: string,
): SubagentRun[] {
  return sortSubagentRuns(runs.filter((run) => run.sourceBranchNodeId === sourceBranchNodeId));
}

/**
 * The run the badge names (#48). An active run wins over a settled one:
 * an approval wins over any other active run, otherwise the newest active
 * run. With no active run the newest terminal record is the current one.
 */
export function currentSubagentRun(runs: readonly SubagentRun[]): SubagentRun | null {
  if (runs.length === 0) return null;
  const active = runs.filter(isActiveRun);
  if (active.length > 0) {
    const approvals = active.filter((run) => run.status === 'approval');
    return sortSubagentRuns(approvals.length > 0 ? approvals : active)[0];
  }
  return sortSubagentRuns(runs)[0];
}

/** The `×N` suffix; a single run has none. */
export function subagentRunCountSuffix(total: number): string {
  return total > 1 ? `×${total}` : '';
}

/** One source branch's badge, derived from its runs. It carries the whole
 *  newest-first list so the run record can render the same projection. */
export interface SubagentBadgeProjection {
  sourceBranchNodeId: string;
  runs: SubagentRun[];
  current: SubagentRun;
  total: number;
  /** The newest start across the runs, for the tooltip. */
  latestStartedAt: number | null;
}

/** `undefined` when the branch has no run: no badge is drawn at all. */
export function subagentBadgeFor(
  sourceBranchNodeId: string,
  runs: readonly SubagentRun[],
): SubagentBadgeProjection | undefined {
  const ordered = subagentRunsForSource(runs, sourceBranchNodeId);
  const current = currentSubagentRun(ordered);
  if (!current) return undefined;
  const times = ordered
    .map(startedAtOf)
    .filter((time) => Number.isFinite(time));
  return {
    sourceBranchNodeId,
    runs: ordered,
    current,
    total: ordered.length,
    latestStartedAt: times.length > 0 ? Math.max(...times) : null,
  };
}

/** The provider's usage blob as one readable line; absent fields are left
 *  out rather than shown as "undefined". */
export function subagentUsageText(usage: Record<string, unknown> | null): string | undefined {
  if (!usage) return undefined;
  const entries = Object.entries(usage)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`);
  return entries.length > 0 ? entries.join(' · ') : undefined;
}
