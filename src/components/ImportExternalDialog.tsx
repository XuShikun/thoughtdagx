import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft, CircleCheck, Import, Loader2, RefreshCw, ScanLine, ShieldCheck, Square, X,
} from 'lucide-react';
import {
  asSessionError,
  type BindToCanvasResult,
  type ExternalSessionEntry,
  type ExternalSessionScan,
} from '../lib/unified/contract';
import type { HttpCanvasProvider, WorkspaceOption } from '../lib/unified/http-provider';
import { planImportBatch, runImportBatch } from '../lib/unified/import-batch';
import { useT, fmt, type MessageKey } from '../i18n';

// The external-session import shell (#40, ADR 0003), with scanning and the
// upstream tree (#41). Three steps:
//
//   目标与范围  scan the provider store, pick a session, optionally bring its
//               upstream ancestors; the manual id remains the fallback;
//   预检        the takeover disclosure, the upstream preview and the
//               per-import acknowledgement;
//   完成        the deterministic DSH session that now carries the conversation.
//
// The host keeps the authority: an unregistered cwd, an unreadable transcript,
// or a home conflict is refused there and surfaced here, never worked around
// in the dialog. Scan is read-only; only an unreadable provider directory is a
// dialog-level error, and a torn transcript only degrades that one entry.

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
  // Scanning (#41). `scan === null` with `scanning === false` and no error
  // means this host cannot scan, so the manual id is the only path.
  const [scan, setScan] = useState<ExternalSessionScan | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [includeUpstream, setIncludeUpstream] = useState(false);
  const [upstream, setUpstream] = useState<ExternalSessionEntry[] | null>(null);
  const [upstreamTruncated, setUpstreamTruncated] = useState(false);
  const [upstreamLoading, setUpstreamLoading] = useState(false);
  const [upstreamError, setUpstreamError] = useState<string | null>(null);
  // The batch (#41): stop only affects the next step, never the in-flight one.
  const [batch, setBatch] = useState<{ total: number; done: number; current: string | null; stopped: boolean } | null>(null);
  const [stopping, setStopping] = useState(false);
  const stopRequested = useRef(false);
  // Separate tokens: a rescan must not cancel an upstream resolution (or
  // leave its spinner running), and vice versa.
  const scanToken = useRef(0);
  const upstreamToken = useRef(0);

  const loadScan = useCallback(async () => {
    if (!provider || typeof provider.scanExternalSessions !== 'function') return;
    const token = ++scanToken.current;
    setScanning(true);
    setScanError(null);
    try {
      const result = await provider.scanExternalSessions({});
      if (token === scanToken.current) setScan(result);
    } catch (error) {
      if (token === scanToken.current) setScanError(asSessionError(error).message);
    } finally {
      if (token === scanToken.current) setScanning(false);
    }
  }, [provider]);

  const loadUpstream = useCallback(async (providerSessionId: string) => {
    if (!provider || typeof provider.scanExternalSessions !== 'function') return;
    const token = ++upstreamToken.current;
    setUpstreamLoading(true);
    setUpstreamError(null);
    try {
      const result = await provider.scanExternalSessions({ includeUpstream: true, providerSessionId });
      if (token !== upstreamToken.current) return;
      setUpstream(result.upstream ?? []);
      setUpstreamTruncated(result.upstreamTruncated === true);
    } catch (error) {
      if (token === upstreamToken.current) setUpstreamError(asSessionError(error).message);
    } finally {
      if (token === upstreamToken.current) setUpstreamLoading(false);
    }
  }, [provider]);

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
    setScan(null);
    setScanning(false);
    setScanError(null);
    setIncludeUpstream(false);
    setUpstream(null);
    setUpstreamTruncated(false);
    setUpstreamLoading(false);
    setUpstreamError(null);
    setBatch(null);
    setStopping(false);
    stopRequested.current = false;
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
    // Scanning is a best-effort listing; its failure leaves the manual id as
    // the fallback (never a dialog-level block).
    if (typeof provider.scanExternalSessions === 'function') void loadScan();
    return () => {
      cancelled = true;
      // A late answer from the previous opening must not land in the new one.
      scanToken.current += 1;
      upstreamToken.current += 1;
    };
  }, [open, target?.workspaceId, target?.cwd, provider, bindSessionId, bindTitle, loadScan]);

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
  // The picked session also covers the manual path: typing an id that the scan
  // listed shows the same basic info and can join the upstream tree.
  const selected = useMemo(
    () => scan?.sessions.find((entry) => entry.providerSessionId === providerSessionId.trim()) ?? null,
    [scan, providerSessionId],
  );
  const upstreamTargetId = includeUpstream && selected ? selected.providerSessionId : null;

  useEffect(() => {
    if (!upstreamTargetId) {
      setUpstream(null);
      setUpstreamTruncated(false);
      setUpstreamError(null);
      setUpstreamLoading(false);
      return;
    }
    void loadUpstream(upstreamTargetId);
  }, [upstreamTargetId, loadUpstream]);

  // Editing the id away from the selected listing entry leaves the toggle on
  // with no target; turn it off rather than block Next without an explanation.
  useEffect(() => {
    if (includeUpstream && scan !== null && selected === null) setIncludeUpstream(false);
  }, [includeUpstream, scan, selected]);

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

  // The steps the review states, computed from the same plan the run executes.
  const batchPlan = providerSessionId.trim() && !binding
    ? planImportBatch({
      target: providerSessionId.trim(),
      upstream,
      includeUpstream,
      cwd: cwd.trim(),
      targetGeneration: selected?.generation ?? 0,
    })
    : [];
  const plannedUpstream = batchPlan.filter((item) => item.kind === 'upstream');
  const upstreamSkippedAtBoundary = includeUpstream
    ? (upstream ?? []).filter((entry) => entry.importState === 'ready' && entry.importedSessionId !== null).length
    : 0;
  // Every ancestor also lands in its own workspace; an unregistered folder is
  // refused by the host mid-batch, so the dialog surfaces it before starting.
  const unregisteredUpstreamCwds = workspaces.length === 0
    ? []
    : [...new Set(plannedUpstream.map((step) => step.cwd).filter((path): path is string => Boolean(path)))]
      .filter((path) => !workspaces.some((workspace) => samePath(workspace.path, path)));
  // Next stays blocked until the requested upstream tree has actually arrived;
  // otherwise Run would silently import only the target.
  const upstreamReady = !includeUpstream
    || (upstream !== null && !upstreamLoading && !upstreamError);

  const canReview = bind !== null
    ? provider !== null && bind.sessionId !== ''
    : providerSessionId.trim() !== '' && cwd.trim() !== '' && !cwdUnregistered
      && unregisteredUpstreamCwds.length === 0 && upstreamReady;

  const stateLabelKey = (entry: ExternalSessionEntry): MessageKey | null => {
    if (entry.importState === 'ready') return 'importExternal.state.ready';
    if (entry.importState) return 'importExternal.state.recoverable';
    return null;
  };

  const selectEntry = (entry: ExternalSessionEntry) => {
    setProviderSessionId(entry.providerSessionId);
    if (entry.cwd) setCwd(entry.cwd);
    setFailure(null);
  };

  const requestStop = () => {
    stopRequested.current = true;
    setStopping(true);
  };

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
    const draft: ImportedSessionDraft = { provider: 'claude', cwd: cwd.trim(), title: title.trim() };
    if (providerSessionId.trim() === '') return;
    // The review plan is the run plan: the user already saw these steps.
    const plan = batchPlan;
    if (plan.length === 0) return;
    let targetCreated: { sessionId: string; generation: number; reused?: boolean } | null = null;
    setBusy(true);
    setFailure(null);
    setStopping(false);
    stopRequested.current = false;
    setBatch({ total: plan.length, done: 0, current: plan[0]?.id ?? null, stopped: false });
    const outcome = await runImportBatch(
      plan.map((item) => ({
        id: item.id,
        run: async () => {
          const created = await provider.importSession({
            provider: 'claude',
            providerSessionId: item.id,
            generation: item.generation,
            cwd: item.cwd ?? draft.cwd,
            ...(canvasId ? { canvasId } : {}),
            // Only the target carries the dialog's title; an ancestor keeps
            // its own transcript title.
            ...(item.kind === 'target' && draft.title ? { title: draft.title } : {}),
          });
          if (item.kind === 'target') targetCreated = created;
          return created;
        },
      })),
      {
        // Checked before each step only: a stop never aborts the takeover in
        // flight (ADR 0003), it just does not launch the next one.
        shouldStop: () => stopRequested.current,
        onStepStart: (item) => setBatch((previous) => (previous ? { ...previous, current: item.id } : previous)),
        onStepDone: (_item, _result, done) => setBatch((previous) => (previous ? { ...previous, done, current: null } : previous)),
      },
    );
    setBatch((previous) => (previous ? { ...previous, current: null, stopped: outcome.stopped } : previous));
    setBusy(false);
    setStopping(false);

    if (outcome.failure) {
      const normalized = asSessionError(outcome.failure.error);
      setFailure({ code: normalized.code, message: normalized.message });
      // Whatever landed is recoverable; refresh the listing so its state is
      // visible when the next opening resumes it.
      void loadScan();
      return;
    }
    if (outcome.stopped) {
      void loadScan();
      return;
    }
    if (targetCreated) {
      const created = targetCreated;
      setImported(created);
      setStep('done');
      try {
        await onImported(created, draft);
      } catch (error) {
        // the takeover already happened; only placing the frame failed
        console.warn('[thoughtdag] imported session could not be placed:', error);
      }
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
            <div className="rounded-xl border border-accent/60 bg-accent/5 px-3 py-2 mb-3" data-import-provider>
              <div className="text-xs font-semibold text-ink">Claude Code</div>
              <div className="text-2xs text-ink-faint mt-0.5">{t('importExternal.providerReady')}</div>
            </div>

            {/* Scan (#41): read-only and retryable. Its failure is advisory —
                the manual id below is still importable. */}
            <div className="flex items-center justify-between mb-1.5">
              <div className="text-2xs font-medium text-ink-faint uppercase tracking-wide flex items-center gap-1.5">
                <ScanLine size={12} strokeWidth={1.75} /> {t('importExternal.scan')}
              </div>
              <button
                onClick={() => void loadScan()}
                disabled={scanning || busy}
                className="text-2xs text-accent hover:text-accent-strong flex items-center gap-1 transition-colors disabled:opacity-50"
                data-import-scan-retry
              >
                <RefreshCw size={11} strokeWidth={2} className={scanning ? 'animate-spin' : ''} />
                {t('importExternal.scanRetry')}
              </button>
            </div>
            {scanning && scan === null && (
              <div className="text-2xs text-ink-faint flex items-center gap-1.5 mb-3" data-import-scanning>
                <Loader2 size={12} strokeWidth={2} className="animate-spin" /> {t('importExternal.scanning')}
              </div>
            )}
            {scanError && (
              <div className="text-2xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3" data-import-scan-error>
                {fmt(t('importExternal.scanFailed'), { message: scanError })}
                <span className="block text-ink-faint mt-0.5">{t('importExternal.manualFallback')}</span>
              </div>
            )}
            {scan && (
              <>
                <div className="rounded-xl border border-line bg-card divide-y divide-line max-h-48 overflow-y-auto mb-1" data-import-scan-list>
                  {scan.sessions.length === 0 ? (
                    <div className="px-3 py-2 text-2xs text-ink-faint">{t('importExternal.scanEmpty')}</div>
                  ) : scan.sessions.map((entry) => {
                    const state = stateLabelKey(entry);
                    const active = entry.providerSessionId === providerSessionId.trim();
                    return (
                      <button
                        key={entry.providerSessionId}
                        onClick={() => selectEntry(entry)}
                        disabled={busy}
                        className={`w-full text-left px-3 py-2 transition-colors disabled:opacity-60 ${
                          active ? 'bg-accent/10' : 'hover:bg-wash'
                        }`}
                        data-import-scan-entry={entry.providerSessionId}
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-ink truncate flex-1">
                            {entry.title || entry.providerSessionId}
                          </span>
                          {entry.liveness === 'live' && (
                            <span className="text-2xs px-1.5 py-0.5 rounded bg-red-500/10 text-red-600" data-import-scan-live>
                              {t('importExternal.sourceLive')}
                            </span>
                          )}
                          {state && (
                            <span className={`text-2xs px-1.5 py-0.5 rounded ${entry.importState === 'ready' ? 'bg-wash text-ink-muted' : 'bg-amber-500/10 text-amber-700'}`}>
                              {t(state)}
                            </span>
                          )}
                        </div>
                        <div className="text-2xs text-ink-faint truncate">
                          {entry.cwd ?? '—'} · {fmt(t('importExternal.turns'), { count: entry.turnCount })}
                        </div>
                      </button>
                    );
                  })}
                </div>
                <div className="text-2xs text-ink-faint mb-3" data-import-scan-summary>
                  {fmt(t('importExternal.scanSummary'), {
                    listed: String(scan.sessions.length),
                    skipped: String(scan.skippedSessions),
                  })}
                </div>
              </>
            )}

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
              onChange={(event) => {
                setProviderSessionId(event.target.value);
                setFailure(null);
              }}
              placeholder={t('importExternal.providerSessionPlaceholder')}
              className="w-full text-xs bg-card border border-line rounded-lg px-3 py-2 text-ink placeholder:text-ink-faint outline-none focus:ring-2 focus:ring-accent/30 mb-1"
              data-import-session-id
            />
            <div className="text-2xs text-ink-faint mb-3">{t('importExternal.providerSessionHint')}</div>

            {selected && (
              <div className="rounded-xl border border-line bg-card px-3 py-2 mb-3 text-2xs space-y-1" data-import-selected>
                <div className="flex gap-2">
                  <span className="text-ink-faint w-16 shrink-0">{t('importExternal.selectedTitle')}</span>
                  <span className="text-ink break-all">{selected.title || '—'}</span>
                </div>
                <div className="flex gap-2">
                  <span className="text-ink-faint w-16 shrink-0">{t('importExternal.selectedCwd')}</span>
                  <span className="text-ink break-all">{selected.cwd ?? '—'}</span>
                </div>
                <div className="text-ink-muted" data-import-importable>
                  {fmt(t('importExternal.importable'), {
                    turns: String(selected.turnCount),
                    skipped: String(selected.skippedLines),
                  })}
                </div>
                {selected.importState && (
                  <div className="text-ink-muted" data-import-selected-state>
                    {selected.importState === 'ready'
                      ? t('importExternal.state.ready')
                      : fmt(t('importExternal.state.recoverableBody'), {
                        sessionId: selected.importedSessionId ?? '',
                      })}
                  </div>
                )}
              </div>
            )}

            <label
              className={`flex items-start gap-2 text-xs mb-3 cursor-pointer select-none ${selected ? '' : 'opacity-50'}`}
              data-import-upstream-toggle
            >
              <input
                type="checkbox"
                checked={includeUpstream}
                disabled={!selected || busy}
                onChange={(event) => setIncludeUpstream(event.target.checked)}
                className="mt-0.5 accent-accent"
              />
              <span>
                <span className="text-ink">{t('importExternal.includeUpstream')}</span>
                <span className="block text-2xs text-ink-faint mt-0.5">{t('importExternal.includeUpstreamHint')}</span>
              </span>
            </label>
            {includeUpstream && selected && (
              <div className="rounded-xl border border-line bg-card px-3 py-2 mb-3 text-2xs" data-import-upstream-preview>
                <div className="font-medium text-ink-faint uppercase tracking-wide mb-1">
                  {t('importExternal.upstreamTitle')}
                </div>
                {upstreamLoading ? (
                  <div className="text-ink-faint flex items-center gap-1.5">
                    <Loader2 size={11} strokeWidth={2} className="animate-spin" /> {t('importExternal.upstreamLoading')}
                  </div>
                ) : upstreamError ? (
                  <div className="text-red-600" data-import-upstream-error>
                    {fmt(t('importExternal.upstreamFailed'), { message: upstreamError })}
                  </div>
                ) : upstream && upstream.length > 0 ? (
                  <ol className="space-y-1">
                    {upstream.map((entry, index) => {
                      const state = stateLabelKey(entry);
                      return (
                        <li key={entry.providerSessionId} className="flex items-start gap-2" data-import-upstream-entry={entry.providerSessionId}>
                          <span className="text-ink-faint w-4 shrink-0">{index + 1}.</span>
                          <span className="flex-1 min-w-0">
                            <span className="text-ink break-all">{entry.title || entry.providerSessionId}</span>
                            <span className="block text-ink-faint break-all">
                              {entry.providerSessionId} · {fmt(t('importExternal.turns'), { count: entry.turnCount })}
                              {entry.cwd ? ` · ${entry.cwd}` : ''}
                              {state ? ` · ${t(state)}` : ''}
                            </span>
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                ) : (
                  <div className="text-ink-faint" data-import-upstream-empty>{t('importExternal.upstreamEmpty')}</div>
                )}
                {upstreamTruncated && (
                  <div className="text-amber-700 mt-1" data-import-upstream-truncated>
                    {t('importExternal.upstreamTruncated')}
                  </div>
                )}
                {unregisteredUpstreamCwds.length > 0 && (
                  <div className="text-red-600 mt-1" data-import-upstream-cwd-error>
                    {fmt(t('importExternal.upstreamWorkspaceUnregistered'), { cwd: unregisteredUpstreamCwds.join(', ') })}
                  </div>
                )}
              </div>
            )}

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
              {plannedUpstream.length > 0 && (
                <div className="flex gap-2" data-import-summary-upstream>
                  <dt className="text-ink-faint w-24 shrink-0">{t('importExternal.summaryUpstream')}</dt>
                  <dd className="text-ink">
                    {fmt(t('importExternal.summaryUpstreamCount'), {
                      count: plannedUpstream.length,
                      boundary: upstreamSkippedAtBoundary,
                    })}
                  </dd>
                </div>
              )}
            </dl>

            {upstreamTruncated && (
              <div className="text-2xs text-amber-700 bg-amber-500/5 border border-amber-500/20 rounded-lg px-3 py-2 mb-3" data-import-review-truncated>
                {t('importExternal.upstreamTruncated')}
              </div>
            )}
            {unregisteredUpstreamCwds.length > 0 && (
              <div className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3" data-import-review-upstream-cwd>
                {fmt(t('importExternal.upstreamWorkspaceUnregistered'), { cwd: unregisteredUpstreamCwds.join(', ') })}
              </div>
            )}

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

            {batch && batch.total > 1 && (
              <div className="text-2xs text-ink-muted bg-wash rounded-lg px-3 py-2 mb-3" data-import-batch>
                {fmt(t('importExternal.batchProgress'), {
                  done: String(batch.done),
                  total: String(batch.total),
                })}
                {batch.current ? ` · ${batch.current}` : ''}
              </div>
            )}

            {batch?.stopped && !busy && (
              <div className="text-2xs text-amber-700 bg-amber-500/5 border border-amber-500/20 rounded-lg px-3 py-2 mb-3" data-import-stopped>
                {t('importExternal.stopped')}
              </div>
            )}

            {failure && (
              <div className="text-xs text-red-600 bg-red-500/5 border border-red-500/20 rounded-lg px-3 py-2 mb-3" data-import-failure>
                {fmt(t('importExternal.failure'), { message: errorText(failure.code, failure.message) })}
                {batch && batch.done > 0 && (
                  <span className="block text-2xs text-ink-faint mt-0.5">{t('importExternal.partialRecoverable')}</span>
                )}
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
              {busy ? (
                <button
                  onClick={requestStop}
                  disabled={stopping}
                  className="text-xs border border-line text-ink-muted hover:text-ink hover:bg-wash px-4 py-2 rounded-lg transition-colors disabled:opacity-60 flex items-center gap-1.5"
                  data-import-stop
                >
                  {stopping
                    ? <Loader2 size={13} strokeWidth={2} className="animate-spin" />
                    : <Square size={12} strokeWidth={2} />}
                  {stopping ? t('importExternal.stopping') : t('importExternal.stop')}
                </button>
              ) : (
                <button
                  onClick={() => void runImport()}
                  disabled={!acknowledged || unregisteredUpstreamCwds.length > 0 || !upstreamReady}
                  className="text-xs bg-accent hover:bg-accent-strong text-white px-4 py-2 rounded-lg transition-colors disabled:opacity-50 flex items-center gap-1.5"
                  data-import-run
                >
                  {t('importExternal.run')}
                </button>
              )}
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
              {!binding && includeUpstream && batch && batch.done > 1 && (
                <p className="text-2xs text-ink-faint leading-relaxed max-w-sm mb-2" data-import-done-upstream>
                  {fmt(t('importExternal.doneUpstream'), { count: batch.done - 1 })}
                </p>
              )}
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
