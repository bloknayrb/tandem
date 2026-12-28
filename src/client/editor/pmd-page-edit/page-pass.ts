/**
 * One read-back pass over an editable document (ADR-063 rule 1; plan step 4
 * §3 and §4): every paired block's lengths are measured in the window and
 * written to the plugin's per-page sheets, never through a transaction.
 *
 * Geometry: in the mode the editor's content box is the page column. Page n's
 * top is `n · (pageHeight + pageGap)` below the content box's top and its left
 * edge is the content box's left, which is where the page drawings underneath
 * are placed too. Every x is from the page's left, every baseline from its
 * top, in CSS px; rects are divided by the probe's scale to get CSS px back.
 *
 * Order, all synchronous inside the view update that dispatched the
 * decorations, so no frame paints unmeasured text:
 *  1. lines' x as their record x, gaps at their glyph's own advance, vertical
 *     lengths 0; read;
 *  2. each line's x corrected by its first word's miss, and the vertical
 *     lengths set by `verticalPass` twice;
 *  3. the gaps by the shared read-back loop (`page-readback.ts`).
 * A throw is the caller's to catch: it leaves the document in the Text view.
 */
import type { EditorView } from "@tiptap/pm/view";
import { correctGap, gapStyle, snap64 } from "../../../shared/pmd/page-gaps.js";
import type { ModelBlock } from "../../../shared/pmd/page-model.js";
import { readBack } from "../../../shared/pmd/page-readback.js";
import { PE_MARK } from "./decoration-specs.js";
import { type BlockLengths, pageSheetText } from "./page-sheet.js";
import { probeScale, probeWholePixel, WholePixelAdvances } from "./probes.js";
import {
  type Disturber,
  judgedLines,
  type VLine,
  verticalPass,
  worstBaseline,
} from "./vertical.js";

export interface PassBlock {
  prefix: string;
  model: ModelBlock;
  /** The block node's start in the current document. */
  pos: number;
  /** Per run, its face's generated family. */
  families: readonly string[];
}

export interface PassGeometry {
  pageHeight: number;
  pageGap: number;
  /** The CSS zoom the lengths snap at (1 under a device pixel ratio). */
  snapZoom: number;
}

/** A block's lengths while a pass writes them, kept by the plugin between passes. */
export interface Lengths extends BlockLengths {
  gaps: Map<string, number>;
  margins: Map<string, number>;
  /** Spacer id → its height (written on the spacer's element, not in a sheet). */
  breaks: Map<string, number>;
  /** The page of the block's first line: the sheet its rules are in. */
  page: number;
}

/**
 * Which pages a pass reads (PR 4.5): `dirty` null reads every page; else the
 * dirty pages and the first line of the next page with paired lines, whose
 * spacer absorbs what moved above it. `kept` holds each page's first line's
 * baseline as last read (CSS px from the page's top); a first line read more
 * than `CHAIN_PX` from it after the last write was pushed, so its page joins
 * the dirty ones and the next page is read too. Updated by the pass.
 */
export interface PassScope {
  dirty: ReadonlySet<number> | null;
  kept: Map<number, number>;
  /** The window's scale from CSS px to rect px, when the caller has it (`probeScale`). */
  scale?: number;
}

/** How far a kept first line may read from its last reading before its page is read again. */
export const CHAIN_PX = 1 / 128;

export interface PassResult {
  /** Per page index, its sheet's text. */
  sheets: Map<number, string>;
  /** Worst start miss after the pass, CSS px. */
  worstStart: number;
  /** Worst baseline miss after the pass, CSS px. */
  worstBaseline: number;
  /** Every block's lengths, by prefix, for the next pass (the known ones not in it too). */
  lengths: Map<string, Lengths>;
}

/** Corrections after the first gap write, as the fidelity check runs them. */
const CORRECTIONS = 2;

export interface LineRef {
  block: number;
  line: number;
  page: number;
  want: number;
}

