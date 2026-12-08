// What the canvas may show about usage and compaction (ADR 0009, #45).
//
// This module is pure and provider-agnostic: the host maps provider events into
// the contract's `TurnTokenUsage` / `CompactionRecord`, and these functions
// decide what a frame header or a turn detail is allowed to say. The rules:
//
//   - only provider-reported numbers are displayed; a missing field is
//     unreported, never zero and never derived from other fields;
//   - the header reads the latest COMPLETED turn only, so failed, interrupted
//     and running usage never leaks into it;
//   - the header's footprint is `uncachedInput + cacheRead + cacheWrite`, not a
//     context-window percentage and not a whole-session accumulation;
//   - compaction is a first-class record; the header shows the latest
//     COMPLETED one, and a between-turn record (`turnId: null`) is attached to
//     the next turn's detail instead of becoming a node;
//   - `shadowedTokenCount` is a harness estimate, so it is not part of the
//     display record and can never become `droppedTokens`.
//
// Density is a display preference (DSH's `performanceUsage`): it changes how
// many rows are shown, never which numbers exist.

import type {
  CompactionRecord,
  SessionCapabilities,
  TurnTokenUsage,
  TurnUsageRoute,
} from './contract';

export type UsageDensity = 'compact' | 'detailed';

/** DSH's `performanceUsage` value; anything else keeps its detailed default. */
export function usageDensityOf(value: unknown): UsageDensity {
  return value === 'compact' ? 'compact' : 'detailed';
}

export type UsageBucketKey =
  | 'uncachedInput'
  | 'cacheRead'
  | 'cacheWrite'
  | 'output'
  | 'reasoning';

export interface UsageBucket {
  key: UsageBucketKey;
  /** Absent means the provider did not report this bucket for this turn. */
  tokens?: number;
}

/** A turn's provider-exact usage, shaped for display. */
export interface UsageDisplay {
  totalTokens?: number;
  costUsd?: number;
  routes: readonly TurnUsageRoute[];
  buckets: UsageBucket[];
}

export interface TurnUsageDisplay {
  /** Whether the provider declares that it can report turn usage. */
  supported: boolean;
  /** Whether this particular turn carried a usage record. */
  reported: boolean;
  usage?: UsageDisplay;
}

export interface FrameUsageHeader {
  supported: boolean;
  hasCompletedTurn: boolean;
  /** The turn whose footprint is shown. */
  turnId?: string;
  /** `uncachedInput + cacheRead + cacheWrite`, when the turn reported any. */
  footprint?: number;
  /** Supported, a completed turn exists, but it reported no usage. */
  unreported: boolean;
}

export type UsageRowKey = 'total' | UsageBucketKey | 'cost';

export interface UsageRow {
  key: UsageRowKey;
  /** Absent means unreported; the UI renders the "unreported" label. */
  tokens?: number;
  costUsd?: number;
}

/** The exact provider report, copied field by field. Nothing is derived: a
 *  missing `totalTokens` stays missing rather than being summed here. */
function usageDisplay(usage: TurnTokenUsage): UsageDisplay {
  return {
    totalTokens: numberOrUndefined(usage.totalTokens),
    costUsd: numberOrUndefined(usage.costUsd),
    routes: Array.isArray(usage.routes) ? [...usage.routes] : [],
    buckets: [
      { key: 'uncachedInput', tokens: numberOrUndefined(usage.uncachedInputTokens) },
      { key: 'cacheRead', tokens: numberOrUndefined(usage.cacheReadTokens) },
      { key: 'cacheWrite', tokens: numberOrUndefined(usage.cacheWriteTokens) },
      { key: 'output', tokens: numberOrUndefined(usage.outputTokens) },
      { key: 'reasoning', tokens: numberOrUndefined(usage.reasoningTokens) },
    ],
  };
}

/** DSH's context footprint: the three disjoint prompt-side buckets. An
 *  unreported cache bucket contributes nothing (the host's display convention
 *  treats it as 0), but a report with no prompt-side bucket has no footprint
 *  at all — it is never shown as a fabricated 0. */
export function contextFootprint(usage?: TurnTokenUsage): number | undefined {
  if (!usage) return undefined;
  const parts = [
    numberOrUndefined(usage.uncachedInputTokens),
    numberOrUndefined(usage.cacheReadTokens),
    numberOrUndefined(usage.cacheWriteTokens),
  ].filter((value): value is number => value !== undefined);
  if (parts.length === 0) return undefined;
  return parts.reduce((sum, value) => sum + value, 0);
}

export function turnUsageDisplay(
  usage: TurnTokenUsage | undefined,
  capabilities: SessionCapabilities,
): TurnUsageDisplay {
  const supported = capabilities.turnUsage === true;
  if (!supported) return { supported: false, reported: false };
  if (!usage) return { supported: true, reported: false };
  return { supported: true, reported: true, usage: usageDisplay(usage) };
}

