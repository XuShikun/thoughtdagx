import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath, type EdgeProps } from '@xyflow/react';
import { X } from 'lucide-react';
import type { SessionFlowEdge } from '../lib/unified/session-canvas';
import { useT } from '../i18n';

type UnifiedEdgeData = SessionFlowEdge['data'];

/**
 * One cross-context edge (#33). The stroke is already resolved by the
 * controller from the edge's kind and depth — solid is a continuation,
 * dashed a single-turn reference, dotted a full reference or an injection —
 * and this component only draws it. There is no depth control here: depth is
 * fixed when the edge is drawn, so a selected edge offers removal only.
 */
export default function UnifiedEdgeView({
  id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition,
  style, markerEnd, selected, interactionWidth, data,
}: EdgeProps) {
  const t = useT();
  // Registered under a free-form edge type, so React Flow hands us its base
  // data shape; the controller wrote this edge and its shape is fixed.
  const edge = data as UnifiedEdgeData | undefined;
  // The depth badge only states what the gesture already chose; it is not a
  // control (#35).
  const depth = edge?.kind === 'injection'
    ? 'injection' as const
    : edge?.kind === 'reference'
      ? (edge.contextDepth === 'full' ? 'full' as const : 'single' as const)
      : null;
  const depthLabel = depth === 'injection'
    ? t('edge.depth.injection')
    : depth === 'full'
      ? t('edge.depth.full')
      : depth === 'single' ? t('edge.depth.single') : null;
  const [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 14,
  });
  return (
    <>
      <BaseEdge
        path={path}
        style={selected ? { ...style, strokeWidth: 3 } : style}
        markerEnd={markerEnd}
        interactionWidth={interactionWidth ?? 20}
      />
      {selected && edge?.onDeleteEdge && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan flex items-center"
            style={{
              position: 'absolute',
              pointerEvents: 'all',
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
            data-unified-edge={id}
          >
            {depthLabel && (
              <span
                className="mr-1 inline-flex items-center rounded-full border border-line bg-card px-1.5 py-0.5 text-2xs text-ink-muted shadow-sm"
                data-unified-edge-depth={depth}
              >
                {depthLabel}
              </span>
            )}
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                edge.onDeleteEdge?.(id);
              }}
              className="w-6 h-6 rounded-full bg-card border border-line shadow-md flex items-center justify-center text-ink-faint hover:text-red-500 hover:border-red-300 transition-colors"
              title={t('canvas.deleteEdgeTitle')}
            >
              <X size={13} strokeWidth={2} />
            </button>
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
