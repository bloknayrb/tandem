/**
 * The two sides of a `.pmd` compare, as Markdown text (`pmd-compare` in the
 * parse worker): the document as it is in the editor, and the file on disk.
 *
 * Both go through the form a save compares them in, then the same writer. What
 * a save drops or spells its own way (a space at a paragraph's end, an empty
 * paragraph, a bold that starts with a space) is therefore no difference, and
 * a document just saved compares equal to its file.
 */
import type { Nodes, Root, RootContent } from "mdast";
import * as Y from "yjs";
import { withInternal } from "../../../shared/origins.js";
import { saveMarkdown } from "../markdown.js";
import { mdastToYDoc } from "../mdast-ydoc.js";
import { bodyText, parseContainer } from "./container.js";
import { PmdFileError } from "./file.js";
import { normalizedDisk } from "./normalize.js";
import { normalizedEdit } from "./save.js";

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
 * Drop spaces beside a line break inside a paragraph, and a line left empty
 * there. The file's reader drops them, and a save lets them go when that is
 * all that changed, so here they would show as a change after every such save.
 */
function trimLines(node: Nodes): void {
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
    } else broken = leaf.type === "break";
  }
}

/** Through a Y.Doc, as the editor holds both sides: the mapping settles their spelling. */
function textOf(children: RootContent[]): string {
  for (const node of children) trimLines(node);
  const doc = new Y.Doc();
  try {
    // A scratch doc no one observes, but every Y.Doc write is origin-tagged.
    withInternal(doc, () => mdastToYDoc(doc, { type: "root", children } as Root));
    return saveMarkdown(doc, { math: false }); // SPEC has no math: `$*a*$` is text.
  } finally {
    doc.destroy();
  }
}

export function comparableTexts(
  diskText: string,
  edited: Root,
): { current: string; other: string } {
  const parsed = parseContainer(diskText);
  if (!parsed.ok) throw new PmdFileError(parsed.error);
  const diskBody = bodyText(parsed.container);
  const { closedRoot, reads } = normalizedEdit(diskBody, edited);
  return {
    current: textOf(closedRoot.children),
    other: textOf(normalizedDisk(diskBody, reads)),
  };
}
