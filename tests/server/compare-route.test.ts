/**
 * ADR-057, PR 4: `GET /api/document/compare` — the document now against the
 * file on disk or a backup, loopback-only, bounded, never echoing a path.
 */

import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-vh-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});
vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
  recordSelfWrite: vi.fn(),
}));
vi.mock(import("../../src/server/notifications.js"), () => ({ pushNotification: vi.fn() }));
vi.mock(import("../../src/server/integrations/acl-win.js"), () => ({
  setRestrictiveAcl: vi.fn().mockResolvedValue(undefined),
}));

import type { Request, Response } from "express";
import type * as Y from "yjs";
import { markDirty } from "../../src/server/documents/dirty.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import { removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import {
  _resetDocBackupGateForTests,
  docBackupsRoot,
  listDocBackups,
  snapshotBeforeFirstWrite,
} from "../../src/server/file-io/doc-backup.js";
import { getAdapter } from "../../src/server/file-io/index.js";
import * as mdParse from "../../src/server/file-io/md-parse.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { COMPARE_MAX_BYTES, makeCompareHandler } from "../../src/server/mcp/routes/compare.js";
import {
  PMD_COMPARE_QUEUE_LIMIT_MS,
  PMD_COMPARE_READ_LIMIT_MS,
} from "../../src/server/mcp/routes/compare-pmd.js";
import type { OwnWindowPolicy } from "../../src/server/models/own-window.js";
import { resolveAppDataDir } from "../../src/server/platform.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { MAX_FILE_SIZE } from "../../src/shared/constants.js";
import { withMcp } from "../../src/shared/origins.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { pmdText } from "../helpers/pmd-fixture.js";

const ownWindow = { classify: () => "own-window" } as unknown as OwnWindowPolicy;
const handleGetDocumentCompare = makeCompareHandler(ownWindow);

let tmpDir: string;

