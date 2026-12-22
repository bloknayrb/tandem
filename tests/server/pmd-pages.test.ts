import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Request, Response } from "express";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Real pages for `.pmd` files (pmd-render page-layout plan, PR 2): the pages
 * worker and `GET /api/pmd/pages` / `GET /api/pmd/page`, run against the
 * vendored layout engine.
 */

const openDocs = new Map<
  string,
  { id: string; filePath: string; format: string; readOnly: boolean; source: "file" | "upload" }
>();
vi.mock(
  import("../../src/server/documents/registry.js"),
  () => ({ getOpenDocs: () => openDocs }) as never,
);

import { checkPageSvg } from "../../src/server/file-io/pmd/layout-engine.js";
import {
  drawPage,
  dropPages,
  layOut,
  layoutKey,
  PmdPagesError,
  shutdownPmdPages,
} from "../../src/server/file-io/pmd-pages.js";
import {
  clearPmdPagesState,
  makePmdPageHandler,
  makePmdPagesHandler,
} from "../../src/server/mcp/routes/pmd-pages.js";
import type { OwnWindowPolicy } from "../../src/server/models/own-window.js";

const fixtures = resolve(import.meta.dirname, "../fixtures/pmd");
const dir = mkdtempSync(join(tmpdir(), "pmd-pages-"));
afterAll(async () => {
  await shutdownPmdPages();
  rmSync(dir, { recursive: true, force: true });
});

const ownWindow = { classify: () => "own-window" } as unknown as OwnWindowPolicy;
const pagesHandler = makePmdPagesHandler(ownWindow);
const pageHandler = makePmdPageHandler(ownWindow);

function mockRes() {
  const res = {
    _status: 200,
    _json: undefined as unknown,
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

function open(id: string, fixture: string): string {
  const filePath = join(dir, `${id}.pmd`);
  copyFileSync(join(fixtures, fixture), filePath);
  openDocs.set(id, { id, filePath, format: "pmd", readOnly: false, source: "file" });
  return filePath;
}

beforeEach(() => {
  openDocs.clear();
  clearPmdPagesState();
});

describe("the pages worker", () => {
  it("lays a file out and draws its pages", async () => {
    const text = (await import("node:fs")).readFileSync(join(fixtures, "article.pmd"), "utf8");
    const key = await layoutKey(text);
    const laid = await layOut(key, text);
    expect(laid.info.pages).toBe(4);
    expect(checkPageSvg(await drawPage(key, 3))).toBe(true);
    dropPages(key);
    await expect(drawPage(key, 0)).rejects.toMatchObject({ failure: "gone" });
  });

  it("refuses a file that is not PMD", async () => {
    await expect(layOut(await layoutKey("x"), "x")).rejects.toBeInstanceOf(PmdPagesError);
  });
});

describe("GET /api/pmd/pages and /api/pmd/page", () => {
  it("answers a file's pages, then each page as SVG inside JSON", async () => {
    open("d1", "report.pmd");
    const res = mockRes();
    await pagesHandler(req({ documentId: "d1" }), res);
    expect(res._status).toBe(200);
    const body = res._json as {
      key: string;
      pages: number;
      labels: string[];
      replacedImages: number;
    };
    expect(body.pages).toBe(2);
    expect(body.labels).toEqual(["1", "2"]);
    expect(body.replacedImages).toBe(1);
    expect(res.headers["cache-control"]).toBe("no-store");

    const page = mockRes();
    await pageHandler(req({ documentId: "d1", key: body.key, n: "1" }), page);
    expect(page._status).toBe(200);
    expect(checkPageSvg((page._json as { svg: string }).svg)).toBe(true);
  });

  it("says a file with no fonts has no pages", async () => {
    open("d2", "minimal.pmd");
    const res = mockRes();
    await pagesHandler(req({ documentId: "d2" }), res);
    const body = res._json as { pages: number; problems: { code: string }[] };
    expect(body.pages).toBe(0);
    expect(body.problems.map((p) => p.code)).toContain("no-font");
  });

  it("answers 409 for a key that is no longer the file's", async () => {
    const filePath = open("d3", "invoice.pmd");
    const res = mockRes();
    await pagesHandler(req({ documentId: "d3" }), res);
    const { key } = res._json as { key: string };
    copyFileSync(join(fixtures, "form.pmd"), filePath);
    writeFileSync(filePath, `${(await import("node:fs")).readFileSync(filePath, "utf8")}`);
    const page = mockRes();
    await pageHandler(req({ documentId: "d3", key, n: "0" }), page);
    expect(page._status).toBe(409);
  });

  it("is only for Tandem's own window", async () => {
    open("d4", "invoice.pmd");
    const other = makePmdPagesHandler({ classify: () => null } as unknown as OwnWindowPolicy);
    const res = mockRes();
    await other(req({ documentId: "d4" }, { origin: "http://127.0.0.1:9999" }), res);
    expect(res._status).toBe(403);
    const none = mockRes();
    await makePmdPagesHandler(undefined)(req({ documentId: "d4" }), none);
    expect(none._status).toBe(403);
    const crossSite = mockRes();
    await pagesHandler(req({ documentId: "d4" }, { "sec-fetch-site": "cross-site" }), crossSite);
    expect(crossSite._status).toBe(403);
  });

  it("refuses a malformed page request and a page past the end", async () => {
    open("d5", "invoice.pmd");
    const bad = mockRes();
    await pageHandler(req({ documentId: "d5", key: "x", n: "0" }), bad);
    expect(bad._status).toBe(400);
    const res = mockRes();
    await pagesHandler(req({ documentId: "d5" }), res);
    const past = mockRes();
    await pageHandler(
      req({ documentId: "d5", key: (res._json as { key: string }).key, n: "1" }),
      past,
    );
    expect(past._status).toBe(404);
  });

  it("answers 404 for a document that is not open, and for an upload", async () => {
    const res = mockRes();
    await pagesHandler(req({ documentId: "nope" }), res);
    expect(res._status).toBe(404);
    openDocs.set("u", {
      id: "u",
      filePath: "upload://x.pmd",
      format: "pmd",
      readOnly: true,
      source: "upload",
    });
    const up = mockRes();
    await pagesHandler(req({ documentId: "u" }), up);
    expect(up._status).toBe(404);
  });
});
