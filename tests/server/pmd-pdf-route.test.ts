import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Request, Response } from "express";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `GET /api/pmd/pdf` (pmd-render PDF export plan): an open `.pmd` as a checked
 * PDF, from the text a save would write now, for Tandem's own window alone.
 */

const openDocs = new Map<
  string,
  { id: string; filePath: string; format: string; readOnly: boolean; source: "file" | "upload" }
>();
vi.mock(
  import("../../src/server/documents/registry.js"),
  () => ({ getOpenDocs: () => openDocs }) as never,
);
const ydocs = new Map<string, Y.Doc>();
vi.mock(
  import("../../src/server/yjs/provider.js"),
  () => ({ getDocument: (id: string) => ydocs.get(id) }) as never,
);

import * as Y from "yjs";
import { mdastToYDoc } from "../../src/server/file-io/mdast-ydoc.js";
import { loadPmd } from "../../src/server/file-io/pmd/file.js";
import { shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import { clearPmdPagesState } from "../../src/server/mcp/routes/pmd-pages.js";
import { makePmdPdfHandler } from "../../src/server/mcp/routes/pmd-pdf.js";
import type { OwnWindowPolicy } from "../../src/server/models/own-window.js";

const fixtures = resolve(import.meta.dirname, "../fixtures/pmd");
const dir = mkdtempSync(join(tmpdir(), "pmd-pdf-"));
afterAll(async () => {
  await shutdownPmdPages();
  rmSync(dir, { recursive: true, force: true });
});

const handler = makePmdPdfHandler({ classify: () => "own-window" } as unknown as OwnWindowPolicy);

function mockRes() {
  const res = {
    _status: 200,
    _json: undefined as unknown,
    _body: undefined as Buffer | undefined,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) {
      this.headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      this._status = code;
      return this;
    },
    json(body: unknown) {
      this._json = body;
      return this;
    },
    end(body: Buffer) {
      this._body = body;
      return this;
    },
  };
  return res as typeof res & Response;
}

function req(query: Record<string, string>, headers: Record<string, string> = {}): Request {
  return {
    query,
    socket: { remoteAddress: "127.0.0.1" },
    headers: { "sec-fetch-site": "same-origin", ...headers },
  } as unknown as Request;
}

const sv = (doc: Y.Doc) => Buffer.from(Y.encodeStateVector(doc)).toString("base64url");

function open(id: string, fixture: string, edit?: (t: string) => string): Y.Doc {
  const filePath = join(dir, `${id}.pmd`);
  copyFileSync(join(fixtures, fixture), filePath);
  if (edit) writeFileSync(filePath, edit(readFileSync(filePath, "utf8")));
  openDocs.set(id, { id, filePath, format: "pmd", readOnly: false, source: "file" });
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(readFileSync(filePath, "utf8")).tree);
  ydocs.set(id, doc);
  return doc;
}

beforeEach(() => {
  openDocs.clear();
  ydocs.clear();
  clearPmdPagesState();
});

describe("GET /api/pmd/pdf", () => {
  it("answers the PDF as an unnamed, uncached attachment", async () => {
    const doc = open("d1", "report.pmd");
    const res = mockRes();
    await handler(req({ documentId: "d1", sv: sv(doc) }), res);
    expect(res._status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe("attachment");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res._body?.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("answers behind until the server holds the editor's changes", async () => {
    const doc = open("d1", "article.pmd");
    const ahead = new Y.Doc();
    Y.applyUpdate(ahead, Y.encodeStateAsUpdate(doc));
    ahead.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]);
    const res = mockRes();
    await handler(req({ documentId: "d1", sv: sv(ahead) }), res);
    expect(res._json).toEqual({ behind: true });
  });

  it("names the links it refuses", async () => {
    const doc = open("d1", "article.pmd", (t) =>
      t.replace("%PMD:body\n", "%PMD:body\nSee [a](javascript:alert(1)).\n\n"),
    );
    const res = mockRes();
    await handler(req({ documentId: "d1", sv: sv(doc) }), res);
    expect(res._status).toBe(422);
    expect(res._json).toMatchObject({ error: "PDF_LINKS", links: ["javascript:alert(1)"] });
  });

  it("makes one PDF at a time", async () => {
    const doc = open("d1", "article.pmd");
    const a = mockRes();
    const b = mockRes();
    await Promise.all([
      handler(req({ documentId: "d1", sv: sv(doc) }), a),
      handler(req({ documentId: "d1", sv: sv(doc) }), b),
    ]);
    expect([a._status, b._status].sort()).toEqual([200, 429]);
  });

  it("exports a document whose state vector is too long to compare, from the server's text", async () => {
    open("d1", "report.pmd");
    const res = mockRes();
    await handler(req({ documentId: "d1", sv: "A".repeat(8001) }), res);
    expect(res._status).toBe(200);
    expect(res._body?.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("answers 404 when the file is gone, not an error page", async () => {
    const doc = open("d1", "report.pmd");
    rmSync(join(dir, "d1.pmd"));
    const res = mockRes();
    await handler(req({ documentId: "d1", sv: sv(doc) }), res);
    expect(res._status).toBe(404);
    expect(res._json).toMatchObject({ error: "FILE_GONE" });
  });

  it("answers 503 while the document's room is not loaded, whatever the vector", async () => {
    const doc = open("d1", "report.pmd");
    const vector = sv(doc);
    ydocs.delete("d1");
    const res = mockRes();
    await handler(req({ documentId: "d1", sv: vector }), res);
    expect(res._status).toBe(503);
    expect(res._json).toMatchObject({ error: "UNAVAILABLE", reason: "not-loaded" });
  });

  it("exports a file with more comments than a save can remap, since they are left out", async () => {
    const many = ':: comment {at=3 by="Sam Lee" date=2026-10-06}\n\n'.repeat(2001);
    const doc = open("d1", "report.pmd", (t) =>
      t.replace(/%PMD:comments\n[\s\S]*?%PMD:end/, `%PMD:comments\n${many}%PMD:end`),
    );
    const res = mockRes();
    await handler(req({ documentId: "d1", sv: sv(doc) }), res);
    expect(res._status).toBe(200);
  });

  it("refuses a cross-site request, an upload, and a missing state vector", async () => {
    const doc = open("d1", "article.pmd");
    const cross = mockRes();
    await handler(
      req({ documentId: "d1", sv: sv(doc) }, { "sec-fetch-site": "cross-site" }),
      cross,
    );
    expect(cross._status).toBe(403);
    const missing = mockRes();
    await handler(req({ documentId: "d1" }), missing);
    expect(missing._status).toBe(400);
    openDocs.set("u", {
      id: "u",
      filePath: "upload://x",
      format: "pmd",
      readOnly: true,
      source: "upload",
    });
    const up = mockRes();
    await handler(req({ documentId: "u", sv: "AA" }), up);
    expect(up._status).toBe(404);
  });
});
