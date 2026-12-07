import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, FolderOpen, Loader2, X } from 'lucide-react';
import { asSessionError } from '../lib/unified/contract';
import type { HttpCanvasProvider, WorkspaceOption } from '../lib/unified/http-provider';
import {
  RUNNERS,
  initialNewSessionState,
  submitNewSession,
  updateNewSessionDraft,
  validateNewSessionDraft,
  type NewSessionDraft,
  type NewSessionState,
  type NewSessionWarnings,
} from '../lib/unified/new-session';
import { useT, fmt } from '../i18n';

export interface EditableBlankSession {
  sessionId: string;
  provider: string;
  cwd?: string;
  title?: string;
}

export interface NewSessionDialogProps {
  open: boolean;
  provider: HttpCanvasProvider | null;
  /** Present when an existing blank frame is being reconfigured. */
  existing?: EditableBlankSession | null;
  existingTitles: string[];
  onClose: () => void;
  onCreated: (
    created: { sessionId: string; warning?: string },
    draft: NewSessionDraft,
  ) => void | Promise<void>;
  onReconfigured: (
    sessionId: string,
    draft: NewSessionDraft,
  ) => Promise<{ sessionId: string; warning?: string }>;
}

// The pre-first-turn door: create a session (three runner cards, the other two
// visibly not yet available), or reconfigure the same blank session when only
// the provider changes. A cwd change replaces the session but keeps the frame
// (ADR 0010) — the canvas controller performs the rebind.

