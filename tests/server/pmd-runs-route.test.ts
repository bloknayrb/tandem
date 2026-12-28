import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Request, Response } from "express";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `GET /api/pmd/runs` (ADR-063 rules 1, 3, 10; page-editing plan step 1): a
 * live layout's word positions matched to the editor's blocks, only from the
 * document's current live layout, for Tandem's own window alone, dark behind
 * the per-engine flag.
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
import { dropPages, shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import { clearPmdPagesState, makePmdPagesHandler } from "../../src/server/mcp/routes/pmd-pages.js";
import { makePmdRunsHandler } from "../../src/server/mcp/routes/pmd-runs.js";
import type { OwnWindowPolicy } from "../../src/server/models/own-window.js";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../src/shared/constants.js";

const fixtures = resolve(import.meta.dirname, "../fixtures/pmd");
const dir = mkdtempSync(join(tmpdir(), "pmd-runs-"));
afterAll(async () => {
  await shutdownPmdPages();
  rmSync(dir, { recursive: true, force: true });
});

const own = { classify: () => "own-window" } as unknown as OwnWindowPolicy;
const pages = makePmdPagesHandler(own);
const runs = makePmdRunsHandler(own, () => true);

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

async function ask(q: Record<string, string>, headers?: Record<string, string>) {
  const res = mockRes();
  await runs(req({ from: "0", count: "16", ...q }, headers), res);
  return res;
}

type Answer = { key: string; faces: string[]; blocks: Record<string, unknown>[] };

describe("GET /api/pmd/runs", () => {
  it("answers the live layout's blocks, each with its digest and order, uncached", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const res = await ask({ documentId: "d1", key });
    expect(res._status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res._json as Answer;
    expect(body.key).toBe(key);
    expect(body.faces.length).toBeGreaterThan(0);
    expect(body.blocks.length).toBeGreaterThan(10);
    for (const b of body.blocks) {
      expect(b.digest).toMatch(/^[0-9a-f]{16}$/);
      expect(Object.keys(b).sort()).toEqual([
        "align",
        "copies",
        "copy",
        "digest",
        "ordinal",
        "runs",
      ]);
    }
    const ordinals = body.blocks.map((b) => b.ordinal as number);
    expect(ordinals).toEqual([...ordinals].sort((a, b) => a - b));
    // A later range holds fewer blocks; a range past the end, none.
    const past = await ask({ documentId: "d1", key, from: "900" });
    expect((past._json as Answer).blocks).toEqual([]);
  });

  it("never answers runs for the disk layout (rule 1)", async () => {
    open("d1", "article.pmd");
    const key = await diskKey("d1");
    expect((await ask({ documentId: "d1", key }))._status).toBe(409);
  });

  it("answers no runs under a conflict, though the live layout is still held", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    doc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_EXTERNAL_CONFLICT, true);
    const res = await ask({ documentId: "d1", key });
    expect(res._status).toBe(200);
    expect((res._json as Answer).blocks).toEqual([]);
    expect((res._json as { cause?: string }).cause).toBe("conflict");
  });

  it("names no cause when runs are given, and none for a range past the end", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    expect(
      ((await ask({ documentId: "d1", key }))._json as { cause?: string }).cause,
    ).toBeUndefined();
    const past = await ask({ documentId: "d1", key, from: "900" });
    expect((past._json as { cause?: string }).cause).toBeUndefined();
  });

  it("answers 409 once the file changed since the merge", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const path = openDocs.get("d1")!.filePath;
    writeFileSync(path, `${readFileSync(path, "utf8")}`.replace("%PMD:end", "\n%PMD:end"));
    expect((await ask({ documentId: "d1", key }))._status).toBe(409);
  });

  it("lays the layout out again under its own token when the worker lost it", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const first = (await ask({ documentId: "d1", key }))._json as Answer;
    dropPages(key);
    const res = await ask({ documentId: "d1", key });
    expect(res._status).toBe(200);
    expect(res._json).toEqual(first);
  });

  it("is not found while no engine's flag is on", async () => {
    const res = mockRes();
    await makePmdRunsHandler(own, () => false)(
      req({ documentId: "d1", key: "x", from: "0", count: "1" }),
      res,
    );
    expect((res._json as { message: string }).message).toBe("Not offered.");
    expect(res._status).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("refuses a cross-site request and bad page ranges", async () => {
    const doc = open("d1", "article.pmd");
    const key = await liveKey("d1", doc);
    const cross = await ask({ documentId: "d1", key }, { "sec-fetch-site": "cross-site" });
    expect(cross._status).toBe(403);
    expect(cross.headers["cache-control"]).toBe("no-store");
    for (const q of [
      { count: "17" },
      { count: "0" },
      { from: "-1" },
      { from: "x" },
      { key: "k" },
    ] as Record<string, string>[])
      expect((await ask({ documentId: "d1", key, ...q }))._status).toBe(400);
  });
});
