// React binding for the session canvas layer: one controller per canvas,
// re-created when the active project changes, and re-rendered when the
// projection or the document moves.

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { CanvasPosition } from './canvas-document';
import { canvasDocumentStorage } from './idb-storage';
import { createHttpCanvasProvider, resolveCanvasBridgeBase, type HttpCanvasProvider } from './http-provider';
import { SessionCanvas, type SessionFlowEdge, type SessionFlowNode } from './session-canvas';
import type { CanvasNodeKind } from './canvas-edges';
import type { CanvasSourceFacts } from './payload';
import { buildDispatchInstruction } from './subagent';
import { useI18n } from '../../i18n';

export interface UseSessionCanvasOptions {
  canvasId: string | null;
  placement: () => CanvasPosition;
  onToggleCollapse?: (sessionId: string) => void;
  onConfigure?: (sessionId: string) => void;
  onFreezeSources?: (nodeIds: string[], at: string) => void;
  onOpenDetail?: (sessionId: string, turnId: string) => void;
  onBranch?: (sessionId: string, turnId: string) => void;
  onRedo?: (sessionId: string, turnId: string) => void;
  onRestoreFiles?: (sessionId: string, turnId: string) => void;
  onKeepRedo?: (sessionId: string, turnId: string) => void;
  /** Resolve a project canvas node's kind, so a drag can tell a material from
   *  a thought node. Session ids are recognised by prefix. */
  nodeKind?: (nodeId: string) => CanvasNodeKind | 'frame' | undefined;
  /** Resolve a project canvas node's staged-payload facts. Content is read
   *  when the send freezes it, never persisted in the canvas document (#34). */
  resolveCanvasSource?: (nodeId: string) => CanvasSourceFacts | undefined;
  /** The node plus its upstream structural canvas nodes, used to refuse an
   *  injection that would feed a session content derived from it (#35). */
  upstreamOf?: (nodeId: string) => readonly string[];
  /** The display name of a canvas, so a read-only link can name its home
   *  instead of showing an id (#39). */
  canvasLabelOf?: (canvasId: string) => string | undefined;
  /** Follow a link to its home canvas (the sidebar or the switcher). */
  onOpenHomeCanvas?: (canvasId: string) => void;
  /** Open the DSH session itself (the persistent header action and the map
   *  summary's "open in session"). The canvas never answers approvals, so this
   *  is the only route to a pending approval (#46). */
  onOpenSession?: (sessionId: string) => void;
}

export interface SessionCanvasHandle {
  canvas: SessionCanvas | null;
  provider: HttpCanvasProvider | null;
  nodes: SessionFlowNode[];
  edges: SessionFlowEdge[];
}

export function useSessionCanvas({
  canvasId,
  placement,
  onToggleCollapse,
  onConfigure,
  onFreezeSources,
  onOpenDetail,
  onBranch,
  onRedo,
  onRestoreFiles,
  onKeepRedo,
  nodeKind,
  resolveCanvasSource,
  upstreamOf,
  canvasLabelOf,
  onOpenHomeCanvas,
  onOpenSession,
}: UseSessionCanvasOptions): SessionCanvasHandle {
  // Build-time capability: the plugin sets VITE_DSH_BRIDGE; a plain web build
  // has no session host, so the feature is simply absent.
  const provider = useMemo(() => {
    const base = resolveCanvasBridgeBase();
    return base ? createHttpCanvasProvider(base) : null;
  }, []);

  // The retry pre-fill follows the UI language without pulling the i18n store
  // into the pure canvas module. The four mandatory semantics are the same.
  const dispatchInstructionOf = useCallback(
    (sourceBranchNodeId: string) => buildDispatchInstruction({
      sourceBranchNodeId,
      lang: useI18n.getState().lang,
    }),
    [],
  );

  const canvas = useMemo(() => {
    if (!canvasId || !provider) return null;
    return new SessionCanvas({
      provider,
      storage: canvasDocumentStorage,
      canvasId,
      nodeKind,
      canvasLabelOf,
      onOpenHomeCanvas,
      onOpenSession,
      dispatchInstructionOf,
    });
    // `nodeKind` is refreshed through setCallbacks below; it must not rebuild
    // the controller, which would drop its streams and document lock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasId, provider]);

  // Callbacks may change identity every render (App's placement reads the live
  // canvas); hand the latest set to the long-lived controller after render.
  useEffect(() => {
    canvas?.setCallbacks({
      placement,
      onToggleCollapse,
      onConfigure,
      onFreezeSources,
      onOpenDetail,
      onBranch,
      onRedo,
      onRestoreFiles,
      onKeepRedo,
      nodeKind,
      resolveCanvasSource,
      upstreamOf,
      canvasLabelOf,
      onOpenHomeCanvas,
      onOpenSession,
      dispatchInstructionOf,
    });
  }, [
    canvas, placement, onToggleCollapse, onConfigure, onFreezeSources, onOpenDetail, onBranch,
    onRedo, onRestoreFiles, onKeepRedo, nodeKind, resolveCanvasSource, upstreamOf, canvasLabelOf,
    onOpenHomeCanvas, onOpenSession, dispatchInstructionOf,
  ]);

  const subscribe = useCallback(
    (listener: () => void) => (canvas ? canvas.subscribe(listener) : () => {}),
    [canvas],
  );
  const revision = useSyncExternalStore(
    subscribe,
    () => canvas?.getVersion() ?? 0,
    () => 0,
  );

  useEffect(() => {
    if (!canvas) return;
    void canvas.load();
    return () => canvas.dispose();
  }, [canvas]);

  // Controller state is mutable, so recompute on every committed revision
  // rather than memoizing on identities that never change.
  void revision;
  const nodes = canvas?.nodes() ?? [];
  const edges = canvas?.edges() ?? [];

  return { canvas, provider, nodes, edges };
}
