// The canvas-side action surface, over an injected SessionProvider.
//
// Canvas code calls these methods; it never imports the host bridge. The
// client owns the two cheap gates that keep a doomed request off the wire:
// writes need an `owned` lease, and a fork needs a linked provider session.
// Everything else — workspace resolution, anchors, runtime lifetime — belongs
// to the host and arrives as a contract error.

import { SessionError, unsupported } from './contract';
import type {
  BlankReconfigureInput,
  BlankReconfigureResult,
  Capability,
  ClientEvent,
  ConvertSessionResult,
  ForkInput,
  ForkResult,
  IgnoreExternalTurnsResult,
  ImportGenerationInput,
  ImportGenerationResult,
  ImportSessionInput,
  Lease,
  NewSessionInput,
  RecheckInput,
  RecheckResult,
  RedoInput,
  RedoPreview,
  RedoResult,
  RewindInput,
  RewindPreview,
  RewindResult,
  SessionCapabilities,
  SessionProvider,
  SessionSnapshot,
  SourceDescriptor,
  SubagentDispatchInput,
  TurnCut,
  TurnInput,
} from './contract';

export interface CanvasSessionClient {
  readonly provider: string;
  capabilities(sessionId?: string): SessionCapabilities;

  create(input: NewSessionInput): Promise<{ sessionId: string; warning?: string }>;
  read(sessionId: string): Promise<SessionSnapshot>;
  events(sessionId: string, since?: number): AsyncIterable<ClientEvent>;
  send(sessionId: string, input: TurnInput): Promise<{ turnId: string }>;
  cancelTurn(sessionId: string, turnId: string): Promise<void>;
  fork(sessionId: string, cut: TurnCut, input?: ForkInput): Promise<ForkResult>;
  previewRewind(sessionId: string, turnId: string): Promise<RewindPreview>;
  applyRewind(sessionId: string, turnId: string, input: RewindInput): Promise<RewindResult>;
  previewRedo(sessionId: string, turnId: string): Promise<RedoPreview>;
  redo(sessionId: string, input: RedoInput): Promise<RedoResult>;
  reconfigureBlankSession(sessionId: string, input: BlankReconfigureInput): Promise<BlankReconfigureResult>;
  discardBlankSession(sessionId: string): Promise<void>;
  dispatchSubagent(sessionId: string, input: SubagentDispatchInput): Promise<{ runId: string }>;
  importSession(input: ImportSessionInput): Promise<{ sessionId: string; generation: number; reused?: boolean }>;
  releaseRuntime(sessionId: string): Promise<void>;
  convertSession(sessionId: string, canvasId: string): Promise<ConvertSessionResult>;

  importGeneration(input: ImportGenerationInput): Promise<ImportGenerationResult>;
  recheckAndTakeOver(sessionId: string, input?: RecheckInput): Promise<RecheckResult>;
  ignoreExternalTurns(sessionId: string): Promise<IgnoreExternalTurnsResult>;

  setModel(sessionId: string, model: string): Promise<void>;
  setPermissionMode(sessionId: string, mode: string): Promise<void>;
  acquireLease(sessionId: string, lease: Lease): Promise<{ lease: Lease }>;
  discoverSources(): Promise<SourceDescriptor[]>;
}

