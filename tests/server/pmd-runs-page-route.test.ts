import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Request, Response } from "express";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `GET /api/pmd/runs/page` (ADR-063 rules 1, 3, 8, 10; page-editing plan
 * step 2): a live layout's page drawn without the words of the blocks the
 * window names, only from the document's current live layout and its own
 * runs, for Tandem's own window alone, dark behind the per-engine flag.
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

// The live merge reads the editor's blocks only where runs are offered.
vi.mock(import("../../src/server/file-io/pmd-fonts-offered.js"), async (orig) => {
  const real = await orig();
  return { ...real, runsOffered: () => true } as never;
});

import * as Y from "yjs";
import { mdastToYDoc } from "../../src/server/file-io/mdast-ydoc.js";
import { loadPmd } from "../../src/server/file-io/pmd/file.js";
import { checkPageSvg } from "../../src/server/file-io/pmd/layout-engine.js";
import { dropPages, shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import { clearPmdPagesState, makePmdPagesHandler } from "../../src/server/mcp/routes/pmd-pages.js";
import { makePmdRunsHandler } from "../../src/server/mcp/routes/pmd-runs.js";
import { makePmdRunsPageHandler } from "../../src/server/mcp/routes/pmd-runs-page.js";
import type { OwnWindowPolicy } from "../../src/server/models/own-window.js";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../src/shared/constants.js";

const fixtures = resolve(import.meta.dirname, "../fixtures/pmd");
const dir = mkdtempSync(join(tmpdir(), "pmd-runs-page-"));
afterAll(async () => {
  await shutdownPmdPages();
  rmSync(dir, { recursive: true, force: true });
});

const own = { classify: () => "own-window" } as unknown as OwnWindowPolicy;
const pages = makePmdPagesHandler(own);
const runs = makePmdRunsHandler(own, () => true);
const stripped = makePmdRunsPageHandler(own, () => true);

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

async function liveKey(id: string, doc: Y.Doc): Promise<string> {
  const sv = Buffer.from(Y.encodeStateVector(doc)).toString("base64url");
  const res = mockRes();
  await pages(req({ documentId: id, live: "1", sv }), res);
  expect(res._status).toBe(200);
  const body = res._json as { key: string; live: boolean; hits: boolean };
  expect(body).toMatchObject({ live: true, hits: true });
  return body.key;
}

async function diskKey(id: string): Promise<string> {
  const res = mockRes();
  await pages(req({ documentId: id }), res);
  return (res._json as { key: string }).key;
}

/** The ordinals with a run on page `n`, from the runs route. */
async function ordinalsOn(id: string, key: string, n: number): Promise<number[]> {
  const res = mockRes();
  await runs(req({ documentId: id, key, from: String(n), count: "1" }), res);
  return (res._json as { blocks: { ordinal: number }[] }).blocks.map((b) => b.ordinal);
}

async function ask(q: Record<string, string>, headers?: Record<string, string>) {
  const res = mockRes();
  await stripped(req({ n: "0", ...q }, headers), res);
  return res;
}

type Page = { svg: string; hits?: unknown; without: number[]; removed: number[] | null };
const glyphs = (svg: string) => svg.split("\n").filter((l) => l.startsWith("<g ")).length;

describe("GET /api/pmd/runs/page", () => {
  it("draws the live page without the named blocks' words, uncached, echoing the list", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const on = await ordinalsOn("d1", key, 0);
    expect(on.length).toBeGreaterThan(0);
    // One more ordinal that has no run on this page is ignored.
    const later = (await ordinalsOn("d1", key, 2)).filter((o) => !on.includes(o));
    const without = [...on, later[0]].sort((a, b) => a - b);
    const res = await ask({ documentId: "d1", key, without: without.join(",") });
    expect(res._status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res._json as Page;
    expect(body.without).toEqual(without);
    expect(body.removed).toEqual(on);
    expect(body.hits).toBeDefined();
    expect(checkPageSvg(body.svg)).toBe(true);
    const whole = (await ask({ documentId: "d1", key, without: String(later[0]) }))._json as Page;
    expect(whole.removed).toEqual([]);
    expect(glyphs(body.svg)).toBeLessThan(glyphs(whole.svg));
  });

  it("never strips the disk layout (rule 1)", async () => {
    open("d1", "article.pmd");
    const key = await diskKey("d1");
    expect((await ask({ documentId: "d1", key, without: "0" }))._status).toBe(409);
  });

  it("draws the page whole under a conflict", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const on = await ordinalsOn("d1", key, 0);
    doc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_EXTERNAL_CONFLICT, true);
    const res = await ask({ documentId: "d1", key, without: on.join(",") });
    expect(res._status).toBe(200);
    expect((res._json as Page).removed).toBeNull();
    // Marked, so the window can tell it from a page that cannot be stripped safely.
    expect((res._json as { conflict?: boolean }).conflict).toBe(true);
  });

  it("does not mark a page drawn as asked as a conflict", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const on = await ordinalsOn("d1", key, 0);
    const res = await ask({ documentId: "d1", key, without: on.join(",") });
    expect((res._json as { conflict?: boolean }).conflict).toBeUndefined();
  });

  it("answers 409 once the file changed since the merge", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const path = openDocs.get("d1")!.filePath;
    writeFileSync(path, readFileSync(path, "utf8").replace("%PMD:end", "\n%PMD:end"));
    expect((await ask({ documentId: "d1", key, without: "0" }))._status).toBe(409);
  });

  it("lays the layout out again under its own token when the worker lost it", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const without = (await ordinalsOn("d1", key, 0)).join(",");
    const first = (await ask({ documentId: "d1", key, without }))._json;
    dropPages(key);
    const res = await ask({ documentId: "d1", key, without });
    expect(res._status).toBe(200);
    expect(res._json).toEqual(first);
  });

  it("refuses a block the runs do not hold, and a page past the end", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const unknown = await ask({ documentId: "d1", key, without: "999999" });
    expect(unknown._status).toBe(400);
    expect((unknown._json as { error: string }).error).toBe("UNKNOWN_BLOCK");
    const past = await ask({ documentId: "d1", key, n: "900", without: "0" });
    expect(past._status).toBe(404);
    expect((past._json as { error: string }).error).toBe("NO_SUCH_PAGE");
  });

  it("is not found while no engine's flag is on, before anything is read", async () => {
    const res = mockRes();
    await makePmdRunsPageHandler(own, () => false)(
      req({ documentId: "d1", key: "x", n: "0" }),
      res,
    );
    expect(res._status).toBe(404);
    expect((res._json as { error: string }).error).toBe("NOT_FOUND");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("refuses a cross-site request and a bad list", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const cross = await ask(
      { documentId: "d1", key, without: "0" },
      { "sec-fetch-site": "cross-site" },
    );
    expect(cross._status).toBe(403);
    for (const without of ["", "2,1", "1,1", "a", "1,", "-1", "1234567", "0,".repeat(5000) + "1"])
      expect((await ask({ documentId: "d1", key, without }))._status).toBe(400);
    const res = mockRes();
    await stripped(
      {
        ...req({ documentId: "d1", key, n: "0" }),
        query: { documentId: "d1", key, n: "0", without: ["1", "2"] },
      } as unknown as Request,
      res,
    );
    expect(res._status).toBe(400);
  });
});
