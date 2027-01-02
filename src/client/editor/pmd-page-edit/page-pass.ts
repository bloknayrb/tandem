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
import type { Node as PmNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { correctGap, gapStyle, snap64 } from "../../../shared/pmd/page-gaps.js";
import type { ModelBlock } from "../../../shared/pmd/page-model.js";
import { readBack } from "../../../shared/pmd/page-readback.js";
import { PE_MARK } from "./decoration-specs.js";
import type { BlockDesc, DescState } from "./descs.js";
import {
  bodyLeftOf,
  centredBlock,
  columnOf,
  type FlowColumn,
  flowLengths,
  nestedBlock,
} from "./flow-lengths.js";
import { leafBetween } from "./leaves.js";
import { type BlockLengths, mainRun, pageSheetText } from "./page-sheet.js";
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
  /** Its view desc (`descs.ts`), when the view has one we can use. */
  desc?: BlockDesc;
  /** Its key (`block-ids.ts`), stored with the lengths measured for it. */
  key?: string;
}

export interface PassGeometry {
  pageHeight: number;
  pageGap: number;
  /** The CSS zoom the lengths snap at (1 under a device pixel ratio). */
  snapZoom: number;
  /** The page's width, CSS px: without it no block gets flow lengths (`flow-lengths.ts`). */
  pageWidth?: number;
}

/** A block's lengths while a pass writes them, kept by the plugin between passes. */
export interface Lengths extends BlockLengths {
  gaps: Map<string, number>;
  margins: Map<string, number>;
  /** Spacer id → its height (written on the spacer's element, not in a sheet). */
  breaks: Map<string, number>;
  /** The page of the block's first line: the sheet its rules are in. */
  page: number;
  /** The key and DOM its x lengths were measured for (PR 4.7: kept only for the same). */
  key?: string;
  dom?: DescState;
  /** Its lines' pages and record baselines when last read (`wantsOf`). */
  wants?: string;
  /**
   * The column its first segment was measured in (`columnOf`), kept with
   * its other lengths so a later pass that measures only a neighbour still
   * knows this block's column.
   */
  column?: FlowColumn | null;
}

/**
 * A model's lines' pages and record baselines, as one string to compare.
 * Memoized per model (a layout's own objects): every pass stamps it on every
 * block, and building it afresh cost a keystroke about 0.7 ms at 75 pages.
 */
export function wantsOf(model: ModelBlock): string {
  let w = wantsMemo.get(model);
  if (w === undefined) {
    w = model.lines.map((l) => `${l.page}:${l.baseline}`).join(" ");
    wantsMemo.set(model, w);
  }
  return w;
}
const wantsMemo = new WeakMap<ModelBlock, string>();

/**
 * The pages a pass after a new layout reads (PR 4.7): `base`, the pages of
 * the blocks whose decorations were built again (`PageEditState.relaid`),
 * and the old and new pages of every block whose lengths are not kept or
 * whose lines' record places moved. A page outside them holds the same
 * blocks on the same DOM wanting the same baselines, so its spacers stand;
 * a push from above still reaches it through `verticalPages`' chain.
 */
