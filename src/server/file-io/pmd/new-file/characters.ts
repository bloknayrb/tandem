/**
 * The characters of a new `.pmd`. The page engine lays out a file whole or not
 * at all, so one character it has no glyph or no script for leaves every page
 * blank. `starter.ts` packs fonts that draw a box for what nothing else draws;
 * what is left, which no font can help, goes here.
 *
 * Text in a script the engine does not lay out yet (Arabic, Devanagari, Thai)
 * is the user's own words, so it stays, and the copy has no pages.
 */
import type { CopyReport } from "../../../../shared/pmd/copy.js";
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
  return out;
}
