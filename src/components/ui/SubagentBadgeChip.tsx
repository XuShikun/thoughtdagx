import { Bot, History } from 'lucide-react';
import { fmt, useT } from '../../i18n';
import { formatEpochStamp } from '../../utils';
import {
  subagentRunCountSuffix,
  type SubagentBadgeProjection,
} from '../../lib/unified/subagent';
import { SUBAGENT_STATUS_META } from './subagent-status';

export interface SubagentBadgeChipProps {
  badge: SubagentBadgeProjection;
  /** Jump to the current run's dispatch turn, or open the run record when
   *  that turn is unavailable (#48). */
  onActivate?: (sourceBranchNodeId: string) => void;
  /** Open the branch's run record. */
  onOpenRuns?: (sourceBranchNodeId: string) => void;
}

/**
 * The source branch's status badge (#48, ADR 0008). It is a derived view of
 * the host's run ledger: the current run, the total and the newest time.
 * The badge jumps to the dispatch turn; the adjacent history control always
 * opens the run record. No run means no badge at all.
 */
export default function SubagentBadgeChip({ badge, onActivate, onOpenRuns }: SubagentBadgeChipProps) {
  const t = useT();
  const { key: statusKey, tone } = SUBAGENT_STATUS_META[badge.current.status];
  const suffix = subagentRunCountSuffix(badge.total);
  const tooltip = fmt(t('session.subagent.badge.tooltip'), {
    count: badge.total,
    time: formatEpochStamp(badge.latestStartedAt),
  });
  return (
    <div className="nodrag absolute -top-3 right-2 z-20 flex items-center gap-1">
      <button
        type="button"
        className="flex items-center gap-1 rounded-full border border-line bg-card/95 px-2 py-0.5 text-2xs font-medium text-ink-muted shadow-sm backdrop-blur hover:text-ink hover:border-accent/40 transition-colors"
        title={tooltip}
        data-subagent-badge
        data-subagent-status={badge.current.status}
        data-subagent-count={badge.total}
        onClick={(event) => {
          event.stopPropagation();
          onActivate?.(badge.sourceBranchNodeId);
        }}
      >
        <Bot size={10} strokeWidth={2} className="text-ink-faint" aria-hidden />
        <span>{t('session.subagent.badge.dispatched')}</span>
        <span className={tone}>· {t(statusKey)}</span>
        {suffix && <span className="font-mono text-ink-faint">{suffix}</span>}
      </button>
      <button
        type="button"
        className="w-5 h-5 rounded-full border border-line bg-card/95 text-ink-faint shadow-sm backdrop-blur flex items-center justify-center hover:text-ink hover:border-accent/40 transition-colors"
        title={t('session.subagent.runList.open')}
        aria-label={t('session.subagent.runList.open')}
        data-subagent-runs-open
        onClick={(event) => {
          event.stopPropagation();
          onOpenRuns?.(badge.sourceBranchNodeId);
        }}
      >
        <History size={10} strokeWidth={2} />
      </button>
    </div>
  );
}
