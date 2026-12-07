import { ChevronDown, ChevronRight, Settings2, Terminal } from 'lucide-react';
import type { NodeProps } from '@xyflow/react';
import type { ThoughtNode as ThoughtNodeType } from '../types';
import type { SessionFrameData } from '../lib/unified/session-canvas';
import { useT } from '../i18n';
import { isViewerMode } from '../lib/viewer';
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

const runnerLabel = (provider: string): string =>
  provider === 'claude' ? 'Claude Code' : provider;

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export default function SessionFrameNode({ data, selected }: NodeProps<ThoughtNodeType>) {
  const value = data as unknown as SessionFrameData;
  const t = useT();
  const collapsed = value.collapsed;
  const status = STATUS_VIEW[value.status];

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
          className="text-xs font-semibold text-ink truncate max-w-[42%]"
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
          <span className="text-2xs text-ink-muted font-mono truncate min-w-0" title={value.cwd}>
            {baseName(value.cwd)}
          </span>
        )}
        <span className={`text-2xs px-1.5 py-0.5 rounded border shrink-0 ${status.tone}`}>
          {t(status.key)}
        </span>
        <span className="flex-1" />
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
    </div>
  );
}