export function createCanvasSessionClient(provider: SessionProvider): CanvasSessionClient {
  const caps = (sessionId?: string): SessionCapabilities => provider.capabilities(sessionId);
  const requireCapability = (sessionId: string | undefined, capability: Capability, action: string): void => {
    if (caps(sessionId)[capability] !== true) throw unsupported(action);
  };

  return {
    provider: provider.provider,
    capabilities: caps,

    create: (input) => provider.create(input),
    read: (sessionId) => provider.read(sessionId),
    events: (sessionId, since) => provider.events(sessionId, since),
    cancelTurn: (sessionId, turnId) => provider.cancelTurn(sessionId, turnId),
    releaseRuntime: (sessionId) => provider.releaseRuntime(sessionId),
    importSession: (input) => provider.importSession(input),

    convertSession(sessionId, canvasId) {
      // Conversion does not need an `owned` lease: a locked source is exactly
      // what a person may want to convert, and the host repeats the running /
      // lifecycle checks before it writes the fact (#44).
      return provider.convertSession(sessionId, canvasId);
    },

    importGeneration(input) {
      if (typeof provider.importGeneration !== 'function') throw unsupported('importGeneration');
      return provider.importGeneration(input);
    },

    recheckAndTakeOver(sessionId, input) {
      if (typeof provider.recheckAndTakeOver !== 'function') throw unsupported('recheckAndTakeOver');
      return provider.recheckAndTakeOver(sessionId, input);
    },

    ignoreExternalTurns(sessionId) {
      if (typeof provider.ignoreExternalTurns !== 'function') throw unsupported('ignoreExternalTurns');
      return provider.ignoreExternalTurns(sessionId);
    },

    async send(sessionId, input) {
      const snapshot = await provider.read(sessionId);
      if (snapshot.divergence) {
        throw new SessionError('divergence', `session ${sessionId} moved past its import baseline`, {
          sessionId,
          ...snapshot.divergence,
        });
      }
      if (snapshot.lease !== 'owned') {
        throw new SessionError('lease-conflict', `session ${sessionId} is ${snapshot.lease}; it cannot be written here`, {
          sessionId,
          lease: snapshot.lease,
        });
      }
      return provider.send(sessionId, input);
    },

    async fork(sessionId, cut, input = {}) {
      const snapshot = await provider.read(sessionId);
      if (snapshot.divergence) {
        throw new SessionError('divergence', `session ${sessionId} moved past its import baseline`, {
          sessionId,
          ...snapshot.divergence,
        });
      }
      // An unlinked source has nothing safe to fork; the default is refusal.
      // Only the caller's explicit seed choice uses DSH-side context (#36).
      if (snapshot.link !== 'linked' && input.seed !== 'dsh-context') {
        throw new SessionError('unlinked-session', `session ${sessionId} has no provider link; fork is unavailable`, {
          sessionId,
          link: snapshot.link,
        });
      }
      requireCapability(sessionId, 'forkAnchors', 'fork');
      return provider.fork(sessionId, cut, input);
    },

    previewRewind(sessionId, turnId) {
      requireCapability(sessionId, 'rewindFiles', 'previewRewind');
      return provider.previewRewind(sessionId, turnId);
    },

    applyRewind(sessionId, turnId, input) {
      requireCapability(sessionId, 'rewindFiles', 'applyRewind');
      return provider.applyRewind(sessionId, turnId, input);
    },

    previewRedo(sessionId, turnId) {
      requireCapability(sessionId, 'rewindFiles', 'previewRedo');
      return provider.previewRedo(sessionId, turnId);
    },

    redo(sessionId, input) {
      requireCapability(sessionId, 'rewindFiles', 'redo');
      return provider.redo(sessionId, input);
    },

    reconfigureBlankSession(sessionId, input) {
      requireCapability(sessionId, 'blankReconfigure', 'reconfigureBlankSession');
      return provider.reconfigureBlankSession(sessionId, input);
    },

    discardBlankSession(sessionId) {
      requireCapability(sessionId, 'blankDiscard', 'discardBlankSession');
      return provider.discardBlankSession(sessionId);
    },

    dispatchSubagent(sessionId, input) {
      requireCapability(sessionId, 'nativeSubagent', 'dispatchSubagent');
      return provider.dispatchSubagent(sessionId, input);
    },

    setModel(sessionId, model) {
      requireCapability(sessionId, 'modelSwitch', 'setModel');
      if (typeof provider.setModel !== 'function') throw unsupported('setModel');
      return provider.setModel(sessionId, model);
    },

    setPermissionMode(sessionId, mode) {
      requireCapability(sessionId, 'permissionSwitch', 'setPermissionMode');
      if (typeof provider.setPermissionMode !== 'function') throw unsupported('setPermissionMode');
      return provider.setPermissionMode(sessionId, mode);
    },

    acquireLease(sessionId, lease) {
      requireCapability(sessionId, 'leaseAdopt', 'acquireLease');
      if (typeof provider.acquireLease !== 'function') throw unsupported('acquireLease');
      return provider.acquireLease(sessionId, lease);
    },

    discoverSources() {
      if (caps().externalSessionDiscovery !== true) throw unsupported('discoverSources');
      if (typeof provider.discoverSources !== 'function') throw unsupported('discoverSources');
      return provider.discoverSources();
    },
  };
}
