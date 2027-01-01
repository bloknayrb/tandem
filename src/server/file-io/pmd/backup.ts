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
 * back as text.
 */
import { stripBom, toLf } from "../line-endings.js";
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

const FENCE = /^(`{3,}|~{3,})/;
/** The quote marks, list marks and indentation before a line's own text. */
const CONTAINERS = /^(?:[ \t]|>|[-+*] |\d{1,9}[.)] )*/;
const CODE_SPAN = /(?<![`\\])(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;

/**
 * Code with a `|` in a table cell, as the text a save would make of it: the
 * `.pmd` reader takes no escaped bar inside code, and would read the whole
 * table as text.
 */
function barredCodeAsText(row: string): string {
  if (!row.includes("\\|")) return row;
  return row.replace(CODE_SPAN, (span, _ticks, code: string) => {
    if (!code.includes("\\|")) return span;
    return code.trim().replace(/\\\||[!-/:-@[-`{-~]/g, (c) => (c === "\\|" ? c : `\\${c}`));
  });
}

/** A backup's lines, with what the `.pmd` reader takes otherwise than the Markdown one put its way. */
function linesForPmd(markdown: string): string[] {
  let fence = "";
  return markdown.split("\n").map((line) => {
    const text = line.replace(CONTAINERS, "");
    const run = FENCE.exec(text)?.[1] ?? "";
    const inFence = fence !== "";
    if (!inFence) fence = run;
    else if (run.startsWith(fence) && text.trim() === run) fence = "";
    // No line of a body may start with the marker. The reader takes a backslash
    // off one that would, and in code off one that had some already.
    if (inFence ? /^\\*%PMD:/.test(line) : line.startsWith(MARKER_PREFIX)) return `\\${line}`;
    return !inFence && text.startsWith("|") ? barredCodeAsText(line) : line;
  });
}

/** A backup's Markdown as a file the `.pmd` reader takes. */
export function backupAsPmd(markdown: string): string {
  return serializeContainer({
    header: "%PMD-0.1",
    version: "0.1",
    sections: [
      { name: "meta", marker: "%PMD:meta", lines: ["title: Unsaved edits"] },
      {
        name: "body",
        marker: "%PMD:body",
        lines: linesForPmd(stripBom(toLf(markdown)).replace(/\n+$/, "")),
      },
    ],
  });
}
