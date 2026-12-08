import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Loader2, RotateCcw, X } from 'lucide-react';
import { asSessionError, type RedoPreview, type RedoResult } from '../lib/unified/contract';
import type { RedoPartialState } from '../lib/unified/session-canvas';
import { useT, fmt } from '../i18n';

/** The turn a redo would drop. The dialog owns the two dry-runs' presentation;
 *  the canvas owns the child frame and the draft it seeds. */
export interface RedoTarget {
  sessionId: string;
  turnId: string;
  turnIndex: number;
  provider: string;
  cwd?: string;
  title?: string;
}

export interface RedoDialogProps {
  target: RedoTarget | null;
  /** A redo the host already recorded as partial for this turn. Opening the
   *  dialog on it starts at the retry/keep gate, not at a fresh preview. */
  partial?: RedoPartialState;
  onClose: () => void;
  /** The dry-run: affected files, writer fact and the token to confirm. */
  onPreview: (sessionId: string, turnId: string) => Promise<RedoPreview>;
  /** Fork (or mint) the child and restore the files. */
  onConfirm: (sessionId: string, turnId: string, options: RedoConfirmOptions) => Promise<RedoResult>;
  /** Resume a partial redo's kept child; the host skips the fork. */
  onRetry: (sessionId: string, turnId: string, options: RedoConfirmOptions) => Promise<RedoResult>;
  /** Keep the current files after a partial result: seed the kept child's
   *  draft so it can continue. The host record stays partial. */
  onKeep?: (sessionId: string, turnId: string) => void | Promise<void>;
}

export interface RedoConfirmOptions {
  token: string;
  acknowledgeWriter?: boolean;
}

type View = 'loading' | 'confirm' | 'gate';
type Mode = 'redo' | 'retry';

interface Gate {
  files: string[];
  skipped: string[];
  failedStep?: string;
  error?: string;
}

