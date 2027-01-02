import type { EditorView } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import { removedExactly } from "../../../src/client/editor/pmd-page-edit/page-images";
import {
  layerOf,
  strippedLists,
  type Underlay,
  UnderlayLayer,
} from "../../../src/client/editor/pmd-page-edit/underlay";

const lines = (...pages: number[]) => ({ lines: pages.map((page) => ({ page })) });

describe("underlay", () => {
  it("lists each page's paired blocks in ascending order, once each", () => {
    const lists = strippedLists(
      [
        { ordinal: 4, model: lines(1, 1, 2) },
        { ordinal: 2, model: lines(1) },
      ],
      3,
    );
    expect(lists).toEqual([[], [2, 4], [4]]);
    expect(() => strippedLists([{ ordinal: 0, model: lines(3) }], 3)).toThrow();
  });

  it("accepts a stripped page only when exactly the asked blocks were removed", () => {
    expect(removedExactly([1, 2], [1, 2])).toBe(true);
    expect(removedExactly([1], [1, 2])).toBe(false);
    expect(removedExactly(null, [1])).toBe(false);
    expect(removedExactly([1, 3], [1, 2])).toBe(false);
  });
});

describe("covers over the drawings (option C)", () => {
  function fakeImages(count: number) {
    let listener: { changed: (n: number) => void } | null = null;
    const imgs = new Map<number, HTMLImageElement>();
    return {
      instance: 1,
      count,
      image: (n: number) => imgs.get(n) ?? null,
      drawn: () => false,
      undrawnNear: () => new Set<number>(),
      window: () => ({ want: [], keepFrom: 0, keepTo: -1 }),
      setWindow: () => {},
      destroy: () => {},
      listen: (l: { changed: (n: number) => void } | null) => {
        listener = l;
      },
      load: (n: number) => {
        imgs.set(n, document.createElement("img"));
        listener?.changed(n);
      },
    };
  }

  it("stay over a page's drawing as it loads, and go with the layout", () => {
    const parent = document.createElement("div");
    const dom = document.createElement("div");
    parent.append(dom);
    document.body.append(parent);
    const view = { dom } as unknown as EditorView;
    const layer = new UnderlayLayer();
    const images = fakeImages(2);
    const u = { width: 800, height: 1000, gap: 24, images } as unknown as Underlay;
    layer.show(view, u);
    expect(layerOf(view)).toBe(layer);
    layer.cover([
      { page: 1, left: 10, top: 20, width: 30, height: 15 },
      { page: 5, left: 0, top: 0, width: 1, height: 1 }, // no such page
      { page: 0, left: 0, top: 0, width: 0, height: 4 }, // empty
    ]);
    const page1 = parent.querySelector<HTMLElement>("[data-pmd-page='1']")!;
    expect(parent.querySelectorAll(".pmd-pe-cover")).toHaveLength(1);
    // The same box covered again (a second Enter) adds no second cover.
    layer.cover([{ page: 1, left: 10, top: 20, width: 30, height: 15 }]);
    expect(parent.querySelectorAll(".pmd-pe-cover")).toHaveLength(1);
    images.load(1);
    // The drawing first, the cover over it.
    expect([...page1.children].map((c) => c.tagName)).toEqual(["IMG", "DIV"]);
    const cover = page1.querySelector<HTMLElement>(".pmd-pe-cover")!;
    expect([cover.style.left, cover.style.top, cover.style.width]).toEqual([
      "10px",
      "20px",
      "30px",
    ]);
    // The next layout's drawings come without it.
    layer.show(view, { ...u, images: fakeImages(2) } as unknown as Underlay);
    expect(parent.querySelectorAll(".pmd-pe-cover")).toHaveLength(0);
    layer.remove();
    expect(layerOf(view)).toBeNull();
    parent.remove();
  });

  it("worked out for drawings not shown yet, wait for them (merge review of PR 3027)", () => {
    const parent = document.createElement("div");
    const dom = document.createElement("div");
    parent.append(dom);
    document.body.append(parent);
    const view = { dom } as unknown as EditorView;
    const layer = new UnderlayLayer();
    const old = { width: 800, height: 1000, gap: 24, images: fakeImages(2) } as unknown as Underlay;
    const next = { ...old, images: fakeImages(2) } as unknown as Underlay;
    layer.show(view, old);
    layer.cover([{ page: 0, left: 10, top: 20, width: 30, height: 15 }], next);
    expect(parent.querySelectorAll(".pmd-pe-cover")).toHaveLength(0);
    layer.show(view, next);
    expect(parent.querySelectorAll(".pmd-pe-cover")).toHaveLength(1);
    // Once shown, a cover for them goes straight on.
    layer.cover([{ page: 1, left: 10, top: 20, width: 30, height: 15 }], next);
    expect(parent.querySelectorAll(".pmd-pe-cover")).toHaveLength(2);
    layer.remove();
    parent.remove();
  });
});
