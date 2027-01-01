import type { Node as PmNode } from "@tiptap/pm/model";
import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants";
import type { Annotation } from "../../shared/types";
import { annotationToPmRange, pmAnchorLookup } from "../positions";

/** Whether an open comment, note, or highlight covers part of `from`..`to`, shown or not. */
export function annotatedIn(ydoc: Y.Doc | null, doc: PmNode, from: number, to: number): boolean {
  if (!ydoc) return false;
  const lookup = pmAnchorLookup(ydoc, doc);
  return [...ydoc.getMap(Y_MAP_ANNOTATIONS).values()].some((a) => {
    const ann = a as Annotation;
    if (ann.status !== "pending") return false;
    const range = annotationToPmRange(ann, doc, ydoc, lookup);
    return range !== null && range.from < to && range.to > from;
  });
}
