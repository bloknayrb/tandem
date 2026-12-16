/**
 * PMD inline parser (SPEC 3.3), written by hand because micromark cannot be
 * configured into PMD's rules: PMD has no entities, no `_` emphasis, no
 * autolinks, no HTML, no link titles, and decides whether a `*` run opens or
 * closes by whitespace alone (CommonMark also looks at punctuation).
 *
 * Output is mdast phrasing content in the shapes `mdastToYDoc` takes. Images
 * and inline directives become `html` nodes holding their exact source, which
 * Tandem stores as a raw run (ADR-042) and writes back byte for byte.
 *
 * Alongside the nodes it computes the passage text SPEC 2.4 defines for
 * comment quotes: markup removed, whitespace collapsed, a hard break as U+000A
 * and an image, form field or page reference as U+FFFC.
 *
 * Linear apart from bracket matching, which is bounded by nesting depth 32
 * (SPEC 5) and by the line it scans.
 */
import type { PhrasingContent } from "mdast";
import { parseAttrBlock } from "./attrs.js";

export const OBJECT_CHAR = "￼";
const HARD_BREAK_SENTINEL = "\u0000";
const MAX_NESTING = 32;
const OBJECT_DIRECTIVES = new Set(["field", "check", "choice", "page"]);
const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const DIRECTIVE_NAME = /^[a-z][a-z0-9-]*/;

interface Delim {
  kind: "delim";
  count: number;
  orig: number;
  canOpen: boolean;
  canClose: boolean;
}
interface Leaf {
  kind: "node";
  node: PhrasingContent;
  text: string;
}
type Item = Delim | Leaf;

export interface InlineResult {
  nodes: PhrasingContent[];
  /** SPEC 2.4 passage text, already normalized. */
  text: string;
}

function isWs(c: string | undefined): boolean {
  return c === undefined || /\s/.test(c);
}

function textLeaf(value: string): Leaf {
  return { kind: "node", node: { type: "text", value }, text: value };
}

/** End of a backtick run starting at i. */
function runEnd(s: string, i: number, ch: string): number {
  let j = i;
  while (s[j] === ch) j++;
  return j;
}

/** Find a closing backtick run of exactly n backticks after `from`. */
/**
 * Start positions of every backtick run, by run length, built once per string
 * for the duration of one `parseInlines` call (which clears it). Without it
 * each unmatched run rescanned the rest of the input, which a paragraph of
 * runs of growing length made quadratic. It holds every string parsed in the
 * call, outer paragraph and link or directive text alike, so returning to the
 * outer string after an inner one costs nothing.
 */
const runCache = new Map<string, Map<number, number[]>>();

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
function findCodeClose(s: string, from: number, n: number): number {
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

/**
 * Index of the `]` matching the `[` at `open`, skipping escapes and code
 * spans; -1 if none, or if brackets nest past the limit.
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
    if (c === "[") depth++;
    if (c === "]") depth--;
    if (depth > MAX_NESTING) return -1;
    if (depth === 0) return i;
    i++;
  }
  return -1;
}

/** Parse `(target)` at `open`: no whitespace, balanced parens ≤ 8 deep. */
export function matchTarget(s: string, open: number): { url: string; end: number } | null {
  if (s[open] !== "(") return null;
  let depth = 1;
  let url = "";
  let i = open + 1;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && ASCII_PUNCT.test(s[i + 1] ?? "")) {
      url += s[i + 1];
      i += 2;
      continue;
    }
    if (/\s/.test(c)) return null;
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (depth > 9) return null;
    if (depth === 0) return url.length > 0 ? { url, end: i + 1 } : null;
    url += c;
    i++;
  }
  return null;
}

interface Scan {
  s: string;
  i: number;
  items: Item[];
  buf: string;
  depth: number;
}

function flush(st: Scan): void {
  // Spaces before a soft break are dropped here, once, rather than at each
  // break: trimming the buffer per line made a paragraph quadratic.
  if (st.buf.length > 0) st.items.push(textLeaf(st.buf.replace(/[ \t]+\n/g, "\n")));
  st.buf = "";
}

function push(st: Scan, leaf: Leaf): void {
  flush(st);
  st.items.push(leaf);
}

