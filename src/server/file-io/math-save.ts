import type { Nodes, Root } from "mdast";
import { visit } from "unist-util-visit";
import {
  dollarRun,
  indexMathBlocks,
  type MathSpan,
  mathAt,
  scanMath,
} from "../../shared/math/scan.js";

/**
 * The save half of math. A formula is plain text in the document, so the
 * serializer has to find it again and keep the escaper off it.
 */

/**
 * A line that would start a block of its own (or finish a table's or heading's)
 * in a paragraph. There a list needs a first item with words in it, and a
 * numbered one has to start at 1.
 */
const STARTS_BLOCK =
  /^[ \t]*(?:(?:[-+*]|0*1[.)])[ \t]+\S|#{1,6}(?:[ \t]|$)|=+[ \t]*$|[-:|][-:| \t]*$|(?:[*_][ \t]*){3,}$|>|<[A-Za-z!?/]|`{3}|~{3})/;

/**
 * Where a text node stands: in a table cell, at the start of its paragraph, and
 * with nothing beside it on its first or last line.
 */
export interface TextPlace {
  inCell: boolean;
  startsBlock: boolean;
  startsLine: boolean;
  endsLine: boolean;
}

/** One formula as it is written: verbatim, but never able to end its paragraph or cell. */
function written(value: string, span: MathSpan, place: TextPlace): string {
  const source = value.slice(span.from, span.to);
  if (place.inCell) {
    // A cell is one line, and only a bare bar can be escaped in it: `\|` (the norm) has another name.
    return source
      .replace(/\n/g, " ")
      .replace(/\\([\s\S])|\|/g, (m, next) => (m === "|" ? "\\|" : next === "|" ? "\\Vert " : m));
  }
  if (span.size === 1 && !source.includes("\n")) return source;
  const lineStart = value.lastIndexOf("\n", span.from) + 1;
  const before = lineStart || place.startsLine ? value.slice(lineStart, span.from) : "x";
  const next = value.indexOf("\n", span.to);
  const lineEnd = next === -1 ? value.length : next;
  const after = next !== -1 || place.endsLine ? value.slice(span.to, lineEnd) : "x";
  const ownLines = span.size === 2 && before.trim() === "" && after.trim() === "";
  // On lines of its own a `$$` formula is a block, where any line is safe.
  if (ownLines && lineStart === 0 && place.startsBlock) return source;
  const lines = source.split("\n");
  // Below other lines that block would cut the paragraph in two, and leave the
  // backslash of a hard break above it as text. Four spaces keep it a line of the paragraph.
  lines[0] = `${ownLines ? "    " : ""}${lines[0]}`;
  return lines.reduce((out, line) => {
    const last = out.slice(out.lastIndexOf("\n") + 1);
    // Joining after a comment would comment the next line out too.
    const comment = /(^|[^\\])%/.test(last);
    return out + (STARTS_BLOCK.test(line) && !comment ? " " : "\n") + line;
  });
}

/** Roughly what a wrapper writes on each side: enough to judge what a `$` stands next to. */
const WRAPPER: Partial<Record<Nodes["type"], [string, string]>> = {
  strong: ["**", "**"],
  emphasis: ["*", "*"],
  delete: ["~~", "~~"],
  link: ["[", "](u)"],
  inlineCode: ["`", "`"],
};

/**
 * The dollars to escape: those that would open a formula with one in ANOTHER
 * piece of the same paragraph (`$` + bold `a` + `$`), which no single text node
 * shows. The paragraph is judged as it will read in the file, so `**$5** or
 * **$6**` is left alone. Offsets per text node.
 */
