/**
 * The mode's answers to a page drawing it cannot have (plan 4.4 §3,
 * "results"): which end, which re-layout, and that an end never lands in the
 * middle of a composition.
 */
import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import type { PageTrouble } from "../../../src/client/editor/pmd-page-edit/page-images";
import type { PageEditOptions } from "../../../src/client/editor/pmd-page-edit/plugin";
import { type PageEditMeta, pmdPageEditKey } from "../../../src/client/editor/pmd-page-edit/plugin";
import {
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
  Y_MAP_SAVED_AT_VERSION,
} from "../../../src/shared/constants";
import { withInternal } from "../../../src/shared/origins";

const seen: { opts: PageEditOptions | null } = { opts: null };
const applied = vi.fn(async () => ({ kind: "applied" }) as const);

vi.mock("../../../src/client/editor/pmd-page-edit/apply-layout", async (actual) => ({
  ...(await actual<object>()),
  applyPageLayout: () => applied(),
}));
vi.mock("../../../src/client/editor/pmd-page-edit/plugin", async (actual) => {
  const real = await actual<typeof import("../../../src/client/editor/pmd-page-edit/plugin")>();
  return {
    ...real,
    pmdPageEditPlugin: (opts: PageEditOptions) => {
      seen.opts = opts;
      return real.pmdPageEditPlugin(opts);
    },
  };
});

const { RELAYOUT_AFTER_MS, startPageEdit } = await import(
  "../../../src/client/editor/pmd-page-edit/mode"
);

const editors: Editor[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  applied.mockClear();
  applied.mockImplementation(async () => ({ kind: "applied" }) as const);
});
afterEach(() => {
  vi.useRealTimers();
  for (const e of editors.splice(0)) e.destroy();
});

/** The mode started on an editor whose applied layout is instance `instance`. */
async function started(instance = 7) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, content: "<p>one</p>", extensions: buildSchemaExtensions() });
  editors.push(e);
  const ends: unknown[] = [];
  const ydoc = new Y.Doc();
  startPageEdit(e, "doc", ydoc, (why) => ends.push(why));
  await vi.advanceTimersByTimeAsync(0);
  const show = (inst: number) => {
    const images = {
      instance: inst,
      count: 0,
      image: () => null,
      drawn: () => false,
      undrawnNear: () => new Set(),
      window: () => ({ want: [], keepFrom: 0, keepTo: -1 }),
      setWindow: () => {},
      destroy: () => {},
      listen: () => {},
    };
    const meta: PageEditMeta = {
      apply: {
        applied: { key: "k", blocks: [], models: new Map() },
        families: new Map(),
        underlay: { width: 1, height: 1, gap: 0, images } as never,
        blockPages: null,
        blockMap: null,
      },
    };
    e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, meta));
  };
  show(instance);
  const trouble = async (kind: PageTrouble, n = 3, inst = instance) => {
    seen.opts?.onPageTrouble?.(kind, n, inst);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { e, ends, trouble, show, ydoc };
}

