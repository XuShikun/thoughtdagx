import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, CircleCheck, Import, Loader2, ShieldCheck, X } from 'lucide-react';
import { asSessionError, type BindToCanvasResult } from '../lib/unified/contract';
import type { HttpCanvasProvider, WorkspaceOption } from '../lib/unified/http-provider';
import { useT, fmt, type MessageKey } from '../i18n';

// The external-session import shell (#40, ADR 0003). Three steps:
//
//   目标与范围  which provider session, and in which registered workspace;
//   预检        the takeover disclosure and the per-import acknowledgement;
//   完成        the deterministic DSH session that now carries the conversation.
//
// Scanning and upstream-tree selection arrive in #41; this ticket owns the
// entry point and the dialog skeleton. The host keeps the authority: an
// unregistered cwd, an unreadable transcript, or a home conflict is refused
// there and surfaced here, never worked around in the dialog.

export interface ImportExternalTarget {
  workspaceId?: string | null;
  cwd?: string | null;
  title?: string | null;
}

export interface ImportedSessionDraft {
  provider: string;
  cwd: string;
  title: string;
}

/** Sidebar binding (#43): an existing DSH session, not an external source. */
export interface BindSessionTarget {
  sessionId: string;
  title?: string | null;
  /** The row's provider, when the host exposes it. Binding records it rather
   *  than inventing one; a native session may legitimately have none. */
  provider?: string | null;
}

export interface ImportExternalDialogProps {
  open: boolean;
  target: ImportExternalTarget | null;
  provider: HttpCanvasProvider | null;
  /** The canvas the imported frame lands on: it becomes the session's home,
   *  so a second canvas importing the same source races on the conditional
   *  `homeCanvasId` write instead of silently sharing a frame. */
  canvasId?: string | null;
  /** Sidebar binding (#43): present instead of `target` when the person picked
   *  an existing DSH session. The same three-step skeleton runs — but no
   *  scan, no upstream disclosure and no external takeover acknowledgement;
   *  the host only binds home/link and never creates or seeds a session. */
  bind?: BindSessionTarget | null;
  onClose: () => void;
  onBound?: (bound: BindToCanvasResult) => void | Promise<void>;
  onImported: (
    created: { sessionId: string; generation: number; reused?: boolean },
    draft: ImportedSessionDraft,
  ) => void | Promise<void>;
}

type Step = 'target' | 'review' | 'done';
const STEPS: readonly Step[] = ['target', 'review', 'done'];

const samePath = (a: string, b: string): boolean =>
  a.replace(/[\\/]+$/, '') === b.replace(/[\\/]+$/, '');

