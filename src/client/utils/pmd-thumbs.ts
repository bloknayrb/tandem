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
 * The page holding editor position `top`: the first page whose last block
 * starts at or after it. A page with no blocks of its own is skipped; past
 * the last block it is the last page.
 */
export function pageAt(spans: PageSpans, top: number): number {
  let last = 0;
  for (let n = 0; n < spans.ends.length; n++) {
    const end = spans.ends[n];
    if (end === null || end === undefined) continue;
    last = n;
    if (end >= top) return n;
  }
  return last;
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
