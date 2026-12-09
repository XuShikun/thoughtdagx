// The browser's SessionProvider over the host bridge (#25, #29).
//
// The canvas never imports the host; it speaks the same HTTP surface the
// plugin mounts (`<VITE_DSH_BRIDGE>/canvas`) and gets the contract's
// `SessionSnapshot` / `ClientEvent` values back. The SSE `subscribe` route is
// the event stream: the host replays the durable log above `since`, then live
// rows, and the projection's revision gate keeps that idempotent.

import {
  SessionError,
  type BindToCanvasResult,
  type BlankReconfigureInput,
  type BlankReconfigureResult,
  type ClientEvent,
  type ConvertSessionResult,
  type ForkInput,
  type ForkResult,
  type IgnoreExternalTurnsResult,
  type ImportGenerationInput,
  type ImportGenerationResult,
  type ImportSessionInput,
  type ExternalSessionScan,
  type Lease,
  type RecheckInput,
  type RecheckResult,
  type MigrateHomeResult,
  type ModelOption,
  type NewSessionInput,
  type OpenSessionResult,
  type RedoInput,
  type RedoPreview,
  type RedoResult,
  type ReleaseCanvasResult,
  type RewindInput,
  type ScanExternalSessionsInput,
  type RewindPreview,
  type RewindResult,
  type SessionCapabilities,
  type SessionErrorCode,
  type SessionProvider,
  type SessionSnapshot,
  type SourceDescriptor,
  type SubagentDispatchInput,
  type TurnCut,
  type TurnInput,
} from './contract';

export interface WorkspaceOption {
  id: string;
  path: string;
  name?: string;
}

export interface HttpCanvasProvider extends SessionProvider {
  /** The dialog's workspace picker: registered folders only. */
  listWorkspaces(): Promise<WorkspaceOption[]>;
  /** The external-session listing (#41). Read-only, retryable, and separate
   *  from `importSession`: a scan never creates or seeds anything. */
  scanExternalSessions(input?: ScanExternalSessionsInput): Promise<ExternalSessionScan>;
}

interface Envelope<T> {
  ok: boolean;
  result?: T;
  error?: { code: SessionErrorCode; message: string; detail?: Record<string, unknown> };
}

const STATIC_CAPABILITIES: SessionCapabilities = {
  blankReconfigure: true,
  blankDiscard: true,
  // The host forks at a turn boundary (#36); the per-session snapshot carries
  // the authoritative declaration, this is the driver-level surface.
  forkAnchors: true,
};

function encode(value: string): string {
  return encodeURIComponent(value);
}

/** Resolve the bridge base from the build's `VITE_DSH_BRIDGE`. A null means
 *  this build is not embedded in a host and the unified canvas stays off. */
export function resolveCanvasBridgeBase(
  bridge: string | undefined = import.meta.env.VITE_DSH_BRIDGE as string | undefined,
): string | null {
  if (!bridge) return null;
  return `${bridge.replace(/\/+$/, '')}/canvas`;
}

