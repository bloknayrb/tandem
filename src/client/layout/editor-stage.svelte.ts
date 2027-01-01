/**
 * Editor stage model (Phase 3.5).
 *
 * Owns the horizontal editor layout: a CSS Grid "stage" holding the editor
 * content track (reading-measure width) flanked by per-side margin-annotation
 * tracks, with `1fr` gutters centering the assembled block.
 *
 * Replaces the App.svelte width cascade (the old `editorMaxWidth` +
 * `MARGIN_VIEW_RESERVE_PX` global subtraction). The correctness fix over that
 * cascade: reserve is taken PER SIDE — only where a margin actually renders —
 * so opening a rail (which hides the margin on that side) no longer subtracts
 * phantom width from the content. With both rails open and margin view on, the
 * old code still subtracted the full both-sides reserve even though zero
 * margins rendered; the grid gives those cases their full content width.
 *
 * Stage B drives `--editor-measure` from the `editorMeasure` reading-measure
 * preset (ch widths, or `100%` for "full", `FULL_BESIDE_CARDS` beside cards). Stage C-1 adds the
 * full → narrow → stub → off width continuum (`widthMode`, a single global
 * `$state`) plus a per-side presence-collapse (a side with no pending
 * annotation hides while the other stays on); animated tracks land in Stage D.
 *
 * Factory invoked ONCE in App.svelte's `<script>` scope, mirroring
 * `createLayoutModel` (./model.svelte.ts). Returns getters so consumers see
 * reactivity through the settings/layout stores underneath. NOT a module-level
 * singleton — the internal `$effect` (width-mode hysteresis) must run inside a
 * component effect root.
 */

import { untrack } from "svelte";
import { holdPlaceAcross } from "../editor/hold-place.svelte.js";
import { EDITOR_MEASURE_CH, type EditorMeasure } from "../hooks/useTandemSettings";
import { consoleScaleReserve } from "../shell/console-scale.js";
import { keyColumnReserve } from "../shell/key-column.js";

/**
 * "Full" while annotation cards show: the text stops at 100 digits of the app font, and
 * the cards stand beside it instead of across a blank from its short lines. Never
 * below 848px, which a `.pmd` page needs and a narrow app font (Console's) would miss,
 * nor below "Wide", which Console's large text would otherwise carry past it.
 */
export const FULL_BESIDE_CARDS = `min(100%, max(calc(100ch * var(--tandem-text-scale, 1)), 848px, ${EDITOR_MEASURE_CH.wide}))`;

/**
 * The four margin-track density modes along the width continuum. The shrink
 * ladder is driven GLOBALLY by viewport width (`widthMode`); the model layers a
 * per-side presence-collapse to `off` on top (a side with no pending annotation
 * to render). Genuine per-side WIDTH divergence (different sizes per side) is
 * deferred to Stage E / #917 — see
 * docs/plans/2026-05-28-stage-c-cleave-locks.md §"Resolved forks" F1.
 */
export type MarginMode = "full" | "narrow" | "stub" | "off";

export interface MarginTrackGeometry {
  /** Bubble column width (px) — the track's MINIMUM since the elastic step. */
  readonly column: number;
  /**
   * Widest the column may grow into surplus gutter space (px). Equal to
   * `column` means "no elasticity" (`stub`, `off`).
   *
   * Elasticity exists because the stage grid's `1fr` gutters otherwise absorb
   * every pixel reclaimed by collapsing or narrowing a rail — at a 1600px
   * viewport with both rails collapsed and both margins `full` there is ~148px
   * of dead gutter per side. Wider cards are also SHORTER cards, so this
   * directly relieves the vertical crowding `marginPressure` handles.
   */
  readonly maxColumn: number;
  /** Edge inset between the column and the stage's outer edge (px). */
  readonly inset: number;
  /** Leader-line gap zone between the text edge and the column's near edge (px). */
  readonly gap: number;
}

/**
 * Per-mode track geometry — the single source of truth for column widths.
 * `full` is the shipped 240/8/24 (Stage A+B). `off` is all-zero: the grid track
 * collapses and the `1fr` gutters reabsorb it (the per-side presence/visibility
 * collapse lands here). The `narrow` (160) and `stub` (28) column widths are
 * visual-taste ESTIMATES landed pending a dogfood pass (Bryan greenlit landing
 * with estimates, 2026-05-28). `t2` in `marginModeThresholds` is sensitive to
 * `narrow.column`; re-assert the band-gap test if these widths change.
 */
