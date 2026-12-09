// Provider transcript bookkeeping lines, shared by the reader and the import
// core (#41).
//
// The reader counts importable turns while scanning; the import core filters
// the seed. Both must agree on which user rows are harness noise rather than
// conversation, so the predicate lives in this small pure module instead of
// one layer reaching into the other.

/** User-role rows the provider injects for an interruption; they are
 *  harness bookkeeping, not conversation, and never enter the seed. */
const SYNTHETIC_USER_LINES = Object.freeze([
  /^\[Request interrupted by user\]$/,
  /^\[Request interrupted by user for tool use\]$/,
])

/** True for a provider user row that is a synthetic interruption marker. */
export function isSyntheticUserLine(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  return SYNTHETIC_USER_LINES.some((pattern) => pattern.test(trimmed))
}
