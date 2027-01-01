import { execFile } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Request, Response } from "express";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `GET /api/pmd/view` (pmd-render plan, PR A): an open `.pmd`'s style breaks
 * and form values, for the editor alone.
 */

const openDocs = new Map<
  string,
  { id: string; filePath: string; format: string; readOnly: boolean; source: "file" | "upload" }
>();
vi.mock(
  import("../../src/server/documents/registry.js"),
  () => ({ getOpenDocs: () => openDocs }) as never,
);

const parses = vi.hoisted(() => ({
  count: 0,
  busy: false,
  crash: false,
  onParse: undefined as (() => void) | undefined,
}));
vi.mock(import("../../src/server/file-io/md-parse.js"), async (importOriginal) => {
  const m = await importOriginal();
  return {
    ...m,
    readPmdViewInWorker: (...a: Parameters<typeof m.readPmdViewInWorker>) => {
      parses.count++;
      parses.onParse?.();
      if (parses.crash) {
        return Promise.reject(new Error("The parse worker exited (code 1) before answering."));
      }
      if (parses.busy) {
        return Promise.reject(Object.assign(new Error("busy"), { code: "PARSE_BUSY" }));
      }
      return m.readPmdViewInWorker(...a);
    },
  };
});

import {
  clearPmdViewCache,
  handleGetPmdAsset,
  handleGetPmdView,
} from "../../src/server/mcp/routes/pmd-view.js";
import { MAX_FILE_SIZE } from "../../src/shared/constants.js";
import { DEFAULT_BREAK_RULES, type PmdViewData } from "../../src/shared/pmd/view-data.js";

// `mkfifo` (coreutils) plants a FIFO, as in restore-backup.test.ts: Node has no binding for mknod.
const execFileAsync = promisify(execFile);

const dir = mkdtempSync(join(tmpdir(), "pmd-view-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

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
    _body: undefined as Buffer | undefined,
    end(body?: Buffer) {
      this._body = body;
      return this;
    },
  };
  return res as typeof res & Response;
}

function req(
  documentId: string | undefined,
  remoteAddress = "127.0.0.1",
  extra: { query?: Record<string, string>; headers?: Record<string, string> } = {},
): Request {
  return {
    query: { ...(documentId ? { documentId } : {}), ...extra.query },
    socket: { remoteAddress },
    headers: extra.headers ?? {},
  } as unknown as Request;
}

/** A PNG of the given size, chunks empty: enough for the server's check. */
function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(57);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b.write("IDAT", 37, "latin1");
  b.write("IEND", 49, "latin1");
  return b;
}

function withImage(id: string, image: Buffer, type = "image/png"): string {
  return `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n![Logo](asset:${id})\n%PMD:asset ${id} ${type} base64\n${image.toString("base64")}\n%PMD:end\n`;
}

async function viewOf(id: string): Promise<PmdViewData> {
  const res = mockRes();
  await handleGetPmdView(req(id), res);
  return res._json as PmdViewData;
}

function pmd(form: string, style = ""): string {
  return `%PMD-0.1\n%PMD:meta\ntitle: T\nlang: en\n%PMD:body\n# A {#a}\n${style ? `%PMD:style\n${style}\n` : ""}%PMD:form\n${form}\n%PMD:end\n`;
}

function open(
  id: string,
  text: string,
  extra: Partial<{ format: string; source: "file" | "upload" }> = {},
) {
  const filePath = join(dir, `${id}.pmd`);
  writeFileSync(filePath, text);
  openDocs.set(id, { id, filePath, format: "pmd", readOnly: false, source: "file", ...extra });
  return filePath;
}

beforeEach(() => {
  openDocs.clear();
  clearPmdViewCache();
});

