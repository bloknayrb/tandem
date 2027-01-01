/**
 * The spans of a PMD inline source that bind tightest or are found by
 * scanning ahead (SPEC 3.3): code spans, and a link's target and title.
 */
import { ASCII_PUNCT, unescapeString } from "./entities.js";

/** Parentheses in a target nest at most eight deep (SPEC 3.3). */
const MAX_PARENS = 8;

/** End of a run of `ch` starting at i. */
export function runEnd(s: string, i: number, ch: string): number {
  let j = i;
  while (s[j] === ch) j++;
  return j;
}

/**
 * The backtick runs of one string, for one pass over it from its start on. Each
 * length keeps where its runs start, found in one read of the string: looking
 * ahead from every run in turn is quadratic in a paragraph of runs of growing
 * length, none of which closes.
 */
export class CodeRuns {
  private starts: Map<number, number[]> | null = null;

  constructor(private readonly s: string) {}

  /** Start of the first run of exactly `n` at or after `from`, or -1. `from` only grows. */
  close(from: number, n: number): number {
    this.starts ??= this.read();
    const starts = this.starts.get(n) ?? [];
    while (starts.length > 0 && starts[starts.length - 1] < from) starts.pop();
    return starts[starts.length - 1] ?? -1;
  }

  /** Where the runs of each length start, last first. */
  private read(): Map<number, number[]> {
    const found = new Map<number, number[]>();
    for (let k = this.s.indexOf("`"); k !== -1; ) {
      const end = runEnd(this.s, k, "`");
      const starts = found.get(end - k);
      if (starts) starts.push(k);
      else found.set(end - k, [k]);
      k = this.s.indexOf("`", end);
    }
    for (const starts of found.values()) starts.reverse();
    return found;
  }
}

/** A code span's text: line ends as spaces, one space stripped from each side if both have one. */
export function codeSpanValue(raw: string): string {
  const v = raw.replace(/\n/g, " ");
  if (v.length >= 2 && v.startsWith(" ") && v.endsWith(" ") && /[^ ]/.test(v)) {
    return v.slice(1, -1);
  }
  return v;
}

/** Past spaces and tabs. */
export function pastBlanks(s: string, i: number): number {
  let j = i;
  while (s[j] === " " || s[j] === "\t") j++;
  return j;
}

/** Past spaces, tabs and one line end at most. */
export function pastLineEnd(s: string, i: number): number {
  const j = pastBlanks(s, i);
  return s[j] === "\n" ? pastBlanks(s, j + 1) : j;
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

/** A target at `from`, in either way of writing one: what it is, and its end. */
export function readTarget(s: string, from: number): { url: string; end: number } | null {
  const angle = s[from] === "<";
  const end = angle ? angleTarget(s, from) : plainTarget(s, from);
  if (end === -1) return null;
  return { url: unescapeString(angle ? s.slice(from + 1, end - 1) : s.slice(from, end)), end };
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
    if (c === "\n" && s[pastBlanks(s, i + 1)] === "\n") return -1;
    i++;
  }
  return -1;
}

/** A title as read, from its mark at `start` to past the mark that closes it; null for an empty one. */
export const titleText = (s: string, start: number, end: number): string | null =>
  unescapeString(s.slice(start + 1, end - 1)) || null;

export interface Target {
  url: string;
  title: string | null;
  /** Past the closing parenthesis. */
  end: number;
}

/** Parse `(target "title")` at `open`. */
export function matchTarget(s: string, open: number): Target | null {
  if (s[open] !== "(") return null;
  const from = pastLineEnd(s, open + 1);
  if (s[from] === ")") return { url: "", title: null, end: from + 1 };
  const dest = readTarget(s, from);
  if (!dest) return null;
  const { url, end: destEnd } = dest;
  const after = pastLineEnd(s, destEnd);
  if (s[after] === ")") return { url, title: null, end: after + 1 };
  if (after === destEnd || !/["'(]/.test(s[after] ?? "")) return null;
  const titleEnd = matchTitle(s, after);
  if (titleEnd === -1) return null;
  const close = pastLineEnd(s, titleEnd);
  return s[close] === ")" ? { url, title: titleText(s, after, titleEnd), end: close + 1 } : null;
}
