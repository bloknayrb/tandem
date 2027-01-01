import type { Nodes, Root } from "mdast";
import { visit } from "unist-util-visit";
import {
  dollarRun,
  indexMathBlocks,
  KEEP_IN_PARAGRAPH,
  type MathSpan,
  mathAt,
  scanMath,
  startsBlock,
} from "../../shared/math/scan.js";

/**
 * The save half of math. A formula is plain text in the document, so the
 * serializer has to find it again and keep the escaper off it.
 */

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

/**
 * A formula about to be put on one line, without its LaTeX comments: `%` runs to
 * the end of its line, so once joined it would take the rest of the formula too.
 * A `%` in a web address or a `\verb` is no comment.
 */
export function withoutLineComments(source: string): string {
  return source.replace(
    /(\\(?:url|href|includegraphics)\s*\{(?:\\[\s\S]|[^\\{}])*\}|\\verb\*([^\n]).*?\2|\\verb([^*a-zA-Z\n]).*?\3|\\[\s\S])|%.*(?=\n)/g,
    (_, kept) => kept ?? "",
  );
}

/** One formula as it is written: verbatim, but never able to end its paragraph or cell. */
function written(value: string, span: MathSpan, place: TextPlace): string {
  const source = value.slice(span.from, span.to);
  if (place.inCell) {
    // A cell is one line, and only a bare bar can be escaped in it: `\|` (the norm) has another name.
    return withoutLineComments(source)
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
  return source
    .split("\n")
    .map((line, i) => {
      // Below other lines that block would cut the paragraph in two, and leave
      // the backslash of a hard break above it as text.
      if (ownLines && /^ *\$\$/.test(line)) return KEEP_IN_PARAGRAPH + line;
      if (i === 0) return line;
      if (/^ {0,3}\$\$(?!\$)/.test(line)) return MAYBE_BLOCK_LINE + line;
      if (/^ +\$\$(?!\$)/.test(line)) return KEEP_IN_PARAGRAPH + line;
      return startsBlock(line) ? KEEP_IN_PARAGRAPH + line : line;
    })
    .join("\n");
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

/** The same before a formula's last line, which may not be escaped: it is indented instead. */
const MAYBE_BLOCK_LINE = "\uFDD1\uFDD0\uFDD1";
const MARKS = new RegExp(`(${MAYBE_BLOCK}|${MAYBE_BLOCK_LINE})`);

/** Defuse each marked `$$` that would now open a block (and swallow what follows it); unmark the rest. */
export function settleMaybeBlocks(out: string): string {
  // Text, mark, text, mark, ... text: each mark gives way to what has to stand there.
  const parts = out.split(MARKS);
  if (parts.length === 1) return out;
  const defused = parts.map((p, i) => (i % 2 ? "" : p));
  // An escaped `$$` no longer stands between an earlier one and its closer, so look again.
  for (let pass = 0; pass < 8; pass++) {
    const blocks = indexMathBlocks(defused.join(""));
    let changed = false;
    let at = 0;
    for (let i = 0; i < parts.length; i++) {
      const spaces = i % 2 ? (/^ */.exec(parts[i + 1])?.[0].length ?? 0) : 0;
      if (i % 2 && defused[i] === "" && blocks.closerOf(at + spaces) !== null) {
        defused[i] = parts[i] === MAYBE_BLOCK ? "\\" : KEEP_IN_PARAGRAPH;
        changed = true;
      } else at += defused[i].length;
    }
    if (!changed) break;
  }
  return defused.join("");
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
 * The dollars of prose that a backslash in the document keeps from making a
 * formula (`$x\$ and $y$`). The escaper doubles that backslash and so frees the
 * dollar: where that would make a formula in the file, the dollar is escaped too.
 */
function backslashedDollars(
  value: string,
  spans: readonly MathSpan[],
): { from: number; to: number; out: string }[] {
  if (!value.includes("\\$")) return [];
  const inFormula = (at: number) => spans.some((s) => s.from <= at && at < s.to);
  const held = [...value.matchAll(/(?<!\\)\\(?:\\\\)*\$/g)].filter((m) => !inFormula(m.index));
  let freed = value;
  for (const { 0: run, index } of held) {
    freed = `${freed.slice(0, index)}${"-".repeat(run.length - 1)}${freed.slice(index + run.length - 1)}`;
  }
  const after = scanMath(freed);
  if (after.length === spans.length && after.every((s, i) => s.from === spans[i].from)) return [];
  return held.map(({ 0: run, index }) => ({
    from: index,
    to: index + run.length,
    out: `${"\\\\".repeat(run.length - 1)}\\$`,
  }));
}

/**
 * `value` with its formulas (and the dollars at `escapes`) swapped out for
 * numbered placeholders, and how to put them back, in the whole or in any part.
 * `beside` is other text that will stand in what is restored.
 */
export function shieldMath(
  value: string,
  place: TextPlace,
  escapes: readonly number[] | undefined,
  beside = "",
): { text: string; restore: (escaped: string) => string } {
  if (!value.includes("$")) return { text: value, restore: (s) => s };
  const spans = scanMath(value);
  // A `$$` formula alone on a paragraph's first lines would leave it as a block.
  // The words below it, brought up beside it, keep it in the paragraph.
  const first = spans[0];
  if (place.startsBlock && first?.size === 2 && value.slice(0, first.from).trim() === "") {
    const rest = value.slice(first.to);
    value = value.slice(0, first.to) + rest.replace(/^([ \t]*)\n/, "$1 ");
  }
  const found: { from: number; to: number; out: string }[] = spans.map((s) => ({
    from: s.from,
    to: s.to,
    out: written(value, s, place),
  }));
  found.push(...backslashedDollars(value, spans));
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
  const mark = standIn(value + beside);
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
