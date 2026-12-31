/**
 * The characters of a new `.pmd`. The page engine lays out a file whole or not
 * at all, so one character it has no glyph or no script for leaves every page
 * blank. `starter.ts` packs fonts that draw a box for what nothing else draws;
 * what is left, which no font can help, goes here.
 *
 * Hidden text (SPEC 4) goes too: a file that holds any is invalid.
 *
 * Text in a script the engine does not lay out yet (Arabic, Devanagari, Thai)
 * is the user's own words, so it stays, and the copy has no pages.
 */
import type { Nodes, Root } from "mdast";
import type { CopyReport } from "../../../../shared/pmd/copy.js";
import {
  holdsHiddenText,
  withoutHiddenText,
  withoutInvisibleEnds,
} from "../../../../shared/pmd/hidden.js";
import { leavesOf } from "../locate.js";
import { count } from "./report.js";

/** Controls but tab and line feed, and the byte-order mark: nothing to see, so removed. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters
const REMOVED = /[\0-\x08\x0e-\x1f\x7f-\x84\x86-\x9f\ufeff]/g;
/** Characters that end a line somewhere, though not in Markdown. */
const LINE_ENDS = /[\v\f\r\x85\u2028\u2029]/g;
/** Private-use, unassigned and unpaired surrogate code points: no script, so no page. */
const NO_SCRIPT = /[\p{Co}\p{Cn}\p{Cs}]/gu;

export function cleanCharacters(text: string, report: CopyReport): string {
  let gone = 0;
  const seen = (by: string) => () => {
    gone++;
    return by;
  };
  const out = text
    .replace(LINE_ENDS, seen(" "))
    .replace(REMOVED, seen(""))
    .replace(NO_SCRIPT, seen("\uFFFD"));
  count(report, "character", gone);
  return withoutHidden(out, report);
}

export function withoutHidden(text: string, report: CopyReport, clear = withoutHiddenText): string {
  const out = clear(text);
  count(report, "character", [...text].length - [...out].length);
  return out;
}

/**
 * Hidden text that no one piece of a line holds, but the line does: bold, a
 * link or a dropped tag does not part two characters for a reader of the file.
 * What is left once each piece is clean by itself stands where pieces meet.
 */
export function clearHiddenLines(tree: Root, report: CopyReport): void {
  for (const line of leavesOf(tree.children)) {
    if (!holdsHiddenText(line.children.map(shown).join(""))) continue;
    const clear = (node: Nodes): void => {
      if ("children" in node) for (const child of node.children) clear(child);
      else if (node.type === "text" || node.type === "inlineCode")
        node.value = withoutHidden(node.value, report, (text) =>
          withoutInvisibleEnds(withoutHiddenText(text)),
        );
    };
    for (const node of line.children) clear(node);
  }
}

/** A line's text as SPEC 4 reads it: a picture or a break parts what is around it. */
function shown(node: Nodes): string {
  if ("children" in node) return (node.children as Nodes[]).map(shown).join("");
  return node.type === "text" || node.type === "inlineCode" ? node.value : "\n";
}
