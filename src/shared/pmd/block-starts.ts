/**
 * What a body line starts, read from the text after its indentation of zero
 * to three columns (SPEC 3.1). Pure tests on one line; `block-parse.ts`
 * decides where they apply.
 */
import { parseAttrBlock } from "./attrs.js";
import { leadingSpace } from "./columns.js";
import { htmlBlockStart } from "./html.js";

const DIRECTIVE_OPEN = /^::: ([a-z][a-z0-9-]*)(?: (\{[^\n]*))?$/;
const LEAF_DIRECTIVE = /^:: ([a-z][a-z0-9-]*)(?: (\{[^\n]*))?$/;
const CLOSER = /^:{3,}$/;
const ATX = /^(#{1,6})(?:[ \t]([^\n]*))?$/;
const RULE = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT = /^(=+|-+)[ \t]*$/;
const FENCE = /^(`{3,}|~{3,})([^\n]*)$/;
const BULLET = /^[-+*](?=[ \t]|$)/;
const ORDERED = /^(\d{1,9})([.)])(?=[ \t]|$)/;

/** A directive line's attribute part is valid, or absent. */
function directiveAttrsOk(attrSrc: string | undefined): boolean {
  if (attrSrc === undefined) return true;
  const block = parseAttrBlock(attrSrc, 0);
  return block !== null && block.end === attrSrc.length;
}

/** The text after up to three columns of indentation, or null if indented four or more. */
export function unindented(text: string, col = 0): string | null {
  const lead = leadingSpace(text, col);
  return lead.cols > 3 ? null : text.slice(lead.chars);
}

/** `::: name {attrs}` (with up to three spaces before it): the match, name in [1]. */
export function isDirectiveOpen(text: string, col = 0): RegExpExecArray | null {
  const t = unindented(text, col);
  const m = t === null ? null : DIRECTIVE_OPEN.exec(t);
  return m && directiveAttrsOk(m[2]) ? m : null;
}

export function isLeafDirective(text: string, col = 0): RegExpExecArray | null {
  const t = unindented(text, col);
  const m = t === null ? null : LEAF_DIRECTIVE.exec(t);
  return m && directiveAttrsOk(m[2]) ? m : null;
}

/**
 * A line that closes a directive: three or more colons, up to three columns
 * of space before them (counted from column `col`, where the text starts).
 */
export function isCloserLine(text: string, col = 0): boolean {
  const t = unindented(text, col);
  return t !== null && CLOSER.test(t);
}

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
 * Does `t` (a line after its indentation) start a block where no paragraph is
 * open? This is what ends a table (SPEC 3.1): a quote, a heading, a fence, a
 * rule, a list item of any kind, HTML of any of the seven types, a directive
 * line. A line of `=`, a definition or plain text does not.
 */
export function startsBlock(t: string): boolean {
  if (t.startsWith(">") || atxOf(t) || fenceOpenOf(t) || isRule(t) || listMarkerOf(t)) return true;
  if (htmlBlockStart(t, false) !== 0) return true;
  return isCloserLine(t) || isDirectiveOpen(t) !== null || isLeafDirective(t) !== null;
}

const BOX = /^\[([ xX\t])\](?=[ \t]|$)/;

/** A list item's box at the start of its content (SPEC 3.1, Boxes), or null. */
export function boxOf(content: string): { checked: boolean; length: number } | null {
  const m = BOX.exec(content);
  if (!m) return null;
  const length = 3 + (/^[ \t]*/.exec(content.slice(3)) as RegExpExecArray)[0].length;
  return { checked: m[1] === "x" || m[1] === "X", length };
}