export function createHttpCanvasProvider(base: string): HttpCanvasProvider {
  const root = base.replace(/\/+$/, '');

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(root + path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let envelope: Envelope<T>;
    try {
      envelope = await response.json() as Envelope<T>;
    } catch {
      throw new SessionError('internal', `${method} ${path}: HTTP ${response.status}`);
    }
    if (!envelope.ok) {
      const code = envelope.error?.code ?? 'internal';
      const message = envelope.error?.message ?? `${method} ${path} failed`;
      throw new SessionError(code, message, envelope.error?.detail);
    }
    return envelope.result as T;
  }

  const provider: HttpCanvasProvider = {
    provider: 'claude',
    capabilities: () => STATIC_CAPABILITIES,
    listWorkspaces: async () => {
      const answer = await request<{ workspaces?: WorkspaceOption[] }>('GET', '/workspaces');
      return answer.workspaces ?? [];
    },

    create: (input: NewSessionInput) => request('POST', '/sessions', input),
    read: (sessionId: string) => request<SessionSnapshot>('GET', `/sessions/${encode(sessionId)}`),
    send: (sessionId: string, input: TurnInput) =>
      request<{ turnId: string }>('POST', `/sessions/${encode(sessionId)}/send`, input),
    cancelTurn: (sessionId: string, turnId: string) =>
      request<void>('POST', `/sessions/${encode(sessionId)}/turns/${encode(turnId)}/cancel`),
    cancelSubagent: (sessionId: string, runId: string) =>
      request<void>('POST', `/sessions/${encode(sessionId)}/subagent/${encode(runId)}/cancel`),
    fork: (sessionId: string, cut: TurnCut, input?: ForkInput) =>
      // The cut, the optional explicit seed and the child's canvas travel in
      // one body; the host binds the child's home from `canvasId` (#36).
      request<ForkResult>('POST', `/sessions/${encode(sessionId)}/fork`, { cut, ...(input ?? {}) }),
    previewRewind: (sessionId: string, turnId: string) =>
      request<RewindPreview>('POST', `/sessions/${encode(sessionId)}/rewind/preview`, { turnId }),
    applyRewind: (sessionId: string, turnId: string, input: RewindInput) =>
      request<RewindResult>('POST', `/sessions/${encode(sessionId)}/rewind/apply`, {
        turnId,
        ...(input ?? {}),
      }),
    previewRedo: (sessionId: string, turnId: string) =>
      request<RedoPreview>('POST', `/sessions/${encode(sessionId)}/redo/preview`, { turnId }),
    redo: (sessionId: string, input: RedoInput) =>
      request<RedoResult>('POST', `/sessions/${encode(sessionId)}/redo`, input),
    reconfigureBlankSession: (sessionId: string, input: BlankReconfigureInput) =>
      request<BlankReconfigureResult>('POST', `/sessions/${encode(sessionId)}/blank/reconfigure`, input),
    discardBlankSession: (sessionId: string) =>
      request<void>('DELETE', `/sessions/${encode(sessionId)}/blank`),
    dispatchSubagent: (sessionId: string, input: SubagentDispatchInput) =>
      request<{ runId: string }>('POST', `/sessions/${encode(sessionId)}/subagent`, input),
    importSession: (input: ImportSessionInput) =>
      request<{ sessionId: string; generation: number; reused?: boolean }>('POST', '/imports', input),
    // The recovery exits (#42). The DSH session id is the route's importId;
    // a generation request also names the provider session explicitly.
    importGeneration: (input: ImportGenerationInput) =>
      request<ImportGenerationResult>(
        'POST',
        `/imports/${encode(input.providerSessionId)}/generation`,
        input,
      ),
    recheckAndTakeOver: (sessionId: string, input?: RecheckInput) =>
      request<RecheckResult>('POST', `/imports/${encode(sessionId)}/recheck`, input ?? {}),
    ignoreExternalTurns: (sessionId: string) =>
      request<IgnoreExternalTurnsResult>('POST', `/imports/${encode(sessionId)}/ignore`, {}),
    releaseRuntime: (sessionId: string) =>
      request<void>('POST', `/sessions/${encode(sessionId)}/runtime/release`),
    // In-place conversion (#44): the canvas names itself so the host records
    // `converted.canvasId`; the body carries no provider content.
    convertSession: (sessionId: string, canvasId: string) =>
      request<ConvertSessionResult>('POST', `/sessions/${encode(sessionId)}/convert`, { canvasId }),
    // The one home canvas (#39): only an explicit "make home" (or the unbind
    // that clears it) moves it.
    migrateHome: (sessionId: string, canvasId: string | null) =>
      request<MigrateHomeResult>('POST', '/migrate-home', { sessionId, canvasId }),
    // Opening and forgetting are the recovery exits for an orphaned frame
    // (#46). `openSession` names the provider session so the UI can jump into
    // the DSH session; `forgetSession` drops the registry record and its home.
    openSession: (sessionId: string) =>
      request<OpenSessionResult>('POST', '/open-session', { sessionId }),
    forgetSession: (sessionId: string) =>
      request<boolean>('POST', `/sessions/${encode(sessionId)}/forget`),
    releaseCanvas: (canvasId: string) =>
      request<ReleaseCanvasResult>('POST', '/canvas/release', { canvasId }),
    // Sidebar binding (#43): the route names the existing DSH session; the body
    // carries only the placement. No provider transcript is read or seeded.
    bindToCanvas: (sessionId: string, canvasId: string, provider?: string | null) =>
      request<BindToCanvasResult>('POST', `/sessions/${encode(sessionId)}/bind`, {
        canvasId,
        ...(provider ? { provider } : {}),
      }),
    setModel: (sessionId: string, model: string) =>
      request<void>('PATCH', `/sessions/${encode(sessionId)}/model`, { model }),
    setPermissionMode: (sessionId: string, mode: string) =>
      request<void>('PATCH', `/sessions/${encode(sessionId)}/permission`, { mode }),
    listModels: async (provider: string) => {
      const answer = await request<{ provider?: string; models?: ModelOption[] }>(
        'GET',
        `/models?provider=${encode(provider)}`,
      );
      return answer.models ?? [];
    },
    acquireLease: (sessionId: string, lease: Lease) =>
      request<{ lease: Lease }>('POST', `/sessions/${encode(sessionId)}/lease`, { lease }),
    discoverSources: () => request<SourceDescriptor[]>('GET', '/sources'),
    // Scanning (#41): the query carries no body because the route is a read.
    scanExternalSessions: (input: ScanExternalSessionsInput = {}) => {
      const query = new URLSearchParams();
      if (input.provider) query.set('provider', input.provider);
      if (input.providerSessionId) query.set('providerSessionId', input.providerSessionId);
      if (input.includeUpstream) query.set('includeUpstream', '1');
      const suffix = query.toString();
      return request<ExternalSessionScan>('GET', `/imports/scan${suffix ? `?${suffix}` : ''}`);
    },

    events: (sessionId: string, since = 0) => streamEvents(sessionId, since),
  };

  async function* streamEvents(sessionId: string, since: number): AsyncIterable<ClientEvent> {
    const controller = new AbortController();
    try {
      const response = await fetch(
        `${root}/sessions/${encode(sessionId)}/events?since=${encodeURIComponent(String(since))}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'text/event-stream' },
          signal: controller.signal,
        },
      );
      if (!response.ok || response.body === null) {
        // Fall back to pages when a proxy refuses to stream.
        yield* pageEvents(sessionId, since);
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const event = parseFrame(frame);
          if (event) yield event;
          boundary = buffer.indexOf('\n\n');
        }
      }
    } finally {
      controller.abort();
    }
  }

  async function* pageEvents(sessionId: string, since: number): AsyncIterable<ClientEvent> {
    let cursor = since;
    for (;;) {
      const page = await request<{ events: ClientEvent[]; cursor: number }>(
        'GET',
        `/sessions/${encode(sessionId)}/events/page?since=${encodeURIComponent(String(cursor))}&limit=200`,
      );
      for (const event of page.events ?? []) yield event;
      if (typeof page.cursor === 'number' && page.cursor > cursor) cursor = page.cursor;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  return provider;
}

function parseFrame(frame: string): ClientEvent | null {
  let data = '';
  let isError = false;
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) isError = line.slice(6).trim() === 'error';
    else if (line.startsWith('data:')) data += `${line.slice(5).trim()}\n`;
  }
  if (!data) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (isError) {
    const error = (parsed as { error?: { code?: SessionErrorCode; message?: string; detail?: Record<string, unknown> } })?.error;
    throw new SessionError(error?.code ?? 'internal', error?.message ?? 'the event stream failed', error?.detail);
  }
  return parsed as ClientEvent;
}
