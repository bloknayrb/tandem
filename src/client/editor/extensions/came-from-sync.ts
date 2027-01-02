import type { Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";

/**
 * Whether the shared document made this change, or what made this one: a document that
 * arrives, someone else's edit, an undo. A plugin that answers one of those with a change
 * of its own edits the user's file (#2362).
 */
export function cameFromSync(tr: Transaction): boolean {
  const root = (tr.getMeta("appendedTransaction") as Transaction | undefined) ?? tr;
  return [tr, root].some((t) => t.getMeta(ySyncPluginKey)?.isChangeOrigin === true);
}
