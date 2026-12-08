// One place for the frozen-source refusal: every manual editing entry point
// says the same thing, and automatic reruns skip silently (#32).

import { toast } from '../lib/ui-store';
import { t } from '../i18n';
import { isFrozenSource } from '../lib/frozen-source';
import type { ThoughtNode } from '../types';

/** A sent source is read-only until explicitly unfrozen. Returns true when
 *  the caller must stop; `silent` is for automatic reruns, which must not
 *  toast once per upstream change. */
export function refuseFrozen(
  node: ThoughtNode | undefined,
  opts?: { silent?: boolean },
): boolean {
  if (!node || !isFrozenSource(node.data)) return false;
  if (!opts?.silent) toast('info', t('toast.frozenSource'));
  return true;
}
