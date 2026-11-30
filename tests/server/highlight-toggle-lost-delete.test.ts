/**
 * #2553 item 1: the browser's highlight toggle-off used to `delete` the record
 * from its own replica. A Y.Map delete that loses to a concurrent server `set`
 * (the `refreshRange` re-anchor every read path persists) leaves no trace the
 * write arbiter can detect — Yjs records nothing when it applies a delete of an
 * already-replaced item — so the highlight came back on both sides, silently,
 * in either clientID order.
 *
 * The toggle-off and the eraser now ask the server through
 * `POST /api/remove-annotation` with `highlightToggle: true`, and the in-place
 * recolor is a presence-checked `set` the arbiter can order. These specs drive
 * the real client functions against a server doc with the arbiter attached, and
 * route the client's `fetch` into the real handler.
 *
 * The browser is a second `Y.Doc`; its updates reach the server through
 * `Y.applyUpdate` with an object origin (a Hocuspocus `Connection`'s shape).
 */

import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  highlightRemover,
  highlightRemoverForTab,
} from "../../src/client/editor/toolbar/highlight-remover.js";
import { toggleHighlight } from "../../src/client/editor/toolbar/highlight-toggle.js";
import { makeAnnotationWriteArbiter } from "../../src/server/annotations/write-arbiter.js";
import { handleRemoveAnnotation } from "../../src/server/mcp/routes/remove-annotation.js";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withBrowser, withInternal, withMcp } from "../../src/shared/origins.js";
import type { TandemNotification } from "../../src/shared/types.js";
import { clearOpenDocs, setupDoc } from "../helpers/doc-service.js";

type Rec = Record<string, unknown>;
const connection = { kind: "test-connection" };
const RANGE = { from: 0, to: 5 };

function push(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), connection);
}

/** Route the client's `fetch` into the real handler, as the loopback server would. */
function routeFetchToHandler(): void {
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    let status = 200;
    let json: unknown;
    const res = {
      status(code: number) {
        status = code;
        return res;
      },
      json(body: unknown) {
        json = body;
        return res;
      },
    } as unknown as Response;
    handleRemoveAnnotation({ body: JSON.parse(init.body) } as Request, res);
    return { ok: status < 400, status, json: async () => json };
  });
}

const settle = () => new Promise((r) => setTimeout(r, 5));

let docSerial = 0;

function makePair(serverWins: boolean) {
  const documentId = `hl-race-${docSerial++}`;
  const server = setupDoc(documentId, "Hello world");
  const browser = new Y.Doc();
  server.clientID = serverWins ? 2000 : 1000;
  browser.clientID = serverWins ? 1000 : 2000;
  const detach = makeAnnotationWriteArbiter({ docName: documentId, doc: server });
  push(server, browser);
  const sMap = server.getMap(Y_MAP_ANNOTATIONS);
  const bMap = browser.getMap(Y_MAP_ANNOTATIONS);
  let syncs = 0;
  const remove = highlightRemover({
    documentId,
    ydoc: browser,
    absentSettleMs: 5,
    // Stands in for the provider: the browser's pending updates reach the server.
    waitForSync: async () => {
      syncs++;
      push(browser, server);
    },
  });
  return { server, browser, sMap, bMap, remove, detach, syncs: () => syncs };
}

