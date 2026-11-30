import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { docHash } from "../../src/server/annotations/doc-hash.js";
import {
  addUserReply,
  createAnnotationLifecycle,
  removeAnnotationRecord,
} from "../../src/server/annotations/lifecycle.js";
import {
  createStore,
  resetForTesting as resetStoreForTesting,
} from "../../src/server/annotations/store.js";
import {
  getTombstones,
  type ObserverCleanup,
  registerAnnotationObserver,
  resetForTesting,
} from "../../src/server/annotations/sync.js";
import { handleRemoveAnnotation } from "../../src/server/mcp/routes/remove-annotation.js";
import {
  getBuffer as getNotificationBuffer,
  resetForTesting as resetNotificationsForTesting,
} from "../../src/server/notifications.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withMcp } from "../../src/shared/origins.js";
import { useTmpAnnotationsEnvWithFlag } from "../helpers/annotation-store-env.js";
import { clearOpenDocs, setupDoc } from "../helpers/doc-service.js";
import { unanchored } from "../helpers/positions.js";
import { createAnnotation, noRelay } from "../helpers/ydoc-factory.js";

useTmpAnnotationsEnvWithFlag("tandem-remove-annotation-test-");

const observerCleanups: ObserverCleanup[] = [];

/** Mirror the production wiring: register the sync observer so the tombstone
 * ledger is updated automatically on Y.Map deletes (see #695). */
function bindObserver(ydoc: ReturnType<typeof setupDoc>, filePath: string) {
  const hash = docHash(filePath);
  const store = createStore(hash, { filePath });
  const cleanup = registerAnnotationObserver({
    ydoc,
    store,
    docHash: hash,
    meta: { filePath },
  });
  observerCleanups.push(cleanup);
}

beforeEach(() => {
  clearOpenDocs();
  resetForTesting();
  resetStoreForTesting();
});

afterEach(() => {
  while (observerCleanups.length) observerCleanups.pop()?.("close");
});

describe("removeAnnotationRecord", () => {
  it("deletes annotation from map and records tombstone", () => {
    const ydoc = setupDoc("rm-fn-1", "Hello world");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const filePath = "/tmp/rm-fn-1.md";
    bindObserver(ydoc, filePath);
    const id = createAnnotation(map, ydoc, "comment", unanchored(0, 5), "test note");

    // No wrapper argument: the BROWSER default. That is the case worth pinning
    // for the tombstone, because Unit 8e moved the browser's Archive off `mcp`
    // and the ledger's indifference to origin is what makes that safe —
    // `sync.ts` records from the Y.Map delete event, before its `DURABLE_SKIP`
    // check. #700 moved it there in the first place because browser-origin
    // deletes and stale-tab CRDT merges bypassed the old explicit call, which
    // is also what retired this function's `filePath` parameter.
    const result = removeAnnotationRecord(ydoc, id);

    expect(result).toStrictEqual({ kind: "ok", id });
    expect(map.has(id)).toBe(false);

    const tombstones = getTombstones(docHash(filePath));
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0].id).toBe(id);
  });

  it("cleans up orphaned replies", () => {
    const ydoc = setupDoc("rm-fn-2", "Hello world");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const id = createAnnotation(map, ydoc, "comment", unanchored(0, 5), "noted");

    addUserReply(ydoc, id, "reply 1", noRelay);
    createAnnotationLifecycle(ydoc).reply(
      id,
      "reply 2",
      { kind: "none" },
      "own",
      { kind: "untracked" },
      noRelay,
    );

    const repliesMap = ydoc.getMap(Y_MAP_ANNOTATION_REPLIES);
    expect(repliesMap.size).toBe(2);

    removeAnnotationRecord(ydoc, id);

    expect(repliesMap.size).toBe(0);
  });

  it("returns NOT_FOUND for non-existent annotation", () => {
    const ydoc = setupDoc("rm-fn-3", "Hello world");

    const result = removeAnnotationRecord(ydoc, "fake_id");

    expect(result).toStrictEqual({ kind: "not-found", id: "fake_id" });
  });

  it("does not delete replies belonging to other annotations", () => {
    const ydoc = setupDoc("rm-fn-4", "Hello world test");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const id1 = createAnnotation(map, ydoc, "comment", unanchored(0, 5), "first");
    const id2 = createAnnotation(map, ydoc, "comment", unanchored(6, 11), "second");

    addUserReply(ydoc, id1, "reply to first", noRelay);
    addUserReply(ydoc, id2, "reply to second", noRelay);

    const repliesMap = ydoc.getMap(Y_MAP_ANNOTATION_REPLIES);
    expect(repliesMap.size).toBe(2);

    removeAnnotationRecord(ydoc, id1);

    expect(repliesMap.size).toBe(1);
    let remainingAnnotationId: string | undefined;
    repliesMap.forEach((v) => {
      remainingAnnotationId = (v as { annotationId: string }).annotationId;
    });
    expect(remainingAnnotationId).toBe(id2);
  });
});

