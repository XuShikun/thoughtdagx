import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, History, Loader2, X } from 'lucide-react';
import { asSessionError, type RewindPreview, type RewindResult } from '../lib/unified/contract';
import { useT, fmt } from '../i18n';

/** The turn whose files would be restored. The dialog never forks and never
 *  touches the conversation; it only asks the host to rewind the working tree
 *  (#38). */
export interface RestoreTarget {
  sessionId: string;
  turnId: string;
  turnIndex: number;
  provider: string;
  cwd?: string;
  title?: string;
}

export interface RestoreConfirmOptions {
  token: string;
  acknowledgeWriter?: boolean;
}

export interface RestoreFilesDialogProps {
  target: RestoreTarget | null;
  onClose: () => void;
  /** The dry-run: affected files, writer fact and the token to confirm. */
  onPreview: (sessionId: string, turnId: string) => Promise<RewindPreview>;
  /** Restore the files in place. No child session is created. */
  onConfirm: (
    sessionId: string,
    turnId: string,
    options: RestoreConfirmOptions,
  ) => Promise<RewindResult>;
}

type View = 'loading' | 'confirm' | 'partial';

interface RestorePartial {
  files: string[];
  skipped: string[];
}

// Standalone file restore (#38): put back the files one turn wrote to their
// state before its user message. This is the advanced repair action for an
// owned session; it creates no session and leaves the conversation at the
// head. The dialog says plainly that shell/external edits are not undone.
export default function RestoreFilesDialog({
  target,
  onClose,
  onPreview,
  onConfirm,
}: RestoreFilesDialogProps) {
  const t = useT();
  const callbacks = useRef({ onPreview, onConfirm });
  callbacks.current = { onPreview, onConfirm };

  const [view, setView] = useState<View>('loading');
  const [preview, setPreview] = useState<RewindPreview | null>(null);
  const [partial, setPartial] = useState<RestorePartial | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const targetKey = target ? `${target.sessionId}:${target.turnId}` : null;
  const [lastKey, setLastKey] = useState<string | null>(null);
  if (targetKey !== lastKey) {
    setLastKey(targetKey);
    setPreview(null);
    setPartial(null);
    setBusy(false);
    setError(null);
    setChanged(false);
    setAcknowledged(false);
    setAttempt(0);
    setView('loading');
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

  /** A changed dry-run is not a failure: show the new set and ask again. The
   *  host's second dry-run is what the token binds to. */
  const handleFailure = (failure: unknown) => {
    const sessionError = asSessionError(failure);
    const detail = (sessionError.detail ?? {}) as Record<string, unknown>;
    const nextToken = typeof detail.token === 'string' ? detail.token : null;
    if (detail.reason === 'token-mismatch' && nextToken) {
      // The host's new dry-run also re-checks the writer; take its fact rather
      // than re-rendering a now-busy cwd as clear.
      const writer = detail.writer;
      setPreview({
        turnId: target.turnId,
        token: nextToken,
        files: Array.isArray(detail.files) ? (detail.files as string[]) : [],
        skipped: Array.isArray(detail.skipped) ? (detail.skipped as string[]) : [],
        writer: writer === 'busy' || writer === 'unverified' || writer === 'clear'
          ? writer
          : preview?.writer ?? 'clear',
        checkpointOwner: typeof detail.checkpointOwner === 'string'
          ? detail.checkpointOwner
          : preview?.checkpointOwner ?? 'child-native',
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
      const result = await callbacks.current.onConfirm(target.sessionId, target.turnId, {
        token: preview.token,
        ...(preview.writer === 'unverified' ? { acknowledgeWriter: true } : {}),
      });
      if (result.status === 'partial') {
        setPartial({ files: result.files, skipped: result.skipped });
        setView('partial');
        return;
      }
      onClose();
    } catch (failure) {
      handleFailure(failure);
    } finally {
      setBusy(false);
    }
  };

  const fileList = (files: readonly string[], label: string) => (
    files.length === 0 ? null : (
      <div className="mb-2" data-session-restore-files>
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
      data-session-restore-dialog
    >
      <div
        className="bg-surface rounded-2xl shadow-2xl border border-line w-[min(520px,94vw)] p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-1">
          <div className="text-sm font-semibold text-ink flex items-center gap-2">
            <History size={16} strokeWidth={1.75} className="text-accent" />
            {fmt(t('session.restore.title'), { n: target.turnIndex })}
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
          <div className="py-4 flex items-center gap-2 text-xs text-ink-muted" data-session-restore-loading>
            {busy && <Loader2 size={13} strokeWidth={2} className="animate-spin" />}
            {error ? (
              <span className="text-red-600" data-session-restore-error>{error}</span>
            ) : (
              <span>{t('session.restore.previewing')}</span>
            )}
          </div>
        )}

        {view === 'confirm' && preview && (
          <>
            <p className="text-xs text-ink-muted mb-3 leading-relaxed">
              {t('session.restore.hint')}
            </p>
            {changed && (
              <div
                className="text-xs text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3"
                data-session-restore-changed
              >
                {t('session.restore.previewChanged')}
              </div>
            )}
            {fileList(preview.files, t('session.restore.previewTitle'))}
            {fileList(preview.skipped, t('session.restore.skipped'))}
            {preview.files.length === 0 && preview.skipped.length === 0 && (
              <div className="text-xs text-ink-muted mb-3" data-session-restore-empty>
                {t('session.restore.previewEmpty')}
              </div>
            )}
            {preview.writer === 'busy' && (
              <div
                className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3 flex items-start gap-2"
                data-session-restore-busy
              >
                <AlertTriangle size={13} strokeWidth={2} className="mt-0.5 shrink-0" />
                <span>{fmt(t('session.restore.writer.busy'), { cwd: target.cwd ?? '' })}</span>
              </div>
            )}
            {preview.writer === 'unverified' && (
              <div
                className="text-xs text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3"
                data-session-restore-unverified
              >
                <div className="flex items-start gap-2 mb-2">
                  <AlertTriangle size={13} strokeWidth={2} className="mt-0.5 shrink-0" />
                  <span>{fmt(t('session.restore.writer.unverified'), { cwd: target.cwd ?? '' })}</span>
                </div>
                <label className="flex items-start gap-2 text-xs text-ink cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={acknowledged}
                    disabled={busy}
                    onChange={(event) => setAcknowledged(event.target.checked)}
                    data-session-restore-acknowledge
                  />
                  <span>{t('session.restore.acknowledge')}</span>
                </label>
              </div>
            )}
            <p className="text-2xs text-ink-faint leading-relaxed mb-3" data-session-restore-scope>
              {t('session.restore.bashWarning')}
            </p>
          </>
        )}

        {view === 'partial' && partial && (
          <>
            <div
              className="text-xs text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3"
              data-session-restore-partial
            >
              <div className="font-medium mb-1">{t('session.restore.partialTitle')}</div>
              <p className="text-2xs leading-relaxed">
                {fmt(t('session.restore.partialHint'), { n: target.turnIndex })}
              </p>
            </div>
            {fileList(partial.files, t('session.restore.previewTitle'))}
            {fileList(partial.skipped, t('session.restore.skipped'))}
          </>
        )}

        {error && view !== 'loading' && (
          <div className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3" data-session-restore-error>
            {fmt(t('session.restore.failed'), { message: error })}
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
          {(view === 'confirm' || view === 'partial') && (
            <button
              onClick={() => { if (!busy) onClose(); }}
              className="text-xs text-ink-muted hover:text-ink px-4 py-2 rounded-lg hover:bg-wash transition-colors"
            >
              {t('common.close')}
            </button>
          )}
          {view === 'confirm' && (
            <button
              onClick={() => { void confirm(); }}
              disabled={busy || blocked}
              className="text-xs font-medium text-white bg-accent px-4 py-2 rounded-lg hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
              data-session-restore-confirm
            >
              {busy && <Loader2 size={12} strokeWidth={2} className="animate-spin" />}
              {t('session.restore.confirm')}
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
