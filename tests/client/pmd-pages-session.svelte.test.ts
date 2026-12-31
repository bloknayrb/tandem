// @vitest-environment happy-dom

/**
 * The layout and drawn pages one open `.pmd` shares between the Pages view and
 * the left rail's Pages tab (pmd-render pages-tab plan, item 3): one session
 * per Y.Doc, layout only while a viewer needs it, one request at a time, and
 * every blob URL revoked when the last viewer goes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { attachPmdPages } from "../../src/client/utils/pmd-pages-session.svelte.js";
import { API_PMD_PAGE, API_PMD_PAGES } from "../../src/shared/api-paths.js";

const key = `${"a".repeat(64)}:${"b".repeat(16)}`;
const answer = {
  key,
  pages: 2,
  width: 595,
  height: 842,
  labels: ["1", "2"],
  problems: [],
  replacedImages: 0,
  live: true,
  hits: false,
  kinds: [],
};

let next: Record<string, unknown> = {};
let pagesCalls = 0;
let revoked: string[] = [];
let made = 0;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  next = {};
  pagesCalls = 0;
  revoked = [];
  made = 0;
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: () => `blob:${++made}`,
    revokeObjectURL: (u: string) => revoked.push(u),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      await wait(5);
      if (url.includes(`${API_PMD_PAGES}?`)) {
        pagesCalls++;
        return new Response(JSON.stringify({ ...answer, ...next }), { status: 200 });
      }
      if (url.includes(`${API_PMD_PAGE}?`)) {
        return new Response(JSON.stringify({ svg: "<svg xmlns='http://www.w3.org/2000/svg'/>" }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 404 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PmdPagesSession", () => {
  it("is one session per Y.Doc, and a new doc for the same file starts another", () => {
    const ydoc = new Y.Doc();
    const a = attachPmdPages("s1", ydoc);
    const b = attachPmdPages("s1", ydoc);
    expect(b.session).toBe(a.session);
    const c = attachPmdPages("s1", new Y.Doc());
    expect(c.session).not.toBe(a.session);
    for (const v of [a, b, c]) v.session.detach(v.viewer);
  });

  it("lays out only while a viewer needs it, once while nothing changes", async () => {
    const { session, viewer } = attachPmdPages("s2", new Y.Doc());
    await wait(30);
    expect(pagesCalls).toBe(0);
    session.need(viewer, "slow");
    await wait(30);
    expect(pagesCalls).toBe(1);
    expect(session.pages?.pages).toBe(2);
    // A second viewer joining does not ask again.
    const other = session.attach();
    session.need(other, "fast");
    await wait(30);
    expect(pagesCalls).toBe(1);
    session.detach(other);
    session.detach(viewer);
  });

  it("asks one more time, not once per call, when asked while a request is out", async () => {
    const { session, viewer } = attachPmdPages("s3", new Y.Doc());
    session.need(viewer, "fast");
    void session.load();
    void session.load();
    void session.load();
    await wait(60);
    expect(pagesCalls).toBe(2);
    session.detach(viewer);
  });

  it("asks nothing after the last viewer goes, though an edit came while a refused request was out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await wait(40);
        pagesCalls++;
        return new Response("{}", { status: 503 });
      }),
    );
    const ydoc = new Y.Doc();
    const { session, viewer } = attachPmdPages("s3b", ydoc);
    session.need(viewer, "fast");
    await wait(10);
    // An edit while the request is out sets the debounce timer; the refusal's
    // retry must replace it, not lose it where nothing can cancel it.
    ydoc.getXmlFragment("default").insert(0, [new Y.XmlText("x")]);
    await wait(60);
    expect(pagesCalls).toBe(1);
    session.detach(viewer);
    await wait(600);
    expect(pagesCalls).toBe(1);
  });

  it("draws a shown page once, and revokes every page when the last viewer goes", async () => {
    const { session, viewer } = attachPmdPages("s4", new Y.Doc());
    session.need(viewer, "fast");
    await wait(30);
    session.setVisible(viewer, 0, true);
    session.setVisible(viewer, 1, true);
    session.setVisible(viewer, 0, true);
    await wait(30);
    expect(Object.keys(session.drawn)).toEqual(["0", "1"]);
    expect(made).toBe(2);
    session.detach(viewer);
    expect(revoked.sort()).toEqual(["blob:1", "blob:2"]);
    expect(session.pages).toBeNull();
  });

  it("revokes a page that arrives after the session is gone", async () => {
    const { session, viewer } = attachPmdPages("s5", new Y.Doc());
    session.need(viewer, "fast");
    await wait(30);
    session.setVisible(viewer, 0, true);
    session.detach(viewer);
    await wait(30);
    expect(made).toBe(1);
    expect(revoked).toEqual(["blob:1"]);
  });
  it("draws a page again after a stale answer and a reload that keeps the key", async () => {
    let staleOnce = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        await wait(5);
        if (url.includes(`${API_PMD_PAGES}?`)) {
          pagesCalls++;
          return new Response(JSON.stringify(answer), { status: 200 });
        }
        if (staleOnce) {
          staleOnce = false;
          return new Response("{}", { status: 409 });
        }
        return new Response(JSON.stringify({ svg: "<svg xmlns='http://www.w3.org/2000/svg'/>" }), {
          status: 200,
        });
      }),
    );
    const { session, viewer } = attachPmdPages("s6", new Y.Doc());
    session.need(viewer, "fast");
    await wait(30);
    session.setVisible(viewer, 0, true);
    await wait(60);
    expect(pagesCalls).toBe(2);
    expect(Object.keys(session.drawn)).toEqual(["0"]);
    session.detach(viewer);
  });

  it("stops showing 'Laying out' and keeps retrying once the quick retries run out", async () => {
    vi.useFakeTimers();
    try {
      let behind = true;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          pagesCalls++;
          return new Response(JSON.stringify(behind ? { behind: true } : answer), { status: 200 });
        }),
      );
      const { session, viewer } = attachPmdPages("s7", new Y.Doc());
      session.need(viewer, "fast");
      await vi.advanceTimersByTimeAsync(400 + 21 * 250);
      expect(session.loading).toBe(false);
      expect(session.pages).toBeNull();
      const tries = pagesCalls;
      behind = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pagesCalls).toBe(tries + 1);
      expect(session.pages?.pages).toBe(2);
      session.detach(viewer);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps drawn pages through a passing 'unavailable' and asks again", async () => {
    vi.useFakeTimers();
    try {
      let down = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes(`${API_PMD_PAGES}?`)) {
            pagesCalls++;
            return down
              ? new Response("{}", { status: 503 })
              : new Response(JSON.stringify(answer), { status: 200 });
          }
          return new Response(
            JSON.stringify({ svg: "<svg xmlns='http://www.w3.org/2000/svg'/>" }),
            {
              status: 200,
            },
          );
        }),
      );
      const { session, viewer } = attachPmdPages("s8", new Y.Doc());
      session.need(viewer, "fast");
      await vi.advanceTimersByTimeAsync(50);
      session.setVisible(viewer, 0, true);
      await vi.advanceTimersByTimeAsync(50);
      expect(Object.keys(session.drawn)).toEqual(["0"]);
      down = true;
      void session.load();
      await vi.advanceTimersByTimeAsync(50);
      expect(session.refusal).toBe("unavailable");
      expect(session.pages?.pages).toBe(2);
      expect(Object.keys(session.drawn)).toEqual(["0"]);
      down = false;
      await vi.advanceTimersByTimeAsync(1_100);
      expect(session.refusal).toBeNull();
      session.detach(viewer);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("while a problem in the text leaves no pages", () => {
    const problem = { line: 3, code: "missing-glyph", message: "m", warning: false };
    const broken = { key: `${"c".repeat(64)}:${"b".repeat(16)}`, pages: 0, problems: [problem] };

    async function open(show: number[]) {
      const { session, viewer } = attachPmdPages(`kept-${Math.random()}`, new Y.Doc());
      session.need(viewer, "fast");
      await wait(20);
      for (const n of show) session.setVisible(viewer, n, true);
      await wait(20);
      const load = async (answer: Record<string, unknown>) => {
        next = answer;
        await session.load();
      };
      return { session, viewer, load };
    }

    it("keeps the pages drawn before it, apart from the answer, until pages come back", async () => {
      const { session, viewer, load } = await open([0]);
      await load(broken);
      expect(session.pages?.pages).toBe(0);
      expect(session.lastGood?.key).toBe(key);
      expect(session.drawn[0]?.key).toBe(key);
      expect(revoked).toEqual([]);
      // Broken again, by something else: still the last pages that were good.
      await load({ ...broken, key: `${"d".repeat(64)}:${"b".repeat(16)}` });
      expect(session.lastGood?.key).toBe(key);
      await load({});
      expect(session.lastGood).toBeNull();
      expect(session.drawn[0]?.key).toBe(key);
      session.detach(viewer);
      expect(revoked.length).toBe(made);
    });

    it("keeps nothing when no page was drawn, or the file has no pages for another reason", async () => {
      const bare = await open([]);
      await bare.load(broken);
      expect(bare.session.lastGood).toBeNull();
      bare.session.detach(bare.viewer);

      next = {};
      const drawn = await open([0]);
      await drawn.load(broken);
      await drawn.load({ ...broken, key: `${"e".repeat(64)}:${"b".repeat(16)}`, problems: [] });
      expect(drawn.session.lastGood).toBeNull();
      expect(drawn.session.drawn).toEqual({});
      drawn.session.detach(drawn.viewer);
    });

    it("drops an answer asked for before the pages were closed and opened again", async () => {
      const { session, viewer } = await open([0]);
      next = broken;
      const old = session.load();
      session.need(viewer, null);
      // An edit no one counts, then open again while the old request is out.
      session.ydoc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]);
      session.need(viewer, "fast");
      await old;
      expect(session.confirmed).toBe(false);
      expect(session.pages?.pages).toBe(2);
      await wait(20);
      expect(session.confirmed).toBe(true);
      expect(session.pages?.pages).toBe(0);
      session.detach(viewer);
    });

    it("is unsure of places from when the pages are asked for again until an answer", async () => {
      const { session, viewer } = await open([0]);
      expect(session.confirmed).toBe(true);
      session.need(viewer, null);
      session.need(viewer, "fast");
      expect(session.confirmed).toBe(false);
      await wait(20);
      expect(session.confirmed).toBe(true);
      session.detach(viewer);
    });
  });

  describe("a refused layout", () => {
    const refusing = (status: number, body: string) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          await wait(5);
          pagesCalls++;
          return new Response(body, { status });
        }),
      );

    it.each([
      [422, JSON.stringify({ error: "CANNOT_LAY_OUT", reason: "time" }), "too-complex"],
      [422, JSON.stringify({ error: "CANNOT_LAY_OUT", reason: "trap" }), "cannot-lay-out"],
      [422, "not json", "cannot-lay-out"],
      [413, JSON.stringify({ error: "FILE_TOO_LARGE" }), "too-large"],
    ])("%i %s reads as %s", async (status, body, want) => {
      refusing(status, body);
      const { session, viewer } = attachPmdPages(`r-${status}-${body.length}`, new Y.Doc());
      session.need(viewer, "fast");
      await wait(30);
      expect(session.refusal).toBe(want);
      session.detach(viewer);
    });

    it("one too large or complex is not asked again on focus, only after an edit", async () => {
      refusing(422, JSON.stringify({ error: "CANNOT_LAY_OUT", reason: "time" }));
      const ydoc = new Y.Doc();
      const { session, viewer } = attachPmdPages("r-focus", ydoc);
      session.need(viewer, "fast");
      await wait(30);
      expect(pagesCalls).toBe(1);
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await wait(30);
      expect(pagesCalls).toBe(1);
      ydoc.getXmlFragment("default").insert(0, [new Y.XmlText("x")]);
      await wait(600);
      expect(pagesCalls).toBe(2);
      session.detach(viewer);
    });
  });
});