/**
 * #2553: the highlight toggle-off and eraser no longer delete in the browser;
 * they call this route with `highlightToggle: true`. Under the flag the server
 * re-checks the toggle's match guards on its own replica, and a record that is
 * already gone or has changed is a quiet 200 — never a "Remove failed" toast,
 * because a double click or a concurrent delete is not a failure the user made.
 */
describe("handleRemoveAnnotation with highlightToggle (#2553)", () => {
  function mockRes(): Response & { _status: number; _json: unknown } {
    const res = {
      _status: 200,
      _json: undefined as unknown,
      status(code: number) {
        this._status = code;
        return this;
      },
      json(body: unknown) {
        this._json = body;
        return this;
      },
    };
    return res as unknown as Response & { _status: number; _json: unknown };
  }
  const reqWith = (body: unknown) => ({ body }) as unknown as Request;

  function userHighlight(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: "h1",
      author: "user",
      type: "highlight",
      audience: "private",
      range: { from: 0, to: 5 },
      content: "",
      status: "pending",
      timestamp: 1,
      color: "yellow",
      ...extra,
    };
  }

  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetNotificationsForTesting();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  function call(body: Record<string, unknown>) {
    const res = mockRes();
    handleRemoveAnnotation(reqWith(body), res);
    return res;
  }

  it("removes a matching user highlight, sweeps its replies, and toasts nothing", () => {
    const ydoc = setupDoc("hl-ok", "Hello world");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    withMcp(ydoc, () => map.set("h1", userHighlight()));
    addUserReply(ydoc, "h1", "to myself", noRelay);

    const res = call({
      annotationId: "h1",
      documentId: "hl-ok",
      highlightToggle: true,
      expectColor: "yellow",
    });

    expect(res._status).toBe(200);
    expect(res._json).toEqual({ data: { removed: true, annotationId: "h1" } });
    expect(map.has("h1")).toBe(false);
    expect(ydoc.getMap(Y_MAP_ANNOTATION_REPLIES).size).toBe(0);
    expect(getNotificationBuffer()).toEqual([]);
  });

  it("an absent record is a quiet 200, not a 404 with a toast", () => {
    setupDoc("hl-absent", "Hello world");
    const res = call({ annotationId: "gone", documentId: "hl-absent", highlightToggle: true });

    expect(res._status).toBe(200);
    expect(res._json).toEqual({
      data: { removed: false, annotationId: "gone", reason: "absent" },
    });
    expect(getNotificationBuffer()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("gone"));
  });

  it("a document that is not open is a quiet 200 under the flag", () => {
    const res = call({ annotationId: "h1", documentId: "hl-nodoc", highlightToggle: true });
    expect(res._status).toBe(200);
    expect((res._json as { data: { reason: string } }).data.reason).toBe("no-document");
    expect(getNotificationBuffer()).toEqual([]);
  });

  it.each([
    ["edited content", { content: "x" }, undefined],
    ["accepted status", { status: "accepted" }, undefined],
    ["a Claude comment", { author: "claude", type: "comment", audience: "outbound" }, undefined],
    ["another color than the toggle saw", {}, "blue"],
  ])("keeps the record when it no longer matches the toggle: %s", (_label, extra, expectColor) => {
    const ydoc = setupDoc("hl-changed", "Hello world");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    withMcp(ydoc, () => map.set("h1", userHighlight(extra)));

    const res = call({
      annotationId: "h1",
      documentId: "hl-changed",
      highlightToggle: true,
      ...(expectColor ? { expectColor } : {}),
    });

    expect(res._status).toBe(200);
    expect(res._json).toEqual({ data: { removed: false, annotationId: "h1", reason: "changed" } });
    expect(map.has("h1")).toBe(true);
    expect(getNotificationBuffer()).toEqual([]);
  });

  it.each([
    ["a non-boolean flag", { highlightToggle: "yes" }],
    ["a flag without a documentId", { highlightToggle: true, documentId: undefined }],
    ["a non-string expectColor", { highlightToggle: true, expectColor: 3 }],
  ])("refuses %s with a 400", (_label, extra) => {
    const ydoc = setupDoc("hl-bad", "Hello world");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    withMcp(ydoc, () => map.set("h1", userHighlight()));

    const res = call({ annotationId: "h1", documentId: "hl-bad", ...extra });

    expect(res._status).toBe(400);
    expect(map.has("h1")).toBe(true);
  });

  it("without the flag an unknown id still 404s and toasts (the Archive contract)", () => {
    setupDoc("hl-archive", "Hello world");
    const res = call({ annotationId: "nope", documentId: "hl-archive" });
    expect(res._status).toBe(404);
    expect(getNotificationBuffer().map((n) => n.dedupKey)).toEqual(["remove-error:nope"]);
  });
});