describe("the mode and its page drawings", () => {
  it("a page that cannot be drawn exactly ends the mode; a conflict ends it at once", async () => {
    const a = await started();
    await a.trouble("refused");
    expect(a.ends).toEqual([{ kind: "failed" }]);
    const b = await started();
    await b.trouble("conflict");
    expect(b.ends).toEqual([{ kind: "refused", reason: "conflict" }]);
  });

  it("a conflict found while a layout loads ends the mode at once, never asked again (rule 1)", async () => {
    applied.mockImplementation(async () => ({ kind: "refused", reason: "conflict" }) as never);
    const a = await started();
    await vi.advanceTimersByTimeAsync(0);
    expect(applied.mock.calls.length).toBe(1);
    expect(a.ends).toEqual([{ kind: "refused", reason: "conflict" }]);
  });

  it("a click on a collapsed block, or a layout collapsing the caret's block, opens the Text view there", async () => {
    const a = await started();
    seen.opts?.onCollapsed?.(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(a.ends).toEqual([{ kind: "collapsed", pos: 1 }]);
    expect(a.e.state.selection.head).toBe(1);
    applied.mockImplementation(async () => ({ kind: "collapsed", pos: 2 }) as never);
    const b = await started();
    await vi.advanceTimersByTimeAsync(50);
    expect(b.ends).toEqual([{ kind: "collapsed", pos: 2 }]);
  });

  // PR 3009 review: the place is kept in step with the edits made while the
  // end waits (a composition) and before the Text view is drawn.
  it("puts the caret where the clicked block is now, after a composition moved it", async () => {
    const a = await started();
    a.e.commands.setContent("<p>one</p><p>two</p>");
    let composing = true;
    Object.defineProperty(a.e.view, "composing", { get: () => composing, configurable: true });
    seen.opts?.onCollapsed?.(6);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.ends).toEqual([]);
    a.e.view.dispatch(a.e.state.tr.insertText("abc", 2));
    composing = false;
    a.e.view.dom.dispatchEvent(new Event("compositionend"));
    await vi.advanceTimersByTimeAsync(100);
    expect(a.ends).toEqual([{ kind: "collapsed", pos: 6 }]);
    expect(a.e.state.selection.head).toBe(9);
    expect(a.e.state.doc.resolve(9).parent.textContent).toBe("two");
  });

  // PR 3005 review 5: a conflict is written to the meta, not the text, so no
  // editor update follows; the mode asks for a layout of its own, at once
  // (review 7: the quiet time would wait out a person typing).
  it("a conflict flag asks for a layout at once, a save's meta writes none, and none once ended", async () => {
    const a = await started();
    const meta = a.ydoc.getMap(Y_MAP_DOCUMENT_META);
    const calls = applied.mock.calls.length;
    // A save's own meta writes are no reason (review 6).
    withInternal(a.ydoc, () => meta.set(Y_MAP_SAVED_AT_VERSION, 3));
    await vi.advanceTimersByTimeAsync(RELAYOUT_AFTER_MS);
    expect(applied.mock.calls.length).toBe(calls);
    withInternal(a.ydoc, () => meta.set(Y_MAP_EXTERNAL_CONFLICT, true));
    await vi.advanceTimersByTimeAsync(0);
    expect(applied.mock.calls.length).toBe(calls + 1);
    await a.trouble("conflict");
    withInternal(a.ydoc, () => meta.set(Y_MAP_EXTERNAL_CONFLICT, false));
    await vi.advanceTimersByTimeAsync(RELAYOUT_AFTER_MS);
    expect(applied.mock.calls.length).toBe(calls + 1);
  });

  // PR 3005 review 8.
  it("a conflict flagged behind a running layout is laid out at once, though the quiet time is armed", async () => {
    const a = await started();
    const meta = a.ydoc.getMap(Y_MAP_DOCUMENT_META);
    let finish: () => void = () => {};
    // The running layout will be refused as stale, which arms the quiet time.
    applied.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ kind: "refused", reason: "stale" }))) as never,
    );
    const calls = applied.mock.calls.length;
    withInternal(a.ydoc, () => meta.set(Y_MAP_EXTERNAL_CONFLICT, true));
    await vi.advanceTimersByTimeAsync(0);
    expect(applied.mock.calls.length).toBe(calls + 1);
    // While it runs: cleared (the quiet time armed), then flagged again.
    withInternal(a.ydoc, () => meta.delete(Y_MAP_EXTERNAL_CONFLICT));
    withInternal(a.ydoc, () => meta.set(Y_MAP_EXTERNAL_CONFLICT, true));
    finish();
    await vi.advanceTimersByTimeAsync(0);
    // Asked again at once, not after the quiet time that typing keeps pushing back.
    expect(applied.mock.calls.length).toBe(calls + 2);
  });

  it("a conflict flag cleared waits for the quiet time", async () => {
    const a = await started();
    const meta = a.ydoc.getMap(Y_MAP_DOCUMENT_META);
    withInternal(a.ydoc, () => meta.set(Y_MAP_EXTERNAL_CONFLICT, true));
    await vi.advanceTimersByTimeAsync(0);
    const calls = applied.mock.calls.length;
    withInternal(a.ydoc, () => meta.delete(Y_MAP_EXTERNAL_CONFLICT));
    await vi.advanceTimersByTimeAsync(0);
    expect(applied.mock.calls.length).toBe(calls);
    await vi.advanceTimersByTimeAsync(RELAYOUT_AFTER_MS);
    expect(applied.mock.calls.length).toBe(calls + 1);
  });

  it("a server too busy for ~30 s ends as pages unavailable, not undrawable", async () => {
    applied.mockImplementation(async () => ({ kind: "busy" }) as never);
    const a = await started();
    await vi.advanceTimersByTimeAsync(RELAYOUT_AFTER_MS * 25);
    expect(a.ends).toEqual([{ kind: "pages-unavailable" }]);
  });

  it("a busy server before a layout is asked again, then ends as pages unavailable", async () => {
    applied.mockImplementation(async () => ({ kind: "refused", reason: "pages-busy" }) as never);
    const a = await started();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(applied.mock.calls.length).toBeGreaterThan(1);
    expect(a.ends).toEqual([{ kind: "pages-unavailable" }]);
  });

  // The Pages view keeps its last good answer for these (`waitClears`), so the
  // mode must really ask again, not end on the first (PR 3005 review 3), once
  // a layout of its own is on screen (review 4).
  it.each(["not-live", "no-hits", "no-pages"] as const)(
    "a %s refusal after a layout is asked again after the quiet time, then ends with its reason",
    async (reason) => {
      const a = await started();
      expect(applied.mock.calls.length).toBe(1);
      applied.mockClear();
      applied.mockImplementation(async () => ({ kind: "refused", reason }) as never);
      // A page's drawing failing once asks for a re-layout after the quiet time.
      await a.trouble("transient");
      await vi.advanceTimersByTimeAsync(1600);
      expect(applied.mock.calls.length).toBe(1);
      expect(a.ends).toEqual([]);
      await vi.advanceTimersByTimeAsync(1600);
      expect(a.ends).toEqual([]);
      expect(applied.mock.calls.length).toBe(2);
      await vi.advanceTimersByTimeAsync(60_000);
      // The first refusal and MAX_STALE (5) more.
      expect(applied.mock.calls.length).toBe(6);
      expect(a.ends).toEqual([{ kind: "refused", reason }]);
    },
  );

  it.each(["not-live", "no-hits"] as const)(
    "a %s refusal before any layout is on screen ends the mode at once",
    async (reason) => {
      applied.mockImplementation(async () => ({ kind: "refused", reason }) as never);
      const a = await started();
      expect(applied.mock.calls.length).toBe(1);
      expect(a.ends).toEqual([{ kind: "refused", reason }]);
    },
  );

  it("ignores trouble from a layout no longer shown", async () => {
    const a = await started(7);
    await a.trouble("refused", 3, 6);
    expect(a.ends).toEqual([]);
  });

  it("waits out a composition before ending, until its end, a blur or 2 s", async () => {
    const a = await started();
    let composing = true;
    Object.defineProperty(a.e.view, "composing", { get: () => composing, configurable: true });
    await a.trouble("refused");
    expect(a.ends).toEqual([]);
    composing = false;
    a.e.view.dom.dispatchEvent(new Event("compositionend"));
    // Not before ProseMirror has read the composed text (its 20 ms, the plugin's 40).
    await vi.advanceTimersByTimeAsync(40);
    expect(a.ends).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(a.ends).toEqual([{ kind: "failed" }]);
    const b = await started();
    Object.defineProperty(b.e.view, "composing", { get: () => true, configurable: true });
    await b.trouble("refused");
    await vi.advanceTimersByTimeAsync(1999);
    expect(b.ends).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(b.ends).toEqual([{ kind: "failed" }]);
  });

  it("a stale drawing asks for one re-layout per layout, none while one is coming", async () => {
    const a = await started();
    const before = applied.mock.calls.length;
    await a.trouble("stale");
    await a.trouble("stale");
    expect(applied.mock.calls.length).toBe(before + 1);
    expect(a.ends).toEqual([]);
  });

  it("a layout asked behind a running one waits for the person's quiet time", async () => {
    const a = await started();
    let open: () => void = () => {};
    applied.mockImplementationOnce(
      () =>
        new Promise((res) => {
          open = () => res({ kind: "applied" });
        }),
    );
    await a.trouble("stale"); // starts a layout, held open
    const before = applied.mock.calls.length;
    // The person types: a quiet-time layout is pending.
    a.e.emit("update", { editor: a.e, transaction: a.e.state.tr, appendedTransactions: [] });
    await a.trouble("transient", 4); // asked again behind the running one
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(applied.mock.calls.length).toBe(before);
    await vi.advanceTimersByTimeAsync(1500);
    expect(applied.mock.calls.length).toBe(before + 1);
  });

  it("a page that keeps failing to load lays out again, and past the limit ends the mode", async () => {
    const a = await started();
    const before = applied.mock.calls.length;
    for (let i = 0; i < 5; i++) {
      await a.trouble("transient", 4);
      // After the quiet time, never at once.
      expect(applied.mock.calls.length).toBe(before + i);
      await vi.advanceTimersByTimeAsync(1500);
      expect(applied.mock.calls.length).toBe(before + i + 1);
    }
    expect(a.ends).toEqual([]);
    await a.trouble("transient", 4);
    expect(a.ends).toEqual([{ kind: "pages-unavailable" }]);
  });

  it("a page stale in layout after layout ends the mode instead of laying out forever", async () => {
    const a = await started(1);
    for (let inst = 1; inst <= 5; inst++) {
      a.show(inst);
      await a.trouble("stale", 4, inst);
    }
    expect(a.ends).toEqual([]);
    a.show(6);
    await a.trouble("stale", 4, 6);
    expect(a.ends).toEqual([{ kind: "refused", reason: "stale" }]);
  });
});
