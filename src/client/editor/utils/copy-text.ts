// The plain text a copy puts on the clipboard, for a terminal, a chat box or
// another plain editor. One line for each block (#1365), but a list keeps its
// markers, a table row its columns, and a paragraph that is drawn as one line is
// copied as one.

import type { Fragment, Node as PmNode, Slice } from "@tiptap/pm/model";
import { isRaw } from "../extensions/markdown-html";
import { copiedContent } from "./math-copy";
import { isSource } from "./paste-source";

export interface CopyTextOptions {
  /** Are a paragraph's soft line ends drawn as spaces? */
  joinLines: boolean;
  /** A plain-text file, whose headings are lines starting with `#`. */
  plaintext: boolean;
  /** Does the copy start at the very start of a block? */
  fromStart: boolean;
}

/** Containers that only say where a selection inside one of them was made. */
const WRAPPERS =
  /^(?:bulletList|orderedList|listItem|blockquote|table|tableRow|tableCell|tableHeader)$/;

function inlineText(block: PmNode, joinLines: boolean): string {
  let out = "";
  block.forEach((node) => {
    if (node.type.name === "hardBreak") out += "\n";
    else if (node.isText) {
      const text = node.text ?? "";
      // As they are drawn (`softBreakOffsets`): source and code keep theirs.
      const own = node.marks.some((m) => isSource(m) || m.type.name === "code");
      out += joinLines && !own ? text.replace(/[ \t]*\n[ \t]*/g, " ") : text;
    }
  });
  return out;
}

/** The lines of a list item, below its marker. */
function itemLines(item: PmNode, marker: string, options: CopyTextOptions): string {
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
function rowText(row: PmNode, options: CopyTextOptions): string {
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

function blockLines(content: Fragment, options: CopyTextOptions): string[] {
  const out: string[] = [];
  content.forEach((node) => {
    const name = node.type.name;
    if (node.type.spec.code) out.push(node.textContent);
    else if (node.isTextblock) {
      const text = inlineText(node, options.joinLines && !isRaw(node));
      const hashes =
        options.plaintext && name === "heading" ? `${"#".repeat(node.attrs.level)} ` : "";
      out.push(hashes + text);
    } else if (name === "bulletList" || name === "orderedList") {
      const start = (node.attrs.start as number | undefined) ?? 1;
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

export function copiedText(slice: Slice, options: CopyTextOptions): string {
  // `$$` goes back around a formula while the slice still says how it was cut.
  let content = copiedContent(slice);
  // Within one item, cell or quote, only the text was selected.
  for (let open = slice.openStart; open > 0 && content.childCount === 1; open--) {
    const only = content.child(0);
    if (!WRAPPERS.test(only.type.name)) break;
    content = only.content;
  }
  const first = content.firstChild;
  const cut =
    first?.type.name === "heading" &&
    slice.openStart > 0 &&
    (content.childCount === 1 || !options.fromStart);
  const lines = blockLines(content, options);
  if (cut && options.plaintext) lines[0] = lines[0].replace(/^#+ /, "");
  return lines.join("\n");
}