export const MARGIN_TRACK_GEOMETRY: Record<MarginMode, MarginTrackGeometry> = {
  full: { column: 240, maxColumn: 400, inset: 8, gap: 24 },
  narrow: { column: 160, maxColumn: 240, inset: 8, gap: 24 },
  // A pip has nothing to gain from extra width.
  stub: { column: 28, maxColumn: 28, inset: 8, gap: 24 },
  // INVARIANT: `off` must stay all-zero INCLUDING `maxColumn`. A nonzero max
  // would let a presence-collapsed side reserve phantom width again — exactly
  // the defect the per-side reserve fixed. Pinned by a test.
  off: { column: 0, maxColumn: 0, inset: 0, gap: 0 },
};

/**
 * Total horizontal width a margin track reserves for a mode's geometry — the
 * track's MINIMUM.
 *
 * The `calc()` geometry in `MarginColumn` depends on this being exactly
 * `column + inset + gap` (it derives the leader inset as `100% - gap` and the
 * column width as `100% - inset - gap`). A test pins the identity so a future
 * geometry tweak cannot silently desync the CSS from this table.
 */
export function marginReservePx(geometry: MarginTrackGeometry): number {
  return geometry.column + geometry.inset + geometry.gap;
}

/** Total horizontal width a margin track may grow to, at full elasticity. */
export function marginReserveMaxPx(geometry: MarginTrackGeometry): number {
  return geometry.maxColumn + geometry.inset + geometry.gap;
}

// Full-mode layout constants, derived from `MARGIN_TRACK_GEOMETRY.full` so the
// table above is the single source of truth (a future tweak to full-mode
// geometry flows to every consumer). MarginColumn now reads per-side geometry
// from the model's `leftGeometry`/`rightGeometry` getters, not these constants;
// `RESERVE_PER_SIDE_PX` is the full-mode grid track (used by the threshold math).
export const MARGIN_VIEW_COLUMN_WIDTH_PX = MARGIN_TRACK_GEOMETRY.full.column; // 240
export const MARGIN_VIEW_RESERVE_PER_SIDE_PX = marginReservePx(MARGIN_TRACK_GEOMETRY.full); // 272

// Below this readable content width the margin tracks step down (and ultimately
// auto-hide) rather than squeeze the editor into an unreadable strip. A
// hysteresis band keeps a viewport drag through a boundary from flickering the
// tracks at 60fps. Stage C-1 turns the single full↔off `narrowSticky` cliff
// into the full → narrow → stub → off ladder via `marginModeThresholds` /
// `nextMarginMode`; animated track widths are Stage D.
export const MIN_EDITOR_WIDTH_PX = 480;
/**
 * How far past a boundary the window must widen before the margin steps back up
 * (#916). One value for all three boundaries, although the steps differ in size
 * (full to narrow moves the text by 160px, stub to off by 120px): what it guards
 * against is a hand resting on the window edge, and that wobble is the same few
 * pixels at every width. A larger band costs something, too: for that much of
 * the drag, a window with room for the wider margin does not show it. The bands
 * must stay narrower than the gaps between the thresholds (pinned in
 * `editor-stage.test.ts`).
 */
export const MARGIN_VIEW_HYSTERESIS_PX = 32;

/**
 * Width below which FULL margins (both sides) stop fitting above the min-editor
 * floor — the legacy full↔off auto-hide threshold. Retained as the `t1`
 * boundary of `marginModeThresholds` (below it, the mode steps to
 * `narrow`). Pure for unit-testability.
 */
export function narrowThresholdPx(railsWidthPx: number): number {
  return 2 * MARGIN_VIEW_RESERVE_PER_SIDE_PX + railsWidthPx + MIN_EDITOR_WIDTH_PX;
}

export interface MarginModeThresholds {
  /** Min viewport width for `full` margins both sides — the legacy auto-hide
   *  threshold (`=== narrowThresholdPx`). Below it: step to `narrow`. */
  readonly t1: number;
  /** Min viewport width for `narrow` margins. Below it: step to `stub`. */
  readonly t2: number;
  /** Min viewport width for `stub` margins. Below it: `off`. */
  readonly t3: number;
}