/**
 * A block found in `known` keeps its x lengths (a block pairs only with its
 * model's digest, so its text is the one they were measured for, even after
 * it flowed for a while) and only its vertical lengths are measured again.
 * Every known block's rules stay in its page's sheet while it flows (its run
 * classes keep its fonts; its gap and margin classes then match nothing), so
 * the keystroke that unpairs a block writes no sheet. Vertical lengths are
 * spacer heights, handed to `spacer` (`spacers.ts`), never a sheet.
 */
export function runPass(
  view: EditorView,
  blocks: readonly PassBlock[],
  geo: PassGeometry,
  write: (sheets: Map<number, string>) => void,
  known: ReadonlyMap<string, Lengths> = new Map(),
  /** The blocks in browser flow, whose pushes the bound does not judge. */
  disturbers: readonly Disturber[] = [],
  spacer: (id: string, height: number) => void = () => {},
  scope: PassScope = { dirty: null, kept: new Map() },
): PassResult {
  const lengths = blocks.map((b) => known.get(b.prefix) ?? initialLengths(b));
  const fresh = blocks.map((b) => !known.has(b.prefix));
  const all = new Map(known);
  blocks.forEach((b, i) => all.set(b.prefix, lengths[i]));
  for (const [i, l] of lengths.entries())
    if (fresh[i]) for (const [id, v] of l.breaks) spacer(id, v);
  // Only the sheets of pages holding a block measured from scratch are built
  // and written; the others' text cannot have changed.
  const changed = new Set(lengths.filter((_, i) => fresh[i]).map((l) => l.page));
  let dirty = changed.size > 0;
  const flush = () => {
    const byPage = new Map<number, BlockLengths[]>([...changed].map((p) => [p, []]));
    for (const l of all.values()) byPage.get(l.page)?.push(l);
    const sheets = new Map([...byPage].map(([p, ls]) => [p, pageSheetText(ls)]));
    if (sheets.size > 0) write(sheets);
    dirty = false;
    return sheets;
  };
  const scale = scaleOf(scope);
  if (fresh.some(Boolean) && wholePixelWindow(blocks)) throw new WholePixelAdvances();
  const content = view.dom.getBoundingClientRect();
  const pageTop = (n: number) => n * (geo.pageHeight + geo.pageGap);
  const refs: LineRef[] = [];
  blocks.forEach((b, bi) =>
    b.model.lines.forEach((l, li) =>
      refs.push({ block: bi, line: li, page: l.page, want: l.baseline }),
    ),
  );
  refs.sort((a, b) => a.page - b.page || a.want - b.want);

  const wordRect = (bi: number, li: number, k: number) => {
    const b = blocks[bi];
    const w = b.model.lines[li].words[k];
    return rangeRect(view, b.pos + 1 + w.from, b.pos + 1 + w.to, scale);
  };
  // The marks of the blocks read, each block's found in its own DOM (a query
  // per line walks the whole editor each time, quadratic on a long
  // document); a mark is `PE_MARK <id>`.
  const marksById = (sel: readonly LineRef[]) => {
    const out = new Map<string, Element>();
    for (const bi of new Set(sel.map((r) => r.block))) {
      const dom = view.nodeDOM(blocks[bi].pos);
      if (!(dom instanceof HTMLElement)) continue;
      for (const el of dom.querySelectorAll(`.${PE_MARK}`)) out.set(el.classList[1] ?? "", el);
    }
    return out;
  };
  const vLines = (sel: readonly LineRef[] = refs): VLine[] => {
    const marks = marksById(sel);
    return sel.map((r) => {
      const el = marks.get(`${blocks[r.block].prefix}-m${r.line}`);
      const bottom = el ? (el.getBoundingClientRect().bottom - content.top) / scale : Number.NaN;
      return {
        page: r.page,
        want: r.want,
        got: bottom - pageTop(r.page),
        length: vLength(lengths[r.block], blocks[r.block], r.line),
      };
    });
  };
  const setV = (values: number[], sel: readonly LineRef[] = refs) =>
    sel.forEach((r, i) => {
      const id = `${blocks[r.block].prefix}-s${r.line}`;
      lengths[r.block].breaks.set(id, values[i]);
      spacer(id, values[i]);
    });

  // 1 and 2: first read, then line x and vertical lengths.
  if (dirty) flush();
  blocks.forEach((b, bi) =>
    b.model.lines.forEach((l, li) => {
      if (!fresh[bi]) return;
      const id = `${b.prefix}-l${li}`;
      const miss = l.words[0].x - (wordRect(bi, li, 0).left - content.left / scale);
      lengths[bi].margins.set(id, snap64((lengths[bi].margins.get(id) ?? 0) + miss, geo.snapZoom));
    }),
  );
  if (changed.size > 0) flush();
  const read = verticalPages(refs, scope, changed, (sel) => {
    for (let i = 0; i < 2; i++) setV(verticalPass(vLines(sel), geo.snapZoom), sel);
    return vLines(sel);
  });

  // 3: the gaps.
  const flat = blocks.flatMap((b, bi) =>
    fresh[bi] ? b.model.lines.map((l, li) => ({ b, bi, l, li })) : [],
  );
  const gapIds = flat.map(({ b, l, li }) =>
    l.words
      .slice(1)
      .map((w, k) => ({ id: `${b.prefix}-g${li}-${k}`, textual: w.from > l.words[k].to })),
  );
  const result = readBack(
    flat.map(({ l }, i) => ({
      xs: l.words.map((w) => w.x),
      textual: gapIds[i].map((g) => g.textual),
    })),
    {
      read: () => {
        if (dirty) flush();
        const starts: number[][] = [];
        const ends: number[][] = [];
        flat.forEach(({ bi, li, l }) => {
          const rects = l.words.map((_, k) => wordRect(bi, li, k));
          starts.push(rects.map((r) => r.left - content.left / scale));
          ends.push(rects.map((r) => r.right - content.left / scale));
        });
        return { starts, ends };
      },
      reset: () => {
        flat.forEach(({ bi }, i) =>
          gapIds[i].forEach(({ id, textual }) =>
            (textual ? lengths[bi].gaps : lengths[bi].margins).set(id, 0),
          ),
        );
        dirty = true;
      },
      write: (i, k, g, letterSpacing) => {
        const { bi } = flat[i];
        const { id } = gapIds[i][k];
        if (letterSpacing === null) lengths[bi].margins.set(id, g.width + g.marginStart);
        else lengths[bi].gaps.set(id, letterSpacing);
        dirty = true;
      },
    },
    { snap64, gapStyle, correctGap },
    geo.snapZoom,
    CORRECTIONS,
  );
  const sheets = dirty ? flush() : new Map<number, string>();
  // Each line's first word, read once more after the last write: the gap
  // read-back scores only the words after it.
  let firstWorst = 0;
  for (const { bi, li, l } of flat) {
    const miss = Math.abs(l.words[0].x - (wordRect(bi, li, 0).left - content.left / scale));
    firstWorst = Math.max(firstWorst, Number.isNaN(miss) ? Number.POSITIVE_INFINITY : miss);
  }
  return {
    sheets,
    lengths: all,
    worstStart: result.worst.reduce((w, x) => Math.max(w, x), firstWorst),
    worstBaseline: (() => {
      const lines = vLines(read);
      const at = lines.map((l, i) => ({ ...l, pos: blocks[read[i].block].pos }));
      return worstBaseline(lines, judgedLines(at, disturbers));
    })(),
  };
}

