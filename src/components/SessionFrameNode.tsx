import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, Download, ExternalLink, FilePlus2, Gauge, Home, Layers, Lock, Minimize2, RotateCcw, Send, Settings2, ShieldAlert, SlidersHorizontal, Square, Terminal, Trash2, Unplug, X } from 'lucide-react';
import type { NodeProps } from '@xyflow/react';
import type { ThoughtNode as ThoughtNodeType } from '../types';
import type { ConvertDisabledReason, MakeHomeDisabledReason, SendDisabledReason, SessionFrameData, SessionStagedChip } from '../lib/unified/session-canvas';
import { CONVERTED_FRAME_ATTR, CONVERTED_FRAME_BORDER, CONVERTED_STATUS_TONE } from '../lib/unified/converted-style';
import { modelIdOf, type PermissionMode } from '../lib/unified/contract';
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
  // Conversion is not a lifecycle end to shout about: the frame is ordinary
  // canvas content now, so the pill stays on the neutral palette (#44).
  converted: { key: 'session.status.converted', tone: CONVERTED_STATUS_TONE },
  orphaned: { key: 'session.status.orphaned', tone: 'bg-red-500/10 text-red-600 border-red-500/30' },
  locked: { key: 'session.status.locked', tone: 'bg-amber-500/10 text-amber-600 border-amber-500/30' },
  divergence: { key: 'session.status.divergence', tone: 'bg-amber-500/10 text-amber-600 border-amber-500/30' },
};

/** An imported session's lock wording (#42): the header pill names the reason,
 *  the banner explains the exit it allows. */
const LOCK_REASON_TEXT: Record<NonNullable<SessionFrameData['lockReason']>, { pill: MessageKey; hint: MessageKey }> = {
  'source-busy': { pill: 'session.lock.source-busy', hint: 'session.import.locked.source-busy' },
  unverified: { pill: 'session.lock.unverified', hint: 'session.import.locked.unverified' },
  'user-override': { pill: 'session.lock.user-override', hint: 'session.import.locked.user-override' },
};

/** One line per concrete blocker; the canvas layer names the code, the UI
 *  localizes it (#32). */
const DISABLED_KEY: Record<SendDisabledReason, MessageKey> = {
  'read-only': 'session.composer.readOnly',
  'read-only-link': 'session.composer.readOnlyLink',
  'no-home': 'session.composer.noHome',
  'lease-conflict': 'session.composer.leaseConflict',
  converted: 'session.composer.converted',
  lifecycle: 'session.composer.lifecycle',
  unsupported: 'session.composer.unsupported',
  'redo-pending': 'session.composer.redoPending',
  divergence: 'session.composer.divergence',
};

/** Why conversion is unavailable (#44). A locked source is still legal: the
 *  conversion never writes to the provider. */
const CONVERT_DISABLED_KEY: Record<ConvertDisabledReason, MessageKey> = {
  'read-only': 'session.convert.disabled.read-only',
  'read-only-link': 'session.convert.disabled.read-only-link',
  'no-home': 'session.convert.disabled.no-home',
  lifecycle: 'session.convert.disabled.lifecycle',
  converted: 'session.convert.disabled.converted',
  running: 'session.convert.disabled.running',
  unsupported: 'session.convert.disabled.unsupported',
};

/** Why "make this the home canvas" is unavailable (#39); the frame still
 *  shows the session as a link, and the tooltip says what blocks the move. */
const MAKE_HOME_DISABLED_KEY: Record<MakeHomeDisabledReason, MessageKey> = {
  'read-only': 'session.home.disabled.read-only',
  'lease-conflict': 'session.home.disabled.lease-conflict',
  running: 'session.home.disabled.running',
  pending: 'session.home.disabled.pending',
  lifecycle: 'session.home.disabled.lifecycle',
  unsupported: 'session.home.disabled.unsupported',
};

const runnerLabel = (provider: string): string =>
  provider === 'claude' ? 'Claude Code' : provider;

const PERMISSION_MODES: readonly PermissionMode[] = ['ask', 'auto', 'allow'];

const PERMISSION_KEY: Record<PermissionMode, MessageKey> = {
  ask: 'session.permission.ask',
  auto: 'session.permission.auto',
  allow: 'session.permission.allow',
};

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** `turn-12` → 12 for the banners; an unexpected id is shown as it is. */
function turnNumber(turnId: string): string {
  const match = /^turn-(\d+)$/.exec(turnId);
  return match ? match[1] : turnId;
}

/** The chip's visible identity, localized around the source name the canvas
 *  supplies (#34). */
