import { useEffect, useState } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  CircleX,
  RotateCcw,
} from 'lucide-react';
import type { SubagentRun } from '../../lib/unified/contract';
import {
  isActiveRun,
  subagentDisclosure,
  subagentElapsedSeconds,
  subagentUsageText,
} from '../../lib/unified/subagent';
import { useI18n, useT } from '../../i18n';
import { SUBAGENT_STATUS_META } from './subagent-status';

// The Agent card on a dispatch turn (#47, ADR 0008). One card per run; the
// dispatch turn is the anchor, so a retry is a new turn with a new card. The
// card is read-only except for cancel: approvals are answered in the session
// composer, and the result is the provider's native `tool_result`. The card
// collapses to its header without dropping the record, so a long transcript
// can fold a settled run away and still keep its status visible.

/** Minutes and seconds since the run started; the host owns the timeout, so
 *  the card shows elapsed time only and never implies a fixed deadline. */
function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

interface RunCardProps {
  run: SubagentRun;
  onCancel?: (runId: string) => void;
  /** Retry belongs to the card only: a list row never offers it (#48). */
  onRetry?: (runId: string) => void;
  /** The session can take a new turn and the source branch still exists;
   *  absent means the caller did not gate it. */
  canRetry?: boolean;
  /** A badge/run-record click asked to reveal this run; the token is what
   *  re-expands a card the person collapsed. */
  focusRunId?: string;
  focusToken?: number;
}

