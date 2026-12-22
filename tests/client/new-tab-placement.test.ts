import { describe, expect, it } from "vitest";
import { placeNewTabMenu } from "../../src/client/tabs/new-tab-placement";

const BUTTON = 28;

/** The open menu's edges, as `.nt-morph` lays them out from a placement. */
function edges(left: number, viewport: number, preferRight: boolean) {
  const width = Math.min(460, viewport - 16);
  const { right, shift } = placeNewTabMenu({ left, right: left + BUTTON }, viewport, preferRight);
  const start = (right ? left : left + BUTTON - width) + shift;
  return { start, end: start + width };
}

describe("placeNewTabMenu", () => {
  it.each([true, false])("stays inside the window at every width (preferRight %s)", (prefer) => {
    for (let viewport = 400; viewport <= 1600; viewport += 10) {
      for (let left = 8; left + BUTTON <= viewport - 8; left += 7) {
        const { start, end } = edges(left, viewport, prefer);
        expect(start, `left edge, + at ${left} in ${viewport}`).toBeGreaterThanOrEqual(8);
        expect(end, `right edge, + at ${left} in ${viewport}`).toBeLessThanOrEqual(viewport - 8);
      }
    }
  });

  it("leaves the menu on the + wherever a side has room", () => {
    const at = (left: number) => ({ left, right: left + BUTTON });
    expect(placeNewTabMenu(at(600), 1440, false)).toEqual({ right: false, shift: 0 });
    expect(placeNewTabMenu(at(600), 1440, true)).toEqual({ right: true, shift: 0 });
    expect(placeNewTabMenu(at(100), 1440, false)).toEqual({ right: true, shift: 0 });
    expect(placeNewTabMenu(at(1200), 1440, true)).toEqual({ right: false, shift: 0 });
  });
});