/** The scope's scale, probed when the caller has none. */
function scaleOf(scope: PassScope): number {
  return scope.scale ?? probeScale();
}

/**
 * The vertical lengths of the pages `scope` asks for set by `settle`, which
 * places the lines given and reads them after its last write; a page whose
 * first line moved from its kept reading joins, with the next page, until
 * none does. Returns the lines last read, and keeps their pages' first lines.
 */
export function verticalPages(
  refs: readonly LineRef[],
  scope: PassScope,
  fresh: ReadonlySet<number>,
  settle: (sel: readonly LineRef[]) => VLine[],
): LineRef[] {
  const pages = [...new Set(refs.map((r) => r.page))];
  const dirty = new Set(scope.dirty ?? pages);
  for (const p of fresh) dirty.add(p);
  for (;;) {
    // Each dirty page and the next page with lines after it (its absorber).
    const read = new Set<number>();
    pages.forEach((p, i) => {
      if (!dirty.has(p)) return;
      read.add(p);
      if (i + 1 < pages.length) read.add(pages[i + 1]);
    });
    const sel = refs.filter((r) => read.has(r.page));
    const lines = settle(sel);
    let grew = false;
    lines.forEach((l, i) => {
      if (dirty.has(l.page) || lines[i - 1]?.page === l.page) return;
      const was = scope.kept.get(l.page);
      if (was === undefined || !(Math.abs(l.got - was) <= CHAIN_PX)) {
        dirty.add(l.page);
        grew = true;
      }
    });
    if (grew) continue;
    lines.forEach((l, i) => {
      if (lines[i - 1]?.page !== l.page) scope.kept.set(l.page, l.got);
    });
    return sel;
  }
}

