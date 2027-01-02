/**
 * A page's SVG drawn without the words of some top-level blocks, which the
 * editor draws itself (page-editing plan step 2; ADR-063 rules 1 and 8).
 * Plain JavaScript in the pages worker: no engine, no Y.Doc (rule 10).
 *
 * The engine's writer draws one `<g fill>` line per record word, in record
 * order, and one `<rect>` line per record `rect`, in order (measured on every
 * sample). Both orders are checked by position, never assumed: a word's line
 * must start at the word's own x and baseline, and a rect's line must be the
 * record rect's box. Any disagreement, and any error, draws the page whole.
 *
 * A rect goes with a left-out block only when that block alone owns it and it
 * is a known decoration of it: an underline inside a `link`'s box (gap rects
 * included: thin, at or below the baseline), or a file comment's highlight. Owners come from every text line
 * on the page, nested and unmatched ones included, so a list item's highlight
 * next to a left-out paragraph is never taken for the paragraph's. A list
 * marker's line (the record's `block -1`) owns nothing, so a link or highlight
 * on an item's first line is the item's alone; and a thin rect owns a line only
 * where it reaches its first word, as a tall one does. Any other
 * rect a left-out block owns (a strike-through, a `:mark`), or
 * one it shares with another block, or one near a left-out line that no rule
 * places (neither tall over a baseline nor thin beside one), draws the page
 * whole: nothing unknown is removed by guesswork or left behind, and nothing
 * is drawn twice. So does a page whose marks could not be read. A block's background (a
 * tall box padded left of its text) stays: the editor draws its text over it.
 */

import { checkPageSvg } from "./layout-engine.js";
import type { RecordBox, RecordMark, RecordPage } from "./record-runs.js";

/** What stripping reads of a record page: no word text (`block-runs.ts` keeps only this). */
export interface StripRun {
  /** A list item's marker (the record's `block -1`): drawn, never a rect's owner. */
  marker?: true;
  baseline: number;
  size: number;
  colour: string;
  words: { x: number }[];
}

export interface StripPage {
  runs: StripRun[];
  marks: RecordPage["marks"];
}

type RecordRect = Extract<RecordMark, { kind: "rect" }>;

/** A run's owner when it is not a left-out block: kept, drawn by the engine. */
const KEPT = -1;

export interface Stripped {
  svg: string;
  /** The ordinals removed from this page, ascending; null when it is drawn whole. */
  removed: number[] | null;
}

interface Line {
  /** A list marker's line: it owns no rect (a link or highlight beside it is its item's). */
  marker: boolean;
  baseline: number;
  size: number;
  firstX: number;
  owner: number;
}

const RUN_HEAD =
  /^<g fill="#([0-9a-f]{6})"><use href="#f\d+g\d+" transform="translate\((-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)\) /;
const RECT_LINE =
  /^<rect x="(-?\d+(?:\.\d+)?)" y="(-?\d+(?:\.\d+)?)" width="(\d+(?:\.\d+)?)" height="(\d+(?:\.\d+)?)" fill="#([0-9a-f]{6})"\/>$/;

/** Thousandths of a point, as the record writes them, from the SVG's points. */
function milli(v: string): number {
  return Math.round(Number.parseFloat(v) * 1000);
}

/** The SVG fill of a record colour, or null when it is not opaque. */
function fill(colour: string): string | null {
  if (colour.length === 6) return colour;
  return colour.endsWith("ff") ? colour.slice(0, 6) : null;
}

class Whole extends Error {}

function whole(): never {
  throw new Whole();
}

/**
 * Page `svg` without the words of the runs `left` names, by each run's
 * page-wide index of its first word (`KeptRunBlock.firstWord`) to its block's
 * ordinal. Never throws: a page that cannot be stripped is returned whole.
 */
export function stripPage(svg: string, page: StripPage, left: Map<number, number>): Stripped {
  if (left.size === 0) return { svg, removed: [] };
  try {
    return strip(svg, page, left);
  } catch (err) {
    if (!(err instanceof Whole)) console.error("[pmd-pages] strip failed:", (err as Error).name);
    return { svg, removed: null };
  }
}

