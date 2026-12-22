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

/** Most rows kept for one page; a page past it gets none, and clicks there do nothing. */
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
  const visit = (blocks: PmdBlock[], prefix: number[]) => {
    if (prefix.length >= MAX_DEPTH) return;
    blocks.forEach((b, k) => {
      const path = [...prefix, k];
      entries.push({ start: b.lines[0]?.abs ?? 0, path });
      if (b.kind === "quote") visit(b.children, path);
      else if (b.kind === "list") {
        b.items.forEach((it, j) => {
          const item = [...path, j];
          entries.push({ start: it.lines[0]?.abs ?? 0, path: item });
          visit(it.children, item);
        });
      }
    });
  };
  const top = parseBody(body).blocks;
  visit(top, []);
  for (const b of top) kinds.push(kindOf(b.node as RootContent));
  // Stable: at one start line the deepest block (pushed last) wins.
  const order = entries
    .map((_, i) => i)
    .sort((a, b) => entries[a].start - entries[b].start || a - b);
  return {
    starts: order.map((i) => entries[i].start),
    paths: order.map((i) => entries[i].path),
    kinds,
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

/** Every page's rows with block lines replaced by path indices. */
export function pageHits(record: string, paths: BodyPaths): HitRow[][] {
  return readRows(record).map((rows) =>
    rows.map(([b, x0, x1, line]) => [b, x0, x1, pathAt(paths, line)] as HitRow),
  );
}