function stagedChipLabel(
  chip: SessionStagedChip,
  t: (key: MessageKey) => string,
): string {
  if (chip.kind === 'session-turn') {
    return fmt(t('session.staged.chip.reference'), {
      source: chip.detail ?? t('session.staged.chip.session'),
      n: chip.turnIndex ?? 0,
    });
  }
  if (chip.kind === 'canvas-node') {
    return fmt(t('session.staged.chip.node'), { source: chip.detail ?? '' });
  }
  if (chip.kind === 'note') return t('session.staged.chip.note');
  if (chip.kind === 'file') {
    return fmt(t('session.staged.chip.file'), { source: chip.detail ?? '' });
  }
  return fmt(t('session.staged.chip.link'), { source: chip.detail ?? '' });
}

export default function SessionFrameNode({ data, selected }: NodeProps<ThoughtNodeType>) {
  const value = data as unknown as SessionFrameData;
  const t = useT();
  const [draft, setDraft] = useState('');
  // A redo draft arrives prefilled with the original turn's question. The
  // canvas document owns that question; the local composer mirrors it until
  // the person edits or sends, and never edits the sent turn itself (#37).
  const prefilled = value.draftQuestion ?? '';
  const [lastPrefill, setLastPrefill] = useState(prefilled);
  if (prefilled !== lastPrefill) {
    setLastPrefill(prefilled);
    if (prefilled !== '') setDraft(prefilled);
  }
  const [pathOpen, setPathOpen] = useState(false);
  const [filePath, setFilePath] = useState('');
  const [configOpen, setConfigOpen] = useState(false);
  const [configAnchor, setConfigAnchor] = useState<{ top: number; left: number } | null>(null);
  const configButton = useRef<HTMLButtonElement>(null);
  const configPanel = useRef<HTMLDivElement>(null);
  const showConfigSwitches = value.canSwitchModel || value.canSwitchPermission;
  const collapsed = value.collapsed;

  // The frame clips its contents and sits behind its turn cards, so the
  // switch panel rides a portal anchored to the header button instead of an
  // absolutely positioned child.
  useEffect(() => {
    if (!configOpen) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (configPanel.current?.contains(target) || configButton.current?.contains(target)) return;
      setConfigOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setConfigOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [configOpen]);

  const toggleConfig = () => {
    if (configOpen) {
      setConfigOpen(false);
      return;
    }
    const rect = configButton.current?.getBoundingClientRect();
    const width = 300;
    setConfigAnchor(rect
      ? {
        top: rect.bottom + 6,
        left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
      }
      : { top: 80, left: 80 });
    setConfigOpen(true);
  };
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
  // A pending turn was never a host fact, but it is still a composed
  // question: ADR 0004/0012 require an explicit confirmation before discarding
  // it, and the copy says it will not be replayed (#46).
  const removePending = async (nodeId: string) => {
    const ok = await confirmDialog({
      title: ti('confirm.removePendingTitle'),
      message: ti('confirm.removePendingMsg'),
      confirmLabel: ti('session.pending.remove'),
      danger: true,
    });
    if (ok) value.onRemovePendingTurn?.(value.sessionId, nodeId);
  };
  // Conversion is in place and irreversible. File rewind is the capability
  // the person loses, so the confirmation names it explicitly — louder for a
  // locked source, which is legal to convert precisely because nothing is
  // written to the provider (#44).
  const convert = async () => {
    const ok = await confirmDialog({
      title: ti('confirm.convertTitle'),
      message: value.lockReason ? ti('confirm.convertLockedMsg') : ti('confirm.convertMsg'),
      confirmLabel: ti('session.convert'),
      danger: true,
    });
    if (ok) value.onConvert?.(value.sessionId);
  };
  // Force is the one destructive takeover path: it needs a second, explicit
  // confirmation that names the risk (#42).
  const forceUnlock = async () => {
    const ok = await confirmDialog({
      title: ti('session.import.forceTitle'),
      message: ti('session.import.forceMessage'),
      confirmLabel: ti('session.import.forceUnlock'),
      danger: true,
    });
    if (ok) value.onRecheck?.(value.sessionId, true);
  };
  const ignoreExternal = async () => {
    const ok = await confirmDialog({
      title: ti('session.import.ignoreTitle'),
      message: ti('session.import.ignoreMessage'),
      confirmLabel: ti('session.import.ignore'),
      danger: true,
    });
    if (ok) value.onIgnoreExternalTurns?.(value.sessionId);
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

  const staged = value.stagedChips ?? [];
  const pendingTurns = value.pendingTurns ?? [];
  // Display-only: the payload is never truncated or blocked by this number.
  const estimate = value.estimatePayload?.(value.sessionId, draft);
  const stagePath = () => {
    const path = filePath.trim();
    if (!path) return;
    // Staging a path needs a draft to attach to; typing in the composer is
    // what creates the pending turn (#33).
    if (draft === '') value.onCompose?.(value.sessionId);
    value.onStageFilePath?.(value.sessionId, path);
    setFilePath('');
    setPathOpen(false);
  };

  return (
    <div
      className={`w-full h-full rounded-xl border bg-wash/40 backdrop-blur-[1px] flex flex-col overflow-hidden transition-colors ${
        value.converted
          // A converted frame is ordinary canvas content: a solid neutral
          // stroke, never the accent/lock treatment (#44).
          ? CONVERTED_FRAME_BORDER
          : selected || value.located ? 'border-accent/60 ring-1 ring-accent/30' : 'border-line'
      } ${value.located && !value.converted ? 'ring-2 ring-accent/70 shadow-[0_0_0_4px_rgba(109,93,252,0.12)]' : ''} ${
        value.status === 'tombstone' || value.status === 'unregistered' ? 'opacity-70' : ''
      }`}
      data-session-frame={value.sessionId}
      {...(value.converted ? { [CONVERTED_FRAME_ATTR]: '' } : {})}
      data-session-located={value.located ? '' : undefined}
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
        {value.homeState === 'link' && (
          <button
            className="nodrag text-2xs px-1.5 py-0.5 rounded border border-line bg-wash text-ink-muted hover:text-accent hover:bg-wash/80 shrink-0 flex items-center gap-1"
            title={value.homeCanvasLabel
              ? fmt(t('session.home.openTo'), { canvas: value.homeCanvasLabel })
              : t('session.home.open')}
            data-session-home-link
            onClick={(event) => {
              event.stopPropagation();
              if (value.homeCanvasId) value.onOpenHomeCanvas?.(value.homeCanvasId);
            }}
          >
            <ExternalLink size={10} strokeWidth={2} />
            {t('session.home.link')}
          </button>
        )}
        {!value.converted && value.homeState !== 'home' && (
          value.canMakeHome ? (
            <button
              className="nodrag text-2xs px-1.5 py-0.5 rounded border border-accent/40 bg-accent/10 text-accent hover:bg-accent/20 shrink-0 flex items-center gap-1"
              title={t('session.home.makeHint')}
              data-session-make-home
              onClick={(event) => {
                event.stopPropagation();
                value.onMakeHome?.(value.sessionId);
              }}
            >
              <Home size={10} strokeWidth={2} />
              {t('session.home.make')}
            </button>
          ) : value.homeState === 'none' ? (
            <span
              className="text-2xs px-1.5 py-0.5 rounded border border-line bg-wash text-ink-faint shrink-0 flex items-center gap-1"
              title={MAKE_HOME_DISABLED_KEY[value.makeHomeDisabledReason ?? 'unsupported']}
              data-session-no-home
            >
              <Home size={10} strokeWidth={2} />
              {t('session.home.none')}
            </span>
          ) : null
        )}
        {!value.converted && value.homeState === 'home' && (
          <button
            className={`nodrag text-2xs px-1.5 py-0.5 rounded border shrink-0 flex items-center gap-1 transition-colors ${
              value.canConvert && !value.converting
                ? 'border-line bg-wash text-ink-muted hover:text-accent hover:bg-wash/80'
                : 'border-line bg-wash text-ink-faint cursor-not-allowed'
            }`}
            title={value.canConvert
              ? t('session.convert.hint')
              : t(CONVERT_DISABLED_KEY[value.convertDisabledReason ?? 'unsupported'])}
            data-session-convert
            disabled={!value.canConvert || value.converting}
            onClick={(event) => {
              event.stopPropagation();
              if (value.canConvert && !value.converting) void convert();
            }}
          >
            <Layers size={10} strokeWidth={2} />
            {t('session.convert')}
          </button>
        )}
        {value.makeHomeError && (
          <span
            className="text-2xs px-1.5 py-0.5 rounded border border-red-500/40 bg-red-500/10 text-red-600 shrink-0"
            title={value.makeHomeError}
            data-session-make-home-error
          >
            {t('session.home.failed')}
          </span>
        )}
        {value.cwd && (
          <span className="text-2xs text-ink-muted font-mono truncate max-w-[120px]" title={value.cwd}>
            {baseName(value.cwd)}
          </span>
        )}
        {!value.converted && value.inheritedLock && (
          <span
            className="text-2xs px-1.5 py-0.5 rounded border border-line bg-wash text-ink-muted shrink-0 flex items-center gap-1"
            title={t('session.branch.inheritedLock')}
            data-session-inherited-lock
          >
            <Lock size={10} strokeWidth={2} />
            {t('session.branch.inheritedLock')}
          </span>
        )}
        {!value.converted && value.lockReason && (
          <span
            className="text-2xs px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/10 text-amber-700 shrink-0 flex items-center gap-1"
            title={t(LOCK_REASON_TEXT[value.lockReason].pill)}
            data-session-lock-reason={value.lockReason}
          >
            <Lock size={10} strokeWidth={2} />
            {t(LOCK_REASON_TEXT[value.lockReason].pill)}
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
        {!isViewerMode && showConfigSwitches && (
          <button
            ref={configButton}
            className={`nodrag w-6 h-6 rounded flex items-center justify-center hover:bg-wash transition-colors ${
              configOpen ? 'text-accent' : 'text-ink-faint hover:text-ink'
            }`}
            title={t('session.config.title')}
            data-session-config
            onClick={(event) => {
              event.stopPropagation();
              toggleConfig();
            }}
          >
            <SlidersHorizontal size={14} strokeWidth={1.75} />
          </button>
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
      {!collapsed && !isViewerMode && showConfigSwitches && configOpen && configAnchor
        && createPortal(
          <div
            ref={configPanel}
            className="nodrag nowheel fixed z-50 rounded-lg border border-line bg-card shadow-lg p-2.5 text-xs"
            style={{ top: configAnchor.top, left: configAnchor.left, width: 300 }}
            data-session-config-panel
            onMouseDown={(event) => event.stopPropagation()}
          >
          <div className="flex items-center justify-between mb-2">
            <span className="text-2xs font-semibold uppercase tracking-wide text-ink-muted">
              {t('session.config.title')}
            </span>
            <button
              type="button"
              className="text-2xs text-ink-faint hover:text-ink px-1.5 py-0.5 rounded hover:bg-wash"
              onClick={() => setConfigOpen(false)}
            >
              {t('session.detail.close')}
            </button>
          </div>
          {value.canSwitchModel && (
            <label className="flex items-center gap-2 mb-2">
              <span className="w-20 shrink-0 text-ink-muted">{t('session.config.model')}</span>
              <select
                className="nodrag flex-1 min-w-0 rounded border border-line bg-card px-1.5 py-1 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-accent/40"
                value={modelIdOf(value.model)}
                onChange={(event) => value.onSetModel?.(value.sessionId, event.target.value)}
                aria-label={t('session.config.model')}
              >
                {value.models.length === 0 && (
                  <option value={modelIdOf(value.model)}>{modelIdOf(value.model) || t('session.config.modelEmpty')}</option>
                )}
                {value.models.map((model) => (
                  <option key={model.id} value={model.id} title={model.description}>
                    {model.name || model.id}
                  </option>
                ))}
              </select>
            </label>
          )}
          {value.canSwitchPermission && (
            <label className="flex items-center gap-2">
              <span className="w-20 shrink-0 text-ink-muted">{t('session.config.permission')}</span>
              <select
                className="nodrag flex-1 min-w-0 rounded border border-line bg-card px-1.5 py-1 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-accent/40"
                value={value.permissionMode && PERMISSION_MODES.includes(value.permissionMode)
                  ? value.permissionMode
                  : 'ask'}
                onChange={(event) => value.onSetPermissionMode?.(value.sessionId, event.target.value)}
                aria-label={t('session.config.permission')}
              >
                {PERMISSION_MODES.map((mode) => (
                  <option key={mode} value={mode}>{t(PERMISSION_KEY[mode])}</option>
                ))}
              </select>
            </label>
          )}
          {value.canSwitchPermission && (
            <p className="mt-2 text-2xs leading-snug text-ink-faint" data-session-permission-hint>
              {t('session.config.permissionHint')}
            </p>
          )}
          {value.configError && (
            <p className="mt-2 text-2xs text-red-600 dark:text-red-400 break-words" title={value.configError}>
              {value.configError === 'unsupported' ? t('session.config.unsupported') : value.configError}
            </p>
          )}
          </div>,
          document.body,
        )}
      {/* A pending approval is a reminder, not a control: the ribbon jumps to
          the DSH session, where the composer is the only answer entry (#46). */}
      {!collapsed && (value.approvals?.length ?? 0) > 0 && (
        <button
          type="button"
          className={`nodrag shrink-0 mx-3 mt-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-2xs text-amber-700 flex items-center gap-1.5 text-left ${
            value.canOpenSession ? 'hover:bg-amber-500/20' : 'opacity-80'
          }`}
          disabled={!value.canOpenSession}
          title={value.openSessionDisabledReason
            ? t(`session.openSession.disabled.${value.openSessionDisabledReason}` as MessageKey)
            : t('session.approval.ribbonHint')}
          data-session-approval-ribbon
          onClick={(event) => {
            event.stopPropagation();
            if (value.canOpenSession) value.onOpenSession?.(value.sessionId);
          }}
        >
          <ShieldAlert size={11} strokeWidth={2} className="shrink-0" />
          <span className="flex-1 leading-snug">
            {fmt(t('session.approval.ribbon'), { n: value.approvals?.length ?? 0 })}
          </span>
          <span className="shrink-0 underline">{t('session.approval.ribbonHint')}</span>
        </button>
      )}
      {/* An orphaned record outlives its DSH session; the frame keeps the last
          projection read-only and offers the two explicit exits (#46). */}
      {!collapsed && value.status === 'orphaned' && (
        <div
          className="shrink-0 mx-3 mt-2 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-1.5 text-2xs text-red-700"
          data-session-orphaned
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle size={11} strokeWidth={2} className="shrink-0 mt-0.5" />
            <span className="flex-1 leading-snug">{t('session.orphaned.hint')}</span>
            {!isViewerMode && (
              <span className="shrink-0 flex gap-2">
                {value.canReimport && (
                  <button
                    type="button"
                    className="nodrag underline hover:no-underline flex items-center gap-0.5"
                    onClick={(event) => {
                      event.stopPropagation();
                      value.onReimport?.(value.sessionId);
                    }}
                    data-session-reimport
                  >
                    <Download size={10} strokeWidth={2} />
                    {t('session.orphaned.reimport')}
                  </button>
                )}
                {value.canForget && (
                  <button
                    type="button"
                    className="nodrag underline hover:no-underline flex items-center gap-0.5"
                    onClick={(event) => {
                      event.stopPropagation();
                      value.onForget?.(value.sessionId);
                    }}
                    data-session-forget
                  >
                    <Trash2 size={10} strokeWidth={2} />
                    {t('session.orphaned.forget')}
                  </button>
                )}
              </span>
            )}
          </div>
        </div>
      )}
      {/* The registry lost or refused the record: read-only until it is
          repaired; re-import only when the source is still known (#46). */}
      {!collapsed && value.status === 'unregistered' && (
        <div
          className="shrink-0 mx-3 mt-2 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-1.5 text-2xs text-red-700"
          data-session-unregistered
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle size={11} strokeWidth={2} className="shrink-0 mt-0.5" />
            <span className="flex-1 leading-snug">{t('session.unregistered.hint')}</span>
            {!isViewerMode && value.canReimport && (
              <button
                type="button"
                className="nodrag shrink-0 underline hover:no-underline flex items-center gap-0.5"
                onClick={(event) => {
                  event.stopPropagation();
                  value.onReimport?.(value.sessionId);
                }}
                data-session-reimport
              >
                <Download size={10} strokeWidth={2} />
                {t('session.unregistered.reimport')}
              </button>
            )}
          </div>
        </div>
      )}
      {/* A redo or a standalone file restore moved files back before an
          earlier turn: this conversation no longer describes its working
          tree. The banner names the turn, not the action; only the frame's
          existing unbind action clears it (ADR 0004, #37/#38). */}
      {!collapsed && value.fileStateStaleFromTurnId && (
        <div
          className="shrink-0 mx-3 mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-2xs text-amber-700 flex items-start gap-1.5"
          data-session-stale
        >
          <AlertTriangle size={11} strokeWidth={2} className="shrink-0 mt-0.5" />
          <span className="flex-1 leading-snug">
            {fmt(t('session.redo.staleBanner'), { n: turnNumber(value.fileStateStaleFromTurnId) })}
          </span>
          {!isViewerMode && value.canUnbind && (
            <button
              type="button"
              className="nodrag shrink-0 underline hover:no-underline"
              onClick={(event) => {
                event.stopPropagation();
                void unbind();
              }}
              data-session-stale-unbind
            >
              {t('session.redo.staleUnbind')}
            </button>
          )}
        </div>
      )}
      {/* The host recorded a partial redo: the child was kept, the files were
          only partly restored. Retrying reopens the redo entry for the turn;
          keeping the current files is the gate's other exit (#37). */}
      {!collapsed && value.redoPartial && (
        <div
          className="shrink-0 mx-3 mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-2xs text-amber-700"
          data-session-redo-partial-banner
        >
          <div className="flex items-start gap-1.5">
            <RotateCcw size={11} strokeWidth={2} className="shrink-0 mt-0.5" />
            <span className="flex-1 leading-snug">
              {fmt(t('session.redo.partialBanner'), { n: turnNumber(value.redoPartial.turnId) })}
            </span>
            {!isViewerMode && (
              <span className="shrink-0 flex gap-2">
                <button
                  type="button"
                  className="nodrag underline hover:no-underline"
                  onClick={(event) => {
                    event.stopPropagation();
                    value.onRedo?.(value.sessionId, value.redoPartial!.turnId);
                  }}
                  data-session-redo-partial-retry
                >
                  {t('session.redo.retry')}
                </button>
                <button
                  type="button"
                  className="nodrag underline hover:no-underline"
                  onClick={(event) => {
                    event.stopPropagation();
                    value.onKeepRedo?.(value.sessionId, value.redoPartial!.turnId);
                  }}
                  data-session-redo-partial-keep
                >
                  {t('session.redo.keep')}
                </button>
              </span>
            )}
          </div>
          {value.redoPartial.affectedFiles.length > 0 && (
            <ul className="mt-1 max-h-20 overflow-y-auto font-mono break-all">
              {value.redoPartial.affectedFiles.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
          )}
          {value.redoPartial.skippedLinks.length > 0 && (
            <ul className="mt-1 max-h-20 overflow-y-auto font-mono break-all">
              {value.redoPartial.skippedLinks.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {/* This frame is the kept child of a partial redo. Its working tree does
          not match the prefix it inherited, so it cannot take a turn until the
          person keeps the current files or retries the rewind (#37). */}
      {!collapsed && value.redoGate && (
        <div
          className="shrink-0 mx-3 mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-2xs text-amber-700"
          data-session-redo-gate-banner
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle size={11} strokeWidth={2} className="shrink-0 mt-0.5" />
            <span className="flex-1 leading-snug">{t('session.redo.gateBanner')}</span>
            {!isViewerMode && (
              <span className="shrink-0 flex gap-2">
                <button
                  type="button"
                  className="nodrag underline hover:no-underline"
                  onClick={(event) => {
                    event.stopPropagation();
                    value.onRedo?.(
                      value.redoGate!.sourceSessionId,
                      value.redoGate!.sourceTurnId,
                    );
                  }}
                  data-session-redo-gate-retry
                >
                  {t('session.redo.retry')}
                </button>
                <button
                  type="button"
                  className="nodrag underline hover:no-underline"
                  onClick={(event) => {
                    event.stopPropagation();
                    value.onKeepRedo?.(
                      value.redoGate!.sourceSessionId,
                      value.redoGate!.sourceTurnId,
                    );
                  }}
                  data-session-redo-gate-keep
                >
                  {t('session.redo.keep')}
                </button>
              </span>
            )}
          </div>
        </div>
      )}
      {/* The source moved past the import baseline: writing here would act on
          a session the source no longer matches. Neither exit syncs silently;
          the person picks one (#42). */}
      {/* Conversion outranks the import lifecycle: the source may still be
          divergent, but the frame is ordinary canvas content, so the amber
          exit banner would contradict its neutral styling (#44). */}
      {!collapsed && value.divergence && !value.converted && (
        <div
          className="shrink-0 mx-3 mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-2xs text-amber-700"
          data-session-divergence
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle size={11} strokeWidth={2} className="shrink-0 mt-0.5" />
            <span
              className="flex-1 leading-snug"
              title={fmt(t('session.import.divergenceDetail'), {
                anchor: value.divergence.anchorLeaf,
                provider: value.divergence.providerLeaf,
              })}
            >
              {t('session.import.divergence')}
            </span>
            {!isViewerMode && (
              <span className="shrink-0 flex gap-2">
                {value.canImportGeneration && (
                  <button
                    type="button"
                    className="nodrag underline hover:no-underline"
                    onClick={(event) => {
                      event.stopPropagation();
                      value.onImportGeneration?.(value.sessionId);
                    }}
                    data-session-import-generation
                  >
                    {fmt(t('session.import.reimport'), { n: (value.generation ?? 0) + 1 })}
                  </button>
                )}
                {value.canIgnoreExternalTurns && (
                  <button
                    type="button"
                    className="nodrag underline hover:no-underline"
                    onClick={(event) => {
                      event.stopPropagation();
                      void ignoreExternal();
                    }}
                    data-session-ignore-external
                  >
                    {t('session.import.ignore')}
                  </button>
                )}
              </span>
            )}
          </div>
        </div>
      )}
      {/* A locked import is read-only until the person explicitly rechecks.
          Only an unverified writer offers the force path (#42). */}
      {!collapsed && value.status === 'locked' && (
        <div
          className="shrink-0 mx-3 mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-2xs text-amber-700"
          data-session-locked
        >
          <div className="flex items-start gap-1.5">
            <Lock size={11} strokeWidth={2} className="shrink-0 mt-0.5" />
            <span className="flex-1 leading-snug">
              {value.lockReason
                ? t(LOCK_REASON_TEXT[value.lockReason].hint)
                : t('session.import.locked.generic')}
            </span>
            {!isViewerMode && (
              <span className="shrink-0 flex gap-2">
                {value.canRecheck && (
                  <button
                    type="button"
                    className="nodrag underline hover:no-underline"
                    onClick={(event) => {
                      event.stopPropagation();
                      value.onRecheck?.(value.sessionId, false);
                    }}
                    data-session-recheck
                  >
                    {t('session.import.recheck')}
                  </button>
                )}
                {value.canForceUnlock && (
                  <button
                    type="button"
                    className="nodrag underline hover:no-underline"
                    onClick={(event) => {
                      event.stopPropagation();
                      void forceUnlock();
                    }}
                    data-session-force-unlock
                  >
                    {t('session.import.forceUnlock')}
                  </button>
                )}
              </span>
            )}
          </div>
        </div>
      )}
      {!collapsed && value.status === 'tombstone' && (
        <div
          className="shrink-0 mx-3 mt-2 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-1.5 text-2xs text-red-700"
          data-session-tombstone
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle size={11} strokeWidth={2} className="shrink-0 mt-0.5" />
            <span className="flex-1 leading-snug">{t('session.status.tombstoneHint')}</span>
            {!isViewerMode && value.canUnbind && (
              <button
                type="button"
                className="nodrag shrink-0 underline hover:no-underline"
                onClick={(event) => {
                  event.stopPropagation();
                  void unbind();
                }}
                data-session-tombstone-unbind
              >
                {t('session.tombstone.unbind')}
              </button>
            )}
          </div>
        </div>
      )}
      {/* A pending node a demoted home can no longer send is kept, marked
          read-only with its reason, and removable. The canvas never replays
          it on its own (#46). */}
      {!collapsed && pendingTurns.length > 0 && (
        <ul className="shrink-0 mx-3 mt-2 space-y-1" data-session-pending-turns>
          {pendingTurns.map((pending) => (
            <li
              key={pending.nodeId}
              className="rounded border border-line bg-card/70 px-2 py-1 text-2xs"
              data-session-pending-turn={pending.nodeId}
            >
              <div className="flex items-start gap-1.5">
                <span className="shrink-0 text-ink-faint font-mono">
                  {fmt(t('session.pending.label'), { n: pending.index })}
                </span>
                <span className="flex-1 min-w-0 text-ink-muted whitespace-pre-wrap [overflow-wrap:anywhere] line-clamp-2">
                  {pending.question || t('session.composer.placeholder')}
                </span>
                {!isViewerMode && pending.canRemove && (
                  <button
                    type="button"
                    className="nodrag shrink-0 text-ink-faint hover:text-red-500 flex items-center gap-0.5"
                    title={t('session.pending.remove')}
                    onClick={(event) => {
                      event.stopPropagation();
                      void removePending(pending.nodeId);
                    }}
                    data-session-pending-remove
                  >
                    <X size={10} strokeWidth={2.25} />
                    {t('session.pending.remove')}
                  </button>
                )}
              </div>
              {pending.readOnlyReason && (
                <div className="mt-0.5 text-ink-faint" data-session-pending-reason>
                  {t(DISABLED_KEY[pending.readOnlyReason])}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {!collapsed && value.status === 'tombstone' && value.pendingCount === 0 && (
        <div className="flex-1" />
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
          {staged.length > 0 && (
            <ul className="mb-1 flex flex-wrap gap-1" data-session-staged>
              {staged.map((chip, index) => {
                const label = stagedChipLabel(chip, t);
                // A covered reference is still shown, but not struck through:
                // it is included in the payload, just by a deeper reference.
                const included = chip.omittedReason === 'included';
                return (
                <li
                  key={chip.sourceId}
                  className={`flex items-center gap-0.5 rounded border px-1 py-0.5 text-2xs ${
                    included
                      ? 'border-accent/30 bg-accent/5 text-ink-muted'
                      : chip.omittedReason
                        ? 'border-line bg-wash text-ink-faint line-through'
                        : chip.sensitivePath
                          ? 'border-amber-500/40 bg-amber-500/10 text-amber-700'
                          : 'border-line bg-card text-ink-muted'
                  }`}
                  title={[
                    label,
                    chip.sensitivePath ? t('session.staged.sensitive') : '',
                    chip.fileStateStale ? t('session.staged.stale') : '',
                  ].filter(Boolean).join('\n')}
                  data-session-staged-chip={chip.sourceId}
                  data-session-staged-kind={chip.kind}
                >
                  <span className="max-w-[150px] truncate">{label}</span>
                  {chip.fromTurnIndex !== undefined && (
                    <span
                      className="ml-1 shrink-0 text-ink-faint"
                      title={fmt(t('session.redo.fromTurn'), { n: chip.fromTurnIndex })}
                      data-session-staged-from-turn={chip.fromTurnIndex}
                    >
                      {fmt(t('session.redo.fromTurn'), { n: chip.fromTurnIndex })}
                    </span>
                  )}
                  {chip.omittedReason && (
                    <span className="ml-1 shrink-0">
                      {t(`session.staged.omit.${chip.omittedReason}` as MessageKey)}
                    </span>
                  )}
                  {chip.sensitivePath && <span className="ml-1 shrink-0">⚠</span>}
                  {chip.fileStateStale && <span className="ml-1 shrink-0">•</span>}
                  <button
                    type="button"
                    className="nodrag ml-0.5 rounded p-0.5 text-ink-faint hover:bg-wash hover:text-ink disabled:opacity-30"
                    title={t('session.staged.moveUp')}
                    disabled={index === 0}
                    onClick={(event) => {
                      event.stopPropagation();
                      value.onMoveStagedSource?.(value.sessionId, chip.sourceId, -1);
                    }}
                  >
                    <ChevronLeft size={10} strokeWidth={2.25} />
                  </button>
                  <button
                    type="button"
                    className="nodrag rounded p-0.5 text-ink-faint hover:bg-wash hover:text-ink disabled:opacity-30"
                    title={t('session.staged.moveDown')}
                    disabled={index === staged.length - 1}
                    onClick={(event) => {
                      event.stopPropagation();
                      value.onMoveStagedSource?.(value.sessionId, chip.sourceId, 1);
                    }}
                  >
                    <ChevronRight size={10} strokeWidth={2.25} />
                  </button>
                  <button
                    type="button"
                    className="nodrag rounded p-0.5 text-ink-faint hover:bg-wash hover:text-red-500"
                    title={t('session.staged.remove')}
                    onClick={(event) => {
                      event.stopPropagation();
                      value.onUnstageSource?.(value.sessionId, chip.sourceId);
                    }}
                  >
                    <X size={10} strokeWidth={2.25} />
                  </button>
                </li>
                );
              })}
            </ul>
          )}
          {estimate && (
            <div className="mb-1 text-2xs text-ink-faint font-mono" data-session-estimate>
              {fmt(t('session.staged.estimate'), {
                context: estimate.context,
                question: estimate.question,
                items: estimate.items,
              })}
            </div>
          )}
          <div className="mb-1 flex items-center gap-1.5">
            {pathOpen ? (
              <>
                <input
                  autoFocus
                  value={filePath}
                  onChange={(event) => setFilePath(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      stagePath();
                    } else if (event.key === 'Escape') {
                      setPathOpen(false);
                      setFilePath('');
                    }
                  }}
                  placeholder={t('session.staged.filePathPlaceholder')}
                  aria-label={t('session.staged.filePath')}
                  className="nodrag nowheel flex-1 min-w-0 rounded border border-line bg-card px-1.5 py-0.5 text-2xs font-mono text-ink placeholder:text-ink-faint focus:outline-none focus:ring-1 focus:ring-accent/40"
                />
                <button
                  type="button"
                  className="nodrag shrink-0 rounded px-1.5 py-0.5 text-2xs text-accent hover:bg-accent/10 disabled:opacity-40"
                  disabled={filePath.trim() === ''}
                  onClick={(event) => {
                    event.stopPropagation();
                    stagePath();
                  }}
                >
                  {t('session.staged.addPath')}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="nodrag flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-ink-faint hover:bg-wash hover:text-ink"
                onClick={(event) => {
                  event.stopPropagation();
                  setPathOpen(true);
                }}
              >
                <FilePlus2 size={11} strokeWidth={1.75} />
                {t('session.staged.filePath')}
              </button>
            )}
          </div>
          <div className="flex items-end gap-1.5 rounded-lg border border-line bg-card/95 p-1.5">
            <textarea
              rows={1}
              value={draft}
              onChange={(event) => {
                const next = event.target.value;
                // The first keystroke creates the pending turn an injection
                // can target before the question is sent (#33). Emptying the
                // composer drops that draft again unless it carries an edge.
                if (draft === '' && next !== '') value.onCompose?.(value.sessionId);
                if (draft !== '' && next === '') value.onDiscardDraft?.(value.sessionId);
                setDraft(next);
              }}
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