function scanBackslash(st: Scan): void {
  const next = st.s[st.i + 1];
  if (next === "\n") {
    st.buf = st.buf.replace(/[ \t]+$/, "");
    push(st, { kind: "node", node: { type: "break" }, text: HARD_BREAK_SENTINEL });
    st.i += 2;
    while (st.s[st.i] === " " || st.s[st.i] === "\t") st.i++;
    return;
  }
  if (next !== undefined && ASCII_PUNCT.test(next)) {
    st.buf += next;
    st.i += 2;
    return;
  }
  st.buf += "\\";
  st.i++;
}

function scanBacktick(st: Scan): void {
  const e = runEnd(st.s, st.i, "`");
  const n = e - st.i;
  const close = findCodeClose(st.s, e, n);
  if (close === -1) {
    st.buf += st.s.slice(st.i, e);
    st.i = e;
    return;
  }
  const value = st.s.slice(e, close).replace(/\n/g, " ");
  push(st, { kind: "node", node: { type: "inlineCode", value }, text: value });
  st.i = close + n;
}

function scanStar(st: Scan): void {
  const e = runEnd(st.s, st.i, "*");
  const before = st.i === 0 ? undefined : st.s[st.i - 1];
  const after = st.s[e];
  flush(st);
  st.items.push({
    kind: "delim",
    count: e - st.i,
    orig: e - st.i,
    canOpen: !isWs(after),
    canClose: !isWs(before),
  });
  st.i = e;
}

function scanImage(st: Scan): boolean {
  const close = matchBracket(st.s, st.i + 1);
  if (close === -1) return false;
  const target = matchTarget(st.s, close + 1);
  if (!target) return false;
  const value = st.s.slice(st.i, target.end);
  push(st, { kind: "node", node: { type: "html", value }, text: OBJECT_CHAR });
  st.i = target.end;
  return true;
}

function scanLink(st: Scan): boolean {
  const close = matchBracket(st.s, st.i);
  if (close === -1) return false;
  const target = matchTarget(st.s, close + 1);
  if (!target) return false;
  const inner = parseInlinesAt(st.s.slice(st.i + 1, close), st.depth + 1);
  push(st, {
    kind: "node",
    node: { type: "link", url: target.url, title: null, children: inner.nodes as never },
    text: inner.rawText,
  });
  st.i = target.end;
  return true;
}

function directiveStartsHere(s: string, i: number): boolean {
  const prev = i === 0 ? "" : s[i - 1];
  return !/[A-Za-z0-9:]/.test(prev);
}

/** Try `:name[content]{attrs}`, `:name[content]` or `:name{attrs}` at st.i. */
function scanDirective(st: Scan): boolean {
  const s = st.s;
  if (!directiveStartsHere(s, st.i)) return false;
  const m = DIRECTIVE_NAME.exec(s.slice(st.i + 1, st.i + 65));
  if (!m) return false;
  const name = m[0];
  let j = st.i + 1 + name.length;
  let content: string | null = null;
  if (s[j] === "[") {
    const close = matchBracket(s, j);
    if (close === -1) return false;
    content = s.slice(j + 1, close);
    j = close + 1;
  }
  const attrs = s[j] === "{" ? parseAttrBlock(s, j) : null;
  if (attrs) j = attrs.end;
  if (content === null && !attrs) return false;
  const value = s.slice(st.i, j);
  const text = OBJECT_DIRECTIVES.has(name)
    ? OBJECT_CHAR
    : content !== null
      ? parseInlinesAt(content, st.depth + 1).rawText
      : "";
  push(st, { kind: "node", node: { type: "html", value }, text });
  st.i = j;
  return true;
}

function scanSoftBreak(st: Scan): void {
  st.buf += "\n";
  st.i++;
  while (st.s[st.i] === " " || st.s[st.i] === "\t") st.i++;
}

function tryConstruct(st: Scan, c: string): boolean {
  if (st.depth >= MAX_NESTING) return false;
  if (c === "!" && st.s[st.i + 1] === "[") return scanImage(st);
  if (c === "[") return scanLink(st);
  if (c === ":") return scanDirective(st);
  return false;
}

function scanOne(st: Scan): void {
  const c = st.s[st.i];
  if (c === "\\") return scanBackslash(st);
  if (c === "`") return scanBacktick(st);
  if (c === "*") return scanStar(st);
  if (c === "\n") return scanSoftBreak(st);
  if (tryConstruct(st, c)) return;
  st.buf += c;
  st.i++;
}

// -- Emphasis: CommonMark's delimiter algorithm, PMD's flanking rule --------

function ruleOfThreeBlocks(opener: Delim, closer: Delim): boolean {
  if (!(opener.canClose || closer.canOpen)) return false;
  if ((opener.orig + closer.orig) % 3 !== 0) return false;
  return !(opener.orig % 3 === 0 && closer.orig % 3 === 0);
}

