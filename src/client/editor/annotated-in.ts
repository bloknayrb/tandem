import type { Node as PmNode } from "@tiptap/pm/model";
import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants";
import { atMapKey, sanitizeAnnotation } from "../../shared/sanitize";
import type { Annotation } from "../../shared/types";
import { annotationToPmRange, pmAnchorLookup } from "../positions";

/** Whether an open comment, note, or highlight covers part of `from`..`to`, shown or not. */
export function annotatedIn(ydoc: Y.Doc | null, doc: PmNode, from: number, to: number): boolean {
  if (!ydoc) return false;
  const lookup = pmAnchorLookup(ydoc, doc);
  let found = false;
  ydoc.getMap(Y_MAP_ANNOTATIONS).forEach((value, key) => {
    if (found || key === "") return;
    const ann = atMapKey(
      key,
      sanitizeAnnotation(value as Annotation, () => {}),
    );
    if (ann.status !== "pending") return;
    const range = annotationToPmRange(ann, doc, ydoc, lookup);
    found = range !== null && range.from < to && range.to > from;
  });
  return found;
}
