import type { Editor as TiptapEditor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import type * as Y from "yjs";
import type { Annotation } from "../../shared/types.js";
import {
  type DrawnBox,
  drawnBox,
  firstRowSpan,
  isTightAbove,
  rowEnd,
  rowPass,
} from "../editor/drawn-box.js";
import { drawableRanges } from "../editor/extensions/annotation.js";
import { annotationToPmRange, pmAnchorLookup } from "../positions.js";

export interface MarginPositions {
  /** Vertical offset in pixels from the positioning layer's top, keyed by annotation id. */
  readonly byId: ReadonlyMap<string, number>;
  /**
   * Where the leader line meets the text: just under the first row of the anchored
   * text, from the same origin. Only for drawing. Cards are placed, crowded and
   * spread by `byId`; a row's height must not move them. Missing for one whose
   * words are gone: it keeps its card, and a line would lead to other text.
   */
  readonly rowYById: ReadonlyMap<string, number>;
  /** Where the words are, for each line that runs on to them. */
  readonly reachById: ReadonlyMap<string, LeaderReach>;
  /** How far short of the column's right edge each one's row of text stops. Missing
   *  where something else stands to the right of it. */
  readonly rowEndById: ReadonlyMap<string, number>;
  /** The pending annotation that a mark in the text belongs to: the shortest,
   *  where several overlap. A click ranks by type instead (`handleEditorClick`),
   *  because it can also land on a highlight, which has no card here. */
  idAt: (mark: Element) => string | null;
}

type PmRange = { from: number; to: number };

/** How far in from each edge of the text column the words on the first row are. */
export interface LeaderReach {
  readonly fromLeft: number;
  readonly fromRight: number;
  /** How far the line beside them is under their underline. */
  readonly drop: number;
}

export interface CreateMarginPositionsOpts {
  getEditor: () => TiptapEditor | null;
  getYdoc: () => Y.Doc | null;
  getAnnotations: () => readonly Annotation[];
  getLayerEl: () => HTMLElement | null;
  /** When false, the composable parks itself: no listeners, no recompute. */
  getEnabled: () => boolean;
  /**
   * Settings that show, hide or resize text by CSS alone. That sends no
   * transaction, and a document shorter than the window doesn't resize the layer
   * either.
   */
  getTextVisibility: () => unknown;
  /** Whose lines run on to their words: every one's, or only the lit one's. */
  getReachIds: () => "all" | string | null;
  /** Whose lines, at rest, start where their row of text stops. */
  getRowEndIds: () => ReadonlySet<string>;
}

export interface ComputeResult {
  positions: Map<string, number>;
  /** See `MarginPositions.rowYById`. `recompute` then takes out the ones without a mark. */
  rowYs: Map<string, number>;
  /** Annotations whose range resolved (i.e. we tried to read coords). */
  attempted: number;
  /** Of those attempted, how many threw from the position lookup. */
  thrown: number;
}

/** App's text column: its edges are where the leader lines stop at rest. */
const CONTENT_TRACK = ".editor-content-track";
/** Clear of the underlines comments draw, which end 3px down: a line on top of them
 *  reads as one, and hides those of other comments on the row. */
const ROW_GAP_PX = 5;
/** From the middle of an underline down to the line beside it. */
const UNDERLINE_ABOVE_PX = 3;
/** A row of text; `isTight`: see `isTightAbove`. */
type LeaderRow = Pick<DrawnBox, "top" | "bottom"> & { readonly isTight?: boolean };
/** No line of text is this tall: it is a picture, a table or a whole block. */
const TALL_BOX_PX = 120;
const TALL_BOX_INSET_PX = 12;

/**
 * The height at which a leader line leaves the text: under the row, so the line
 * runs along the underline, or level with it where the next row is too close. The bottom of something tall can be a
 * screen away from the card, so there it is near the top instead.
 */
export function leaderRowY(box: LeaderRow): number {
  if (isTall(box)) return box.top + TALL_BOX_INSET_PX;
  return box.bottom + ROW_GAP_PX - (box.isTight ? UNDERLINE_ABOVE_PX : 0);
}

function isTall({ top, bottom }: Pick<DrawnBox, "top" | "bottom">): boolean {
  return bottom - top > TALL_BOX_PX;
}

/**
 * Pure helper: compute per-annotation top offsets relative to a layer.
 *
 * Extracted from `createMarginPositions` so the loop body is unit-testable
 * without a live Tiptap view or Svelte effect root.
 *
 * - Annotations whose range fails to resolve are silently skipped (not counted
 *   as attempted — they're not anchor-staleness signals).
 * - `boxOf` throws on stale/mid-transaction positions → counted as
 *   `thrown` so the caller can detect systemic failure (e.g. detached view).
 * - A non-finite top (NaN/Infinity from degenerate layout) is skipped — it
 *   would render as `top: NaNpx` and defeat the `mapsEqual` tolerance check
 *   (NaN-vs-anything is always "unequal", causing per-frame re-render storms).
 *
 * `getLayerTop` is read per iteration (not once before the loop) so the layer
 * rect and each annotation's `boxOf` read always observe the same layout.
 * Today this is defensive, not load-bearing: the loop is synchronous (JS
 * run-to-completion) and `boxOf` is a read-only call (it may force a
 * layout reflow, but writes nothing), so nothing invalidates layout mid-loop
 * and a read-once `layerTop` would be identical. The per-call read future-proofs
 * the invariant against a DOM write ever being introduced *between* iterations
 * (it does not guard a write placed before `boxOf` within one iteration),
 * and makes the read-consistency contract explicit.
 */
export function _computeNextPositionsForTesting(
  annotations: readonly Annotation[],
  resolveRange: (ann: Annotation) => PmRange | null,
  boxOf: (range: PmRange) => LeaderRow,
  getLayerTop: () => number,
): ComputeResult {
  const positions = new Map<string, number>();
  const rowYs = new Map<string, number>();
  let attempted = 0;
  let thrown = 0;
  for (const ann of annotations) {
    const range = resolveRange(ann);
    if (!range) continue;
    attempted++;
    try {
      const box = boxOf(range);
      if (!Number.isFinite(box.top) || !Number.isFinite(box.bottom)) continue;
      const layerTop = getLayerTop();
      positions.set(ann.id, box.top - layerTop);
      rowYs.set(ann.id, leaderRowY(box) - layerTop);
    } catch {
      thrown++;
    }
  }
  return { positions, rowYs, attempted, thrown };
}

export interface Scheduler {
  schedule: () => void;
  cancel: () => void;
}

/**
 * rAF-throttled callback runner. One pending frame at a time; `cancel`
 * aborts the pending frame without running the callback.
 *
 * Extracted for unit-testability — `vi.useFakeTimers({ toFake:
 * ['requestAnimationFrame', 'cancelAnimationFrame'] })` can drive it.
 */
export function createScheduler(fn: () => void): Scheduler {
  let rafId: number | null = null;
  return {
    schedule(): void {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        fn();
      });
    },
    cancel(): void {
      if (rafId === null) return;
      cancelAnimationFrame(rafId);
      rafId = null;
    },
  };
}

