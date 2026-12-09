import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ChevronRight, X } from 'lucide-react';
import { useI18n, useT } from '../i18n';
import { formatEpochStamp } from '../utils';
import type { SubagentRun } from '../lib/unified/contract';
import { subagentDisclosure, subagentUsageText } from '../lib/unified/subagent';
import type { SubagentRunNavigation } from '../lib/unified/session-canvas';
import { SUBAGENT_STATUS_META } from './ui/subagent-status';

export interface SubagentRunsDialogProps {
  /** The source branch whose runs are listed; `null` closes the dialog. */
  sourceBranchNodeId: string | null;
  /** Newest-first, as the host sent them. */
  runs: SubagentRun[];
  /** The run the badge names, highlighted in the list. */
  currentRunId: string | null;
  /** Where a row would jump; `undefined` means the run has no usable
   *  dispatch turn, and the row is shown but not clickable. */
  navigationOf: (runId: string) => SubagentRunNavigation | undefined;
  onSelect: (runId: string) => void;
  onClose: () => void;
}

/**
 * Every run one source branch dispatched (#48). The host ledger is the only
 * source and the list is newest-first; the current run is highlighted. A row
 * jumps to its dispatch turn and expands that Agent card. Retry is offered on
 * the Agent card only, never here.
 */
export default function SubagentRunsDialog({
  sourceBranchNodeId,
  runs,
  currentRunId,
  navigationOf,
  onSelect,
  onClose,
}: SubagentRunsDialogProps) {
  const t = useT();
  const lang = useI18n((state) => state.lang);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!sourceBranchNodeId) return;
    // Move focus into the dialog so the keyboard and a screen reader start
    // inside it; the canvas below keeps its own shortcuts otherwise.
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [sourceBranchNodeId, onClose]);

  if (!sourceBranchNodeId) return null;

  return createPortal((
    <div
      className="fixed inset-0 z-[90] bg-ink/25 backdrop-blur-[2px] flex items-center justify-center animate-fade-in"
      onClick={onClose}
      data-subagent-runs-dialog
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="subagent-runs-title"
        aria-describedby="subagent-runs-hint"
        tabIndex={-1}
        className="bg-surface rounded-2xl shadow-2xl border border-line w-[min(680px,94vw)] max-h-[80vh] flex flex-col p-5 focus:outline-none"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 mb-1">
          <div className="min-w-0">
            <div id="subagent-runs-title" className="text-sm font-semibold text-ink flex items-center gap-2">
              <Bot size={16} strokeWidth={1.75} className="text-accent" />
              {t('session.subagent.runList.title')}
              <span className="font-mono text-2xs font-normal text-ink-faint truncate">
                {sourceBranchNodeId}
              </span>
            </div>
            <p id="subagent-runs-hint" className="text-2xs text-ink-muted mt-1 leading-relaxed">
              {t('session.subagent.runList.hint')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 shrink-0 rounded-lg text-ink-faint hover:bg-wash hover:text-ink flex items-center justify-center transition-colors"
            title={t('common.cancel')}
            aria-label={t('common.cancel')}
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>

        <div className="mt-3 -mx-1 overflow-y-auto flex-1">
          {runs.map((run) => (
            <RunRow
              key={run.runId}
              run={run}
              current={run.runId === currentRunId}
              navigation={navigationOf(run.runId)}
              onSelect={onSelect}
            />
          ))}
        </div>

        {/* ADR 0008's disclosure applies to every run, not only the current
            one: file edits of any subagent sit outside redo/file rewind. */}
        <div className="mt-3 pt-2 border-t border-line/60 text-2xs text-ink-faint" data-subagent-runs-disclosure>
          {subagentDisclosure(lang)}
        </div>
      </div>
    </div>
  ), document.body);
}

