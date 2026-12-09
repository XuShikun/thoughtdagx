import { useEffect, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Copy, ExternalLink, Search, X } from 'lucide-react';
import type { OpenSessionDisabledReason, SessionTurnData } from '../lib/unified/session-canvas';
import type { ApprovalDecision } from '../lib/unified/contract';
import type { TimelineCompactionEntry, TimelineToolEntry } from '../lib/unified/turn-detail';
import { countMatches } from '../lib/unified/turn-detail';
import type { UsageRow, UsageRowKey } from '../lib/unified/usage';
import { useT, fmt } from '../i18n';
import type { MessageKey } from '../i18n';

// Read-only turn detail (#45, #46): the A timeline, then the usage report and
// the compaction records that belong to this turn. It is a view, never a
// command surface — there is no manual compact, no approval answer, and
// nothing is estimated. The one write-shaped action is "open in session",
// which leaves the canvas and answers the approval in the DSH composer.

const ROW_KEY: Record<UsageRowKey, MessageKey> = {
  total: 'session.usage.total',
  uncachedInput: 'session.usage.uncachedInput',
  cacheRead: 'session.usage.cacheRead',
  cacheWrite: 'session.usage.cacheWrite',
  output: 'session.usage.output',
  reasoning: 'session.usage.reasoning',
  cost: 'session.usage.cost',
};

const TRIGGER_KEY = {
  manual: 'session.compaction.trigger.manual',
  auto: 'session.compaction.trigger.auto',
} as const;

const OUTCOME_KEY = {
  completed: 'session.compaction.outcome.completed',
  failed: 'session.compaction.outcome.failed',
  cancelled: 'session.compaction.outcome.cancelled',
} as const;

const DECISION_KEY: Record<ApprovalDecision, MessageKey> = {
  'allowed-once': 'session.approval.decision.allowed-once',
  'allowed-session': 'session.approval.decision.allowed-session',
  rejected: 'session.approval.decision.rejected',
  cancelled: 'session.approval.decision.cancelled',
  answered: 'session.approval.decision.answered',
};

const OPEN_DISABLED_KEY: Record<OpenSessionDisabledReason, MessageKey> = {
  orphaned: 'session.openSession.disabled.orphaned',
  unregistered: 'session.openSession.disabled.unregistered',
  tombstone: 'session.openSession.disabled.tombstone',
  unavailable: 'session.openSession.disabled.unavailable',
};

function UsageValue({ row }: { row: UsageRow }) {
  const t = useT();
  if (row.key === 'cost') {
    return row.costUsd === undefined
      ? <span className="text-ink-faint">{t('session.usage.unreported')}</span>
      : <span className="font-mono">{fmt(t('session.usage.costValue'), { value: row.costUsd })}</span>;
  }
  return row.tokens === undefined
    ? <span className="text-ink-faint">{t('session.usage.unreported')}</span>
    : <span className="font-mono">{fmt(t('session.usage.tokens'), { n: row.tokens.toLocaleString() })}</span>;
}

/** Copy is a local convenience on already-visible text; it never mutates the
 *  session. A clipboard refused by the browser leaves the label unchanged. */
function CopyButton({ text }: { text: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="nodrag shrink-0 text-2xs text-ink-faint hover:text-ink px-1 py-0.5 rounded hover:bg-wash"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        }).catch(() => {});
      }}
    >
      <Copy size={10} strokeWidth={1.75} className="inline mr-0.5" />
      {copied ? t('session.detail.copied') : t('session.detail.copy')}
    </button>
  );
}

/** Wrap every case-insensitive hit of `query` so the person can see where the
 *  count came from. An empty query returns the text untouched. */