export default function ImportExternalDialog({
  open,
  target,
  provider,
  canvasId = null,
  bind = null,
  onClose,
  onBound,
  onImported,
}: ImportExternalDialogProps) {
  const t = useT();
  const bindSessionId = bind?.sessionId ?? null;
  const bindTitle = bind?.title ?? null;
  const binding = bindSessionId !== null;
  const [step, setStep] = useState<Step>('target');
  const [providerSessionId, setProviderSessionId] = useState('');
  const [cwd, setCwd] = useState('');
  const [title, setTitle] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ code: string; message: string } | null>(null);
  const [imported, setImported] = useState<{ sessionId: string; generation: number; reused?: boolean } | null>(null);
  const [bound, setBound] = useState<BindToCanvasResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep('target');
    setProviderSessionId(bindSessionId ?? '');
    setCwd(target?.cwd ?? '');
    setTitle(bindTitle ?? '');
    // every external import needs its own acknowledgement; sidebar binding is
    // not an external takeover and must not ask for one
    setAcknowledged(bindSessionId !== null);
    setBusy(false);
    setFailure(null);
    setImported(null);
    setBound(null);
    setWorkspaceError(null);
    let cancelled = false;
    if (!provider) {
      setWorkspaceError('unsupported');
      return;
    }
    // the sidebar path does not scan: it already names the DSH session
    if (bindSessionId !== null) return;
    provider.listWorkspaces()
      .then((list) => { if (!cancelled) setWorkspaces(list); })
      .catch((error) => {
        if (!cancelled) setWorkspaceError(asSessionError(error).message);
      });
    return () => { cancelled = true; };
  }, [open, target?.workspaceId, target?.cwd, provider, bindSessionId, bindTitle]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, onClose]);

  const registered = useMemo(
    () => workspaces.some((workspace) => samePath(workspace.path, cwd.trim())),
    [workspaces, cwd],
  );
  // an unreadable workspace list is not proof of absence: the host still
  // validates the cwd and answers `workspace-unregistered`
  const cwdUnregistered = workspaces.length > 0 && cwd.trim() !== '' && !registered;

  if (!open) return null;

  const errorText = (code: string, message?: string): string => {
    switch (code) {
      case 'source-unreadable': return t('importExternal.sourceUnreadable');
      case 'workspace-unregistered': return t('importExternal.workspaceUnregistered');
      case 'home-conflict': return t('importExternal.homeConflict');
      case 'conflict': return t('importExternal.conflict');
      case 'bad-request': return t('importExternal.sessionRequired');
      case 'unsupported': return t('importExternal.unsupported');
      default: return message || code;
    }
  };

  const canReview = bind !== null
    ? provider !== null && bind.sessionId !== ''
    : providerSessionId.trim() !== '' && cwd.trim() !== '' && !cwdUnregistered;

  const runBind = async () => {
    if (busy || !provider || !bind || !canvasId) return;
    if (typeof provider.bindToCanvas !== 'function') {
      setFailure({ code: 'unsupported', message: '' });
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      // Home/link only: the host neither creates a DSH session nor seeds a
      // transcript. A session already homed elsewhere answers with that
      // home, which the canvas then follows.
      const result = await provider.bindToCanvas(bind.sessionId, canvasId, bind.provider ?? null);
      setBound(result);
      setImported({ sessionId: bind.sessionId, generation: 0, reused: result.reused });
      setStep('done');
      try {
        await onBound?.(result);
      } catch (error) {
        console.warn('[thoughtdag] bound session could not be placed:', error);
      }
    } catch (error) {
      const normalized = asSessionError(error);
      setFailure({ code: normalized.code, message: normalized.message });
    } finally {
      setBusy(false);
    }
  };

  const runImport = async () => {
    if (busy || !acknowledged) return;
    if (!provider) {
      setFailure({ code: 'unsupported', message: '' });
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const created = await provider.importSession({
        provider: 'claude',
        providerSessionId: providerSessionId.trim(),
        generation: 0,
        cwd: cwd.trim(),
        ...(canvasId ? { canvasId } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
      });
      setImported(created);
      setStep('done');
      try {
        await onImported(created, { provider: 'claude', cwd: cwd.trim(), title: title.trim() });
      } catch (error) {
        // the takeover already happened; only placing the frame failed
        console.warn('[thoughtdag] imported session could not be placed:', error);
      }
    } catch (error) {
      const normalized = asSessionError(error);
      setFailure({ code: normalized.code, message: normalized.message });
    } finally {
      setBusy(false);
    }
  };

  const stepIndex = STEPS.indexOf(step);

  return createPortal((
    <div
      className="fixed inset-0 z-[90] bg-ink/25 backdrop-blur-[2px] flex items-center justify-center animate-fade-in"
      onClick={() => { if (!busy) onClose(); }}
      data-import-external-dialog
    >
      <div
        className="bg-surface rounded-2xl shadow-2xl border border-line w-[min(600px,94vw)] p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-1">
          <div className="text-sm font-semibold text-ink flex items-center gap-2">
            <Import size={16} strokeWidth={1.75} className="text-accent" />
            {binding ? t('bindSession.title') : t('importExternal.title')}
          </div>
          <button
            onClick={() => { if (!busy) onClose(); }}
            className="w-7 h-7 rounded-lg text-ink-faint hover:bg-wash hover:text-ink flex items-center justify-center transition-colors"
            title={t('common.cancel')}
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>

        <ol className="flex items-center gap-2 mb-4 text-2xs" data-import-steps>
          {STEPS.map((key, index) => (
            <li key={key} className="flex items-center gap-2">
              {index > 0 && <span className="text-ink-faint/60">/</span>}
              <span
                className={index === stepIndex
                  ? 'text-accent font-semibold'
                  : index < stepIndex ? 'text-ink-muted' : 'text-ink-faint'}
                data-import-step={key}
              >
                {index + 1}. {binding ? t(`bindSession.step.${key}` as MessageKey) : t(`importExternal.step.${key}` as MessageKey)}
              </span>
            </li>
          ))}
        </ol>

        {step === 'target' && binding && bind && (
          <>
            <p className="text-xs text-ink-muted mb-4 leading-relaxed">{t('bindSession.hint')}</p>
            <div className="rounded-xl border border-line bg-card px-3 py-2.5 mb-4" data-bind-session>
              <div className="text-2xs font-medium text-ink-faint uppercase tracking-wide mb-1">
                {t('bindSession.session')}
              </div>
              <div className="text-xs text-ink font-mono break-all">{bind.sessionId}</div>
              {bind.title && <div className="text-2xs text-ink-muted mt-1 break-all">{bind.title}</div>}
            </div>
            <div className="text-2xs text-ink-faint mb-4">{t('bindSession.targetHint')}</div>
            <div className="flex justify-end gap-2 mt-1">
              <button
                onClick={() => { if (!busy) onClose(); }}
                className="text-xs text-ink-muted hover:text-ink px-4 py-2 rounded-lg hover:bg-wash transition-colors"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => { setFailure(null); setStep('review'); }}
                disabled={!canReview}
                className="text-xs bg-accent hover:bg-accent-strong text-white px-4 py-2 rounded-lg transition-colors disabled:opacity-50 flex items-center gap-1.5"
                data-import-next
              >
                {t('importExternal.next')}
              </button>
            </div>
          </>
        )}

        {step === 'target' && !binding && (
          <>
            <p className="text-xs text-ink-muted mb-4 leading-relaxed">{t('importExternal.hint')}</p>

            <div className="text-2xs font-medium text-ink-faint uppercase tracking-wide mb-1.5">
              {t('importExternal.provider')}
            </div>
            <div className="rounded-xl border border-accent/60 bg-accent/5 px-3 py-2 mb-4" data-import-provider>
              <div className="text-xs font-semibold text-ink">Claude Code</div>
              <div className="text-2xs text-ink-faint mt-0.5">{t('importExternal.providerReady')}</div>
            </div>

            <label className="block text-2xs font-medium text-ink-faint uppercase tracking-wide mb-1.5" htmlFor="import-cwd">
              {t('session.workspace')}
            </label>
            <input
              id="import-cwd"
              list="import-workspace-options"
              value={cwd}
              onChange={(event) => setCwd(event.target.value)}
              placeholder={workspaces[0]?.path ?? t('session.workspacePlaceholder')}
              className={`w-full text-xs bg-card border rounded-lg px-3 py-2 text-ink placeholder:text-ink-faint outline-none focus:ring-2 focus:ring-accent/30 mb-1 ${
                cwdUnregistered ? 'border-red-500/60' : 'border-line'
              }`}
              data-import-cwd
              autoFocus={!cwd}
            />
            <datalist id="import-workspace-options">
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.path}>{workspace.name ?? workspace.path}</option>
              ))}
            </datalist>
            {cwdUnregistered ? (
              <div className="text-2xs text-red-600 mb-3" data-import-cwd-error>{t('importExternal.workspaceUnregistered')}</div>
            ) : workspaceError ? (
              <div className="text-2xs text-red-600 mb-3">{fmt(t('session.workspacesUnavailable'), { message: workspaceError })}</div>
            ) : (
              <div className="text-2xs text-ink-faint mb-3">{t('session.workspaceHint')}</div>
            )}

            <label className="block text-2xs font-medium text-ink-faint uppercase tracking-wide mb-1.5" htmlFor="import-session-id">
              {t('importExternal.providerSession')}
            </label>
            <input
              id="import-session-id"
              value={providerSessionId}
              onChange={(event) => setProviderSessionId(event.target.value)}
              placeholder={t('importExternal.providerSessionPlaceholder')}
              className="w-full text-xs bg-card border border-line rounded-lg px-3 py-2 text-ink placeholder:text-ink-faint outline-none focus:ring-2 focus:ring-accent/30 mb-1"
              data-import-session-id
            />
            <div className="text-2xs text-ink-faint mb-3">{t('importExternal.providerSessionHint')}</div>

            <label className="block text-2xs font-medium text-ink-faint uppercase tracking-wide mb-1.5" htmlFor="import-title">
              {t('session.titleLabel')}
            </label>
            <input
              id="import-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={target?.title ?? t('session.titlePlaceholder')}
              className="w-full text-xs bg-card border border-line rounded-lg px-3 py-2 text-ink placeholder:text-ink-faint outline-none focus:ring-2 focus:ring-accent/30 mb-3"
              data-import-title
            />

            <div className="flex justify-end gap-2 mt-1">
              <button
                onClick={() => { if (!busy) onClose(); }}
                className="text-xs text-ink-muted hover:text-ink px-4 py-2 rounded-lg hover:bg-wash transition-colors"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => { if (canReview) { setFailure(null); setStep('review'); } }}
                disabled={!canReview}
                className="text-xs bg-accent hover:bg-accent-strong text-white px-4 py-2 rounded-lg transition-colors disabled:opacity-50 flex items-center gap-1.5"
                data-import-next
              >
                {t('importExternal.next')}
              </button>
            </div>
          </>
        )}

        {step === 'review' && binding && bind && (
          <>
            <p className="text-xs text-ink-muted mb-3 leading-relaxed">{t('bindSession.reviewHint')}</p>

            <dl className="rounded-xl border border-line bg-card px-3 py-2 mb-3 text-2xs space-y-1" data-bind-summary>
              <div className="flex gap-2">
                <dt className="text-ink-faint w-24 shrink-0">{t('bindSession.session')}</dt>
                <dd className="text-ink font-mono break-all">{bind.sessionId}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="text-ink-faint w-24 shrink-0">{t('bindSession.summaryCanvas')}</dt>
                <dd className="text-ink font-mono break-all">{canvasId ?? '—'}</dd>
              </div>
            </dl>

            <div className="flex items-start gap-2 text-2xs text-ink-faint bg-wash rounded-lg px-3 py-2 mb-3" data-bind-note>
              <ShieldCheck size={13} strokeWidth={1.75} className="shrink-0 mt-0.5 text-ink-faint" />
              <span>{t('bindSession.note')}</span>
            </div>

            {failure && (
              <div className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3" data-import-failure>
                {fmt(t('bindSession.failure'), { message: errorText(failure.code, failure.message) })}
              </div>
            )}

            <div className="flex justify-between gap-2 mt-1">
              <button
                onClick={() => { if (!busy) { setFailure(null); setStep('target'); } }}
                disabled={busy}
                className="text-xs text-ink-muted hover:text-ink px-3 py-2 rounded-lg hover:bg-wash transition-colors flex items-center gap-1 disabled:opacity-50"
              >
                <ChevronLeft size={13} strokeWidth={1.75} /> {t('importExternal.back')}
              </button>
              <button
                onClick={() => void runBind()}
                disabled={busy || !canvasId}
                className="text-xs bg-accent hover:bg-accent-strong text-white px-4 py-2 rounded-lg transition-colors disabled:opacity-50 flex items-center gap-1.5"
                data-bind-run
              >
                {busy && <Loader2 size={13} strokeWidth={2} className="animate-spin" />}
                {busy ? t('bindSession.running') : t('bindSession.run')}
              </button>
            </div>
          </>
        )}

        {step === 'review' && !binding && (
          <>
            <p className="text-xs text-ink-muted mb-3 leading-relaxed">{t('importExternal.reviewHint')}</p>

            <dl className="rounded-xl border border-line bg-card px-3 py-2 mb-3 text-2xs space-y-1" data-import-summary>
              <div className="flex gap-2">
                <dt className="text-ink-faint w-24 shrink-0">{t('importExternal.summaryProvider')}</dt>
                <dd className="text-ink">Claude Code · {providerSessionId.trim()}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="text-ink-faint w-24 shrink-0">{t('importExternal.summaryWorkspace')}</dt>
                <dd className="text-ink break-all">{cwd.trim()}</dd>
              </div>
            </dl>

            <ul className="text-xs text-ink-muted space-y-1.5 mb-3 leading-relaxed" data-import-disclosure>
              <li>{t('importExternal.disclosure.newSession')}</li>
              <li>{t('importExternal.disclosure.takeover')}</li>
              <li>{t('importExternal.disclosure.continue')}</li>
              <li className="text-ink font-medium">{t('importExternal.disclosure.cliClosed')}</li>
            </ul>

            <div className="flex items-start gap-2 text-2xs text-ink-faint bg-wash rounded-lg px-3 py-2 mb-3" data-import-lock-note>
              <ShieldCheck size={13} strokeWidth={1.75} className="shrink-0 mt-0.5 text-ink-faint" />
              <span>{t('importExternal.lockNote')}</span>
            </div>

            <label className="flex items-start gap-2 text-xs text-ink mb-3 cursor-pointer select-none" data-import-ack>
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(event) => setAcknowledged(event.target.checked)}
                disabled={busy}
                className="mt-0.5 accent-accent"
              />
              <span>{t('importExternal.acknowledge')}</span>
            </label>

            {failure && (
              <div className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3" data-import-failure>
                {fmt(t('importExternal.failure'), { message: errorText(failure.code, failure.message) })}
              </div>
            )}

            <div className="flex justify-between gap-2 mt-1">
              <button
                onClick={() => { if (!busy) { setFailure(null); setStep('target'); } }}
                disabled={busy}
                className="text-xs text-ink-muted hover:text-ink px-3 py-2 rounded-lg hover:bg-wash transition-colors flex items-center gap-1 disabled:opacity-50"
              >
                <ChevronLeft size={13} strokeWidth={1.75} /> {t('importExternal.back')}
              </button>
              <button
                onClick={() => void runImport()}
                disabled={busy || !acknowledged}
                className="text-xs bg-accent hover:bg-accent-strong text-white px-4 py-2 rounded-lg transition-colors disabled:opacity-50 flex items-center gap-1.5"
                data-import-run
              >
                {busy && <Loader2 size={13} strokeWidth={2} className="animate-spin" />}
                {busy ? t('importExternal.running') : t('importExternal.run')}
              </button>
            </div>
          </>
        )}

        {step === 'done' && (
          <>
            <div className="flex flex-col items-center text-center py-3" data-import-done>
              <CircleCheck size={28} strokeWidth={1.5} className="text-accent mb-2" />
              <div className="text-sm font-semibold text-ink mb-1">
                {binding
                  ? t('bindSession.doneTitle')
                  : imported?.reused ? t('importExternal.doneReused') : t('importExternal.doneTitle')}
              </div>
              <p className="text-xs text-ink-muted leading-relaxed max-w-sm mb-2">
                {binding
                  ? bound !== null && bound.homeCanvasId !== null && bound.homeCanvasId !== canvasId
                    ? t('bindSession.doneElsewhere')
                    : t('bindSession.doneBody')
                  : imported?.reused ? t('importExternal.doneReusedBody') : t('importExternal.doneBody')}
              </p>
              {imported && (
                <div className="text-2xs text-ink-faint font-mono break-all" data-import-session-result>
                  {imported.sessionId}
                </div>
              )}
            </div>
            <div className="flex justify-end">
              <button
                onClick={onClose}
                className="text-xs bg-accent hover:bg-accent-strong text-white px-4 py-2 rounded-lg transition-colors"
                data-import-close
              >
                {t('importExternal.doneClose')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  ), document.body);
}
