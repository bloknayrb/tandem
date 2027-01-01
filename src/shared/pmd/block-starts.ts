/**
 * What a body line starts, read from the text after its indentation of zero
 * to three columns (SPEC 3.1). Pure tests on one line; `block-parse.ts`
 * decides where they apply.
 */
import { type AttrBlock, parseAttrBlock } from "./attrs.js";
import { isBlankText, leadingSpace } from "./columns.js";
import { htmlBlockStart } from "./html.js";
import { isDirectiveName, runWhile } from "./letters.js";
import { isSpaceOrTab } from "./space.js";

const ATX = /^(#{1,6})(?:[ \t]([^\n]*))?$/;
const RULE = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT = /^(=+|-+)[ \t]*$/;
const FENCE = /^(`{3,}|~{3,})([^\n]*)$/;
const BULLET = /^[-+*](?=[ \t]|$)/;
const ORDERED = /^(\d{1,9})([.)])(?=[ \t]|$)/;

/** The text after up to three columns of indentation, or null if indented four or more. */
export function unindented(text: string, col = 0): string | null {
  const lead = leadingSpace(text, col);
  return lead.cols > 3 ? null : text.slice(lead.chars);
}

/** A line that starts with the colons of a directive. */
export interface DirectiveLine {
  /**
   * `open` starts a directive, `leaf` is a whole one, `close` ends one. `bad`
   * is none of these, and the format refuses it: three colons or more with
   * anything else after them, or two alone. `text` is two with anything else.
   */
  kind: "open" | "leaf" | "close" | "bad" | "text";
  /** What stands where the name does, "" for none. As it is written, whatever the kind. */
  name: string;
  /** Its attribute block, placed in the line as it was given. */
  attrs: AttrBlock | null;
}

const NO_NAME = { name: "", attrs: null };

/**
 * What a line that starts with colons is (SPEC 3.1, 3.4): three or more, or
 * two for a leaf, then the name and an attribute block, with spaces and tabs
 * before each and after the last, or without. Null where the line is no such
 * line. `col` is the column `text` starts at.
 */
export function directiveLine(text: string, col = 0): DirectiveLine | null {
  const at = leadingSpace(text, col);
  if (at.cols > 3 || text[at.chars] !== ":" || text[at.chars + 1] !== ":") return null;
  const colons = runWhile(text, at.chars, (c) => c === ":");
  const leaf = colons - at.chars === 2;
  const from = runWhile(text, colons, isSpaceOrTab);
  if (from === text.length) return { kind: leaf ? "bad" : "close", ...NO_NAME };
  const to = runWhile(text, from, (c) => !isSpaceOrTab(c) && c !== "{");
  const name = text.slice(from, to);
  const rest = runWhile(text, to, isSpaceOrTab);
  const attrs = rest === text.length ? null : parseAttrBlock(text, rest);
  const whole = runWhile(text, attrs?.end ?? rest, isSpaceOrTab) === text.length;
  if (whole && isDirectiveName(name)) return { kind: leaf ? "leaf" : "open", name, attrs };
  return { kind: leaf ? "text" : "bad", name, attrs: null };
}

function directiveOf(text: string, col: number, kind: DirectiveLine["kind"]): DirectiveLine | null {
  const line = directiveLine(text, col);
  return line?.kind === kind ? line : null;
}

/** `::: name {attrs}`, the first line of a directive that holds blocks. */
export const isDirectiveOpen = (text: string, col = 0): DirectiveLine | null =>
  directiveOf(text, col, "open");

/** `:: name {attrs}`, a directive of one line. */
export const isLeafDirective = (text: string, col = 0): DirectiveLine | null =>
  directiveOf(text, col, "leaf");

/** A line that closes a directive: three or more colons and nothing else. */
export const isCloserLine = (text: string, col = 0): boolean =>
  directiveOf(text, col, "close") !== null;

export function atxOf(t: string): { depth: number; content: string } | null {
  const m = ATX.exec(t);
  return m ? { depth: m[1].length, content: m[2] ?? "" } : null;
}

export function isRule(t: string): boolean {
  return RULE.test(t);
}

/** A setext underline: `=` (level 1) or `-` (level 2), or 0. */
export function setextLevel(t: string): 0 | 1 | 2 {
  const m = SETEXT.exec(t);
  if (!m) return 0;
  return m[1][0] === "=" ? 1 : 2;
}

export interface FenceOpen {
  /** The opening run, e.g. "```" or "~~~~". */
  run: string;
  info: string;
}

export function fenceOpenOf(t: string): FenceOpen | null {
  const m = FENCE.exec(t);
  if (!m) return null;
  // After backticks the info string holds no backtick.
  if (m[1][0] === "`" && m[2].includes("`")) return null;
  return { run: m[1], info: m[2] };
}

/** Does this line (indentation already counted) close a fence opened by `run`? */
export function closesFence(text: string, run: string, col = 0): boolean {
  const t = unindented(text, col);
  if (t === null) return false;
  let n = 0;
  while (t[n] === run[0]) n++;
  return n >= run.length && /^[ \t]*$/.test(t.slice(n));
}

export interface ListMarker {
  ordered: boolean;
  /** `-`, `+` or `*`, or the ordered list's delimiter `.` or `)`. */
  kind: string;
  start: number | null;
  /** Characters of the marker itself (`-`, `12.`). */
  length: number;
}

export function listMarkerOf(t: string): ListMarker | null {
  const b = BULLET.exec(t);
  if (b) return { ordered: false, kind: b[0], start: null, length: 1 };
  const o = ORDERED.exec(t);
  if (o) return { ordered: true, kind: o[2], start: Number(o[1]), length: o[0].length };
  return null;
}

/**
 * Does `t` (a line after its indentation) start a block (SPEC 3.1): a quote, a
 * heading, a fence, a rule, a list item, HTML of any of the seven types, a
 * directive line? This is what ends a table. Under a line of a paragraph,
 * `inParagraph`, an ordered list starts only at 1, an item with nothing after
 * its marker starts none, and neither does HTML of the seventh type. A line of
 * `=`, a definition, plain text or a line of colons that is no directive does not.
 */
export function startsBlock(t: string, inParagraph = false): boolean {
  if (t.startsWith(">") || atxOf(t) || fenceOpenOf(t) || isRule(t)) return true;
  if (htmlBlockStart(t, inParagraph) !== 0 || startsDirective(t)) return true;
  const m = listMarkerOf(t);
  return m !== null && !(inParagraph && itemIsText(t, m));
}

/** Is this item's line text where a paragraph is open? */
export function itemIsText(t: string, m: ListMarker): boolean {
  return (m.ordered && m.start !== 1) || isBlankText(t.slice(m.length));
}

/** Does the line open, close or make a directive? */
export function startsDirective(text: string, col = 0): boolean {
  const kind = directiveLine(text, col)?.kind;
  return kind === "open" || kind === "leaf" || kind === "close";
}

const BOX = /^\[([ xX\t])\](?=[ \t]|$)/;

/** A list item's box at the start of its content (SPEC 3.1, Boxes), or null. */
export function boxOf(content: string): { checked: boolean; length: number } | null {
  const m = BOX.exec(content);
  if (!m) return null;
  const length = 3 + (/^[ \t]*/.exec(content.slice(3)) as RegExpExecArray)[0].length;
  return { checked: m[1] === "x" || m[1] === "X", length };
}
