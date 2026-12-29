/**
 * The text an annotation file's ranges were measured in, kept beside them.
 *
 * A record's stored range is where it was when it was last written, and its
 * `relRange` dies with the Y.Doc. So a file that is opened again without its
 * session used to put each comment at an old offset in whatever text it now
 * held, and a comment made in the browser has no `textSnapshot` to notice that
 * with. With the old text, `documents/closed-file-anchors.ts` moves the records
 * by the same diff a live reload uses.
 *
 * The rows are left as they are: `reload-remap.ts` matches a row to a live
 * record by its stored anchor, and an older build reads only the rows.
 */

import type * as Y from "yjs";
import { isDetached } from "../../shared/detached.js";
import { isUploadPath } from "../../shared/paths.js";
import type { DocumentRange } from "../../shared/positions/types.js";
import { toFlatOffset } from "../../shared/positions/types.js";
import { snapshotSearchPrefix } from "../../shared/snapshot.js";
import type { Annotation } from "../../shared/types.js";
import { type RangeRead, rangeReader, storedRangeStillMatches } from "../positions.js";
import {
  type AnnotationDocV1,
  type AnnotationRecordV1,
  type StoredAnchors,
  StoredAnchorsSchema,
} from "./schema.js";

/**
 * Longer text is not kept, so its comments are placed as they were before this
 * existed. The whole file is written again at every annotation change.
 */
export const MAX_ANCHOR_TEXT = 2_000_000;

/**
 * Where a record's own anchor points in the text `read` reads, or `null` when it
 * has none or it is dead. A point when both ends met: its text was deleted, and if
 * the same words stand at its stored range now, they are another copy that slid there.
 * No editor command that keeps the text looks like that
 * (`tests/client/comment-anchor-block-structure.test.ts`): a rebuilt block leaves dead ends.
 */
export function anchoredPlace(ann: Annotation, read: RangeRead): DocumentRange | null {
  if (!ann.relRange) return null;
  const { kind, annotation } = read({ ...ann, textSnapshot: undefined });
  return kind === "ok" || kind === "updated" ? annotation.range : null;
}

/**
 * Where a record is now, or `null` when nothing vouches for it. Without
 * an anchor it is where its own words are, or at the point they went from. One whose anchor died is nowhere: words
 * like its own at the stored range can again be another copy.
 */
function placeOf(record: AnnotationRecordV1, read: RangeRead, text: string): DocumentRange | null {
  const ann = record as unknown as Annotation;
  try {
    if (ann.relRange) return anchoredPlace(ann, read);
    const onItsWords =
      snapshotSearchPrefix(ann).trim() !== "" && storedRangeStillMatches(ann, text);
    return onItsWords || isDetached(ann) ? ann.range : null;
  } catch {
    // A browser can store anything. It costs this record's place, never the write.
    return null;
  }
}

/** The `anchors` field for a file about to be written, or `undefined` for none. */
export function anchorsToStore(
  ydoc: Y.Doc,
  text: string,
  records: readonly AnnotationRecordV1[],
  filePath: string,
): StoredAnchors | undefined {
  // An uploaded file is gone once it is closed, and must not leave its text here.
  if (records.length === 0 || text.length > MAX_ANCHOR_TEXT || isUploadPath(filePath)) {
    return undefined;
  }
  const read = rangeReader(ydoc, text);
  const places: StoredAnchors["places"] = [];
  for (const record of records) {
    const place = placeOf(record, read, text);
    if (place) places.push([record.id, place.from, place.to]);
  }
  return { text, places };
}

/** The stored places by record id. One damaged entry costs that entry only. */
export function readPlaces({ text, places }: StoredAnchors): Map<string, DocumentRange> {
  const byId = new Map<string, DocumentRange>();
  for (const place of places) {
    if (!Array.isArray(place)) continue;
    const [id, from, to] = place as unknown[];
    if (typeof id !== "string" || !Number.isInteger(from) || !Number.isInteger(to)) continue;
    const [start, end] = [from as number, to as number];
    if (start < 0 || end < start || end > text.length) continue;
    byId.set(id, { from: toFlatOffset(start), to: toFlatOffset(end) });
  }
  return byId;
}

/**
 * An annotation file's contents without the document's text, for a copy that
 * outlives the usual 30 days, or `null` when it holds none. The rows take the
 * places that text explained. Read as plain JSON, so nothing else is lost: a
 * partial copy is kept for the rows the schema cannot read.
 */
export function withoutAnchorText(raw: string): AnnotationDocV1 | null {
  if (!raw.includes('"anchors":')) return null;
  let file: AnnotationDocV1;
  try {
    file = JSON.parse(raw);
  } catch {
    return null;
  }
  const { anchors, ...rest } = file;
  if (anchors === undefined) return null;
  const stored = StoredAnchorsSchema.safeParse(anchors);
  const places = stored.success ? readPlaces(stored.data) : new Map<string, DocumentRange>();
  if (!Array.isArray(rest.annotations)) return rest;
  const annotations = rest.annotations.map((row) => {
    const range = places.get(row?.id);
    return range ? { ...row, range: { ...range } } : row;
  });
  return { ...rest, annotations };
}