export function relaidPages(
  base: ReadonlySet<number>,
  blocks: readonly { prefix: string; model: ModelBlock }[],
  known: ReadonlyMap<string, Lengths>,
): Set<number> {
  const out = new Set(base);
  for (const b of blocks) {
    const l = known.get(b.prefix);
    const now = wantsOf(b.model);
    if (l?.wants === now) continue;
    for (const line of b.model.lines) out.add(line.page);
    for (const w of l?.wants?.split(" ") ?? []) out.add(Number(w.split(":")[0]));
  }
  return out;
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
  /**
   * Where the pass writes the rules of the blocks it measures from scratch
   * while it measures them (`ModeSheets.scratch`): emptied at its end, once
   * each page sheet holds them. Without it every round rewrites page sheets.
   */
  scratch?: (text: string) => void;
  /**
   * After a new layout (plan pr47 R7): the bound, in CSS px, past which a
   * kept block's line start on a page the pass read counts as stale. Its
   * prefix is then in `PassResult.stale`, for the caller to measure afresh.
   */
  judgeKept?: number;
  /**
   * Pages whose sheets are rebuilt with the changed ones: those that held a
   * kept length the caller dropped. Its prefix may be measured afresh on
   * another page, and the old page's rules, later in the cascade, would win.
   */
  rewrite?: ReadonlySet<number>;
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
  /** Kept blocks whose line starts read past `PassScope.judgeKept` (empty without it). */
  stale: string[];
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
  const { lengths, fresh, all } = startLengths(blocks, known, spacer);
  // Only the sheets of pages holding a block measured from scratch are built
  // and written; the others' text cannot have changed.
  const changed = new Set([
    ...lengths.filter((_, i) => fresh[i]).map((l) => l.page),
    ...(scope.rewrite ?? []),
  ]);
  let dirty = changed.size > 0;
  /** With `kept`, the kept lengths only: the fresh ones' rules live in the scratch sheet meanwhile. */
  const pageSheets = (kept = false) => {
    const byPage = new Map<number, BlockLengths[]>([...changed].map((p) => [p, []]));
    const skip = new Set(kept ? blocks.filter((_, i) => fresh[i]).map((b) => b.prefix) : []);
    for (const l of all.values()) if (!skip.has(l.prefix)) byPage.get(l.page)?.push(l);
    return new Map([...byPage].map(([p, ls]) => [p, pageSheetText(ls)]));
  };
  const flush = () => {
    dirty = false;
    if (scope.scratch) scope.scratch(pageSheetText(lengths.filter((_, i) => fresh[i])));
    else if (changed.size > 0) write(pageSheets());
  };
  // Pages whose sheets were emptied (a new scale) or hold dropped lengths get
  // their kept blocks' rules back before any read: a flowing block's fonts,
  // box and column would otherwise arrive only with the last write, after the
  // lines below it were judged (PR 3010 review 5).
  if (scope.rewrite?.size) write(pageSheets(true));
  const scale = scaleOf(scope);
  if (fresh.some(Boolean) && wholePixelWindow(blocks, scale)) throw new WholePixelAdvances();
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
    return rangeRect(view, b, w.from, w.to, scale);
  };
  /** How far line `li` of block `bi` starts from its record, CSS px. */
  const startMiss = (bi: number, li: number) =>
    Math.abs(
      blocks[bi].model.lines[li].words[0].x - (wordRect(bi, li, 0).left - content.left / scale),
    );
  // The marks of the blocks read, each block's found in its own DOM (a query
  // per line walks the whole editor each time, quadratic on a long
  // document); a mark is `PE_MARK <id>`.
  const marksById = (sel: readonly LineRef[]) => {
    const out = new Map<string, Element>();
    for (const bi of new Set(sel.map((r) => r.block))) {
      const dom = blocks[bi].desc?.el ?? view.nodeDOM(blocks[bi].pos);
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
  const settle = (sel: readonly LineRef[]) => {
    for (let i = 0; i < 2; i++) setV(verticalPass(vLines(sel), geo.snapZoom), sel);
    return vLines(sel);
  };
  const read = verticalPages(refs, scope, changed, settle);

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
        // A fresh block's gaps start at 0 (`initialLengths`), so a reset that
        // changes none writes no sheet: each write costs a style pass over
        // the whole document (PR 4.7).
        flat.forEach(({ bi }, i) =>
          gapIds[i].forEach(({ id, textual }) => {
            const m = textual ? lengths[bi].gaps : lengths[bi].margins;
            if (m.get(id) === 0) return;
            m.set(id, 0);
            dirty = true;
          }),
        );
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
  if (dirty) flush();
  // Each line's first word, read once more after the last write: the gap
  // read-back scores only the words after it.
  const firstWorst = flat.reduce((w, { bi, li }) => {
    const miss = startMiss(bi, li);
    return Math.max(w, Number.isNaN(miss) ? Number.POSITIVE_INFINITY : miss);
  }, 0);
  const stale = staleKept(read, blocks, fresh, scope.judgeKept, startMiss);
  // Where each block measured here goes if it flows: read now, written with
  // its page's rules below, so the keystroke that unpairs it writes no sheet.
  // A free block after a measured one takes its column (\`-c\`) at once, in
  // the scratch sheet, and the lines read are placed again: it may wrap
  // differently at that width, which moves the paired lines below it (PR
  // 3010 review 6). The right edges need the gaps, so this can't come first.
  if (geo.pageWidth !== undefined) {
    const right = (bi: number, li: number, k: number) =>
      wordRect(bi, li, k).right - content.left / scale;
    if (placeFlows(view, blocks, lengths, fresh, geo.pageWidth, right)) {
      flush();
      settle(read);
    }
  }
  const baseline = (() => {
    const lines = vLines(read);
    const at = lines.map((l, i) => ({ ...l, pos: blocks[read[i].block].pos }));
    return worstBaseline(lines, judgedLines(at, disturbers));
  })();
  // Last, after every read: the page sheets take the scratch sheet's rules
  // with the same values, so nothing moves and no read waits on the restyle.
  blocks.forEach((b, i) => {
    lengths[i].wants = wantsOf(b.model);
  });
  const sheets = writeFinal(changed.size > 0, pageSheets, write, scope);
  return {
    sheets,
    lengths: all,
    worstStart: result.worst.reduce((w, x) => Math.max(w, x), firstWorst),
    worstBaseline: baseline,
    stale,
  };
}

/** The page sheets built and written (when any page changed), the scratch sheet emptied. */
function writeFinal(
  any: boolean,
  pageSheets: () => Map<number, string>,
  write: (sheets: Map<number, string>) => void,
  scope: PassScope,
): Map<number, string> {
  if (!any) return new Map();
  const sheets = pageSheets();
  write(sheets);
  scope.scratch?.("");
  return sheets;
}

/**
 * Each freshly measured block's column and flow box, from the right edges of
 * its lines (`right`, page px); true when any was measured. Every paired
 * block's column counts, kept ones' included: after a re-layout only the
 * changed blocks are measured, and a one-line block needs its neighbours'
 * columns to know which one it is in. A block no longer paired is left out:
 * its column may be gone (PR 3010 review 4).
 */
function placeFlows(
  view: EditorView,
  blocks: readonly PassBlock[],
  lengths: Lengths[],
  fresh: readonly boolean[],
  pageWidth: number,
  right: (bi: number, li: number, k: number) => number,
): boolean {
  const bodyLeft = bodyLeftOf(blocks.map((b) => b.model));
  const rights = blocks.map((b, bi) =>
    fresh[bi] ? b.model.lines.map((l, li) => right(bi, li, l.words.length - 1)) : null,
  );
  const els = blocks.map((b, bi) => (rights[bi] ? (b.desc?.el ?? view.nodeDOM(b.pos)) : null));
  blocks.forEach((b, bi) => {
    const own = rights[bi];
    if (own) lengths[bi].column = columnOf(b.model, own, nestedBlock(els[bi]));
  });
  const columns = lengths.flatMap((l) => (l.column ? [l.column] : []));
  blocks.forEach((b, bi) => {
    const own = rights[bi];
    if (!own) return;
    const el = els[bi];
    const flow = flowLengths(
      b.model,
      own,
      bodyLeft,
      pageWidth,
      centredBlock(el),
      columns,
      nestedBlock(el),
      nextGap(
        view.state.doc,
        blocks,
        (i) => (blocks[i] ? (els[i] ?? blocks[i].desc?.el ?? view.nodeDOM(blocks[i].pos)) : null),
        bi,
      ),
    );
    if (flow) lengths[bi].flow = flow;
  });
  return rights.some(Boolean);
}

/**
 * From block `bi`'s last baseline to the next block's first, when that block
 * is the same kind of element on the same page (so a block typed between
 * them takes its place); null otherwise.
 */
/**
 * Two leaves of one kind in one container: two items of one list, or two
 * leaves of one quote or of the page; never across two lists, whose gap
 * holds the space between them (merge review of PR 3027).
 */
function alike(a: Element, b: Element): boolean {
  if (a.tagName !== b.tagName || a.parentElement?.tagName !== b.parentElement?.tagName)
    return false;
  const inItem = a.parentElement?.tagName === "LI";
  const ca = inItem ? a.parentElement?.parentElement : a.parentElement;
  const cb = inItem ? b.parentElement?.parentElement : b.parentElement;
  return !!ca && ca === cb;
}

function nextGap(
  doc: PmNode,
  blocks: readonly PassBlock[],
  elOf: (i: number) => Node | null | undefined,
  bi: number,
): number | null {
  const last = blocks[bi].model.lines.at(-1);
  const first = blocks[bi + 1]?.model.lines[0];
  const [a, b] = [elOf(bi), elOf(bi + 1)];
  if (!last || !first || first.page !== last.page || !(a instanceof Element)) return null;
  if (!(b instanceof Element) || !alike(a, b)) return null;
  // Next in the document too: no leaf (a collapsed table, a picture) between
  // them, whose height the gap would hold (PR 3027 review 20, finding 3).
  if (leafBetween(doc, blocks[bi].pos + doc.nodeAt(blocks[bi].pos)!.nodeSize, blocks[bi + 1].pos))
    return null;
  const gap = first.baseline - last.baseline;
  return gap > 0 ? gap : null;
}

/** Each block's lengths to start from: its kept ones, or fresh ones for its DOM as it stands. */
function startLengths(
  blocks: readonly PassBlock[],
  known: ReadonlyMap<string, Lengths>,
  spacer: (id: string, height: number) => void,
): { lengths: Lengths[]; fresh: boolean[]; all: Map<string, Lengths> } {
  const fresh = blocks.map((b) => !known.has(b.prefix));
  const lengths = blocks.map((b, i) => {
    if (!fresh[i]) return known.get(b.prefix) as Lengths;
    const l = initialLengths(b);
    l.key = b.key;
    l.dom = b.desc?.state;
    for (const [id, v] of l.breaks) spacer(id, v);
    return l;
  });
  const all = new Map(known);
  blocks.forEach((b, i) => all.set(b.prefix, lengths[i]));
  return { lengths, fresh, all };
}

/**
 * R7: a kept block's lengths stand only if its lines still start where they
 * were placed; judged on the pages read, the only ones whose neighbourhood
 * changed. The prefixes of those that do not (none without a bound).
 */
function staleKept(
  read: readonly LineRef[],
  blocks: readonly PassBlock[],
  fresh: readonly boolean[],
  bound: number | undefined,
  startMiss: (bi: number, li: number) => number,
): string[] {
  const stale = new Set<string>();
  if (bound === undefined) return [];
  for (const r of read) {
    const prefix = blocks[r.block].prefix;
    if (fresh[r.block] || stale.has(prefix)) continue;
    if (!(startMiss(r.block, r.line) <= bound)) stale.add(prefix);
  }
  return [...stale];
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
    main: mainRun(b.model),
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

/**
 * A text range's rect in CSS px (left and right only are read); `from` and
 * `to` are offsets in the block's text, resolved through its own desc.
 */
function rangeRect(view: EditorView, block: PassBlock, from: number, to: number, scale: number) {
  const d = block.desc;
  const base = block.pos + 1;
  const a = d ? d.domFromPos(from, 1) : view.domAtPos(base + from, 1);
  const b = d ? d.domFromPos(to, -1) : view.domAtPos(base + to, -1);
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
 * The windows already probed and found to place glyphs between pixels, by
 * face, glyph, device pixel ratio and scale: the same window draws the same
 * face the same way, and each probe costs three forced layouts (PR 4.7). A
 * whole-pixel verdict is never kept: it ends the mode. Emptied with the kept
 * lengths (`forgetProbes`: a new scale, or the mode starting again). So a
 * window moved to a display that rounds, at the same pixel ratio, is refused
 * only then; meanwhile the bound check still ends the mode as soon as a
 * block measured there lands off its record (rule 7).
 */
const notWholePixel = new Set<string>();

/** Every kept probe verdict dropped, with the kept lengths. */
export function forgetProbes(): void {
  notWholePixel.clear();
}

/**
 * The fidelity check's probe (rule 6), in the face of the first block's
 * first word: "n" when that run draws one, else the word's first character.
 * Asked whenever a block is measured from scratch and no verdict is kept.
 */
function wholePixelWindow(blocks: readonly PassBlock[], scale: number): boolean {
  for (const b of blocks) {
    const first = b.model.lines[0]?.words[0];
    const family = first && b.families[first.run];
    if (!first || !family) continue;
    const words = b.model.lines.flatMap((l) => l.words.filter((w) => w.run === first.run));
    const drawsN = words.some((w) => b.model.text.slice(w.from, w.to).includes("n"));
    const glyph = drawsN ? "n" : Array.from(b.model.text.slice(first.from, first.to))[0];
    if (!glyph) return false;
    const key = `${family}|${glyph}|${window.devicePixelRatio}|${scale}`;
    if (notWholePixel.has(key)) return false;
    const whole = probeWholePixel(family, glyph);
    if (!whole) notWholePixel.add(key);
    return whole;
  }
  return false;
}
