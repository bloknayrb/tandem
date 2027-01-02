// The plain text a copy puts on the clipboard, for a terminal, a chat box or
// another plain editor. One line for each block (#1365), but a list keeps its
// markers, a table row its columns, and a paragraph that is drawn as one line is
// copied as one.

import type { Fragment, Node as PmNode, ResolvedPos, Slice } from "@tiptap/pm/model";
import { calloutOfQuote, callouts } from "../extensions/callout-items";
import { isRaw } from "../extensions/markdown-html";
import { copiedContent } from "./math-copy";
import { isSource } from "./paste-source";

export interface CopyTextOptions {
  /** Are a paragraph's soft line ends drawn as spaces? */
  joinLines: boolean;
  /** Are its callouts drawn, each with a line for its title? */
  drawsCallouts: boolean;
  /** A plain-text file, whose headings are lines starting with `#`. */
  plaintext: boolean;
  /** Where in the document the copy starts. */
  from: ResolvedPos;
}

interface LineOptions extends CopyTextOptions {
  /** For a list the copy starts inside, how many of its items come before. */
  skipped: ReadonlyMap<PmNode, number>;
  /** Where a callout's title ends in its first block: that line end is copied as one. */
  titleEnds: ReadonlyMap<PmNode, number>;
}

/** Containers that only say where a selection inside one of them was made. */
const WRAPPERS =
  /^(?:bulletList|orderedList|listItem|blockquote|table|tableRow|tableCell|tableHeader)$/;

/** One item or cell says only where the selection was; several are a list or a row. */
const isWrapper = (node: PmNode): boolean =>
  WRAPPERS.test(node.type.name) &&
  (node.childCount === 1 || !/^(?:bulletList|orderedList|tableRow)$/.test(node.type.name));

function skippedItems(content: Fragment, openStart: number, from: ResolvedPos) {
  const skipped = new Map<PmNode, number>();
  // A slice of cells is not cut out along the position's own ancestors.
  if (openStart !== from.depth) return skipped;
  let node = content.firstChild;
  for (let depth = 1; node && depth <= openStart; depth++) {
    if (node.type.name === "orderedList") skipped.set(node, from.index(depth));
    node = node.firstChild;
  }
  return skipped;
}

function titleEnds(content: Fragment, from: ResolvedPos) {
  const ends = new Map<PmNode, number>();
  content.descendants((node) => {
    if (node.type.name !== "blockquote") return !node.isTextblock;
    for (const c of calloutOfQuote(node)) ends.set(node.child(0), c.titleTo - 2);
    return true;
  });
  // The one that the copy starts in, whose `[!kind]` may not be in the copy.
  const title = callouts(from.doc).find((c) => from.pos >= c.from && from.pos <= c.titleTo);
  let first = content.firstChild;
  while (first && !first.isTextblock) first = first.firstChild;
  if (title && first) ends.set(first, title.titleTo - from.pos);
  return ends;
}

const joined = (text: string) => text.replace(/[ \t]*\n[ \t]*/g, " ");

function inlineText(block: PmNode, joinLines: boolean, keptEnd = -1): string {
  let out = "";
  block.forEach((node, offset) => {
    if (node.type.name === "hardBreak") out += "\n";
    else if (node.isText) {
      const text = node.text ?? "";
      // As they are drawn (`softBreakOffsets`): source and code keep theirs.
      const own = node.marks.some((m) => isSource(m) || m.type.name === "code");
      const kept = keptEnd - offset;
      if (!joinLines || own) out += text;
      else if (text[kept] !== "\n") out += joined(text);
      else out += `${joined(text.slice(0, kept))}\n${joined(text.slice(kept + 1))}`;
    }
  });
  return out;
}

/** The lines of a list item, below its marker. */
function itemLines(item: PmNode, marker: string, options: LineOptions): string {
  const checked = item.attrs.checked as boolean | null;
  const box = checked === null || checked === undefined ? "" : checked ? "[x] " : "[ ] ";
  const indent = " ".repeat(marker.length);
  return (
    marker +
    box +
    blockLines(item.content, options)
      .join("\n")
      .replace(/\n(?!\n|$)/g, `\n${indent}`)
  );
}

/** A row's cells stand between tabs, the way a spreadsheet reads them. */
function rowText(row: PmNode, options: LineOptions): string {
  const cells: string[] = [];
  row.forEach((cell) => {
    cells.push(
      blockLines(cell.content, options)
        .join(" ")
        .replace(/[\t\n]+/g, " "),
    );
  });
  return cells.join("\t");
}

function blockLines(content: Fragment, options: LineOptions): string[] {
  const out: string[] = [];
  content.forEach((node) => {
    const name = node.type.name;
    if (node.type.spec.code) out.push(node.textContent);
    else if (node.isTextblock) {
      const joinLines = options.joinLines && !isRaw(node);
      const text = inlineText(node, joinLines, options.titleEnds.get(node));
      const hashes =
        options.plaintext && name === "heading" ? `${"#".repeat(node.attrs.level)} ` : "";
      out.push(hashes + text);
    } else if (name === "bulletList" || name === "orderedList") {
      const start =
        ((node.attrs.start as number | undefined) ?? 1) + (options.skipped.get(node) ?? 0);
      node.forEach((item, _offset, i) => {
        out.push(itemLines(item, name === "orderedList" ? `${start + i}. ` : "- ", options));
      });
    } else if (name === "listItem") out.push(itemLines(node, "- ", options));
    else if (name === "tableRow") out.push(rowText(node, options));
    else if (node.isText) out.push(node.text ?? "");
    else if (!node.isLeaf) out.push(...blockLines(node.content, options));
  });
  return out;
}

export function copiedText(slice: Slice, given: CopyTextOptions): string {
  // `$$` goes back around a formula while the slice still says how it was cut.
  let content = copiedContent(slice);
  const options = {
    ...given,
    skipped: skippedItems(content, slice.openStart, given.from),
    titleEnds: given.drawsCallouts ? titleEnds(content, given.from) : new Map(),
  };
  // Within one item, cell or quote, only the text was selected.
  for (let open = slice.openStart; open > 0 && content.childCount === 1; open--) {
    const only = content.child(0);
    if (!isWrapper(only)) break;
    content = only.content;
  }
  const first = content.firstChild;
  const cut =
    first?.type.name === "heading" &&
    slice.openStart > 0 &&
    (content.childCount === 1 || options.from.parentOffset > 0);
  const lines = blockLines(content, options);
  if (cut && options.plaintext) lines[0] = lines[0].replace(/^#+ /, "");
  return lines.join("\n");
}
