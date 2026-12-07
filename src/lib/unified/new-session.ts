// The new-session dialog's model, kept out of React so S1 can exercise it
// against an in-memory provider.
//
// Rules the ticket owns:
//   - three runner cards, only Claude selectable in this milestone;
//   - cwd comes only from a registered workspace, with an inline error;
//   - a duplicate title warns but never blocks;
//   - a failed create keeps the draft so retry is one click;
//   - before the first turn, a provider change reconfigures the same session
//     and reuses the frame, while a cwd change replaces the session and rebinds
//     the frame (ADR 0010).

import { asSessionError, SessionError } from './contract';
import type { BlankReconfigureInput, BlankReconfigureResult, NewSessionInput, SessionProvider } from './contract';
import { addFrame, rebindSession, removeSession } from './canvas-document';
import type { CanvasDocument, CanvasPosition } from './canvas-document';

export interface RunnerOption {
  id: string;
  label: string;
  available: boolean;
  reason?: string;
}

/** Only Claude is wired to a host driver in this milestone; the other two are
 *  visible so the choice is explicit, not hidden. */
export const RUNNERS: readonly RunnerOption[] = [
  { id: 'claude', label: 'Claude Code', available: true },
  { id: 'codex', label: 'Codex', available: false, reason: 'runner-not-supported' },
  { id: 'pi', label: 'Pi', available: false, reason: 'runner-not-supported' },
] as const;

export interface WorkspaceOption {
  id: string;
  path: string;
  name?: string;
}

export interface NewSessionDraft {
  provider: string;
  cwd: string;
  title: string;
  model?: string;
  permissionMode?: string;
}

export interface NewSessionErrors {
  provider?: string;
  cwd?: string;
  title?: string;
}

export interface NewSessionWarnings {
  title?: string;
}

export interface NewSessionContext {
  workspaces: readonly WorkspaceOption[];
  existingTitles: readonly string[];
}

export interface NewSessionFailure {
  code: string;
  message: string;
}

export interface NewSessionState {
  draft: NewSessionDraft;
  errors: NewSessionErrors;
  warnings: NewSessionWarnings;
  phase: 'editing' | 'creating' | 'failed' | 'created';
  failure?: NewSessionFailure;
  result?: { sessionId: string; warning?: string };
}

export interface NewSessionCreation {
  state: NewSessionState;
  result?: { sessionId: string; warning?: string };
}

export function initialNewSessionState(defaults: Partial<NewSessionDraft> = {}): NewSessionState {
  return {
    draft: {
      provider: defaults.provider ?? 'claude',
      cwd: defaults.cwd ?? '',
      title: defaults.title ?? '',
      model: defaults.model,
      permissionMode: defaults.permissionMode,
    },
    errors: {},
    warnings: {},
    phase: 'editing',
  };
}

export function validateNewSessionDraft(
  draft: NewSessionDraft,
  context: NewSessionContext,
): { errors: NewSessionErrors; warnings: NewSessionWarnings } {
  const errors: NewSessionErrors = {};
  const warnings: NewSessionWarnings = {};

  const runner = RUNNERS.find((candidate) => candidate.id === draft.provider);
  if (!runner || !runner.available) {
    errors.provider = runner ? 'runner-unavailable' : 'runner-unknown';
  }

  if (!draft.cwd) {
    errors.cwd = 'cwd-required';
  } else if (!context.workspaces.some((workspace) => workspace.path === draft.cwd)) {
    errors.cwd = 'workspace-unregistered';
  }

  // Duplicate titles are a warning: sessions are keyed by id, not title.
  const title = draft.title.trim();
  if (title && context.existingTitles.some((existing) => existing.trim() === title)) {
    warnings.title = 'duplicate-title';
  }

  return { errors, warnings };
}

/** Update the draft and re-validate against the current workspaces/titles.
 *  Editing clears a previous failure but never loses the draft. */
export function updateNewSessionDraft(
  state: NewSessionState,
  patch: Partial<NewSessionDraft>,
  context: NewSessionContext,
): NewSessionState {
  const draft = { ...state.draft, ...patch };
  const { errors, warnings } = validateNewSessionDraft(draft, context);
  return {
    draft,
    errors,
    warnings,
    phase: state.phase === 'created' ? 'created' : 'editing',
  };
}

/** Create exactly when validation permits it. On failure the returned state
 *  keeps the draft and the code, so the dialog can offer retry without the
 *  user re-entering anything. */
export async function submitNewSession(
  client: Pick<SessionProvider, 'create'>,
  state: NewSessionState,
  context: NewSessionContext,
): Promise<NewSessionCreation> {
  const { errors, warnings } = validateNewSessionDraft(state.draft, context);
  if (errors.provider || errors.cwd) {
    return { state: { ...state, errors, warnings, phase: 'editing' } };
  }

  const pending: NewSessionState = { ...state, errors, warnings, phase: 'creating' };
  const input: NewSessionInput = {
    provider: state.draft.provider,
    cwd: state.draft.cwd,
    title: state.draft.title.trim() || undefined,
    model: state.draft.model,
    permissionMode: state.draft.permissionMode,
  };

  try {
    const result = await client.create(input);
    return { state: { ...pending, phase: 'created', result }, result };
  } catch (error) {
    const normalized = asSessionError(error);
    return {
      state: {
        ...pending,
        phase: 'failed',
        failure: { code: normalized.code, message: normalized.message },
      },
    };
  }
}

export interface FrameForSessionInput {
  frameId: string;
  sessionId: string;
  position: CanvasPosition;
  collapsed?: boolean;
}

/** Confirm puts exactly one frame on the canvas. Session facts are not passed
 *  into the document: the projection fills them from the host. */
export function createFrameForSession(doc: CanvasDocument, input: FrameForSessionInput): CanvasDocument {
  return addFrame(doc, {
    frameId: input.frameId,
    sessionId: input.sessionId,
    position: input.position,
    collapsed: input.collapsed,
  });
}

export interface ReconfigureFrameResult {
  doc: CanvasDocument;
  result: BlankReconfigureResult;
  /** True when the host replaced the session (a cwd change): the frame now
   *  follows the new id while keeping its node ids and edges. */
  rebound: boolean;
}

export async function reconfigureBlankFrame(
  client: Pick<SessionProvider, 'reconfigureBlankSession'>,
  doc: CanvasDocument,
  sessionId: string,
  input: BlankReconfigureInput,
): Promise<ReconfigureFrameResult> {
  const result = await client.reconfigureBlankSession(sessionId, input);
  const rebound = result.sessionId !== sessionId;
  return {
    doc: rebound ? rebindSession(doc, sessionId, result.sessionId) : doc,
    result,
    rebound,
  };
}

/** Cancel before the first turn discards the blank session and removes its
 *  frame. If the host refuses (the session already started), the document is
 *  left untouched and the error surfaces. */
export async function cancelEmptyFrame(
  client: Pick<SessionProvider, 'discardBlankSession'>,
  doc: CanvasDocument,
  sessionId: string,
): Promise<CanvasDocument> {
  if (doc.turns.some((turn) => turn.sessionId === sessionId)) {
    throw new SessionError('invalid-state', 'a session that has started a turn cannot be discarded', {
      reason: 'session-started',
    });
  }
  await client.discardBlankSession(sessionId);
  return removeSession(doc, sessionId);
}
