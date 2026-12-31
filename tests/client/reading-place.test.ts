// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { holdReadingPlace, takeTypingPlace } from "../../src/client/editor/reading-place.js";

/** A scroller at y=100 over blocks whose heights `grow` multiplies. */
function page(html: string, height: number, scrollTop: number) {
  document.body.innerHTML = `<div id="s"><div class="ProseMirror">${html}</div></div>`;
  const scroller = document.getElementById("s") as HTMLElement;
  let scale = 1;
  scroller.scrollTop = scrollTop;
  const leaves = [...scroller.querySelectorAll("p")];
  const rect = (top: number, bottom: number) =>
    ({ top, bottom, left: 0, right: 10, width: 10, height: bottom - top }) as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === scroller) return rect(100, 500);
    const mine = leaves.flatMap((p, i) => (this.contains(p) ? [i] : []));
    const h = height * scale;
    const y = 100 - scroller.scrollTop;
    return rect(y + mine[0] * h, y + (mine[mine.length - 1] + 1) * h);
  });
  return {
    scroller,
    grow: (by: number) => {
      scale = by;
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("holdReadingPlace", () => {
  const ten = "<p>x</p>".repeat(10);

  it("keeps the same share of the cut paragraph above the edge", () => {
    const { scroller, grow } = page(ten, 100, 450);
    holdReadingPlace(scroller, () => grow(1.5));
    expect(scroller.scrollTop).toBe(675);
    holdReadingPlace(scroller, () => grow(0.5));
    expect(scroller.scrollTop).toBe(225);
  });

  it("measures the item, not the whole list, when one block holds everything", () => {
    const { scroller, grow } = page(`<p>x</p><ul>${"<li><p>x</p></li>".repeat(9)}</ul>`, 100, 400);
    const items = scroller.querySelectorAll("li p");
    holdReadingPlace(scroller, () => grow(2));
    expect(items[3].getBoundingClientRect().top).toBe(100);
  });

  it("stays at the very top", () => {
    const { scroller, grow } = page(ten, 100, 0);
    holdReadingPlace(scroller, () => grow(2));
    expect(scroller.scrollTop).toBe(0);
  });

  it("holds a block with no height of its own", () => {
    const { scroller, grow } = page(ten, 100, 400);
    const flat = scroller.querySelectorAll("p")[4];
    const rect = (top: number) => ({ top, bottom: top + 0.001, left: 0, right: 10, height: 0 });
    flat.getBoundingClientRect = () => rect(500 * flatScale - scroller.scrollTop) as DOMRect;
    let flatScale = 1;
    holdReadingPlace(scroller, () => {
      grow(2);
      flatScale = 2;
    });
    expect(scroller.scrollTop).toBe(900);
  });

  it("still makes the change with no editor on screen", () => {
    const change = vi.fn();
    holdReadingPlace(null, change);
    document.body.innerHTML = '<div id="s"><textarea></textarea></div>';
    const source = document.getElementById("s") as HTMLElement;
    source.scrollTop = 50;
    holdReadingPlace(source, change);
    expect(change).toHaveBeenCalledTimes(2);
  });
});

describe("takeTypingPlace", () => {
  const ten = '<p tabindex="0">x</p>'.repeat(10);

  /** Puts the caret in paragraph `i`, drawn as tall as the paragraph. */
  function type(scroller: HTMLElement, i: number) {
    const p = scroller.querySelectorAll("p")[i];
    p.focus();
    document.getSelection()?.collapse(p.firstChild, 0);
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(
      () => [p.getBoundingClientRect()] as unknown as DOMRectList,
    );
  }

  /** happy-dom lays nothing out. */
  function sized({ scroller, grow }: ReturnType<typeof page>) {
    Object.defineProperty(scroller, "clientHeight", { value: 400 });
    return { scroller, grow };
  }

  it("holds the line being typed, at the very top of the document too", () => {
    const { scroller, grow } = sized(page(ten, 100, 0));
    type(scroller, 3);
    const putBack = takeTypingPlace(scroller);
    grow(2);
    putBack?.();
    expect(scroller.scrollTop).toBe(300);
  });

  it("holds the top line when the caret is off the screen, or the user is elsewhere", () => {
    const { scroller, grow } = sized(page(ten, 100, 400));
    type(scroller, 0);
    let putBack = takeTypingPlace(scroller);
    grow(2);
    putBack?.();
    expect(scroller.scrollTop).toBe(800);
    grow(1);
    scroller.scrollTop = 400;
    type(scroller, 6);
    (document.activeElement as HTMLElement).blur();
    putBack = takeTypingPlace(scroller);
    grow(2);
    putBack?.();
    expect(scroller.scrollTop).toBe(800);
  });

  it("knows the caret's row beside a picture or a formula, where the caret has no box", () => {
    const { scroller, grow } = sized(page('<p tabindex="0">long text <img></p>', 100, 0));
    const p = scroller.querySelector("p") as HTMLElement;
    p.focus();
    document.getSelection()?.collapse(p, 2);
    let row = 250;
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      const rects = this.collapsed ? [] : [{ top: row, height: 20 }];
      return rects as unknown as DOMRectList;
    });
    const putBack = takeTypingPlace(scroller);
    grow(2);
    row = 310;
    putBack?.();
    expect(scroller.scrollTop).toBe(60);
  });

  it("scrolls nowhere when the text it held has left the page", () => {
    const { scroller, grow } = sized(page(ten, 100, 400));
    const putBack = takeTypingPlace(scroller);
    grow(2);
    scroller.querySelector(".ProseMirror")?.remove();
    putBack?.();
    expect(scroller.scrollTop).toBe(400);
  });
});
