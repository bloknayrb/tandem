/**
 * The two hidden boxes the page pass measures the window with. These are the
 * plugin's only inline style writes besides the underlay's placement
 * (`pmd-page-css.test.ts` holds the list): each is a fixed literal on a
 * throwaway, `aria-hidden` box that is removed before it can paint, never a
 * length on the document's own text (ADR-063 rule 9).
 */

import { PMD_FACE_FAMILY } from "../../../shared/pmd/edit-on-pages.js";
import {
  advancesWholePixel,
  WHOLE_PIXEL_PROBE_REPEAT,
  WHOLE_PIXEL_PROBE_SIZES,
} from "../../../shared/pmd/page-readback.js";

/** Thrown by the page pass where the window draws whole-pixel advances (ADR-063 rule 6). */
export class WholePixelAdvances extends Error {
  constructor() {
    super("this window rounds glyph advances to whole pixels");
    this.name = "WholePixelAdvances";
  }
}

/**
 * The window's scale from CSS px to rect px. The box is 960 px, a whole
 * number of px at every checked zoom step, so its snapped width does not skew
 * the scale (the fidelity check's own 10 px box once did, at 2/3).
 */
export function probeScale(): number {
  const box = hiddenBox("div");
  box.style.cssText = "position:absolute;left:0;top:0;width:960px;height:1px;visibility:hidden";
  document.body.append(box);
  const s = box.getBoundingClientRect().width / 960;
  box.remove();
  return s;
}

/**
 * Whether the window draws `glyph` in `family` at whole-pixel advances, the
 * same probe as the fidelity check's (`advancesWholePixel`, rule 6): such a
 * window cannot place words to the record. `family` must be a generated face
 * family, so it cannot carry CSS of its own into the font shorthand.
 */
export function probeWholePixel(family: string, glyph: string): boolean {
  if (!PMD_FACE_FAMILY.test(family)) throw new Error("not a generated face family");
  const widths = WHOLE_PIXEL_PROBE_SIZES.map((size) => {
    const span = hiddenBox("span");
    span.style.cssText = `position:absolute;left:0;top:0;white-space:pre;visibility:hidden;font:${size}px ${family}`;
    span.textContent = glyph.repeat(WHOLE_PIXEL_PROBE_REPEAT);
    document.body.append(span);
    // Undivided by the zoom: a window that rounds advances rounds them in
    // its own px (or its device px), which is what a rect is measured in.
    const w = span.getBoundingClientRect().width;
    span.remove();
    return w;
  });
  return advancesWholePixel(widths, window.devicePixelRatio);
}

function hiddenBox<K extends "div" | "span">(tag: K): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.setAttribute("aria-hidden", "true");
  return el;
}
