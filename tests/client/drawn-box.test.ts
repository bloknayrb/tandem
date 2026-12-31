/**
 * The DOM halves of `drawnBox`; a real browser's zero box for hidden text is
 * covered by `tests/e2e/margin-hidden-anchor.spec.ts`.
 */
import type { EditorView } from "@tiptap/pm/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DrawnBox,
  drawnBox,
  firstRowSpan,
  isTightAbove,
  rowEnd,
  rowPass,
} from "../../src/client/editor/drawn-box.js";

const ZERO = { top: 0, bottom: 0, left: 0, right: 0 };

/** An editor of `html`; an element is drawn at its `data-top`, 20px high. */
function view(html: string, coords = ZERO, rects: DOMRect[] = [], before: DOMRect[] = []) {
  const dom = document.createElement("div");
  dom.innerHTML = html;
  for (const el of [dom, ...dom.querySelectorAll("*")]) {
    const top = Number(el.getAttribute("data-top") ?? 0);
    const box = new DOMRect(0, top, 100, el.hasAttribute("data-top") || el === dom ? 20 : 0);
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(box);
  }
  // The range asked about starts at 1, and its paragraph's text before it at 0.
  let asked = 0;
  Range.prototype.getClientRects = () => (asked++ === 0 ? rects : before) as unknown as DOMRectList;
  const at = dom.querySelector("[data-at]");
  if (!at) throw new Error("no data-at");
  return {
    dom,
    coordsAtPos: () => coords,
    domAtPos: () => ({ node: at.firstChild ?? at, offset: 0 }),
    state: {
      doc: { resolve: () => ({ parent: { isTextblock: true }, start: () => 0 }) },
    } as unknown as EditorView["state"],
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
    expect(drawnBox(view(html, { top: 40, bottom: 60, left: 5, right: 5 }), 1, 2).top).toBe(40);
    expect(drawnBox(view(html, { top: 0, bottom: 20, left: 5, right: 5 }), 1, 2).top).toBe(0);
  });

  it("is the first drawn part of the range when its start is hidden", () => {
    const v = view(`<p data-top="70"><span data-at>:mark[</span>x</p>`, ZERO, [
      new DOMRect(0, 0, 0, 0),
      new DOMRect(0, 130, 40, 20),
      new DOMRect(0, 150, 40, 20),
    ]);
    expect(drawnBox(v, 1, 2).top).toBe(130);
  });

  it("is the block's own top when the whole range is hidden in a drawn block", () => {
    const v = view(`<p data-top="30">a</p><p data-top="70"><span data-at>::: </span></p>`);
    expect(drawnBox(v, 1, 2).top).toBe(70);
  });

  it("is the nearest thing drawn before a hidden block, however deep", () => {
    const v = view(
      `<p data-top="10">a</p><h2 data-top="50">b</h2><p>c</p><ul><li>d</li><li><p data-at>e</p></li></ul>`,
    );
    expect(drawnBox(v, 1, 2).top).toBe(50);
  });

  it("is the last line of a long block before it, not that block's top", () => {
    const v = view(`<p data-top="50">long</p><p data-at>[^1]: A note.</p>`);
    let asked = 0;
    const lines = [new DOMRect(0, 50, 90, 20), new DOMRect(0, 850, 40, 20)];
    Range.prototype.getClientRects = () => (asked++ < 2 ? [] : lines) as unknown as DOMRectList;
    expect(drawnBox(v, 1, 2).top).toBe(850);
  });

  it("keeps a block's start and its last line apart, whichever is asked for first", () => {
    const html = `<p data-top="50"><span class="in">x</span></p><p class="after">y</p>`;
    const v = view(html.replace('class="in"', 'class="in" data-at'));
    const node = (name: string) => v.dom.querySelector(`.${name}`)?.firstChild as Node;
    const at = (name: string) => ({ ...v, domAtPos: () => ({ node: node(name), offset: 0 }) });
    const top = (name: string, seen: Map<Element, DrawnBox>) => {
      let asked = 0;
      const last = [new DOMRect(0, 850, 40, 20)];
      Range.prototype.getClientRects = () => (asked++ < 2 ? [] : last) as unknown as DOMRectList;
      return drawnBox(at(name), 1, 2, seen).top;
    };
    for (const order of [
      ["in", "after"],
      ["after", "in"],
    ]) {
      const seen = new Map<Element, DrawnBox>();
      const tops = Object.fromEntries(order.map((name) => [name, top(name, seen)]));
      expect(tops).toEqual({ in: 50, after: 850 });
    }
  });

  it("starts from the last block at the document's end, where select all puts the caret", () => {
    const v = view(`<h2 data-top="50">b</h2><p data-at>c</p>`);
    const end = { ...v, domAtPos: () => ({ node: v.dom, offset: v.dom.childNodes.length }) };
    expect(drawnBox(end, 1, 2).top).toBe(50);
  });

  it("walks a hidden section once for all its comments", () => {
    const v = view(`<h2 data-top="50">b</h2><p>c</p><p>d</p><p data-at>e</p>`);
    const seen = new Map<Element, DrawnBox>();
    expect(drawnBox(v, 1, 2, seen).top).toBe(50);
    const measured = [...v.dom.children].map((el) => vi.mocked(el.getBoundingClientRect));
    for (const m of measured) m.mockClear();
    expect(drawnBox(v, 1, 2, seen).top).toBe(50);
    for (const m of measured) expect(m).not.toHaveBeenCalled();
  });

  it("is the end of the text before it, for a hidden marker late in a paragraph", () => {
    const html = `<p data-top="70">a <b data-top="70">b</b> c<span data-at>[^1]</span></p>`;
    const text = [new DOMRect(10, 70, 200, 20), new DOMRect(10, 110, 45, 20)];
    expect(drawnBox(view(html, ZERO, [], text), 1, 2)).toEqual({ top: 110, bottom: 130, left: 55 });
  });

  it("is the editor's top when nothing at or before it is drawn", () => {
    const v = view(`<p data-at>a</p><p data-top="50">b</p>`);
    vi.mocked(v.dom.getBoundingClientRect).mockReturnValue(new DOMRect(5, 30, 100, 400));
    expect(drawnBox(v, 1, 2)).toEqual({ top: 30, bottom: 30, left: 5 });
  });

  it("throws as coordsAtPos does, for a stale position", () => {
    const v = {
      ...view(`<p data-at>a</p>`),
      coordsAtPos: () => {
        throw new RangeError("stale");
      },
    };
    expect(() => drawnBox(v, 1, 2).top).toThrow("stale");
  });
});

