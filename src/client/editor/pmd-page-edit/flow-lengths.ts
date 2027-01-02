/**
 * Where a paired block's text goes once it flows the browser's way (faults 1
 * and 2 of the 01-01 findings; plan R10, R11, R18, R21): its column, its first
 * line's indent and its line pitch, worked out when the pass measures it and
 * written to its page's sheet (`page-sheet.ts`), so the keystroke that unpairs
 * it writes none. Without them, typed text sat at the page's left edge and
 * under the block before, over a collapsed list's drawing.
 *
 * Pure: the pass hands in the record's lines and the right end it read of
 * each line's last word.
 */
import { CONTAINER_ELEMENTS } from "../../../shared/pmd/containers.js";
import type { FlowBox } from "../../../shared/pmd/page-css.js";
import { type ModelBlock, PX_PER_PT } from "../../../shared/pmd/page-model.js";

export type FlowLengths = FlowBox;

/** What a flow width allows past the widest line read, so it can't wrap early. */
const SLACK = 1;
/** A one-line block's line pitch, in its size: the editor's own is not known while it is paired. */
const ONE_LINE_PITCH = 1.2;

/** A column a measured block shows on its page, in CSS px from the page's left. */
export interface FlowColumn {
  page: number;
  left: number;
  right: number;
  /** A list item's or quote's: its left is the item's text, not the column's. */
  nested?: true;
}

/** How far a line may stand outside a column and still be in it. */
const IN_COLUMN = 2;

/**
 * How many of the block's lines are in line 0's column: up to the first
 * that goes back up the page, or onto another (the next column or page).
 */
function segmentOf(model: ModelBlock): number {
  const lines = model.lines;
  let n = 1;
  while (
    n < lines.length &&
    lines[n].page === lines[n - 1].page &&
    lines[n].baseline > lines[n - 1].baseline
  )
    n++;
  return n;
}

/** Line 0's column as a block of two lines or more in it shows it; null for one. */
export function columnOf(
  model: ModelBlock,
  rights: readonly number[],
  nested = false,
): FlowColumn | null {
  const n = segmentOf(model);
  if (n < 2 || rights.length !== model.lines.length) return null;
  const lines = model.lines.slice(0, n);
  return {
    page: lines[0].page,
    left: Math.min(...lines.slice(1).map((l) => l.words[0].x)),
    right: Math.max(...rights.slice(0, n)),
    ...(nested ? { nested: true as const } : {}),
  };
}

/**
 * A block's flow lengths. `rights` is each line's last word's right end as
 * read; `bodyLeft` the smallest line start of the layout's paired lines (the
 * body's left margin, taken as the right one too for a one-line block);
 * `centred` a block the editor centres (a figure's caption); `columns` the
 * columns other measured blocks show (`columnOf`), for a one-line block in a
 * layout of several. Only line 0's column counts: a block's box can't span two.
 * `nested`: a list item's or quote's leaf, whose own text is its column's left
 * (right of its marker), never the wider column it sits in (plan L2b, item 10).
 */
export function flowLengths(
  model: ModelBlock,
  rights: readonly number[],
  bodyLeft: number,
  pageWidth: number,
  centred: boolean,
  columns: readonly FlowColumn[] = [],
  nested = false,
  gap: number | null = null,
): FlowLengths | null {
  const lines = model.lines;
  const first = lines[0]?.words[0];
  if (!first || rights.length !== lines.length || !rights.every(Number.isFinite)) return null;
  const x0 = first.x;
  const [from, right] = spanOf(model, rights, centred, columns, bodyLeft, pageWidth, nested);
  const left = Math.max(0, from);
  const width = Math.min(right - left + SLACK, pageWidth - left);
  if (!(width > 0)) return null;
  const size = (model.runs[first.run]?.size ?? 0) * PX_PER_PT;
  if (!(size > 0)) return null;
  const lineHeight = pitchOf(model) ?? size * ONE_LINE_PITCH;
  const lift = Math.max(0, (lineHeight - 0.5 * size) / 2);
  return {
    left,
    width,
    indent: centred ? 0 : x0 - left,
    lineHeight,
    // A paired line box is 0.5 of the run's size high; the baseline sits
    // half the extra height lower in a taller one, whatever the face.
    lift,
    // From this block's last baseline, the next line comes `gap` lower (the
    // same kind's next block, or one pitch): below its paired line box's
    // half, the typed block's own half line box, at the same face's middle.
    drop: Math.max(0, (gap ?? lineHeight) - lift - 0.5 * size),
  };
}

