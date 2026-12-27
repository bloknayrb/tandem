/**
 * `tandem_edit`'s cross-block re-anchor pass (#1765).
 *
 * A cross-block edit merges the tail block into the start block and then DELETES
 * the emptied original. Yjs cannot move items, so every RelativePosition anchored
 * in that element dies the moment the delete lands, including annotations
 * entirely AFTER the edited range, which the edit did not touch. Two calls around
 * the edit put the survivors back:
 *
 * 1. {@link captureLiveAnchors} before the first `withMcp`, while the anchors
 *    still resolve.
 * 2. {@link reanchorOrphaned} after the edit's own transaction has committed.
 *
 * Nothing between the two may await, or a remote update could interleave.
 *
 * **It writes records directly, and for every type, notes included.** That is the
 * position-only exception recorded in ADR-035's amendment of 2026-12-25: a user's
 * note after the edited range must keep its place, so this cannot go through the
 * lifecycle, whose guards refuse a note. Only the anchor changes, apart from the
 * legacy normalization `collectAnnotations` applies to every record it reads.
 */

import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import { withMcp } from "../../shared/origins.js";
import type { DocumentRange, FlatOffset, RelativeRange } from "../../shared/positions/types.js";
import { snapshotContradicts } from "../../shared/snapshot.js";
import type { Annotation } from "../../shared/types.js";
import { docHash } from "../annotations/doc-hash.js";
import { anchoredRange, describeRangeFailure, remapRangeAcrossReplacement } from "../positions.js";
import { flatStartIndexGetter, relPosToFlatOffset } from "../rel-pos-flat.js";
import { collectAnnotations } from "./annotations.js";
import { extractText } from "./document-model.js";

export interface LiveAnchor {
  ann: Annotation;
  relRange: RelativeRange;
  /** Where the anchor resolved before the edit. */
  range: DocumentRange;
}

/**
 * Every record whose anchor resolves now, with the position it resolves to.
 *
 * A live relRange is the only pre-edit position this pass can trust, so a record
 * without one is not remappable and no `refreshRange` (and therefore no flat-text
 * walk) happens here. A resolved range that has COLLAPSED is skipped too: that is
 * #1764's spurious-collapse shape, and remapping it would re-mint exactly the
 * confident anchor #1764 exists to refuse.
 */
export function captureLiveAnchors(doc: Y.Doc, filePath: string): LiveAnchor[] {
  const out: LiveAnchor[] = [];
  // One body walk for the whole pass: nothing here writes.
  const getIndex = flatStartIndexGetter(doc);
  for (const ann of collectAnnotations(doc.getMap(Y_MAP_ANNOTATIONS), docHash(filePath))) {
    if (!ann.relRange) continue;
    const liveFrom = relPosToFlatOffset(doc, ann.relRange.fromRel, getIndex);
    const liveTo = relPosToFlatOffset(doc, ann.relRange.toRel, getIndex);
    if (liveFrom === null || liveTo === null) continue;
    if (liveFrom === liveTo && ann.range.from !== ann.range.to) continue;
    out.push({ ann, relRange: ann.relRange, range: { from: liveFrom, to: liveTo } });
  }
  return out;
}

/**
 * Re-anchor the captured records the edit orphaned: exactly those whose anchor no
 * longer resolves. Its own transaction, because `anchoredRange` must read
 * POST-edit state.
 */
export function reanchorOrphaned(
  doc: Y.Doc,
  captured: readonly LiveAnchor[],
  from: FlatOffset,
  to: FlatOffset,
  newLength: number,
): void {
  // Its own index: the edit ran between the capture and here.
  const getIndex = flatStartIndexGetter(doc);
  const orphaned = captured.filter(
    (e) =>
      relPosToFlatOffset(doc, e.relRange.fromRel, getIndex) === null ||
      relPosToFlatOffset(doc, e.relRange.toRel, getIndex) === null,
  );
  if (orphaned.length === 0) return;
  withMcp(doc, () => {
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    // Hoisted: this pass writes only annotation records, so the flat text is
    // identical on every iteration.
    const postText = extractText(doc);
    for (const { ann, range } of orphaned) {
      const next = remapRangeAcrossReplacement(range, from, to, newLength);
      // Intersecting the replacement: no correct destination, so leave it for
      // #1764 to report as `degraded`.
      if (!next) continue;
      // `rejectHeadingOverlap` is deliberately omitted: this relocates an EXISTING
      // annotation rather than creating one, and refusing would drop exactly the
      // records the destroyed element held. Precedent: the reload remap
      // (`documents/reload-remap.ts`), which does the same.
      // `allowEmpty` because point annotations are a real population (imported
      // comments include them) and the remap preserves `to - from`, so it can
      // never turn a real span into one.
      // No `surrogates: "ignore"`: Critical Rule 4 names one caller and this must
      // not be a second.
      const anchored = anchoredRange(doc, next.from, next.to, undefined, { allowEmpty: true });
      if (!anchored.ok) {
        console.error(
          `[tandem_edit] cross-block re-anchor rejected for ${ann.id}: ` +
            describeRangeFailure(anchored),
        );
        continue;
      }
      if (!anchored.fullyAnchored) continue;
      // The arithmetic's fail-safe. With a correct remap this never fires; a
      // violated assumption leaves the record for #1764 to report rather than
      // pinning it to a confident wrong anchor.
      if (snapshotContradicts(ann, postText.slice(next.from, next.to))) continue;
      map.set(ann.id, { ...ann, range: anchored.range, relRange: anchored.relRange });
    }
  });
}