describe("firstRowSpan", () => {
  const ROW = { top: 100, bottom: 120 };

  /** Text is drawn where its nearest `data-rects` says: "left top width; …". */
  function span(html: string, prepare?: (dom: Element) => void) {
    const dom = document.createElement("div");
    dom.innerHTML = html;
    prepare?.(dom);
    Range.prototype.getClientRects = function (this: Range) {
      const at = this.startContainer.parentElement?.closest("[data-rects]");
      const rects = (at?.getAttribute("data-rects") ?? "").split(";").filter(Boolean);
      return rects.map((r) => {
        const [left, top, width] = r.trim().split(" ").map(Number);
        return new DOMRect(left, top, width, 20);
      }) as unknown as DOMRectList;
    };
    // `data-from`: a place among an element's children, as `domAtPos` can answer.
    const parent = dom.querySelector("[data-from]");
    const start = parent ?? dom.querySelector("[data-start]")?.firstChild;
    const offset = Number(parent?.getAttribute("data-from") ?? 0);
    const end = dom.querySelector("[data-end]")?.firstChild;
    if (!start || !end) throw new Error("no start or end");
    const view = {
      dom: dom as HTMLElement,
      domAtPos: (pos: number) =>
        pos === 0 ? { node: start, offset } : { node: end, offset: end.textContent!.length },
    };
    return firstRowSpan(view, 0, 1, ROW);
  }

  it("joins the pieces on the first row and leaves out the rows below", () => {
    expect(
      span(`<p><b data-start data-rects="50 100 30">a</b><i data-rects="80 100 40; 10 130 90">b</i>
        <b data-end data-rects="10 160 500">c</b></p>`),
    ).toEqual({ left: 50, right: 120 });
  });

  it("leaves out what is not the document's text", () => {
    expect(
      span(`<p><b data-start data-rects="50 100 30">a</b>
        <span class="ProseMirror-widget" data-rects="0 100 900">Name</span>
        <b data-end data-rects="80 100 10">c</b></p>`),
    ).toEqual({ left: 50, right: 90 });
  });

  it("leaves out a name flag at its very start", () => {
    expect(
      span(
        `<p data-from="0"><span class="ProseMirror-widget" data-rects="0 100 900">Na<i>me</i></span><b data-end data-rects="80 100 10">c</b></p>`,
      ),
    ).toEqual({ left: 80, right: 90 });
  });

  it("begins after an element whose end it starts at", () => {
    expect(
      span(
        `<p><b data-from="1" data-rects="0 100 50">a</b><b data-end data-rects="80 100 10">c</b></p>`,
      ),
    ).toEqual({ left: 80, right: 90 });
  });

  it("is null when none of it is drawn as text", () => {
    expect(span(`<p><b data-start data-end data-rects="">a</b></p>`)).toBeNull();
  });

  it("stops at the edge of a block that scrolls sideways, and is null when scrolled away", () => {
    const table = (left: number) =>
      span(
        `<div id="wrap" style="overflow-x: auto"><b data-start data-end data-rects="${left} 100 300">a</b></div>`,
        (dom) => {
          const wrap = dom.querySelector("#wrap") as HTMLElement;
          document.body.append(dom);
          Object.defineProperty(wrap, "scrollWidth", { value: 900 });
          Object.defineProperty(wrap, "clientWidth", { value: 200 });
          wrap.getBoundingClientRect = () => new DOMRect(40, 90, 200, 60);
        },
      );
    expect(table(60)).toEqual({ left: 60, right: 240 });
    expect(table(500)).toBeNull();
  });
});