// Redo drops turn N and everything after it, then restores the files turn N
// changed (ADR 0004, #37). Two dry-runs bound by one token: the host re-checks
// the file set after the fork, so a changed preview must be confirmed again.
// The dialog never edits the sent turn; the original question comes back in the
// child's composer instead.
export default function RedoDialog({
  target,
  partial,
  onClose,
  onPreview,
  onConfirm,
  onRetry,
  onKeep,
}: RedoDialogProps) {
  const t = useT();
  // Callback identity changes every App render; the load effect must key on the
  // operation, not on these closures, or it would dry-run on every render.
  const callbacks = useRef({ onPreview, onConfirm, onRetry });
  callbacks.current = { onPreview, onConfirm, onRetry };

  const [view, setView] = useState<View>('loading');
  const [mode, setMode] = useState<Mode>('redo');
  const [preview, setPreview] = useState<RedoPreview | null>(null);
  const [gate, setGate] = useState<Gate | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const targetKey = target ? `${target.sessionId}:${target.turnId}` : null;
  // Opening another turn starts from a clean slate during render, so the first
  // paint is already correct and no stale preview flashes.
  const [lastKey, setLastKey] = useState<string | null>(null);
  if (targetKey !== lastKey) {
    setLastKey(targetKey);
    setMode('redo');
    setPreview(null);
    setGate(null);
    setBusy(false);
    setError(null);
    setChanged(false);
    setAcknowledged(false);
    setAttempt(0);
    if (partial) {
      setView('gate');
      setGate({ files: [...partial.affectedFiles], skipped: [...partial.skippedLinks] });
    } else {
      setView('loading');
    }
  }

  useEffect(() => {
    if (!target || !targetKey || view !== 'loading') return;
    let cancelled = false;
    setBusy(true);
    setError(null);
    callbacks.current.onPreview(target.sessionId, target.turnId)
      .then((next) => {
        if (cancelled) return;
        setPreview(next);
        setView('confirm');
      })
      .catch((failure) => {
        if (!cancelled) setError(asSessionError(failure).message);
      })
      .finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [target, targetKey, view, attempt]);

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

  const finish = (result: RedoResult) => {
    if (result.status === 'complete') {
      onClose();
      return;
    }
    setGate({
      files: result.files,
      skipped: result.skipped,
      failedStep: result.failedStep,
      error: result.error,
    });
    setView('gate');
  };

  /** Keep the current files: seed the kept child's draft and let the person
   *  continue. Nothing else is restored; the host record stays partial. */
  const keepCurrentFiles = async () => {
    if (busy || !target) return;
    if (!onKeep) {
      onClose();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onKeep(target.sessionId, target.turnId);
      onClose();
    } catch (failure) {
      const sessionError = asSessionError(failure);
      setGate((current) => ({
        files: current?.files ?? [],
        skipped: current?.skipped ?? [],
        error: sessionError.message,
      }));
    } finally {
      setBusy(false);
    }
  };

  /** A changed dry-run is not a failure: show the new set and ask again. The
   *  second confirmation is what the token binds to. */
  const handleFailure = (failure: unknown) => {
    const sessionError = asSessionError(failure);
    const detail = (sessionError.detail ?? {}) as Record<string, unknown>;
    const reason = detail.reason;
    const nextToken = typeof detail.token === 'string' ? detail.token : null;
    if ((reason === 'preview-changed' || reason === 'token-mismatch') && nextToken) {
      setPreview({
        turnId: target.turnId,
        token: nextToken,
        files: Array.isArray(detail.files) ? (detail.files as string[]) : [],
        skipped: Array.isArray(detail.skipped) ? (detail.skipped as string[]) : [],
        writer: preview?.writer ?? 'clear',
      });
      setChanged(true);
      setAcknowledged(false);
      setView('confirm');
      setError(null);
      return;
    }
    setError(sessionError.message);
  };

  const blocked = preview?.writer === 'busy'
    || (preview?.writer === 'unverified' && !acknowledged);

  const confirm = async () => {
    if (!preview || busy || blocked) return;
    setBusy(true);
    setError(null);
    setChanged(false);
    try {
      const options: RedoConfirmOptions = {
        token: preview.token,
        ...(preview.writer === 'unverified' ? { acknowledgeWriter: true } : {}),
      };
      const result = mode === 'retry'
        ? await callbacks.current.onRetry(target.sessionId, target.turnId, options)
        : await callbacks.current.onConfirm(target.sessionId, target.turnId, options);
      finish(result);
    } catch (failure) {
      handleFailure(failure);
    } finally {
      setBusy(false);
    }
  };

  /** Retry first dry-runs again: the token from the gate may be stale, and the
   *  writer check must be repeated before resuming the kept child. */
  const startRetry = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await callbacks.current.onPreview(target.sessionId, target.turnId);
      setPreview(next);
      setMode('retry');
      setChanged(false);
      setAcknowledged(false);
      setView('confirm');
    } catch (failure) {
      handleFailure(failure);
    } finally {
      setBusy(false);
    }
  };

  const fileList = (files: readonly string[], label: string) => (
    files.length === 0 ? null : (
      <div className="mb-2" data-session-redo-files>
        <div className="text-2xs font-medium text-ink-muted mb-1">{label}</div>
        <ul className="max-h-32 overflow-y-auto rounded border border-line bg-card divide-y divide-line/60">
          {files.map((file) => (
            <li key={file} className="px-2 py-1 text-2xs font-mono text-ink truncate" title={file}>
              {file}
            </li>
          ))}
        </ul>
      </div>
    )
  );

  return createPortal((
    <div
      className="fixed inset-0 z-[90] bg-ink/25 backdrop-blur-[2px] flex items-center justify-center animate-fade-in"
      onClick={() => { if (!busy) onClose(); }}
      data-session-redo-dialog
    >
      <div
        className="bg-surface rounded-2xl shadow-2xl border border-line w-[min(520px,94vw)] p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-1">
          <div className="text-sm font-semibold text-ink flex items-center gap-2">
            <RotateCcw size={16} strokeWidth={1.75} className="text-accent" />
            {fmt(t('session.redo.title'), { n: target.turnIndex })}
          </div>
          <button
            onClick={() => { if (!busy) onClose(); }}
            className="w-7 h-7 rounded-lg text-ink-faint hover:bg-wash hover:text-ink flex items-center justify-center transition-colors"
            title={t('common.cancel')}
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>

        {view === 'loading' && (
          <div className="py-4 flex items-center gap-2 text-xs text-ink-muted" data-session-redo-loading>
            {busy && <Loader2 size={13} strokeWidth={2} className="animate-spin" />}
            {error ? (
              <span className="text-red-600" data-session-redo-error>{error}</span>
            ) : (
              <span>{t('session.redo.previewing')}</span>
            )}
          </div>
        )}

        {view === 'confirm' && preview && (
          <>
            <p className="text-xs text-ink-muted mb-3 leading-relaxed">
              {mode === 'retry' ? t('session.redo.retryHint') : t('session.redo.hint')}
            </p>
            {changed && (
              <div
                className="text-xs text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3"
                data-session-redo-changed
              >
                {t('session.redo.previewChanged')}
              </div>
            )}
            {fileList(preview.files, t('session.redo.previewTitle'))}
            {fileList(preview.skipped, t('session.redo.skipped'))}
            {preview.files.length === 0 && preview.skipped.length === 0 && (
              <div className="text-xs text-ink-muted mb-3" data-session-redo-empty>
                {t('session.redo.previewEmpty')}
              </div>
            )}
            {preview.writer === 'busy' && (
              <div
                className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3 flex items-start gap-2"
                data-session-redo-busy
              >
                <AlertTriangle size={13} strokeWidth={2} className="mt-0.5 shrink-0" />
                <span>{fmt(t('session.redo.writer.busy'), { cwd: target.cwd ?? '' })}</span>
              </div>
            )}
            {preview.writer === 'unverified' && (
              <div
                className="text-xs text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3"
                data-session-redo-unverified
              >
                <div className="flex items-start gap-2 mb-2">
                  <AlertTriangle size={13} strokeWidth={2} className="mt-0.5 shrink-0" />
                  <span>{fmt(t('session.redo.writer.unverified'), { cwd: target.cwd ?? '' })}</span>
                </div>
                <label className="flex items-start gap-2 text-xs text-ink cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={acknowledged}
                    disabled={busy}
                    onChange={(event) => setAcknowledged(event.target.checked)}
                    data-session-redo-acknowledge
                  />
                  <span>{t('session.redo.acknowledge')}</span>
                </label>
              </div>
            )}
            <p className="text-2xs text-ink-faint leading-relaxed mb-3" data-session-redo-scope>
              {t('session.redo.bashWarning')}
            </p>
          </>
        )}

        {view === 'gate' && gate && (
          <>
            <div
              className="text-xs text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3"
              data-session-redo-partial
            >
              <div className="font-medium mb-1">{t('session.redo.partialTitle')}</div>
              <p className="text-2xs leading-relaxed">
                {fmt(t('session.redo.partialHint'), { n: target.turnIndex })}
              </p>
            </div>
            {fileList(gate.files, t('session.redo.gateRestored'))}
            {fileList(gate.skipped, t('session.redo.gateUnrestored'))}
            {gate.files.length === 0 && gate.skipped.length === 0 && (
              <div className="text-xs text-ink-muted mb-3" data-session-redo-empty>
                {t('session.redo.gateNothing')}
              </div>
            )}
            {gate.error && (
              <div className="text-xs text-red-600 mb-3 break-words" data-session-redo-error>
                {fmt(t('session.redo.partialError'), { message: gate.error })}
              </div>
            )}
          </>
        )}

        {error && view !== 'loading' && (
          <div className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3" data-session-redo-error>
            {fmt(t('session.redo.failed'), { message: error })}
          </div>
        )}

        <div className="flex justify-end gap-2 mt-1">
          {view === 'loading' && error && (
            <button
              onClick={() => { setError(null); setAttempt((value) => value + 1); }}
              disabled={busy}
              className="text-xs text-ink-muted hover:text-ink px-4 py-2 rounded-lg hover:bg-wash transition-colors"
            >
              {t('session.redo.reload')}
            </button>
          )}
          {view === 'gate' && (
            <button
              onClick={() => { void keepCurrentFiles(); }}
              disabled={busy}
              className="text-xs text-ink-muted hover:text-ink px-4 py-2 rounded-lg hover:bg-wash transition-colors"
              data-session-redo-keep
            >
              {t('session.redo.keep')}
            </button>
          )}
          {view === 'gate' && (
            <button
              onClick={() => { void startRetry(); }}
              disabled={busy}
              className="text-xs font-medium text-white bg-accent px-4 py-2 rounded-lg hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
              data-session-redo-retry
            >
              {busy && <Loader2 size={12} strokeWidth={2} className="animate-spin" />}
              {t('session.redo.retry')}
            </button>
          )}
          {view === 'confirm' && (
            <button
              onClick={() => { if (!busy) onClose(); }}
              className="text-xs text-ink-muted hover:text-ink px-4 py-2 rounded-lg hover:bg-wash transition-colors"
            >
              {t('common.cancel')}
            </button>
          )}
          {view === 'confirm' && (
            <button
              onClick={() => { void confirm(); }}
              disabled={busy || blocked}
              className="text-xs font-medium text-white bg-accent px-4 py-2 rounded-lg hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
              data-session-redo-confirm
            >
              {busy && <Loader2 size={12} strokeWidth={2} className="animate-spin" />}
              {mode === 'retry'
                ? t('session.redo.retryConfirm')
                : changed ? t('session.redo.confirmAgain') : t('session.redo.confirm')}
            </button>
          )}
          {view === 'loading' && (
            <button
              onClick={() => { if (!busy) onClose(); }}
              className="text-xs text-ink-muted hover:text-ink px-4 py-2 rounded-lg hover:bg-wash transition-colors"
            >
              {t('common.cancel')}
            </button>
          )}
        </div>
      </div>
    </div>
  ), document.body);
}
