import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Request, Response } from "express";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `GET /api/pmd/fonts` (ADR-063 rule 5, page-editing PR 3): a held layout's
 * faces rebuilt by Tandem, for Tandem's own window alone, dark behind the
 * per-engine flag.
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

// The pages worker reads font assets only where faces are offered; the real
// `fontsOffered` is pinned by its own describe below.
vi.mock(import("../../src/server/file-io/pmd-fonts-offered.js"), async (orig) => {
  const real = await orig();
  return { ...real, workerReadsFonts: () => true } as never;
});

import * as Y from "yjs";
import { mdastToYDoc } from "../../src/server/file-io/mdast-ydoc.js";
import { loadPmd } from "../../src/server/file-io/pmd/file.js";
import { clearPmdFontsCache } from "../../src/server/file-io/pmd-fonts.js";
import { fontsOffered } from "../../src/server/file-io/pmd-fonts-offered.js";
import { shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import { makePmdFontsHandler } from "../../src/server/mcp/routes/pmd-fonts.js";
import { clearPmdPagesState, makePmdPagesHandler } from "../../src/server/mcp/routes/pmd-pages.js";
import type { OwnWindowPolicy } from "../../src/server/models/own-window.js";

const fixtures = resolve(import.meta.dirname, "../fixtures/pmd");
const dir = mkdtempSync(join(tmpdir(), "pmd-fonts-"));
afterAll(async () => {
  await shutdownPmdPages();
  rmSync(dir, { recursive: true, force: true });
});

const own = { classify: () => "own-window" } as unknown as OwnWindowPolicy;
const pages = makePmdPagesHandler(own);
const fonts = makePmdFontsHandler(own, () => true);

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
  clearPmdFontsCache();
});

async function keyOf(id: string): Promise<string> {
  const res = mockRes();
  await pages(req({ documentId: id }), res);
  expect(res._status).toBe(200);
  return (res._json as { key: string }).key;
}

type Faces = {
  faceSet: string;
  families: Record<string, string>;
  faces: { family: string; data: string }[];
};

describe("GET /api/pmd/fonts", () => {
  it("answers each distinct face once, rebuilt, uncached and same-origin only", async () => {
    open("d1", "report.pmd");
    const key = await keyOf("d1");
    const res = mockRes();
    await fonts(req({ documentId: "d1", key }), res);
    expect(res._status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
    const body = res._json as Faces;
    expect(body.faceSet).toMatch(/^[0-9a-f]{64}$/);
    expect(body.faces.length).toBeGreaterThan(0);
    expect(new Set(Object.values(body.families))).toEqual(new Set(body.faces.map((f) => f.family)));
    for (const f of body.faces) {
      expect(f.family).toMatch(/^pmd-[0-9a-f]{59}$/);
      // A sfnt rebuilt by Tandem: TrueType outlines only.
      expect(Buffer.from(f.data, "base64").readUInt32BE(0)).toBe(0x00010000);
    }
    // The same set again: only its name.
    const again = mockRes();
    await fonts(req({ documentId: "d1", key, have: body.faceSet }), again);
    expect(again._json).toEqual({ faceSet: body.faceSet, same: true });
  });

  it("is not found while no engine's flag is on", async () => {
    open("d1", "report.pmd");
    const key = await keyOf("d1");
    const res = mockRes();
    await makePmdFontsHandler(own)(req({ documentId: "d1", key }), res);
    expect(res._status).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("refuses a cross-site request", async () => {
    open("d1", "report.pmd");
    const key = await keyOf("d1");
    const res = mockRes();
    await fonts(req({ documentId: "d1", key }, { "sec-fetch-site": "cross-site" }), res);
    expect(res._status).toBe(403);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("refuses a malformed key or set, and a key the document no longer holds", async () => {
    open("d1", "report.pmd");
    const key = await keyOf("d1");
    for (const q of [{ key: "nope" }, { key, have: "short" }] as Record<string, string>[]) {
      const res = mockRes();
      await fonts(req({ documentId: "d1", ...q }), res);
      expect(res._status).toBe(400);
    }
    const res = mockRes();
    await fonts(req({ documentId: "d1", key: `${"0".repeat(64)}:${"0".repeat(16)}` }), res);
    expect(res._status).toBe(409);
  });

  it("answers a file with no fonts at once, with no rebuild", async () => {
    open("d1", "minimal.pmd");
    const key = await keyOf("d1");
    const res = mockRes();
    await fonts(req({ documentId: "d1", key }), res);
    expect(res._json).toMatchObject({ families: {}, faces: [] });
  });

  it("answers a file's refusal, so its pages stay a picture", async () => {
    open("d1", "report.pmd", (t) =>
      t.replace(/(%PMD:asset \S+ font\/ttf base64\n)[A-Za-z0-9+/=]/, "$1!"),
    );
    const key = await keyOf("d1").catch(() => "");
    expect(key).not.toBe("");
    const res = mockRes();
    await fonts(req({ documentId: "d1", key }), res);
    expect(res._json).toMatchObject({ refused: { reason: expect.any(String) } });
  });
});

describe("fontsOffered", () => {
  const off = { chromium: false, msedge: false, webkit: false };
  it("follows the desktop app's own engine on the sidecar", () => {
    expect(fontsOffered({ ...off, msedge: true }, true, "win32")).toBe(true);
    expect(fontsOffered({ ...off, chromium: true }, true, "win32")).toBe(false);
    expect(fontsOffered({ ...off, webkit: true }, true, "darwin")).toBe(true);
    expect(fontsOffered({ chromium: true, msedge: true, webkit: true }, true, "linux")).toBe(false);
  });
  it("offers to any browser once some engine is on, off the sidecar", () => {
    expect(fontsOffered(off, false)).toBe(false);
    expect(fontsOffered({ ...off, webkit: true }, false)).toBe(true);
    expect(fontsOffered()).toBe(false);
  });
});
