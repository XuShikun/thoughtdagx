// The turn-detail and map view models (#46).
//
// One turn reads two ways, and this module owns both pure values:
//
//   - the A timeline the detail panel shows by default: question, thinking,
//     tools, the plan-mode plan, the answer, the read-only approval record and
//     the compaction that belongs to the turn;
//   - the map-tier summary card: question, a short answer, the tool/file
//     footprint, reported token/cost facts and the approval reminder.
//
// The map is deliberately narrower. Thinking and tool output are detail
// content; they never travel into the map model, so a zoomed-out card cannot
// leak reasoning or a wall of shell output.
//
// The approval is data, not a command surface. A timeline entry names the one
// answer entry (`answerIn: 'session'`) and carries no answer callback: the
// person answers in the DSH session composer (#46).

import type { ApprovalRequest, CompactionRecord, ToolRecord, TurnTokenUsage } from './contract';

/** A tool result with more lines than this (or more characters than the size
 *  cap) starts collapsed and gets inline search. */
export const LONG_OUTPUT_LINES = 12;
export const LONG_OUTPUT_CHARS = 1200;

/** The map's answer summary length. The full answer stays in the detail. */
export const MAP_ANSWER_CHARS = 220;

export interface TimelineThinkingEntry {
  kind: 'thinking';
  text: string;
  defaultCollapsed: true;
  collapsible: true;
}

export interface TimelineQuestionEntry {
  kind: 'question';
  text: string;
}

export interface TimelineAnswerEntry {
  kind: 'answer';
  text: string;
}

export interface TimelineToolEntry {
  kind: 'tool';
  id: string;
  name: string;
  status: string;
  inputText?: string;
  outputText?: string;
  isError: boolean;
  /** Over the line/size cap: the card starts collapsed. */
  long: boolean;
  lineCount: number;
  /** Long output gets the inline search and hit count. Copying is offered for
   *  every output, long or not. */
  searchable: boolean;
}

export interface TimelinePlanEntry {
  kind: 'plan';
  text: string;
  defaultCollapsed: false;
}

export interface TimelineApprovalEntry {
  kind: 'approval';
  request: ApprovalRequest;
  pending: boolean;
  /** The only answer entry is the DSH session composer. */
  answerIn: 'session';
}

export interface TimelineCompactionEntry {
  kind: 'compaction';
  compactionId: string;
  turnId: string | null;
  trigger: 'manual' | 'auto';
  outcome: 'completed' | 'failed' | 'cancelled';
  beforeTokens?: number;
  afterTokens?: number;
  droppedTokens?: number;
  error?: string;
  betweenTurns: boolean;
}

export type TurnTimelineEntry =
  | TimelineQuestionEntry
  | TimelineThinkingEntry
  | TimelineAnswerEntry
  | TimelineToolEntry
  | TimelinePlanEntry
  | TimelineApprovalEntry
  | TimelineCompactionEntry;

/** A compaction record in the shapes the usage layer and the contract both
 *  hand over; the timeline only needs the display facts. */
export interface TimelineCompactionInput {
  compactionId: string;
  turnId: string | null;
  trigger: string;
  outcome: 'completed' | 'failed' | 'cancelled';
  beforeTokens?: number;
  afterTokens?: number;
  droppedTokens?: number;
  error?: string;
}

export interface TurnTimelineInput {
  question?: string;
  thinking?: string;
  answer?: string;
  tools?: readonly ToolRecord[];
  approval?: ApprovalRequest;
  compactions?: readonly CompactionRecord[];
}

export interface TurnMapSummary {
  question?: string;
  answer?: string;
  tools: string[];
  files: string[];
  tokens?: number;
  costUsd?: number;
  hasApproval: boolean;
  approvalPending: boolean;
}

/** The plan-mode submission tool. Only this one carries the plan the person
 *  approved; todo-list tools (`update_plan`, `TodoWrite`) stay ordinary chips
 *  and do not become a Plan block (#46). */
const PLAN_TOOLS = new Set([
  'exitplanmode',
  'exit_plan_mode',
]);

const FILE_KEYS = new Set([
  'file_path',
  'filePath',
  'path',
  'notebook_path',
  'notebookPath',
]);

const decodeText = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return undefined;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
};

const inputTextOf = (tool: ToolRecord): string | undefined => {
  if (tool.input === undefined) return undefined;
  return decodeText(tool.input);
};

/** The exact output text. `result` is already text on the DSH path; other
 *  providers may hand back a structure, which is shown as pretty JSON. */
export const toolOutputText = (tool: ToolRecord): string | undefined =>
  decodeText(tool.result);

export function lineCount(text: string | undefined): number {
  if (!text) return 0;
  return text.split('\n').length;
}

export function isLongToolOutput(text: string | undefined): boolean {
  if (!text) return false;
  return lineCount(text) > LONG_OUTPUT_LINES || text.length > LONG_OUTPUT_CHARS;
}

/** How many times `query` occurs in `text`, case-insensitively. An empty or
 *  whitespace-only query counts zero; the inline search shows the count while
 *  the person types. */
