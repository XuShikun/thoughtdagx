// idb-keyval satisfies the canvas document's storage seam. One namespace,
// versioned keys, and no reads of the legacy thoughtdag namespace (cleanup is
// an explicit action, never a boot side effect).

import { del, get, keys, set } from 'idb-keyval';
import type { CanvasDocumentStorage } from './canvas-document';

export const canvasDocumentStorage: CanvasDocumentStorage = {
  get: (key) => get(key),
  set: (key, value) => set(key, value),
  del: (key) => del(key),
  keys: async () => (await keys()).filter((key): key is string => typeof key === 'string'),
};
