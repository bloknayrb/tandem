/**
 * The spans of a PMD inline source that bind tightest or are found by
 * scanning ahead (SPEC 3.3): code spans, a link's brackets, and its target
 * and title. Shared by the inline reader and, for brackets, by the directive
 * reader.
 */
import { ASCII_PUNCT, unescapeString } from "./entities.js";
import { matchAutolink, matchInlineHtml } from "./html.js";

const MAX_NESTING = 32;
/** Parentheses in a target nest at most eight deep (SPEC 3.3). */
const MAX_PARENS = 8;

/** End of a run of `ch` starting at i. */
export function runEnd(s: string, i: number, ch: string): number {
  let j = i;
  while (s[j] === ch) j++;
  return j;
}

/**
 * Start positions of every backtick run, by run length, built once per string
 * for the duration of one `parseInlines` call (which clears it). Without it
 * each unmatched run rescanned the rest of the input, which a paragraph of
 * runs of growing length made quadratic.
 */
const runCache = new Map<string, Map<number, number[]>>();

export function clearSpanCache(): void {
  runCache.clear();
}

function backtickRuns(s: string): Map<number, number[]> {
  const cached = runCache.get(s);
  if (cached) return cached;
  const runs = new Map<number, number[]>();
  for (let k = s.indexOf("`"); k !== -1; ) {
    const e = runEnd(s, k, "`");
    const list = runs.get(e - k) ?? [];
    list.push(k);
    runs.set(e - k, list);
    k = s.indexOf("`", e);
  }
  runCache.set(s, runs);
  return runs;
}

/** Start of the first backtick run of exactly `n` at or after `from`, or -1. */
export function findCodeClose(s: string, from: number, n: number): number {
  const list = backtickRuns(s).get(n);
  if (!list) return -1;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < list.length ? list[lo] : -1;
}

/** A code span's text: line ends as spaces, one space stripped from each side if both have one. */
export function codeSpanValue(raw: string): string {
  const v = raw.replace(/\n/g, " ");
  if (v.length >= 2 && v.startsWith(" ") && v.endsWith(" ") && /[^ ]/.test(v)) {
    return v.slice(1, -1);
  }
  return v;
}

/** Past a `<` that starts an address or HTML (which bind tighter than brackets), or -1. */
function skipAngle(s: string, i: number): number {
  const auto = matchAutolink(s, i);
  if (auto) return auto.end;
  return matchInlineHtml(s, i);
}

/**
 * Index of the `]` matching the `[` at `open`, skipping escapes, code spans,
 * addresses and HTML; -1 if none, or if brackets nest past the limit.
 */
export function matchBracket(s: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") {
      const e = runEnd(s, i, "`");
      const close = findCodeClose(s, e, e - i);
      i = close === -1 ? e : close + (e - i);
      continue;
    }
    if (c === "<") {
      const end = skipAngle(s, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    if (c === "[") depth++;
    if (c === "]") depth--;
    if (depth > MAX_NESTING) return -1;
    if (depth === 0) return i;
    i++;
  }
  return -1;
}

/** Past spaces, tabs and at most one line end; -1 at a second line end. */
function skipSpace(s: string, from: number): number {
  let i = from;
  let ends = 0;
  while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n")) {
    if (s[i] === "\n" && ++ends > 1) return -1;
    i++;
  }
  return i;
}

/** `<target>`: no line end, no unescaped `<`. End past the `>`, or -1. */
export function angleTarget(s: string, from: number): number {
  let i = from + 1;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && ASCII_PUNCT.test(s[i + 1] ?? "")) {
      i += 2;
      continue;
    }
    if (c === "\n" || c === "<") return -1;
    if (c === ">") return i + 1;
    i++;
  }
  return -1;
}

/** A target written as it is: no space or control character, parentheses balanced. */
export function plainTarget(s: string, from: number): number {
  let depth = 0;
  let i = from;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && ASCII_PUNCT.test(s[i + 1] ?? "")) {
      i += 2;
      continue;
    }
    if (c <= " " || c === "\x7f") break;
    if (c === "(") {
      if (++depth > MAX_PARENS) return -1;
    } else if (c === ")") {
      if (depth === 0) break;
      depth--;
    }
    i++;
  }
  return depth === 0 && i > from ? i : -1;
}

function blankLineAfter(s: string, nl: number): boolean {
  let k = nl + 1;
  while (s[k] === " " || s[k] === "\t") k++;
  return s[k] === "\n";
}

/** A title between `"`, `'` or parentheses, with no blank line in it. End past its close, or -1. */
export function matchTitle(s: string, from: number): number {
  const open = s[from];
  const close = open === "(" ? ")" : open;
  let i = from + 1;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && ASCII_PUNCT.test(s[i + 1] ?? "")) {
      i += 2;
      continue;
    }
    if (c === close) return i + 1;
    if (open === "(" && c === "(") return -1;
    if (c === "\n" && blankLineAfter(s, i)) return -1;
    i++;
  }
  return -1;
}

export interface Target {
  url: string;
  title: string | null;
  /** Past the closing parenthesis. */
  end: number;
}

/** Parse `(target "title")` at `open`. */
export function matchTarget(s: string, open: number): Target | null {
  if (s[open] !== "(") return null;
  let i = skipSpace(s, open + 1);
  if (i === -1) return null;
  if (s[i] === ")") return { url: "", title: null, end: i + 1 };
  const destEnd = s[i] === "<" ? angleTarget(s, i) : plainTarget(s, i);
  if (destEnd === -1) return null;
  const rawUrl = s[i] === "<" ? s.slice(i + 1, destEnd - 1) : s.slice(i, destEnd);
  i = skipSpace(s, destEnd);
  if (i === -1) return null;
  let title: string | null = null;
  if (i > destEnd && (s[i] === '"' || s[i] === "'" || s[i] === "(")) {
    const tEnd = matchTitle(s, i);
    if (tEnd === -1) return null;
    title = unescapeString(s.slice(i + 1, tEnd - 1));
    i = skipSpace(s, tEnd);
    if (i === -1) return null;
  }
  if (s[i] !== ")") return null;
  return { url: unescapeString(rawUrl), title, end: i + 1 };
}