function strip(svg: string, page: StripPage, left: Map<number, number>): Stripped {
  const lines = svg.split("\n");
  const defsEnd = lines.indexOf("</defs>");
  if (defsEnd < 0) whole();
  const runLines: number[] = [];
  const rectLines: number[] = [];
  for (let i = defsEnd + 1; i < lines.length; i++) {
    if (lines[i].startsWith("<g ")) runLines.push(i);
    else if (lines[i].startsWith("<rect ")) rectLines.push(i);
  }
  const drop = new Set<number>();
  const owners = dropWords(lines, runLines, page.runs, left, drop);
  if (!page.marks) whole();
  dropRects(lines, rectLines, page.marks, owners, drop);
  const out = lines.filter((_, i) => !drop.has(i)).join("\n");
  if (!checkPageSvg(out)) whole();
  const onPage = new Set(owners.map((l) => l.owner));
  const removed = [...new Set(left.values())].filter((o) => onPage.has(o));
  return { svg: out, removed: removed.sort((a, b) => a - b) };
}

/** Every run's line, with its owner: the left-out block its first word names, else `KEPT`. */
function linesOf(runs: StripRun[], left: Map<number, number>): Line[] {
  const out: Line[] = [];
  let w = 0;
  for (const run of runs) {
    out.push({
      marker: run.marker === true,
      baseline: run.baseline,
      size: run.size,
      firstX: run.words[0].x,
      owner: left.get(w) ?? KEPT,
    });
    w += run.words.length;
  }
  return out;
}

/** Mark the left-out runs' glyph lines, checked word by word; every run's line, with its owner. */
function dropWords(
  lines: string[],
  runLines: number[],
  runs: StripRun[],
  left: Map<number, number>,
  drop: Set<number>,
): Line[] {
  const words = runs.reduce((n, r) => n + r.words.length, 0);
  if (words !== runLines.length) whole();
  const out = linesOf(runs, left);
  let w = 0;
  runs.forEach((run, i) => {
    const owner = out[i].owner;
    for (const word of run.words) {
      if (owner !== KEPT) {
        const at = runLines[w];
        const m = RUN_HEAD.exec(lines[at]);
        if (
          !m ||
          m[1] !== fill(run.colour) ||
          milli(m[2]) !== word.x ||
          milli(m[3]) !== run.baseline
        )
          whole();
        drop.add(at);
      }
      w++;
    }
  });
  return out;
}

/** The blocks owning a box, by the lines it sits on (plan revision 3, E′). */
/**
 * A page's lines by baseline, so a box looks only at the lines near it: one
 * pass per box over its neighbours, never every line of a long page.
 */
/**
 * The most lines and links all of a page's boxes may look at together. The
 * windows are as wide as the page's largest line and tallest link, so one
 * huge line or link in a crafted file could make every box scan the whole
 * page (rects × lines): past this the page is drawn whole instead. A real
 * page looks at a few per box (the 20,000-run sample, under 100,000).
 */
export const STRIP_BUDGET = 2_000_000;
/**
 * What `blockedOwners` may look at over a whole document, since the pages
 * worker judges every page on every layout (the users wait for it, and it is
 * in rule 7's layout time). Past it, a page's left-out blocks are left to the
 * drawing: they can't be edited on the page, and nothing ends the mode.
 */
export const DOC_STRIP_BUDGET = 2 * STRIP_BUDGET;

/** Lines and links looked at: a page's own limit, and a document's when it has one. */
export class StripBudget {
  constructor(
    private left = STRIP_BUDGET,
    private readonly whole?: StripBudget,
  ) {}
  spend(n = 1): void {
    this.left -= n;
    this.whole?.spend(n);
    if (this.left < 0) whole();
  }
}
type Budget = StripBudget;

class Lines {
  readonly sorted: Line[];
  readonly maxSize: number;
  constructor(
    lines: Line[],
    private readonly budget: Budget,
  ) {
    this.sorted = [...lines].sort((a, b) => a.baseline - b.baseline);
    this.maxSize = lines.reduce((m, l) => Math.max(m, l.size), 0);
  }
  /** Lines whose baseline lies in `[lo, hi]`. */
  near(lo: number, hi: number): Line[] {
    let a = 0;
    let b = this.sorted.length;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (this.sorted[mid].baseline < lo) a = mid + 1;
      else b = mid;
    }
    const out: Line[] = [];
    for (let i = a; i < this.sorted.length && this.sorted[i].baseline <= hi; i++) {
      this.budget.spend();
      out.push(this.sorted[i]);
    }
    return out;
  }
  /**
   * Every line a box could sit on, under either rule, or reach over
   * (`touches`: a baseline up to a size below the box's bottom).
   */
  around(box: RecordBox): Line[] {
    return this.near(box.y - 0.25 * this.maxSize, box.y + box.h + this.maxSize);
  }
}