describe("rowEnd", () => {
  /** `html`'s `p` is the comment's block, and the browser draws `rects` in it. */
  function setUp(html: string, blockRight: number, rects: DOMRect[]) {
    const dom = document.createElement("div");
    dom.innerHTML = html;
    document.body.append(dom);
    const block = dom.querySelector("p") as HTMLElement;
    block.getBoundingClientRect = () => new DOMRect(0, 100, blockRight, 200);
    const reads = vi.fn(() => rects as unknown as DOMRectList);
    Range.prototype.getClientRects = reads;
    const $from = { parent: { isTextblock: true }, before: () => 0, start: () => 1 };
    const view = {
      dom,
      nodeDOM: () => block,
      domAtPos: () => ({ node: block.firstChild as Node, offset: 0 }),
      state: { doc: { resolve: () => $from } } as unknown as EditorView["state"],
    };
    return { dom, view, reads };
  }
  const ROW = { top: 100, bottom: 120 };
  const CONTENT_RIGHT = 600;

  it("is the end of that row alone, and a long block is read once for all its comments", () => {
    const rects = [new DOMRect(0, 100, 580, 20), new DOMRect(0, 130, 240, 20)];
    const { view, reads } = setUp("<p>text</p>", 600, rects);
    const pass = rowPass();
    expect(rowEnd(view, 5, ROW, CONTENT_RIGHT, pass)).toBe(580);
    expect(rowEnd(view, 60, { top: 130, bottom: 150 }, CONTENT_RIGHT, pass)).toBe(240);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("is the row's right end for right-to-left text, not the comment's own", () => {
    // First word first, at the right. The comment is on the second.
    const rects = [new DOMRect(500, 100, 90, 20), new DOMRect(400, 100, 90, 20)];
    expect(rowEnd(setUp("<p>text</p>", 600, rects).view, 5, ROW, CONTENT_RIGHT)).toBe(590);
  });

  it("leaves out Claude's cursor and a heading's hidden id", () => {
    const html = `<p>text<span class="tandem-claude-cursor">AI</span><span class="pmd-id-tag">#x</span></p>`;
    const text = new DOMRect(0, 100, 300, 20);
    const byElement = {
      "tandem-claude-cursor": new DOMRect(420, 100, 20, 20),
      "pmd-id-tag": new DOMRect(310, 100, 60, 20),
    };
    const { view } = setUp(html, 600, []);
    Range.prototype.getClientRects = function (this: Range) {
      const only = this.startContainer.childNodes[this.startOffset];
      const rect = only instanceof Element && byElement[only.className as keyof typeof byElement];
      return (rect ? [rect] : [text, ...Object.values(byElement)]) as unknown as DOMRectList;
    };
    expect(rowEnd(view, 5, ROW, CONTENT_RIGHT)).toBe(300);
  });

  it("is null in a table cell with another to its right", () => {
    const { view } = setUp("<p>text</p>", 200, [new DOMRect(0, 100, 90, 20)]);
    expect(rowEnd(view, 5, ROW, CONTENT_RIGHT)).toBeNull();
  });

  it("stops at the edge of a block that scrolls sideways", () => {
    const html = `<div id="wrap" style="overflow-x: auto"><p>text</p></div>`;
    const { dom, view } = setUp(html, 2000, [new DOMRect(0, 100, 1900, 20)]);
    const wrap = dom.querySelector("#wrap") as HTMLElement;
    Object.defineProperty(wrap, "scrollWidth", { value: 2000 });
    Object.defineProperty(wrap, "clientWidth", { value: 600 });
    wrap.getBoundingClientRect = () => new DOMRect(0, 90, 600, 60);
    expect(rowEnd(view, 5, ROW, CONTENT_RIGHT)).toBe(600);
  });
});

describe("isTightAbove", () => {
  function above(type: string, lineHeight: string, blockBottom: number) {
    const block = document.createElement("h1");
    block.style.lineHeight = lineHeight;
    document.body.append(block);
    block.getBoundingClientRect = () => new DOMRect(0, 100, 600, blockBottom - 100);
    const $from = { parent: { type: { name: type } }, before: () => 0 };
    const view = {
      nodeDOM: () => block,
      state: { doc: { resolve: () => $from } } as unknown as EditorView["state"],
    };
    return isTightAbove(view, 1, { top: 100, bottom: 140 });
  }

  it("is a heading's row with another close under it", () => {
    expect(above("heading", "37px", 174)).toBe(true);
    // The last row, rows with room between them, and ordinary text.
    expect(above("heading", "37px", 138)).toBe(false);
    expect(above("heading", "52px", 204)).toBe(false);
    expect(above("paragraph", "37px", 174)).toBe(false);
  });
});
