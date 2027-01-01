/**
 * The page pass runs once per task, after the task's last DOM write (PR 4.6,
 * pass-queue.ts): the plugin queues it from its view update, and ProseMirror's
 * scroll to the selection is held until after it. `runPass` and the underlay
 * are stubbed, since happy-dom has no layout; what is asserted is when, and how
 * often, the pass runs.
 */
import { Editor } from "@tiptap/core";
import { EditorView } from "@tiptap/pm/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
vi.mock("../../../src/client/editor/pmd-page-edit/page-pass", async (orig) => ({
  ...(await orig<object>()),
  runPass: () => {
    calls.push("pass");
    return { worstStart: 0, worstBaseline: 0, lengths: new Map(), stale: [] };
  },
}));
vi.mock("../../../src/client/editor/pmd-page-edit/underlay", async (orig) => ({
  ...(await orig<object>()),
  UnderlayLayer: class {
    show() {}
    remove() {}
    scrollWindow() {
      return null;
    }
  },
  releaseUnderlay: () => {},
}));
vi.mock("../../../src/client/editor/pmd-page-edit/probes", () => ({ probeScale: () => 1 }));

import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { modelsFor, topBlocks } from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import {
  PASS_MOVED,
  PassQueue,
  scrollToSelection,
} from "../../../src/client/editor/pmd-page-edit/pass-queue";
import {
  type PageEditMeta,
  pmdPageEditKey,
  pmdPageEditPlugin,
} from "../../../src/client/editor/pmd-page-edit/plugin";
import {
  anchoringOff,
  holdAnchor,
  NO_ANCHOR,
  releaseAnchor,
  type Underlay,
} from "../../../src/client/editor/pmd-page-edit/underlay";
import { type PmNodeLike, type RunBlock, textOfNode } from "../../../src/client/utils/pmd-runs";

const editors: Editor[] = [];
beforeEach(() => {
  calls.length = 0;
});
afterEach(() => {
  for (const e of editors.splice(0)) if (!e.isDestroyed) e.destroy();
  vi.restoreAllMocks();
});

const tick = () => new Promise<void>((r) => queueMicrotask(r));

function answer(e: Editor, i: number): RunBlock {
  const t = textOfNode(topBlocks(e.state.doc)[i].node as unknown as PmNodeLike)!;
  const words: [number, number, number, number][] = [];
  for (const m of t.text.matchAll(/\S+/g))
    words.push([m.index, m[0].length, words.length * 50_000, 0]);
  return {
    ordinal: i,
    digest: t.digest,
    copies: 1,
    copy: 0,
    align: null,
    runs: [
      {
        page: 0,
        baseline: 20_000 * (i + 1),
        face: 0,
        size: 11_000,
        colour: "000000",
        features: [],
        lang: null,
        right: null,
        words,
      },
    ],
  };
}

/** An editor in the mode with a stub underlay, its constructor pass already run. */
async function setup() {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({
    element,
    content: "<p>one two</p><p>three four</p>",
    extensions: buildSchemaExtensions(),
  });
  editors.push(e);
  const onFail = vi.fn();
  e.registerPlugin(pmdPageEditPlugin({ zoom: () => 1, onFail }), (p, ps) => [p, ...ps]);
  const blocks = [answer(e, 0), answer(e, 1)];
  const images = {
    undrawnNear: () => new Set(),
    destroy: () => {},
    listen: () => {},
    drawn: () => true,
    count: 1,
    instance: 1,
  };
  const meta: PageEditMeta = {
    apply: {
      applied: { key: "k", blocks, models: modelsFor(e.state.doc, blocks) },
      families: new Map([
        [0, [`pmd-${"a".repeat(59)}`]],
        [1, [`pmd-${"a".repeat(59)}`]],
      ]),
      underlay: { width: 1, height: 1, gap: 0, images } as unknown as Underlay,
      blockPages: null,
    },
  };
  // The apply's pass is queued like any other.
  e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, meta));
  await tick();
  expect(onFail).not.toHaveBeenCalled();
  expect(calls).toEqual(["pass"]);
  calls.length = 0;
  return e;
}

describe("the queued page pass", () => {
  it("runs after the task, once for several transactions in it", async () => {
    const e = await setup();
    e.view.dispatch(e.state.tr.insertText("x", 2));
    e.view.dispatch(e.state.tr.insertText("y", 3));
    expect(calls).toEqual([]);
    await tick();
    expect(calls).toEqual(["pass"]);
  });

  it("does nothing once the view is destroyed", async () => {
    const e = await setup();
    e.view.dispatch(e.state.tr.insertText("x", 2));
    e.destroy();
    await tick();
    expect(calls).toEqual([]);
  });

  it("does nothing once the layout is cleared in the same task", async () => {
    const e = await setup();
    e.view.dispatch(e.state.tr.insertText("x", 2));
    e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, { clear: true } satisfies PageEditMeta));
    await tick();
    expect(calls).toEqual([]);
  });

  it("scrolls to the selection after the pass, not before", async () => {
    const e = await setup();
    const scroll = vi
      .spyOn(EditorView.prototype as unknown as { scrollToSelection(): void }, "scrollToSelection")
      .mockImplementation(function (this: EditorView) {
        // ProseMirror's own: the prop is asked first.
        if (this.someProp("handleScrollToSelection", (f) => f(this))) return;
        calls.push("scroll");
      });
    e.view.dispatch(e.state.tr.insertText("x", 2).scrollIntoView());
    expect(calls).toEqual([]);
    await tick();
    expect(calls).toEqual(["pass", "scroll"]);
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  it("passes on the next update after a queued pass it had to skip", async () => {
    const e = await setup();
    e.view.dispatch(e.state.tr.insertText("x", 2));
    // Composition starting in the same task: the queued pass skips.
    const composing = vi.spyOn(e.view, "composing", "get").mockReturnValue(true);
    await tick();
    expect(calls).toEqual([]);
    composing.mockRestore();
    // A transaction that leaves the decorations as they are still passes.
    e.view.dispatch(e.state.tr.setMeta("other", true));
    await tick();
    expect(calls).toEqual(["pass"]);
  });
});