/**
 * Width thresholds for the mode continuum, parameterized by open-rail width.
 * Each `tN` = both-sides reserve at that mode + open rails + the min-editor
 * floor; below `tN` the margins can't hold that mode without squeezing the
 * editor under `MIN_EDITOR_WIDTH_PX`, so they step down. `t1` delegates to the
 * preserved `narrowThresholdPx` (full-mode reserve), keeping the legacy
 * full↔off boundary intact. With the shipped estimates (rails 0): t1=1024,
 * t2=864, t3=600 — band gaps 160 / 264, both wider than the 32px hysteresis so
 * adjacent deadbands never overlap. Pure for unit-testability.
 */
export function marginModeThresholds(railsWidthPx: number): MarginModeThresholds {
  const floor = railsWidthPx + MIN_EDITOR_WIDTH_PX;
  return {
    t1: narrowThresholdPx(railsWidthPx),
    t2: 2 * marginReservePx(MARGIN_TRACK_GEOMETRY.narrow) + floor,
    t3: 2 * marginReservePx(MARGIN_TRACK_GEOMETRY.stub) + floor,
  };
}

const MODE_RANK: Record<MarginMode, number> = { off: 0, stub: 1, narrow: 2, full: 3 };

/**
 * Hysteresis-damped transition along the full → narrow → stub → off continuum.
 * Sticky-band logic over four modes:
 *  - `shrink` = the WIDEST mode the raw thresholds permit at `w` (narrowing is
 *    immediate at `< tN`);
 *  - `widen`  = the widest mode permitted only after clearing `tN + hysteresis`
 *    (widening is sticky);
 *  - inside the deadband `[widen, shrink]` the previous mode holds.
 * Clamps on multi-band jumps in BOTH directions (a viewport snapped huge→tiny
 * lands at `off`, not one step down; tiny→huge lands at `full`). Pure for
 * testability.
 */
export function nextMarginMode(
  prev: MarginMode,
  viewportWidth: number,
  thresholds: MarginModeThresholds,
  hysteresisPx: number,
): MarginMode {
  const { t1, t2, t3 } = thresholds;
  const w = viewportWidth;
  const h = hysteresisPx;
  const shrink: MarginMode = w < t3 ? "off" : w < t2 ? "stub" : w < t1 ? "narrow" : "full";
  const widen: MarginMode =
    w > t1 + h ? "full" : w > t2 + h ? "narrow" : w > t3 + h ? "stub" : "off";
  // shrink rank >= widen rank always (widen uses higher thresholds), so the
  // deadband [widen, shrink] is well-formed.
  if (MODE_RANK[prev] > MODE_RANK[shrink]) return shrink; // too wide for width → clamp down
  if (MODE_RANK[prev] < MODE_RANK[widen]) return widen; // width cleared widen band → step up
  return prev; // inside the deadband
}

/**
 * The user's margin intent after the right-panel rule: margin view is on, and
 * not suppressed by the pinned right panel (`hideMarginWithRightPanel`). The
 * right-rail input is the PINNED state only — a hover-revealed or reveal-open
 * panel floats over the editor and leaves the margins in place. The left rail
 * (the outline) never hides margins (#892). Pure for unit-testability.
 */
export function marginViewActive(
  marginView: boolean,
  hideWithRightRail: boolean,
  rightRailVisible: boolean,
): boolean {
  return marginView && !(hideWithRightRail && rightRailVisible);
}

/** Base (pre-presence) mode. Pure for unit-testability. */
export function resolveBaseMode(marginOn: boolean, widthMode: MarginMode): MarginMode {
  return marginOn ? widthMode : "off";
}

/**
 * Per-side mode after presence-collapse: a side with no pending
 * annotation to render collapses to `off` while the other keeps `baseMode`.
 * Pure for unit-testability — presence is a stable binary input, never derived from the track width it
 * produces, so this never closes a feedback loop. See cleave-locks F1 amendment.
 */
export function resolveSideMode(baseMode: MarginMode, hasPending: boolean): MarginMode {
  return hasPending ? baseMode : "off";
}

