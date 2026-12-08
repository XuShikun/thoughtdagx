import { useState } from 'react';
import { ChevronDown, ChevronRight, Gauge, Minimize2, Send, Settings2, Square, Terminal, Unplug } from 'lucide-react';
import type { NodeProps } from '@xyflow/react';
import type { ThoughtNode as ThoughtNodeType } from '../types';
import type { SendDisabledReason, SessionFrameData } from '../lib/unified/session-canvas';
import { useT, fmt, t as ti } from '../i18n';
import { isViewerMode } from '../lib/viewer';
import { confirmDialog } from '../lib/ui-store';
import type { MessageKey } from '../i18n';

// A session frame is a container, not a hand-drawn annotation: it sits behind
// its turn cards, derives its rectangle from them, and its header states the
// host facts (provider, cwd, run status). Collapsing keeps the header and one
// summary line, and is persisted in the canvas document.

const STATUS_VIEW: Record<SessionFrameData['status'], { key: MessageKey; tone: string }> = {
  blank: { key: 'session.status.blank', tone: 'bg-wash text-ink-muted border-line' },
  idle: { key: 'session.status.idle', tone: 'bg-emerald-500/10 text-emerald-700 border-emerald-500/30' },
  running: { key: 'session.status.running', tone: 'bg-accent/10 text-accent border-accent/30' },
  approval: { key: 'session.status.approval', tone: 'bg-amber-500/10 text-amber-600 border-amber-500/30' },
  tombstone: { key: 'session.status.tombstone', tone: 'bg-red-500/10 text-red-600 border-red-500/30' },
  unregistered: { key: 'session.status.unregistered', tone: 'bg-red-500/10 text-red-600 border-red-500/30' },
  unavailable: { key: 'session.status.unavailable', tone: 'bg-red-500/10 text-red-600 border-red-500/30' },
  archived: { key: 'session.status.archived', tone: 'bg-emerald-500/10 text-emerald-700 border-emerald-500/30' },
  converted: { key: 'session.status.converted', tone: 'bg-emerald-500/10 text-emerald-700 border-emerald-500/30' },
  orphaned: { key: 'session.status.orphaned', tone: 'bg-red-500/10 text-red-600 border-red-500/30' },
};

/** One line per concrete blocker; the canvas layer names the code, the UI
 *  localizes it (#32). */
const DISABLED_KEY: Record<SendDisabledReason, MessageKey> = {
  'read-only': 'session.composer.readOnly',
  'lease-conflict': 'session.composer.leaseConflict',
  converted: 'session.composer.converted',
  lifecycle: 'session.composer.lifecycle',
  unsupported: 'session.composer.unsupported',
};

