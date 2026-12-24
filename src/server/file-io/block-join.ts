import type { BlockContent, Nodes, Parents } from "mdast";
import { needsBlank } from "./pmd/write.js";

/**
 * Does `node`'s last line belong to a paragraph with text, still open to a lazy
 * continuation? A container's answer is its last child's.
 */
function endsInParagraph(node: Nodes): boolean {
  let last: Nodes | undefined = node;
  while (last && (last.type === "list" || last.type === "listItem" || last.type === "blockquote")) {
    last = last.children[last.children.length - 1];
  }
  return last?.type === "paragraph" && last.children.length > 0;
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
 * "x deep". Which pairs merge is `needsBlank`'s to say, shared with the `.pmd`
 * writer. Two things it need not ask there are asked here, because a `.md` save
 * must not add a blank line to a file that already reads correctly: a list or
 * quote takes in a lazy line only when it ends in a paragraph, and a link
 * definition is its own node.
 *
 * `1` forces the blank line; `undefined` leaves the pair to the default rules.
 */
export function joinTightItemBlocks(left: Nodes, right: Nodes, parent: Parents): 1 | undefined {
  if (parent.type !== "listItem") return undefined;
  // Two adjacent quotes are one quote, whatever they hold.
  const quotes = left.type === "blockquote" && right.type === "blockquote";
  const container = left.type === "list" || left.type === "blockquote";
  if ((container || left.type === "paragraph") && !quotes && !endsInParagraph(left)) {
    return undefined;
  }
  // Link definitions are kept as raw text; a line of its own always ends one.
  if (left.type === "html" && !left.value.trimStart().startsWith("<")) return undefined;
  if (right.type === "definition") return endsInParagraph(left) ? 1 : undefined;
  return needsBlank(left as BlockContent, right as BlockContent) ? 1 : undefined;
}
