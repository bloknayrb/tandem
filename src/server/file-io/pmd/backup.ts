/**
 * The backup of a `.pmd`'s unsaved edits: its body as standard Markdown, and
 * that text read back.
 *
 * A box line, a form field and the like are raw runs in the editor and are
 * written as they stand, so only the `.pmd` reader brings them back as what
 * they were: to the Markdown reader `::: note` is a paragraph's text. What the
 * user typed that merely looks like one gets a backslash, which both readers
 * take off again. Not the `.pmd` writer's own text, which may leave off a mark
 * it can't write and relies on a slow read-back to notice: a document a save
 * refuses is the one whose backup matters most. The two readers pair a few
 * tightly nested asterisks (`***a**b**c***`) differently, and there some come
 * back as text, as does what is nested deeper than a `.pmd` can hold.
 */
import type { Code, Nodes } from "mdast";
import { stripBom, toLf } from "../line-endings.js";
import { mdParser } from "../md-parser.js";
import { MARKER_PREFIX, serializeContainer } from "./container.js";

/**
 * Where a `.pmd` reader would see one of its own marks in a text node's
 * Markdown. An escaped character is matched first, so that it is passed over.
 */
const MARKS =
  // A box line or a block of one line; an inline directive; a section marker or
  // a file's first line; and, after a directive, its attributes.
  /\\[\s\S]|(?<=^|\n)[ \t]*(?=::)|(?<![A-Za-z0-9:]):(?=[a-z])|(?<=^|\n)%(?=PMD[:-])|^\{/g;

/**
 * `s`, a text node as the Markdown writer wrote it, with a backslash before
 * whatever a `.pmd` reads as a mark of its own. `before` is what the text
 * follows, `inHeading` whether a `{` could start the heading's attributes.
 */
export function escapePmdMarks(s: string, before: string, inHeading: boolean): string {
  const out = s.replace(MARKS, (match, at: number) => {
    if (match.charAt(0) === "\\") return match;
    if (match === "%" || match === "{") return `\\${match}`;
    if (match !== ":") return `${match}\\`;
    return at === 0 && /[A-Za-z0-9:]$/.test(before) ? match : "\\:";
  });
  return inHeading ? out.replace(/\\[\s\S]|\{/g, (m) => (m === "{" ? "\\{" : m)) : out;
}

interface Edit {
  from: number;
  to: number;
  text: string;
}

/**
 * Code with a `|` in a table cell, as the text a save would make of it: the
 * `.pmd` reader takes no escaped bar inside code, and would read the whole
 * table as text. Spaces at its ends are spelled out, or the cell would lose them.
 */
const codeAsText = (code: string): string =>
  code
    .replace(/[!-/:-@[-`{-~]/g, "\\$&")
    .replace(/^ +| +$/g, (spaces) => "&#32;".repeat(spaces.length));

/** Where each line of `text` starts. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
}

/** A backslash before each line of a code block that the `.pmd` reader takes one off. */
function guardCode(text: string, starts: readonly number[], node: Code, edits: Edit[]): void {
  if (!node.position) return;
  const { start, end } = node.position;
  const first = starts[start.line - 1];
  // A list's mark stands on its first line only, a quote's on each.
  const inset = text.slice(first, first + start.column - 1).replace(/[^>\s]/g, " ");
  for (let line = start.line; line < end.line; line++) {
    const from = starts[line] + (text.startsWith(inset, starts[line]) ? inset.length : 0);
    const stop = text.indexOf("\n", from);
    if (/^\\*%PMD:/.test(text.slice(from, stop === -1 ? undefined : stop))) {
      edits.push({ from, to: from, text: "\\" });
    }
  }
}

/**
 * What the `.pmd` reader takes otherwise than the Markdown one, put its way.
 * Found in the Markdown reader's own tree: a line's look does not tell whether
 * it is code, a table's row or a raw block's.
 */
function editsForPmd(text: string): Edit[] {
  const edits: Edit[] = [];
  const starts = lineStarts(text);
  const inCode = new Set<number>();
  const todo: { node: Nodes; inCell: boolean }[] = [
    { node: mdParser.parse(text, { math: false, evenTables: false }), inCell: false },
  ];
  for (let at = todo.pop(); at; at = todo.pop()) {
    const { node, inCell } = at;
    if (node.type === "code" && node.position) {
      guardCode(text, starts, node, edits);
      for (let l = node.position.start.line; l < node.position.end.line; l++) inCode.add(l);
    } else if (node.type === "inlineCode" && inCell && node.value.includes("|") && node.position) {
      const { start, end } = node.position;
      const [from, to] = [start.offset as number, end.offset as number];
      edits.push({ from, to, text: codeAsText(node.value) });
    }
    if (!("children" in node)) continue;
    for (const child of node.children) {
      todo.push({ node: child, inCell: inCell || node.type === "tableCell" });
    }
  }
  // No line of a body may start with the marker. The reader takes the backslash off
  // text again; in a raw block it stays, as the line can't be there without it.
  starts.forEach((from, line) => {
    if (!inCode.has(line) && text.startsWith(MARKER_PREFIX, from)) {
      edits.push({ from, to: from, text: "\\" });
    }
  });
  return edits.sort((a, b) => a.from - b.from);
}

/** A backup's Markdown as a file the `.pmd` reader takes. Run in the worker: it parses. */
export function backupAsPmd(markdown: string): string {
  const text = stripBom(toLf(markdown)).replace(/\n+$/, "");
  let body = "";
  let done = 0;
  for (const edit of editsForPmd(text)) {
    body += text.slice(done, edit.from) + edit.text;
    done = edit.to;
  }
  body += text.slice(done);
  return serializeContainer({
    header: "%PMD-0.1",
    version: "0.1",
    sections: [
      { name: "meta", marker: "%PMD:meta", lines: ["title: Unsaved edits"] },
      { name: "body", marker: "%PMD:body", lines: body.split("\n") },
    ],
  });
}
