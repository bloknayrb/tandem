/**
 * The write arbiter's recently-deleted window (#2553), split out of
 * `write-arbiter.ts`. Past the window, a deleted key's per-key history is cut
 * to the entry for its deletion, which is all delete-wins needs, so a document
 * that churns through annotations does not hold up to `HISTORY_PER_KEY`
 * records for every key it ever deleted. The accepted residual this creates is
 * recorded in `write-arbiter.ts`'s "What this does not cover".
 */

import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";

/** How many recently deleted keys keep their whole history. */
export const DELETED_KEYS_RETAINED = 256;

/** The fields compaction reads from a history entry. */
interface DeletionEntry {
  id: string;
  deleted: boolean;
}

/** Keys whose head is a deletion, least recently deleted first, by document. */
const deletedKeysByDoc = new WeakMap<Y.Doc, Map<string, true>>();

/** Yjs's key -> head-item index for the annotations map. */
export function headsOf(doc: Y.Doc): Map<string, Y.Item> {
  // biome-ignore lint/suspicious/noExplicitAny: `_map` is Yjs's key -> head-item index; the typings do not expose it on Y.Map.
  return (doc.getMap(Y_MAP_ANNOTATIONS) as any)._map as Map<string, Y.Item>;
}

/** `client:clock` of an item's LAST id — what a later `origin` points at. */
export function lastIdString(item: Y.Item): string {
  return `${item.id.client}:${item.id.clock + item.length - 1}`;
}

/** The window for `doc`, created empty on first use; survives a re-attach. */
export function deletedKeysFor(doc: Y.Doc): Map<string, true> {
  let deleted = deletedKeysByDoc.get(doc);
  if (!deleted) {
    deleted = new Map<string, true>();
    deletedKeysByDoc.set(doc, deleted);
  }
  return deleted;
}

/** Move a key to the newest end of the window, or out of it once re-created. */
export function noteHead(
  deleted: Map<string, true>,
  heads: Map<string, Y.Item>,
  key: string,
): void {
  deleted.delete(key);
  if (heads.get(key)?.deleted) deleted.set(key, true);
}

/**
 * Past the window, cut the oldest deleted keys' history down to the entry for
 * their CURRENT head's deletion (history is not head-last: a transaction's lost
 * remote write is recorded after the head that beat it). Kept, never evicted:
 * with no entry at all, a stale remote `set` on the key would read as
 * sequential and resurrect it silently. A key whose head has no deletion entry
 * is dropped from the window without compaction.
 */
export function compactDeletedKeys<E extends DeletionEntry>(
  hist: Map<string, E[]>,
  deleted: Map<string, true>,
  heads: Map<string, Y.Item>,
): void {
  while (deleted.size > DELETED_KEYS_RETAINED) {
    const oldest = deleted.keys().next().value as string;
    deleted.delete(oldest);
    const head = heads.get(oldest);
    if (!head?.deleted) continue;
    const headId = lastIdString(head);
    const entries = hist.get(oldest) ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].id === headId && entries[i].deleted) {
        hist.set(oldest, [entries[i]]);
        break;
      }
    }
  }
}

/**
 * The window's half of `copyArbiterHistory`: rebuilt from the destination's
 * heads, oldest deletion first, so a key the destination has since re-created
 * is no longer a deleted key. `dst` is the destination's merged history.
 */
export function copyDeletedKeys<E extends DeletionEntry>(
  from: Y.Doc,
  to: Y.Doc,
  dst: Map<string, E[]>,
): void {
  const heads = headsOf(to);
  const deleted = new Map<string, true>();
  for (const key of [
    ...(deletedKeysByDoc.get(from)?.keys() ?? []),
    ...(deletedKeysByDoc.get(to)?.keys() ?? []),
  ]) {
    noteHead(deleted, heads, key);
  }
  compactDeletedKeys(dst, deleted, heads);
  deletedKeysByDoc.set(to, deleted);
}

/** The keys in the recently-deleted window, least recent first. For the unit spec. */
export function arbiterDeletedKeysForTesting(doc: Y.Doc): string[] {
  return [...(deletedKeysByDoc.get(doc)?.keys() ?? [])];
}