/**
 * Lowest index worth searching for an opener, per closer kind (its length
 * mod 3 and whether it can open, which is all the rule of three reads). A
 * failed search raises it, as CommonMark's openers_bottom does, so a run of
 * closers with no opener is linear rather than quadratic.
 */
type Floors = Map<string, number>;

function floorKey(closer: Delim): string {
  return `${closer.orig % 3}|${closer.canOpen}`;
}

function findOpener(items: Item[], closerIdx: number, floors: Floors): number {
  const closer = items[closerIdx] as Delim;
  const floor = floors.get(floorKey(closer)) ?? 0;
  for (let k = closerIdx - 1; k >= floor; k--) {
    const it = items[k];
    if (it.kind !== "delim" || !it.canOpen || it.count === 0) continue;
    if (ruleOfThreeBlocks(it, closer)) continue;
    return k;
  }
  floors.set(floorKey(closer), closerIdx);
  return -1;
}

/** Keep floors valid after `wrap` replaced items o+1..c-1 with one leaf. */
function shiftFloors(floors: Floors, o: number, c: number): void {
  for (const [key, f] of floors) {
    if (f > c) floors.set(key, f - (c - o - 2));
    else if (f > o) floors.set(key, o);
  }
}

function delimToText(d: Delim): Leaf {
  return textLeaf("*".repeat(d.count));
}

/** Wrap items (o, c) exclusive into one emphasis/strong; returns new closer index. */
function wrap(items: Item[], o: number, c: number): number {
  const opener = items[o] as Delim;
  const closer = items[c] as Delim;
  const use = opener.count >= 2 && closer.count >= 2 ? 2 : 1;
  const inner = items.slice(o + 1, c).map((it) => (it.kind === "delim" ? delimToText(it) : it));
  const children = inner.map((it) => it.node);
  const node: PhrasingContent =
    use === 2
      ? { type: "strong", children: children as never }
      : { type: "emphasis", children: children as never };
  const leaf: Leaf = { kind: "node", node, text: inner.map((it) => it.text).join("") };
  opener.count -= use;
  closer.count -= use;
  items.splice(o + 1, c - o - 1, leaf);
  return o + 2;
}

function processEmphasis(items: Item[]): void {
  const floors: Floors = new Map();
  let c = 0;
  while (c < items.length) {
    const it = items[c];
    if (it.kind !== "delim" || !it.canClose || it.count === 0) {
      c++;
      continue;
    }
    const o = findOpener(items, c, floors);
    if (o === -1) {
      c++;
      continue;
    }
    shiftFloors(floors, o, c);
    c = wrap(items, o, c);
  }
}

function mergeText(items: Leaf[]): Leaf[] {
  const out: Leaf[] = [];
  for (const it of items) {
    const prev = out[out.length - 1];
    if (prev && prev.node.type === "text" && it.node.type === "text") {
      out[out.length - 1] = textLeaf(prev.node.value + it.node.value);
    } else {
      out.push(it);
    }
  }
  return out;
}

/** SPEC 2.4 text normalization: collapse whitespace, hard break → U+000A. */
export function normalizePassageText(raw: string): string {
  return raw
    .replace(/[ \t\n]+/g, " ")
    .replace(/ ?\u0000 ?/g, HARD_BREAK_SENTINEL)
    .trim()
    .replace(/\u0000/g, "\n");
}

interface RawInlineResult {
  nodes: PhrasingContent[];
  rawText: string;
}

function parseInlinesAt(s: string, depth: number): RawInlineResult {
  const st: Scan = { s, i: 0, items: [], buf: "", depth };
  while (st.i < s.length) scanOne(st);
  flush(st);
  processEmphasis(st.items);
  const leaves = mergeText(
    st.items
      .map((it) => (it.kind === "delim" ? (it.count > 0 ? delimToText(it) : null) : it))
      .filter((it): it is Leaf => it !== null),
  );
  return { nodes: leaves.map((l) => l.node), rawText: leaves.map((l) => l.text).join("") };
}

/** Parse a run of PMD inline source (lines joined by `\n`). */
export function parseInlines(source: string): InlineResult {
  runCache.clear();
  try {
    const r = parseInlinesAt(source, 0);
    return { nodes: r.nodes, text: normalizePassageText(r.rawText) };
  } finally {
    runCache.clear();
  }
}
