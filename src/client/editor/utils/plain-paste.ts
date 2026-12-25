// Plain-text paste slice builder, shared by every surface that pastes text as
// it is, so they agree on what that means: the editor's `clipboardTextParser`
// (Ctrl+Shift+V, the context menu's "Paste as Plain Text", and text without any
// Markdown in it), and the whole of a paste into a plain-text file.
//
// How the text's lines arrive depends on the file (`PlainPasteTarget`):
//
//  - a plain-text file has one line for each paragraph, so it gets the text line
//    for line, blank lines included;
//  - a `.md` or `.pmd` has paragraphs with a blank line between them, so a blank
//    line in the text starts one, and a single line end inside it is a line
//    break. Text without any blank line keeps a paragraph for each line, as a
//    list of names or a column copied from a terminal reads best;
//  - text wrapped by hand at a fixed width (an e-mail, a man page) is one
//    paragraph, with its line ends kept as soft ones.

import type { ResolvedPos } from "@tiptap/pm/model";
import { Fragment, type Mark, type Node as PmNode, type Schema, Slice } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { isPlaintextFormat } from "../../../shared/plaintext-format";

export interface PlainPasteTarget {
  /** The document's format; when it is not known every line is a paragraph. */
  format?: string | null;
  /** Where the paste lands, when a line end cannot be stored there. */
  inside?: "heading" | "cell" | null;
  /** Does it land at the start of a block, where a space draws nothing? */
  atStart?: boolean;
}

/** Can the file tell a soft line end, a line break and a new paragraph apart? */
export const keepsLineEnds = (format: string | null | undefined): boolean =>
  format === "md" || format === "pmd";

/** The place at `$pos` that decides how pasted lines are stored. */
export function pasteTarget($pos: ResolvedPos): PlainPasteTarget["inside"] {
  if ($pos.parent.type.name === "heading") return "heading";
  for (let d = $pos.depth; d > 0; d--) {
    if (/^table(?:Cell|Header)$/.test($pos.node(d).type.name)) return "cell";
  }
  return null;
}

/**
 * Pastes `text` the way Ctrl+Shift+V does. `view.pasteText` alone sends an event
 * without the text on it, and `handlePaste` then leaves the paste to Link's own
 * handler, which loses an address pasted where a link cannot be saved.
 */
export function pasteAsText(view: EditorView, text: string): boolean {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  return view.pasteText(text, new ClipboardEvent("paste", { clipboardData }));
}

/** The width an e-mail program, a terminal or an editor wraps text at. */
const WRAP_MIN = 60;
const WRAP_MAX = 100;

/** Do most lines start with the same word, or all of them hold several values? */
function areRows(lines: readonly string[]): boolean {
  const starts = new Set(lines.map((line) => line.split(/\s+/, 1)[0].toLowerCase()));
  return starts.size * 2 <= lines.length || lines.every((line) => line.split(/[,;\t]/).length > 3);
}

/**
 * Were these lines wrapped by hand, or are they lines of their own (an address, a
 * list, a poem, a log)? Leans towards their own, because joining lines loses
 * something and leaving them does not: it takes at least three lines, all but the
 * last filled to nearly the same width with several words, that mostly go on in
 * lower case and mostly do not end a sentence. Lines that all start alike, or hold
 * a row of values, are not wrapped, and neither are ones where even the first is in
 * lower case, as steps and verses are.
 */
