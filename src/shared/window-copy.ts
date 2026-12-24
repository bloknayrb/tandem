/**
 * Whether a document holds everything another copy of it shows (#2837).
 *
 * A window whose server restarted must not merge its old Y.Doc into the new
 * room (that brings back deleted text and doubles re-parsed text), so it needs
 * to know whether throwing the copy away loses anything.
 */
import * as Y from "yjs";

/** What became of a window's text (`POST /api/document/window-copy?part=text`). */
export type WindowTextOutcome =
  | { kind: "nothing-lost" }
  | { kind: "backup"; backupName: string }
  | { kind: "scratchpad"; documentId: string }
  | { kind: "failed" };

/** What became of its missing comments (`part=comments`). */
export interface WindowCommentsOutcome {
  added: number;
  /** Of those, how many covered text that is gone. */
  unplaced: number;
  /** Missing from the open document, and not added back. */
  lost: number;
}

type DeleteSet = ReturnType<typeof Y.createDeleteSetFromStructStore>;

/** Whether any of `[clock, clock + len)` of `client` is in `deletes`. Its ranges are in clock order. */
function anyDeleted(deletes: DeleteSet, client: number, clock: number, len: number): boolean {
  const ranges = deletes.clients.get(client) ?? [];
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].clock + ranges[mid].len <= clock) lo = mid + 1;
    else hi = mid;
  }
  return lo < ranges.length && ranges[lo].clock < clock + len;
}

/** The live items of a document's body. Everything else in the doc (comments, cursors) is not text. */
function* liveBodyItems(doc: Y.Doc): Generator<Y.Item> {
  const body = doc.getXmlFragment("default");
  for (const structs of doc.store.clients.values()) {
    for (const struct of structs) {
      if (!(struct instanceof Y.Item) || struct.deleted) continue;
      if (Y.isParentOf(body, struct)) yield struct;
    }
  }
}

/**
 * True when `live`'s body contains every edit `copy`'s body shows: nothing
 * `copy` still has is missing or deleted in `live`, and nothing `copy` deleted
 * is still there. Text only `live` has does not count against it.
 *
 * Asked of Yjs's own ids, never by merging and comparing text: a merge puts
 * words typed inside a block the other side deleted straight into the deleted
 * part, so the merged text equals `live`'s while the words are gone. Two docs
 * with no shared history (a file parsed again) answer false unless both are
 * empty, and their texts have to be compared instead.
 */
export function bodyHoldsAll(live: Y.Doc, copy: Y.Doc): boolean {
  const liveDeletes = Y.createDeleteSetFromStructStore(live.store);
  for (const { id, length } of liveBodyItems(copy)) {
    if (Y.getState(live.store, id.client) < id.clock + length) return false;
    if (anyDeleted(liveDeletes, id.client, id.clock, length)) return false;
  }
  const copyDeletes = Y.createDeleteSetFromStructStore(copy.store);
  for (const { id, length } of liveBodyItems(live)) {
    if (anyDeleted(copyDeletes, id.client, id.clock, length)) return false;
  }
  return true;
}