/**
 * Line 0's column, left and right: from its own lines, or for one line, the
 * column it is in (from its own start when nested).
 */
function spanOf(
  model: ModelBlock,
  rights: readonly number[],
  centred: boolean,
  columns: readonly FlowColumn[],
  bodyLeft: number,
  pageWidth: number,
  nested: boolean,
): [number, number] {
  const lines = model.lines;
  const n = segmentOf(model);
  if (n >= 2) {
    // A centred line 0 may be the widest: the column holds it too.
    const starts = lines.slice(centred ? 0 : 1, n).map((l) => l.words[0].x);
    return [Math.min(...starts), Math.max(...rights.slice(0, n))];
  }
  const x0 = lines[0].words[0].x;
  // A top-level line never takes a list item's column, indented by its
  // marker: a centred caption would move right by half of it (PR 3027
  // review 11, finding 1).
  const col = oneLineColumn(
    lines[0].page,
    x0,
    rights[0],
    nested ? columns : columns.filter((c) => !c.nested),
  );
  const right = col ? Math.max(col.right, rights[0]) : Math.max(rights[0], pageWidth - bodyLeft);
  // Nested, the item's own left; a centred line keeps the column's, so the
  // browser centres it in the box the page centred it in (review 3, finding 3).
  if (nested && !centred) return [x0, right];
  return [col ? Math.min(col.left, x0) : Math.min(bodyLeft, x0), right];
}

/**
 * The narrowest column on `page` that holds a one-line block's line; null
 * when none does, and the body's column is taken (a single-column page, or a
 * column no block of two lines shows: a stated residual).
 */
function oneLineColumn(
  page: number,
  x0: number,
  right: number,
  columns: readonly FlowColumn[],
): FlowColumn | null {
  let best: FlowColumn | null = null;
  for (const c of columns) {
    if (c.page !== page || x0 < c.left - IN_COLUMN || right > c.right + IN_COLUMN) continue;
    if (!best || c.right - c.left < best.right - best.left) best = c;
  }
  return best;
}

/** The median distance between consecutive baselines on one page; null under two lines. */
export function pitchOf(model: ModelBlock): number | null {
  const steps: number[] = [];
  for (let i = 1; i < model.lines.length; i++) {
    const a = model.lines[i - 1];
    const b = model.lines[i];
    if (a.page === b.page && b.baseline > a.baseline) steps.push(b.baseline - a.baseline);
  }
  if (steps.length === 0) return null;
  steps.sort((p, q) => p - q);
  const mid = steps.length >> 1;
  return steps.length % 2 ? steps[mid] : (steps[mid - 1] + steps[mid]) / 2;
}

/** The smallest line start of the blocks' lines: the body's left margin. */
export function bodyLeftOf(models: readonly ModelBlock[]): number {
  let left = Number.POSITIVE_INFINITY;
  for (const m of models) for (const l of m.lines) left = Math.min(left, l.words[0]?.x ?? left);
  return Number.isFinite(left) ? left : 0;
}

/**
 * Whether the editor aligns this block other than left, so line 0 gets no
 * indent: a figure's caption (`.pmd-in.pmd-box-figure`, the one `text-align`
 * rule editor.css has for a top-level textblock; a test pins that list), or a
 * block's own alignment attribute.
 */
export function centredBlock(el: Node | null | undefined): boolean {
  if (!(el instanceof Element)) return false;
  if (el.classList.contains("pmd-in") && el.classList.contains("pmd-box-figure")) return true;
  const own = el instanceof HTMLElement ? el.style.textAlign : "";
  return own !== "" && own !== "left" && own !== "start" && own !== "justify";
}

const CONTAINER_TAG_SET: ReadonlySet<string> = new Set(Object.values(CONTAINER_ELEMENTS));

/** A leaf inside a list, item or quote: its element's parent is one (`leaves.ts`). */
export function nestedBlock(el: Node | null | undefined): boolean {
  const up = el instanceof Element ? el.parentElement : null;
  return !!up && CONTAINER_TAG_SET.has(up.tagName);
}
