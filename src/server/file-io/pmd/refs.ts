/**
 * Links by reference (SPEC 3.1, 3.3): definitions, `[name]: target "title"`
 * at the start of a paragraph, and the names that links and images use to
 * point at them. Read as CommonMark 0.31.2 reads its link reference
 * definitions; the code follows commonmark.js (`parseReference`,
 * `normalizeReference`, `reLinkLabel`), the spec's reference parser.
 */
import { unescapeString } from "./entities.js";
import { angleTarget, matchTitle, plainTarget } from "./inline-spans.js";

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
 * that are not a bracket or are escaped, `]`. -1 if there is none.
 */
export function matchLabel(s: string, i: number): number {
  if (s[i] !== "[") return -1;
  let j = i + 1;
  while (j < s.length && j - i - 1 <= MAX_LABEL) {
    const c = s[j];
    if (c === "]") return j - i - 1 <= MAX_LABEL ? j + 1 : -1;
    if (c === "[") return -1;
    j += c === "\\" && j + 1 < s.length ? 2 : 1;
  }
  return -1;
}

/**
 * The key two names share when they differ only in letter case and in the
 * spaces, tabs and line ends between their words. `label` includes its brackets.
 * Case is folded as commonmark.js folds it (lower, then upper), so `ẞ` and
 * `SS` are one name.
 */
export function normalizeLabel(label: string): string {
  return label
    .slice(1, -1)
    .trim()
    .replace(/[ \t\r\n]+/g, " ")
    .toLowerCase()
    .toUpperCase();
}

/** Is the text between `[` and `]` (exclusive) usable as a name? */
export function isLabelText(s: string, open: number, close: number): boolean {
  return close - open - 1 <= MAX_LABEL && matchLabel(s, open) === close + 1;
}

export interface ParsedDef {
  key: string;
  def: RefDef;
  /** Index in the content where the definition ends (past its line end, if any). */
  end: number;
}

/**
 * Past spaces and at most one line end (commonmark.js `reSpnl`: spaces only,
 * as the reference parser reads a definition; a tab there ends it).
 */
function skipSpace(s: string, i: number): number {
  let j = i;
  while (s[j] === " ") j++;
  if (s[j] === "\n") {
    j++;
    while (s[j] === " ") j++;
  }
  return j;
}

/** Past spaces, then a line end or the end of `s`; -1 if anything else follows. */
function lineEnd(s: string, i: number): number {
  let j = i;
  while (s[j] === " ") j++;
  if (j === s.length) return j;
  return s[j] === "\n" ? j + 1 : -1;
}

/** One definition at the start of `s`, or null. */
function parseOne(s: string, from: number): ParsedDef | null {
  const labelEnd = matchLabel(s, from);
  if (labelEnd === -1 || s[labelEnd] !== ":") return null;
  const key = normalizeLabel(s.slice(from, labelEnd));
  if (key === "") return null;
  const destStart = skipSpace(s, labelEnd + 1);
  if (destStart >= s.length) return null;
  const angle = s[destStart] === "<";
  const destEnd = angle ? angleTarget(s, destStart) : plainTarget(s, destStart);
  if (destEnd === -1) return null;
  const url = unescapeString(
    angle ? s.slice(destStart + 1, destEnd - 1) : s.slice(destStart, destEnd),
  );
  // A title needs space before it; with anything after it on its line, the
  // definition is the target alone, which must then end its line.
  const titleStart = skipSpace(s, destEnd);
  if (titleStart > destEnd && /["'(]/.test(s[titleStart] ?? "")) {
    const titleEnd = matchTitle(s, titleStart);
    if (titleEnd !== -1) {
      const end = lineEnd(s, titleEnd);
      if (end !== -1) {
        const title = unescapeString(s.slice(titleStart + 1, titleEnd - 1));
        return { key, def: { url, title }, end };
      }
    }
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
  while (content[at] === "[") {
    const d = parseOne(content, at);
    if (!d) break;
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