function ownersOf(box: RecordBox, lines: Line[]): Set<number> {
  const out = new Set<number>();
  for (const l of lines) {
    if (l.marker) continue;
    const tall = box.h >= 0.8 * l.size;
    const thin = box.h <= 0.1 * l.size;
    const on = tall
      ? l.baseline >= box.y && l.baseline <= box.y + box.h && l.firstX < box.x + box.w
      : thin &&
        box.x + box.w > l.firstX &&
        box.y >= l.baseline - 0.4 * l.size &&
        box.y <= l.baseline + 0.25 * l.size;
    if (on) out.add(l.owner);
  }
  return out;
}

/** A box's padding left of its text, in thousandths of a point, that makes it a block's background. */
const BACKGROUND_PAD = 1_000;

/**
 * A tall box that starts at least `BACKGROUND_PAD` left of the first word of
 * every line it sits on: a note's or a quote's background, drawn behind the
 * text and never part of it, so it stays under the editor's own text. A
 * highlight starts at its word.
 */
function isBackground(box: RecordBox, lines: Line[]): boolean {
  const on = lines.filter((l) => box.h >= 0.8 * l.size && ownersOf(box, [l]).size > 0);
  return on.length > 0 && on.every((l) => box.x <= l.firstX - BACKGROUND_PAD);
}

/** The links (sorted by y) whose top could hold `box`: from `box`'s bottom less the tallest link, to its top. */
function linksAround(
  links: RecordBox[],
  box: RecordBox,
  maxH: number,
  budget: Budget,
): RecordBox[] {
  const lo = box.y + box.h - maxH;
  let a = 0;
  let b = links.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (links[mid].y < lo) a = mid + 1;
    else b = mid;
  }
  const out: RecordBox[] = [];
  for (let i = a; i < links.length && links[i].y <= box.y; i++) {
    budget.spend();
    out.push(links[i]);
  }
  return out;
}

/**
 * True when the rect stays (no left-out block owns it, or it is a
 * background); false only for a known decoration of one left-out block
 * alone; anything else draws the page whole.
 */
function keepsRect(
  rect: RecordRect,
  link: RecordBox[],
  index: Lines,
  refuse: (owners: Iterable<number>) => never | undefined = whole,
): boolean {
  const near = index.around(rect);
  // The rect's own owners always count, so one inside a kept block's link is
  // still judged against a left-out line it reaches.
  const own = ownersOf(rect, near);
  const owned = new Set(own);
  for (const l of link) for (const o of ownersOf(l, index.around(l))) owned.add(o);
  if (own.size === 0) {
    const reached = near.filter((l) => l.owner !== KEPT && touches(rect, l)).map((l) => l.owner);
    if (reached.length) {
      // The link's owners too: with the reached blocks withheld, the rules
      // below are judged for them (a shared link box, an underline).
      refuse([...reached, ...owned]);
      return true;
    }
  }
  // A file comment's highlight is never a background, however it is padded.
  if (![...owned].some((o) => o !== KEPT) || (!rect.comment && isBackground(rect, near)))
    return true;
  if (
    owned.size > 1 ||
    (link.length && !isUnderline(rect, near, owned)) ||
    (!link.length && !rect.comment)
  ) {
    refuse(owned);
    return true;
  }
  return false;
}

/**
 * Whether a box reaches over a line's text: past its first word, and into the
 * band from a size above its baseline to a quarter below. A rule under a
 * heading and a quote's bar left of its text do not, and stay, as a
 * background does.
 */
function touches(box: RecordBox, l: Line): boolean {
  return (
    box.x + box.w > l.firstX &&
    box.y <= l.baseline + 0.25 * l.size &&
    box.y + box.h >= l.baseline - l.size
  );
}

/**
 * A thin rect at or just below the baseline of a line of the one block that
 * owns its link: an underline or its gap rect, never a strike-through above
 * the baseline or a highlight.
 */