function RunCard({ run, onCancel, onRetry, canRetry, focusRunId, focusToken }: RunCardProps) {
  const t = useT();
  const lang = useI18n((state) => state.lang);
  const active = isActiveRun(run);
  const { key, tone, Icon } = SUBAGENT_STATUS_META[run.status];
  const [expanded, setExpanded] = useState(true);
  // The elapsed readout is the only live part; it stops as soon as the run
  // settles so a finished card never keeps a timer alive.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  // A navigation from the source branch or the run record reveals the card,
  // even when the person folded it before (#48). Adjust during render rather
  // than in an effect: the first paint after the click is already expanded.
  const focusKey = focusRunId === run.runId ? focusToken : undefined;
  const [seenFocusKey, setSeenFocusKey] = useState(focusKey);
  if (focusKey !== seenFocusKey) {
    setSeenFocusKey(focusKey);
    if (focusKey !== undefined) setExpanded(true);
  }

  const usage = subagentUsageText(run.usage);
  const showResult = run.result !== null && run.result.trim() !== '';

  return (
    <div
      className="mt-1.5 rounded-lg border border-line/80 bg-surface/50 px-2 py-1.5 text-2xs"
      data-subagent-run={run.runId}
      data-subagent-status={run.status}
      data-subagent-expanded={expanded ? 'true' : 'false'}
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className="nodrag shrink-0 text-ink-faint hover:text-ink rounded flex items-center justify-center w-4 h-4 hover:bg-wash transition-colors"
          title={t(expanded ? 'session.subagent.collapse' : 'session.subagent.expand')}
          aria-label={t(expanded ? 'session.subagent.collapse' : 'session.subagent.expand')}
          aria-expanded={expanded}
          data-subagent-toggle
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((value) => !value);
          }}
        >
          {expanded ? <ChevronDown size={11} strokeWidth={2} /> : <ChevronRight size={11} strokeWidth={2} />}
        </button>
        <Bot size={11} strokeWidth={2} className="text-ink-faint shrink-0" aria-hidden />
        <span className="font-medium text-ink">{t('session.subagent.title')}</span>
        <span className={`flex items-center gap-0.5 ${tone}`}>
          <Icon size={11} strokeWidth={2} className={run.status === 'running' ? 'animate-spin' : undefined} />
          {t(key)}
        </span>
        <span className="flex-1" />
        {active && (
          <span className="font-mono text-ink-faint" data-subagent-elapsed>
            {formatElapsed(subagentElapsedSeconds(run, now))}
          </span>
        )}
        {active && onCancel && (
          <button
            type="button"
            className="nodrag text-ink-faint hover:text-red-600 w-5 h-5 rounded flex items-center justify-center hover:bg-wash transition-colors"
            title={t('session.subagent.cancel')}
            aria-label={t('session.subagent.cancel')}
            data-subagent-cancel
            onClick={(event) => {
              event.stopPropagation();
              onCancel(run.runId);
            }}
          >
            <CircleX size={11} strokeWidth={2} />
          </button>
        )}
        {!active && onRetry && canRetry !== false && (
          <button
            type="button"
            className="nodrag text-ink-faint hover:text-accent w-5 h-5 rounded flex items-center justify-center hover:bg-wash transition-colors"
            title={t('session.subagent.retry')}
            aria-label={t('session.subagent.retry')}
            data-subagent-retry
            onClick={(event) => {
              event.stopPropagation();
              onRetry(run.runId);
            }}
          >
            <RotateCcw size={11} strokeWidth={2} />
          </button>
        )}
      </div>

      {expanded && (
        <>
          {run.status === 'approval' && (
            <div className="mt-1 text-amber-700" data-subagent-approval>
              {t('session.subagent.approvalHint')}
            </div>
          )}

          {showResult && (
            <div
              className="mt-1 text-ink-muted whitespace-pre-wrap [overflow-wrap:anywhere] max-h-40 overflow-auto"
              data-subagent-result
            >
              {run.result}
            </div>
          )}
          {run.status === 'empty' && (
            <div className="mt-1 text-ink-faint">{t('session.subagent.emptyHint')}</div>
          )}

          {run.error && (
            <div className="mt-1 text-red-600 whitespace-pre-wrap [overflow-wrap:anywhere]" data-subagent-error>
              <span className="font-medium">{t('session.subagent.error')}: </span>
              {run.error}
            </div>
          )}

          {(usage || run.sidechainPath || run.toolUseId) && (
            <div className="mt-1 text-ink-faint flex flex-wrap gap-x-2 gap-y-0.5">
              {usage && (
                <span title={usage} data-subagent-usage>
                  {t('session.subagent.usage')}: {usage.length > 80 ? `${usage.slice(0, 80)}…` : usage}
                </span>
              )}
              {run.toolUseId && <span className="font-mono">tool_use {run.toolUseId}</span>}
              {run.sidechainPath && (
                <span className="font-mono truncate max-w-full" title={run.sidechainPath}>
                  {t('session.subagent.sidechain')}
                </span>
              )}
            </div>
          )}

          {/* ADR 0008's disclosure: the subagent's file edits are outside the
              canvas's redo/file-rewind account, even though the result is native. */}
          <div className="mt-1 text-ink-faint" data-subagent-disclosure>
            {subagentDisclosure(lang)}
          </div>
        </>
      )}
    </div>
  );
}

export interface AgentCardProps {
  runs: SubagentRun[];
  onCancel?: (runId: string) => void;
  onRetry?: (runId: string) => void;
  /** The per-run retry gate: read-only sessions and deleted source branches
   *  hide the action instead of letting it fail silently (#48). */
  canRetrySubagent?: (runId: string) => boolean;
  focusRunId?: string;
  focusToken?: number;
}

/** All runs on one dispatch turn. A person sees one card in the normal case;
 *  a host that retained a retry on the same turn shows both, oldest first. */
export default function AgentCard({
  runs, onCancel, onRetry, canRetrySubagent, focusRunId, focusToken,
}: AgentCardProps) {
  if (runs.length === 0) return null;
  return (
    <>
      {runs.map((run) => (
        <RunCard
          key={run.runId}
          run={run}
          onCancel={onCancel}
          onRetry={onRetry}
          canRetry={canRetrySubagent ? canRetrySubagent(run.runId) : undefined}
          focusRunId={focusRunId}
          focusToken={focusToken}
        />
      ))}
    </>
  );
}