export interface StageLayerStyleInput {
  /** Left grid-track MINIMUM width (px) = the left side's mode geometry
   *  total (`marginReservePx`); 0 when that side is `off` (hidden or
   *  empty-collapsed). */
  leftReservePx: number;
  /** Right grid-track minimum width (px). See `leftReservePx`. */
  rightReservePx: number;
  /** Left track's elastic ceiling (px) = `marginReserveMaxPx`. */
  leftReserveMaxPx: number;
  /** Right track's elastic ceiling (px). */
  rightReserveMaxPx: number;
  /** Content reading measure as a CSS length: `EDITOR_MEASURE_CH`, or
   *  `FULL_BESIDE_CARDS`. */
  measure: string;
  /** A side that shows alone may grow into the whole surplus, not half of it.
   *  Only for "full", so the cards of a chosen reading width stay as they are. */
  growsAlone?: boolean;
}

/**
 * Inline style for the `marginLayerEl` stage container: a CSS Grid.
 *
 * The grid is present even with margins off (tracks collapse to 0), so toggling
 * margins is a track-width change rather than a display-mode swap — content
 * centering stays put and track widths become animatable (Stage D). Each
 * track's width is its side's `marginReservePx`, so a `narrow`/`stub`/
 * empty-collapsed side renders the right (or zero) width.
 *
 * INVARIANT: the stage carries NO padding/border. `useMarginPositions` reads
 * `layer.getBoundingClientRect().top` (border-box top) as the bubble origin;
 * any padding-/border-top would push the grid row below that origin and offset
 * every bubble by that amount. Keep spacing on `.editor-scroll` (the parent),
 * never here. The `.margin-track` cells carry the same no-padding/border rule.
 *
 * Pure (no runes) so it can be unit-tested across the geometry matrix.
 */
export function stageLayerStyle(input: StageLayerStyleInput): string {
  const isAlone = input.leftReservePx === 0 || input.rightReservePx === 0;
  const sharers = input.growsAlone && isAlone ? 1 : 2;
  return (
    `--editor-measure: ${input.measure}; ` +
    `--margin-left-track: ${input.leftReservePx}px; ` +
    `--margin-right-track: ${input.rightReservePx}px; ` +
    `--margin-left-track-max: ${input.leftReserveMaxPx}px; ` +
    `--margin-right-track-max: ${input.rightReserveMaxPx}px; ` +
    "display: grid; align-items: stretch; " +
    "grid-template-columns: minmax(0, 1fr) " +
    `${elasticTrack("left", sharers)} ` +
    "minmax(0, var(--editor-measure)) " +
    `${elasticTrack("right", sharers)} ` +
    "minmax(0, 1fr);"
  );
}

/**
 * Elastic margin track: grows from its base reserve toward its ceiling, but ONLY
 * into surplus gutter space.
 *
 * **The `clamp()` is load-bearing — a plain `minmax(base, max)` is wrong.** CSS
 * Grid's "Maximize Tracks" step distributes free space among non-flexible
 * growable tracks (the `1fr` gutters are frozen at their base for that step), so
 * an unguarded max lets the margin tracks grow at the CONTENT track's expense —
 * its min is `0` by design so it can shrink. Measured in Chromium: naive
 * `minmax` squeezes the content track from 556px to 236px at a 1100px stage, and
 * 516→356 at 900px. With the `clamp()`, `(100% - measure) / 2` collapses onto the
 * base wherever there is no genuine surplus, so the track is fixed at exactly
 * today's value and behaviour is byte-identical; where there IS surplus the
 * margin grows and the content track still resolves to exactly the measure.
 *
 * That content-width-neutrality is also what keeps this out of the reactive
 * cycle: track width → content width → `coordsAtPos` → raw tops → crowding
 * WOULD be a real cycle through raw positions (the "density → pressure → mode"
 * idea rejected in `cleave-locks.md`). It is closed only because the elastic max
 * is exactly the surplus, so the content track never moves. **Never express this
 * ceiling as anything other than the surplus.**
 *
 * `sharers`: how many tracks may claim the surplus. One only when the other
 * track is 0, so together they never claim more than there is.
 */
function elasticTrack(side: "left" | "right", sharers: 1 | 2): string {
  const base = `var(--margin-${side}-track)`;
  const max = `var(--margin-${side}-track-max)`;
  return `minmax(${base}, clamp(${base}, (100% - var(--editor-measure)) / ${sharers}, ${max}))`;
}

