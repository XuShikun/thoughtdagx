import { useEffect, useState } from 'react';
import {
  Ban,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleSlash,
  Clock,
  Loader2,
  ShieldAlert,
  CircleX,
  type LucideIcon,
} from 'lucide-react';
import type { SubagentRun, SubagentRunStatus } from '../../lib/unified/contract';
import {
  isActiveRun,
  subagentDisclosure,
  subagentElapsedSeconds,
} from '../../lib/unified/subagent';
import { useI18n, useT } from '../../i18n';
import type { MessageKey } from '../../i18n';

// The Agent card on a dispatch turn (#47, ADR 0008). One card per run; the
// dispatch turn is the anchor, so a retry is a new turn with a new card. The
// card is read-only except for cancel: approvals are answered in the session
// composer, and the result is the provider's native `tool_result`. The card
// collapses to its header without dropping the record, so a long transcript
// can fold a settled run away and still keep its status visible.

/** One row per closed status. The vocabulary is fixed by the host contract;
 *  the card never invents a tone or label for an unknown string. */
const STATUS: Record<SubagentRunStatus, { key: MessageKey; tone: string; Icon: LucideIcon }> = {
  running: { key: 'session.subagent.status.running', tone: 'text-accent', Icon: Loader2 },
  approval: { key: 'session.subagent.status.approval', tone: 'text-amber-600', Icon: ShieldAlert },
  completed: { key: 'session.subagent.status.completed', tone: 'text-emerald-600', Icon: CircleCheck },
  empty: { key: 'session.subagent.status.empty', tone: 'text-ink-muted', Icon: CircleX },
  failed: { key: 'session.subagent.status.failed', tone: 'text-red-600', Icon: CircleX },
  permission: { key: 'session.subagent.status.permission', tone: 'text-amber-700', Icon: Ban },
  cancelled: { key: 'session.subagent.status.cancelled', tone: 'text-ink-muted', Icon: CircleSlash },
  timeout: { key: 'session.subagent.status.timeout', tone: 'text-amber-700', Icon: Clock },
  interrupted: { key: 'session.subagent.status.interrupted', tone: 'text-ink-muted', Icon: Clock },
};

/** Minutes and seconds since the run started; the host owns the timeout, so
 *  the card shows elapsed time only and never implies a fixed deadline. */
function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

function usageText(usage: Record<string, unknown> | null): string | undefined {
  if (!usage) return undefined;
  const entries = Object.entries(usage)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`);
  return entries.length > 0 ? entries.join(' · ') : undefined;
}

function RunCard({ run, onCancel }: { run: SubagentRun; onCancel?: (runId: string) => void }) {
  const t = useT();
  const lang = useI18n((state) => state.lang);
  const active = isActiveRun(run);
  const { key, tone, Icon } = STATUS[run.status];
  const [expanded, setExpanded] = useState(true);
  // The elapsed readout is the only live part; it stops as soon as the run
  // settles so a finished card never keeps a timer alive.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  const usage = usageText(run.usage);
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
}

/** All runs on one dispatch turn. A person sees one card in the normal case;
 *  a host that retained a retry on the same turn shows both, oldest first. */
export default function AgentCard({ runs, onCancel }: AgentCardProps) {
  if (runs.length === 0) return null;
  return (
    <>
      {runs.map((run) => (
        <RunCard key={run.runId} run={run} onCancel={onCancel} />
      ))}
    </>
  );
}