function initialLengths(b: PassBlock): Lengths {
  const margins = new Map<string, number>();
  const gaps = new Map<string, number>();
  const breaks = new Map<string, number>();
  b.model.lines.forEach((l, li) => {
    margins.set(`${b.prefix}-l${li}`, l.words[0].x);
    breaks.set(`${b.prefix}-s${li}`, 0);
    l.words.slice(1).forEach((w, k) => {
      const id = `${b.prefix}-g${li}-${k}`;
      if (w.from > l.words[k].to) gaps.set(id, 0);
      else margins.set(id, 0);
    });
  });
  return {
    prefix: b.prefix,
    runs: b.model.runs,
    families: b.families,
    gaps,
    margins,
    breaks,
    page: b.model.lines[0].page,
  };
}

/** A line's vertical length: its spacer's height. */
function vLength(len: Lengths, b: PassBlock, line: number): number {
  return len.breaks.get(`${b.prefix}-s${line}`) ?? 0;
}

/**
 * One Range for every read, parked on the document after each. A Range is
 * live: the browser updates every one not yet collected on each DOM change,
 * so a Range per word (thousands a pass) made each later edit of the
 * editor's DOM cost seconds on a long document.
 */
let measure: Range | null = null;

/** A text range's rect in CSS px (left and right only are read). */
function rangeRect(view: EditorView, from: number, to: number, scale: number) {
  const a = view.domAtPos(from, 1);
  const b = view.domAtPos(to, -1);
  measure ??= document.createRange();
  const r = measure;
  r.setStart(a.node, a.offset);
  r.setEnd(b.node, b.offset);
  const rect = r.getBoundingClientRect();
  r.setStart(document, 0);
  r.collapse(true);
  return { left: rect.left / scale, right: rect.right / scale };
}

/**
 * The fidelity check's probe (rule 6), in the face of the first block's
 * first word: "n" when that run draws one, else the word's first character.
 * Asked again whenever a block is measured from scratch, so a window moved to
 * a display that rounds is refused at its next full pass.
 */
function wholePixelWindow(blocks: readonly PassBlock[]): boolean {
  for (const b of blocks) {
    const first = b.model.lines[0]?.words[0];
    const family = first && b.families[first.run];
    if (!first || !family) continue;
    const words = b.model.lines.flatMap((l) => l.words.filter((w) => w.run === first.run));
    const drawsN = words.some((w) => b.model.text.slice(w.from, w.to).includes("n"));
    const glyph = drawsN ? "n" : Array.from(b.model.text.slice(first.from, first.to))[0];
    return glyph ? probeWholePixel(family, glyph) : false;
  }
  return false;
}
