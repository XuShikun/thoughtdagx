import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitBranch, Loader2, Lock, X } from 'lucide-react';
import { asSessionError, type Link } from '../lib/unified/contract';
import { useT, fmt } from '../i18n';

/** The turn a branch would keep. `isHead` is false when later turns exist:
 *  the working tree may then hold modifications made after this turn. */
export interface BranchTarget {
  sessionId: string;
  turnId: string;
  turnIndex: number;
  provider: string;
  cwd?: string;
  title?: string;
  link: Link;
  isHead: boolean;
}

export interface BranchDialogResult {
  /** The child the host created; present so a failed one can be repaired. */
  sessionId?: string;
  link?: Link;
  warning?: string;
}

export interface BranchDialogProps {
  target: BranchTarget | null;
  onClose: () => void;
  /** Performs the branch. The canvas creates the child frame; the dialog only
   *  reports the outcome. */
  onConfirm: (target: BranchTarget, options: { seed?: 'dsh-context' }) => Promise<BranchDialogResult>;
  /** Replaces an unlinked half-built child with a seeded fork of the same
   *  source turn (#36). Omitted when the canvas cannot repair. */
  onRepair?: (sessionId: string) => Promise<BranchDialogResult>;
}

// Branch keeps the cut turn and everything before it, in a new DSH session
// and a new provider session; the source is untouched (ADR 0004, #36). The
// dialog states the working-tree caveat for a non-head turn and, for a source
// with no provider link, requires an explicit DSH-context seed instead of
// pretending a fork is possible.

export default function BranchDialog({ target, onClose, onConfirm, onRepair }: BranchDialogProps) {
  const t = useT();
  const [seed, setSeed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [failedChildId, setFailedChildId] = useState<string | null>(null);

  // Opening the dialog for another turn starts from a clean slate. Reset
  // during render rather than in an effect: the first paint is already
  // correct and no cascading render is scheduled.
  const targetKey = target ? `${target.sessionId}:${target.turnId}` : null;
  const [lastTargetKey, setLastTargetKey] = useState(targetKey);
  if (targetKey !== lastTargetKey) {
    setLastTargetKey(targetKey);
    setSeed(false);
    setBusy(false);
    setError(null);
    setWarning(null);
    setFailedChildId(null);
  }

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [target, busy, onClose]);

  if (!target) return null;

  const unlinked = target.link !== 'linked';
  const blocked = unlinked && !seed;

  const confirm = async () => {
    if (busy || blocked) return;
    setBusy(true);
    setError(null);
    setWarning(null);
    try {
      const result = await onConfirm(target, seed ? { seed: 'dsh-context' } : {});
      if (result.warning) {
        // The provider fork failed and the DSH child could not be removed:
        // the session exists unlinked, so say so instead of closing silently.
        setWarning(result.warning);
        setFailedChildId(result.sessionId ?? null);
        setBusy(false);
        return;
      }
      onClose();
    } catch (failure) {
      setError(asSessionError(failure).message);
      setBusy(false);
    }
  };

  const repair = async () => {
    if (busy || !failedChildId || !onRepair) return;
    setBusy(true);
    setError(null);
    try {
      // The canvas forks a seeded replacement from the same turn and takes
      // the broken frame off this canvas; the session itself stays in the
      // sidebar for an explicit cleanup.
      await onRepair(failedChildId);
      onClose();
    } catch (failure) {
      setError(asSessionError(failure).message);
      setBusy(false);
    }
  };

  return createPortal((
    <div
      className="fixed inset-0 z-[90] bg-ink/25 backdrop-blur-[2px] flex items-center justify-center animate-fade-in"
      onClick={() => { if (!busy) onClose(); }}
      data-session-branch-dialog
    >
      <div
        className="bg-surface rounded-2xl shadow-2xl border border-line w-[min(520px,94vw)] p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-1">
          <div className="text-sm font-semibold text-ink flex items-center gap-2">
            <GitBranch size={16} strokeWidth={1.75} className="text-accent" />
            {fmt(t('session.branch.title'), { n: target.turnIndex })}
          </div>
          <button
            onClick={() => { if (!busy) onClose(); }}
            className="w-7 h-7 rounded-lg text-ink-faint hover:bg-wash hover:text-ink flex items-center justify-center transition-colors"
            title={t('common.cancel')}
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>
        <p className="text-xs text-ink-muted mb-3 leading-relaxed">
          {t('session.branch.hint')}
        </p>

        {!target.isHead && (
          <div
            className="text-xs text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3"
            data-session-branch-nonhead
          >
            {t('session.branch.nonHeadWarning')}
          </div>
        )}

        {/* Provider and cwd come from the source and are locked: no selector
            is offered in a branch (ADR 0004). */}
        <div className="rounded-lg border border-line bg-wash/60 px-3 py-2 mb-3" data-session-branch-inherited>
          <div className="flex items-center gap-1.5 text-2xs font-medium text-ink-muted mb-1">
            <Lock size={11} strokeWidth={2} />
            {t('session.branch.inheritedLock')}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-2xs text-ink-muted">
            <span>
              {t('session.branch.provider')}
              {': '}
              <span className="font-mono text-ink">{target.provider}</span>
            </span>
            {target.cwd && (
              <span className="min-w-0">
                {t('session.branch.cwd')}
                {': '}
                <span className="font-mono text-ink break-all">{target.cwd}</span>
              </span>
            )}
          </div>
        </div>

        {unlinked && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 mb-3" data-session-branch-unlinked>
            <div className="text-xs font-medium text-amber-700 mb-1">{t('session.branch.unlinkedTitle')}</div>
            <p className="text-2xs text-amber-700 leading-relaxed mb-2">{t('session.branch.unlinkedHint')}</p>
            <label className="flex items-start gap-2 text-xs text-ink cursor-pointer">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={seed}
                disabled={busy}
                onChange={(event) => setSeed(event.target.checked)}
                data-session-branch-seed
              />
              <span>{t('session.branch.seed')}</span>
            </label>
          </div>
        )}

        {error && (
          <div className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3" data-session-branch-error>
            {fmt(t('session.branch.failed'), { message: error })}
          </div>
        )}
        {warning && (
          <div className="text-xs text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3" data-session-branch-warning>
            <p>{warning}</p>
            {failedChildId && onRepair && (
              <p className="mt-1 text-2xs leading-relaxed">{t('session.branch.repairHint')}</p>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 mt-1">
          <button
            onClick={() => { if (!busy) onClose(); }}
            className="text-xs text-ink-muted hover:text-ink px-4 py-2 rounded-lg hover:bg-wash transition-colors"
          >
            {warning ? t('session.detail.close') : t('common.cancel')}
          </button>
          {warning && failedChildId && onRepair && (
            <button
              onClick={() => { void repair(); }}
              disabled={busy}
              className="text-xs font-medium text-white bg-accent px-4 py-2 rounded-lg hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
              data-session-branch-repair
            >
              {busy && <Loader2 size={12} strokeWidth={2} className="animate-spin" />}
              {t('session.branch.repair')}
            </button>
          )}
          {!warning && (
            <button
              onClick={() => { void confirm(); }}
              disabled={busy || blocked}
              className="text-xs font-medium text-white bg-accent px-4 py-2 rounded-lg hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
              data-session-branch-confirm
            >
              {busy && <Loader2 size={12} strokeWidth={2} className="animate-spin" />}
              {t('session.branch.confirm')}
            </button>
          )}
        </div>
      </div>
    </div>
  ), document.body);
}