/**
 * Computes vertical offsets for margin-view annotation bubbles.
 *
 * Each offset is the bubble's `top` relative to a positioning layer that wraps
 * the editor. Because the layer scrolls together with the editor content,
 * scroll position is NOT a recompute trigger — only doc transactions and
 * layout reflows are.
 *
 * Failure modes handled:
 *   - the lookup throws on positions inside deleted/mid-transaction nodes →
 *     that annotation is skipped for the frame, others still render.
 *   - 100% of attempted anchors throwing → systemic (detached view, post-reload
 *     Y.Doc swap); emit a single warn per recompute.
 *   - Non-finite coords → skipped before the mapsEqual tolerance can be
 *     defeated by NaN comparisons.
 *   - Effect depth: the last-value guard (`mapsEqual`) prevents floating-point
 *     jitter from re-triggering `$effect`s downstream.
 */
export function createMarginPositions(opts: CreateMarginPositionsOpts): MarginPositions {
  let byId = $state<Map<string, number>>(new Map());
  let rowYById = $state<Map<string, number>>(new Map());
  let reachById = $state<Map<string, LeaderReach>>(new Map());
  let rowEndById = $state<Map<string, number>>(new Map());
  /** Where the last pass found each pending annotation, good for as long as the
   *  document is the same object. */
  let found: { doc: PmNode; ranges: Map<string, PmRange> } | null = null;

  function clear(): void {
    found = null;
    if (reachById.size > 0) reachById = new Map();
    if (rowEndById.size > 0) rowEndById = new Map();
    if (byId.size > 0) byId = new Map();
    if (rowYById.size > 0) rowYById = new Map();
  }

  function recompute(): void {
    if (!opts.getEnabled()) {
      clear();
      return;
    }
    const editor = opts.getEditor();
    const layer = opts.getLayerEl();
    const ydoc = opts.getYdoc();
    if (!editor || !layer || !ydoc) {
      clear();
      return;
    }

    const annotations = opts.getAnnotations();
    // One lookup for the pass: this runs on every editor transaction, and a
    // walk per endpoint cost seconds per keystroke on a large document.
    const pmDoc = editor.state.doc;
    const lookup = pmAnchorLookup(ydoc, pmDoc);
    const seen = new Map<Element, DrawnBox>();
    const ranges = new Map<string, PmRange>();
    const isDrawable = drawableRanges(pmDoc);
    const wordless: string[] = [];
    found = { doc: pmDoc, ranges };
    const boxes = new Map<PmRange, DrawnBox>();
    const { positions, rowYs, attempted, thrown } = _computeNextPositionsForTesting(
      annotations,
      (ann) => {
        const range = annotationToPmRange(ann, pmDoc, ydoc, lookup);
        if (range && !isDrawable(ann, range)) wordless.push(ann.id);
        else if (range && ann.status === "pending") ranges.set(ann.id, range);
        return range;
      },
      (range) => {
        const box = drawnBox(editor.view, range.from, range.to, seen);
        boxes.set(range, box);
        const { top, bottom } = box;
        return { top, bottom, isTight: isTightAbove(editor.view, range.from, box) };
      },
      () => layer.getBoundingClientRect().top,
    );

    for (const id of wordless) rowYs.delete(id);

    if (attempted > 0 && thrown === attempted) {
      console.warn(
        `[margin] position lookup threw for all ${attempted} annotations — view may be detached`,
      );
    }

    // Each on its own: larger text leaves the first line's top where it was and
    // moves the bottom of its row.
    if (!mapsEqual(byId, positions, isNear)) byId = positions;
    if (!mapsEqual(rowYById, rowYs, isNear)) rowYById = rowYs;
    measureReach(boxes);
    measureRowEnds(boxes);
  }

  /** `boxes`: what a pass that has just run measured, in the same layout. */
  function measureReach(boxes: ReadonlyMap<PmRange, DrawnBox> = new Map()): void {
    const next = readReach(boxes);
    if (!mapsEqual(reachById, next, isSameReach)) reachById = next;
  }

  /** Apart from `measureReach`, which runs each time another card is pointed at:
   *  that moves no row, and this reads the whole block around each one. */
  function measureRowEnds(boxes: ReadonlyMap<PmRange, DrawnBox> = new Map()): void {
    const next = readRowEnds(boxes);
    if (!mapsEqual(rowEndById, next, isNear)) rowEndById = next;
  }

  function readReach(boxes: ReadonlyMap<PmRange, DrawnBox>): Map<string, LeaderReach> {
    const wanted = opts.getReachIds();
    if (wanted === null) return new Map();
    const scratch = [document.createRange(), document.createRange()] as const;
    const isWanted = (id: string): boolean => wanted === "all" || wanted === id;
    return readRows(boxes, isWanted, ({ view }, column, { from, to }, row) => {
      const span = firstRowSpan(view, from, to, row, scratch);
      return (
        span && {
          fromLeft: span.left - column.left,
          fromRight: column.right - span.right,
          drop: isTightAbove(view, from, row) ? 0 : UNDERLINE_ABOVE_PX,
        }
      );
    });
  }

  function readRowEnds(boxes: ReadonlyMap<PmRange, DrawnBox>): Map<string, number> {
    const wanted = opts.getRowEndIds();
    if (wanted.size === 0) return new Map();
    const pass = rowPass();
    let contentRight: number | undefined;
    const isWanted = (id: string): boolean => wanted.has(id);
    return readRows(boxes, isWanted, ({ view }, column, { from }, row) => {
      // Not the column's edge: a .pmd page has a wide border of its own.
      contentRight ??=
        view.dom.getBoundingClientRect().right -
        Number.parseFloat(getComputedStyle(view.dom).paddingRight || "0");
      const end = rowEnd(view, from, row, contentRight, pass);
      return end === null ? null : column.right - end;
    });
  }

  /** Runs `read` for the first row of each wanted annotation that has one, and keeps its answers. */
  function readRows<T>(
    boxes: ReadonlyMap<PmRange, DrawnBox>,
    isWanted: (id: string) => boolean,
    read: (editor: TiptapEditor, column: DOMRect, range: PmRange, row: DrawnBox) => T | null,
  ): Map<string, T> {
    const answers = new Map<string, T>();
    const editor = opts.getEditor();
    const track = opts.getLayerEl()?.querySelector(CONTENT_TRACK);
    // A newer document has a full pass on its way, which ends here.
    if (!editor || !track || found?.doc !== editor.state.doc) return answers;
    const column = track.getBoundingClientRect();
    const seen = new Map<Element, DrawnBox>();
    for (const [id, range] of found.ranges) {
      if (!isWanted(id)) continue;
      try {
        const row = boxes.get(range) ?? drawnBox(editor.view, range.from, range.to, seen);
        const answer = isTall(row) ? null : read(editor, column, range, row);
        if (answer !== null) answers.set(id, answer);
      } catch {
        // Stale position, as in the pass above. The line stops at the edge.
      }
    }
    return answers;
  }

  function idAt(mark: Element): string | null {
    const editor = opts.getEditor();
    if (!editor || found?.doc !== editor.state.doc) return null;
    if (!editor.view.dom.contains(mark)) return null;
    // Not the id on the mark: of several that overlap, it names one. ProseMirror
    // splits a mark wherever another starts or ends, so its start speaks for all
    // of it. A point of the window can't tell the end of one from the start of the next.
    const pos = editor.view.posAtDOM(mark, 0);
    let best: { id: string; length: number } | null = null;
    for (const [id, { from, to }] of found.ranges) {
      if (pos < from || pos >= to || (best && best.length <= to - from)) continue;
      best = { id, length: to - from };
    }
    return best?.id ?? null;
  }

  const scheduler = createScheduler(recompute);
  const reachScheduler = createScheduler(() => measureReach());
  const scrollScheduler = createScheduler(() => {
    measureReach();
    measureRowEnds();
  });

  // Wire/teardown listeners when editor or layer becomes available (or disabled flips).
  $effect(() => {
    if (!opts.getEnabled()) return;
    const editor = opts.getEditor();
    const layer = opts.getLayerEl();
    if (!editor || !layer) return;

    const onTx = (): void => scheduler.schedule();
    editor.on("transaction", onTx);

    const ro = new ResizeObserver(() => scheduler.schedule());
    ro.observe(layer);
    // A narrower or wider column rewraps the text inside a layer of the same size.
    const track = layer.querySelector(CONTENT_TRACK);
    if (track) ro.observe(track);
    // Captured: a wide table or formula scrolls sideways inside the page. A card
    // can scroll too, and that moves no text.
    const onScroll = (e: Event): void => {
      if (track?.contains(e.target as Node)) scrollScheduler.schedule();
    };
    // A font that arrives late changes the rows, and maybe nothing's size.
    const onFonts = (): void => scheduler.schedule();
    document.fonts?.addEventListener("loadingdone", onFonts);
    layer.addEventListener("scroll", onScroll, { capture: true, passive: true });

    scheduler.schedule();

    return () => {
      editor.off("transaction", onTx);
      ro.disconnect();
      layer.removeEventListener("scroll", onScroll, { capture: true });
      document.fonts?.removeEventListener("loadingdone", onFonts);
      found = null;
      scheduler.cancel();
      reachScheduler.cancel();
      scrollScheduler.cancel();
    };
  });

  $effect(() => {
    void opts.getReachIds();
    reachScheduler.schedule();
  });

  // Recompute when the annotation set changes (additions, deletions, edits), or
  // when a setting shows, hides or resizes text.
  $effect(() => {
    void opts.getAnnotations();
    void opts.getTextVisibility();
    void opts.getRowEndIds();
    scheduler.schedule();
  });

  return {
    get byId() {
      return byId;
    },
    get rowYById() {
      return rowYById;
    },
    get reachById() {
      return reachById;
    },
    get rowEndById() {
      return rowEndById;
    },
    idAt,
  };
}

/**
 * Equal within a 0.5px tolerance. Subpixel jitter from layout reflow should
 * NOT trigger downstream re-renders.
 *
 * Exported for unit testing only.
 */
export function _mapsEqualForTesting(
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>,
): boolean {
  return mapsEqual(a, b, isNear);
}

const isNear = (a: number, b: number): boolean => Math.abs(a - b) <= 0.5;

const isSameReach = (a: LeaderReach, b: LeaderReach): boolean =>
  isNear(a.fromLeft, b.fromLeft) && isNear(a.fromRight, b.fromRight) && a.drop === b.drop;

function mapsEqual<T>(
  a: ReadonlyMap<string, T>,
  b: ReadonlyMap<string, T>,
  isSame: (a: T, b: T) => boolean,
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const bv = b.get(k);
    if (bv === undefined || !isSame(bv, v)) return false;
  }
  return true;
}
