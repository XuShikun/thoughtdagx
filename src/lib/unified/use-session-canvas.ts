// React binding for the session canvas layer: one controller per canvas,
// re-created when the active project changes, and re-rendered when the
// projection or the document moves.

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { CanvasPosition } from './canvas-document';
import { canvasDocumentStorage } from './idb-storage';
import { createHttpCanvasProvider, resolveCanvasBridgeBase, type HttpCanvasProvider } from './http-provider';
import { SessionCanvas, type SessionFlowNode } from './session-canvas';

export interface UseSessionCanvasOptions {
  canvasId: string | null;
  placement: () => CanvasPosition;
  onToggleCollapse?: (sessionId: string) => void;
  onConfigure?: (sessionId: string) => void;
  onFreezeSources?: (nodeIds: string[], at: string) => void;
  onOpenDetail?: (sessionId: string, turnId: string) => void;
}

export interface SessionCanvasHandle {
  canvas: SessionCanvas | null;
  provider: HttpCanvasProvider | null;
  nodes: SessionFlowNode[];
}

export function useSessionCanvas({
  canvasId,
  placement,
  onToggleCollapse,
  onConfigure,
  onFreezeSources,
  onOpenDetail,
}: UseSessionCanvasOptions): SessionCanvasHandle {
  // Build-time capability: the plugin sets VITE_DSH_BRIDGE; a plain web build
  // has no session host, so the feature is simply absent.
  const provider = useMemo(() => {
    const base = resolveCanvasBridgeBase();
    return base ? createHttpCanvasProvider(base) : null;
  }, []);

  const canvas = useMemo(() => {
    if (!canvasId || !provider) return null;
    return new SessionCanvas({
      provider,
      storage: canvasDocumentStorage,
      canvasId,
    });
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
    });
  }, [canvas, placement, onToggleCollapse, onConfigure, onFreezeSources, onOpenDetail]);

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

  return { canvas, provider, nodes };
}