describe("PassQueue", () => {
  it("keeps the first visible block where it was on an engine without overflow-anchor", async () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    const dom = document.createElement("div");
    const a = document.createElement("p");
    const b = document.createElement("p");
    dom.append(a, b);
    scroller.append(dom);
    document.body.append(scroller);
    let shift = 0;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    vi.spyOn(a, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 50 } as DOMRect);
    vi.spyOn(b, "getBoundingClientRect").mockImplementation(
      () => ({ top: 120 + shift, bottom: 200 + shift }) as DOMRect,
    );
    const view = { dom, isDestroyed: false } as unknown as EditorView;
    const q = new PassQueue(
      view,
      () => {
        shift = 30;
        return false;
      },
      false,
    );
    q.ask();
    await tick();
    expect(scroller.scrollTop).toBe(30);
    scroller.remove();
  });

  it("keeps the place itself where a page layer turned the browser's anchoring off", async () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    scroller.setAttribute(NO_ANCHOR, "");
    const dom = document.createElement("div");
    const a = document.createElement("p");
    const b = document.createElement("p");
    dom.append(a, b);
    scroller.append(dom);
    document.body.append(scroller);
    let shift = 0;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    vi.spyOn(a, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 50 } as DOMRect);
    vi.spyOn(b, "getBoundingClientRect").mockImplementation(
      () => ({ top: 120 + shift, bottom: 200 + shift }) as DOMRect,
    );
    const view = { dom, isDestroyed: false } as unknown as EditorView;
    // An engine with overflow-anchor: the attribute alone makes the queue hold it.
    const q = new PassQueue(
      view,
      () => {
        shift = 30;
        return false;
      },
      true,
    );
    q.ask();
    await tick();
    expect(scroller.scrollTop).toBe(30);
    scroller.remove();
  });

  it("finds the first visible block by a binary search, past hidden ones", async () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    const dom = document.createElement("div");
    const blocks = [...Array(64).keys()].map(() => document.createElement("p"));
    dom.append(...blocks);
    scroller.append(dom);
    document.body.append(scroller);
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 1000 } as DOMRect);
    let reads = 0;
    let shift = 0;
    const hidden = new Set([39, 40, 41]);
    blocks.forEach((p, i) =>
      vi.spyOn(p, "getBoundingClientRect").mockImplementation(() => {
        reads++;
        // 30 px blocks from 0; a hidden one has an empty box at 0.
        if (hidden.has(i)) return { top: 0, bottom: 0, left: 0, right: 0 } as DOMRect;
        const top = i * 30 + (i >= 33 ? shift : 0);
        return { top, bottom: top + 30, left: 0, right: 10 } as DOMRect;
      }),
    );
    const view = { dom, isDestroyed: false } as unknown as EditorView;
    // Block 33 (990 to 1020) is the first reaching below the scroller's top.
    const q = new PassQueue(
      view,
      () => {
        shift = 12;
        return false;
      },
      false,
    );
    q.ask();
    await tick();
    expect(scroller.scrollTop).toBe(12);
    expect(reads).toBeLessThan(20);
    scroller.remove();
  });

  it("still scrolls to the selection it held when cancelled (its view made again)", async () => {
    const scroll = vi.fn();
    const view = {
      dom: document.createElement("div"),
      isDestroyed: false,
      scrollToSelection: scroll,
    } as unknown as EditorView;
    const q = new PassQueue(view, () => false);
    q.ask();
    expect(q.holdScroll()).toBe(true);
    q.cancel();
    await tick();
    await tick();
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("has plugin views update again after a pass that moved text, and only then", async () => {
    const dispatch = vi.fn();
    const tr = { setMeta: vi.fn(() => tr) };
    const view = {
      dom: document.createElement("div"),
      isDestroyed: false,
      state: { tr },
      dispatch,
    } as unknown as EditorView;
    let moved = false;
    const q = new PassQueue(view, () => moved);
    q.ask();
    await tick();
    expect(dispatch).not.toHaveBeenCalled();
    moved = true;
    q.ask();
    await tick();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(tr.setMeta).toHaveBeenCalledWith(PASS_MOVED, true);
    expect(tr.setMeta).toHaveBeenCalledWith("addToHistory", false);
  });

  it("reaches ProseMirror's own scroll to the selection", () => {
    expect(
      typeof (EditorView.prototype as unknown as Record<string, unknown>).scrollToSelection,
    ).toBe("function");
    expect(scrollToSelection).toBeTypeOf("function");
  });
});

describe("the page layers' hold on scroll anchoring", () => {
  it("turns anchoring back on only when the last layer in a scroller leaves", () => {
    const scroller = document.createElement("div");
    holdAnchor(scroller);
    holdAnchor(scroller);
    expect(anchoringOff(scroller)).toBe(true);
    releaseAnchor(scroller);
    expect(anchoringOff(scroller)).toBe(true);
    releaseAnchor(scroller);
    expect(anchoringOff(scroller)).toBe(false);
    expect(anchoringOff(null)).toBe(false);
  });
});
