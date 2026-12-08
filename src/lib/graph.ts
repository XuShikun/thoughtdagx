import type { ThoughtNode, ThoughtEdge } from '../types';
import { compileTurnPayload, type StagedSessionTurnSource } from './unified/payload';
import { sessionReferencesFor, type CrossContextSessionReference } from './unified/session-reference-resolver';

/**
 * Post-order DFS up ALL incoming edges (blue, orange, cross-link).
 * Returns ancestors in topological order (roots first, start node last)
 * plus the set of edge ids traversed — the single source of truth for
 * "what does this node's context consist of".
 */
export function walkUpAncestors(
  startIds: string | string[],
  nodes: ThoughtNode[],
  edges: ThoughtEdge[],
): { ordered: ThoughtNode[]; visitedEdgeIds: Set<string> } {
  const starts = Array.isArray(startIds) ? startIds : [startIds];
  const ordered: ThoughtNode[] = [];
  const visited = new Set<string>();
  const visitedEdgeIds = new Set<string>();

  function walkUp(id: string) {
    if (visited.has(id)) return;
    visited.add(id);
    const node = nodes.find((n) => n.id === id);
    if (!node) return;
    // A merge's incoming BLOCKS enter the context in a stated order:
    // contextOrder on the edge (set from the focus panel), falling back
    // to creation order. The order lives on the EDGE — semantics drive
    // rendering, never the other way round: dragging nodes cannot
    // change what a context says.
    const incoming = edges.filter((e) => e.target === id);
    if (incoming.length > 1) {
      incoming.sort((a, b) =>
        ((a.data as { contextOrder?: number } | undefined)?.contextOrder ?? Number.MAX_SAFE_INTEGER)
        - ((b.data as { contextOrder?: number } | undefined)?.contextOrder ?? Number.MAX_SAFE_INTEGER));
    }
    for (const edge of incoming) {
      visitedEdgeIds.add(edge.id);
      walkUp(edge.source);
    }
    ordered.push(node);
  }

  for (const id of starts) walkUp(id);
  return { ordered, visitedEdgeIds };
}

const CONTENT_KINDS = new Set(['note', 'file', 'link']);

/** One dashed reference feeding a context: the node it quotes, the edge
    that brought it, and (for depth 'full') the structural chain behind it. */
export interface ContextReference {
  source: ThoughtNode;
  edge: ThoughtEdge;
  depth: 'quote' | 'full';
  /** Structural ancestors of the source (roots first), source EXCLUDED.
      Quote depth renders these as a one-line question trail; full depth
      renders their whole Q/A transcript inside the block. */
  chain: ThoughtNode[];
  /** A cross-mechanism session reference (#35): the block renders from these
      DSH turn facts, never from project nodes. `source` is the session turn's
      canvas node, kept for identity and focus. */
  session?: StagedSessionTurnSource;
  /** A deeper full reference carries this one: shown in the context tree,
      omitted from the prompt. */
  included?: boolean;
}

export interface ContextPartition {
  /** Content nodes (notes / files / links) feeding this context, any edge kind. */
  materials: ThoughtNode[];
  /** Dashed cross-links into the mainline, one reference block each. */
  references: ContextReference[];
  /** Structural ancestors in chain order, the node itself last. */
  mainline: ThoughtNode[];
}

/**
 * The layered view of a node's context — the single structure behind the
 * prompt builder, the panel's context tree and the follow-up preview, so
 * what the model reads and what the user sees never drift apart.
 *
 * Layers by HOW content enters (the One Rule, ordered):
 *   materials  — content nodes: background blocks with [Note]/[File] identity
 *   references — dashed edges: fenced [Reference] blocks (quote or full)
 *   mainline   — solid edges: the live conversation, strict chain order
 * A reference never forwards its own references (one level of indirection).
 */
