/**
 * Reply privacy on the durable-sync path: the sticky-`private` stamp the reply
 * merge applies (`mergeMap`'s `stickyPrivate` arm, `sync.ts`) and the
 * ambiguous-thread quarantine (`quarantineReplies`). Split out of `sync.ts` to
 * hold its file-size ceiling (#2594); `sync.ts` re-exports `quarantineReplies`,
 * so its importers are unchanged.
 *
 * Every read of a reply's `private` here is fail-closed through
 * `isPrivateReplyMarker` or is a counted row of
 * `tests/scripts/reply-field-predicates.test.ts`.
 */
import type * as Y from "yjs";
import { isPrivateReplyMarker } from "../../shared/sanitize.js";
import { type AnnotationReplyRecordV1, finiteRev, nextRev } from "./schema.js";

// Fail-closed (#2594). A copy may be a raw live value (the merge's `!ymapRec`
// branch passes one), so anything that is not an object is not private.
const isPrivate = (rec: unknown): boolean =>
  typeof rec === "object" &&
  rec !== null &&
  isPrivateReplyMarker((rec as { private?: unknown }).private);

/**
 * Sticky `private` for the reply merge (`sticky` is `mergeMap`'s
 * `stickyPrivate`): when the survivor is not private but any of `copies` is
 * (raw or normalised, so a copy may be any value), the survivor written private
 * one past the highest finite `rev` among it and the copies, so the stamp
 * out-ranks every copy it was merged from; otherwise `null`.
 */
export function privateStamp<T extends { rev: number }>(
  sticky: boolean | undefined,
  survivor: T,
  copies: readonly unknown[],
): (T & { private: true }) | null {
  if (!sticky || isPrivate(survivor) || !copies.some(isPrivate)) return null;
  const rev = Math.max(finiteRev(survivor), ...copies.map(finiteRev)) + 1;
  return { ...survivor, private: true, rev };
}

/**
 * Stamp `private` (with a bumped `rev`) on every USER reply filed under one of
 * `ids`, in both the file's copies and the live map. An id lands here when the
 * legacy-envelope pass found its thread ambiguous: an older client posted that
 * id from another record's card, so a note-thread reply may sit under a
 * comment. Fails closed. Returns the stamped file replies and whether anything
 * was stamped (the caller is inside `withFileSync`, which durable sync skips,
 * so a stamp must force a write).
 */
export function quarantineReplies(
  fileReplies: readonly AnnotationReplyRecordV1[],
  repMap: Y.Map<unknown>,
  ids: ReadonlySet<string>,
): { fileReplies: AnnotationReplyRecordV1[]; changed: boolean; stampedLiveKeys: string[] } {
  const stampedLiveKeys: string[] = [];
  if (ids.size === 0) return { fileReplies: [...fileReplies], changed: false, stampedLiveKeys };
  // `!== true` on purpose (#2594): this decides whether to WRITE a real `true`,
  // so a non-boolean is re-stamped (normalised), never released.
  const ambiguous = (r: { author?: unknown; annotationId?: unknown; private?: unknown }) =>
    r.author === "user" &&
    r.private !== true &&
    typeof r.annotationId === "string" &&
    ids.has(r.annotationId);
  let changed = false;
  const stamped = fileReplies.map((r) => {
    if (!ambiguous(r)) return r;
    changed = true;
    return { ...r, private: true, rev: nextRev(r) };
  });
  repMap.forEach((value, key) => {
    const r = value as {
      author?: unknown;
      annotationId?: unknown;
      private?: unknown;
      rev?: number;
    };
    if (!r || typeof r !== "object" || !ambiguous(r)) return;
    repMap.set(key, { ...r, private: true, rev: nextRev(r) });
    stampedLiveKeys.push(key);
    changed = true;
  });
  return { fileReplies: stamped, changed, stampedLiveKeys };
}