beforeEach(async () => {
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  setActiveDocId(null);
  _resetDocBackupGateForTests();
  vi.clearAllMocks();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-cmp-"));
  await fs.rm(docBackupsRoot(resolveAppDataDir()), { recursive: true, force: true });
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

afterAll(async () => {
  await teardownFileAppDataDir();
});

function mockRes(): Response & { _status: number; _json: unknown } {
  const res = {
    _status: 200,
    _json: undefined as unknown,
    status(code: number) {
      this._status = code;
      return this;
    },
    json(body: unknown) {
      this._json = body;
      return this;
    },
  };
  return res as unknown as Response & { _status: number; _json: unknown };
}

const req = (query: Record<string, unknown>, remoteAddress = "127.0.0.1"): Request =>
  ({
    headers: { origin: "http://127.0.0.1:3479" },
    socket: { remoteAddress },
    query,
    body: {},
  }) as unknown as Request;

async function call(query: Record<string, unknown>, remote?: string) {
  const res = mockRes();
  await handleGetDocumentCompare(req(query, remote), res);
  return res;
}

/** Open `name` with `disk` on disk, then give it unsaved edits `edited`. */
async function opened(name: string, disk: string, edited?: string) {
  const filePath = path.join(tmpDir, name);
  await fs.writeFile(filePath, disk);
  const { documentId: id } = await openFromDisk(filePath);
  if (edited !== undefined) {
    const doc = getOrCreateDocument(id);
    const adapter = getAdapter(name.endsWith(".txt") ? "txt" : "md");
    const prepared = await adapter.parse(edited);
    withMcp(doc, () => adapter.apply(doc, prepared, { fileName: name }));
    markDirty(id);
  }
  return { filePath, id };
}

const data = (res: { _json: unknown }) =>
  (
    res._json as {
      data: { current: string; other: string; otherLabel: string; truncated: boolean };
    }
  ).data;

describe("GET /api/document/compare", () => {
  it("refuses a non-loopback caller before looking anything up", async () => {
    const spy = vi.spyOn(fs, "open");
    const res = await call({ documentId: "anything", against: "disk" }, "192.168.1.9");
    expect(res._status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("compares the document now with the file on disk", async () => {
    const { filePath, id } = await opened("doc.md", "first version\n", "edited version\n");
    await fs.writeFile(filePath, "\uFEFFdisk line one\r\ndisk line two\r\n");
    const res = await call({ documentId: id, against: "disk" });
    expect(res._status).toBe(200);
    const d = data(res);
    expect(d.otherLabel).toBe("disk");
    expect(d.current).toContain("edited version");
    // BOM stripped, CRLF normalized.
    expect(d.other).toBe("disk line one\ndisk line two\n");
    expect(d.truncated).toBe(false);
  });

  it("compares with a backup named by the listing", async () => {
    const { filePath, id } = await opened("named.md", "the original\n");
    await snapshotBeforeFirstWrite(filePath, { appDataDir: resolveAppDataDir() });
    const [snap] = await listDocBackups(filePath, resolveAppDataDir());
    const res = await call({ documentId: id, against: snap.name });
    expect(res._status).toBe(200);
    expect(data(res)).toMatchObject({ other: "the original\n", otherLabel: "disk-backup" });
  });

  it("answers 404 for a name that is not a snapshot, without opening anything", async () => {
    const { filePath, id } = await opened("names.md", "x\n");
    await snapshotBeforeFirstWrite(filePath, { appDataDir: resolveAppDataDir() });
    const spy = vi.spyOn(fs, "open");
    for (const against of [
      "../../../etc/passwd",
      "a/b-20260101-000000-abcdef12.md",
      "source.txt",
    ]) {
      const res = await call({ documentId: id, against });
      expect(res._status, against).toBe(404);
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("answers 404 for a snapshot name that is not in this document's folder, opening nothing", async () => {
    const { id } = await opened("missing.md", "x\n");
    const spy = vi.spyOn(fs, "open");
    const res = await call({ documentId: id, against: "nope-20260101-000000-abcdef12.md" });
    expect(res._status).toBe(404);
    expect((res._json as { message?: string }).message).toBe("That backup no longer exists.");
    // Matched against the folder's listing: the caller's name reaches no fs call.
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("validates its query", async () => {
    const { id } = await opened("q.md", "x\n");
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ against: "disk" }, 400],
      [{ documentId: `dir/${id}`, against: "disk" }, 400],
      [{ documentId: id }, 400],
      [{ documentId: id, against: ["a", "b"] }, 400],
      [{ documentId: id, against: "" }, 400],
      [{ documentId: "aaaaaaaaaaaa", against: "disk" }, 404],
    ];
    for (const [query, status] of cases) {
      const res = await call(query);
      expect(res._status, JSON.stringify(query)).toBe(status);
    }
  });

  it("refuses a format without plain text on both sides", async () => {
    const { id } = await opened("page.html", "<p>x</p>\n");
    const res = await call({ documentId: id, against: "disk" });
    expect(res._status).toBe(400);
  });

  it("answers 404 with no path when the file is gone", async () => {
    const { filePath, id } = await opened("gone.md", "x\n");
    await fs.rm(filePath);
    const res = await call({ documentId: id, against: "disk" });
    expect(res._status).toBe(404);
    expect(JSON.stringify(res._json)).not.toContain(tmpDir);
  });

  it("reads at most the cap of a file that grew, and says it was cut", async () => {
    const { filePath, id } = await opened("big.txt", "small\n");
    await fs.writeFile(filePath, "x".repeat(COMPARE_MAX_BYTES + 10));
    const res = await call({ documentId: id, against: "disk" });
    expect(res._status).toBe(200);
    expect(data(res).truncated).toBe(true);
    // One unbroken line: the cut side keeps all it read; the complete side is whole.
    expect(data(res).other.length).toBe(COMPARE_MAX_BYTES);
    expect(data(res).current).toBe("small\n");
  });

  it("never hides what a cut file has past a complete, shorter document", async () => {
    const extra = Array.from({ length: 80 }, (_, i) => `${i}`.padEnd(50_000, "b")).join("\n");
    for (const [name, doc] of [
      ["short.md", "small\n"],
      ["empty.txt", ""],
    ] as const) {
      const { filePath, id } = await opened(name, doc);
      await fs.writeFile(filePath, `${doc}${extra}\n`);
      const d = data(await call({ documentId: id, against: "disk" }));
      expect(d.truncated, name).toBe(true);
      expect(d.current, name).toBe(doc);
      // The disk side runs to its last full line within the cap, far past the document.
      expect(d.other.startsWith(doc), name).toBe(true);
      expect(d.other.length, name).toBeGreaterThan(COMPARE_MAX_BYTES - 50_100);
      expect(d.other.endsWith("\n"), name).toBe(true);
    }
  });

  it("answers 404 when the document closes while its other side is being read", async () => {
    const { id } = await opened("closing.md", "on disk\n");
    const realOpen = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      removeDoc(id); // the tab closes mid-request
      return realOpen(...(args as Parameters<typeof fs.open>));
    });
    const res = await call({ documentId: id, against: "disk" });
    spy.mockRestore();
    expect(res._status).toBe(404);
  });

  it("reads the whole file across short reads", async () => {
    const body = `${"line of text\n".repeat(5000)}`;
    const { filePath, id } = await opened("short-reads.txt", "x\n");
    await fs.writeFile(filePath, body);
    const realOpen = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...(args as Parameters<typeof fs.open>));
      const realRead = handle.read.bind(handle);
      // At most 1,000 bytes per call, as a network filesystem may answer.
      handle.read = ((buf: Buffer, offset: number, length: number, position: number) =>
        realRead(buf, offset, Math.min(length, 1000), position)) as typeof handle.read;
      return handle;
    });
    const d = data(await call({ documentId: id, against: "disk" }));
    spy.mockRestore();
    expect(d.other).toBe(body);
    expect(d.truncated).toBe(false);
  });

  it("answers its own 500 when the document cannot be serialized", async () => {
    const { id } = await opened("throws.md", "x\n");
    const adapter = getAdapter("md");
    const spy = vi.spyOn(adapter, "save").mockImplementation(() => {
      throw new Error("serializer bug");
    });
    const res = await call({ documentId: id, against: "disk" });
    spy.mockRestore();
    expect(res._status).toBe(500);
    expect((res._json as { message?: string }).message).toBe("Couldn't read the document.");
  });

  it("names the document's format, so the view can explain Markdown re-serialization", async () => {
    const { id } = await opened("fmt.md", "x\n");
    expect(data(await call({ documentId: id, against: "disk" }))).toMatchObject({ format: "md" });
  });

  it("compares what was read of an over-cap file that ends in one long line", async () => {
    const para = "word ".repeat(Math.ceil((COMPARE_MAX_BYTES + 500_000) / 5));
    const edited = `${para.slice(0, 100)}CHANGED${para.slice(107)}`;
    const { filePath, id } = await opened("long-line.txt", "x\n");
    // Disk: a title then one huge line. The document holds the same with a word changed early.
    await fs.writeFile(filePath, `Title\n${para}\n`);
    const doc = getOrCreateDocument(id);
    const adapter = getAdapter("txt");
    const prepared = await adapter.parse(`Title\n${edited}\n`);
    withMcp(doc, () => adapter.apply(doc, prepared, { fileName: "long-line.txt" }));
    const d = data(await call({ documentId: id, against: "disk" }));
    expect(d.truncated).toBe(true);
    // Far more than "Title\n" is compared, and the change is in it.
    expect(d.other.length).toBeGreaterThan(1_000_000);
    expect(d.current).toContain("CHANGED");
    expect(d.other).not.toContain("CHANGED");
  });

  it("reports a file that shrank after its size was read as cut", async () => {
    const { filePath, id } = await opened("shrunk.txt", "x\n");
    await fs.writeFile(filePath, "\u4e2d\u4e2d\u4e2d\n");
    const realOpen = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...(args as Parameters<typeof fs.open>));
      const realStat = handle.stat.bind(handle);
      // The stat saw a larger file than the read then finds.
      handle.stat = (async () => {
        const st = await realStat();
        return Object.assign(st, { size: st.size + 100 });
      }) as typeof handle.stat;
      return handle;
    });
    const d = data(await call({ documentId: id, against: "disk" }));
    spy.mockRestore();
    expect(d.truncated).toBe(true);
    expect(d.other).not.toContain("\uFFFD");
  });

  it("keeps a real U+FFFD that ends exactly at the cut", async () => {
    const { filePath, id } = await opened("fffd.txt", "small\n");
    // U+FFFD is 3 bytes; it ends exactly at the cap, then more text follows.
    await fs.writeFile(filePath, `${"a".repeat(COMPARE_MAX_BYTES - 3)}\uFFFDtail`);
    const d = data(await call({ documentId: id, against: "disk" }));
    expect(d.other.endsWith("\uFFFD")).toBe(true);
  });

  it("cuts both sides of an over-cap CRLF file at the same line, so an unchanged file shows no difference", async () => {
    // Few long lines keep the open fast; 50 x 50k chars is past the 2 MB cap.
    const lines = Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(50_000, "a"));
    const crlf = `${lines.join("\r\n")}\r\n`;
    expect(Buffer.byteLength(crlf)).toBeGreaterThan(COMPARE_MAX_BYTES);
    const { id } = await opened("crlf.txt", crlf);
    const res = await call({ documentId: id, against: "disk" });
    expect(res._status).toBe(200);
    const d = data(res);
    expect(d.truncated).toBe(true);
    expect(d.other.endsWith("\n")).toBe(true);
    expect(d.current).toBe(d.other);
  });

  it("drops a character split by the byte cut", async () => {
    // 3-byte characters: the byte cap lands mid-character.
    const text = "\u4e2d".repeat(Math.ceil(COMPARE_MAX_BYTES / 3) + 10);
    const { id } = await opened("cjk.md", "small\n");
    const filePath = path.join(tmpDir, "cjk.md");
    await fs.writeFile(filePath, text);
    const res = await call({ documentId: id, against: "disk" });
    expect(data(res).other).not.toContain("\uFFFD");
  });
});

