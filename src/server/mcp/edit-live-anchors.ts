import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import type { DocumentRange, RelativeRange } from "../../shared/positions/types.js";
import type { Annotation } from "../../shared/types.js";
import { docHash } from "../annotations/doc-hash.js";
import { relPosToFlatOffset } from "../positions.js";
import { collectAnnotations } from "./annotations.js";

export interface LiveAnchor {
  id: string;
  ann: Annotation;
  relRange: RelativeRange;
  /** Where the anchor resolved before the edit. */
  range: DocumentRange;
}

/**
 * Every annotation's LIVE position, read before a `tandem_edit` across blocks (#1765).
 *
 * That edit merges the tail block into the start block and then DELETES the
 * emptied original. Yjs cannot move items, so every RelativePosition anchored in
 * that element dies the moment the delete lands, including annotations entirely
 * AFTER the edited range, which the edit did not touch. The caller re-anchors
 * the survivors from these afterwards.
 *
 * A live relRange is the only pre-edit position that pass can trust, so a record
 * without one is not remappable, and no `refreshRange` (and therefore no
 * flat-text walk) happens here. A resolved range that has COLLAPSED is skipped
 * too: that is #1764's spurious-collapse shape, and remapping it would re-mint
 * exactly the confident anchor #1764 exists to refuse.
 */
export function captureLiveAnchors(doc: Y.Doc, filePath: string): LiveAnchor[] {
  const out: LiveAnchor[] = [];
  for (const ann of collectAnnotations(doc.getMap(Y_MAP_ANNOTATIONS), docHash(filePath))) {
    if (!ann.relRange) continue;
    const from = relPosToFlatOffset(doc, ann.relRange.fromRel);
    const to = relPosToFlatOffset(doc, ann.relRange.toRel);
    if (from === null || to === null) continue;
    if (from === to && ann.range.from !== ann.range.to) continue;
    out.push({ id: ann.id, ann, relRange: ann.relRange, range: { from, to } });
  }
  return out;
}
