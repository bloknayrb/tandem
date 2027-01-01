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
import type { FlowBox } from "../../../shared/pmd/page-css.js";
import { type ModelBlock, PX_PER_PT } from "../../../shared/pmd/page-model.js";

export type FlowLengths = FlowBox;

/** What a flow width allows past the widest line read, so it can't wrap early. */
const SLACK = 1;
/** A one-line block's line pitch, in its size: the editor's own is not known while it is paired. */
const ONE_LINE_PITCH = 1.2;

/**
 * A block's flow lengths. `rights` is each line's last word's right end as
 * read; `bodyLeft` the smallest line start of the layout's paired lines (the
 * body's left margin, taken as the right one too for a one-line block);
 * `centred` a block the editor centres (a figure's caption).
 */
export function flowLengths(
  model: ModelBlock,
  rights: readonly number[],
  bodyLeft: number,
  pageWidth: number,
  centred: boolean,
): FlowLengths | null {
  const lines = model.lines;
  const first = lines[0]?.words[0];
  if (!first || rights.length !== lines.length || !rights.every(Number.isFinite)) return null;
  const x0 = first.x;
  const starts = lines.slice(1).map((l) => l.words[0].x);
  let left = starts.length > 0 ? Math.min(...starts) : Math.min(bodyLeft, x0);
  let right = Math.max(...rights);
  if (starts.length === 0) right = Math.max(right, pageWidth - bodyLeft);
  left = Math.max(0, left);
  const width = Math.min(right - left + SLACK, pageWidth - left);
  if (!(width > 0)) return null;
  const size = (model.runs[first.run]?.size ?? 0) * PX_PER_PT;
  if (!(size > 0)) return null;
  const lineHeight = pitchOf(model) ?? size * ONE_LINE_PITCH;
  return {
    left,
    width,
    indent: centred ? 0 : x0 - left,
    lineHeight,
    // A paired line box is 0.5 of the run's size high; the baseline sits
    // half the extra height lower in a taller one, whatever the face.
    lift: Math.max(0, (lineHeight - 0.5 * size) / 2),
  };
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
