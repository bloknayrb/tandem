import type { Editor as TiptapEditor } from "@tiptap/core";
import type * as Y from "yjs";
import type { Annotation } from "../../shared/types.js";
import { type DrawnBox, drawnBox } from "../editor/drawn-box.js";
import { annotationToPmRange, pmAnchorLookup } from "../positions.js";

export interface MarginPositions {
  /** Vertical offset in pixels from the positioning layer's top, keyed by annotation id. */
  readonly byId: ReadonlyMap<string, number>;
  /**
   * Where the leader line meets the text: just under the first row of the anchored
   * text, from the same origin. Only for drawing. Cards are placed, crowded and
   * spread by `byId`; a row's height must not move them.
   */
  readonly rowYById: ReadonlyMap<string, number>;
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
}

export interface ComputeResult {
  positions: Map<string, number>;
  /** See `MarginPositions.rowYById`. Same keys as `positions`. */
  rowYs: Map<string, number>;
  /** Annotations whose range resolved (i.e. we tried to read coords). */
  attempted: number;
  /** Of those attempted, how many threw from the position lookup. */
  thrown: number;
}

/** Clear of the last pixel of the glyphs, level with the underline a comment draws. */
const ROW_GAP_PX = 2;
/** No line of text is this tall: it is a picture, a table or a whole block. */
const TALL_BOX_PX = 120;
const TALL_BOX_INSET_PX = 12;

/**
 * The height at which a leader line leaves the text: under the row, so the line
 * reads as a continuation of the underline. The bottom of something tall can be a
 * screen away from the card, so there it is near the top instead.
 */
export function leaderRowY({ top, bottom }: Pick<DrawnBox, "top" | "bottom">): number {
  return bottom - top > TALL_BOX_PX ? top + TALL_BOX_INSET_PX : bottom + ROW_GAP_PX;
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
  resolveRange: (ann: Annotation) => { from: number; to: number } | null,
  boxOf: (range: { from: number; to: number }) => Pick<DrawnBox, "top" | "bottom">,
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

  function clear(): void {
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
    const { positions, rowYs, attempted, thrown } = _computeNextPositionsForTesting(
      annotations,
      (ann) => annotationToPmRange(ann, pmDoc, ydoc, lookup),
      ({ from, to }) => drawnBox(editor.view, from, to, seen),
      () => layer.getBoundingClientRect().top,
    );

    if (attempted > 0 && thrown === attempted) {
      console.warn(
        `[margin] position lookup threw for all ${attempted} annotations — view may be detached`,
      );
    }

    // Each on its own: larger text leaves the first line's top where it was and
    // moves the bottom of its row.
    if (!mapsEqual(byId, positions)) byId = positions;
    if (!mapsEqual(rowYById, rowYs)) rowYById = rowYs;
  }

  const scheduler = createScheduler(recompute);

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
    const track = layer.querySelector(".editor-content-track");
    if (track) ro.observe(track);

    scheduler.schedule();

    return () => {
      editor.off("transaction", onTx);
      ro.disconnect();
      scheduler.cancel();
    };
  });

  // Recompute when the annotation set changes (additions, deletions, edits), or
  // when a setting shows, hides or resizes text.
  $effect(() => {
    void opts.getAnnotations();
    void opts.getTextVisibility();
    scheduler.schedule();
  });

  return {
    get byId() {
      return byId;
    },
    get rowYById() {
      return rowYById;
    },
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
  return mapsEqual(a, b);
}

function mapsEqual(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const bv = b.get(k);
    if (bv === undefined || Math.abs(bv - v) > 0.5) return false;
  }
  return true;
}
