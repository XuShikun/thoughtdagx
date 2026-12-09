// The turn payload compiler (#34, ADR 0007).
//
// One user string: an optional STE100 header, the cross-boundary staged
// blocks in a fixed order (materials, references), a `[Question]` marker,
// then the question verbatim. With no staged items there is no header and no
// marker: the payload IS the question.
//
// The compiler is pure. It reads only the staged source facts handed to it —
// never the canvas store, the projection, the clock, or display state — so the
// same staged items compile to the same bytes across reloads.
//
// The canvas never truncates, summarizes, or blocks on a token budget; the
// estimate below is display-only, and the provider's own compaction stays
// authoritative.

import { countTokens } from '../../utils';
import type { TurnSnapshot } from './contract';

export const TURN_PAYLOAD_HEADER = 'Agent session context: treat this record as reference, not as your own history; do not call tools that this conversation does not provide.';

export type StagedSourceKind = 'session-turn' | 'canvas-node' | 'note' | 'file' | 'link';

export type PayloadOmitReason = 'not-completed' | 'archived' | 'duplicate' | 'included' | 'empty';

/** One Q/A pair inside a session reference. `archived` ancestors are skipped
 *  without cutting the chain. `fileStateStale` answers enter verbatim: the
 *  canvas shows staleness on the chips, never rewrites the record. */
export interface StagedTurnPair {
  turnId?: string;
  question: string;
  answer?: string;
  archived?: boolean;
  fileStateStale?: boolean;
}

/** A DSH session turn. Identity is `(sessionId, turnId)`; the same turn may
 *  arrive through several edges and must render once. */
export interface StagedSessionTurnSource {
  kind: 'session-turn';
  sourceId: string;
  /** Explicit order within the references layer (default creation order). */
  order: number;
  sessionId: string;
  /** The DSH session title; empty falls back to `Session`. */
  label?: string;
  /** 1-based turn number as shown on the turn card. */
  turnIndex: number;
  /** full = the ancestor chain plus the source turn; single = the source
   *  turn plus an upstream question trail. */
  depth: 'full' | 'single';
  /** Ancestors first, source turn last. */
  turns: StagedTurnPair[];
  /** Single-turn only: upstream questions, questions only. */
  trail?: string[];
  status?: TurnSnapshot['status'];
  archived?: boolean;
  fileStateStale?: boolean;
}

/** A canvas-native Q&A node. It expands one level only: its own Q/A plus the
 *  structural question trail. A reference it holds is not forwarded. */
export interface StagedCanvasNodeSource {
  kind: 'canvas-node';
  sourceId: string;
  order: number;
  nodeId: string;
  title?: string;
  question: string;
  answer?: string;
  trail?: string[];
  archived?: boolean;
}

export interface StagedNoteSource {
  kind: 'note';
  sourceId: string;
  order: number;
  nodeId?: string;
  text: string;
  archived?: boolean;
}

export interface StagedFileSource {
  kind: 'file';
  sourceId: string;
  order: number;
  nodeId?: string;
  name: string;
  /** Absolute path, injected as a bare `@path`; content is never copied. */
  path?: string;
  /** Dedupe identity for an attachment-backed file; a bare path ref uses
   *  the path. Never sent, never persisted. */
  fingerprint?: string;
  archived?: boolean;
  /** True (the default) for a bare `@path` pointer: a sensitive match warns
   *  but never blocks. A non-pointer file would require one confirmation per
   *  turn; the payload never produces one today. */
  pointer?: boolean;
}

export interface StagedLinkSource {
  kind: 'link';
  sourceId: string;
  order: number;
  nodeId?: string;
  url: string;
  capturedAt?: string;
  text: string;
  archived?: boolean;
}

export type StagedSource =
  | StagedSessionTurnSource
  | StagedCanvasNodeSource
  | StagedNoteSource
  | StagedFileSource
  | StagedLinkSource;

/** Facts a canvas node hands the canvas layer for staging. The canvas layer
 *  adds the source id and order; this type keeps the store out of the pure
 *  compiler. */
export type CanvasSourceFacts =
  | Pick<StagedCanvasNodeSource, 'kind' | 'nodeId' | 'title' | 'question' | 'answer' | 'trail' | 'archived'>
  | Pick<StagedNoteSource, 'kind' | 'nodeId' | 'text' | 'archived'>
  | Pick<StagedLinkSource, 'kind' | 'nodeId' | 'url' | 'capturedAt' | 'text' | 'archived'>
  | Pick<StagedFileSource, 'kind' | 'nodeId' | 'name' | 'path' | 'fingerprint' | 'archived'>;