export function partitionContext(
  nodeId: string,
  nodes: ThoughtNode[],
  edges: ThoughtEdge[],
): ContextPartition {
  const structural = edges.filter((e) => !e.data?.isCrossLink);
  const crossLinks = edges.filter((e) => e.data?.isCrossLink);

  // Mainline: structural walk only (content ancestors pulled out as materials)
  const { ordered: structuralOrdered } = walkUpAncestors(nodeId, nodes, structural);
  const materials: ThoughtNode[] = [];
  const mainline: ThoughtNode[] = [];
  for (const n of structuralOrdered) {
    (CONTENT_KINDS.has(n.data.stepKind ?? '') ? materials : mainline).push(n);
  }
  const mainlineIds = new Set(structuralOrdered.map((n) => n.id));

  // References: cross-links pointing at the node or any structural ancestor
  const references: ContextReference[] = [];
  const seenRefSources = new Set<string>();
  for (const edge of crossLinks) {
    if (!mainlineIds.has(edge.target)) continue;
    if (mainlineIds.has(edge.source)) continue; // already in the conversation
    if (seenRefSources.has(edge.source)) continue;
    const source = nodes.find((n) => n.id === edge.source);
    if (!source) continue;
    seenRefSources.add(edge.source);
    if (CONTENT_KINDS.has(source.data.stepKind ?? '')) {
      // Hand-wired material is still material — full identity block, no trail
      materials.push(source);
      continue;
    }
    const { ordered: refOrdered } = walkUpAncestors(edge.source, nodes, structural);
    const chain: ThoughtNode[] = [];
    for (const n of refOrdered) {
      if (n.id === edge.source) continue;
      if (mainlineIds.has(n.id)) continue; // shared ancestry stays deduped
      if (CONTENT_KINDS.has(n.data.stepKind ?? '')) continue; // trail is Q/A only
      chain.push(n);
    }
    references.push({ source, edge, depth: edge.data?.contextDepth === 'full' ? 'full' : 'quote', chain });
  }

  // Cross-mechanism references (#35) are session turn → canvas node edges in
  // the unified canvas document. Their ancestry is the DSH session's turn
  // sequence, never this project canvas's structural walk. A covered
  // reference stays in the tree, marked included; the prompt builder leaves
  // it out.
  const sessionRefs = sessionReferencesFor([...mainlineIds]);
  if (sessionRefs.length > 0) {
    // One turn may be referenced from several mainline nodes. It is one
    // source identity, so compile it once — the full edge wins when the same
    // turn has both depths — and mark every other edge included. The turn
    // renders exactly once, and no edge silently disappears (#35).
    const representative = new Map<string, CrossContextSessionReference>();
    for (const ref of sessionRefs) {
      const sourceId = ref.source.sourceId;
      const chosen = representative.get(sourceId);
      if (!chosen || (chosen.depth === 'single' && ref.depth === 'full')) {
        representative.set(sourceId, ref);
      }
    }
    const compilation = compileTurnPayload(
      [...representative.values()].map((ref) => ref.source),
      '',
    );
    const omitted = new Map(compilation.omitted.map((entry) => [entry.sourceId, entry.reason]));
    for (const ref of sessionRefs) {
      const sourceId = ref.source.sourceId;
      const reason = omitted.get(sourceId);
      if (reason === 'archived' || reason === 'not-completed' || reason === 'empty') continue;
      const rendered = representative.get(sourceId) === ref;
      references.push({
        source: sessionReferenceNode(ref),
        edge: sessionReferenceEdge(ref),
        depth: ref.depth === 'full' ? 'full' : 'quote',
        chain: [],
        session: ref.source,
        included: !rendered || reason === 'included' || reason === 'duplicate',
      });
    }
  }

  return { materials, references, mainline };
}

/** The canvas turn node is already this source's stable identity, so the
 *  context tree lights up the real turn card rather than a synthetic one. */
function sessionReferenceNode(ref: CrossContextSessionReference): ThoughtNode {
  const last = ref.source.turns[ref.source.turns.length - 1];
  return {
    id: ref.sourceNodeId,
    type: 'thought',
    position: { x: 0, y: 0 },
    data: {
      question: last?.question ?? '',
      response: last?.answer ?? '',
      responses: [],
      responseIndex: -1,
      isCollapsed: false,
      isEditing: false,
      isEditingResponse: false,
      isLoading: false,
      tokenCount: 0,
      highlights: [],
      highlightMode: 'off',
      roleMode: 'inherit',
      attachments: [],
      excludedAttachmentIds: [],
      includedAttachmentIds: [],
      isRoot: false,
      isBranch: false,
      archived: ref.source.archived,
      stepKind: 'human',
    },
  };
}

function sessionReferenceEdge(ref: CrossContextSessionReference): ThoughtEdge {
  return {
    id: ref.edgeId,
    source: ref.sourceNodeId,
    target: ref.targetNodeId,
    type: 'smoothstep',
    data: {
      isCrossLink: true,
      ...(ref.depth === 'full' ? { contextDepth: 'full' as const } : {}),
    },
  };
}

// Context path of a node: all ancestors in topological order, node itself last.
export function getContextPath(
  nodeId: string,
  nodes: ThoughtNode[],
  edges: ThoughtEdge[]
): ThoughtNode[] {
  return walkUpAncestors(nodeId, nodes, edges).ordered;
}

/**
 * Transitive reduction of a selection: keep only the nodes with NO selected
 * STRUCTURAL descendant (the maximal antichain / the sinks of each selected
 * cluster). Wiring the sinks alone feeds the complete context — every
 * selected ancestor flows in along its chain — with zero redundant
 * "residual" edges. Reachability deliberately ignores dashed references:
 * they carry quotes, not full content, so they must not justify dropping a
 * solid edge.
 */
export function selectionSinks(nodeIds: string[], edges: ThoughtEdge[]): string[] {
  const selected = new Set(nodeIds);
  return nodeIds.filter((id) => !getDescendantIds(id, edges).some((d) => selected.has(d)));
}

// All structural descendants (cross-links don't count as parent-child).
export function getDescendantIds(
  nodeId: string,
  edges: ThoughtEdge[]
): string[] {
  const descendants: string[] = [];
  const queue = [nodeId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = edges.filter((e) => e.source === current && !e.data?.isCrossLink).map((e) => e.target);
    descendants.push(...children);
    queue.push(...children);
  }
  return descendants;
}
