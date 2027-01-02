/**
 * Where a click on a laid-out page lands in the editor (pmd-render page-layout
 * plan, PR 3). Pure: the pages worker runs it beside the layout.
 *
 * The layout record (LAYOUT 10.1) says, for every run of words, which block of
 * the body it belongs to (`block <line>`, the line the block starts on) and
 * where its words stand (`text <baseline> <x> <word> …`). This module keeps
 * the numbers alone — never the words — as one row per run, and maps each
 * block line to the editor's position of that block: its top-level index,
 * then the list-item and child indices inside it. A `.pmd` body loads one
 * block per body block (`loadPmd`; its images stay raw runs, so no paragraph
 * splits), and `kinds` lets the editor check that its own blocks still match
 * before it trusts a path.
 */
import type { RootContent } from "mdast";
import { MAX_DEPTH } from "./block-parse.js";
import { type PmdBlock, parseBody } from "./blocks.js";
import type { PmdContainer } from "./container.js";

/** Most rows kept for one page; rows past it are dropped, and clicks there do nothing. */
export const MAX_ROWS_PER_PAGE = 20_000;

/**
 * One run of words: its baseline and the left ends of its first and last
 * word, in layout units (1/1000 pt, LAYOUT 2), and the index of its block's
 * path in `BodyPaths.paths` (-1: no block of the editor).
 */
export type HitRow = [baseline: number, firstX: number, lastX: number, path: number];

const INT = /^-?(0|[1-9][0-9]*)$/;

/**
 * The rows of every page in `record`, with each run's block line (0 for none).
 * A malformed number ends the read: rows found so far are kept, and nothing
 * is guessed.
 */
export function readRows(record: string): HitRow[][] {
  const pages: HitRow[][] = [];
  let page: HitRow[] | null = null;
  let line = 0;
  for (const rec of record.split("\n")) {
    const sp = rec.indexOf(" ");
    const name = sp === -1 ? rec : rec.slice(0, sp);
    if (name === "page") {
      page = [];
      pages.push(page);
      line = 0;
      continue;
    }
    if (!page) continue;
    if (name === "block" || name === "marker") {
      const v = rec.split(" ")[1] ?? "";
      if (!INT.test(v)) return pages;
      line = Number(v);
      continue;
    }
    if (name !== "text" || line === 0 || page.length >= MAX_ROWS_PER_PAGE) continue;
    const row = textRow(rec, line);
    if (!row) return pages;
    page.push(row);
  }
  return pages;
}

/** `text <baseline> (<x> <word>)+` as a row, or null when a number is malformed. */
function textRow(rec: string, line: number): HitRow | null {
  const parts = rec.split(" ");
  if (parts.length < 4 || !INT.test(parts[1]) || !INT.test(parts[2])) return null;
  // The last word's x: the last number at an x position (words hold no space).
  let last = Number(parts[2]);
  for (let k = parts.length % 2 === 0 ? parts.length - 2 : parts.length - 3; k > 2; k -= 2) {
    if (INT.test(parts[k])) {
      last = Number(parts[k]);
      break;
    }
  }
  return [Number(parts[1]), Number(parts[2]), last, line];
}

export interface BodyPaths {
  /** Each block's start line, ascending; `paths[k]` is the block starting at `starts[k]`. */
  starts: number[];
  paths: number[][];
  /** The editor's top-level block kinds this body loads as, for the client to compare. */
  kinds: string[];
  /** Each top-level block's heading depth, 0 when it is not a heading (the run matcher's check). */
  levels: number[];
  /**
   * Each list, item and quote's children, by the container's path key
   * (`"3.0"`): their kinds and heading depths, as `kinds` and `levels` are for
   * the top level (lists-and-quotes plan Rev 3). Empty past `MAX_INNER_KINDS`
   * children in all, so nothing nested is mapped (fail closed).
   */
  inner: [key: string, kinds: string[], levels: number[]][];
}

/** The most nested children `BodyPaths.inner` describes for one body. */
export const MAX_INNER_KINDS = 100_000;

/** A nested block's kind: an item is a `listItem`, anything else as at the top level. */
function innerKind(b: PmdBlock): string {
  return kindOf(b.node as RootContent);
}

function levelOf(b: PmdBlock): number {
  const node = b.node as RootContent;
  return node.type === "heading" ? node.depth : 0;
}

/** The editor's name for a top-level block's kind, or "?" (matches any) where the mapping is not one to one. */
function kindOf(node: RootContent): string {
  switch (node.type) {
    case "paragraph":
    case "heading":
    case "blockquote":
      return node.type;
    case "list":
      return node.ordered ? "orderedList" : "bulletList";
    case "code":
      return "codeBlock";
    case "html":
      return "paragraph"; // a raw block is a paragraph of raw source
    case "thematicBreak":
      return "horizontalRule";
    default:
      return "?";
  }
}

