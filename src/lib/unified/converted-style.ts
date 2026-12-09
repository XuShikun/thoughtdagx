// The style tokens a converted session renders with (#44).
//
// A converted frame is ordinary canvas content, not a lifecycle error: the
// frame keeps a solid neutral stroke, the status pill stays on the neutral
// palette, and neither the frame nor its turn nodes grow a font/colour change.
// The acceptance test (`scripts/test-canvas-convert-style.mjs`) pins these
// tokens so a later theme edit cannot quietly reintroduce a lock/amber look.

/** The converted status pill. Neutral only: no lifecycle colour. */
export const CONVERTED_STATUS_TONE = 'bg-wash text-ink-muted border-line';

/** The frame's stroke when converted: solid and theme-neutral. */
export const CONVERTED_FRAME_BORDER = 'border-line';

/** DOM markers the canvas and its tests use to identify converted content. */
export const CONVERTED_FRAME_ATTR = 'data-session-frame-converted';
export const CONVERTED_TURN_ATTR = 'data-session-turn-converted';

/** A converted style may never carry one of these tokens: colour accents,
 *  dashed strokes or hatching would contradict "ordinary canvas content". */
export const CONVERTED_FORBIDDEN_TONE = [
  'amber',
  'emerald',
  'red',
  'accent',
  'dashed',
  'hatch',
] as const;