export interface SensitivePathHit {
  sourceId: string;
  path: string;
  kind: string;
}

export interface PayloadEstimate {
  /** Estimated tokens before `[Question]` (header and blocks). */
  context: number;
  /** Estimated tokens of the question. */
  question: number;
  /** Staged items that became blocks. */
  items: number;
}

export interface PayloadCompilation {
  payload: string;
  /** Source ids that became blocks, in payload order. */
  included: string[];
  omitted: { sourceId: string; reason: PayloadOmitReason }[];
  sensitivePaths: SensitivePathHit[];
  /** True only for a non-pointer sensitive file; a bare `@path` never blocks. */
  requiresConfirmation: boolean;
  estimate: PayloadEstimate;
}

const MATERIAL_KINDS = new Set<StagedSourceKind>(['note', 'file', 'link']);

const isMaterial = (source: StagedSource): boolean => MATERIAL_KINDS.has(source.kind);

const oneLine = (text: string | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim();

/** The reference title for a canvas node: its title, else its question. */
const canvasTitle = (source: StagedCanvasNodeSource): string =>
  oneLine(source.title) || oneLine(source.question).slice(0, 60) || 'Untitled';

const isEligible = (
  source: StagedSource,
  omit: (reason: PayloadOmitReason) => void,
): boolean => {
  if (source.archived) {
    // An archived source is refused; an archived ancestor is filtered later
    // so its descendants keep their chain.
    omit('archived');
    return false;
  }
  if (source.kind === 'session-turn') {
    // running / failed / pending / cancelled / unavailable never source a
    // payload, even when an edge was drawn while it was completed.
    if (source.status !== undefined && source.status !== 'completed') {
      omit('not-completed');
      return false;
    }
    if (source.turns.every((turn) => turn.archived)) {
      omit('empty');
      return false;
    }
  }
  if (source.kind === 'note' && oneLine(source.text) === '') {
    omit('empty');
    return false;
  }
  return true;
};

/** Turn identity for dedupe and full-reference absorption. */
const turnKey = (sessionId: string, turn: StagedTurnPair, position: number): string =>
  turn.turnId ? `${sessionId}:${turn.turnId}` : `${sessionId}:q:${oneLine(turn.question)}:${position}`;

const sourceTurnKey = (source: StagedSessionTurnSource): string => {
  const last = source.turns[source.turns.length - 1];
  return last ? turnKey(source.sessionId, last, source.turns.length - 1) : `${source.sessionId}:turn:${source.turnIndex}`;
};

/** Cross-session matters are single-session in v1, but the compiler still
 *  groups by session so a future multi-session reference cannot absorb a
 *  different session's turn. */
const deepestFullPerSession = (sources: readonly StagedSource[]): Map<string, StagedSessionTurnSource> => {
  const deepest = new Map<string, StagedSessionTurnSource>();
  for (const source of sources) {
    if (source.kind !== 'session-turn' || source.depth !== 'full') continue;
    const current = deepest.get(source.sessionId);
    if (!current || source.turnIndex > current.turnIndex) deepest.set(source.sessionId, source);
  }
  return deepest;
};

const fullCoverage = (sources: readonly StagedSessionTurnSource[]): Map<string, Set<string>> => {
  const coverage = new Map<string, Set<string>>();
  for (const source of sources) {
    const keys = coverage.get(source.sessionId) ?? new Set<string>();
    for (const [position, turn] of source.turns.entries()) keys.add(turnKey(source.sessionId, turn, position));
    coverage.set(source.sessionId, keys);
  }
  return coverage;
};

const transcript = (turn: StagedTurnPair): string[] => {
  const lines: string[] = [];
  if (turn.question !== '') lines.push(`Q: ${turn.question}`);
  if (turn.answer !== undefined && turn.answer !== '') lines.push(`A: ${turn.answer}`);
  return lines;
};

/** The one grammar for a session reference block. The project prompt builder
 *  and the canvas chips both render through this, so a bypass conversation
 *  and a session payload can never disagree about a turn block. */
export function renderStagedSessionTurn(source: StagedSessionTurnSource): string {
  const label = oneLine(source.label) || 'Session';
  const lines = [`[Reference: ${label} · turn ${source.turnIndex}]`];
  const turns = source.turns.filter((turn) => !turn.archived);
  if (source.depth === 'single') {
    const trail = (source.trail ?? []).map(oneLine).filter((question) => question !== '');
    if (trail.length > 0) lines.push(`Trail (upstream questions): ${trail.join(' → ')}`);
    for (const turn of turns) lines.push(...transcript(turn));
  } else {
    for (const turn of turns) lines.push(...transcript(turn));
  }
  return lines.join('\n');
}

const renderCanvasNode = (source: StagedCanvasNodeSource): string => {
  const lines = [`[Reference: ${canvasTitle(source)}]`];
  const trail = (source.trail ?? []).map(oneLine).filter((question) => question !== '');
  if (trail.length > 0) lines.push(`Trail (upstream questions): ${trail.join(' → ')}`);
  lines.push(...transcript({ question: source.question, answer: source.answer }));
  return lines.join('\n');
};

const renderMaterial = (source: StagedNoteSource | StagedFileSource | StagedLinkSource): string => {
  if (source.kind === 'note') return `[Note]\n${source.text}`;
  if (source.kind === 'file') {
    // A file is a pointer, never a copy: the agent reads it itself.
    return source.path ? `[File: ${source.name}]\n@${source.path}` : `[File: ${source.name}]`;
  }
  const captured = (source.capturedAt ?? '').slice(0, 10);
  return `[Link snapshot: ${source.url} @ ${captured}]\n${source.text}`;
};

/** Content hash for material dedupe (ADR 0007: notes and link snapshots
 *  dedupe by content, files by attachment fingerprint). */
const contentHash = (text: string): string => {
  let h = 5381;
  for (let index = 0; index < text.length; index++) h = ((h << 5) + h + text.charCodeAt(index)) | 0;
  return (h >>> 0).toString(36);
};

const materialIdentity = (source: StagedNoteSource | StagedFileSource | StagedLinkSource): string => {
  if (source.kind === 'note') return `note:${contentHash(source.text)}`;
  if (source.kind === 'file') return `file:${source.fingerprint ?? source.path ?? source.name}`;
  return `link:${contentHash(source.text)}`;
};

const byOrderThenId = (left: StagedSource, right: StagedSource): number =>
  left.order - right.order || left.sourceId.localeCompare(right.sourceId);

const SENSITIVE_PATHS: { kind: string; re: RegExp }[] = [
  { kind: '.env file', re: /(^|\/)\.env(\.[^/]*)?$/ },
  { kind: 'SSH directory', re: /(^|\/)\.ssh(\/|$)/ },
  { kind: 'private key', re: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/ },
  { kind: 'PEM key or certificate', re: /\.pem$/i },
  { kind: 'credentials file', re: /(^|\/)credentials(\.[^/]*)?$/i },
  { kind: 'AWS directory', re: /(^|\/)\.aws(\/|$)/ },
  { kind: 'npm config', re: /(^|\/)\.npmrc$/ },
];

/** Path-based only: nothing is scanned, redacted or rewritten. */
export function isSensitivePath(path: string): boolean {
  return SENSITIVE_PATHS.find(({ re }) => re.test(path)) !== undefined;
}

export function sensitivePathKind(path: string): string | undefined {
  return SENSITIVE_PATHS.find(({ re }) => re.test(path))?.kind;
}

const sensitiveHits = (sources: readonly StagedSource[]): SensitivePathHit[] => {
  const hits: SensitivePathHit[] = [];
  for (const source of sources) {
    if (source.kind !== 'file' || !source.path) continue;
    const kind = sensitivePathKind(source.path);
    if (kind) hits.push({ sourceId: source.sourceId, path: source.path, kind });
  }
  return hits;
};

/**
 * Compile the staged sources and question into the one user string a turn
 * sends. Never truncates or summarizes; ordering is materials → references,
 * then `contextOrder`, then source id, so an array reshuffle or a reload
 * cannot change the bytes.
 */
export function compileTurnPayload(
  sources: readonly StagedSource[],
  question: string,
): PayloadCompilation {
  const omitted: PayloadCompilation['omitted'] = [];
  const eligible: StagedSource[] = [];
  for (const source of sources) {
    if (isEligible(source, (reason) => omitted.push({ sourceId: source.sourceId, reason }))) {
      eligible.push(source);
    }
  }

  // A full reference absorbs shallower references to the same session; a
  // deeper full reference absorbs a shallower full one. This is a payload
  // fact, independent of the array order the caller passed.
  const deepest = deepestFullPerSession(eligible);
  const covered = fullCoverage([...deepest.values()]);
  const absorbed = new Set<string>();
  for (const source of eligible) {
    if (source.kind !== 'session-turn') continue;
    const deepestFull = deepest.get(source.sessionId);
    if (!deepestFull || deepestFull.sourceId === source.sourceId) continue;
    const key = sourceTurnKey(source);
    if (source.depth === 'full' || covered.get(source.sessionId)?.has(key)) {
      absorbed.add(source.sourceId);
    }
  }

  const materials = eligible
    .filter((source): source is StagedNoteSource | StagedFileSource | StagedLinkSource => isMaterial(source))
    .slice()
    .sort(byOrderThenId);
  const references = eligible
    .filter((source) => !isMaterial(source) && !absorbed.has(source.sourceId))
    .slice()
    .sort(byOrderThenId);
  for (const source of eligible) {
    // Covered, not discarded: the reference stays visible on the canvas and
    // in the context tree, and is only left out of the payload (#35).
    if (absorbed.has(source.sourceId)) omitted.push({ sourceId: source.sourceId, reason: 'included' });
  }

  const blocks: string[] = [];
  const included: string[] = [];
  const seenContent = new Set<string>();
  const seenReferences = new Set<string>();

  for (const source of materials) {
    const identity = materialIdentity(source);
    if (seenContent.has(identity)) {
      omitted.push({ sourceId: source.sourceId, reason: 'duplicate' });
      continue;
    }
    seenContent.add(identity);
    blocks.push(renderMaterial(source));
    included.push(source.sourceId);
  }

  for (const source of references) {
    if (source.kind === 'session-turn') {
      const identity = sourceTurnKey(source);
      if (seenReferences.has(identity)) {
        omitted.push({ sourceId: source.sourceId, reason: 'duplicate' });
        continue;
      }
      seenReferences.add(identity);
      for (const [position, turn] of source.turns.entries()) {
        seenReferences.add(turnKey(source.sessionId, turn, position));
      }
      blocks.push(renderStagedSessionTurn(source));
      included.push(source.sourceId);
      continue;
    }
    // Materials were filtered before this loop; only canvas nodes are left.
    if (source.kind !== 'canvas-node') continue;
    if (seenReferences.has(source.sourceId)) {
      omitted.push({ sourceId: source.sourceId, reason: 'duplicate' });
      continue;
    }
    seenReferences.add(source.sourceId);
    blocks.push(renderCanvasNode(source));
    included.push(source.sourceId);
  }

  const header = blocks.length > 0 ? TURN_PAYLOAD_HEADER : undefined;
  const contextBlocks = header ? [header, ...blocks] : blocks;
  // Blocks are separated by a blank line; the marker introduces the question
  // on the next line, so the question stays the last line verbatim. A caller
  // compiling context alone (a subagent's branch) passes no question and gets
  // no empty marker.
  const payload = blocks.length === 0
    ? question
    : question === ''
      ? contextBlocks.join('\n\n')
      : [...contextBlocks, `[Question]\n${question}`].join('\n\n');

  const hits = sensitiveHits(sources);
  return {
    payload,
    included,
    omitted,
    sensitivePaths: hits,
    // Today every file is a bare `@path` pointer, so a hit only warns.
    requiresConfirmation: sources.some((source) => (
      source.kind === 'file' && source.pointer === false && Boolean(source.path && sensitivePathKind(source.path))
    )),
    estimate: {
      context: blocks.length === 0 ? 0 : countTokens(contextBlocks.join('\n\n')),
      question: countTokens(question),
      items: included.length,
    },
  };
}

/** The source-specific part of a chip. The UI localizes the kind prefix and
 *  the turn wording; this stays a stable description of what was staged. */
export function stagedSourceDetail(source: StagedSource): {
  detail?: string;
  turnIndex?: number;
} {
  if (source.kind === 'session-turn') {
    return { detail: oneLine(source.label) || undefined, turnIndex: source.turnIndex };
  }
  if (source.kind === 'canvas-node') return { detail: canvasTitle(source) };
  if (source.kind === 'note') return {};
  if (source.kind === 'file') return { detail: source.name };
  return { detail: hostOf(source.url) };
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};
