/**
 * Which characters are letters and digits, and which are punctuation, as the
 * format counts them (SPEC 3.1, 3.2, 3.3): any script, one character at a time.
 *
 * SPEC names Unicode 16.0.0, in which a character that a later version adds is
 * unassigned, and so a letter. `LATER` lists the ones a later version made
 * punctuation or symbols, which is all that differs: `\p{P}` follows whichever
 * Unicode the running Node or browser ships. `tests/server/pmd-letters.test.ts`
 * asks the page engine about every character.
 */
import { holdsUnseen } from "./hidden.js";

/** Punctuation or symbols that Unicode 17.0.0 added. */
const LATER =
  /[\u{20C1}\u{2B96}\u{FBC3}-\u{FBD2}\u{FD90}\u{FD91}\u{FDC8}-\u{FDCE}\u{10ED0}-\u{10ED8}\u{1CCFA}-\u{1CCFC}\u{1CEBA}-\u{1CED0}\u{1CEE0}-\u{1CEF0}\u{1F6D8}\u{1F777}-\u{1F77A}\u{1F8D0}-\u{1F8D8}\u{1FA54}-\u{1FA57}\u{1FA8A}\u{1FA8E}\u{1FAC8}\u{1FACD}\u{1FAEA}\u{1FAEF}\u{1FBFA}]/u;
const PUNCTUATION = /^[\p{P}\p{S}]$/u;
const SPACE = /^[\t\n\f\r\p{Zs}]$/u;
/** Spaces, line and paragraph separators, and half a character. */
const NEITHER = /^[\p{Cs}\p{Z}]$/u;
const ASCII_LETTER = /^[A-Za-z0-9]$/;

/** Whitespace beside a run of `*`, `_` or `~` (SPEC 3.3). `c` is one character. */
export const isUnicodeSpace = (c: string): boolean => SPACE.test(c);

/** Punctuation or a symbol (SPEC 3.3). `c` is one character. */
export function isPunctuation(c: string): boolean {
  return PUNCTUATION.test(c) && !LATER.test(c);
}

/** A letter or a digit of any script (SPEC 3.1, 3.2). `c` is one whole character. */
export function isLetterOrDigit(c: string): boolean {
  if (c < "\u0080") return ASCII_LETTER.test(c);
  return !isPunctuation(c) && !NEITHER.test(c) && !holdsUnseen(c);
}

/** The character that starts at `i`, or "" at the end. */
export function charFrom(s: string, i: number): string {
  const code = s.codePointAt(i);
  return code === undefined ? "" : String.fromCodePoint(code);
}

/** The character that ends at `i`, or "" at the start. */
export function charUpTo(s: string, i: number): string {
  if (i <= 0) return "";
  const low = s.charCodeAt(i - 1);
  const high = i >= 2 ? s.charCodeAt(i - 2) : 0;
  // A pair only when a high surrogate leads it: a lone low one is its own character.
  const pair = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
  return s.slice(pair ? i - 2 : i - 1, i);
}

/** Is a `:` at `i` text because of what is before it, where a directive could start (SPEC 3.3)? */
export function keepsColon(s: string, i: number): boolean {
  const before = charUpTo(s, i);
  return before === ":" || isLetterOrDigit(before);
}

/**
 * Can a run of `*`, `_` or `~` between these characters open, by what is beside it
 * (SPEC 3.3)? With the two swapped: can it close? "" is the start or the end of the
 * text, which counts as whitespace. U+0000 reads as U+FFFD (CommonMark 2.3), a
 * symbol, after the inline read.
 */
export function flanks(before: string, after: string): boolean {
  const space = (c: string) => c === "" || isUnicodeSpace(c);
  const punct = (c: string) => c === "\0" || isPunctuation(c);
  return !space(after) && (!punct(after) || space(before) || punct(before));
}

/** The end of the run that starts at `i` of characters `test` takes. */
export function runWhile(s: string, i: number, test: (c: string) => boolean): number {
  let j = i;
  while (j < s.length) {
    const c = charFrom(s, j);
    if (!test(c)) break;
    j += c.length;
  }
  return j;
}

/** A character of an id or a class (SPEC 3.2). */
export const isIdChar = (c: string): boolean =>
  c === "_" || c === ":" || c === "-" || isLetterOrDigit(c);

/** Is all of `s` the name of an id or a class? */
export const isIdName = (s: string): boolean => s !== "" && runWhile(s, 0, isIdChar) === s.length;

/** A character of a block directive's name: no `A` to `Z`, and a digit or `-` not first (SPEC 3.1). */
const startsName = (c: string): boolean => (c >= "\u0080" ? isLetterOrDigit(c) : /^[a-z]$/.test(c));
const inName = (c: string): boolean => startsName(c) || /^[0-9-]$/.test(c);

/** Is all of `s` the name of a block directive? */
export const isDirectiveName = (s: string): boolean =>
  startsName(charFrom(s, 0)) && runWhile(s, 0, inName) === s.length;
