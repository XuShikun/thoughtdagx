import { Circle, CircleCheck, CircleX, ExternalLink, GitBranch, History, Info, Loader2, Minimize2, Pencil, RotateCcw, ShieldAlert, Wrench } from 'lucide-react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { ThoughtNode as ThoughtNodeType } from '../types';
import type { OpenSessionDisabledReason, RedoDisabledReason, RestoreDisabledReason, SessionTurnData } from '../lib/unified/session-canvas';
import { CONVERTED_TURN_ATTR } from '../lib/unified/converted-style';
import { useZoomTier } from '../lib/use-map-mode';
import { useT, fmt } from '../i18n';
import type { MessageKey } from '../i18n';
import AgentCard from './ui/AgentCard';

// One DSH turn is one card: the question, the answer (or its live text), and
// the tool activity. Usage and compaction are session facts, not card content
// — those stay in the projection and are read elsewhere.

const STATUS_KEY: Record<SessionTurnData['status'], MessageKey> = {
  pending: 'session.turn.pending',
  running: 'session.turn.running',
  completed: 'session.turn.completed',
  failed: 'session.turn.failed',
  cancelled: 'session.turn.cancelled',
  interrupted: 'session.turn.interrupted',
  unavailable: 'session.turn.unavailable',
};

const TOOL_LIMIT = 4;

/** Why the redo entry is unavailable. A concrete reason is better than a
 *  missing control: the person can tell a running turn from a missing
 *  checkpoint (#37). */
const REDO_DISABLED_KEY: Record<RedoDisabledReason, MessageKey> = {
  'read-only': 'session.redo.disabled.read-only',
  'read-only-link': 'session.redo.disabled.read-only-link',
  'no-home': 'session.redo.disabled.no-home',
  'lease-conflict': 'session.redo.disabled.lease-conflict',
  divergence: 'session.redo.disabled.divergence',
  lifecycle: 'session.redo.disabled.lifecycle',
  unsupported: 'session.redo.disabled.unsupported',
  'not-completed': 'session.redo.disabled.not-completed',
  'turn-in-progress': 'session.redo.disabled.turn-in-progress',
  'missing-anchor': 'session.redo.disabled.missing-anchor',
  'inherited-no-checkpoint': 'session.redo.disabled.inherited-no-checkpoint',
  'missing-checkpoint': 'session.redo.disabled.missing-checkpoint',
};

/** The same blockers, worded for the standalone restore (#38). */
const RESTORE_DISABLED_KEY: Record<RestoreDisabledReason, MessageKey> = {
  'read-only': 'session.restore.disabled.read-only',
  'read-only-link': 'session.restore.disabled.read-only-link',
  'no-home': 'session.restore.disabled.no-home',
  'lease-conflict': 'session.restore.disabled.lease-conflict',
  divergence: 'session.restore.disabled.divergence',
  lifecycle: 'session.restore.disabled.lifecycle',
  unsupported: 'session.restore.disabled.unsupported',
  'not-completed': 'session.restore.disabled.not-completed',
  'turn-in-progress': 'session.restore.disabled.turn-in-progress',
  'missing-anchor': 'session.restore.disabled.missing-anchor',
  'inherited-no-checkpoint': 'session.restore.disabled.inherited-no-checkpoint',
  'missing-checkpoint': 'session.restore.disabled.missing-checkpoint',
};

/** Why "open in session" is unavailable at the map tier (#46); the card still
 *  shows the summary, it just cannot leave for a dead DSH session. */
const OPEN_DISABLED_KEY: Record<OpenSessionDisabledReason, MessageKey> = {
  orphaned: 'session.openSession.disabled.orphaned',
  unregistered: 'session.openSession.disabled.unregistered',
  tombstone: 'session.openSession.disabled.tombstone',
  unavailable: 'session.openSession.disabled.unavailable',
};

