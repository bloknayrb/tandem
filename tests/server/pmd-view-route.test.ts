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

import { clearPmdViewCache, handleGetPmdView } from "../../src/server/mcp/routes/pmd-view.js";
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
  };
  return res as typeof res & Response;
}

function req(documentId: string | undefined, remoteAddress = "127.0.0.1"): Request {
  return {
    query: documentId ? { documentId } : {},
    socket: { remoteAddress },
    headers: {},
  } as unknown as Request;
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

  it("answers the default view for an upload", async () => {
    open("u", pmd("name: Ada"), { source: "upload" });
    const res = mockRes();
    await handleGetPmdView(req("u"), res);
    expect(res._json).toEqual({ breaks: [...DEFAULT_BREAK_RULES], form: {} });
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
