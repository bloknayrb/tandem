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
import { pushAll } from "./push-all.js";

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

/** Where each line of `text` starts. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
}

/** Each line of a code block that the `.pmd` reader takes a backslash off needs one more. */
function guardCode(text: string, starts: readonly number[], node: Code, at: number[]): void {
  if (!node.position) return;
  const { start, end } = node.position;
  const first = starts[start.line - 1];
  // A list's mark stands on its first line only, a quote's on each.
  const inset = text.slice(first, first + start.column - 1).replace(/[^>\s]/g, " ");
  for (let line = start.line; line < end.line; line++) {
    const from = starts[line] + (text.startsWith(inset, starts[line]) ? inset.length : 0);
    const stop = text.indexOf("\n", from);
    if (/^\\*%PMD:/.test(text.slice(from, stop === -1 ? undefined : stop))) at.push(from);
  }
}

/**
 * Where the `.pmd` reader needs one backslash more than the Markdown one.
 * Found in the Markdown reader's own tree: a line's look does not tell whether
 * it is code, a table's row or a raw block's.
 */
function backslashesForPmd(text: string): number[] {
  const at: number[] = [];
  const starts = lineStarts(text);
  const inCode = new Set<number>();
  const todo: Nodes[] = [mdParser.parse(text, { math: false, evenTables: false })];
  for (let node = todo.pop(); node; node = todo.pop()) {
    if (node.type === "code" && node.position) {
      guardCode(text, starts, node, at);
      for (let l = node.position.start.line; l < node.position.end.line; l++) inCode.add(l);
    }
    if ("children" in node) pushAll(todo, node.children);
  }
  // No line of a body may start with the marker. The reader takes the backslash off
  // text again; in a raw block it stays, as the line can't be there without it.
  starts.forEach((from, line) => {
    if (!inCode.has(line) && text.startsWith(MARKER_PREFIX, from)) at.push(from);
  });
  return at.sort((a, b) => a - b);
}

/**
 * The last line of a backup that says by which document model its text was read: a link
 * definition, which Markdown shows nowhere. A backup of an older version has none.
 */
const RULES_LINE = /\n\[\/\/\]: # "Tandem document model (\d{1,6})"\n*$/;

export const withRules = (markdown: string, revision: number): string =>
  `${markdown.replace(/\n+$/, "")}\n\n[//]: # "Tandem document model ${revision}"\n`;

export function rulesOf(markdown: string): number | undefined {
  const found = RULES_LINE.exec(toLf(markdown));
  return found ? Number(found[1]) : undefined;
}

/** A backup's Markdown as a file the `.pmd` reader takes. Run in the worker: it parses. */
export function backupAsPmd(markdown: string): string {
  const text = stripBom(toLf(markdown)).replace(RULES_LINE, "").replace(/\n+$/, "");
  let body = "";
  let done = 0;
  for (const at of backslashesForPmd(text)) {
    body += `${text.slice(done, at)}\\`;
    done = at;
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