function RunRow({
  run,
  current,
  navigation,
  onSelect,
}: {
  run: SubagentRun;
  current: boolean;
  navigation: SubagentRunNavigation | undefined;
  onSelect: (runId: string) => void;
}) {
  const t = useT();
  const { key: statusKey, tone } = SUBAGENT_STATUS_META[run.status];
  const usage = subagentUsageText(run.usage);
  const mode = run.mode === null
    ? '—'
    : t(run.mode === 'native' ? 'session.subagent.mode.native' : 'session.subagent.mode.fallback');
  const rowClass = [
    'w-full text-left rounded-xl border px-3 py-2 mb-1.5 transition-colors',
    current ? 'border-accent/50 bg-accent/5' : 'border-line/70 bg-wash/40',
    navigation ? 'hover:border-accent/40 hover:bg-wash cursor-pointer' : 'cursor-default opacity-80',
  ].join(' ');

  return (
    <div
      role="button"
      tabIndex={navigation ? 0 : -1}
      aria-disabled={!navigation}
      className={rowClass}
      data-subagent-run-row={run.runId}
      data-subagent-run-current={current ? 'true' : 'false'}
      data-subagent-run-nav={navigation ? 'true' : 'false'}
      onClick={() => {
        if (navigation) onSelect(run.runId);
      }}
      onKeyDown={(event) => {
        if (!navigation) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(run.runId);
        }
      }}
    >
      <div className="flex items-center gap-1.5 text-2xs">
        <span className={`font-medium ${tone}`}>{t(statusKey)}</span>
        <span className="font-mono text-ink-faint">{run.runId}</span>
        {current && (
          <span className="rounded-full border border-accent/40 text-accent px-1.5" data-subagent-run-current-badge>
            {t('session.subagent.runList.current')}
          </span>
        )}
        <span className="flex-1" />
        <span className="text-ink-faint">{formatEpochStamp(run.startedAt)}</span>
        {navigation && <ChevronRight size={11} strokeWidth={2} className="text-ink-faint" />}
      </div>

      <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-2xs text-ink-muted">
        <Field label={t('session.subagent.runList.dispatchTurn')} value={run.dispatchTurnId || '—'} mono />
        <Field label={t('session.subagent.runList.mode')} value={mode} />
        <Field label={t('session.subagent.runList.started')} value={formatEpochStamp(run.startedAt)} />
        <Field label={t('session.subagent.runList.ended')} value={formatEpochStamp(run.endedAt)} />
        <Field label="providerAgentId" value={run.providerAgentId || '—'} mono />
        <Field label="toolUseId" value={run.toolUseId || '—'} mono />
        <Field label="parentSessionId" value={run.parentSessionId} mono />
        <Field label="sourceBranchNodeId" value={run.sourceBranchNodeId} mono />
        <Field label={t('session.subagent.sidechain')} value={run.sidechainPath || '—'} mono />
        <Field label={t('session.subagent.usage')} value={usage || '—'} wide />
      </dl>

      {!navigation && (
        <div className="mt-1 text-2xs text-amber-700" data-subagent-run-unavailable>
          {t('session.subagent.runList.unavailable')}
        </div>
      )}
      {run.error && (
        <div className="mt-1 text-2xs text-red-600 whitespace-pre-wrap [overflow-wrap:anywhere]" data-subagent-run-error>
          {run.error}
        </div>
      )}
      <div className="mt-1 text-2xs text-ink-muted whitespace-pre-wrap [overflow-wrap:anywhere] max-h-24 overflow-auto" data-subagent-run-result>
        <span className="text-ink-faint">{t('session.subagent.runList.result')}: </span>
        {run.result && run.result.trim() !== '' ? run.result : '—'}
      </div>
    </div>
  );
}

function Field({ label, value, mono, wide }: { label: string; value: string; mono?: boolean; wide?: boolean }) {
  return (
    <div className={wide ? 'col-span-2 min-w-0' : 'min-w-0'}>
      <dt className="inline text-ink-faint">{label}: </dt>
      <dd className={`inline break-all ${mono ? 'font-mono' : ''}`}>{value}</dd>
    </div>
  );
}