beforeEach(() => {
  clearOpenDocs();
  routeFetchToHandler();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([
  [true, "server clientID higher"],
  [false, "browser clientID higher"],
])("highlight toggle-off racing a server write (%s: %s)", (serverWins) => {
  it("a toggle-off concurrent with a server re-anchor stays removed on both sides", async () => {
    const p = makePair(serverWins);
    toggleHighlight(p.browser, RANGE, "yellow", p.remove);
    push(p.browser, p.server);
    push(p.server, p.browser);
    const key = [...p.sMap.keys()][0];
    expect(key, "fixture: the add reached the server").toBeDefined();

    // The refreshRange persist shape: a server write the browser has not seen.
    withInternal(p.server, () =>
      p.sMap.set(key, { ...(p.sMap.get(key) as Rec), range: { from: 0, to: 5 }, rev: 2 }),
    );
    expect(toggleHighlight(p.browser, RANGE, "yellow", p.remove)).toBe("removed");
    await settle();
    push(p.browser, p.server);
    push(p.server, p.browser);

    expect(p.sMap.has(key), "server").toBe(false);
    expect(p.bMap.has(key), "browser").toBe(false);
    p.detach();
  });

  it("an in-place recolor concurrent with Claude's remove stays removed (delete wins)", async () => {
    const p = makePair(serverWins);
    toggleHighlight(p.browser, RANGE, "yellow", p.remove);
    push(p.browser, p.server);
    push(p.server, p.browser);
    const key = [...p.sMap.keys()][0];

    withMcp(p.server, () => p.sMap.delete(key));
    expect(toggleHighlight(p.browser, RANGE, "blue", p.remove)).toBe("recolored");
    push(p.browser, p.server);
    push(p.server, p.browser);

    expect(p.sMap.size, "server").toBe(0);
    expect(p.bMap.size, "browser").toBe(0);
    p.detach();
  });

  it("a toggle-off made before the add reached the server still removes it", async () => {
    const p = makePair(serverWins);
    // The add has not been sent: HTTP and the WebSocket are not ordered, so the
    // request must wait for the browser's pending updates to land first.
    toggleHighlight(p.browser, RANGE, "yellow", p.remove);
    const key = [...p.bMap.keys()][0];
    expect(toggleHighlight(p.browser, RANGE, "yellow", p.remove)).toBe("removed");
    await settle();
    push(p.server, p.browser);

    expect(p.sMap.has(key), "server").toBe(false);
    expect(p.bMap.has(key), "browser").toBe(false);
    expect(p.syncs()).toBeGreaterThanOrEqual(1);
    p.detach();
  });
});

describe("highlight removal retry", () => {
  it("retries once after the next sync when the server lacks a record this window holds", async () => {
    const documentId = "hl-retry";
    const server = setupDoc(documentId, "Hello world");
    const browser = new Y.Doc();
    const bMap = browser.getMap(Y_MAP_ANNOTATIONS);
    withBrowser(browser, () =>
      bMap.set("h1", {
        id: "h1",
        author: "user",
        type: "highlight",
        audience: "private",
        range: RANGE,
        content: "",
        status: "pending",
        timestamp: 1,
        color: "yellow",
      }),
    );
    let syncs = 0;
    const remove = highlightRemover({
      documentId,
      ydoc: browser,
      absentSettleMs: 5,
      // The first wait resolves before the add lands (a provider that had not yet
      // counted it); the second delivers it.
      waitForSync: async () => {
        if (++syncs === 2) push(browser, server);
      },
    });

    await expect(remove(["h1"], "yellow")).resolves.toEqual({});
    expect(server.getMap(Y_MAP_ANNOTATIONS).has("h1")).toBe(false);
    expect(syncs).toBe(2);
  });

  it("reports, never silently drops, a record the server still lacks after the retry", async () => {
    const documentId = "hl-retry-fail";
    setupDoc(documentId, "Hello world");
    const browser = new Y.Doc();
    const bMap = browser.getMap(Y_MAP_ANNOTATIONS);
    withBrowser(browser, () => bMap.set("h1", { id: "h1", type: "highlight" }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const onFailure = vi.fn();
    const remove = highlightRemover({
      documentId,
      ydoc: browser,
      waitForSync: async () => {},
      onFailure,
      absentSettleMs: 5,
    });

    await expect(remove(["h1"], "yellow")).resolves.toEqual({ h1: "kept" });
    expect(error).toHaveBeenCalled();
    expect(onFailure, "the user is told, not only the console").toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith("still-present");
  });

  it("absent twice after a sync the provider confirmed counts as removed, without telling the user", async () => {
    const documentId = "hl-absent-synced";
    const server = setupDoc(documentId, "Hello world");
    const browser = new Y.Doc();
    const sMap = server.getMap(Y_MAP_ANNOTATIONS);
    withMcp(server, () => sMap.set("h1", highlight("h1")));
    push(server, browser);
    // Removed elsewhere; the delete is slower to reach this window than both settle waits.
    withMcp(server, () => sMap.delete("h1"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const onFailure = vi.fn();
    const remove = highlightRemover({
      documentId,
      ydoc: browser,
      waitForSync: async () => true,
      onFailure,
      absentSettleMs: 5,
    });

    await expect(remove(["h1"], "yellow")).resolves.toEqual({});
    expect(error).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("a request the server never answers times out as a failure the user is told about", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        (_url: string, init: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) =>
            init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      );
      const browser = new Y.Doc();
      withBrowser(browser, () => browser.getMap(Y_MAP_ANNOTATIONS).set("h1", highlight("h1")));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const onFailure = vi.fn();
      const remove = highlightRemover({
        documentId: "hl-hung",
        ydoc: browser,
        waitForSync: async () => true,
        onFailure,
      });

      const result = remove(["h1"], "yellow");
      await vi.advanceTimersByTimeAsync(10_000);
      // Unknown, not "kept": the server may have removed it before the abort.
      await expect(result).resolves.toEqual({ h1: "unknown" });
      expect(onFailure).toHaveBeenCalledTimes(1);
      expect(onFailure).toHaveBeenCalledWith("unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an absent record whose delete arrives here while it waits counts as removed, without an error", async () => {
    const documentId = "hl-absent-elsewhere";
    const server = setupDoc(documentId, "Hello world");
    const browser = new Y.Doc();
    const sMap = server.getMap(Y_MAP_ANNOTATIONS);
    withMcp(server, () => sMap.set("h1", highlight("h1")));
    push(server, browser);
    // Claude removes it; the delete has reached the server but not this window.
    withMcp(server, () => sMap.delete("h1"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const onFailure = vi.fn();
    let syncs = 0;
    const remove = highlightRemover({
      documentId,
      ydoc: browser,
      waitForSync: async () => {
        syncs++;
      },
      onFailure,
      absentSettleMs: 1000,
    });
    setTimeout(() => push(server, browser), 2);

    await expect(remove(["h1"], "yellow")).resolves.toEqual({});
    expect(error).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(syncs, "no retry: the delete was seen").toBe(1);
  });

  it("the eraser waits for sync once per request, not once per highlight", async () => {
    const documentId = "hl-eraser-batch";
    const server = setupDoc(documentId, "Hello world");
    const browser = new Y.Doc();
    const bMap = browser.getMap(Y_MAP_ANNOTATIONS);
    withBrowser(browser, () => {
      bMap.set("h1", highlight("h1"));
      bMap.set("h2", highlight("h2"));
    });
    let syncs = 0;
    const remove = highlightRemover({
      documentId,
      ydoc: browser,
      waitForSync: async () => {
        syncs++;
        push(browser, server);
      },
    });

    await expect(remove(["h1", "h2"])).resolves.toEqual({});
    expect(server.getMap(Y_MAP_ANNOTATIONS).size).toBe(0);
    expect(syncs).toBe(1);
  });

  it("a request that fails tells the user", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("connection refused");
    });
    const browser = new Y.Doc();
    withBrowser(browser, () => browser.getMap(Y_MAP_ANNOTATIONS).set("h1", highlight("h1")));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onFailure = vi.fn();
    const remove = highlightRemover({
      documentId: "hl-fail",
      ydoc: browser,
      waitForSync: async () => {},
      onFailure,
    });

    await expect(remove(["h1"], "yellow")).resolves.toEqual({ h1: "unknown" });
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith("unknown");
  });

  it("a non-2xx answer is an unknown outcome", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 500, json: async () => ({}) }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onFailure = vi.fn();
    const remove = removerFor(onFailure);

    await expect(remove(["h1"], "yellow")).resolves.toEqual({ h1: "unknown" });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("unknown");
  });

  it.each([["no-document"], ["something-new"]])(
    "a definite decline (%s) that leaves the record present tells the user",
    async (reason) => {
      stubAnswer({ data: { removed: false, reason } });
      const onFailure = vi.fn();
      const remove = removerFor(onFailure);

      await expect(remove(["h1"], "yellow")).resolves.toEqual({ h1: "kept" });
      expect(onFailure).toHaveBeenCalledExactlyOnceWith("still-present");
    },
  );

  it("a 'changed' decline is quiet", async () => {
    stubAnswer({ data: { removed: false, reason: "changed" } });
    const onFailure = vi.fn();
    const remove = removerFor(onFailure);

    await expect(remove(["h1"], "yellow")).resolves.toEqual({ h1: "changed" });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("the unknown-outcome notice does not claim the highlight is still there", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("connection refused");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const browser = new Y.Doc();
    withBrowser(browser, () => browser.getMap(Y_MAP_ANNOTATIONS).set("h1", highlight("h1")));
    const notify = vi.fn<(n: TandemNotification) => void>();
    const provider = { unsyncedChanges: 0, on: () => {}, off: () => {} };
    const remove = highlightRemoverForTab(
      { id: "hl-notice", ydoc: browser, provider } as unknown as Parameters<
        typeof highlightRemoverForTab
      >[0],
      notify,
    );

    await remove?.(["h1"], "yellow");
    expect(notify).toHaveBeenCalledTimes(1);
    const message = notify.mock.calls[0][0].message;
    expect(message).toMatch(/may not have been removed/);
    expect(message).not.toMatch(/still in the document/);
  });
});

describe("highlight removal answers this window cannot trust", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("'changed' after an unconfirmed sync is unknown: it may be this window's own recolor", async () => {
    stubAnswer({ data: { removed: false, reason: "changed" } });
    const onFailure = vi.fn();
    const remove = removerFor(onFailure, async () => false);

    await expect(remove(["h1"], "yellow")).resolves.toEqual({ h1: "unknown" });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("unknown");
  });

  it.each([
    ["an empty body", {}],
    ["no data", { error: "x" }],
    ["removed false with no reason", { data: { removed: false } }],
    ["an empty reason", { data: { removed: false, reason: "" } }],
    ["a non-string reason", { data: { removed: false, reason: 7 } }],
  ])("a 2xx with %s is unknown, not kept", async (_label, body) => {
    stubAnswer(body);
    const onFailure = vi.fn();
    const remove = removerFor(onFailure);

    await expect(remove(["h1"], "yellow")).resolves.toEqual({ h1: "unknown" });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("unknown");
  });

  it("a 2xx whose body does not parse is unknown", async () => {
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("bad json");
      },
    }));
    const onFailure = vi.fn();
    const remove = removerFor(onFailure);

    await expect(remove(["h1"], "yellow")).resolves.toEqual({ h1: "unknown" });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("unknown");
  });

  it("the toggle's backstop release reports through the unknown-outcome notice", () => {
    const onFailure = vi.fn();
    const remove = removerFor(onFailure);

    remove.reportUnconfirmed?.();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("unknown");
  });
});

/** Every `fetch` answers 200 with `body`. */
function stubAnswer(body: unknown): void {
  vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, json: async () => body }));
}

/** A remover over a browser doc holding `h1`, with no server behind it. */
function removerFor(
  onFailure: (kind: "still-present" | "unknown") => void,
  waitForSync: () => Promise<boolean> = async () => true,
) {
  const browser = new Y.Doc();
  withBrowser(browser, () => browser.getMap(Y_MAP_ANNOTATIONS).set("h1", highlight("h1")));
  return highlightRemover({
    documentId: "hl-answer",
    ydoc: browser,
    waitForSync,
    onFailure,
    absentSettleMs: 5,
  });
}

function highlight(id: string): Rec {
  return {
    id,
    author: "user",
    type: "highlight",
    audience: "private",
    range: RANGE,
    content: "",
    status: "pending",
    timestamp: 1,
    color: "yellow",
  };
}
