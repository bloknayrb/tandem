/**
 * The DOM halves of `drawnBox`; a real browser's zero box for hidden text is
 * covered by `tests/e2e/margin-hidden-anchor.spec.ts`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { type DrawnBox, drawnBox } from "../../src/client/editor/drawn-box.js";

const ZERO = { top: 0, bottom: 0, left: 0, right: 0 };

/** An editor of `html`; an element is drawn at its `data-top`, 20px high. */
function view(html: string, coords = ZERO, rects: DOMRect[] = []) {
  const dom = document.createElement("div");
  dom.innerHTML = html;
  for (const el of [dom, ...dom.querySelectorAll("*")]) {
    const top = Number(el.getAttribute("data-top") ?? 0);
    const box = new DOMRect(0, top, 100, el.hasAttribute("data-top") || el === dom ? 20 : 0);
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(box);
  }
  Range.prototype.getClientRects = () => rects as unknown as DOMRectList;
  const at = dom.querySelector("[data-at]");
  if (!at) throw new Error("no data-at");
  return {
    dom,
    coordsAtPos: () => coords,
    domAtPos: () => ({ node: at.firstChild ?? at, offset: 0 }),
  };
}

const original = Range.prototype.getClientRects;
afterEach(() => {
  Range.prototype.getClientRects = original;
  vi.restoreAllMocks();
});

describe("drawnBox", () => {
  it("is the start's top when the start is drawn, even at the window's edge", () => {
    const html = `<p data-top="70" data-at>x</p>`;
    expect(drawnBox(view(html, { top: 40, bottom: 60, left: 5, right: 5 }), 1, 2)?.top).toBe(40);
    expect(drawnBox(view(html, { top: 0, bottom: 20, left: 5, right: 5 }), 1, 2)?.top).toBe(0);
  });

  it("is the first drawn part of the range when its start is hidden", () => {
    const v = view(`<p data-top="70"><span data-at>:mark[</span>x</p>`, ZERO, [
      new DOMRect(0, 0, 0, 0),
      new DOMRect(0, 130, 40, 20),
      new DOMRect(0, 150, 40, 20),
    ]);
    expect(drawnBox(v, 1, 2)?.top).toBe(130);
  });

  it("is the block's own top when the whole range is hidden in a drawn block", () => {
    const v = view(`<p data-top="30">a</p><p data-top="70"><span data-at>::: </span></p>`);
    expect(drawnBox(v, 1, 2)?.top).toBe(70);
  });

  it("is the nearest thing drawn before a hidden block, however deep", () => {
    const v = view(
      `<p data-top="10">a</p><h2 data-top="50">b</h2><p>c</p><ul><li>d</li><li><p data-at>e</p></li></ul>`,
    );
    expect(drawnBox(v, 1, 2)?.top).toBe(50);
  });

  it("starts from the last block at the document's end, where select all puts the caret", () => {
    const v = view(`<h2 data-top="50">b</h2><p data-at>c</p>`);
    const end = { ...v, domAtPos: () => ({ node: v.dom, offset: v.dom.childNodes.length }) };
    expect(drawnBox(end, 1, 2)?.top).toBe(50);
  });

  it("walks a hidden section once for all its comments", () => {
    const v = view(`<h2 data-top="50">b</h2><p>c</p><p>d</p><p data-at>e</p>`);
    const seen = new Map<Element, DrawnBox | null>();
    expect(drawnBox(v, 1, 2, seen)?.top).toBe(50);
    const measured = [...v.dom.children].map((el) => vi.mocked(el.getBoundingClientRect));
    for (const m of measured) m.mockClear();
    expect(drawnBox(v, 1, 2, seen)?.top).toBe(50);
    for (const m of measured) expect(m).not.toHaveBeenCalled();
  });

  it("is null when nothing at or before it is drawn", () => {
    expect(drawnBox(view(`<p data-at>a</p><p data-top="50">b</p>`), 1, 2)).toBeNull();
  });

  it("throws as coordsAtPos does, for a stale position", () => {
    const v = {
      ...view(`<p data-at>a</p>`),
      coordsAtPos: () => {
        throw new RangeError("stale");
      },
    };
    expect(() => drawnBox(v, 1, 2)?.top).toThrow("stale");
  });
});
