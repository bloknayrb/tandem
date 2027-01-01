/**
 * Links by reference (SPEC 3.1, 3.3): definitions, `[name]: target "title"`
 * at the start of a paragraph, and the names that links and images use to
 * point at them. Read as CommonMark 0.31.2 reads its link reference
 * definitions, but for a tab, which is a space here wherever a space is allowed.
 */
import { unescapeString } from "./entities.js";
import {
  angleTarget,
  matchTitle,
  pastBlanks,
  pastLineEnd,
  plainTarget,
  titleText,
} from "./inline-spans.js";
import { charFrom } from "./letters.js";
import { isLineSpace } from "./space.js";

export interface RefDef {
  url: string;
  title: string | null;
}

/** Normalized name → the first definition of it, in document order. */
export type RefMap = ReadonlyMap<string, RefDef>;

export const NO_REFS: RefMap = new Map();

/** A name holds at most 999 characters (SPEC 5), as between its brackets. */
const MAX_LABEL = 999;

/**
 * The end (past `]`) of a name in brackets at `i`: `[`, up to 999 characters
 * that are not a bracket or are escaped, not all of them blank, `]`. -1 if
 * there is none.
 */
export function matchLabel(s: string, i: number): number {
  if (s[i] !== "[") return -1;
  let blank = true;
  for (let j = i + 1, count = 0; j < s.length && count <= MAX_LABEL; count++) {
    const c = charFrom(s, j);
    if (c === "]") return blank ? -1 : j + 1;
    if (c === "[") return -1;
    if (c === "\\" && /[[\]\\]/.test(s[j + 1] ?? "")) {
      count++;
      j++;
    }
    blank &&= isLineSpace(c);
    j += c.length;
  }
  return -1;
}

/**
 * The key two names share when they differ only in letter case and in the
 * spaces, tabs and line ends between their words. `name` is what stands between
 * the brackets, as written. Each character is made small and then capital, so
 * `ẞ` and `SS` are one name; the i without a dot stays apart from the others.
 */
export function normalizeLabel(name: string): string {
  return name
    .split(/[ \t\n]+/)
    .filter((word) => word !== "")
    .map((word) => [...word].map(foldChar).join(""))
    .join(" ");
}

const foldChar = (c: string): string => (c === "ı" ? c : c.toLowerCase().toUpperCase());

export interface ParsedDef {
  key: string;
  def: RefDef;
  /** Index in the content where the definition ends (past its line end, if any). */
  end: number;
}

/** Past spaces and tabs, then a line end or the end of `s`; -1 if anything else follows. */
function lineEnd(s: string, i: number): number {
  const j = pastBlanks(s, i);
  if (j === s.length) return j;
  return s[j] === "\n" ? j + 1 : -1;
}

/** One definition at the start of the line at `from`, or null. */
function parseOne(s: string, from: number): ParsedDef | null {
  const open = pastBlanks(s, from);
  const labelEnd = matchLabel(s, open);
  if (labelEnd === -1 || s[labelEnd] !== ":") return null;
  const key = normalizeLabel(s.slice(open + 1, labelEnd - 1));
  const destStart = pastLineEnd(s, labelEnd + 1);
  const angle = s[destStart] === "<";
  const destEnd = angle ? angleTarget(s, destStart) : plainTarget(s, destStart);
  if (destEnd === -1) return null;
  const url = unescapeString(
    angle ? s.slice(destStart + 1, destEnd - 1) : s.slice(destStart, destEnd),
  );
  // A title needs space before it; with anything after it on its line, the
  // definition is the target alone, which must then end its line.
  const titleStart = pastLineEnd(s, destEnd);
  if (titleStart > destEnd && /["'(]/.test(s[titleStart] ?? "")) {
    const titleEnd = matchTitle(s, titleStart);
    const end = titleEnd === -1 ? -1 : lineEnd(s, titleEnd);
    if (end !== -1) return { key, def: { url, title: titleText(s, titleStart, titleEnd) }, end };
  }
  const end = lineEnd(s, destEnd);
  if (end === -1) return null;
  return { key, def: { url, title: null }, end };
}

/**
 * The definitions a paragraph starts with. `content` is its lines joined by
 * `\n`, each without the spaces and tabs before it. `lines` is how many whole
 * lines they take; what follows is the paragraph.
 */
export function parseDefinitions(content: string): { defs: ParsedDef[]; lines: number } {
  const defs: ParsedDef[] = [];
  let at = 0;
  for (let d = parseOne(content, at); d; d = parseOne(content, at)) {
    defs.push(d);
    at = d.end;
  }
  if (defs.length === 0) return { defs, lines: 0 };
  // A definition ends at a line end or at the end of the content.
  let lines = 0;
  for (let k = 0; k < at; k++) if (content[k] === "\n") lines++;
  if (at === content.length && content[at - 1] !== "\n") lines++;
  return { defs, lines };
}

/** Whether two bodies define the same names, each to the same target. */
export function sameRefs(a: RefMap, b: RefMap): boolean {
  if (a.size !== b.size) return false;
  for (const [k, d] of a) {
    const o = b.get(k);
    if (!o || o.url !== d.url || o.title !== d.title) return false;
  }
  return true;
}
