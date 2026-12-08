import { useEffect } from 'react';
import { X } from 'lucide-react';
import type { SessionTurnDetailData } from '../lib/unified/session-canvas';
import type { UsageRow, UsageRowKey } from '../lib/unified/usage';
import { useT, fmt } from '../i18n';
import type { MessageKey } from '../i18n';

// Read-only turn detail (#45): the provider's usage report and the compaction
// records that belong to this turn. It is a view, never a command surface —
// there is no manual compact and nothing is estimated. The timeline/approval
// blocks belong to #46.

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

export default function SessionTurnDetailPanel({
  turnIndex,
  detail,
  onClose,
}: {
  turnIndex: number;
  detail: SessionTurnDetailData;
  onClose: () => void;
}) {
  const t = useT();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const usage = detail.usage;

  return (
    <div
      className="absolute right-3 top-3 bottom-3 z-30 w-80 rounded-2xl border border-line bg-wash shadow-xl overflow-hidden flex flex-col"
      data-session-turn-detail
    >
      <div className="h-10 shrink-0 px-3 flex items-center gap-2 border-b border-line bg-card/85">
        <span className="text-xs font-semibold text-ink truncate">
          {fmt(t('session.detail.title'), { n: turnIndex })}
        </span>
        <span className="flex-1" />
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
                {detail.usageRows.map((row) => (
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

        {detail.compactions.length > 0 && (
          <section data-session-detail-compactions>
            <div className="text-2xs uppercase tracking-wide text-ink-faint mb-1.5">
              {t('session.compaction.title')}
            </div>
            <ul className="space-y-2">
              {detail.compactions.map((entry) => (
                <li
                  key={entry.compactionId}
                  className={`rounded border p-2 text-xs ${
                    entry.outcome === 'failed'
                      ? 'border-red-500/30 bg-red-500/5'
                      : 'border-line bg-card/70'
                  }`}
                >
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-medium text-ink">{t(TRIGGER_KEY[entry.trigger === 'manual' ? 'manual' : 'auto'])}</span>
                    <span className="text-ink-muted">· {t(OUTCOME_KEY[entry.outcome])}</span>
                    {entry.turnId === null && (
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
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
