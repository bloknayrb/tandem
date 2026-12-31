/** The requests behind "Save a copy as Portable Markdown", and the words for what they answer. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

const { invoke, desktop, downloadBlob } = vi.hoisted(() => ({
  invoke: vi.fn(),
  desktop: { value: true },
  downloadBlob: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../src/client/tauri/runtime", () => ({ isTauriRuntime: () => desktop.value }));
vi.mock("../../src/client/utils/download-blob", () => ({ downloadBlob }));
vi.mock("../../src/client/utils/default-directory", () => ({
  resolveDefaultDirectory: async () => "/home/me",
}));

import {
  type CopyRequest,
  plainCopyName,
  preparePmdCopy,
  saveAsNote,
  savePmdCopy,
  savePmdCopyWhereChosen,
  usualPageSize,
} from "../../src/client/utils/pmd-copy";
import {
  changeSentences,
  includedPictures,
  leftPictures,
  pagesSentences,
} from "../../src/client/utils/pmd-copy-words";
import { type ChangeKind, canCopyAsPmd, type PreparedCopy } from "../../src/shared/pmd/copy";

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
    [{ error: "CANNOT_COPY", reason: "superseded" }, 409, "Another Tandem window"],
    [{ error: "CANNOT_COPY", reason: "toString" }, 422, "couldn't make"],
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
    [
      { data: { documentId: null, fileName: "a.pmd" } },
      200,
      { kind: "unopened", fileName: "a.pmd" },
    ],
    [
      { error: "CANNOT_COPY", reason: "gone" },
      409,
      { kind: "again", message: expect.stringContaining("expired") },
    ],
    [
      { error: "CANNOT_COPY", reason: "changed" },
      409,
      { kind: "again", message: expect.stringContaining("has changed") },
    ],
    [
      { error: "CANNOT_COPY", reason: "full" },
      409,
      { kind: "failed", message: expect.stringContaining("disk is full") },
    ],
    [
      { error: "CANNOT_COPY", reason: "denied" },
      409,
      { kind: "elsewhere", message: expect.stringContaining("isn't allowed to write") },
    ],
    [
      { error: "INTERNAL", message: "ENOENT /home/me/x" },
      500,
      { kind: "failed", message: "The copy couldn't be saved. Try again." },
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

describe("savePmdCopyWhereChosen", () => {
  const request = {
    token: "t",
    fileName: "plan.pmd",
    filePath: "/docs/plan.md",
    openPaths: ["/docs/plan.md"],
  };
  beforeEach(() => {
    desktop.value = true;
    invoke.mockReset().mockResolvedValue("/home/me/mine.pmd");
    downloadBlob.mockReset();
    fetchMock.mockResolvedValueOnce(answer({ data: { text: "%PMD-0.1" } }, 200));
  });

  it("saves the text through the native window, then opens the file it names", async () => {
    fetchMock.mockResolvedValueOnce(
      answer({ data: { documentId: "x", fileName: "mine.pmd" } }, 200),
    );
    expect(await savePmdCopyWhereChosen(request)).toEqual({ kind: "saved", fileName: "mine.pmd" });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("save_pmd_copy", {
      stem: "plan",
      startDir: "/home/me",
      contents: "%PMD-0.1",
      openPaths: ["/docs/plan.md"],
      sourcePath: "/docs/plan.md",
    });
    expect(fetchMock.mock.calls.map(([url, init]) => [String(url), init?.body])).toEqual([
      [expect.stringMatching(/\/api\/pmd\/copy\/text$/), JSON.stringify({ token: "t" })],
      [
        expect.stringMatching(/\/api\/pmd\/copy\/open$/),
        JSON.stringify({ token: "t", filePath: "/home/me/mine.pmd" }),
      ],
    ]);
  });

  it("downloads it in a browser, which can't say where it went", async () => {
    desktop.value = false;
    expect(await savePmdCopyWhereChosen(request)).toEqual({ kind: "downloaded" });
    expect(downloadBlob).toHaveBeenCalledExactlyOnceWith(
      "%PMD-0.1",
      "plan.pmd",
      "application/octet-stream",
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("tells a closed window, a refusal, and a file that won't open apart", async () => {
    invoke.mockResolvedValueOnce(null);
    expect(await savePmdCopyWhereChosen(request)).toEqual({ kind: "cancelled" });
    expect(fetchMock).toHaveBeenCalledOnce();

    fetchMock.mockResolvedValueOnce(answer({ data: { text: "%PMD-0.1" } }, 200));
    invoke.mockRejectedValueOnce("exists");
    expect(await savePmdCopyWhereChosen(request)).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("already exists"),
    });

    fetchMock.mockResolvedValueOnce(answer({ data: { text: "%PMD-0.1" } }, 200));
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    invoke.mockResolvedValueOnce("C:\\docs\\mine.pmd");
    expect(await savePmdCopyWhereChosen(request)).toEqual({
      kind: "unopened",
      fileName: "mine.pmd",
    });
  });

  it("opens no window for a copy the server no longer has", async () => {
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(answer({ error: "CANNOT_COPY", reason: "changed" }, 409));
    expect(await savePmdCopyWhereChosen(request)).toMatchObject({ kind: "again" });
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    expect(await savePmdCopyWhereChosen(request)).toMatchObject({ kind: "failed" });
    expect(invoke).not.toHaveBeenCalled();
  });
});

it("names a copy after its original", () => {
  const paths = ["/docs/plan.md", "C:\\docs\\Notes v1.2.md", "upload://x/Scratchpad.md", "/d/.md"];
  expect(paths.map(plainCopyName)).toEqual([
    "plan.pmd",
    "Notes v1.2.pmd",
    "Scratchpad.pmd",
    ".md.pmd",
  ]);
});

it("starts on the page size of the user's place", () => {
  expect(["en-US", "en", "fr-CA", "es-MX"].map(usualPageSize)).toEqual(Array(4).fill("letter"));
  expect(["en-GB", "de", "fr", "pt-BR", "ja", "not a tag"].map(usualPageSize)).toEqual(
    Array(6).fill("a4"),
  );
});

it("offers the copy for Markdown documents alone", () => {
  expect(["md", "pmd", "txt", "html"].map((format) => canCopyAsPmd({ format }))).toEqual([
    true,
    false,
    false,
    false,
  ]);
  expect(canCopyAsPmd(undefined)).toBe(false);
});

it("points from Save As to the copy only where there can be one", () => {
  expect(saveAsNote("/a/b.pmd", "md", "md")).toContain("Save a copy as Portable Markdown");
  expect(saveAsNote("/a/b.pmd", "md", "txt")).not.toContain("Portable Markdown");
  expect(saveAsNote("/a/b.html", "md", "md")).toContain("only .md and .txt");
});

describe("the words", () => {
  type Report = PreparedCopy["report"];
  const report = (over: Partial<Report> = {}): Report => ({
    changes: {},
    properties: [],
    boxes: 0,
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
      "html-hidden": true,
      "html-comment": true,
      "picture-title": true,
      footnote: true,
      alert: true,
      math: true,
      "front-matter-as-code": true,
      mark: true,
      "editor-mark": true,
      "merged-cell": true,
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
    expect(line.name.length).toBeLessThan(210);
    const [said] = changeSentences(report({ properties: Array(9).fill("a\u202Eb") }));
    expect(said).not.toContain("\u202E");
    expect(said).toContain("and 3 more");
  });

  it("show a picture's name as it is on disk, and its size", () => {
    const copy = {
      included: [
        { file: "my photo.jpg", bytes: 300 },
        { file: "100%.png", bytes: 3 * 1024 * 1024 },
      ],
    } as PreparedCopy;
    expect(includedPictures(copy)).toEqual([
      { name: "\u2068my photo.jpg\u2069", note: "1 KB" },
      { name: "\u2068100%.png\u2069", note: "3.0 MB" },
    ]);
  });

  it("name a picture that goes along in full, however long its path", () => {
    const file = `${"deep/".repeat(80)}private.jpg`;
    const [line] = includedPictures({ included: [{ file, bytes: 1 }] } as PreparedCopy);
    expect(line.name).toContain(file);
  });

  it("stop listing left-out pictures at a length a window can hold", () => {
    const left = Array.from({ length: 1203 }, (_, i) => ({
      url: `${i}.png`,
      reason: "web" as const,
    }));
    const lines = leftPictures(report({ pictures: { packed: 0, left } }));
    expect(lines).toHaveLength(201);
    expect(lines[200].name).toBe("And 1,003 more.");
  });

  it("say what of the pages won't show", () => {
    expect(pagesSentences({ count: 1, wideTables: 0, wideLines: 0 }, 0)).toEqual(["1 page."]);
    expect(pagesSentences({ count: 1, wideTables: 0, wideLines: 0 }, 1)[1]).toMatch(
      /^1 character shows as a box .* The words are in the file\.$/,
    );
    expect(pagesSentences({ count: 4, wideTables: 2, wideLines: 1 }, 0)).toEqual([
      "4 pages.",
      "2 tables are too wide for the page. They run into the margin and may be cut off.",
      "Code or unbroken text is too wide for its space in 1 place. It runs into the margin and may be cut off.",
    ]);
    expect(pagesSentences({ problem: "characters" }, 0)[0]).toContain("All of the words are in");
  });
});
