/**
 * Tell the user about the place a refused `.pmd` save could not write (#2799):
 * where it is in the open document, and what to change there.
 *
 * Neither half carries document text. The message reaches the logs, the
 * notify stream and Claude, so it names marks and counts; the range is
 * offsets, which the editor scrolls to and `tandem_save` hands on.
 */
import * as Y from "yjs";
import { yDocToMdast, yxmlToMdast } from "../file-io/mdast-ydoc.js";
import type { MarkType, PmdSaveSpot } from "../file-io/pmd/save-error.js";
import { collectBlocks, extractText } from "../mcp/document-model.js";

const MARK_NAME: Record<MarkType, string> = {
  emphasis: "italic",
  strong: "bold",
  delete: "strikethrough",
};

/** What is wrong and what to do about it. Every remedy named was tried on the block. */
export function spotMessage({ cause, mark, count }: PmdSaveSpot): string {
  const more = count > 1 ? ` This is the first of ${count} such places.` : "";
  if (cause === "block" || !mark) {
    return `One edited block can't be written as Portable Markdown without changing other text. Undo the edit there or take its formatting off, then save again.${more}`;
  }
  const name = MARK_NAME[mark];
  const orOff = `the ${name} text, or take the ${name} off`;
  const [problem, fix] = {
    before: ["starts straight after other text", `Put a space before ${orOff}`],
    after: ["ends straight before other text", `Put a space after ${orOff}`],
    around: ["starts and ends inside other text", `Put a space on each side of ${orOff}`],
    clash: ["overlaps other formatting", `Take the ${name} off there`],
  }[cause];
  return `In one place, ${name} ${problem} in a way Portable Markdown can't write. ${fix}, then save again.${more}`;
}

/**
 * The spot as flat offsets in `doc`, or undefined when it can't be placed.
 * `edited` is the tree the save ran on: if the document has changed since, the
 * offsets would point at other text.
 */
export function spotRange(
  doc: Y.Doc,
  edited: string,
  spot: PmdSaveSpot,
): { from: number; to: number } | undefined {
  if (JSON.stringify(yDocToMdast(doc)) !== edited) return undefined;
  const path = elementPath(doc.getXmlFragment("default"), spot.path);
  if (!path) return undefined;
  const blocks = collectBlocks(doc).filter((b) => path.every((at, k) => b.path[k] === at));
  // A cell's text is its non-blank blocks, so a blank one beside the text doesn't count.
  const text = extractText(doc);
  const filled = blocks.filter((b) => text.slice(b.from, b.to).trim() !== "");
  const [first, last] = [filled[0], filled.at(-1)];
  if (!first || !last) return undefined;
  const { range } = spot;
  const exact = range !== undefined && first === last && first.to - first.from === range.length;
  if (exact) return { from: first.from + range.from, to: first.from + range.to };
  return { from: first.from, to: last.to };
}

/** The child indexes in the Y tree of the element an mdast path names. */
function elementPath(root: Y.XmlFragment, path: number[]): number[] | undefined {
  const out: number[] = [];
  let at: Y.XmlFragment = root;
  for (const index of path) {
    const parent = at;
    let left = index;
    const k = parent
      .toArray()
      .findIndex((c) => c instanceof Y.XmlElement && hasNode(parent, c) && left-- === 0);
    if (k < 0) return undefined;
    out.push(k);
    at = parent.get(k) as Y.XmlElement;
  }
  return out;
}

/** Does `yDocToMdast` give this child a node of its own? */
function hasNode(parent: Y.XmlFragment, child: Y.XmlElement): boolean {
  switch (parent instanceof Y.XmlElement ? parent.nodeName : "") {
    case "bulletList":
    case "orderedList":
      return child.nodeName === "listItem";
    case "table":
      return child.nodeName === "tableRow";
    case "tableRow":
      return child.nodeName === "tableHeader" || child.nodeName === "tableCell";
    default:
      return yxmlToMdast(child) !== null;
  }
}