export function countMatches(text: string, query: string): number {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const haystack = text.toLowerCase();
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

const planStepText = (item: unknown): string | undefined => {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return undefined;
  const record = item as Record<string, unknown>;
  const body = record.step ?? record.title ?? record.content ?? record.text ?? record.description;
  if (typeof body !== 'string' || !body) return undefined;
  const status = typeof record.status === 'string' && record.status ? `[${record.status}] ` : '';
  return `${status}${body}`;
};

/** The plan text under a tool input, in the shapes DSH's plan tools use. */
export function planFromInput(input: unknown): string | undefined {
  if (typeof input === 'string') return input.trim() || undefined;
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  const plan = record.plan ?? record.steps ?? record.items ?? record.todos;
  if (typeof plan === 'string') return plan.trim() || undefined;
  if (Array.isArray(plan)) {
    const lines = plan.map(planStepText).filter((line): line is string => line !== undefined);
    return lines.length > 0 ? lines.join('\n') : undefined;
  }
  return undefined;
}

/** The plan a turn's tools carry, if any. The last plan-producing call wins:
 *  a later `update_plan` is the current plan. */
export function planOfTools(tools: readonly ToolRecord[] | undefined): string | undefined {
  let plan: string | undefined;
  for (const tool of tools ?? []) {
    if (!PLAN_TOOLS.has(tool.name.toLowerCase())) continue;
    const text = planFromInput(tool.input);
    if (text) plan = text;
  }
  return plan;
}

const isPlanTool = (tool: ToolRecord): boolean =>
  PLAN_TOOLS.has(tool.name.toLowerCase()) && planFromInput(tool.input) !== undefined;

/** The reading order of one turn. The plan sits between activity and the
 *  answer; the approval record is last but for the compaction. */
export function buildTurnTimeline(
  turn: TurnTimelineInput,
  compactions: readonly TimelineCompactionInput[] = [],
): TurnTimelineEntry[] {
  const entries: TurnTimelineEntry[] = [];
  if (turn.question) entries.push({ kind: 'question', text: turn.question });
  if (turn.thinking) {
    entries.push({ kind: 'thinking', text: turn.thinking, defaultCollapsed: true, collapsible: true });
  }

  for (const tool of turn.tools ?? []) {
    if (isPlanTool(tool)) continue;
    const outputText = toolOutputText(tool);
    const long = isLongToolOutput(outputText);
    entries.push({
      kind: 'tool',
      id: tool.id,
      name: tool.name,
      status: tool.status ?? 'running',
      ...(inputTextOf(tool) !== undefined ? { inputText: inputTextOf(tool) } : {}),
      ...(outputText !== undefined ? { outputText } : {}),
      isError: tool.isError === true || tool.status === 'failed',
      long,
      lineCount: lineCount(outputText),
      searchable: long,
    });
  }

  const plan = planOfTools(turn.tools);
  if (plan) entries.push({ kind: 'plan', text: plan, defaultCollapsed: false });

  if (turn.answer) entries.push({ kind: 'answer', text: turn.answer });

  if (turn.approval) {
    entries.push({
      kind: 'approval',
      request: turn.approval,
      pending: turn.approval.decision === undefined,
      answerIn: 'session',
    });
  }

  for (const record of compactions) {
    entries.push({
      kind: 'compaction',
      compactionId: record.compactionId,
      turnId: record.turnId,
      trigger: record.trigger === 'manual' ? 'manual' : 'auto',
      outcome: record.outcome,
      ...(record.beforeTokens !== undefined ? { beforeTokens: record.beforeTokens } : {}),
      ...(record.afterTokens !== undefined ? { afterTokens: record.afterTokens } : {}),
      ...(record.droppedTokens !== undefined ? { droppedTokens: record.droppedTokens } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      betweenTurns: record.turnId === null,
    });
  }

  return entries;
}

const truncated = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit)}…` : text;

const filePathsOf = (tool: ToolRecord): string[] => {
  if (!tool.input || typeof tool.input !== 'object') return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(tool.input as Record<string, unknown>)) {
    if (!FILE_KEYS.has(key)) continue;
    if (typeof value === 'string' && value) out.push(value);
  }
  return out;
};

/** The map-tier card: only durable, display-safe facts. Thinking and output
 *  text are excluded by construction. */
export function turnMapSummary(turn: {
  question?: string;
  answer?: string;
  tools?: readonly ToolRecord[];
  usage?: TurnTokenUsage;
  approval?: ApprovalRequest;
}): TurnMapSummary {
  const tools: string[] = [];
  const files: string[] = [];
  for (const tool of turn.tools ?? []) {
    if (!tools.includes(tool.name)) tools.push(tool.name);
    for (const file of filePathsOf(tool)) {
      if (!files.includes(file)) files.push(file);
    }
  }
  const usage = turn.usage;
  const approval = turn.approval;
  return {
    ...(turn.question ? { question: turn.question } : {}),
    ...(turn.answer ? { answer: truncated(turn.answer, MAP_ANSWER_CHARS) } : {}),
    tools,
    files,
    ...(typeof usage?.totalTokens === 'number' ? { tokens: usage.totalTokens } : {}),
    ...(typeof usage?.costUsd === 'number' ? { costUsd: usage.costUsd } : {}),
    hasApproval: approval !== undefined,
    approvalPending: approval !== undefined && approval.decision === undefined,
  };
}
