/** The requests behind "Save a copy as Portable Markdown", and the words for what they answer. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  type CopyRequest,
  canCopyAsPmd,
  preparePmdCopy,
  savePmdCopy,
  usualPageSize,
} from "../../src/client/utils/pmd-copy";
import {
  changeSentences,
  includedPictures,
  leftPictures,
  pagesSentences,
} from "../../src/client/utils/pmd-copy-words";
import type { ChangeKind, CopyReport, PreparedCopy } from "../../src/shared/pmd/copy";

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const request = (): CopyRequest => ({
  documentId: "d",
  ydoc: new Y.Doc(),
  pageSize: "a4",
  pictures: true,
});
const live = () => new AbortController().signal;
const noWait = async () => {};

describe("preparePmdCopy", () => {
  it("asks again until the server has the latest edits", async () => {
    const copy = { token: "t" };
    fetchMock
      .mockResolvedValueOnce(answer({ behind: true }))
      .mockResolvedValueOnce(answer({ data: copy }));
    expect(await preparePmdCopy(request(), live(), noWait)).toEqual(copy);
    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(body).toMatchObject({ documentId: "d", pageSize: "a4", pictures: true });
    expect(body.sv).toBeTypeOf("string");
  });

  it("gives up with a reason when the edits never arrive", async () => {
    fetchMock.mockImplementation(async () => answer({ behind: true }));
    expect(await preparePmdCopy(request(), live(), noWait)).toContain("latest edits");
  });

  it.each([
    [{ error: "CANNOT_COPY", reason: "empty" }, 422, "nothing in this document"],
    [{ error: "CANNOT_COPY", reason: "too-deep" }, 422, "nested deeper"],
    [{ error: "CANNOT_COPY", reason: "toString" }, 422, "just now"],
    [{ error: "UNAVAILABLE", reason: "not-loaded" }, 503, "still opening"],
    [{ error: "FORBIDDEN" }, 403, "just now"],
  ])("puts %j in words", async (body, status, words) => {
    fetchMock.mockResolvedValueOnce(answer(body, status));
    expect(await preparePmdCopy(request(), live(), noWait)).toContain(words);
  });

  it("says so when the server doesn't answer, and rejects when the window gave up", async () => {
    fetchMock.mockRejectedValue(new TypeError("offline"));
    expect(await preparePmdCopy(request(), live(), noWait)).toContain("didn't answer");
    const abort = new AbortController();
    abort.abort();
    await expect(preparePmdCopy(request(), abort.signal, noWait)).rejects.toThrow();
  });
});

describe("savePmdCopy", () => {
  it.each([
    [{ data: { documentId: "x", fileName: "a.pmd" } }, 200, { kind: "saved", fileName: "a.pmd" }],
    [{ error: "CANNOT_COPY", reason: "gone" }, 409, { kind: "gone" }],
    [
      { error: "PERMISSION_DENIED", message: "No room." },
      403,
      { kind: "failed", message: "No room." },
    ],
  ])("reads %j", async (body, status, outcome) => {
    fetchMock.mockResolvedValueOnce(answer(body, status));
    expect(await savePmdCopy("t")).toEqual(outcome);
  });

  it("does not claim nothing was saved when the answer was lost", async () => {
    fetchMock.mockRejectedValue(new TypeError("offline"));
    expect(await savePmdCopy("t")).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("Look for the new file"),
    });
  });
});

it("starts on the page size of the user's place", () => {
  expect(["en-US", "en", "fr-CA", "es-MX"].map(usualPageSize)).toEqual(Array(4).fill("letter"));
  expect(["en-GB", "de", "fr", "pt-BR", "ja", "not a tag"].map(usualPageSize)).toEqual(
    Array(6).fill("a4"),
  );
});

it("offers the copy for Markdown files on disk alone", () => {
  expect(canCopyAsPmd({ format: "md", source: "file" })).toBe(true);
  expect(canCopyAsPmd({ format: "md", source: "upload" })).toBe(false);
  expect(canCopyAsPmd({ format: "pmd", source: "file" })).toBe(false);
  expect(canCopyAsPmd({ format: "txt", source: "file" })).toBe(false);
});

describe("the words", () => {
  const report = (over: Partial<CopyReport> = {}): CopyReport => ({
    title: "",
    changes: {},
    properties: [],
    pictures: { packed: 0, left: [] },
    ...over,
  });

  it("agree in number, and are silent about what didn't happen", () => {
    expect(changeSentences(report())).toEqual([]);
    expect(changeSentences(report({ changes: { alert: 0, footnote: 1 } }))).toEqual([
      "1 footnote is now in a numbered list at the end.",
    ]);
    expect(changeSentences(report({ changes: { alert: 2 } }))).toEqual([
      "2 callouts are now quotes with a bold label.",
    ]);
  });

  it("have a sentence for one and for many of every kind", () => {
    const kinds: Record<ChangeKind, true> = {
      "link-file": true,
      "link-heading": true,
      html: true,
      "html-comment": true,
      "picture-title": true,
      footnote: true,
      alert: true,
      math: true,
      "front-matter-as-code": true,
      mark: true,
      "editor-mark": true,
      break: true,
      character: true,
    };
    for (const count of [1, 1234]) {
      const changes = Object.fromEntries(Object.keys(kinds).map((k) => [k, count]));
      const said = changeSentences(report({ changes }));
      expect(said).toHaveLength(Object.keys(kinds).length);
      for (const s of said) expect(s).toMatch(/^[A-Z0-9].*\.$/);
    }
  });

  it("can't be reordered or drowned by a name from the document", () => {
    const [line] = leftPictures(
      report({
        pictures: { packed: 0, left: [{ url: `\u202Egnp.${"x".repeat(500)}.png`, reason: "web" }] },
      }),
    );
    expect(line.name).not.toContain("\u202E");
    expect(line.name.length).toBeLessThan(100);
    const [said] = changeSentences(report({ properties: Array(9).fill("a\u202Eb") }));
    expect(said).not.toContain("\u202E");
    expect(said).toContain("and 3 more");
  });

  it("show a picture's name as it is on disk, and its size", () => {
    const copy = {
      included: [
        { url: "my%20photo.jpg", bytes: 300 },
        { url: "100%.png", bytes: 3 * 1024 * 1024 },
      ],
    } as PreparedCopy;
    expect(includedPictures(copy)).toEqual([
      { name: "\u2068my photo.jpg\u2069", note: "1 KB" },
      { name: "\u2068100%.png\u2069", note: "3.0 MB" },
    ]);
  });

  it("say what of the pages won't show", () => {
    expect(pagesSentences({ count: 1, wideTables: 0, wideLines: 0 })).toEqual(["1 page."]);
    expect(pagesSentences({ count: 4, wideTables: 2, wideLines: 1 })).toEqual([
      "4 pages.",
      "2 tables are wider than the page and will be cut off at its edge.",
      "1 long line of code or unbroken text is wider than the page and will be cut off at its edge.",
    ]);
    expect(pagesSentences({ problem: "characters" })[0]).toContain("All of the words are in");
  });
});
