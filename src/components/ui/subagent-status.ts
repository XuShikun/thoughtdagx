import {
  Ban,
  CircleCheck,
  CircleSlash,
  CircleX,
  Clock,
  Loader2,
  ShieldAlert,
  type LucideIcon,
} from 'lucide-react';
import type { MessageKey } from '../../i18n';
import type { SubagentRunStatus } from '../../lib/unified/contract';

/**
 * The one presentation table for the closed status vocabulary (#47/#48). The
 * Agent card, the source-branch badge and the run record all read it, so a
 * status never gains a different label or tone in one place only.
 */
export const SUBAGENT_STATUS_META: Record<
  SubagentRunStatus,
  { key: MessageKey; tone: string; Icon: LucideIcon }
> = {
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