function preview(text: string, limit = 900): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export default function SessionTurnNode({ data, selected }: NodeProps<ThoughtNodeType>) {
  const value = data as unknown as SessionTurnData;
  const t = useT();
  const tier = useZoomTier();
  const running = value.status === 'running' || value.status === 'pending';
  const answer = value.answer ?? value.transientText;
  const tools = value.tools.slice(0, TOOL_LIMIT);
  const extra = value.tools.length - tools.length;
  // The map/glyph tiers show a read-only takeaway, not the Q&A body. Thinking
  // and tool output never reach this card (#46).
  const map = value.map;
  const approvalPending = value.approval !== undefined && value.approval.decision === undefined;
  const openDisabled = value.openSessionDisabledReason;
  const canOpen = value.canOpenSession && !openDisabled;

  if (tier !== 'work') {
    return (
      <div
        className={`relative w-full h-full rounded-xl border bg-card shadow-sm flex flex-col overflow-hidden ${
          selected ? 'border-accent/60 ring-1 ring-accent/30' : 'border-line'
        } ${value.status === 'unavailable' ? 'opacity-70 border-dashed' : ''}`}
        data-session-turn={value.turnId}
        {...(value.converted ? { [CONVERTED_TURN_ATTR]: '' } : {})}
        data-session-turn-map
      >
        {approvalPending && (
          <span
            className="absolute -top-1.5 -right-1.5 z-10 w-4 h-4 rounded-full bg-amber-500 text-white flex items-center justify-center shadow"
            title={t('session.approval.pendingBadge')}
            data-session-approval-badge
          >
            <ShieldAlert size={9} strokeWidth={2.5} />
          </span>
        )}
        <div className="h-7 shrink-0 px-2.5 flex items-center gap-1.5 border-b border-line/70 bg-surface/60">
          <span className="text-2xs font-mono text-ink-faint">#{value.index}</span>
          <span className="text-2xs text-ink-muted flex items-center gap-1">
            {running && <Loader2 size={10} strokeWidth={2} className="animate-spin" />}
            {value.status === 'completed' && <CircleCheck size={10} strokeWidth={2} className="text-emerald-600" />}
            {(value.status === 'failed' || value.status === 'cancelled') && <CircleX size={10} strokeWidth={2} className="text-red-500" />}
            {t(STATUS_KEY[value.status])}
          </span>
          <span className="flex-1" />
          {approvalPending && (
            <span className="text-2xs text-amber-700 flex items-center gap-0.5">
              <ShieldAlert size={9} strokeWidth={2} />
              {t('session.approval.pendingBadge')}
            </span>
          )}
        </div>
        <div className="flex-1 min-h-0 px-2.5 py-1.5 flex flex-col gap-1">
          {map.question && (
            <div className="text-2xs font-medium text-ink line-clamp-2 [overflow-wrap:anywhere]">
              {map.question}
            </div>
          )}
          {map.answer && (
            <div className="text-2xs text-ink-muted line-clamp-3 [overflow-wrap:anywhere]">
              {map.answer}
            </div>
          )}
          <span className="flex-1" />
          <div className="text-2xs text-ink-faint flex items-center gap-2 flex-wrap">
            {map.tools.length > 0 && (
              <span title={map.tools.join(', ')}>
                {t('session.map.tools')} {map.tools.length}
              </span>
            )}
            {map.files.length > 0 && (
              <span title={map.files.join('\n')}>
                {t('session.map.files')} {map.files.length}
              </span>
            )}
            {map.tokens !== undefined && (
              <span className="font-mono">{map.tokens.toLocaleString()} {t('session.map.tokens')}</span>
            )}
            {map.costUsd !== undefined && (
              <span className="font-mono">{fmt(t('session.usage.costValue'), { value: map.costUsd })}</span>
            )}
          </div>
        </div>
        <div className="shrink-0 px-2.5 pb-1.5 flex items-center gap-2">
          {approvalPending ? (
            // The canvas never answers: this leaves for the composer.
            <button
              type="button"
              disabled={!canOpen}
              className={`nodrag text-2xs px-1.5 py-0.5 rounded border ${
                canOpen
                  ? 'border-amber-500/40 text-amber-700 hover:bg-amber-500/10'
                  : 'border-line text-ink-faint/50 cursor-not-allowed'
              }`}
              title={!canOpen && openDisabled ? t(OPEN_DISABLED_KEY[openDisabled]) : t('session.map.handleApproval')}
              data-session-map-approval
              onClick={(event) => {
                event.stopPropagation();
                if (canOpen) value.onOpenSession?.(value.sessionId);
              }}
            >
              {t('session.map.handleApproval')}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="nodrag text-2xs text-ink-muted hover:text-accent px-1.5 py-0.5 rounded hover:bg-wash"
                data-session-map-detail
                onClick={(event) => {
                  event.stopPropagation();
                  value.onOpenDetail?.(value.sessionId, value.turnId);
                }}
              >
                {t('session.map.openDetail')}
              </button>
              <button
                type="button"
                disabled={!canOpen}
                className={`nodrag text-2xs px-1.5 py-0.5 rounded flex items-center gap-0.5 ${
                  canOpen
                    ? 'text-accent hover:bg-accent/10'
                    : 'text-ink-faint/50 cursor-not-allowed'
                }`}
                title={!canOpen && openDisabled ? t(OPEN_DISABLED_KEY[openDisabled]) : t('session.map.openSession')}
                data-session-map-open
                onClick={(event) => {
                  event.stopPropagation();
                  if (canOpen) value.onOpenSession?.(value.sessionId);
                }}
              >
                <ExternalLink size={9} strokeWidth={2} />
                {t('session.map.openSession')}
              </button>
            </>
          )}
        </div>
        <Handle
          type="source"
          position={Position.Right}
          id="reference"
          isConnectable={false}
          className="!bg-accent !border-2 !border-white tdag-handle !w-3.5 !h-3.5"
        />
        <Handle
          type="target"
          position={Position.Top}
          id="top"
          isConnectable={false}
          className="!bg-transparent !w-0 !h-0 !border-0 !pointer-events-none"
        />
      </div>
    );
  }

  return (
    <div
      className={`relative w-full h-full rounded-xl border bg-card shadow-sm flex flex-col overflow-hidden ${
        selected ? 'border-accent/60 ring-1 ring-accent/30' : 'border-line'
      } ${value.status === 'unavailable' ? 'opacity-70 border-dashed' : ''}`}
      data-session-turn={value.turnId}
      {...(value.converted ? { [CONVERTED_TURN_ATTR]: '' } : {})}
    >
      {/* The corner badge is the turn-level approval reminder; the frame
          ribbon and the sidebar carry the same signal at their levels (#46). */}
      {approvalPending && (
        <span
          className="absolute -top-1.5 -right-1.5 z-10 w-4 h-4 rounded-full bg-amber-500 text-white flex items-center justify-center shadow"
          title={t('session.approval.pendingBadge')}
          data-session-approval-badge
        >
          <ShieldAlert size={9} strokeWidth={2.5} />
        </span>
      )}
      <div className="h-9 shrink-0 px-3 flex items-center gap-2 border-b border-line/70 bg-surface/60">
        <span className="text-2xs font-mono text-ink-faint">#{value.index}</span>
        {value.detail.compactedBefore && (
          <span
            className="text-amber-600 flex items-center"
            title={t('session.turn.compactedBefore')}
            data-session-compaction-tick
          >
            <Minimize2 size={11} strokeWidth={2} />
          </span>
        )}
        <span className="text-2xs text-ink-muted flex items-center gap-1">
          {running && <Loader2 size={12} strokeWidth={2} className="animate-spin" />}
          {value.status === 'completed' && <CircleCheck size={12} strokeWidth={2} className="text-emerald-600" />}
          {(value.status === 'failed' || value.status === 'cancelled') && <CircleX size={12} strokeWidth={2} className="text-red-500" />}
          {(value.status === 'pending' || value.status === 'interrupted' || value.status === 'unavailable') && (
            <Circle size={10} strokeWidth={2} className="text-ink-faint" />
          )}
          {t(STATUS_KEY[value.status])}
        </span>
        <span className="flex-1" />
        {value.tools.length > 0 && (
          <span className="text-2xs text-ink-faint flex items-center gap-1">
            <Wrench size={11} strokeWidth={1.75} /> {value.tools.length}
          </span>
        )}
        {value.canBranch && (
          <button
            type="button"
            className="nodrag text-ink-faint hover:text-accent w-5 h-5 rounded flex items-center justify-center hover:bg-wash transition-colors"
            title={t('session.branch.action')}
            aria-label={t('session.branch.action')}
            data-session-branch
            onClick={(event) => {
              event.stopPropagation();
              value.onBranch?.(value.sessionId, value.turnId);
            }}
          >
            <GitBranch size={12} strokeWidth={1.75} />
          </button>
        )}
        {value.status === 'completed' && (value.canRedo || value.redoDisabledReason) && (
          <button
            type="button"
            disabled={!value.canRedo}
            className={`nodrag w-5 h-5 rounded flex items-center justify-center transition-colors ${
              value.canRedo
                ? 'text-ink-faint hover:text-accent hover:bg-wash'
                : 'text-ink-faint/50 cursor-not-allowed'
            }`}
            title={value.canRedo
              ? t('session.redo.action')
              : t(REDO_DISABLED_KEY[value.redoDisabledReason ?? 'unsupported'])}
            aria-label={t('session.redo.action')}
            data-session-redo
            data-session-redo-disabled={value.canRedo ? undefined : value.redoDisabledReason}
            onClick={(event) => {
              event.stopPropagation();
              if (value.canRedo) value.onRedo?.(value.sessionId, value.turnId);
            }}
          >
            <RotateCcw size={12} strokeWidth={1.75} />
          </button>
        )}
        {value.status === 'completed' && (value.canRestore || value.restoreDisabledReason) && (
          <button
            type="button"
            disabled={!value.canRestore}
            className={`nodrag w-5 h-5 rounded flex items-center justify-center transition-colors ${
              value.canRestore
                ? 'text-ink-faint hover:text-accent hover:bg-wash'
                : 'text-ink-faint/50 cursor-not-allowed'
            }`}
            title={value.canRestore
              ? t('session.restore.action')
              : t(RESTORE_DISABLED_KEY[value.restoreDisabledReason ?? 'unsupported'])}
            aria-label={t('session.restore.action')}
            data-session-restore
            data-session-restore-disabled={value.canRestore ? undefined : value.restoreDisabledReason}
            onClick={(event) => {
              event.stopPropagation();
              if (value.canRestore) value.onRestoreFiles?.(value.sessionId, value.turnId);
            }}
          >
            <History size={12} strokeWidth={1.75} />
          </button>
        )}
        <button
          type="button"
          className="nodrag text-ink-faint hover:text-accent w-5 h-5 rounded flex items-center justify-center hover:bg-wash transition-colors"
          title={t('session.turn.detail')}
          aria-label={t('session.turn.detail')}
          data-session-detail
          onClick={(event) => {
            event.stopPropagation();
            value.onOpenDetail?.(value.sessionId, value.turnId);
          }}
        >
          <Info size={12} strokeWidth={1.75} />
        </button>
      </div>

      {value.question && (
        <div className="px-3 pt-2 flex items-start gap-1">
          {/* Editing a sent query opens the redo entry prefilled with it; the
              sent turn itself is never edited in place (#37). */}
          <button
            type="button"
            className={`nodrag text-left text-xs font-medium whitespace-pre-wrap [overflow-wrap:anywhere] line-clamp-3 min-w-0 flex-1 ${
              value.canRedo ? 'text-ink hover:text-accent cursor-pointer' : 'text-ink cursor-default'
            }`}
            title={value.canRedo
              ? t('session.redo.editQuestion')
              : value.redoDisabledReason
                ? t(REDO_DISABLED_KEY[value.redoDisabledReason])
                : undefined}
            aria-label={t('session.redo.editQuestion')}
            data-session-question
            onClick={(event) => {
              event.stopPropagation();
              if (value.canRedo) value.onEditQuestion?.(value.sessionId, value.turnId);
            }}
          >
            {value.question}
          </button>
          {value.canRedo && (
            <Pencil size={10} strokeWidth={2} className="shrink-0 mt-0.5 text-ink-faint" aria-hidden />
          )}
        </div>
      )}

      <div className="flex-1 min-h-0 px-3 py-2 text-xs text-ink-muted leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] overflow-hidden">
        {value.status === 'unavailable'
          ? t('session.turn.unavailableHint')
          : answer
            ? preview(answer)
            : running
              ? (value.transientThinking ? t('session.turn.thinking') : t('session.turn.waiting'))
              : ''}
      </div>

      {value.subagentRuns && value.subagentRuns.length > 0 && (
        <div className="shrink-0 px-3 pb-2">
          <AgentCard
            runs={value.subagentRuns}
            onCancel={(runId) => value.onCancelSubagent?.(value.sessionId, runId)}
            onRetry={(runId) => value.onRetrySubagent?.(value.sessionId, runId)}
            canRetrySubagent={value.canRetrySubagent}
            focusRunId={value.focusedSubagentRunId}
            focusToken={value.subagentFocusToken}
          />
        </div>
      )}
      {value.subagentError && !value.subagentRuns?.length && (
        <div className="shrink-0 px-3 pb-2 text-2xs text-red-600 whitespace-pre-wrap [overflow-wrap:anywhere]" data-subagent-dispatch-error>
          {fmt(t('session.subagent.dispatchError'), { error: value.subagentError })}
        </div>
      )}

      {tools.length > 0 && (
        <div className="shrink-0 px-3 pb-2 flex flex-wrap gap-1">
          {tools.map((tool) => (
            <span
              key={tool.id}
              className={`text-2xs font-mono px-1.5 py-0.5 rounded border ${
                tool.status === 'failed' ? 'border-red-500/30 text-red-600 bg-red-500/5'
                  : tool.status === 'running' ? 'border-accent/30 text-accent bg-accent/5'
                    : 'border-line text-ink-muted bg-wash'
              }`}
              title={tool.result ?? undefined}
            >
              {tool.name}
            </span>
          ))}
          {extra > 0 && (
            <span className="text-2xs text-ink-faint px-1">{fmt(t('session.toolsMore'), { n: extra })}</span>
          )}
        </div>
      )}

      {/* A completed turn can source a reference; a pending turn accepts
          injections from canvas nodes. Neither port implies a depth: the
          gesture picks the stroke once (#33). */}
      {(value.status === 'completed' || value.status === 'unavailable') && (
        <Handle
          type="source"
          position={Position.Right}
          id="reference"
          // An unavailable turn still carries persisted references, but it
          // cannot source a new one: only completed turns have an answer.
          isConnectable={value.status === 'completed'}
          className="!bg-accent !border-2 !border-white tdag-handle !w-3.5 !h-3.5"
        />
      )}
      {value.status === 'pending' && (
        <Handle
          type="target"
          position={Position.Left}
          id="inject"
          className="!bg-accent !border-2 !border-white tdag-handle !w-3.5 !h-3.5"
        />
      )}
      {/* Continuation edges enter a turn from the top like the project
          grammar; no manual gesture makes one, so the port is inert. */}
      <Handle
        type="target"
        position={Position.Top}
        id="top"
        isConnectable={false}
        className="!bg-transparent !w-0 !h-0 !border-0 !pointer-events-none"
      />
    </div>
  );
}
