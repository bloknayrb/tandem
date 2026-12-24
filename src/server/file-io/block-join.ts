import type { Nodes, Parents } from "mdast";

/**
 * Does `node`'s last line belong to a paragraph still open to a lazy
 * continuation? A container's answer is its last child's.
 */
function endsInParagraph(node: Nodes): boolean {
  let last: Nodes | undefined = node;
  while (last && (last.type === "list" || last.type === "listItem" || last.type === "blockquote")) {
    last = last.children[last.children.length - 1];
  }
  return last?.type === "paragraph";
}

/**
 * Keep two blocks of a TIGHT list item apart where one newline would merge them
 * (#1741). `mdast-util-to-markdown` puts no blank line between a tight item's
 * children, so a paragraph after a nested list came out as
 *
 *     - a
 *       - x
 *       deep
 *
 * where `deep` is a lazy continuation of `x`: the next open reads one bullet,
 * "x deep". No parsed file has these pairs in a tight item (the parser would
 * have merged them already), so this only touches a shape an edit made, and
 * never adds a blank line to an untouched file.
 *
 * `1` forces the blank line; `undefined` leaves the pair to the default rules.
 */
export function joinTightItemBlocks(left: Nodes, right: Nodes, parent: Parents): 1 | undefined {
  if (parent.type !== "listItem") return undefined;
  // A table takes any following text line as another row.
  if (left.type === "table") return right.type === "paragraph" ? 1 : undefined;
  if (!endsInParagraph(left)) return undefined;
  // Only a list starting at 1 may interrupt a paragraph; `5.` becomes its text.
  if (right.type === "list" && right.ordered && (right.start ?? 1) !== 1) return 1;
  if (left.type === "paragraph") return undefined;
  if (right.type === "paragraph" || right.type === "table") return 1;
  // Two adjacent quotes are one quote.
  return left.type === "blockquote" && right.type === "blockquote" ? 1 : undefined;
}