function highlightMatches(text: string, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let hit = lower.indexOf(needle);
  while (hit !== -1) {
    if (hit > cursor) parts.push(text.slice(cursor, hit));
    parts.push(
      <mark key={hit} className="rounded-sm bg-amber-300/70 text-ink">
        {text.slice(hit, hit + needle.length)}
      </mark>,
    );
    cursor = hit + needle.length;
    hit = lower.indexOf(needle, cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function ToolEntry({ entry }: { entry: TimelineToolEntry }) {
  const t = useT();
  // The collapsed default follows the current output: a streamed result that
  // grows past the cap collapses unless the person already toggled it.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? !entry.long;
  const [query, setQuery] = useState('');
  const output = entry.outputText;

  return (
    <div
      className={`rounded border p-2 text-xs ${
        entry.isError ? 'border-red-500/30 bg-red-500/5' : 'border-line bg-card/70'
      }`}
      data-session-timeline-tool={entry.id}
      data-session-timeline-tool-long={entry.long ? '' : undefined}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="font-mono font-medium text-ink truncate">{entry.name}</span>
        <span className="text-2xs text-ink-faint shrink-0">{entry.status}</span>
        {entry.long && (
          <span className="text-2xs text-ink-faint shrink-0">
            {fmt(t('session.detail.outputLines'), { n: entry.lineCount })}
          </span>
        )}
        <span className="flex-1" />
        {output !== undefined && (
          <button
            type="button"
            className="nodrag shrink-0 text-2xs text-ink-faint hover:text-ink px-1 py-0.5 rounded hover:bg-wash"
            onClick={() => setToggled(!open)}
            data-session-timeline-toggle={entry.id}
          >
            {open ? <ChevronDown size={10} strokeWidth={2} /> : <ChevronRight size={10} strokeWidth={2} />}
            {open ? t('session.detail.collapse') : t('session.detail.expand')}
          </button>
        )}
      </div>

      {open && entry.inputText !== undefined && (
        <pre className="mt-1.5 max-h-24 overflow-y-auto rounded bg-wash/70 p-1.5 font-mono text-2xs text-ink-muted whitespace-pre-wrap [overflow-wrap:anywhere]">
          {entry.inputText}
        </pre>
      )}

      {open && output !== undefined && (
        <div className="mt-1.5" data-session-timeline-output>
          {entry.long && (
            <div className="mb-1 flex items-center gap-1.5">
              <Search size={10} strokeWidth={2} className="shrink-0 text-ink-faint" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('session.detail.searchPlaceholder')}
                aria-label={t('session.detail.searchPlaceholder')}
                className="nodrag nowheel flex-1 min-w-0 rounded border border-line bg-card px-1.5 py-0.5 text-2xs font-mono text-ink placeholder:text-ink-faint focus:outline-none focus:ring-1 focus:ring-accent/40"
              />
              {query.trim() !== '' && (
                <span className="shrink-0 text-2xs text-ink-faint" data-session-timeline-search-count>
                  {fmt(t('session.detail.searchCount'), { n: countMatches(output, query) })}
                </span>
              )}
              <CopyButton text={output} />
            </div>
          )}
          <pre
            className={`rounded bg-wash/70 p-1.5 font-mono text-2xs text-ink-muted whitespace-pre-wrap [overflow-wrap:anywhere] ${
              entry.long ? 'max-h-48 overflow-y-auto' : 'max-h-60 overflow-y-auto'
            }`}
          >
            {query.trim() ? highlightMatches(output, query) : output}
          </pre>
          {!entry.long && (
            <div className="mt-1 flex justify-end">
              <CopyButton text={output} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CompactionEntry({ entry }: { entry: TimelineCompactionEntry }) {
  const t = useT();
  return (
    <div
      className={`rounded border p-2 text-xs ${
        entry.outcome === 'failed' ? 'border-red-500/30 bg-red-500/5' : 'border-line bg-card/70'
      }`}
      data-session-detail-compactions
    >
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="font-medium text-ink">{t(TRIGGER_KEY[entry.trigger])}</span>
        <span className="text-ink-muted">· {t(OUTCOME_KEY[entry.outcome])}</span>
        {entry.betweenTurns && (
          <span className="text-2xs text-ink-faint border border-line rounded px-1 py-0.5">
            {t('session.compaction.betweenTurns')}
          </span>
        )}
      </div>
      <div className="mt-1 space-y-0.5 text-2xs text-ink-muted">
        {entry.beforeTokens !== undefined && (
          <div>{t('session.compaction.before')}: <span className="font-mono">{entry.beforeTokens.toLocaleString()}</span></div>
        )}
        {entry.afterTokens !== undefined && (
          <div>{t('session.compaction.after')}: <span className="font-mono">{entry.afterTokens.toLocaleString()}</span></div>
        )}
        {entry.droppedTokens !== undefined && (
          <div>{t('session.compaction.dropped')}: <span className="font-mono">{entry.droppedTokens.toLocaleString()}</span></div>
        )}
        {entry.error && (
          <div className="text-red-600 dark:text-red-400">{t('session.compaction.error')}: {entry.error}</div>
        )}
      </div>
    </div>
  );
}

export default function SessionTurnDetailPanel({
  turn,
  onClose,
}: {
  turn: SessionTurnData;
  onClose: () => void;
}) {
  const t = useT();
  const [collapsed, setCollapsed] = useState<Record<number, boolean>>({});

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const usage = turn.detail.usage;
  const openDisabled = turn.openSessionDisabledReason;
  const canOpen = turn.canOpenSession && !openDisabled;

  return (
    <div
      className="absolute right-3 top-3 bottom-3 z-30 w-96 rounded-2xl border border-line bg-wash shadow-xl overflow-hidden flex flex-col"
      data-session-turn-detail
    >
      <div className="h-10 shrink-0 px-3 flex items-center gap-2 border-b border-line bg-card/85">
        <span className="text-xs font-semibold text-ink truncate">
          {fmt(t('session.detail.title'), { n: turn.index })}
        </span>
        <span className="flex-1" />
        {/* Persistent: the panel-level route to the native view. A pending
            approval also uses it, since the canvas never answers one. */}
        <button
          type="button"
          disabled={!canOpen}
          className={`shrink-0 flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs transition-colors ${
            canOpen
              ? 'text-accent hover:bg-accent/10'
              : 'text-ink-faint/50 cursor-not-allowed'
          }`}
          title={canOpen
            ? t('session.openSession.action')
            : openDisabled
              ? t(OPEN_DISABLED_KEY[openDisabled])
              : t('session.openSession.action')}
          data-session-open-session
          onClick={() => {
            if (canOpen) turn.onOpenSession?.(turn.sessionId);
          }}
        >
          <ExternalLink size={11} strokeWidth={2} />
          {t('session.openSession.action')}
        </button>
        <button
          type="button"
          className="text-ink-faint hover:text-ink w-6 h-6 rounded flex items-center justify-center hover:bg-wash transition-colors"
          title={t('session.detail.close')}
          aria-label={t('session.detail.close')}
          onClick={onClose}
        >
          <X size={14} strokeWidth={1.75} />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-4">
        <section data-session-detail-timeline>
          <div className="text-2xs uppercase tracking-wide text-ink-faint mb-1.5">
            {t('session.detail.timeline')}
          </div>
          <ul className="space-y-2">
            {turn.timeline.map((entry, index) => {
              if (entry.kind === 'question') {
                return (
                  <li key={`question-${index}`} className="rounded border border-line bg-card/70 p-2 text-xs">
                    <div className="text-2xs uppercase tracking-wide text-ink-faint mb-0.5">
                      {t('session.detail.question')}
                    </div>
                    <div className="text-ink font-medium whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {entry.text}
                    </div>
                  </li>
                );
              }
              if (entry.kind === 'thinking') {
                // The model's default is collapsed; a person's toggle wins
                // for the rest of this panel session.
                const open = collapsed[index] ?? !entry.defaultCollapsed;
                return (
                  <li key={`thinking-${index}`} className="rounded border border-line bg-card/70 p-2 text-xs">
                    <button
                      type="button"
                      className="nodrag w-full flex items-center gap-1 text-2xs uppercase tracking-wide text-ink-faint hover:text-ink"
                      onClick={() => setCollapsed((value) => ({ ...value, [index]: !open }))}
                      data-session-detail-thinking
                    >
                      {open ? <ChevronDown size={10} strokeWidth={2} /> : <ChevronRight size={10} strokeWidth={2} />}
                      {t('session.detail.thinking')}
                    </button>
                    {open && (
                      <div className="mt-1 text-2xs text-ink-muted whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {entry.text}
                      </div>
                    )}
                  </li>
                );
              }
              if (entry.kind === 'tool') {
                return <li key={`tool-${entry.id}`}><ToolEntry entry={entry} /></li>;
              }
              if (entry.kind === 'plan') {
                return (
                  <li key={`plan-${index}`} className="rounded border border-accent/30 bg-accent/5 p-2 text-xs" data-session-detail-plan>
                    <div className="text-2xs uppercase tracking-wide text-accent mb-0.5">
                      {t('session.detail.plan')}
                    </div>
                    <pre className="font-mono text-2xs text-ink whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {entry.text}
                    </pre>
                  </li>
                );
              }
              if (entry.kind === 'answer') {
                return (
                  <li key={`answer-${index}`} className="rounded border border-line bg-card/70 p-2 text-xs">
                    <div className="text-2xs uppercase tracking-wide text-ink-faint mb-0.5">
                      {t('session.detail.answer')}
                    </div>
                    <div className="text-ink whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.text}</div>
                  </li>
                );
              }
              if (entry.kind === 'approval') {
                const decision = entry.request.decision;
                return (
                  <li
                    key={`approval-${entry.request.id}`}
                    className="rounded border border-amber-500/40 bg-amber-500/5 p-2 text-xs"
                    data-session-detail-approval
                    data-session-detail-approval-pending={entry.pending ? '' : undefined}
                  >
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-2xs uppercase tracking-wide text-amber-700">
                        {t('session.detail.approval')}
                      </span>
                      <span className="font-mono text-ink">{entry.request.tool}</span>
                      <span className="text-2xs text-ink-muted">
                        {decision === undefined
                          ? t('session.detail.approvalPending')
                          : t(DECISION_KEY[decision])}
                      </span>
                    </div>
                    {entry.request.command && (
                      <pre className="mt-1 font-mono text-2xs text-ink-muted whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {entry.request.command}
                      </pre>
                    )}
                    {entry.request.reason && (
                      <div className="mt-1 text-2xs text-ink-faint">{entry.request.reason}</div>
                    )}
                    {entry.pending && (
                      <div className="mt-1.5 flex items-center gap-2">
                        {/* The only answer entry: the DSH session composer. */}
                        <span className="text-2xs text-ink-faint">{t('session.detail.approvalAnswerInSession')}</span>
                        <button
                          type="button"
                          disabled={!canOpen}
                          className={`nodrag rounded px-1.5 py-0.5 text-2xs ${
                            canOpen
                              ? 'border border-amber-500/40 text-amber-700 hover:bg-amber-500/10'
                              : 'border border-line text-ink-faint/50 cursor-not-allowed'
                          }`}
                          onClick={() => {
                            if (canOpen) turn.onOpenSession?.(turn.sessionId);
                          }}
                          data-session-approval-open
                        >
                          {t('session.map.handleApproval')}
                        </button>
                      </div>
                    )}
                  </li>
                );
              }
              return <li key={`compaction-${entry.compactionId}`}><CompactionEntry entry={entry} /></li>;
            })}
          </ul>
        </section>

        <section>
          <div className="text-2xs uppercase tracking-wide text-ink-faint mb-1.5">
            {t('session.usage.title')}
          </div>
          {!usage.supported ? (
            <p className="text-xs text-ink-faint">{t('session.usage.unsupported')}</p>
          ) : !usage.reported || !usage.usage ? (
            <p className="text-xs text-ink-faint">{t('session.usage.unreported')}</p>
          ) : (
            <>
              <dl className="space-y-1">
                {turn.detail.usageRows.map((row) => (
                  <div key={row.key} className="flex items-baseline justify-between gap-2 text-xs">
                    <dt className="text-ink-muted">{t(ROW_KEY[row.key])}</dt>
                    <dd className="text-ink">
                      <UsageValue row={row} />
                    </dd>
                  </div>
                ))}
              </dl>
              {usage.usage.routes.length > 0 && (
                <div className="mt-2 text-2xs text-ink-faint">
                  {t('session.usage.routes')}:{' '}
                  <span className="font-mono">
                    {usage.usage.routes.map((route) => `${route.provider}/${route.model}`).join(', ')}
                  </span>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
