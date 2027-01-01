/**
 * The lazy page drawings of one layout instance (plan 4.4 §3): which pages
 * load, which are released, what each answer does, and that every URL made
 * is revoked, whatever happens (the counting test).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  blockPages,
  joinWindows,
  MAX_FETCHES,
  MAX_HELD,
  PageImages,
  type PageImagesDeps,
  type PageTrouble,
  pageWindow,
} from "../../../src/client/editor/pmd-page-edit/page-images";
import { type BlockTree, type PmdPages, readHits } from "../../../src/client/utils/pmd-pages";
import type { PageAnswer } from "../../../src/client/utils/pmd-runs";

type Answer = PageAnswer<{ svg: string; hits: unknown; removed: number[] | null }>;

/** Deps whose answers the test hands out by hand, counting URLs made and revoked. */
function rig(count: number, lists?: number[][]) {
  const made = new Set<string>();
  const revoked = new Set<string>();
  let next = 0;
  const pending = new Map<number, { resolve: (a: Answer) => void; signal: AbortSignal }>();
  const asked: number[] = [];
  const makeUrl = (_svg: string) => {
    const url = `blob:${next++}`;
    made.add(url);
    return url;
  };
  const wait = (n: number, signal: AbortSignal) =>
    new Promise<Answer>((resolve) => {
      asked.push(n);
      pending.set(n, { resolve, signal });
      signal.addEventListener("abort", () => resolve("aborted"));
    });
  let decodeFails = false;
  let decodeGate: Promise<void> | null = null;
  const deps: PageImagesDeps = {
    stripped: (_d, _k, n, _w, signal) => wait(n, signal),
    whole: async (_d, _k, n, make, signal) => {
      const a = await wait(n, signal);
      return typeof a === "object" ? { ok: { url: make(a.ok.svg), hits: readHits(a.ok.hits) } } : a;
    },
    decode: async (url) => {
      if (decodeGate) await decodeGate;
      if (decodeFails) throw new Error("bad");
      const img = document.createElement("img");
      img.dataset.url = url;
      return img;
    },
    makeUrl,
    revoke: (url) => {
      expect(made.has(url), `revoked a URL never made: ${url}`).toBe(true);
      expect(revoked.has(url), `revoked twice: ${url}`).toBe(false);
      revoked.add(url);
    },
  };
  const l = lists ?? Array.from({ length: count }, (_, n) => (n % 2 ? [n] : []));
  const images = new PageImages("doc", "k", l, deps);
  const troubles: [PageTrouble, number][] = [];
  const changed: number[] = [];
  images.listen({ changed: (n) => changed.push(n), trouble: (k, n) => troubles.push([k, n]) });
  /** Answers page `n` (its stripped list echoed exactly unless `removed` says otherwise). */
  const answer = async (n: number, a?: Answer) => {
    const p = pending.get(n);
    if (!p) throw new Error(`page ${n} not asked`);
    pending.delete(n);
    p.resolve(a ?? { ok: { svg: "<svg x/>", hits: {}, removed: [...l[n]] } });
    await vi.advanceTimersByTimeAsync(0);
  };
  return {
    images,
    asked,
    pending,
    answer,
    made,
    revoked,
    troubles,
    changed,
    failDecode: (v: boolean) => {
      decodeFails = v;
    },
    holdDecode: (gate: Promise<void> | null) => {
      decodeGate = gate;
    },
    balanced: () => [...made].every((u) => revoked.has(u)),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("pageWindow", () => {
  it("loads two pages around the view and three more ahead, nearest first", () => {
    const w = pageWindow(10, 11, 150, 1);
    expect(w.want.slice(0, 2)).toEqual([10, 11]);
    expect([...w.want].sort((a, z) => a - z)).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(w.keepFrom).toBe(4);
    expect(w.keepTo).toBe(17);
    expect(pageWindow(0, 0, 150, -1).want).toEqual([0, 1, 2]);
    expect(pageWindow(148, 160, 150, 0).want).toEqual([148, 149, 147, 146]);
  });

  it("joins the caret's window and the view's, the caret's first", () => {
    const j = joinWindows(pageWindow(0, 0, 150, 0), pageWindow(100, 100, 150, 0));
    expect(j.want.slice(0, 3)).toEqual([0, 1, 2]);
    expect(j.want).toContain(100);
    expect(j.keepFrom).toBe(0);
    expect(j.keepTo).toBe(106);
  });
});

describe("PageImages", () => {
  it("asks a page with no paired block whole and the others stripped, at most six at once", async () => {
    const r = rig(150);
    r.images.setWindow(pageWindow(20, 21, 150, 1));
    expect(r.asked).toHaveLength(MAX_FETCHES);
    for (const n of [...r.pending.keys()]) await r.answer(n);
    // The rest of the window followed as fetches freed.
    expect(r.asked.length).toBe(9);
    for (const n of [...r.pending.keys()]) await r.answer(n);
    expect(r.images.drawn(20)).toBe(true);
    expect(r.images.undrawnNear().size).toBe(0);
    r.images.destroy();
    expect(r.balanced()).toBe(true);
  });

  it("releases pages far from the view and asks them again when they come near", async () => {
    const r = rig(150);
    r.images.setWindow(pageWindow(0, 0, 150, 0));
    for (const n of [...r.pending.keys()]) await r.answer(n);
    expect(r.images.drawn(1)).toBe(true);
    r.images.setWindow(pageWindow(100, 100, 150, 1));
    expect(r.images.drawn(1)).toBe(false);
    expect(r.changed).toContain(1);
    for (const n of [...r.pending.keys()]) await r.answer(n);
    r.images.setWindow(pageWindow(0, 0, 150, -1));
    expect(r.pending.has(1)).toBe(true);
    for (const n of [...r.pending.keys()]) await r.answer(n);
    expect(r.images.drawn(1)).toBe(true);
    r.images.destroy();
    expect(r.balanced()).toBe(true);
  });

  it("holds at most forty drawings, evicting the farthest outside the window", async () => {
    const r = rig(150);
    // A wide keep span, so only the cap releases anything.
    for (let top = 0; top < 120; top += 3) {
      r.images.setWindow({ ...pageWindow(top, top + 2, 150, 1), keepFrom: 0, keepTo: 149 });
      for (const n of [...r.pending.keys()]) await r.answer(n);
      expect(r.images.held()).toBeLessThanOrEqual(MAX_HELD);
    }
    expect(r.images.drawn(118)).toBe(true);
    expect(r.images.drawn(0)).toBe(false);
    r.images.destroy();
    expect(r.balanced()).toBe(true);
  });

  it("a stale answer stops the instance and says so once", async () => {
    const r = rig(10);
    r.images.setWindow(pageWindow(0, 0, 10, 0));
    await r.answer(0, "stale");
    expect(r.troubles).toEqual([["stale", 0]]);
    for (const n of [...r.pending.keys()]) await r.answer(n);
    r.images.setWindow(pageWindow(5, 5, 10, 0));
    expect(r.pending.size).toBe(0);
    r.images.destroy();
    expect(r.balanced()).toBe(true);
  });

  it("a page not stripped exactly, or answered under a conflict, is refused and ends the instance", async () => {
    const r = rig(10);
    r.images.setWindow(pageWindow(1, 1, 10, 0));
    await r.answer(1, { ok: { svg: "<svg x/>", hits: {}, removed: null } });
    expect(r.troubles).toEqual([["refused", 1]]);
    r.images.destroy();
    const c = rig(10);
    c.images.setWindow(pageWindow(1, 1, 10, 0));
    await c.answer(1, "conflict");
    expect(c.troubles).toEqual([["conflict", 1]]);
    c.images.destroy();
    expect(r.balanced() && c.balanced()).toBe(true);
  });

  it("retries through the fetch cap: pages retrying together never exceed six in flight", async () => {
    const r = rig(150);
    r.images.setWindow(pageWindow(20, 21, 150, 1));
    const first = [...r.pending.keys()];
    expect(first).toHaveLength(MAX_FETCHES);
    for (const n of first) await r.answer(n, "transient");
    // The rest of the window took the freed fetches and is still in flight.
    expect(r.pending.size).toBe(3);
    await vi.advanceTimersByTimeAsync(1500);
    expect(r.pending.size).toBe(MAX_FETCHES);
    r.images.destroy();
  });

  it("retries a transient page at 1.5, 3 and 6 s, then says so", async () => {
    const r = rig(4);
    r.images.setWindow(pageWindow(0, 0, 4, 0));
    for (const n of [...r.pending.keys()]) if (n !== 0) await r.answer(n);
    await r.answer(0, "transient");
    expect(r.pending.has(0)).toBe(false);
    for (const wait of [1500, 3000, 6000]) {
      await vi.advanceTimersByTimeAsync(wait);
      expect(r.pending.has(0)).toBe(true);
      await r.answer(0, "transient");
    }
    expect(r.troubles).toEqual([["transient", 0]]);
    // Out of retries: not asked again, not even after a while, until a
    // window asks for the page anew.
    expect(r.pending.has(0)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(r.pending.has(0)).toBe(false);
    r.images.setWindow(pageWindow(0, 0, 4, 0));
    expect(r.pending.has(0)).toBe(false);
    r.images.setWindow(pageWindow(3, 3, 4, 0));
    r.images.setWindow(pageWindow(0, 0, 4, 0));
    expect(r.pending.has(0)).toBe(true);
    // A failed decode is transient too.
    const d = rig(2);
    d.failDecode(true);
    d.images.setWindow(pageWindow(0, 0, 2, 0));
    await d.answer(0);
    expect(d.images.drawn(0)).toBe(false);
    d.images.destroy();
    r.images.destroy();
    expect(r.balanced() && d.balanced()).toBe(true);
  });

  it("a page released while it decodes is thrown away, not shown or refused", async () => {
    const r = rig(150);
    let open: () => void = () => {};
    r.holdDecode(
      new Promise<void>((res) => {
        open = res;
      }),
    );
    r.images.setWindow(pageWindow(0, 0, 150, 0));
    await r.answer(0);
    r.images.setWindow(pageWindow(100, 100, 150, 0));
    r.holdDecode(null);
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.images.drawn(0)).toBe(false);
    expect(r.troubles).toEqual([]);
    r.images.destroy();
    expect(r.balanced()).toBe(true);
  });

  it("settles a wait on the first trouble, on every page shown, or on its time", async () => {
    const r = rig(10);
    r.images.setWindow(pageWindow(0, 0, 10, 0));
    const all = r.images.settled([0, 1, 2]);
    for (const n of [0, 1, 2]) await r.answer(n);
    expect(await all).toBeNull();
    const late = r.images.settled([9], 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await late).toBe("timeout");
    r.images.setWindow(pageWindow(5, 5, 10, 0));
    const bad = r.images.settled([5]);
    await r.answer(5, "transient");
    expect(await bad).toBe("transient");
    r.images.destroy();
    expect(r.balanced()).toBe(true);
  });

  it("a patient wait waits out a transient page's retries, then reports it", async () => {
    const r = rig(4);
    r.images.setWindow(pageWindow(0, 0, 4, 0));
    for (const n of [...r.pending.keys()]) if (n !== 0) await r.answer(n);
    const ok = r.images.settled([0], undefined, true);
    let done = false;
    void ok.then(() => {
      done = true;
    });
    await r.answer(0, "transient");
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    await r.answer(0);
    expect(await ok).toBeNull();
    const s = rig(4);
    s.images.setWindow(pageWindow(0, 0, 4, 0));
    const bad = s.images.settled([0], undefined, true);
    await s.answer(0, "transient");
    for (const wait of [1500, 3000, 6000]) {
      await vi.advanceTimersByTimeAsync(wait);
      await s.answer(0, "transient");
    }
    expect(await bad).toBe("transient");
    r.images.destroy();
    s.images.destroy();
  });

  it("tells trouble seen before anyone listens once someone does", async () => {
    const r = rig(4);
    r.images.listen(null);
    r.images.setWindow(pageWindow(0, 0, 4, 0));
    await r.answer(0, "stale");
    expect(r.troubles).toEqual([]);
    const later: [PageTrouble, number][] = [];
    r.images.listen({ changed: () => {}, trouble: (k, n) => later.push([k, n]) });
    // Never inside the call (it runs in the editor's view update).
    expect(later).toEqual([]);
    await Promise.resolve();
    expect(later).toEqual([["stale", 0]]);
    r.images.destroy();
  });

  it("counting: every URL made is revoked, across scroll, release, eviction, failures and the end", async () => {
    const r = rig(150);
    let open: () => void = () => {};
    for (let top = 0; top < 150; top += 2) {
      r.images.setWindow(pageWindow(top, top + 1, 150, 1));
      const ns = [...r.pending.keys()];
      for (const [i, n] of ns.entries()) {
        if (i % 7 === 3) await r.answer(n, "transient");
        else await r.answer(n);
      }
    }
    // A decode overtaken by a release, and fetches still in flight at the end.
    r.holdDecode(
      new Promise<void>((res) => {
        open = res;
      }),
    );
    r.images.setWindow(pageWindow(10, 10, 150, -1));
    const first = [...r.pending.keys()][0];
    await r.answer(first);
    r.images.destroy();
    r.holdDecode(null);
    open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.made.size).toBeGreaterThan(50);
    expect(r.balanced()).toBe(true);
  });
});

describe("blockPages", () => {
  const doc = (n: number): BlockTree => ({
    childCount: n,
    child: () => ({
      childCount: 1,
      child: () => {
        throw new Error("leaf");
      },
      nodeSize: 3,
      type: { name: "paragraph" },
    }),
  });
  const pages = (over: Partial<PmdPages>): PmdPages => ({
    key: "k",
    pages: 2,
    width: 1,
    height: 1,
    labels: ["1", "2"],
    problems: [],
    carriesFonts: true,
    replacedImages: 0,
    live: true,
    unmerged: false,
    hits: true,
    kinds: ["paragraph", "paragraph", "paragraph"],
    ranges: { starts: [[0], [1]], ends: [[1], [2]] },
    editOnPages: [],
    layoutMs: 1,
    ...over,
  });

  it("names each block's pages, a block across a break on both", () => {
    const m = blockPages(doc(3), pages({}));
    expect(m && [...m]).toEqual([
      [0, [0]],
      [1, [0, 1]],
      [2, [1]],
    ]);
  });

  it("fails closed on anything it cannot know", () => {
    expect(blockPages(doc(3), pages({ ranges: undefined }))).toBeNull();
    expect(
      blockPages(doc(3), pages({ ranges: { starts: [[0], null], ends: [[1], [2]] } })),
    ).toBeNull();
    expect(blockPages(doc(3), pages({ hits: false }))).toBeNull();
    expect(blockPages(doc(2), pages({}))).toBeNull();
  });
});

describe("PageImages' click maps", () => {
  it("keeps each page's hits from a stripped answer, after its drawing is released", async () => {
    const deps: PageImagesDeps = {
      stripped: async () => ({
        ok: { svg: "<svg x/>", hits: { rows: [[1000, 0, 500, 0]], paths: [[2]] }, removed: [1] },
      }),
      whole: async () => "refused",
      decode: async () => document.createElement("img"),
      makeUrl: () => "blob:x",
      revoke: () => {},
    };
    const images = new PageImages("d", "k", [[1]], deps);
    expect(images.hits(0)).toBeNull();
    images.setWindow({ want: [0], keepFrom: 0, keepTo: 0 });
    await images.settled([0]);
    expect(images.hits(0)?.paths).toEqual([[2]]);
    images.setWindow({ want: [], keepFrom: 5, keepTo: 5 });
    expect(images.drawn(0)).toBe(false);
    expect(images.hits(0)?.paths).toEqual([[2]]);
    images.destroy();
  });
});