export function isHandWrapped(lines: readonly string[]): boolean {
  if (lines.length < 3) return false;
  const longest = lines.reduce((n, line) => Math.max(n, line.trimEnd().length), 0);
  if (longest < WRAP_MIN || longest > WRAP_MAX) return false;
  if (/^\p{Ll}/u.test(lines[0]) || areRows(lines)) return false;
  let lower = 0;
  let ended = 0;
  for (const [i, raw] of lines.entries()) {
    const line = raw.trimEnd();
    if (/^(?:[\s\d>$|#•·▪◦‣–—]|[-*+]\s)/.test(line)) return false;
    if (i > 0 && /^[^\p{L}]*\p{Ll}/u.test(line)) lower++;
    if (i === lines.length - 1) break;
    if (line.length < longest * 0.8 || line.split(/\s+/).length < 5) return false;
    if (/[.!?:;]["')\]]?$/.test(line)) ended++;
  }
  return lower * 2 > lines.length - 1 && ended * 2 < lines.length - 1;
}

/** The text's paragraphs, each as its lines. */
function lineGroups(text: string): string[][] {
  const groups: string[][] = [];
  let group: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() !== "") group.push(line);
    else if (group.length > 0) {
      groups.push(group);
      group = [];
    }
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** A bullet or a number at the start of a line, as Word and LibreOffice write a list as text. */
const LIST_MARK = /^\s*(?:[-*+•·▪◦‣–—\uf0a7\uf0b7]|\p{L}\.|\p{L}?\d+[.)]|\p{L}\))\s/u;

/**
 * Do the indents say something, as in code or an outline? Then a line goes further in
 * than the one above it, and not because it is a list item.
 */
function indentsMatter(groups: readonly string[][]): boolean {
  const indent = (line: string): number => line.length - line.trimStart().length;
  return groups.some((lines) =>
    lines.some((line, i) => i > 0 && !LIST_MARK.test(line) && indent(line) > indent(lines[i - 1])),
  );
}

/**
 * Takes the spaces off both ends of each line. Markdown has no place for an indent and
 * saves it as `&#x20;` codes, so only one that says something stays. Those at the two
 * ends of the text stay where they part it from the words around it.
 */
function dropLineEdges(groups: string[][], atStart = false, keepIndents = false): void {
  for (const [g, lines] of groups.entries()) {
    for (const [i, line] of lines.entries()) {
      const first = g === 0 && i === 0;
      const last = g === groups.length - 1 && i === lines.length - 1;
      const cut = keepIndents || (first && !atStart) ? line : line.replace(/^[ \t]+/, "");
      lines[i] = last ? cut : cut.trimEnd();
    }
  }
}

/**
 * Build a {@link Slice} of paragraphs from raw clipboard text, with no markdown
 * interpretation. `marks` are the active marks at the insertion point (so a
 * paste inside bold text stays bold).
 */
export function buildPlainTextSlice(
  text: string,
  schema: Schema,
  marks: readonly Mark[],
  { format, inside, atStart }: PlainPasteTarget = {},
): Slice {
  const { paragraph, hardBreak } = schema.nodes;
  const words = (line: string): PmNode[] => (line ? [schema.text(line, marks)] : []);
  const paragraphs = (lines: readonly string[]): Slice =>
    Slice.maxOpen(Fragment.fromArray(lines.map((l) => paragraph.create(null, words(l)))));

  if (isPlaintextFormat(format)) return paragraphs(text.split(/\r\n?|\n/));
  if (!keepsLineEnds(format)) return paragraphs(text.split(/(?:\r\n?|\n)+/));

  const found = lineGroups(text.replace(/\r\n?/g, "\n"));
  if (found.length === 0) return paragraphs([text.replace(/[\r\n]+/g, "")]);
  // Judged with the indents still there: an indented line was not wrapped by hand.
  const groups = found.map((lines) => ({ lines, wrapped: isHandWrapped(lines) }));
  dropLineEdges(found, atStart, indentsMatter(found));
  if (inside) {
    return paragraphs(groups.flatMap((g) => (g.wrapped ? [g.lines.join(" ")] : g.lines)));
  }
  if (groups.length === 1 && !groups[0].wrapped) return paragraphs(groups[0].lines);
  const blocks = groups.map(({ lines, wrapped }) =>
    paragraph.create(
      null,
      wrapped
        ? words(lines.join("\n"))
        : lines.flatMap((l, i) => (i > 0 ? [hardBreak.create(), ...words(l)] : words(l))),
    ),
  );
  return Slice.maxOpen(Fragment.fromArray(blocks));
}
