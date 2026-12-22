import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  saveSkippedMessage,
  saveStore,
  triggerSave,
} from "../../../src/client/actions/builtin.svelte";
import { type ActionExecutor, mountActionExecutor } from "../../../src/client/actions/executor.js";
import { makeActionDeps } from "./deps-bag.js";

/** Did `notify` fire with this severity and a message containing `substring`?
 *
 * Asserted over `mock.calls` rather than with `toHaveBeenCalledWith`, which
 * matches on the FULL argument list: `notifyUser` always forwards a third
 * `opts` argument (usually `undefined`), so a two-argument expectation silently
 * stops matching — and its `.not.` form silently starts passing vacuously. */
function notified(
  notify: { mock: { calls: unknown[][] } },
  severity: string,
  substring: string,
): boolean {
  return notify.mock.calls.some(
    ([sev, msg]) => sev === severity && typeof msg === "string" && msg.includes(substring),
  );
}

/** A 200 response carrying a specific SaveResult body. */
function fetchWith(data: Record<string, unknown>) {
  return () =>
    Promise.resolve(
      new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
}

/** A `fetch` stub that records its `init` — the request BODY is what #1941's
 * two specs are about, and `fetchWith`'s zero-arg shape types `mock.calls` as
 * an empty tuple, so the argument is unreachable through it. */
function savedFetchSpy() {
  return vi.fn((_url: unknown, _init?: RequestInit) =>
    Promise.resolve(
      new Response(JSON.stringify({ data: { status: "saved" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

function sentBody(spy: ReturnType<typeof savedFetchSpy>): unknown {
  return JSON.parse(String(spy.mock.calls[0]?.[1]?.body));
}

function fetchFail() {
  return Promise.resolve(
    new Response(JSON.stringify({ message: "disk full" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

/** Bind the action deps with a document path (the only field that varies).
 *
 * `triggerSave` is exported and driven directly here, NOT through an action —
 * it reaches `notify` via `currentActionDeps()`, which is exactly why that
 * accessor exists. Routing this file through `mountActionExecutor` is what
 * proves the accessor covers the non-action callers. */
let executor: ActionExecutor | null = null;
const wireDeps = (notify: (...args: unknown[]) => void, path: string): void => {
  executor = mountActionExecutor(makeActionDeps({ notify, getActiveDocumentPath: () => path }));
};

// File-level, not per-describe: every block here binds an executor, and a leaked
// one stays module-global and would leak `notify` into the next file.
afterEach(() => {
  executor?.dispose();
  executor = null;
  vi.unstubAllGlobals();
});

describe("triggerSave / saveStore.lastSaveOk", () => {
  const notify = vi.fn();

  beforeEach(() => {
    notify.mockClear();
    wireDeps(notify, "/tmp/doc.md");
  });

  it("sets lastSaveOk=true after a successful save", async () => {
    vi.stubGlobal("fetch", vi.fn(fetchWith({ status: "saved" })));
    await expect(triggerSave("doc-1")).resolves.toBe(true);
    expect(saveStore.lastSaveOk).toBe(true);
    expect(saveStore.saving).toBe(false);
    expect(notify.mock.calls.filter(([sev]) => sev === "error")).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("sends only the document id", async () => {
    const fetchMock = savedFetchSpy();
    vi.stubGlobal("fetch", fetchMock);
    await triggerSave("doc-1");
    expect(sentBody(fetchMock)).toEqual({ documentId: "doc-1" });
    vi.unstubAllGlobals();
  });

  it("sets lastSaveOk=false and notifies on a failed (non-ok) response", async () => {
    vi.stubGlobal("fetch", vi.fn(fetchFail));
    await expect(triggerSave("doc-1")).resolves.toBe(false);
    expect(saveStore.lastSaveOk).toBe(false);
    expect(saveStore.saving).toBe(false);
    expect(notified(notify, "error", "disk full")).toBe(true);
    vi.unstubAllGlobals();
  });

  // #1816: a 200 body reporting `status: "error"` (document-service.ts's own
  // scrubbed reason) still carries `errorCode` — triggerSave renders it as a
  // parenthetical details suffix, the client-side layer distinct from (and
  // unaffected by) the server's own `pushNotification` scrub.
  it("appends the errno as a details suffix when the result carries one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        fetchWith({
          status: "error",
          reason: "The document could not be saved.",
          errorCode: "EACCES",
        }),
      ),
    );
    await expect(triggerSave("doc-1")).resolves.toBe(false);
    expect(
      notified(notify, "error", "Save failed: The document could not be saved. (EACCES)"),
    ).toBe(true);
    vi.unstubAllGlobals();
  });

  // (post-ship review of #1816/#1897) `result.errorCode` can be "UNKNOWN"
  // (document-service.ts's own catch-all fallback), which gets no jargon suffix.
  it('omits the suffix for the "UNKNOWN" fallback code', async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        fetchWith({
          status: "error",
          reason: "The document could not be saved.",
          errorCode: "UNKNOWN",
        }),
      ),
    );
    await expect(triggerSave("doc-1")).resolves.toBe(false);
    expect(notified(notify, "error", "Save failed: The document could not be saved.")).toBe(true);
    expect(notified(notify, "error", "(UNKNOWN)")).toBe(false);
    vi.unstubAllGlobals();
  });

  // cr-3 (J2 review round 3): the client always prefixes the server's
  // `reason` with "Save failed: " — a reason that (redundantly) repeats
  // "save failed" itself stutters. Pins that the server's own generic
  // fallback text (not just this test's fixture) doesn't reintroduce it.
  it("does not stutter 'Save failed: The save failed.' on the generic fallback reason", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(fetchWith({ status: "error", reason: "The document could not be saved." })),
    );
    await expect(triggerSave("doc-1")).resolves.toBe(false);
    expect(notified(notify, "error", "The save failed.")).toBe(false);
    vi.unstubAllGlobals();
  });

  it("sets lastSaveOk=false and notifies when the request throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("network down"))),
    );
    await expect(triggerSave("doc-1")).resolves.toBe(false);
    expect(saveStore.lastSaveOk).toBe(false);
    expect(saveStore.saving).toBe(false);
    expect(notified(notify, "error", "try again")).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe("saveSkippedMessage", () => {
  it.each([
    ["EXTERNAL_CONFLICT", "changed on disk"],
    ["PROMOTION_REQUIRED", "Save As"],
    ["READ_ONLY", "read-only"],
    ["READ_ONLY_FILE", "read-only on disk"],
    ["UNSUPPORTED_FORMAT", "format"],
    ["SAVE_IN_PROGRESS", "already in progress"],
    ["SOURCE_MISSING", "no longer exists"],
  ])("maps %s to honest user-facing copy", (code, expected) => {
    expect(saveSkippedMessage(code)).toContain(expected);
  });

  it("uses a reason from an older server without claiming success", () => {
    expect(saveSkippedMessage(undefined, "Legacy skip")).toBe("Not saved — Legacy skip.");
  });

  it("keeps the Saved flash off for every skipped response", async () => {
    const notify = vi.fn();
    wireDeps(notify, "/tmp/doc.md");
    vi.stubGlobal(
      "fetch",
      vi.fn(fetchWith({ status: "skipped", skipCode: "READ_ONLY", reason: "Read-only" })),
    );
    await expect(triggerSave("doc-1")).resolves.toBe(false);
    expect(saveStore.lastSaveOk).toBe(false);
    expect(notified(notify, "warning", "read-only")).toBe(true);
    vi.unstubAllGlobals();
  });

  it("says nothing on a clean save", async () => {
    const notify = vi.fn();
    wireDeps(notify, "/tmp/doc.md");
    vi.stubGlobal("fetch", vi.fn(fetchWith({ status: "saved" })));
    await triggerSave("doc-1");
    expect(notify).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("says nothing for a clean document on a read-only file (#2273)", async () => {
    const notify = vi.fn();
    wireDeps(notify, "/tmp/doc.md");
    vi.stubGlobal(
      "fetch",
      vi.fn(fetchWith({ status: "skipped", skipCode: "NO_CHANGES", reason: "No unsaved changes" })),
    );
    await expect(triggerSave("doc-1")).resolves.toBe(false);
    expect(saveStore.lastSaveOk).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