/** Compact keeps the total and the optional cost; detailed adds the exact
 *  buckets. Rows with no number stay in the list as unreported fields. */
export function usageRows(usage: UsageDisplay, density: UsageDensity): UsageRow[] {
  const total: UsageRow = { key: 'total', tokens: usage.totalTokens };
  const cost: UsageRow[] = usage.costUsd === undefined
    ? []
    : [{ key: 'cost', costUsd: usage.costUsd }];
  if (density === 'compact') return [total, ...cost];
  return [total, ...usage.buckets.map((bucket) => ({ key: bucket.key, tokens: bucket.tokens })), ...cost];
}

interface UsageTurn {
  turnId: string;
  index: number;
  status: string;
  usage?: TurnTokenUsage;
}

/** The newest turn in `completed` state. Failed and interrupted turns keep
 *  their usage in the detail only. */
export function latestCompletedTurn<T extends UsageTurn>(turns: readonly T[]): T | undefined {
  let latest: T | undefined;
  for (const turn of turns) {
    if (turn.status !== 'completed') continue;
    if (!latest || turn.index >= latest.index) latest = turn;
  }
  return latest;
}

export function frameUsageHeader(
  turns: readonly UsageTurn[],
  capabilities: SessionCapabilities,
): FrameUsageHeader {
  const supported = capabilities.turnUsage === true;
  const turn = latestCompletedTurn(turns);
  if (!supported || !turn) {
    return { supported, hasCompletedTurn: turn !== undefined, unreported: false };
  }
  const footprint = contextFootprint(turn.usage);
  return {
    supported: true,
    hasCompletedTurn: true,
    turnId: turn.turnId,
    ...(footprint === undefined ? {} : { footprint }),
    unreported: footprint === undefined,
  };
}

/** The whitelisted display record. `shadowedTokenCount` (and any other host-
 *  only field) is deliberately not copied. */
export interface CompactionDisplay {
  compactionId: string;
  turnId: string | null;
  trigger: string;
  beforeTokens?: number;
  afterTokens?: number;
  droppedTokens?: number;
  outcome: CompactionRecord['outcome'];
  error?: string;
}

export interface CompactionEntry extends CompactionDisplay {
  /** This compaction happened between turns and belongs to the following
   *  turn's detail; it is never a node of its own. */
  betweenTurns: boolean;
}

function compactionDisplay(record: CompactionRecord, betweenTurns: boolean): CompactionEntry {
  return {
    compactionId: record.compactionId,
    turnId: record.turnId,
    trigger: record.trigger,
    ...(numberOrUndefined(record.beforeTokens) === undefined
      ? {}
      : { beforeTokens: record.beforeTokens }),
    ...(numberOrUndefined(record.afterTokens) === undefined
      ? {}
      : { afterTokens: record.afterTokens }),
    ...(numberOrUndefined(record.droppedTokens) === undefined
      ? {}
      : { droppedTokens: record.droppedTokens }),
    outcome: record.outcome,
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
    betweenTurns,
  };
}

/** Bounded by the record's own `seq`/array position, not by turn indexes: a
 *  compaction can arrive between two turns without either owning it. */
function latestInOrder(records: readonly CompactionRecord[]): CompactionRecord | undefined {
  let latest: CompactionRecord | undefined;
  for (const record of records) {
    if (!latest) {
      latest = record;
      continue;
    }
    const left = numberOrUndefined(latest.seq);
    const right = numberOrUndefined(record.seq);
    if (right === undefined || (left !== undefined && right < left)) continue;
    latest = record;
  }
  return latest;
}

export interface FrameCompactionHeader {
  supported: boolean;
  latest?: CompactionEntry;
}

/** Only a completed compaction earns the header chip; absence is normal. */
export function frameCompactionHeader(
  compactions: readonly CompactionRecord[],
  capabilities: SessionCapabilities,
): FrameCompactionHeader {
  const supported = capabilities.compaction === true;
  if (!supported) return { supported: false };
  const latest = latestInOrder(compactions.filter((record) => record.outcome === 'completed'));
  if (!latest) return { supported: true };
  return { supported: true, latest: compactionDisplay(latest, latest.turnId === null) };
}

/** Compactions shown in one turn's detail: its own, plus a between-turn
 *  compaction that the host anchored to this turn as the next one. */
export function compactionsForTurn(
  turnId: string,
  compactions: readonly CompactionRecord[],
): CompactionEntry[] {
  const matching = compactions.filter((record) =>
    record.turnId === turnId || (record.turnId === null && record.nextTurnId === turnId));
  const ordered = [...matching].sort((left, right) => {
    const leftSeq = numberOrUndefined(left.seq);
    const rightSeq = numberOrUndefined(right.seq);
    if (leftSeq === undefined || rightSeq === undefined) return 0;
    return leftSeq - rightSeq;
  });
  return ordered.map((record) => compactionDisplay(record, record.turnId === null));
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
