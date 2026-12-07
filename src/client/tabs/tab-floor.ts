/**
 * Adaptive per-tab width floor (`uniformTabWidth: false`). Pure DOM
 * measurement over a live `.tab-flip` wrapper — shared by two callers that
 * need the SAME number at two different times:
 *   - DocumentTabs' post-render `$effect`, which floors every open tab
 *     (writes the result as each wrapper's inline `min-width`).
 *   - cardMotion's `tabEnter`, which needs it synchronously at transition
 *     SETUP time (during Svelte's render/DOM-patch pass, strictly before
 *     `$effect`s flush) for a tab the effect hasn't floored yet — see the
 *     `tabEnter` doc comment in `cardMotion.ts` for why.
 *
 * 142px is the uniform-mode width, kept when #2665 slimmed TabItem's chrome
 * (padding + borders, plus the owner mark and its gap when one shows: ~28px
 * without a mark, ~46px with one). The rest is filename — see the `.tab-flip`
 * CSS comment in DocumentTabs.svelte for the history and measured numbers.
 */
export const TAB_FLOOR_PX = 142;

/**
 * The least filename room an adaptive tab keeps (#2665). On hover the close
 * button and its fade cover the last 23px of the pill's content box (the close
 * starts 11px inside it, the 12px fade before that), and the name is centred,
 * so a name `w` wide in room `R` keeps `R/2 + w/2 - 23` visible. At R = 72 that
 * is at least `min(w, 24)` for every `w`: a short name stays whole or keeps
 * 24px. It bounds a value read from the shrink-wrapped name span, never one the
 * floor itself produced, so it cannot feed back into the measurement.
 */
export const TAB_MIN_NAME_PX = 72;

/**
 * Measures a single `.tab-flip` wrapper's adaptive floor: the smaller of
 * (its own chrome + natural filename width) and `TAB_FLOOR_PX`. Returns
 * `TAB_FLOOR_PX` when the wrapper's expected children aren't found (e.g. a
 * layout-less test DOM, or a tab structure this function doesn't recognize)
 * — uniform-when-unmeasurable beats silently-inert.
 */
export function measureTabFloor(wrapper: HTMLElement): number {
  const pill = wrapper.querySelector<HTMLElement>('[role="tab"]');
  const name = wrapper.querySelector<HTMLElement>('[data-testid^="tab-name-"]');
  // Renaming swaps the name span for an input whose own 80px minimum needs
  // the full floor; bail to it rather than measuring a node that isn't there.
  if (!pill || !name) return TAB_FLOOR_PX;

  // Chrome is NOT a constant and must not be derived as `pill − name`: a
  // floored tab carries slack, which that subtraction would count as chrome.
  // (Until #1736 that slack sat after the last child, parked there by
  // `flex-start`; since #2665 it lands in the name span's auto margins. The
  // conclusion is unchanged — the slack is still not chrome.) Sum the real
  // boxes — this also self-corrects for the 2px border delta between an
  // active and an inactive pill.
  const cs = getComputedStyle(pill);
  // Absolutely positioned children (the save indicator, the close button and
  // its fade, #2665) take no flex room and no gap, so they are dropped BEFORE
  // the gap count. happy-dom reports an empty `position`, so nothing is
  // skipped there, and the non-finite fallback below still applies.
  const kids = Array.from(pill.children).filter(
    (k): k is HTMLElement =>
      k instanceof HTMLElement && getComputedStyle(k).position !== "absolute",
  );
  let chrome =
    parseFloat(cs.paddingLeft) +
    parseFloat(cs.paddingRight) +
    parseFloat(cs.borderLeftWidth) +
    parseFloat(cs.borderRightWidth) +
    Math.max(0, kids.length - 1) * (parseFloat(cs.columnGap) || 0);
  // Every other in-flow child counts at its rendered width. The owner mark
  // (#2358 PR 5b) once counted at its CSS minimum, because a text badge gave up
  // its width first; since #2665 it is a fixed-size mark (`flex: none`), so its
  // rendered width, tag included, is what it takes.
  for (const k of kids) {
    if (k !== name) chrome += k.getBoundingClientRect().width;
  }

  // `scrollWidth` is integer-rounded, so a name that exactly fits can still
  // pick up an ellipsis; +1 buys that back. Read the cap off the span itself
  // rather than restating TabItem's 240px literal here.
  //
  // THIS READ IS THE WHOLE REASON THE NAME SPAN MAY NOT GROW (#1736), and it
  // is the canonical statement of that rule — TabItem points here rather than
  // restating it. `scrollWidth` is `max(scrolling area, padding box)`, so it
  // means "the filename's width" only while the span is shrink-wrapped.
  //
  // Grow the span and it reports the BOX instead, which makes this function
  // measure its own input. On the first pass every wrapper still carries only
  // the base `.tab-flip { min-width: TAB_FLOOR_PX }`, so a grown span reports
  // whatever is left of that wrapper (~80px on a short name, not the floor
  // itself) — and `chrome` above is BY CONSTRUCTION everything in the pill
  // except the name, so `chrome + nameNatural` just reconstructs the wrapper's
  // own width and the `Math.min` below clamps it to TAB_FLOOR_PX. That is
  // written back as the tab's inline floor, and the next pass reconstructs it
  // again. Adaptive mode silently becomes uniform mode — no flicker, no error,
  // every tab simply the same width.
  //
  // Whatever absorbs slack inside the pill therefore must not be this span;
  // TabItem uses auto margins on the name span itself, which resolve after flex
  // layout, count as 0 for `scrollWidth`, and are invisible to this measurement.
  const cap = parseFloat(getComputedStyle(name).maxWidth) || Number.POSITIVE_INFINITY;
  const nameNatural = Math.min(name.scrollWidth + 1, cap);
  const floor = Math.min(chrome + Math.max(nameNatural, TAB_MIN_NAME_PX), TAB_FLOOR_PX);
  // A layout-less DOM (happy-dom, which the unit tests run under) returns ""
  // from getComputedStyle for every length, so `chrome` is NaN and the write
  // below would emit "NaNpx" — an invalid declaration the browser drops on
  // the floor, leaving the tab silently unfloored. Fall back to the full
  // floor: uniform-when-unmeasurable beats silently-inert.
  return Number.isFinite(floor) ? floor : TAB_FLOOR_PX;
}