describe("GET /api/document/compare for a .pmd", () => {
  const message = (res: { _json: unknown }) => (res._json as { message: string }).message;

  /** Open a `.pmd`, type a word into its first paragraph, then put `later` on disk. */
  async function conflicted(name: string, body: string, later: string | Buffer) {
    const { filePath, id } = await opened(name, pmdText(body));
    const doc = getOrCreateDocument(id);
    withMcp(doc, () => {
      const first = doc.getXmlFragment("default").get(0) as Y.XmlElement;
      (first.get(0) as Y.XmlText).insert(0, "Mine. ");
    });
    markDirty(id);
    await fs.writeFile(filePath, later);
    return { filePath, id };
  }

  it("compares the document's text with the file's", async () => {
    const { id } = await conflicted("a.pmd", "One.\n\nTwo.", pmdText("One.\n\nTwo, theirs."));
    const res = await call({ documentId: id, against: "disk" });
    expect(res._status).toBe(200);
    expect(data(res)).toEqual({
      current: "Mine. One.\n\nTwo.\n",
      other: "One.\n\nTwo, theirs.\n",
      otherLabel: "disk",
      truncated: false,
      format: "pmd",
      diskUnsafe: false,
    });
  });

  it("cuts both sides at the cap, and says so", async () => {
    const long = Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(50_000, "a")).join("\n\n");
    const { id } = await conflicted("long.pmd", "One.", pmdText(long));
    const d = data(await call({ documentId: id, against: "disk" }));
    expect(d.truncated).toBe(true);
    expect(d.other.length).toBeLessThanOrEqual(COMPARE_MAX_BYTES);
    expect(d.other.endsWith("\n")).toBe(true);
    expect(d.current).toBe("Mine. One.\n");
  });

  it.each([
    ["not a .pmd at all", "just text\n", 422],
    ["not UTF-8", Buffer.from([0xff, 0xfe, 0x41]), 422],
    ["larger than a file may be", Buffer.alloc(MAX_FILE_SIZE + 1, 0x61), 413],
  ])("says what keeping can still do when the file is %s", async (_name, bytes, status) => {
    const { id } = await conflicted("bad.pmd", "One.", bytes);
    const res = await call({ documentId: id, against: "disk" });
    expect(res._status).toBe(status);
    expect(message(res)).toContain("Your edits are still here");
  });

  it("answers a missing file and a folder in its place, and echoes no path", async () => {
    const { filePath, id } = await conflicted("folder.pmd", "One.", pmdText("x"));
    await fs.rm(filePath);
    expect((await call({ documentId: id, against: "disk" }))._status).toBe(404);
    await fs.mkdir(filePath);
    const res = await call({ documentId: id, against: "disk" });
    expect(res._status).toBeGreaterThanOrEqual(422);
    expect(JSON.stringify(res._json)).not.toContain(tmpDir);
  });

  it.each([
    ["EBUSY", 503],
    ["EACCES", process.platform === "win32" ? 503 : 422],
    ["EISDIR", 422],
    ["EIO", 500],
  ])("answers %s with %i and no filesystem text", async (code, status) => {
    const { id } = await conflicted("locked.pmd", "One.", pmdText("x"));
    const spy = vi
      .spyOn(fs, "open")
      .mockRejectedValue(Object.assign(new Error(`${code}: open '/secret'`), { code }));
    const res = await call({ documentId: id, against: "disk" });
    spy.mockRestore();
    expect(res._status).toBe(status);
    expect(message(res)).not.toContain("secret");
  });

  it("gives up on a read that never ends", async () => {
    const { id } = await conflicted("hung.pmd", "One.", pmdText("x"));
    const spy = vi.spyOn(fs, "open").mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const pending = call({ documentId: id, against: "disk" });
      await vi.advanceTimersByTimeAsync(PMD_COMPARE_READ_LIMIT_MS);
      expect((await pending)._status).toBe(503);
    } finally {
      vi.useRealTimers();
      spy.mockRestore();
    }
  });

  it.each([
    ["closes", 404, (id: string) => removeDoc(id)],
    [
      "becomes another file",
      409,
      (id: string) => {
        const open = [...getOpenDocs().values()].find((d) => d.id === id);
        if (open) open.filePath = `${open.filePath}.moved`;
      },
    ],
  ])("says so when the document %s meanwhile (%i)", async (_name, status, change) => {
    const { id } = await conflicted("moving.pmd", "One.", pmdText("x"));
    const realOpen = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      change(id);
      return realOpen(...(args as Parameters<typeof fs.open>));
    });
    const res = await call({ documentId: id, against: "disk" });
    spy.mockRestore();
    expect(res._status).toBe(status);
  });

  it("answers only Tandem's own window", async () => {
    const { id } = await conflicted("own.pmd", "One.", pmdText("x"));
    const spy = vi.spyOn(fs, "open");
    const elsewhere = makeCompareHandler({ classify: () => null } as unknown as OwnWindowPolicy);
    for (const handler of [elsewhere, makeCompareHandler(undefined)]) {
      const res = mockRes();
      await handler(req({ documentId: id, against: "disk" }), res);
      expect(res._status).toBe(403);
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it.each(["parse-time", "parse-memory"])("doesn't blame the file for %s", async (reason) => {
    const { id } = await conflicted("limit.pmd", "One.", pmdText("x"));
    const spy = vi
      .spyOn(mdParse, "comparePmdInWorker")
      .mockRejectedValue(Object.assign(new Error("limit"), { code: "FILE_TOO_LARGE", reason }));
    const res = await call({ documentId: id, against: "disk" });
    spy.mockRestore();
    // The window reads a 413 as the file's own fault, and says to put it right.
    expect(res._status).toBe(503);
    expect((res._json as { message: string }).message).toContain("These versions");
  });

  it("gives up its place in a busy queue, and the job never runs", async () => {
    const { id } = await conflicted("queued.pmd", "One.", pmdText("x"));
    let free: () => void = () => {};
    let wanted: () => boolean = () => true;
    const spy = vi.spyOn(mdParse, "comparePmdInWorker").mockImplementation(
      (_disk, _edited, options) =>
        new Promise((resolve) => {
          wanted = options.wanted;
          free = () => resolve(null);
        }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = call({ documentId: id, against: "disk" });
      await vi.waitUntil(() => spy.mock.calls.length > 0);
      await vi.advanceTimersByTimeAsync(PMD_COMPARE_QUEUE_LIMIT_MS);
      expect((await pending)._status).toBe(503);
      expect(wanted()).toBe(false);
    } finally {
      vi.useRealTimers();
      free();
      spy.mockRestore();
    }
  });

  it("does no work for a caller that has gone", async () => {
    const { id } = await conflicted("left.pmd", "One.", pmdText("x"));
    const res = mockRes();
    const asked = req({ documentId: id, against: "disk" });
    Object.assign(asked.socket, { destroyed: true });
    await handleGetDocumentCompare(asked, res);
    expect(res._json).toBeUndefined();
  });

  it("compares no backup of a .pmd", async () => {
    const { id } = await opened("backup.pmd", pmdText("One."));
    const spy = vi.spyOn(fs, "open");
    const res = await call({ documentId: id, against: "x-20260101-000000-abcdef12.pmd" });
    expect(res._status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it.each([
    ["img.pmd", pmdText("One.")],
    ["img.md", "One.\n"],
  ])("refuses another site's no-cors request before any work (%s)", async (name, text) => {
    const { id } = await opened(name, text);
    const spy = vi.spyOn(fs, "open");
    const asked = req({ documentId: id, against: "disk" });
    asked.headers = { "sec-fetch-mode": "no-cors", "sec-fetch-site": "cross-site" };
    const res = mockRes();
    await handleGetDocumentCompare(asked, res);
    expect(res._status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("registration", () => {
  it("sits behind the API middleware (its Host check is what stops DNS rebinding)", async () => {
    const src = await fs.readFile(
      path.join(__dirname, "../../src/server/mcp/api-routes.ts"),
      "utf-8",
    );
    expect(src).toMatch(/app\.get\(API_DOCUMENT_COMPARE, mw, makeCompareHandler\(ownWindow\)\)/);
  });
});
