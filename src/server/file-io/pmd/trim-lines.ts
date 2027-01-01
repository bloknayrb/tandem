/**
 * Spaces and empty lines at the line breaks inside a paragraph, which a `.pmd`
 * cannot hold (but for spaces before a hard break, which it can). A save lets them go when that is all that changed, so a compare
 * drops them from both sides, and a new file is written without them.
 */
import type { Nodes } from "mdast";

const blank = (c: string) => c === " " || c === "\t";

/** `text` with no blank or line break right after a line break; `atStart`: one came just before it. */
function dropAfterBreaks(text: string, atStart: boolean): string {
  let out = "";
  let start = atStart;
  for (const c of text) {
    if (start && (blank(c) || c === "\n")) continue;
    out += c;
    start = c === "\n";
  }
  return out;
}

/** `text` with no blank right before a line break; `atEnd`: one comes just after it. */
function dropBeforeBreaks(text: string, atEnd: boolean): string {
  const lines = text.split("\n");
  return lines
    .map((line, i) => {
      let to = line.length;
      if (atEnd || i < lines.length - 1) while (to > 0 && blank(line[to - 1])) to--;
      return line.slice(0, to);
    })
    .join("\n");
}

/** The text and line breaks of a paragraph or heading, in order, whatever marks hold them. */
function leavesOf(node: Nodes, out: Nodes[]): Nodes[] {
  if ("children" in node) for (const c of node.children) leavesOf(c, out);
  else out.push(node);
  return out;
}

/**
 * Drop spaces beside a line break inside a paragraph or heading, and a line
 * left empty there, as the file's reader does. Before a hard break it keeps them.
 */
export function trimLines(node: Nodes): void {
  if (node.type !== "paragraph" && node.type !== "heading") {
    if ("children" in node) for (const c of node.children) trimLines(c);
    return;
  }
  const leaves = leavesOf(node, []);
  let broken = false;
  for (const leaf of leaves) {
    if (leaf.type === "text") {
      leaf.value = dropAfterBreaks(leaf.value, broken);
      if (leaf.value !== "") broken = leaf.value.endsWith("\n");
    } else broken = leaf.type === "break";
  }
  broken = false;
  for (const leaf of leaves.reverse()) {
    if (leaf.type === "text") {
      leaf.value = dropBeforeBreaks(leaf.value, broken);
      if (leaf.value !== "") broken = leaf.value.startsWith("\n");
    } else broken = false;
  }
}