export default function NewSessionDialog({
  open,
  provider,
  existing,
  existingTitles,
  onClose,
  onCreated,
  onReconfigured,
}: NewSessionDialogProps) {
  const t = useT();
  const [state, setState] = useState<NewSessionState>(() => initialNewSessionState());
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const editing = Boolean(existing);
  const otherTitles = useMemo(
    () => existingTitles.filter((title) => title.trim() !== (existing?.title ?? '').trim()),
    [existingTitles, existing?.title],
  );
  const context = useMemo(() => ({ workspaces, existingTitles: otherTitles }), [workspaces, otherTitles]);

  useEffect(() => {
    if (!open) return;
    setState(initialNewSessionState({
      provider: existing?.provider ?? 'claude',
      cwd: existing?.cwd ?? '',
      title: existing?.title ?? '',
    }));
    setBusy(false);
    setWorkspaceError(null);
    let cancelled = false;
    if (!provider) {
      setWorkspaceError('unsupported');
      return;
    }
    provider.listWorkspaces()
      .then((list) => { if (!cancelled) setWorkspaces(list); })
      .catch((error) => {
        if (!cancelled) setWorkspaceError(asSessionError(error).message);
      });
    return () => { cancelled = true; };
  }, [open, existing?.sessionId, existing?.provider, existing?.cwd, existing?.title, provider]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, onClose]);

  if (!open) return null;

  const update = (patch: Partial<NewSessionDraft>) => {
    setState((current) => updateNewSessionDraft(current, patch, context));
  };

  // Validate on every render so the button disables as soon as the cwd stops
  // matching a registered workspace, not only after a failed submit.
  const validation = validateNewSessionDraft(state.draft, context);
  const blocked = Boolean(validation.errors.provider || validation.errors.cwd);

  const errorText = (code: string, message?: string): string => {
    switch (code) {
      case 'cwd-required': return t('session.cwdRequired');
      case 'workspace-unregistered': return t('session.workspaceUnregistered');
      case 'runner-unavailable': return t('session.runnerUnavailable');
      case 'runner-unknown': return t('session.runnerUnknown');
      default: return message ?? code;
    }
  };

  const warningText = (warnings: NewSessionWarnings): string | null =>
    warnings.title === 'duplicate-title' ? t('session.duplicateTitle') : null;

  const submit = async () => {
    if (busy) return;
    const { errors, warnings } = validateNewSessionDraft(state.draft, context);
    if (errors.provider || errors.cwd) {
      setState({ ...state, errors, warnings, phase: 'editing' });
      return;
    }
    setBusy(true);
    if (editing && existing) {
      setState({ ...state, errors, warnings, phase: 'creating' });
      try {
        await onReconfigured(existing.sessionId, state.draft);
        onClose();
      } catch (error) {
        const normalized = asSessionError(error);
        setState({
          ...state,
          errors,
          warnings,
          phase: 'failed',
          failure: { code: normalized.code, message: normalized.message },
        });
      } finally {
        setBusy(false);
      }
      return;
    }
    // Create is the dialog's own model call so a failure keeps the draft; the
    // controller only places a frame once the host accepted it.
    if (!provider) {
      setBusy(false);
      setState({ ...state, errors, warnings, phase: 'editing' });
      return;
    }
    const outcome = await submitNewSession(provider, state, context);
    setState(outcome.state);
    setBusy(false);
    if (outcome.result) {
      await onCreated(outcome.result, outcome.state.draft);
      onClose();
    }
  };

  const failureText = state.phase === 'failed' && state.failure
    ? fmt(t('session.createFailed'), { message: errorText(state.failure.code, state.failure.message) })
    : null;

  return createPortal((
    <div
      className="fixed inset-0 z-[90] bg-ink/25 backdrop-blur-[2px] flex items-center justify-center animate-fade-in"
      onClick={() => { if (!busy) onClose(); }}
      data-new-session-dialog
    >

      <div
        className="bg-surface rounded-2xl shadow-2xl border border-line w-[min(560px,94vw)] p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-1">
          <div className="text-sm font-semibold text-ink flex items-center gap-2">
            <Bot size={16} strokeWidth={1.75} className="text-accent" />
            {editing ? t('session.configureTitle') : t('session.new')}
          </div>
          <button
            onClick={() => { if (!busy) onClose(); }}
            className="w-7 h-7 rounded-lg text-ink-faint hover:bg-wash hover:text-ink flex items-center justify-center transition-colors"
            title={t('common.cancel')}
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>
        <p className="text-xs text-ink-muted mb-4 leading-relaxed">
          {editing ? t('session.configureHint') : t('session.dialogHint')}
        </p>

        <div className="text-2xs font-medium text-ink-faint uppercase tracking-wide mb-2">{t('session.runner')}</div>
        <div className="grid grid-cols-3 gap-2 mb-4" data-session-runners>
          {RUNNERS.map((runner) => {
            const chosen = state.draft.provider === runner.id;
            return (
              <button
                key={runner.id}
                disabled={!runner.available || busy}
                onClick={() => update({ provider: runner.id })}
                className={`rounded-xl border px-3 py-2.5 text-left transition-colors ${
                  chosen ? 'border-accent/60 bg-accent/5 ring-1 ring-accent/20'
                    : runner.available ? 'border-line hover:bg-wash' : 'border-line/60 opacity-50 cursor-not-allowed'
                }`}
                title={runner.available ? runner.label : t('session.runnerUnavailable')}
              >
                <div className="text-xs font-semibold text-ink flex items-center gap-1.5">
                  <Bot size={13} strokeWidth={1.75} className={chosen ? 'text-accent' : 'text-ink-faint'} />
                  {runner.label}
                </div>
                <div className="text-2xs text-ink-faint mt-0.5">
                  {runner.available ? t('session.runnerReady') : t('session.runnerSoon')}
                </div>
              </button>
            );
          })}
        </div>

        <label className="block text-2xs font-medium text-ink-faint uppercase tracking-wide mb-1.5" htmlFor="session-cwd">
          {t('session.workspace')}
        </label>
        <div className="relative mb-1">
          <FolderOpen size={14} strokeWidth={1.75} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
          <input
            id="session-cwd"
            list="session-workspace-options"
            value={state.draft.cwd}
            onChange={(event) => update({ cwd: event.target.value })}
            placeholder={workspaces[0]?.path ?? t('session.workspacePlaceholder')}
            className={`w-full text-xs bg-card border rounded-lg pl-8 pr-3 py-2 text-ink placeholder:text-ink-faint outline-none focus:ring-2 focus:ring-accent/30 ${
              state.errors.cwd ? 'border-red-500/60' : 'border-line'
            }`}
            data-session-cwd
            autoFocus={!state.draft.cwd}
          />
          <datalist id="session-workspace-options">
            {workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.path}>{workspace.name ?? workspace.path}</option>
            ))}
          </datalist>
        </div>
        {state.errors.cwd ? (
          <div className="text-2xs text-red-600 mb-3" data-session-cwd-error>{errorText(state.errors.cwd)}</div>
        ) : workspaceError ? (
          <div className="text-2xs text-red-600 mb-3">{fmt(t('session.workspacesUnavailable'), { message: workspaceError })}</div>
        ) : (
          <div className="text-2xs text-ink-faint mb-3">{t('session.workspaceHint')}</div>
        )}

        <label className="block text-2xs font-medium text-ink-faint uppercase tracking-wide mb-1.5" htmlFor="session-title">
          {t('session.titleLabel')}
        </label>
        <input
          id="session-title"
          value={state.draft.title}
          onChange={(event) => update({ title: event.target.value })}
          placeholder={t('session.titlePlaceholder')}
          className={`w-full text-xs bg-card border rounded-lg px-3 py-2 text-ink placeholder:text-ink-faint outline-none focus:ring-2 focus:ring-accent/30 mb-1 ${
            warningText(state.warnings) ? 'border-amber-500/60' : 'border-line'
          }`}
          data-session-title
        />
        {warningText(state.warnings) ? (
          <div className="text-2xs text-amber-600 mb-3" data-session-title-warning>{warningText(state.warnings)}</div>
        ) : (
          <div className="mb-3" />
        )}

        {failureText && (
          <div className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3" data-session-failure>
            {failureText}
          </div>
        )}

        <div className="flex justify-end gap-2 mt-1">
          <button
            onClick={() => { if (!busy) onClose(); }}
            className="text-xs text-ink-muted hover:text-ink px-4 py-2 rounded-lg hover:bg-wash transition-colors"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={() => void submit()}
            disabled={busy || blocked}
            className="text-xs bg-accent hover:bg-accent-strong text-white px-4 py-2 rounded-lg transition-colors disabled:opacity-50 flex items-center gap-1.5"
            data-session-submit
          >
            {busy && <Loader2 size={13} strokeWidth={2} className="animate-spin" />}
            {busy
              ? t('session.creating')
              : state.phase === 'failed'
                ? t('session.retry')
                : editing ? t('session.save') : t('session.create')}
          </button>
        </div>
      </div>
    </div>
  ), document.body);
}
