/**
 * `tandem_edit`'s half of auto-dismiss on deleted text (Bryan's decision 3):
 * an edit that removes the WHOLE text of one of Claude's own pending
 * annotations dismisses it, with `dismissReason: "text-deleted"`. A user's
 * annotation is never touched here, whatever the edit deletes; the editor
 * dismisses those, and only for the user's own edits.
 *
 * Two calls around the edit, because the population has to be read from the
 * PRE-edit document (the anchors are dead or collapsed afterwards) and the
 * writes have to land on the POST-edit one:
 *
 * 1. {@link captureDeletionCandidates} before the first `withMcp`: Claude's own
 *    (`author: "claude"`, not the local model's), Claude-facing (never a note,
 *    which sanitize can make of a legacy Claude `flag`: ADR-027), pending
 *    records whose LIVE range is non-empty and lies inside `[from, to]`. A
 *    record with no live anchor, or one already collapsed, is not a candidate
 *    (decision 7: orphaned records are left alone).
 * 2. {@link dismissDeletedCandidates} after the edit: a candidate whose exact
 *    text the replacement put back at the same offset is kept and re-anchored
 *    there ("exact retype counts"); every other one is dismissed through the
 *    lifecycle, so the ADR-027 guard and the `rev` bump run as for
 *    `tandem_resolveAnnotation`.
 */

import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import { withMcp } from "../../shared/origins.js";
import type { FlatOffset } from "../../shared/positions/types.js";
import { toFlatOffset } from "../../shared/positions/types.js";
import { findRetypedSpan } from "../../shared/retype.js";
import { sanitizeAnnotation } from "../../shared/sanitize.js";
import type { Annotation } from "../../shared/types.js";
import { docHash } from "../annotations/doc-hash.js";
import { isClaudeFacing } from "../annotations/projection.js";
import { nextRev } from "../annotations/schema.js";
import { isLocalModelRecord } from "../models/local-period.js";
import { anchoredRange, describeRangeFailure } from "../positions.js";
import { flatStartIndexGetter, relPosToFlatOffset } from "../rel-pos-flat.js";
import { collectAnnotations } from "./annotations.js";
import { extractText } from "./document-model.js";
import { YDocStore } from "./document-store.js";

export interface DeletionCandidate {
  id: string;
  /** Live pre-edit range, inside the edit's `[from, to]`. */
  from: number;
  to: number;
  /** The annotated text before the edit. */
  text: string;
}

export function captureDeletionCandidates(
  doc: Y.Doc,
  filePath: string,
  from: number,
  to: number,
): DeletionCandidate[] {
  if (from === to) return [];
  const out: DeletionCandidate[] = [];
  let text: string | undefined;
  // One index for the loop, which only reads: it runs before the edit is applied.
  const getIndex = flatStartIndexGetter(doc);
  for (const ann of collectAnnotations(doc.getMap(Y_MAP_ANNOTATIONS), docHash(filePath))) {
    if (!isCandidate(ann)) continue;
    const relRange = ann.relRange;
    if (!relRange) continue;
    const liveFrom = relPosToFlatOffset(doc, relRange.fromRel, getIndex);
    const liveTo = relPosToFlatOffset(doc, relRange.toRel, getIndex);
    if (liveFrom === null || liveTo === null || liveFrom >= liveTo) continue;
    if (liveFrom < from || liveTo > to) continue;
    // Materialized once, and only when some record is a candidate.
    text ??= extractText(doc);
    out.push({ id: ann.id, from: liveFrom, to: liveTo, text: text.slice(liveFrom, liveTo) });
  }
  return out;
}

function isCandidate(ann: Annotation): boolean {
  return ann.status === "pending" && isOwnClaudeFacing(ann);
}

/**
 * The write guard, applied again at each write after `sanitizeAnnotation` (a
 * read filter is not a write guard, ADR-027): Claude's own, Claude-facing
 * (which already excludes a note and a private comment), not a local model's.
 */
function isOwnClaudeFacing(ann: Annotation): boolean {
  return ann.author === "claude" && isClaudeFacing(ann) && !isLocalModelRecord(ann);
}

