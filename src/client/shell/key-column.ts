/**
 * Decides whether the Console theme shows its toolbar as a column of keys at
 * the right edge or as the ordinary row, and publishes the answer as
 * `data-console-keys` on <html>. Every rule for the column in
 * console-keys.css keys on that attribute.
 *
 * A media query can't make this choice: banners stack above the editor and
 * take height it cannot see, and keys squeezed below 24px stop being usable
 * targets.
 */

import { createSubscriber } from "svelte/reactivity";
import { measureConsoleBar } from "./console-bar-height";

const ATTR = "data-console-keys";
const MIN_WIDTH = 1101;
/** Eighteen 24px keys, the gaps between them and the corner piece above. */
export const KEY_COLUMN_MIN_HEIGHT = 598;
/** Height slack before an open column gives way, so a drag across the limit can't
 *  flicker. None on the width: the row's own rules start at exactly 1100px. */
const HYSTERESIS = 8;

export function keyColumnFits(
  space: { width: number; height: number; bannerBottom: number; footer: number },
  showing: boolean,
): boolean {
  // The column's own `top` in console-keys.css. A script can't read that sum
  // back: a custom property returns its calc() unresolved.
  const top = Math.max(56, space.bannerBottom) + 8;
  const free = space.height - top - space.footer;
  const slack = showing ? HYSTERESIS : 0;
  return space.width >= MIN_WIDTH && free >= KEY_COLUMN_MIN_HEIGHT - slack;
}

/** 0 while the row shows. */
let reserve = 0;
let notify = () => {};
// Not `$state`: the perf suite loads editor-stage, and so this file, as plain
// TypeScript, where a rune at module level throws.
const track = createSubscriber((update) => {
  notify = update;
});

function setReserve(px: number): void {
  reserve = px;
  notify();
}

/** Width at the right edge the column takes from everything else. */
export function keyColumnReserve(): number {
  track();
  return reserve;
}

/** Mount on the formatting bar: no bar, no column. */
export function keyColumn(_node: HTMLElement) {
  const root = document.documentElement;
  let showing = false;

  function update(): void {
    const styles = getComputedStyle(root);
    const px = (name: string) => Number.parseFloat(styles.getPropertyValue(name)) || 0;
    const fits = (bar: number) =>
      root.dataset.theme === "console" &&
      keyColumnFits(
        {
          width: window.innerWidth,
          height: window.innerHeight,
          bannerBottom: px("--tandem-banner-stack-bottom"),
          footer: Math.max(px("--tandem-status-clearance"), bar) + px("--tandem-space-3"),
        },
        showing,
      );
    let next = fits(px("--console-bar-height"));
    if (!next && !showing && fits(0)) {
      // Only the bar's extra rows are in the way. Without the column the left
      // frame is wider and the bar narrower, so the bar can need a row that it
      // wouldn't need beside the column. Ask with the column in place.
      root.setAttribute(ATTR, "");
      next = fits(measureConsoleBar());
    }
    root.toggleAttribute(ATTR, next);
    if (next === showing) return;
    showing = next;
    setReserve(next ? px("--console-keys-space") : 0);
  }

  update();
  // The banner and bar heights, theme and density are all published as attributes here.
  const observer = new MutationObserver(update);
  observer.observe(root, { attributeFilter: ["style", "data-theme", "data-density"] });
  window.addEventListener("resize", update);

  return {
    destroy(): void {
      observer.disconnect();
      window.removeEventListener("resize", update);
      root.removeAttribute(ATTR);
      setReserve(0);
    },
  };
}
