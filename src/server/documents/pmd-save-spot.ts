/**
 * Tell the user about the place a refused `.pmd` save could not write (#2799):
 * where it is in the open document, and what to change there.
 *
 * Neither half carries document text. The message reaches the logs, the
 * notify stream and Claude, so it names marks and counts; the range is
 * offsets, which the editor scrolls to and `tandem_save` hands on.
 */
import * as Y from "yjs";
import { isBlank } from "../../shared/pmd/space.js";
import { yDocToMdast, yxmlToMdast } from "../file-io/mdast-ydoc.js";
import type { MarkType, PmdSaveSpot, TreePlace } from "../file-io/pmd/save-error.js";
import { collectBlocks, extractText } from "../mcp/document-model.js";

const MARK_NAME: Record<MarkType, string> = {
  emphasis: "italic",
  strong: "bold",
  delete: "strikethrough",
};

/** What is wrong and what to do about it. The remedy was tried with that mark alone (`SpotCause`). */
export function spotMessage({ cause, mark, count, partial }: PmdSaveSpot): string {
  const more =
    count > 1 ? ` This is the first of ${partial ? "at least " : ""}${count} such places.` : "";
  if (cause === "block" || !mark) {
    return `One edited block can't be written as Portable Markdown without changing other text. Undo the edit to that block, or take out its formatting and line breaks, then save again.${more}`;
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
  const found = placeFinder(doc)(spot);
  return found && { from: found.from, to: found.to };
}

/**
 * Finds places of the edited tree in `doc`, whose text is `text`, as flat
 * offsets. `exact`: the characters asked for, not the whole block. The document
 * is read once however many places are looked up, so the finder is good only
 * until it changes.
 */
export function placeFinder(doc: Y.Doc, text = extractText(doc)) {
  // A cell's text is its non-blank blocks, so a blank one beside the text doesn't count.
  const all = collectBlocks(doc).filter((b) => !isBlank(text.slice(b.from, b.to)));
  const byTop = new Map<number, typeof all>();
  for (const b of all) {
    const own = byTop.get(b.path[0]);
    if (own) own.push(b);
    else byTop.set(b.path[0], [b]);
  }

  /** An element's children that are nodes of the edited tree, with their own indexes. */
  const nodes = new Map<Y.XmlFragment, { at: number; el: Y.XmlElement }[]>();
  const nodesOf = (parent: Y.XmlFragment) => {
    let own = nodes.get(parent);
    if (!own) {
      own = parent
        .toArray()
        .flatMap((el, at) =>
          el instanceof Y.XmlElement && hasNode(parent, el) ? [{ at, el }] : [],
        );
      nodes.set(parent, own);
    }
    return own;
  };
  /** The child indexes in the Y tree of the element an mdast path names. */
  const elementPath = (path: number[]): number[] | undefined => {
    const out: number[] = [];
    let parent: Y.XmlFragment = doc.getXmlFragment("default");
    for (const index of path) {
      const child = nodesOf(parent)[index];
      if (!child) return undefined;
      out.push(child.at);
      parent = child.el;
    }
    return out;
  };

  const find = ({ path, range }: TreePlace) => {
    const inTree = elementPath(path);
    const blocks = (inTree && byTop.get(inTree[0]))?.filter((b) =>
      inTree?.every((at, k) => b.path[k] === at),
    );
    const [first, last] = [blocks?.[0], blocks?.at(-1)];
    if (!first || !last) return undefined;
    if (range !== undefined && first === last && first.to - first.from === range.length) {
      return { from: first.from + range.from, to: first.from + range.to, exact: true };
    }
    return { from: first.from, to: last.to, exact: false };
  };

  /**
   * The other way round: the first block with text in `from`..`to`, and how
   * much of it that is. A range that goes on into other blocks names what it
   * has of the first.
   */
  const placeOf = (from: number, to: number): TreePlace | undefined => {
    // The first block that ends after `from`: they are in document order.
    let [k, end] = [0, all.length];
    while (k < end) {
      const mid = (k + end) >> 1;
      if (all[mid].to > from) end = mid;
      else k = mid + 1;
    }
    while (k < all.length && isBlank(text.slice(Math.max(all[k].from, from), all[k].to))) k++;
    const b = all[k];
    // A point at the very start of a block is in that block.
    if (!b || b.from > to || (b.from === to && from !== to)) return undefined;
    const path: number[] = [];
    let parent: Y.XmlFragment = doc.getXmlFragment("default");
    for (const at of b.path) {
      const index = nodesOf(parent).findIndex((n) => n.at === at);
      if (index === -1) return undefined;
      path.push(index);
      parent = nodesOf(parent)[index].el;
      // The tree has a cell's text in the cell itself.
      if (isCell(parent)) break;
    }
    const alone =
      !isCell(parent) ||
      (byTop.get(b.path[0]) ?? []).filter((x) =>
        b.path.slice(0, -1).every((v, k) => v === x.path[k]),
      ).length === 1;
    if (!alone) return { path };
    return {
      path,
      range: {
        from: Math.max(from, b.from) - b.from,
        to: Math.min(to, b.to) - b.from,
        length: b.to - b.from,
      },
    };
  };
  return Object.assign(find, { first: () => all[0]?.from ?? 0, placeOf });
}

const isCell = (el: Y.XmlFragment) =>
  el instanceof Y.XmlElement && (el.nodeName === "tableCell" || el.nodeName === "tableHeader");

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