export interface CreateEditorStageModelOpts {
  /** `settings.marginView` — the user's on/off intent. */
  getMarginView: () => boolean;
  /** `settings.hideMarginWithRightPanel` — hide both margins while the right
   *  rail is pinned open (see `marginViewActive`). */
  getHideWithRightRail: () => boolean;
  /** `settings.editorMeasure` — the reading-measure preset (→ ch width / `100%`). */
  getEditorMeasure: () => EditorMeasure;
  /** PINNED rail visibility per side (never hover-float). Feeds the
   *  mode-threshold width budget (open rails shrink the editor). Since #892 a
   *  rail no longer hides the margin on its own side; the right rail hides
   *  BOTH margins only through `getHideWithRightRail`. */
  getLeftRailVisible: () => boolean;
  getRightRailVisible: () => boolean;
  /** Live viewport width (drives the mode continuum thresholds). */
  getViewportWidth: () => number;
  /** Whether the LEFT margin side (private notes) has any PENDING annotation to
   *  render. Drives presence-collapse: an empty side's track goes to `off`.
   *  MUST read the UNGATED annotation source (e.g. `visibleAnnotations`),
   *  applying the same type/author split + `status === "pending"` predicate the
   *  column renders — NEVER the `effectivelyOn`-gated render arrays, which would
   *  close a `$derived` cycle through `effectivelyOn`. Excludes the column's
   *  `positions.has` gate (also `effectivelyOn`-gated). See stage-c1 plan
   *  [MF-11]. */
  getLeftHasPending: () => boolean;
  /** Whether the RIGHT margin side (outbound comments + imports) has any PENDING
   *  annotation to render. See `getLeftHasPending`. */
  getRightHasPending: () => boolean;
  /** Persisted-at-mount rail widths (stable; NOT the live drag width — see #683). */
  leftRailWidthPx: number;
  rightRailWidthPx: number;
}

export interface EditorStageModel {
  /** Some margin renders (either side on). */
  readonly effectivelyOn: boolean;
  /** A margin renders on the left (`leftMode !== "off"`). */
  readonly leftVisible: boolean;
  /** A margin renders on the right (`rightMode !== "off"`). */
  readonly rightVisible: boolean;
  /** Resolved LEFT-side mode (width continuum, presence-clamped).
   *  `off` when hidden or empty-collapsed. */
  readonly leftMode: MarginMode;
  /** Resolved RIGHT-side mode. See `leftMode`. */
  readonly rightMode: MarginMode;
  /** Track geometry for the LEFT side = `MARGIN_TRACK_GEOMETRY[leftMode]`. */
  readonly leftGeometry: MarginTrackGeometry;
  /** Track geometry for the RIGHT side. */
  readonly rightGeometry: MarginTrackGeometry;
  /** Inline style for the `marginLayerEl` stage container. */
  readonly layerStyle: string;
}