/** The record by key, sanitized, when the guard admits it. */
function guardedRecord(map: Y.Map<unknown>, id: string): Annotation | null {
  const raw = map.get(id) as Annotation | undefined;
  if (!raw) return null;
  const ann = sanitizeAnnotation(raw, () => {});
  return isOwnClaudeFacing(ann) ? ann : null;
}

/**
 * Returns `{ dismissedAnnotations }` for the tool result, or `{}` when it
 * dismissed nothing. Runs after the edit's own
 * transaction has committed; nothing between the two awaits, so no remote
 * update can interleave (the same argument as `stampClaudeRange`).
 */
export function dismissDeletedCandidates(
  doc: Y.Doc,
  filePath: string,
  documentId: string,
  candidates: readonly DeletionCandidate[],
  from: number,
  newText: string,
): { dismissedAnnotations?: string[] } {
  if (candidates.length === 0) return {};
  const map = doc.getMap(Y_MAP_ANNOTATIONS);
  const store = new YDocStore(doc, filePath, documentId);
  const dismissed: string[] = [];
  for (const c of candidates) {
    const at = findRetypedSpan(c.text, newText, c.from - from);
    if (at !== null) {
      reanchorRetyped(
        doc,
        map,
        c.id,
        toFlatOffset(from + at),
        toFlatOffset(from + at + c.text.length),
      );
      continue;
    }
    // Once dismissed, the flat range parks at a point where the text was, so
    // no reader slices the text that now sits at the old offsets. A cross-block
    // edit also killed the anchors with their elements: a dead `relRange` is
    // stripped, never kept (the gotcha in CLAUDE.md).
    const result = store.dismissAnnotation(c.id, "text-deleted");
    if (result.kind !== "ok") continue; // a refused dismissal leaves the record untouched
    dismissed.push(c.id);
    parkDismissed(doc, map, c.id, toFlatOffset(from));
  }
  return dismissed.length > 0 ? { dismissedAnnotations: dismissed } : {};
}

function reanchorRetyped(
  doc: Y.Doc,
  map: Y.Map<unknown>,
  id: string,
  from: FlatOffset,
  to: FlatOffset,
): void {
  const raw = guardedRecord(map, id);
  if (raw?.status !== "pending") return;
  const live = raw.relRange
    ? [relPosToFlatOffset(doc, raw.relRange.fromRel), relPosToFlatOffset(doc, raw.relRange.toRel)]
    : [null, null];
  if (live[0] === from && live[1] === to) return; // the anchors survived the replace
  // Critical Rule 4: validate and anchor in one call. No `surrogates` option:
  // this must not become a fourth `"ignore"` caller.
  const anchored = anchoredRange(doc, from, to);
  if (!anchored.ok) {
    console.error(
      `[tandem_edit] retype re-anchor rejected for ${id}: ${describeRangeFailure(anchored)}`,
    );
    return;
  }
  const next: Annotation = { ...raw, range: anchored.range, rev: nextRev(raw) };
  if (anchored.relRange) next.relRange = anchored.relRange;
  else delete next.relRange;
  withMcp(doc, () => map.set(id, next));
}

function parkDismissed(doc: Y.Doc, map: Y.Map<unknown>, id: string, at: FlatOffset): void {
  const raw = guardedRecord(map, id);
  if (!raw) return;
  const liveFrom = raw.relRange ? relPosToFlatOffset(doc, raw.relRange.fromRel) : null;
  const liveTo = raw.relRange ? relPosToFlatOffset(doc, raw.relRange.toRel) : null;
  const alive = liveFrom !== null && liveTo !== null && liveFrom === liveTo;
  const { relRange: _rel, ...rest } = raw;
  // A collapsed, resolvable anchor keeps its point; a dead one, or one still
  // spanning text, is dropped (as the editor's dismissal does) and the point
  // is the edit's own `from`.
  const point = alive ? toFlatOffset(liveFrom) : at;
  // Critical Rule 4: the parked point is validated like any range. A point the
  // edited document cannot hold keeps the stored range rather than a guessed one.
  const parked = anchoredRange(doc, point, point, undefined, { allowEmpty: true });
  const next: Annotation = { ...(alive ? raw : rest), rev: nextRev(raw) };
  if (parked.ok) next.range = parked.range;
  withMcp(doc, () => map.set(id, next));
}