export function crossNodeDollars(tree: Root): Map<Nodes, number[]> {
  const found = new Map<Nodes, number[]>();
  visit(tree, (block) => {
    if (block.type !== "paragraph" && block.type !== "heading" && block.type !== "tableCell")
      return;
    let line = "";
    const leaves: { node: Nodes; from: number; to: number }[] = [];
    const add = (node: Nodes): void => {
      const [open, close] = WRAPPER[node.type] ?? ["", ""];
      line += open;
      if ("children" in node) node.children.forEach(add);
      else if ("value" in node) {
        leaves.push({ node, from: line.length, to: line.length + node.value.length });
        line += node.value;
      } else line += "\n";
      line += close;
    };
    block.children.forEach(add);
    let k = 0;
    for (let i = line.indexOf("$"); i !== -1; ) {
      while (leaves[k] && leaves[k].to <= i) k++;
      const leaf = leaves[k];
      const span = mathAt(line, i);
      const crosses = span && leaf && leaf.from <= i && span.to > leaf.to;
      if (crosses && leaf.node.type === "text") {
        const list = found.get(leaf.node);
        if (list) list.push(i - leaf.from);
        else found.set(leaf.node, [i - leaf.from]);
      }
      i = line.indexOf("$", span && !crosses ? span.to : i + dollarRun(line, i));
    }
  });
  return found;
}

/**
 * Stands before a `$$` that begins a line of prose until the whole file is
 * written, because only then is it known whether a later line would close it.
 * Unicode noncharacters in an order of our own, so no document holds it.
 */
const MAYBE_BLOCK = "\uFDD0\uFDD1\uFDD0";

/** Escape each marked `$$` that would now open a block (and swallow what follows it); unmark the rest. */
export function settleMaybeBlocks(out: string): string {
  if (!out.includes(MAYBE_BLOCK)) return out;
  const parts = out.split(MAYBE_BLOCK);
  // An escaped `$$` no longer stands between an earlier one and its closer, so look again.
  for (let pass = 0; pass < 8; pass++) {
    const blocks = indexMathBlocks(parts.join(""));
    let changed = false;
    let at = 0;
    parts.forEach((part, i) => {
      if (i > 0 && part[0] === "$" && blocks.closerOf(at) !== null) {
        parts[i] = `\\${part}`;
        changed = true;
      }
      at += part.length;
    });
    if (!changed) break;
  }
  return parts.join("");
}

/**
 * A character `value` does not hold, to stand in for a formula while the prose
 * around it is escaped. A symbol (Braille patterns), as `$` is: the emphasis
 * rules treat a letter beside `**` differently.
 */
function standIn(value: string): string {
  let code = 0x28ff;
  while (value.includes(String.fromCharCode(code))) code--;
  return String.fromCharCode(code);
}

/**
 * `value` with its formulas (and the dollars at `escapes`) swapped out for
 * numbered placeholders, and how to put them back, in the whole or in any part.
 */
export function shieldMath(
  value: string,
  place: TextPlace,
  escapes: readonly number[] | undefined,
): { text: string; restore: (escaped: string) => string } {
  if (!value.includes("$")) return { text: value, restore: (s) => s };
  const found: { from: number; to: number; out: string }[] = scanMath(value).map((s) => ({
    from: s.from,
    to: s.to,
    out: written(value, s, place),
  }));
  for (const from of escapes ?? []) {
    const n = dollarRun(value, from);
    found.push({ from, to: from + n, out: "\\$".repeat(n) });
  }
  // Not after another inline piece: there it opens no block, and the emphasis
  // rules would write the mark out as a character reference.
  const lineStart = place.startsLine
    ? /(?<=^|\n)([ \t]*)\$\$(?!\$)/g
    : /(?<=\n)([ \t]*)\$\$(?!\$)/g;
  for (const m of value.matchAll(lineStart)) {
    const from = m.index + m[1].length;
    found.push({ from, to: from + 2, out: `${MAYBE_BLOCK}$$` });
  }
  found.sort((a, b) => a.from - b.from);
  const mark = standIn(value);
  const pieces: string[] = [];
  let text = "";
  let at = 0;
  for (const p of found) {
    if (p.from < at) continue; // A line's `$$` that a formula already covers.
    // The symbol stands at both ends, where the emphasis rules look.
    text += `${value.slice(at, p.from)}${mark}${pieces.length}${mark}`;
    pieces.push(p.out);
    at = p.to;
  }
  text += value.slice(at);
  const placeholder = new RegExp(`${mark}(\\d+)${mark}`, "g");
  return { text, restore: (s) => s.replace(placeholder, (_, n) => pieces[Number(n)]) };
}