describe("GET /api/pmd/view", () => {
  it("refuses a caller that is not on this computer", async () => {
    open("d", pmd("name: Ada"));
    const res = mockRes();
    await handleGetPmdView(req("d", "192.168.1.9"), res);
    expect(res._status).toBe(403);
  });

  it("needs a documentId and an open .pmd", async () => {
    let res = mockRes();
    await handleGetPmdView(req(undefined), res);
    expect(res._status).toBe(400);
    res = mockRes();
    await handleGetPmdView(req("missing"), res);
    expect(res._status).toBe(404);
    open("md", "# hi\n", { format: "md" });
    res = mockRes();
    await handleGetPmdView(req("md"), res);
    expect(res._status).toBe(400);
  });

  it("answers the file's style breaks, form values and lang, never cached by the browser", async () => {
    open("d", pmd("name: Ada\nterms: yes", "#a { break-before: page; }"));
    const res = mockRes();
    await handleGetPmdView(req("d"), res);
    const data = res._json as PmdViewData;
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(data.form).toEqual({ name: "Ada", terms: "yes" });
    expect(data.lang).toBe("en");
    expect(data.breaks.at(-1)?.chain).toEqual([{ id: "a", classes: [] }]);
  });

  it("reads the file again once it changes on disk", async () => {
    const path = open("d", pmd("name: Ada"));
    const first = mockRes();
    await handleGetPmdView(req("d"), first);
    expect((first._json as PmdViewData).form.name).toBe("Ada");
    writeFileSync(path, pmd("name: Grace!"));
    const later = new Date(statSync(path).mtimeMs + 5000);
    utimesSync(path, later, later);
    const second = mockRes();
    await handleGetPmdView(req("d"), second);
    expect((second._json as PmdViewData).form.name).toBe("Grace!");
  });

  it("gives a request that waited on another's read the file as saved meanwhile", async () => {
    const path = open("d", pmd("name: Ada"));
    let late: Promise<PmdViewData[]> | undefined;
    parses.onParse = () => {
      parses.onParse = undefined;
      writeFileSync(path, pmd("name: Grace!"));
      late = Promise.all([viewOf("d"), viewOf("d")]);
    };
    parses.count = 0;
    await viewOf("d");
    expect((await late)?.map((v) => v.form.name)).toEqual(["Grace!", "Grace!"]);
    expect(parses.count).toBe(2);
  });

  it("does not give a request that waited the failure of an earlier read", async () => {
    open("d", pmd("name: Ada"));
    let late: Promise<PmdViewData> | undefined;
    parses.busy = true;
    parses.onParse = () => {
      parses.onParse = undefined;
      late = viewOf("d");
      // Once this read has met it.
      queueMicrotask(() => {
        parses.busy = false;
      });
    };
    const first = mockRes();
    await handleGetPmdView(req("d"), first);
    expect(first._status).toBe(503);
    expect((await late)?.form.name).toBe("Ada");
  });

  it("answers the default view for an upload", async () => {
    open("u", pmd("name: Ada"), { source: "upload" });
    const res = mockRes();
    await handleGetPmdView(req("u"), res);
    expect(res._json).toEqual({ breaks: [...DEFAULT_BREAK_RULES], numbers: [], form: {} });
  });

  it("answers non-2xx, never the default view, when the file can't be read, so the editor keeps what it drew", async () => {
    open("bad", "not a pmd file");
    let res = mockRes();
    await handleGetPmdView(req("bad"), res);
    expect(res._status).toBe(503);
    const gone = open("gone", pmd("name: Ada"));
    rmSync(gone);
    res = mockRes();
    await handleGetPmdView(req("gone"), res);
    expect(res._status).toBe(503);
  });

  it("forgets a closed document's view at the next request", async () => {
    const text = pmd("secret: 42");
    const path = open("c1", text);
    const stamp = new Date(Math.floor(statSync(path).mtimeMs / 1000) * 1000);
    utimesSync(path, stamp, stamp);
    await handleGetPmdView(req("c1"), mockRes());
    openDocs.delete("c1");
    open("c2", pmd("name: Ada"));
    await handleGetPmdView(req("c2"), mockRes());
    // Reopened with the same size and mtime but unreadable bytes: a remembered
    // view would answer 200; a forgotten one reads the file and fails.
    open("c1", "x".repeat(text.length));
    utimesSync(path, stamp, stamp);
    const res = mockRes();
    await handleGetPmdView(req("c1"), res);
    expect(res._status).toBe(503);
  });

  it("does not parse a file that failed again until it changes", async () => {
    const good = pmd("name: Ada");
    const path = open("slow", "x".repeat(good.length));
    // A whole second, so setting it again matches the cached mtime exactly.
    const stamp = new Date(Math.floor(statSync(path).mtimeMs / 1000) * 1000);
    utimesSync(path, stamp, stamp);
    let res = mockRes();
    await handleGetPmdView(req("slow"), res);
    expect(res._status).toBe(503);
    // Same size and mtime: the cached failure answers, the file is not parsed.
    writeFileSync(path, good);
    utimesSync(path, stamp, stamp);
    res = mockRes();
    await handleGetPmdView(req("slow"), res);
    expect(res._status).toBe(503);
    const later = new Date(stamp.getTime() + 5000);
    utimesSync(path, later, later);
    res = mockRes();
    await handleGetPmdView(req("slow"), res);
    expect((res._json as PmdViewData).form.name).toBe("Ada");
  });

  it("refuses a file past the size cap before reading it", async () => {
    const path = open("big", pmd("name: Ada"));
    truncateSync(path, MAX_FILE_SIZE + 1);
    const res = mockRes();
    await handleGetPmdView(req("big"), res);
    expect(res._status).toBe(413);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a FIFO swapped in at the path without blocking",
    async () => {
      const path = open("fifo", pmd("name: Ada"));
      rmSync(path);
      await execFileAsync("mkfifo", [path]);
      const res = mockRes();
      await handleGetPmdView(req("fifo"), res);
      expect(res._status).toBe(503);
    },
  );
});

describe("GET /api/pmd/asset", () => {
  it("lists a checked image in the view, and serves its bytes by that version with locked-down headers", async () => {
    open("d", withImage("logo", png(40, 20)));
    const view = await viewOf("d");
    expect(view.assets).toEqual([
      { id: "logo", type: "image/png", w: 40, h: 20, v: expect.stringMatching(/^[0-9a-f]{16}$/) },
    ]);
    const v = view.assets?.[0].v as string;
    const res = mockRes();
    await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res);
    expect(res._status).toBe(200);
    expect(res._body).toEqual(png(40, 20));
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(res.headers["content-security-policy"]).toBe(
      "default-src 'none'; sandbox; frame-ancestors 'none'",
    );
    expect(res.headers["x-frame-options"]).toBe("DENY");
  });

  it("serves the bytes after a fresh start too, parsing the file itself", async () => {
    open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    clearPmdViewCache();
    const res = mockRes();
    await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res);
    expect(res._body).toEqual(png(4, 4));
  });

  it("answers 404 for another version, an image not checked, or an upload; 400 for a malformed id", async () => {
    open("d", withImage("logo", png(4, 4)));
    let res = mockRes();
    await handleGetPmdAsset(
      req("d", "127.0.0.1", { query: { id: "logo", v: "0".repeat(16) } }),
      res,
    );
    expect(res._status).toBe(404);
    open("svg", withImage("pic", Buffer.from("<svg/>"), "image/svg+xml"));
    expect((await viewOf("svg")).assets).toEqual([]);
    res = mockRes();
    await handleGetPmdAsset(
      req("svg", "127.0.0.1", { query: { id: "pic", v: "0".repeat(16) } }),
      res,
    );
    expect(res._status).toBe(404);
    open("u", withImage("logo", png(4, 4)), { source: "upload" });
    res = mockRes();
    await handleGetPmdAsset(
      req("u", "127.0.0.1", { query: { id: "logo", v: "0".repeat(16) } }),
      res,
    );
    expect(res._status).toBe(404);
    res = mockRes();
    await handleGetPmdAsset(
      req("d", "127.0.0.1", { query: { id: "../x", v: "0".repeat(16) } }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it("refuses a caller off this computer, and another site's image request", async () => {
    open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    let res = mockRes();
    await handleGetPmdAsset(req("d", "192.168.1.9", { query: { id: "logo", v } }), res);
    expect(res._status).toBe(403);
    res = mockRes();
    await handleGetPmdAsset(
      req("d", "127.0.0.1", {
        query: { id: "logo", v },
        headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" },
      }),
      res,
    );
    expect(res._status).toBe(403);
    expect(res._body).toBeUndefined();
    // The desktop app's own fetch is cross-site but CORS mode: served.
    res = mockRes();
    await handleGetPmdAsset(
      req("d", "127.0.0.1", {
        query: { id: "logo", v },
        headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" },
      }),
      res,
    );
    expect(res._status).toBe(200);
  });

  it("parses once for a document's images asked for together", async () => {
    open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    clearPmdViewCache();
    parses.count = 0;
    const all = Array.from({ length: 5 }, () => mockRes());
    await Promise.all(
      all.map((res) => handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res)),
    );
    expect(all.map((r) => r._status)).toEqual([200, 200, 200, 200, 200]);
    expect(parses.count).toBe(1);
  });

  it("answers 503, which the editor retries, for a busy parse queue, and 404 for a file that is gone", async () => {
    const path = open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    clearPmdViewCache();
    parses.busy = true;
    let res = mockRes();
    try {
      await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res);
    } finally {
      parses.busy = false;
    }
    expect(res._status).toBe(503);
    rmSync(path);
    res = mockRes();
    await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res);
    expect(res._status).toBe(404);
  });

  it("answers 503 for a file another program holds (EPERM, EIO), so the editor tries again", async () => {
    open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    clearPmdViewCache();
    for (const code of ["EPERM", "EACCES", "EIO"]) {
      const spy = vi
        .spyOn(fs, "open")
        .mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      const res = mockRes();
      await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res);
      spy.mockRestore();
      expect(res._status).toBe(503);
    }
    const res = mockRes();
    await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res);
    expect(res._status).toBe(200);
  });

  it("answers 503 for a parse worker that crashed, and parses again next time", async () => {
    open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    clearPmdViewCache();
    parses.crash = true;
    let res = mockRes();
    try {
      await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res);
    } finally {
      parses.crash = false;
    }
    expect(res._status).toBe(503);
    res = mockRes();
    await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res);
    expect(res._status).toBe(200);
  });

  it("tries a crashing parse once more for the same version, then stops", async () => {
    open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    clearPmdViewCache();
    parses.crash = true;
    parses.count = 0;
    const statuses: number[] = [];
    try {
      for (let k = 0; k < 4; k++) {
        const res = mockRes();
        await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res);
        statuses.push(res._status);
      }
    } finally {
      parses.crash = false;
    }
    expect(statuses).toEqual([503, 404, 404, 404]);
    expect(parses.count).toBe(2);
  });

  it("caches nothing for a document closed while its parse ran", async () => {
    open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    clearPmdViewCache();
    parses.onParse = () => openDocs.delete("d");
    try {
      await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), mockRes());
    } finally {
      parses.onParse = undefined;
    }
    open("d", withImage("logo", png(4, 4)));
    parses.count = 0;
    await handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), mockRes());
    expect(parses.count).toBe(1);
  });

  it("shares one failed parse with the requests waiting on it", async () => {
    const path = open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    clearPmdViewCache();
    writeFileSync(path, "not a pmd file at all");
    parses.count = 0;
    const all = Array.from({ length: 4 }, () => mockRes());
    await Promise.all(
      all.map((res) => handleGetPmdAsset(req("d", "127.0.0.1", { query: { id: "logo", v } }), res)),
    );
    expect(all.map((r) => r._status)).toEqual([404, 404, 404, 404]);
    expect(parses.count).toBe(1);
  });

  it("refuses a no-cors request from another loopback port too", async () => {
    open("d", withImage("logo", png(4, 4)));
    const v = (await viewOf("d")).assets?.[0].v as string;
    const res = mockRes();
    await handleGetPmdAsset(
      req("d", "127.0.0.1", {
        query: { id: "logo", v },
        headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors" },
      }),
      res,
    );
    expect(res._status).toBe(403);
  });

  it("forgets a closed document's images at the next request", async () => {
    const path = open("c1", withImage("logo", png(4, 4)));
    const v = (await viewOf("c1")).assets?.[0].v as string;
    const stamp = new Date(Math.floor(statSync(path).mtimeMs / 1000) * 1000);
    utimesSync(path, stamp, stamp);
    await viewOf("c1");
    openDocs.delete("c1");
    open("c2", pmd("name: Ada"));
    await viewOf("c2");
    // Same size and mtime, unreadable bytes: remembered bytes would answer 200.
    // An unreadable version has no images: 404, which the editor does not retry.
    open("c1", "x".repeat(statSync(path).size));
    utimesSync(path, stamp, stamp);
    const res = mockRes();
    await handleGetPmdAsset(req("c1", "127.0.0.1", { query: { id: "logo", v } }), res);
    expect(res._status).toBe(404);
  });
});

/**
 * The route is the editor's: form values are the user's text, and they reach
 * no AI path. Only the route table registers it, and no other server module
 * reads the worker call behind it.
 */
describe("pmd view seam", () => {
  const root = resolve(__dirname, "../../src/server");
  function files(d: string): string[] {
    return readdirSync(d).flatMap((n) => {
      const p = join(d, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  }
  it("is imported only by the route table, and its worker call only by the route", () => {
    const route: string[] = [];
    const worker: string[] = [];
    for (const f of files(root)) {
      const src = readFileSync(f, "utf8");
      if (/routes\/pmd-view\.js/.test(src))
        route.push(f.slice(root.length + 1).replace(/\\/g, "/"));
      if (/readPmdViewInWorker/.test(src))
        worker.push(f.slice(root.length + 1).replace(/\\/g, "/"));
    }
    expect(route.sort()).toEqual(["mcp/api-routes.ts"]);
    expect(worker.sort()).toEqual(["file-io/md-parse.ts", "mcp/routes/pmd-view.ts"]);
  });
});
