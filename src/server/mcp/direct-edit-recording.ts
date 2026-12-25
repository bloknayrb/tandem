/** What each edit tool is about to change, as `documents/direct-edits.ts` records it. */

import type * as Y from "yjs";
import type { TextblockPosition } from "../../shared/positions/types.js";
import { beginDirectEdit, type FinishDirectEdit } from "../documents/direct-edits.js";
import type { ListTarget } from "./list-edit.js";

/** `newText` replacing part of one text block. */
export function recordTextEdit(
  doc: Y.Doc,
  start: TextblockPosition,
  block: Y.XmlElement,
  to: number,
  newText: string,
): FinishDirectEdit {
  const region = { parent: block, path: start.path, from: start.textOffset, to };
  return beginDirectEdit(doc, { kind: "inline", ...region }, { leavesGap: newText === "" });
}

/** Children `[from, to)` of one parent changing; `from === to` for new ones. */
export function recordBlockEdit(
  doc: Y.Doc,
  parent: Y.XmlFragment,
  path: number[],
  from: number,
  to: number,
): FinishDirectEdit {
  return beginDirectEdit(doc, { kind: "blocks", parent, path, from, to });
}

/** A list item going, with every container `removeItemAndCollapse` will take with it. */
export function recordItemRemoval(
  doc: Y.Doc,
  fragment: Y.XmlFragment,
  { list, listPath, index, chain }: ListTarget,
): FinishDirectEdit {
  let parent: Y.XmlFragment = list;
  let path = listPath;
  let from = index;
  while (parent.length === 1 && path.length > 0) {
    from = path[path.length - 1];
    path = path.slice(0, -1);
    parent = path.length > 0 ? chain[path.length - 1] : fragment;
  }
  const region = { kind: "blocks", parent, path, from, to: from + 1 } as const;
  return beginDirectEdit(doc, region, { leavesGap: true });
}