function isUnderline(rect: RecordBox, near: Line[], owned: Set<number>): boolean {
  return near.some(
    (l) =>
      owned.has(l.owner) &&
      rect.h <= 0.1 * l.size &&
      rect.y >= l.baseline &&
      rect.y <= l.baseline + 0.25 * l.size,
  );
}

function inside(a: RecordBox, b: RecordBox): boolean {
  return a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
}

/**
 * Each rect mark in order, with the links inside it and the lines' index, on
 * one budget: the walk `dropRects` and `blockedOwners` judge `keepsRect` in.
 */
function eachRect(
  marks: RecordMark[],
  owners: Line[],
  visit: (rect: RecordRect, link: RecordBox[], index: Lines, k: number) => void,
  budget: Budget = new StripBudget(),
): void {
  const index = new Lines(owners, budget);
  const links = marks.filter((m) => m.kind === "link").sort((a, b) => a.y - b.y);
  const maxLinkH = links.reduce((m, l) => Math.max(m, l.h), 0);
  let k = 0;
  for (const rect of marks) {
    if (rect.kind !== "rect") continue;
    visit(
      rect,
      linksAround(links, rect, maxLinkH, budget).filter((l) => inside(rect, l)),
      index,
      k++,
    );
  }
}

/** Mark the rects a left-out block alone owns as a known decoration; anything else it owns draws the page whole. */
function dropRects(
  lines: string[],
  rectLines: number[],
  marks: RecordMark[],
  owners: Line[],
  drop: Set<number>,
): void {
  if (marks.filter((m) => m.kind === "rect").length !== rectLines.length) whole();
  eachRect(marks, owners, (rect, link, index, k) => {
    if (keepsRect(rect, link, index)) return;
    const m = RECT_LINE.exec(lines[rectLines[k]]);
    if (
      !m ||
      milli(m[1]) !== rect.x ||
      milli(m[2]) !== rect.y ||
      milli(m[3]) !== rect.w ||
      milli(m[4]) !== rect.h ||
      m[5] !== fill(rect.colour)
    )
      whole();
    drop.add(rectLines[k]);
  });
}

/**
 * The left-out blocks of `left` that would make `stripPage` draw this page
 * whole, worked out from the record alone (fault 5 of the 01-01 findings:
 * one strike-through ended the mode for the whole file). The pages worker
 * withholds their runs, so the window never pairs them: the drawing shows
 * them, as it shows a list. Every rule of `keepsRect` is judged with every
 * block of `left` left out at once, and each failure names the blocks it is
 * about instead of the page: a rect one block owns that is not a known
 * decoration, every owner of a shared rect (a kept block's included), the
 * owners of the lines a rect no line owns reaches over, and a block whose
 * run or dropped rect is not opaque. Marks that could not be read, or the
 * budget spent, name every block on the page.
 *
 * A window asking for fewer blocks later only turns some owners to `KEPT`,
 * which makes no rule fail that passed here (a rect shared by two of these
 * blocks names both). What only the drawn SVG can show (its line counts and
 * texts) is not known here and still draws the page whole. `doc`, the
 * document's budget (`DOC_STRIP_BUDGET`), once spent names every block too.
 */
export function blockedOwners(
  page: StripPage,
  left: Map<number, number>,
  doc?: StripBudget,
): Set<number> {
  const out = new Set<number>();
  if (left.size === 0) return out;
  const add = (owners: Iterable<number>): undefined => {
    for (const o of owners) if (o !== KEPT) out.add(o);
    return undefined;
  };
  try {
    const lines = linesOf(page.runs, left);
    page.runs.forEach((run, i) => {
      if (lines[i].owner !== KEPT && fill(run.colour) === null) out.add(lines[i].owner);
    });
    if (!page.marks) whole();
    eachRect(
      page.marks,
      lines,
      (rect, link, index) => {
        if (keepsRect(rect, link, index, add)) return;
        if (fill(rect.colour) === null) add(ownersOf(rect, index.around(rect)));
      },
      new StripBudget(STRIP_BUDGET, doc),
    );
  } catch (err) {
    // A page this can't judge withholds its own blocks only, as `stripPage`
    // draws only that page whole.
    if (!(err instanceof Whole))
      console.error("[pmd-pages] strip check failed:", (err as Error).name);
    add(left.values());
  }
  return out;
}
