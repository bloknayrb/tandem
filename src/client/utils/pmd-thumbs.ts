import type { Node as PmNode } from "@tiptap/pm/model";
import { type BlockTree, blockMap, type PmdPages, pathPosition } from "./pmd-pages.js";

/**
 * Pure helpers for the left rail's Pages tab (pmd-render pages-tab plan,
 * items 6 and 7): where each page starts and ends in the editor, which page
 * the text view's top is on, and each page's first heading for long files.
 */

export interface PageSpans {
  /** Editor position just inside each page's first block (null: none). */
  starts: (number | null)[];
  /** Editor position just inside each page's last block (null: none). */
  ends: (number | null)[];
}

/**
 * Each page's span in the editor, or null when the layout's blocks don't
 * match the editor's (an edit not laid out yet, a reshaped document).
 */
export function pageSpans(doc: BlockTree, pages: PmdPages): PageSpans | null {
  const map = pages.hits && pages.ranges ? blockMap(doc, pages.kinds) : null;
  if (!map || !pages.ranges) return null;
  const at = (p: number[] | null) => (p ? pathPosition(doc, p, map) : null);
  return { starts: pages.ranges.starts.map(at), ends: pages.ranges.ends.map(at) };
}

/**
 * The page holding editor position `top`: the last page that starts at or
 * before it. A page with no block of its own is skipped. A block that runs
 * on from one page to the next starts both, and the editor cannot see where
 * inside it the page turns, so at that block's own start it is the page the
 * block began on, and past it the later page.
 */
export function pageAt(spans: PageSpans, top: number): number {
  let found = -1;
  let prev = -1;
  for (let n = 0; n < spans.starts.length; n++) {
    const start = spans.starts[n];
    if (start === null || start === undefined) continue;
    if (start > top) break;
    const runsOn = prev >= 0 && (spans.starts[prev] === start || spans.ends[prev] === start);
    // Several pages starting inside the same block: the first of them.
    if (!(runsOn && (start === top || spans.starts[prev] === start))) found = n;
    prev = n;
  }
  if (found >= 0) return found;
  return Math.max(
    0,
    spans.starts.findIndex((s) => s !== null && s !== undefined),
  );
}

/**
 * Where a press on page `n` puts the caret in the text: its first block, or
 * the nearest earlier page's when it starts none (an image page, a page that
 * only continues a block).
 */
export function caretFor(spans: PageSpans, n: number): number | null {
  for (let i = Math.min(n, spans.starts.length - 1); i >= 0; i--) {
    const start = spans.starts[i];
    if (start !== null && start !== undefined) return start;
  }
  return null;
}

/**
 * Where the block that position `pos` starts is after an edit. Compares the
 * two documents instead of mapping through the edit's steps, because an edit
 * from another tab or from Claude arrives as a replacement of everything.
 */
export function followBlock(before: PmNode, after: PmNode, pos: number): number {
  const from = before.content.findDiffStart(after.content);
  const to = before.content.findDiffEnd(after.content);
  if (from === null || to === null || pos < from) return pos;
  const moved = pos >= to.a ? pos + to.b - to.a : Math.min(pos, to.b);
  // Text typed at the block's start belongs to it, so back to that start.
  return blockStart(after, moved);
}

/** Just inside the innermost block around `pos`; `pos` itself between blocks. */
function blockStart(doc: PmNode, pos: number): number {
  const at = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  return at.depth > 0 ? at.start() : at.pos;
}

/** The page the block around position `pos` begins on. */
export function blockPage(spans: PageSpans, doc: PmNode, pos: number): number {
  return pageAt(spans, blockStart(doc, pos));
}

/** A heading's text and position, as the editor holds them. */
export interface HeadingAt {
  pos: number;
  text: string;
}

/** Each page's first heading, for the long-file list (empty: none on that page). */
export function firstHeadings(spans: PageSpans, headings: readonly HeadingAt[]): string[] {
  const out: string[] = [];
  let h = 0;
  for (let n = 0; n < spans.starts.length; n++) {
    const start = spans.starts[n];
    const end = spans.ends[n];
    out.push("");
    if (start === null || start === undefined || end === null || end === undefined) continue;
    while (h < headings.length && headings[h].pos < start - 1) h++;
    const head = headings[h];
    if (head && head.pos <= end) out[n] = head.text;
  }
  return out;
}
