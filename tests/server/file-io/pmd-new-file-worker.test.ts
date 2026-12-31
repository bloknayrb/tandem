/** Making a copy in a worker of its own (`src/server/file-io/pmd-new-file.ts`). */
import { describe, expect, it, vi } from "vitest";
import { loadPmd } from "../../../src/server/file-io/pmd/file.js";
import { type CopySource, cancelCopy, makeCopy } from "../../../src/server/file-io/pmd-new-file.js";
import * as pages from "../../../src/server/file-io/pmd-pages.js";

// So that a test can make one of its functions fail.
vi.mock("../../../src/server/file-io/pmd-pages.js", async (original) => ({
  ...(await original<typeof pages>()),
}));

const source = (markdown: string, more: Partial<CopySource> = {}): CopySource => ({
  markdown,
  name: "notes",
  pageSize: "a4",
  readPictures: async (urls) => urls.map((url) => ({ url, reason: "missing" })),
  ...more,
});

describe("making a copy", () => {
  it("gives the file, what changed, and its pages", async () => {
    const readPictures = vi.fn(source("").readPictures);
    const made = await makeCopy(source("# Hi\n\n[x](y.md) ![cat](cat.png)", { readPictures }));
    if (!made.ok) throw new Error(made.reason);
    expect(readPictures.mock.calls).toEqual([[["cat.png"], expect.any(AbortSignal)]]);
    expect(loadPmd(made.text).issues).toEqual([]);
    expect(made.report).toMatchObject({
      title: "Hi",
      changes: { "link-file": 1 },
      pictures: { packed: 0, left: [{ url: "cat.png", reason: "missing" }] },
    });
    expect(made.pages).toMatchObject({ pages: 1, problems: [] });
  });

  it("gives the file even when it has no pages, with the reason", async () => {
    const made = await makeCopy(source("नमस्ते"));
    expect(made).toMatchObject({
      ok: true,
      pages: { pages: 0, problems: [{ code: "unsupported-script" }] },
    });
  });

  it("says when there is nothing to copy, or it nests too deep", async () => {
    expect(await makeCopy(source("<!-- a -->"))).toEqual({ ok: false, reason: "empty" });
    expect(await makeCopy(source(`${"> ".repeat(300)}x`))).toEqual({
      ok: false,
      reason: "too-deep",
    });
  });

  it("ends an older one for a newer one", async () => {
    let asked = () => {};
    const waiting = new Promise<void>((r) => {
      asked = r;
    });
    let answer = () => {};
    const slow = makeCopy(
      source("![a](a.png)", {
        readPictures: (urls) =>
          new Promise((resolve) => {
            answer = () => resolve(urls.map((url) => ({ url, reason: "missing" })));
            asked();
          }),
      }),
    );
    await waiting;
    const newer = makeCopy(source("b"));
    answer();
    expect(await slow).toEqual({ ok: false, reason: "superseded" });
    expect(await newer).toMatchObject({ ok: true });
  });

  it.each([
    ["never answers", () => {}],
    ["fails", (reject: (err: Error) => void) => reject(new Error("late"))],
  ])("is called off at once when reading the pictures %s", async (_, after) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let fail: (err: Error) => void = () => {};
    let asked = () => {};
    const waiting = new Promise<void>((r) => {
      asked = r;
    });
    const readPictures = () =>
      new Promise<never>((_resolve, reject) => {
        fail = reject;
        asked();
      });
    const made = makeCopy(source("![a](a.png)", { readPictures }));
    await waiting;
    cancelCopy();
    after(fail);
    expect(await made).toEqual({ ok: false, reason: "superseded" });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("answers when no worker can be started", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const start = vi.spyOn(pages, "spawnPagesWorker").mockImplementation(() => {
      throw new Error("no threads");
    });
    expect(await makeCopy(source("a"))).toEqual({ ok: false, reason: "crashed" });
    start.mockRestore();
    log.mockRestore();
  });

  it("gives the file when the page engine is not there", async () => {
    const load = vi.spyOn(pages, "engineModule").mockRejectedValue(new Error("ENOENT"));
    expect(await makeCopy(source("a"))).toMatchObject({
      ok: true,
      pages: { unknown: "unavailable" },
    });
    load.mockRestore();
  });

  it("refuses what the file format cannot nest", async () => {
    const list = Array.from({ length: 40 }, (_, k) => `${"  ".repeat(k)}- a`).join("\n");
    expect(await makeCopy(source(list))).toEqual({ ok: false, reason: "cannot-merge" });
  });

  it("can be called off", async () => {
    const made = makeCopy(source("a"));
    cancelCopy();
    expect(await made).toEqual({ ok: false, reason: "superseded" });
  });

  it("answers, and logs no word of it, when reading the pictures fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const readPictures = () => Promise.reject(new Error("secret/cat.png"));
    expect(await makeCopy(source("![a](secret/cat.png)", { readPictures }))).toEqual({
      ok: false,
      reason: "crashed",
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
    log.mockRestore();
  });
});
