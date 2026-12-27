import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const ydocs = new Map<string, Y.Doc>();
vi.mock(
  import("../../src/server/yjs/provider.js"),
  () => ({ getDocument: (id: string) => ydocs.get(id) }) as never,
);

import * as Y from "yjs";
import { mdastToYDoc } from "../../src/server/file-io/mdast-ydoc.js";
import { loadPmd } from "../../src/server/file-io/pmd/file.js";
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
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../src/shared/constants.js";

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
  ydocs.clear();
  clearPmdPagesState();
});

describe("the pages worker", () => {
  it("lays a file out and draws its pages", async () => {
    const text = (await import("node:fs")).readFileSync(join(fixtures, "article.pmd"), "utf8");
    const key = await layoutKey(text);
    const laid = await layOut(key, text);
    expect(laid.info.pages).toBe(4);
    expect(checkPageSvg((await drawPage(key, 3)).svg)).toBe(true);
    dropPages(key);
    await expect(drawPage(key, 0)).rejects.toMatchObject({ failure: "gone" });
  });

  it("answers every job when many are queued at once", async () => {
    const text = readFileSync(join(fixtures, "report.pmd"), "utf8");
    const key = await layoutKey(text);
    await layOut(key, text);
    // Jobs go to the worker one at a time, each timed from its own start.
    const all = await Promise.all(Array.from({ length: 40 }, () => drawPage(key, 0)));
    expect(all.every((p) => checkPageSvg(p.svg))).toBe(true);
    dropPages(key);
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

/** The open document's Y.Doc, loaded from its file as the editor would be. */
function loadDoc(id: string, filePath: string): Y.Doc {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(readFileSync(filePath, "utf8")).tree);
  ydocs.set(id, doc);
  return doc;
}

const sv = (doc: Y.Doc) => Buffer.from(Y.encodeStateVector(doc)).toString("base64url");

type PagesBody = {
  key: string;
  pages: number;
  live: boolean;
  hits: boolean;
  kinds: string[];
  behind?: boolean;
  unmerged?: boolean;
  starts?: (number[] | null)[];
  ends?: (number[] | null)[];
};

async function pages(query: Record<string, string>): Promise<PagesBody> {
  const res = mockRes();
  await pagesHandler(req(query), res);
  expect(res._status).toBe(200);
  return res._json as PagesBody;
}

describe("live pages (unsaved edits)", () => {
  it("lays out the text a save would write, and draws it with click targets", async () => {
    const filePath = open("l1", "report.pmd");
    const doc = loadDoc("l1", filePath);
    const disk = await pages({ documentId: "l1" });
    const first = await pages({ documentId: "l1", live: "1", sv: sv(doc) });
    // Nothing edited: the merge writes the file's own bytes, so the same key.
    expect(first).toMatchObject({ live: true, hits: true, key: disk.key });
    // Dark (ADR-063 rule 7): no engine is offered editing on pages.
    expect(first).toMatchObject({ editOnPages: [] });
    expect(disk).toMatchObject({ editOnPages: [] });
    expect(first.kinds[0]).toBe("heading");
    // Each page's first and last block, for the rail's Pages tab.
    expect(first.starts).toHaveLength(first.pages);
    expect(first.starts?.[0]).toEqual([0]);
    expect(first.ends).toHaveLength(first.pages);

    const heading = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    (heading.get(0) as Y.XmlText).insert(0, "Draft: ");
    const edited = await pages({ documentId: "l1", live: "1", sv: sv(doc) });
    expect(edited.key).not.toBe(disk.key);
    // Unchanged since: the kept layout, not another merge.
    expect((await pages({ documentId: "l1", live: "1", sv: sv(doc) })).key).toBe(edited.key);

    const page = mockRes();
    await pageHandler(req({ documentId: "l1", key: edited.key, n: "0" }), page);
    expect(page._status).toBe(200);
    const { svg, hits } = page._json as {
      svg: string;
      hits: { rows: [number, number, number, number][]; paths: number[][] };
    };
    expect(checkPageSvg(svg)).toBe(true);
    // The first run is the heading's: block 0 of the editor.
    expect(hits.paths[hits.rows[0][3]]).toEqual([0]);

    // The file's own layout is still held too.
    const diskPage = mockRes();
    await pageHandler(req({ documentId: "l1", key: disk.key, n: "0" }), diskPage);
    expect(diskPage._status).toBe(200);
  });

  it("answers behind while the server lacks the editor's changes", async () => {
    const filePath = open("l2", "report.pmd");
    loadDoc("l2", filePath);
    const ahead = new Y.Doc();
    ahead.getText("x").insert(0, "not synced yet");
    expect(await pages({ documentId: "l2", live: "1", sv: sv(ahead) })).toEqual({ behind: true });
  });

  it("refuses a state vector that does not decode, and answers the file for one too long", async () => {
    const filePath = open("l3", "report.pmd");
    loadDoc("l3", filePath);
    const res = mockRes();
    await pagesHandler(req({ documentId: "l3", live: "1", sv: "%%%" }), res);
    expect(res._status).toBe(400);
    // A vector grown past the cap: the file's own pages, not a refusal.
    // Of the saved blocks, which the editor's may not be: no clicks, no page map.
    const long = await pages({ documentId: "l3", live: "1", sv: "A".repeat(9000) });
    expect(long).toMatchObject({ live: false, hits: false, unmerged: true });
    expect(long.starts).toBeUndefined();
  });

  it("turns click targets off on the file's own pages under an external conflict", async () => {
    const filePath = open("l3b", "report.pmd");
    const doc = loadDoc("l3b", filePath);
    expect(await pages({ documentId: "l3b" })).toMatchObject({ live: false, hits: true });
    doc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_EXTERNAL_CONFLICT, { at: 1 });
    expect(await pages({ documentId: "l3b" })).toMatchObject({ live: false, hits: false });
  });

  it("turns click targets off under an external conflict", async () => {
    const filePath = open("l4", "report.pmd");
    const doc = loadDoc("l4", filePath);
    doc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_EXTERNAL_CONFLICT, { at: 1 });
    const conflicted = await pages({ documentId: "l4", live: "1", sv: sv(doc) });
    expect(conflicted).toMatchObject({ live: true, hits: false });
    // Page ranges go with click targets: off too.
    expect(conflicted.starts).toBeUndefined();
    expect(conflicted.ends).toBeUndefined();
  });

  it("answers 409 for a live key once the file changes on disk", async () => {
    const filePath = open("l5", "report.pmd");
    const doc = loadDoc("l5", filePath);
    (doc.getXmlFragment("default").get(1) as Y.XmlElement).insert(0, [new Y.XmlText("x")]);
    const { key } = await pages({ documentId: "l5", live: "1", sv: sv(doc) });
    writeFileSync(filePath, `${readFileSync(filePath, "utf8")}\n`);
    const page = mockRes();
    await pageHandler(req({ documentId: "l5", key, n: "0" }), page);
    expect(page._status).toBe(409);
  });
  it("turns click targets back on once the conflict clears, with no edit", async () => {
    const filePath = open("l6", "report.pmd");
    const doc = loadDoc("l6", filePath);
    const meta = doc.getMap(Y_MAP_DOCUMENT_META);
    meta.set(Y_MAP_EXTERNAL_CONFLICT, { at: 1 });
    expect(await pages({ documentId: "l6", live: "1", sv: sv(doc) })).toMatchObject({
      hits: false,
    });
    meta.delete(Y_MAP_EXTERNAL_CONFLICT);
    expect(await pages({ documentId: "l6", live: "1", sv: sv(doc) })).toMatchObject({ hits: true });
  });

  it("never answers a request with a merge started before its own edit", async () => {
    const filePath = open("l7", "report.pmd");
    const doc = loadDoc("l7", filePath);
    const first = pages({ documentId: "l7", live: "1", sv: sv(doc) });
    // Let the first request's merge start before the edit arrives.
    await new Promise((r) => setTimeout(r, 5));
    const heading = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    (heading.get(0) as Y.XmlText).insert(0, "Later: ");
    const second = pages({ documentId: "l7", live: "1", sv: sv(doc) });
    const [, b] = await Promise.all([first, second]);
    // The second holds the edit: it is the layout kept for the edited text,
    // not the file's own.
    const disk = await pages({ documentId: "l7" });
    expect(b.key).not.toBe(disk.key);
    expect((await pages({ documentId: "l7", live: "1", sv: sv(doc) })).key).toBe(b.key);
  });
});