const runnerLabel = (provider: string): string =>
  provider === 'claude' ? 'Claude Code' : provider;

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export default function SessionFrameNode({ data, selected }: NodeProps<ThoughtNodeType>) {
  const value = data as unknown as SessionFrameData;
  const t = useT();
  const [draft, setDraft] = useState('');
  const collapsed = value.collapsed;
  const status = STATUS_VIEW[value.status];
  const runtimeLabel = value.runtime === 'queued'
    ? t('session.runtime.queued')
    : value.runtime === 'starting'
      ? t('session.runtime.resuming')
      : null;
  const canSubmit = value.canSend && !value.sending && !value.hasRunningTurn && draft.trim() !== '';
  // Say WHY the composer is closed: "another tab" is wrong for a converted or
  // unreachable session, and the person needs to know what to fix (#32).
  const disabledText = value.sendDisabledReason
    ? t(DISABLED_KEY[value.sendDisabledReason])
    : null;
  const unbind = async () => {
    const ok = await confirmDialog({
      title: ti('confirm.unbindTitle'),
      message: value.pendingCount > 0
        ? fmt(ti('confirm.unbindPending'), { n: value.pendingCount })
        : ti('confirm.unbindMsg'),
      confirmLabel: ti('session.unbind'),
      danger: true,
    });
    if (ok) value.onUnbind?.(value.sessionId);
  };
  const sendErrorText = value.sendError === 'turn-in-progress'
    ? t('session.runtime.busy')
    : value.sendError === 'lease-conflict'
      ? t('session.composer.leaseConflict')
      : value.sendError;

  const submit = () => {
    if (!canSubmit) return;
    value.onSend?.(value.sessionId, draft);
    setDraft('');
  };

  return (
    <div
      className={`w-full h-full rounded-xl border bg-wash/40 backdrop-blur-[1px] flex flex-col overflow-hidden transition-colors ${
        selected ? 'border-accent/60 ring-1 ring-accent/30' : 'border-line'
      } ${value.status === 'tombstone' || value.status === 'unregistered' ? 'opacity-70' : ''}`}
      data-session-frame={value.sessionId}
    >
      <div className="h-11 shrink-0 flex items-center gap-2 px-3 bg-card/85 border-b border-line cursor-grab active:cursor-grabbing">
        <Terminal size={14} strokeWidth={1.75} className="text-accent shrink-0" />
        <span
          className="text-xs font-semibold text-ink truncate min-w-0 flex-1"
          title={value.title || t('session.untitled')}
        >
          {collapsed
            ? (value.summary || value.title || (value.turnCount === 0 ? t('session.noTurns') : t('session.untitled')))
            : (value.title || t('session.untitled'))}
        </span>
        <span className="text-2xs text-ink-faint border border-line rounded px-1.5 py-0.5 shrink-0">
          {runnerLabel(value.provider)}
        </span>
        {value.cwd && (
          <span className="text-2xs text-ink-muted font-mono truncate max-w-[120px]" title={value.cwd}>
            {baseName(value.cwd)}
          </span>
        )}
        <span className={`text-2xs px-1.5 py-0.5 rounded border shrink-0 ${status.tone}`}>
          {t(status.key)}
        </span>
        {runtimeLabel && (
          <span className="text-2xs px-1.5 py-0.5 rounded border border-line bg-wash text-ink-muted shrink-0">
            {runtimeLabel}
          </span>
        )}
        {value.usage.supported && value.usage.hasCompletedTurn && (
          <span
            className="text-2xs px-1.5 py-0.5 rounded border border-line bg-wash text-ink-muted shrink-0 flex items-center gap-1"
            title={t('session.header.context')}
            data-session-context
          >
            <Gauge size={11} strokeWidth={1.75} />
            {t('session.header.context')}
            <span className="font-mono">
              {value.usage.footprint !== undefined
                ? value.usage.footprint.toLocaleString()
                : t('session.usage.unreported')}
            </span>
          </span>
        )}
        {value.compaction.supported && value.compaction.latest && (
          <span
            className="text-2xs px-1.5 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-700 shrink-0 flex items-center gap-1"
            title={`${t(`session.compaction.trigger.${value.compaction.latest.trigger === 'manual' ? 'manual' : 'auto'}`)} · ${t(`session.compaction.outcome.${value.compaction.latest.outcome}`)}`}
            data-session-compaction
          >
            <Minimize2 size={11} strokeWidth={1.75} />
            <span className="font-mono">
              {value.compaction.latest.beforeTokens !== undefined
                ? value.compaction.latest.beforeTokens.toLocaleString()
                : t('session.header.compacted')}
            </span>
          </span>
        )}
        {!isViewerMode && value.canUnbind && (
          <button
            className="nodrag text-ink-faint hover:text-red-500 w-6 h-6 rounded flex items-center justify-center hover:bg-wash transition-colors"
            title={t('session.unbind')}
            data-session-unbind
            onClick={(event) => {
              event.stopPropagation();
              void unbind();
            }}
          >
            <Unplug size={14} strokeWidth={1.75} />
          </button>
        )}
        {!isViewerMode && value.canConfigure && (
          <button
            className="nodrag text-ink-faint hover:text-accent w-6 h-6 rounded flex items-center justify-center hover:bg-wash transition-colors"
            title={t('session.configure')}
            onClick={(event) => {
              event.stopPropagation();
              value.onConfigure?.(value.sessionId);
            }}
          >
            <Settings2 size={14} strokeWidth={1.75} />
          </button>
        )}
        <button
          className="nodrag text-ink-faint hover:text-ink w-6 h-6 rounded flex items-center justify-center hover:bg-wash transition-colors"
          title={collapsed ? t('session.expand') : t('session.collapse')}
          onClick={(event) => {
            event.stopPropagation();
            value.onToggleCollapse?.(value.sessionId);
          }}
        >
          {collapsed ? <ChevronRight size={15} strokeWidth={1.75} /> : <ChevronDown size={15} strokeWidth={1.75} />}
        </button>
      </div>
      {!collapsed && value.status === 'tombstone' && (
        <div className="flex-1 flex items-start justify-center pt-4 text-xs text-ink-faint">
          {t('session.status.tombstoneHint')}
        </div>
      )}
      {/* A session that cannot take a turn has no composer, but a pending node
          the person typed must say why it is stuck (#32). */}
      {!collapsed && !value.showComposer && value.pendingCount > 0 && value.status !== 'tombstone' && disabledText && (
        <div className="shrink-0 px-3 pb-2 text-2xs text-ink-faint" data-session-send-reason>
          {disabledText}
        </div>
      )}
      {!collapsed && value.showComposer && (
        <div className="mt-auto shrink-0 px-3 pb-2 nodrag">
          {sendErrorText && (
            <div className="mb-1 text-2xs text-red-600 dark:text-red-400 truncate" title={sendErrorText}>
              {sendErrorText}
            </div>
          )}
          {disabledText && (
            <div className="mb-1 text-2xs text-ink-faint">
              {disabledText}
            </div>
          )}
          <div className="flex items-end gap-1.5 rounded-lg border border-line bg-card/95 p-1.5">
            <textarea
              rows={1}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  submit();
                }
              }}
              placeholder={t('session.composer.placeholder')}
              aria-label={t('session.composer.placeholder')}
              disabled={!value.canSend || value.sending}
              className="nodrag nowheel flex-1 min-w-0 resize-none bg-transparent px-1 py-0.5 text-xs text-ink placeholder:text-ink-faint focus:outline-none disabled:opacity-60"
            />
            {value.hasRunningTurn && value.runningTurnId ? (
              <button
                type="button"
                className="nodrag shrink-0 h-6 px-2 rounded flex items-center gap-1 text-2xs text-red-600 hover:bg-red-500/10 transition-colors"
                title={t('session.composer.cancel')}
                onClick={(event) => {
                  event.stopPropagation();
                  if (value.runningTurnId) value.onCancel?.(value.sessionId, value.runningTurnId);
                }}
              >
                <Square size={11} strokeWidth={2.5} />
                {t('session.composer.cancel')}
              </button>
            ) : (
              <button
                type="button"
                className="nodrag shrink-0 h-6 px-2 rounded flex items-center gap-1 text-2xs text-accent hover:bg-accent/10 transition-colors disabled:opacity-40 disabled:hover:bg-transparent"
                title={t('session.composer.send')}
                disabled={!canSubmit}
                onClick={(event) => {
                  event.stopPropagation();
                  submit();
                }}
              >
                <Send size={11} strokeWidth={2.25} />
                {t('session.composer.send')}
              </button>
            )}
          </div>
          <div className="mt-1 text-2xs text-ink-faint truncate">{t('session.composer.hint')}</div>
        </div>
      )}
    </div>
  );
}
