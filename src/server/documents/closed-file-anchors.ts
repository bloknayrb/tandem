/**
 * Putting the comments of a file that was closed back on their words.
 *
 * The rows an open takes from the annotation file hold offsets into an older
 * text, and anchors into a Y.Doc that is gone. Each is moved from the best old
 * text there is, by the diff every content-replacing reload uses
 * (`reload-remap.ts`), so a closed file's comments end up where an open one's
 * would. In order:
 *
 *   1. a dropped session, for a record whose anchor still resolves in it: after
 *      a quit it can be newer than the annotation file;
 *   2. the text kept in the annotation file (`annotations/anchor-text.ts`);
 *   3. a session, or a reading of the file, by an older version of Tandem, which
 *      is the text all of the stored offsets were counted in;
 *   4. nothing, for a file written before (2) existed: the stored offsets are all
 *      there is, so `refreshRange` anchors each record there unless its own words
 *      contradict it. Done now, not at the first read, so that it follows edits.
 */

import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import { atMapKey } from "../../shared/sanitize.js";
import type { Annotation } from "../../shared/types.js";
import { readPlaces } from "../annotations/anchor-text.js";
import { docHash } from "../annotations/doc-hash.js";
import type { AnnotationDocV1, StoredAnchors } from "../annotations/schema.js";
import { extractText } from "../mcp/document-model.js";
import { rangeReader, refreshAllRanges } from "../positions.js";
import type { RemappedRecords } from "./detached-notice.js";
import { lineHunks, remapEnvelopeWins, sameAnchor, sanitizeFor } from "./reload-remap.js";
import { addedBlankLines, type OlderText, type OldText } from "./stale-session-anchors.js";
import { lostText } from "./touched-hunks.js";

/** The records still to place, by id: the map's value, and it as every reader sees it. */
type Waiting = Map<string, { raw: unknown; ann: Annotation }>;

/** The annotation file's own old text, with an entry for each record it has a place for. */
function storedText(anchors: StoredAnchors, waiting: Waiting, filePath: string): OldText {
  const entries: OldText["entries"] = new Map();
  for (const [id, oldRange] of readPlaces(anchors)) {
    const record = waiting.get(id);
    if (!record) continue;
    const trusted = !lostText(record.ann, oldRange);
    entries.set(id, { id, ...record, oldRange, trusted });
  }
  // Which line ends were block ends is not kept, so none is put back as a soft one.
  const oldBreaks = [...anchors.text.matchAll(/\n/g)].map(({ index }) => ({
    at: index,
    kind: "block-opaque" as const,
  }));
  return { oldText: anchors.text, oldBreaks, entries, filePath };
}

/** Is record `id` the one `old` held, with an anchor that was alive there? */
function aliveIn(old: OldText, id: string, raw: unknown): boolean {
  const entry = old.entries.get(id);
  return entry?.liveResolved === true && sameAnchor(raw, entry.raw);
}

/** Move every record there is an old text for, taking each off `waiting`. */
function moveByOldText(
  doc: Y.Doc,
  newText: string,
  waiting: Waiting,
  anchors: StoredAnchors | undefined,
  older: readonly OlderText[],
  filePath: string,
): void {
  const move = (old: OldText, ids: readonly string[]): void => {
    if (ids.length === 0) return;
    const hunks = addedBlankLines(old.oldText, newText) ?? lineHunks(old.oldText, newText);
    remapEnvelopeWins(doc, { ...old, newText, hunks }, new Set(ids));
    for (const id of ids) waiting.delete(id);
  };
  for (const { read } of older) {
    const old = read();
    if (!old) continue;
    const alive = [...waiting].filter(([id, { raw }]) => aliveIn(old, id, raw));
    move(
      old,
      alive.map(([id]) => id),
    );
  }
  if (anchors) {
    const old = storedText(anchors, waiting, filePath);
    move(old, [...old.entries.keys()]);
  }
  for (const { read, forAll } of older) {
    const old = forAll && waiting.size > 0 ? read() : undefined;
    if (old) move(old, [...waiting.keys()]);
  }
}

/** All that placing a record may change in it. */
const ANCHOR_FIELDS = [
  "range",
  "relRange",
  "textSnapshot",
  "textSnapshotTruncated",
  "textSnapshotBreaks",
] as const;

/** `raw` with `placed`'s anchor. The rest stays as stored: a later version's field, too. */
function withPlace(raw: unknown, id: string, placed: unknown): unknown {
  const record: Record<string, unknown> = { ...(raw as object), id };
  for (const field of ANCHOR_FIELDS) {
    const value = (placed as Partial<Annotation>)[field];
    if (value === undefined) delete record[field];
    else record[field] = value;
  }
  return record;
}

/**
 * Place every record whose anchor is not alive, once `file` is merged in: also
 * one the merge did not take from it, because a tab closed with no browser on it
 * leaves its Y.Doc, records and all, for the next open to fill again.
 *
 * Runs inside the merge's transaction and never throws: a failure there would
 * leave the document's annotations unsaved until it is opened again. Returns the
 * records as they were, or `undefined` when each was alive already.
 */
export function placeClosedFileAnchors(
  doc: Y.Doc,
  filePath: string,
  file: Pick<AnnotationDocV1, "anchors">,
  older: readonly OlderText[] = [],
): RemappedRecords | undefined {
  const entries: RemappedRecords["entries"] = new Map();
  try {
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    const newText = extractText(doc);
    const hash = docHash(filePath);
    const read = rangeReader(doc, newText);
    const waiting: Waiting = new Map();
    for (const [id, raw] of map.entries()) {
      const sanitized = id === "" ? null : sanitizeFor(raw, hash);
      if (!sanitized) continue;
      const ann = atMapKey(id, sanitized);
      // Both ends resolve, even where they met: its text was deleted here, and undo needs this anchor.
      const { kind, annotation } = read(ann);
      if (annotation.relRange && kind !== "attached" && kind !== "repaired") continue;
      waiting.set(id, { raw, ann });
      entries.set(id, { id, raw, ann, oldRange: ann.range, trusted: false });
    }
    if (waiting.size === 0) return undefined;
    moveByOldText(doc, newText, waiting, file.anchors, older, filePath);
    const rest = [...waiting.values()].map(({ ann }) => ann);
    refreshAllRanges(rest, doc, map, { skipTransact: true });
    for (const [id, { raw }] of entries) {
      const placed = map.get(id);
      if (placed !== raw) map.set(id, withPlace(raw, id, placed));
    }
  } catch (err) {
    console.error(
      "[Tandem] Could not place every stored comment; the rest keep their stored positions:",
      err instanceof Error ? err.message : err,
    );
  }
  return entries.size > 0 ? { entries, filePath } : undefined;
}