/** Every block of `body` by its start line, with its place in the editor. */
export function bodyPaths(body: string): BodyPaths {
  const entries: { start: number; path: number[] }[] = [];
  const kinds: string[] = [];
  const levels: number[] = [];
  const inner: BodyPaths["inner"] = [];
  let innerCount = 0;
  const describe = (path: number[], kids: string[], depths: number[]) => {
    innerCount += kids.length;
    inner.push([path.join("."), kids, depths]);
  };
  const visit = (blocks: PmdBlock[], prefix: number[]) => {
    if (prefix.length >= MAX_DEPTH) return;
    blocks.forEach((b, k) => {
      const path = [...prefix, k];
      entries.push({ start: b.lines[0]?.abs ?? 0, path });
      if (b.kind === "quote") {
        if (path.length < MAX_DEPTH)
          describe(path, b.children.map(innerKind), b.children.map(levelOf));
        visit(b.children, path);
      } else if (b.kind === "list") {
        // At the cap the list is one leaf: nothing below it is walked (PR 3027
        // review 10, finding 6).
        if (path.length < MAX_DEPTH)
          describe(
            path,
            b.items.map(() => "listItem"),
            b.items.map(() => 0),
          );
        if (path.length < MAX_DEPTH)
          b.items.forEach((it, j) => {
            const item = [...path, j];
            entries.push({ start: it.lines[0]?.abs ?? 0, path: item });
            if (item.length < MAX_DEPTH)
              describe(item, it.children.map(innerKind), it.children.map(levelOf));
            visit(it.children, item);
          });
      }
    });
  };
  const top = parseBody(body).blocks;
  visit(top, []);
  for (const b of top) {
    const node = b.node as RootContent;
    kinds.push(kindOf(node));
    levels.push(node.type === "heading" ? node.depth : 0);
  }
  // Stable: at one start line the deepest block (pushed last) wins.
  const order = entries
    .map((_, i) => i)
    .sort((a, b) => entries[a].start - entries[b].start || a - b);
  return {
    starts: order.map((i) => entries[i].start),
    paths: order.map((i) => entries[i].path),
    kinds,
    levels,
    inner: innerCount > MAX_INNER_KINDS ? [] : inner,
  };
}

/** The index of the block a body line belongs to: the last that starts at or before it. */
export function pathAt(paths: BodyPaths, line: number): number {
  let lo = 0;
  let hi = paths.starts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (paths.starts[mid] <= line) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * The path of the block holding line `line` of the file `c` (from 1, as the
 * engine reports a problem), or null when that line is not in the body: a
 * margin's text, a style or the metadata has no block to show.
 */
export function pathOfFileLine(c: PmdContainer, paths: BodyPaths, line: number): number[] | null {
  let marker = 1;
  for (const s of c.sections) {
    marker++;
    if (s.name === "body") {
      const inBody = line - marker;
      if (inBody < 1 || inBody > s.lines.length) return null;
      const at = pathAt(paths, inBody);
      return at < 0 ? null : paths.paths[at];
    }
    marker += s.lines.length;
  }
  return null;
}

/** Every page's rows with block lines replaced by path indices. */
export function pageHits(record: string, paths: BodyPaths): HitRow[][] {
  return readRows(record).map((rows) =>
    rows.map(([b, x0, x1, line]) => [b, x0, x1, pathAt(paths, line)] as HitRow),
  );
}

/** Each page's first and last body block, as paths into the editor (null: none on that page). */
export interface PageRanges {
  starts: (number[] | null)[];
  ends: (number[] | null)[];
}

/** Document order of two block paths: negative when `a` comes first. */
export function comparePaths(a: readonly number[], b: readonly number[]): number {
  for (let k = 0; k < Math.min(a.length, b.length); k++) {
    if (a[k] !== b[k]) return a[k] - b[k];
  }
  return a.length - b.length;
}

function isPrefix(a: readonly number[], b: readonly number[]): boolean {
  return a.length <= b.length && a.every((v, k) => v === b[k]);
}

/** Document order, where a container and a block inside it count as the same place. */
function ordered(a: readonly number[], b: readonly number[]): number {
  return isPrefix(a, b) || isPrefix(b, a) ? 0 : comparePaths(a, b);
}

/**
 * The first and last block each page names (Pages tab, pmd-render pages-tab
 * plan item 5). Read from the `block`/`marker` lines rather than the text
 * rows: a block running onto a page repeats its `block` line there, an image
 * page has a block line and no text, and running heads, repeated table
 * headers and bullets written before their block carry line 0, which is
 * skipped. Padded to `pages`. Null when the record is malformed or the
 * blocks do not rise in document order from page to page, so the client
 * gets no map rather than a wrong one.
 */
export function pageRanges(record: string, paths: BodyPaths, pages: number): PageRanges | null {
  const read = readPageBlocks(record, paths);
  if (!read || read.starts.length > pages) return null;
  const { starts, ends } = read;
  while (starts.length < pages) {
    starts.push(null);
    ends.push(null);
  }
  return inOrder(read) ? read : null;
}

/** Each page's first and last named block, as the record lists them. */
function readPageBlocks(record: string, paths: BodyPaths): PageRanges | null {
  const starts: (number[] | null)[] = [];
  const ends: (number[] | null)[] = [];
  let at = -1;
  for (const rec of record.split("\n")) {
    const sp = rec.indexOf(" ");
    const name = sp === -1 ? rec : rec.slice(0, sp);
    if (name === "page") {
      at++;
      starts.push(null);
      ends.push(null);
      continue;
    }
    if (at < 0 || (name !== "block" && name !== "marker")) continue;
    const v = rec.split(" ")[1] ?? "";
    if (!INT.test(v)) return null;
    const k = Number(v) === 0 ? -1 : pathAt(paths, Number(v));
    if (k < 0) continue;
    const path = paths.paths[k];
    // A continuation names its container again before the child it resumes:
    // the page starts at the deepest block of that opening run.
    const first = starts[at];
    if (!first || (first === ends[at] && isPrefix(first, path))) starts[at] = path;
    ends[at] = path;
  }
  return { starts, ends };
}

/** Each page's blocks run forward, and no page starts before the last one ended. */
function inOrder({ starts, ends }: PageRanges): boolean {
  let prev: number[] | null = null;
  for (let p = 0; p < starts.length; p++) {
    const s = starts[p];
    const e = ends[p];
    if (!s || !e) continue;
    if ((prev && ordered(prev, s) > 0) || ordered(e, s) < 0) return false;
    prev = e;
  }
  return true;
}
