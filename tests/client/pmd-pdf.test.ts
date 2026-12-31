import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

const { invoke, desktop, downloadBlob } = vi.hoisted(() => ({
  invoke: vi.fn(),
  desktop: { value: true },
  downloadBlob: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../src/client/tauri/runtime", () => ({
  isTauriRuntime: () => desktop.value,
}));
vi.mock("../../src/client/utils/download-blob", () => ({ downloadBlob }));
vi.mock("../../src/client/utils/default-directory", () => ({
  readDefaultSaveDirectory: () => "/home/me",
}));

import { BEHIND_TRIES } from "../../src/client/utils/pmd-pages.js";
import {
  exportPmdPdf,
  failureMessage,
  fetchPdf,
  folderOf,
} from "../../src/client/utils/pmd-pdf.js";

const pdfResponse = () =>
  new Response(new Blob(["%PDF-1.7 x"]), { headers: { "Content-Type": "application/pdf" } });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const request = () => ({
  documentId: "d1",
  ydoc: new Y.Doc(),
  stem: "report",
  filePath: "/docs/report.pmd",
  openPaths: ["/docs/report.pmd"],
});

beforeEach(() => {
  desktop.value = true;
  invoke.mockReset();
  downloadBlob.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("fetchPdf", () => {
  it("asks again while the server is behind the edits, then gives up", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({ behind: true }))
      .mockResolvedValueOnce(pdfResponse());
    const wait = vi.fn(async () => {});
    const got = await fetchPdf("d1", new Y.Doc(), wait);
    expect(got).toBeInstanceOf(Blob);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[0][0])).toMatch(/\/api\/pmd\/pdf\?documentId=d1&sv=/);

    fetch.mockReset().mockImplementation(async () => json({ behind: true }));
    expect(await fetchPdf("d1", new Y.Doc(), wait)).toMatch(/hadn't reached/);
    expect(fetch).toHaveBeenCalledTimes(BEHIND_TRIES);
  });

  it("words the server's refusals", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ error: "PDF_LINKS", links: ["file:///x"] }, 422),
    );
    expect(await fetchPdf("d1", new Y.Doc())).toMatch(/\(file:\/\/\/x\)/);
    expect(failureMessage(429, { error: "BUSY" })).toMatch(/Another PDF/);
    expect(failureMessage(409, { error: "CANNOT_MERGE" })).toMatch(/unsaved edits/);
    expect(failureMessage(413, null)).toMatch(/too large/);
    expect(failureMessage(422, { error: "CANNOT_EXPORT", reason: "refused" })).toMatch(
      /Pages view/,
    );
    expect(failureMessage(422, { error: "CANNOT_EXPORT", reason: "trap" })).not.toMatch(
      /Pages view/,
    );
    expect(failureMessage(503, null)).toMatch(/Try again/);
    expect(failureMessage(404, { error: "FILE_GONE" })).toMatch(/can't find this file/);
  });
});

describe("folderOf", () => {
  it("keeps a root's separator, so the Save dialog opens there", () => {
    expect(folderOf("C:\\docs\\r.pmd")).toBe("C:\\docs");
    expect(folderOf("C:\\r.pmd")).toBe("C:\\");
    expect(folderOf("/r.pmd")).toBe("/");
    expect(folderOf("/home/a/r.pmd")).toBe("/home/a");
    expect(folderOf("r.pmd")).toBeNull();
  });
});

describe("exportPmdPdf", () => {
  it("downloads in a browser", async () => {
    desktop.value = false;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(pdfResponse());
    expect(await exportPmdPdf(request())).toEqual({ kind: "downloaded" });
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), "report.pdf", "application/pdf");
  });

  it("hands the desktop the PDF in base64, the source file and the open paths, never a target", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(pdfResponse());
    invoke.mockResolvedValue("report.pdf");
    expect(await exportPmdPdf(request())).toEqual({ kind: "saved", fileName: "report.pdf" });
    expect(invoke).toHaveBeenCalledWith("save_pdf_export", {
      stem: "report",
      startDir: "/docs",
      contentsB64: btoa("%PDF-1.7 x"),
      openPaths: ["/docs/report.pmd"],
      sourcePath: "/docs/report.pmd",
    });
  });

  it("tells a cancel from a refusal", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => pdfResponse());
    invoke.mockResolvedValue(null);
    expect(await exportPmdPdf(request())).toEqual({ kind: "cancelled" });
    invoke.mockRejectedValue("exists");
    expect(await exportPmdPdf(request())).toEqual({
      kind: "failed",
      message: expect.stringMatching(/already exists/),
    });
  });
});
