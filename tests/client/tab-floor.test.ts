/**
 * `measureTabFloor` (#2358 PR 5b, #2665). happy-dom has no layout, so each
 * box's width and each element's computed lengths are stubbed; what is pinned
 * is the arithmetic: absolutely positioned children (the save indicator, the
 * close button and its fade) are skipped before the gap count, the owner mark
 * counts at its rendered width, and the name keeps at least `TAB_MIN_NAME_PX`.
 * The real-layout check is `tests/e2e/tab-overflow.spec.ts`.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { measureTabFloor, TAB_FLOOR_PX, TAB_MIN_NAME_PX } from "../../src/client/tabs/tab-floor.js";

function child(tag: string, testid: string | null, width: number): HTMLElement {
  const el = document.createElement(tag);
  if (testid) el.dataset.testid = testid;
  el.getBoundingClientRect = () => ({ width }) as DOMRect;
  return el;
}

/** wrapper > pill[role=tab] > [mark?, name, indicator, fade, close] */
function tab(opts: {
  nameWidth?: number;
  badgeWidth?: number;
  /** Leave the absolute children's `position` unreported, as happy-dom does. */
  noPosition?: boolean;
}): HTMLElement {
  const wrapper = document.createElement("div");
  const pill = document.createElement("div");
  pill.setAttribute("role", "tab");
  const hasMark = opts.badgeWidth !== undefined;
  if (hasMark) pill.append(child("button", "tab-owner-badge", opts.badgeWidth ?? 0));
  const name = child("span", "tab-name-a", 999);
  Object.defineProperty(name, "scrollWidth", { value: opts.nameWidth ?? 80 });
  const absolutes = [child("span", null, 4), child("span", null, 4), child("button", null, 4)];
  pill.append(name, ...absolutes);
  wrapper.append(pill);

  const pillStyle = {
    paddingLeft: hasMark ? "4px" : "12px",
    paddingRight: "12px",
    borderLeftWidth: "2px",
    borderRightWidth: "2px",
    columnGap: "4px",
  };
  vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
    if (el === pill) return pillStyle as unknown as CSSStyleDeclaration;
    if (el === name) return { maxWidth: "240px" } as unknown as CSSStyleDeclaration;
    if (absolutes.includes(el as HTMLElement)) {
      return { position: opts.noPosition ? "" : "absolute" } as unknown as CSSStyleDeclaration;
    }
    return {} as CSSStyleDeclaration;
  });
  return wrapper;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("measureTabFloor", () => {
  // Chrome without a mark: 12 + 12 padding, 2 + 2 borders, no gap (the name is
  // the only in-flow child) = 28. Name 80 + 1 rounding = 81.
  it("skips the absolutely positioned children, before counting gaps", () => {
    expect(measureTabFloor(tab({}))).toBe(28 + 81);
  });

  it("counts every in-flow child when positions are unreported", () => {
    // Three more children (4px each here), three more gaps: 28 + 3×4 + 3×4 = 52.
    // A 20px name keeps TAB_MIN_NAME_PX of room, so the sum stays under the cap.
    expect(measureTabFloor(tab({ nameWidth: 20, noPosition: true }))).toBe(52 + TAB_MIN_NAME_PX);
  });

  it("counts the mark at its rendered width, plus one gap", () => {
    // 4 + 12 padding, 2 + 2 borders, one gap 4, mark 22 = 46.
    const floor = measureTabFloor(tab({ badgeWidth: 22 }));
    expect(floor).toBe(46 + 81);
    expect(floor).toBeLessThan(TAB_FLOOR_PX);
  });

  it("keeps at least TAB_MIN_NAME_PX of name room for a short name", () => {
    expect(measureTabFloor(tab({ nameWidth: 20 }))).toBe(28 + TAB_MIN_NAME_PX);
  });

  it("never exceeds TAB_FLOOR_PX", () => {
    expect(measureTabFloor(tab({ nameWidth: 200, badgeWidth: 22 }))).toBe(TAB_FLOOR_PX);
  });
});
