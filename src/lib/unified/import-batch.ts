// The import dialog's batch order and cancel semantics (#41).
//
// Importing a session with its upstream is a sequence of independent
// takeovers: each provider session becomes its own DSH session. Nothing here
// talks to the host; the caller supplies one already-bound `run` per step and
// a `shouldStop` predicate.
//
// Cancellation stops launching the next step; the step already in flight runs
// to completion (ADR 0003: an interrupted import is forward-recoverable, never
// rolled back). The outcome names the steps that did not start so the dialog
// can call them recoverable.

import type { ExternalSessionEntry } from './contract';

export interface ImportBatchStep<T> {
  id: string;
  run: () => Promise<T>;
}

export interface ImportBatchOutcome<T> {
  completed: Array<{ id: string; result: T }>;
  /** True when the stop predicate fired before a step could start. */
  stopped: boolean;
  /** The first step that rejected; the later steps were not started. */
  failure: { id: string; error: unknown } | null;
  /** Steps that were never started (stopped or after a failure). */
  skipped: string[];
}

export async function runImportBatch<T>(
  steps: readonly ImportBatchStep<T>[],
  options: {
    shouldStop?: () => boolean;
    onStepStart?: (step: ImportBatchStep<T>, index: number, total: number) => void;
    onStepDone?: (step: ImportBatchStep<T>, result: T, done: number, total: number) => void;
  } = {},
): Promise<ImportBatchOutcome<T>> {
  const completed: Array<{ id: string; result: T }> = [];
  for (const [index, step] of steps.entries()) {
    if (options.shouldStop?.()) {
      return { completed, stopped: true, failure: null, skipped: steps.slice(index).map((item) => item.id) };
    }
    options.onStepStart?.(step, index, steps.length);
    try {
      const result = await step.run();
      completed.push({ id: step.id, result });
      options.onStepDone?.(step, result, completed.length, steps.length);
    } catch (error) {
      return {
        completed,
        stopped: false,
        failure: { id: step.id, error },
        skipped: steps.slice(index + 1).map((item) => item.id),
      };
    }
  }
  return { completed, stopped: false, failure: null, skipped: [] };
}

export interface ImportBatchPlanStep {
  id: string;
  /** `upstream` steps are seeded silently; the target gets the frame. */
  kind: 'upstream' | 'target';
  /** The workspace the host should validate for this step. */
  cwd: string | null;
  /** Resuming an interrupted import keeps its generation; a fresh one is 0. */
  generation: number;
}

/**
 * Order the takeovers: ancestors root-first, then the target.
 *
 * A ready-imported ancestor is already in DSH and is the recursion boundary,
 * so it is not imported again. A recoverable ancestor (reserved/created/
 * attached) is included so the batch resumes it. Duplicate ids are dropped,
 * and the target is always last even if it also appears upstream.
 */
export function planImportBatch(input: {
  target: string;
  upstream?: readonly ExternalSessionEntry[] | null;
  includeUpstream?: boolean;
  cwd: string;
  /** The target's existing generation, when the scan saw a recoverable import. */
  targetGeneration?: number | null;
}): ImportBatchPlanStep[] {
  const steps: ImportBatchPlanStep[] = [];
  const seen = new Set<string>();
  const target = input.target.trim();
  const generationOf = (value: number | null | undefined): number =>
    (Number.isInteger(value) ? value as number : 0);
  if (input.includeUpstream) {
    for (const entry of input.upstream ?? []) {
      const id = entry.providerSessionId;
      if (id === target || seen.has(id)) continue;
      if (entry.importState === 'ready' && entry.importedSessionId) continue;
      seen.add(id);
      steps.push({
        id,
        kind: 'upstream',
        cwd: entry.cwd ?? (input.cwd || null),
        generation: generationOf(entry.generation),
      });
    }
  }
  if (target) {
    steps.push({
      id: target,
      kind: 'target',
      cwd: input.cwd || null,
      generation: generationOf(input.targetGeneration),
    });
  }
  return steps;
}
