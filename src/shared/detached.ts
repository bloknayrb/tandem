import { snapshotSearchPrefix } from "./snapshot.js";
import type { Annotation } from "./types.js";

/**
 * A reload changed or removed the text this record was on: it is a point with no
 * anchor, still holding the text it covered (`documents/reload-remap.ts`).
 */
export function isDetached(ann: Annotation): boolean {
  if (ann.relRange || !ann.range || ann.range.from !== ann.range.to) return false;
  return snapshotSearchPrefix(ann).trim() !== "";
}
