import type { Slice } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";

/** Holds anything but text of one block: a block edge, a hard break, an image. */
function crossesNodes(slice: Slice): boolean {
  if (slice.openStart > 0 || slice.openEnd > 0) return true;
  let found = false;
  slice.content.forEach((node) => {
    if (!node.isText) found = true;
  });
  return found;
}

/**
 * Can this transaction make y-prosemirror rebuild text that did not change?
 *
 * Yjs keeps each run of text between two other nodes in a `Y.XmlText` of its
 * own, so an edit that adds, removes or replaces a node (Enter, a join, a
 * heading, a list, Shift+Enter) can delete the text beside it and insert the
 * same characters as new items. An anchor on the old items cannot follow.
 * `authorship.ts` and `annotation-auto-dismiss-plan.ts` both repair theirs from
 * the ProseMirror steps, and use this so ordinary typing pays nothing for it.
 *
 * `structure` is the flag `prosemirror-transform` sets on the steps that move
 * or replace whole nodes: split, join, `setBlockType`, `wrap`, `lift`. It is
 * **not in the typings** (a constructor parameter only), so this reads an
 * undeclared runtime field. The rest is not redundant: a two-paragraph paste
 * and a deletion from one paragraph into the next are plain `ReplaceStep`s with
 * `structure: false`, so what each step puts in and takes out is read too.
 */
export function changesNodes(transaction: Transaction): boolean {
  return transaction.steps.some((raw, i) => {
    const step = raw as unknown as {
      structure?: boolean;
      slice?: Slice;
      from?: number;
      to?: number;
    };
    if (step.structure === true) return true;
    if (!step.slice || step.from === undefined || step.to === undefined) return false;
    if (crossesNodes(step.slice)) return true;
    return step.from < step.to && crossesNodes(transaction.docs[i].slice(step.from, step.to));
  });
}
