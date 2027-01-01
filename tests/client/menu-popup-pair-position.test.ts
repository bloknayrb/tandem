import { describe, expect, it } from "vitest";
import {
  EDGE_GAP_PX,
  keepInWindow,
  type PairPlace,
  pairPosition,
} from "../../src/client/context-menu/menu-position";

/** Sizes measured in Chromium, 2026-12-31. `caret`: the popup's format row alone. */
const SIZES = {
  light: { popup: { width: 492, height: 83 }, menu: { width: 219, height: 334 } },
  lightTouch: { popup: { width: 572, height: 116 }, menu: { width: 219, height: 471 } },
  console: { popup: { width: 541, height: 104 }, menu: { width: 235, height: 434 } },
  consoleTouch: { popup: { width: 605, height: 132 }, menu: { width: 235, height: 522 } },
  caret: { popup: { width: 492, height: 38 }, menu: { width: 219, height: 334 } },
  consoleCaret: { popup: { width: 541, height: 70 }, menu: { width: 235, height: 434 } },
  consoleCaretTouch: { popup: { width: 605, height: 88 }, menu: { width: 235, height: 522 } },
};
const WINDOWS = [
  [800, 600],
  [1000, 600],
  [1280, 800],
  [1920, 1200],
];
const TOP = 48;
const WORD = 60;

const boxes = (at: PairPlace, { popup, menu }: (typeof SIZES)["light"]) => ({
  popup: {
    ...at.popup,
    right: at.popup.left + popup.width,
    bottom: at.popup.top + popup.height,
  },
  menu: {
    ...at.menu,
    right: at.menu.left + menu.width,
    bottom: at.menu.top + Math.min(menu.height, at.menu.maxHeight),
  },
});
type Box = { left: number; right: number; top: number; bottom: number };
const overlap = (a: Box, b: Box) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

describe("pairPosition", () => {
  for (const [name, size] of Object.entries(SIZES)) {
    for (const [width, height] of WINDOWS) {
      it(`${name} at ${width}x${height}: apart, in the window, popup above, words in sight`, () => {
        for (let top = TOP; top <= height - 32; top += 3) {
          for (let left = 20; left <= width - WORD - 20; left += 40) {
            const line = { top, bottom: top + 24, left, right: left + WORD };
            const at = pairPosition(line, left + 30, size.popup, size.menu, {
              width,
              height,
              top: TOP,
              popupWidth: width,
            });
            const { popup, menu } = boxes(at, size);
            const where = JSON.stringify({ line, at });
            expect(at.popup.bottom, where).toBe(height - popup.bottom);
            expect(popup.bottom, where).toBeLessThan(menu.top);
            for (const box of [popup, menu]) {
              expect(box.top, where).toBeGreaterThanOrEqual(TOP);
              expect(box.bottom, where).toBeLessThanOrEqual(height - EDGE_GAP_PX);
              expect(box.left, where).toBeGreaterThanOrEqual(EDGE_GAP_PX);
              expect(box.right, where).toBeLessThanOrEqual(width - EDGE_GAP_PX);
              expect(overlap(box, line), where).toBe(false);
            }
          }
        }
      });
    }
  }

  const window = { width: 1280, height: 800, top: TOP, popupWidth: 1280 };
  const line = (top: number) => ({ top, bottom: top + 24, left: 200, right: 260 });
  const { popup, menu } = SIZES.light;

  it("stands the line between the two where there is room, both from the click", () => {
    const at = pairPosition(line(300), 230, popup, menu, window);
    expect(at.popup).toEqual({ left: 230, top: 209, bottom: 508, placement: "above" });
    expect(at.menu).toMatchObject({ left: 230, top: 332 });
  });

  it("puts both under a line near the top, and both over one near the bottom", () => {
    const high = pairPosition(line(60), 230, popup, menu, window);
    expect(high.popup).toMatchObject({ top: 92, placement: "below" });
    expect(high.menu.top).toBe(183);
    const low = pairPosition(line(740), 230, popup, menu, window);
    expect(low.popup.placement).toBe("above");
    expect(low.menu.top + menu.height).toBe(732);
  });

  it("clears the words sideways when the menu can't clear them otherwise", () => {
    const tall = { width: 219, height: 477 };
    const at = pairPosition(line(420), 230, { width: 572, height: 116 }, tall, window);
    expect(at.menu.left).toBe(268);
    expect(at.menu.maxHeight).toBe(477);
    expect(at.popup.top + 116).toBeLessThan(420);
  });

  it("shortens the menu before it covers a whole line of selected words", () => {
    const wide = { top: 300, bottom: 324, left: 20, right: 780 };
    const small = { width: 800, height: 600, top: TOP, popupWidth: 800 };
    const at = pairPosition(wide, 230, popup, SIZES.console.menu, small);
    expect(at.menu).toEqual({ left: 230, top: 332, maxHeight: 260 });
  });

  it("moves a popup only as far as a smaller window asks for", () => {
    const small = { width: 800, height: 500, top: TOP, popupWidth: 800 };
    const size = { width: 300, height: 200 };
    const fits = { left: 100, top: 200, bottom: 100, placement: "above" as const };
    expect(keepInWindow(fits, size, small)).toEqual(fits);
    const off = { left: 900, top: 450, bottom: 420, placement: "above" as const };
    expect(keepInWindow(off, size, small)).toEqual({
      left: 800 - EDGE_GAP_PX - 300,
      top: 500 - EDGE_GAP_PX - 200,
      bottom: 500 - TOP - 200,
      placement: "above",
    });
  });

  it("keeps the popup off the Console keys at the right edge", () => {
    const at = pairPosition(line(300), 1200, popup, menu, { ...window, popupWidth: 1180 });
    expect(at.popup.left).toBe(1180 - EDGE_GAP_PX - popup.width);
    expect(at.menu.left).toBe(1280 - EDGE_GAP_PX - menu.width);
  });
});