export function createEditorStageModel(opts: CreateEditorStageModelOpts): EditorStageModel {
  const railsWidthPx = $derived(
    (opts.getLeftRailVisible() ? opts.leftRailWidthPx : 0) +
      (opts.getRightRailVisible() ? opts.rightRailWidthPx : 0) +
      keyColumnReserve() +
      consoleScaleReserve(),
  );
  const thresholds = $derived(marginModeThresholds(railsWidthPx));

  // Global width-driven mode. Like the old `narrowSticky`, the hysteresis read
  // needs the prior value, so this is `$state` written from a SINGLE guarded
  // `$effect` keyed on width — NOT a pure `$derived`. A one-way
  // rail→width→mode flow that never writes back to rail/settings state (the
  // narrow-collapse must not clobber the user's persisted panel visibility).
  // This is the ONLY loop-prone part of the model (cleave-locks F2: one
  // `$state`, one `$effect`); the per-side modes below are pure `$derived`.
  let widthMode = $state<MarginMode>("full");
  $effect(() => {
    const w = opts.getViewportWidth();
    const t = thresholds;
    // Read the prior value via `untrack` so `widthMode` is NOT a tracked
    // dependency of this effect; otherwise the write below would re-trigger it.
    // Tracked deps stay exactly {viewport width, thresholds}.
    const prev = untrack(() => widthMode);
    const next = nextMarginMode(prev, w, t, MARGIN_VIEW_HYSTERESIS_PX);
    // Literal last-value guard (`feedback_svelte_effect_depth_guard`): without
    // it the write re-enters under ResizeObserver chatter even though the value
    // has settled, tripping `effect_update_depth_exceeded`.
    if (next === prev) return;
    widthMode = next;
  });

  const marginOn = $derived(
    marginViewActive(opts.getMarginView(), opts.getHideWithRightRail(), opts.getRightRailVisible()),
  );
  const baseMode = $derived(resolveBaseMode(marginOn, widthMode));

  // Presence-collapse (cleave-locks F1 amendment, Bryan
  // 2026-05-28): a side with no pending annotation to render collapses to `off`
  // while the other keeps `baseMode`. Pure `$derived` over the helper — presence
  // is a stable binary input (it cannot be changed by the track width it
  // produces), so no feedback loop and no hysteresis. CONSEQUENCE: the per-side
  // getters NO LONGER satisfy `leftVisible === rightVisible` — that A/B-era
  // invariant is retired here. Genuine per-side WIDTH divergence stays deferred
  // to Stage E / #917.
  const leftMode = $derived(resolveSideMode(baseMode, opts.getLeftHasPending()));
  const rightMode = $derived(resolveSideMode(baseMode, opts.getRightHasPending()));

  const leftVisible = $derived(leftMode !== "off");
  const rightVisible = $derived(rightMode !== "off");
  const effectivelyOn = $derived(leftVisible || rightVisible);
  const leftGeometry = $derived(MARGIN_TRACK_GEOMETRY[leftMode]);
  const rightGeometry = $derived(MARGIN_TRACK_GEOMETRY[rightMode]);

  // Per-session breadcrumb set: each bogus value warns once, not per-frame.
  // The lookup runs inside a `$derived` that re-evaluates on viewport / rail
  // / settings changes; a hot-path warn loop would drown other signals.
  const warnedMeasures = new Set<string>();
  const isFullBesideCards = $derived(effectivelyOn && opts.getEditorMeasure() === "full");
  const layerStyle = $derived(
    stageLayerStyle({
      growsAlone: isFullBesideCards,
      leftReservePx: marginReservePx(leftGeometry),
      rightReservePx: marginReservePx(rightGeometry),
      leftReserveMaxPx: marginReserveMaxPx(leftGeometry),
      rightReserveMaxPx: marginReserveMaxPx(rightGeometry),
      // Belt-and-suspenders fallback. The on-load + on-write validators in
      // useTandemSettings already coerce a bogus value to DEFAULTS, so this
      // `??` only triggers if a TS-violating cast slips one through. Without
      // the fallback the grid track would render `--editor-measure: undefined`
      // — invalid CSS the browser silently ignores, producing a broken layout
      // with no console signal. The warn below is the tripwire: reaching here
      // means an `as EditorMeasure` cast bypassed both validators, which is a
      // real bug worth flagging, not silently patching over.
      measure: (() => {
        if (isFullBesideCards) return FULL_BESIDE_CARDS;
        const m = opts.getEditorMeasure();
        const ch = EDITOR_MEASURE_CH[m];
        if (ch === undefined && !warnedMeasures.has(m as string)) {
          warnedMeasures.add(m as string);
          console.warn(
            `[tandem] editorMeasure=${JSON.stringify(m)} not in EDITOR_MEASURE_CH; falling back to comfortable. Both useTandemSettings validators should have coerced this upstream — a TS-violating cast slipped past them.`,
          );
        }
        return ch ?? EDITOR_MEASURE_CH.comfortable;
      })(),
    }),
  );
  // Claude's first comment can rewrap the whole document while the user types.
  holdPlaceAcross(() => layerStyle);

  return {
    get effectivelyOn() {
      return effectivelyOn;
    },
    get leftVisible() {
      return leftVisible;
    },
    get rightVisible() {
      return rightVisible;
    },
    get leftMode() {
      return leftMode;
    },
    get rightMode() {
      return rightMode;
    },
    get leftGeometry() {
      return leftGeometry;
    },
    get rightGeometry() {
      return rightGeometry;
    },
    get layerStyle() {
      return layerStyle;
    },
  };
}
