/**
 * `POST /api/pmd/copy` and what follows it: an open Markdown document to a new
 * `.pmd`, beside it (`/save`) or where the user says (`/text`, `/open`), for
 * Tandem's own window. The real worker, writer, and open path run; only the
 * file watcher is left out.
 */

import { EventEmitter } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "express";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-pmd-copy-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});
vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
}));

// The real ones, unless a test puts an answer in their place.
vi.mock(import("../../src/server/file-io/pmd-new-file"), async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, makeCopy: vi.fn(real.makeCopy) };
});
vi.mock(import("../../src/server/file-io/doc-backup"), async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, snapshotUnsavedEdits: vi.fn(real.snapshotUnsavedEdits) };
});
vi.mock(import("../../src/server/file-io/document-pictures"), async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, readDocumentPictures: vi.fn(real.readDocumentPictures) };
});

import { contentHash, docHash } from "../../src/server/annotations/doc-hash.js";
import {
  commentChoice,
  PMD_COMMENTS_FILE_NAME,
  setCommentChoice,
} from "../../src/server/annotations/pmd-comment-store.js";
import { type AnnotationDocV1, SCHEMA_VERSION } from "../../src/server/annotations/schema.js";
import { envelopePath } from "../../src/server/annotations/store.js";
import { isDirty } from "../../src/server/documents/dirty.js";
import { _setInstallRootForTests } from "../../src/server/documents/editable-tier.js";
import { openFromDisk, openFromUpload, openScratchpad } from "../../src/server/documents/open.js";
import { getOpenDocs } from "../../src/server/documents/registry.js";
import { addDoc } from "../../src/server/documents/registry-testing.js";
import {
  docBackupSnapshotPath,
  listDocBackups,
  snapshotUnsavedEdits,
} from "../../src/server/file-io/doc-backup.js";
import { readDocumentPictures } from "../../src/server/file-io/document-pictures.js";
import { loadMarkdown } from "../../src/server/file-io/markdown.js";
import { parseContainer } from "../../src/server/file-io/pmd/container.js";
import { type CopyOutcome, makeCopy } from "../../src/server/file-io/pmd-new-file.js";
import { shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import { convertToMarkdown } from "../../src/server/mcp/convert.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { closeDocumentById } from "../../src/server/mcp/document-service.js";
import { COPY_KEPT_MS } from "../../src/server/mcp/pmd-copy.js";
import {
  makePmdCopyHandler,
  makePmdCopyOpenHandler,
  makePmdCopySaveHandler,
  makePmdCopyTextHandler,
} from "../../src/server/mcp/routes/pmd-copy.js";
import { createOwnWindowPolicy } from "../../src/server/models/own-window.js";
import { resolveAppDataDir, SESSION_DIR } from "../../src/server/platform.js";
import { anchoredRange } from "../../src/server/positions.js";
import {
  legacySessionKey,
  loadSession,
  saveSession,
  sessionNamesNewestFirst,
} from "../../src/server/session/manager.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { MAX_FILE_SIZE, Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withBrowser } from "../../src/shared/origins.js";
import type { PreparedCopy, SavedCopy } from "../../src/shared/pmd/copy.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";
import { annRecord } from "../helpers/annotation-fixtures.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const OWN = "http://127.0.0.1:3479";
const policy = createOwnWindowPolicy({
  getBound: () => ({ address: "127.0.0.1", port: 3479 }),
  desktop: false,
});
const prepare = makePmdCopyHandler(policy);
const save = makePmdCopySaveHandler(policy);
const text = makePmdCopyTextHandler(policy);
const openCopy = makePmdCopyOpenHandler(policy);
type Handler = (req: Request, res: Response) => void | Promise<void>;

/** One request: `gone()` is the window giving up on it. */
function ask(handler: Handler, body: unknown, origin = OWN) {
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    writableFinished: false,
    setHeader(k: string, v: string) {
      res.headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(answer: unknown) {
      res.body = answer;
      res.writableFinished = true;
      res.emit("close");
      return res;
    },
  });
  const req = { headers: { origin }, body, socket: { remoteAddress: "127.0.0.1" } };
  const run = async () => {
    await handler(req as unknown as Request, res as unknown as Response);
    return {
      status: res.statusCode,
      body: res.body as { data?: unknown; error?: string; reason?: string; behind?: true },
      headers: res.headers,
    };
  };
  const done = run();
  return Object.assign(done, { gone: () => void res.emit("close") });
}

const sv = (id: string) =>
  Buffer.from(Y.encodeStateVector(getOrCreateDocument(id))).toString("base64url");
const choices = (id: string, more: object = {}) => ({
  documentId: id,
  sv: sv(id),
  pageSize: "letter",
  pictures: true,
  ...more,
});

let dir: string;
async function open(name: string, text: string): Promise<string> {
  await fs.writeFile(path.join(dir, name), text);
  return (await openFromDisk(path.join(dir, name))).documentId;
}
async function prepared(id: string, more: object = {}): Promise<PreparedCopy> {
  const { status, body } = await ask(prepare, choices(id, more));
  expect(status, JSON.stringify(body)).toBe(200);
  return body.data as PreparedCopy;
}
const names = async () => (await fs.readdir(dir)).filter((n) => n.endsWith(".pmd")).sort();

beforeEach(async () => {
  clearOpenDocs();
  await fs.mkdir(SESSION_DIR, { recursive: true });
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-pmd-copy-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  clearOpenDocs();
  await fs.rm(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await shutdownPmdPages();
  await teardownFileAppDataDir();
});

const PLAN = `---
title: The plan
status: secret-status
---

# Goals

Ship it[^1]. See [the other](other.md).

![A photo](secret-photo.jpg) ![Gone](secret-gone.png)

[^1]: Soon.
`;

describe("a copy of a .md file", () => {
  it("counts the tables and lines the page's edge cuts off", async () => {
    const row = `|${Array(8).fill("averyveryverylongunbrokencell").join("|")}|`;
    const table = [row, `|${Array(8).fill("---").join("|")}|`, row].join("\n");
    const id = await open("wide.md", `${table}\n\n\`\`\`\n${"x".repeat(300)}\n\`\`\`\n`);
    expect((await prepared(id)).pages).toEqual({ count: 1, wideTables: 1, wideLines: 1 });
  });

  it("is reported, saved beside it, and opened; the original is untouched", async () => {
    const photo = path.join(import.meta.dirname, "../fixtures/pictures/photo.jpg");
    await fs.copyFile(photo, path.join(dir, "secret-photo.jpg"));
    const logs = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
    const id = await open("plan.md", PLAN);
    const copy = await prepared(id);
    expect(copy).toEqual({
      token: expect.any(String),
      fileName: "plan.pmd",
      beside: true,
      report: {
        changes: { footnote: 1, "link-file": 1 },
        properties: ["status"],
        boxes: 0,
        pictures: { packed: 1, left: [{ url: "secret-gone.png", reason: "missing" }] },
      },
      included: [{ file: "secret-photo.jpg", bytes: expect.any(Number) }],
      pages: { count: 1, wideTables: 0, wideLines: 0 },
    });
    expect(await names()).toEqual([]);

    const answer = await ask(save, { token: copy.token });
    expect(answer.headers["cache-control"]).toBe("no-store");
    const saved = answer.body.data as { documentId: string; fileName: string };
    expect(saved).toEqual({ documentId: expect.any(String), fileName: "plan.pmd" });
    expect(getOpenDocs().get(saved.documentId)).toMatchObject({ format: "pmd", readOnly: false });
    const text = await fs.readFile(path.join(dir, "plan.pmd"), "utf8");
    expect(parseContainer(text).ok).toBe(true);
    expect(text).toContain("%PMD:asset picture-1 image/jpeg base64");
    expect(await fs.readFile(path.join(dir, "plan.md"), "utf8")).toBe(PLAN);
    expect(logs.flatMap((l) => l.mock.calls).join()).not.toMatch(/secret-|Goals/);

    // A second press has nothing left to write.
    expect(await ask(save, { token: copy.token })).toMatchObject({
      status: 409,
      body: { error: "CANNOT_COPY", reason: "gone" },
    });
    expect(await names()).toEqual(["plan.pmd"]);
  });

  it("holds the words on screen, saved or not, and never a comment or a note", async () => {
    const id = await open("a.md", "Some text here.");
    const doc = getOrCreateDocument(id);
    withBrowser(doc, () => {
      const p = doc.getXmlFragment("default").get(0) as Y.XmlElement;
      (p.get(0) as Y.XmlText).insert(0, "Unsaved. ", {});
      (p.get(0) as Y.XmlText).format(0, 7, { underline: {} });
    });
    const at = anchoredRange(doc, toFlatOffset(0), toFlatOffset(7));
    if (!at.ok) throw new Error("no range");
    withBrowser(doc, () => {
      for (const type of ["note", "comment"]) {
        doc.getMap(Y_MAP_ANNOTATIONS).set(type, {
          id: type,
          type,
          author: "user",
          status: "pending",
          content: "MARKER",
          timestamp: 1,
          range: at.range,
        });
      }
    });
    const copy = await prepared(id);
    expect(copy.report.changes).toEqual({ "editor-mark": 1 });
    expect(JSON.stringify(copy)).not.toContain("MARKER");
    await ask(save, { token: copy.token });
    const text = await fs.readFile(path.join(dir, "a.pmd"), "utf8");
    expect(text).toContain("Unsaved. Some text here.");
    expect(text).not.toMatch(/MARKER|%PMD:comments/);
  });

  it("leaves the folder's pictures alone when asked to, and says what stops the pages", async () => {
    const id = await open("a.md", "![x](a.png) שלום");
    const copy = await prepared(id, { pictures: false, pageSize: "a4" });
    expect(copy.report.pictures).toEqual({ packed: 0, left: [{ url: "a.png", reason: "off" }] });
    expect(copy.included).toEqual([]);
    expect(copy.pages).toEqual({ problem: "characters" });
  });

  it("names the file a picture is read from, not what the address looks like", async () => {
    const photo = path.join(import.meta.dirname, "../fixtures/pictures/photo.jpg");
    await fs.copyFile(photo, path.join(dir, "private.jpg"));
    const id = await open("a.md", "![x](./%70rivate.jpg?logo.png) ![y](private.jpg)");
    expect((await prepared(id)).included).toEqual([
      { file: "private.jpg", bytes: expect.any(Number) },
    ]);
  });

  it("gives the pictures the room the rest of the file leaves", async () => {
    const id = await open("a.md", `![x](a.png) ${"word ".repeat(1000)}`);
    vi.mocked(readDocumentPictures).mockClear();
    await prepared(id);
    const { maxChars } = vi.mocked(readDocumentPictures).mock.calls[0][0];
    expect(maxChars).toBeLessThanOrEqual(MAX_FILE_SIZE - 3 * 1024 * 1024 - 10_000);
    expect(maxChars).toBeGreaterThan(MAX_FILE_SIZE / 2);
  });

  it.each([
    ["not-implemented", "right-to-left text is not implemented", "characters"],
    ["not-implemented", "columns are not implemented", "other"],
    ["missing-glyph", "no glyph", "characters"],
    ["raw-html", "raw HTML", "other"],
  ])("says what stops the pages: %s, %s", async (code, message, problem) => {
    const id = await open("a.md", "Text.");
    const made = await vi.mocked(makeCopy).getMockImplementation()?.({
      markdown: "Text.",
      name: "a",
      pageSize: "letter",
      readPictures: async () => [],
    });
    if (!made?.ok || "unknown" in made.pages) throw new Error("no copy");
    const problems = [{ code, message, line: 1, warning: false }];
    vi.mocked(makeCopy).mockResolvedValueOnce({
      ...made,
      pages: { ...made.pages, pages: 0, problems },
    });
    expect((await prepared(id)).pages).toEqual({ problem });
  });

  it.each<[Extract<CopyOutcome, { ok: false }>["reason"], number]>([
    ["too-large", 413],
    ["time", 503],
    ["too-deep", 422],
  ])("answers %s with %i", async (reason, status) => {
    const id = await open("a.md", "Text.");
    vi.mocked(makeCopy).mockResolvedValueOnce({ ok: false, reason });
    expect(await ask(prepare, choices(id))).toMatchObject({ status, body: { reason } });
  });

  it("refuses a document with nothing to put on a page", async () => {
    const id = await open("a.md", "<!-- nothing -->");
    expect(await ask(prepare, choices(id))).toMatchObject({
      status: 422,
      body: { error: "CANNOT_COPY", reason: "empty" },
    });
  });
});

describe("the name it is saved under", () => {
  it("is never one that Tandem still holds something for", async () => {
    const id = await open("a.md", "Text.");
    const at = (n: string) => path.join(dir, n);
    await fs.writeFile(at("a.pmd"), "somebody's");
    // Files deleted since: one answered for, one commented on, one with unsaved edits.
    await setCommentChoice(at("a-1.pmd"), { answer: "in", name: "B" });
    await fs.mkdir(path.dirname(envelopePath(docHash(at("a-2.pmd")))), { recursive: true });
    await fs.writeFile(envelopePath(docHash(at("a-2.pmd"))), "{}");
    await saveSession(at("a-3.pmd"), "pmd", new Y.Doc());
    await fs.writeFile(at("a-4.pmd"), "%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\nx\n%PMD:end\n");
    await openFromDisk(at("a-4.pmd"));
    await fs.rm(at("a-4.pmd"));
    const copy = await prepared(id);
    expect((await ask(save, { token: copy.token })).body.data).toMatchObject({
      fileName: "a-5.pmd",
    });
    expect(await fs.readFile(at("a.pmd"), "utf8")).toBe("somebody's");
  });

  it("follows a rename made after the copy", async () => {
    const id = await open("a.md", "Text.");
    const copy = await prepared(id);
    const moved = path.join(dir, "b.md");
    addDoc(id, { id, filePath: moved, format: "md", readOnly: false, source: "file" });
    expect((await ask(save, { token: copy.token })).body.data).toMatchObject({ fileName: "b.pmd" });
  });
});

/** The kept comments of a file no longer there, whose text was `text`. */
async function leaveComments(name: string, text: string): Promise<string> {
  const filePath = path.join(dir, name);
  const envelope: AnnotationDocV1 = {
    schemaVersion: SCHEMA_VERSION,
    docHash: docHash(filePath),
    meta: { filePath, lastUpdated: Date.now(), contentHash: contentHash(text) },
    annotations: [annRecord({ type: "note", author: "user", content: "MARKER" })],
    tombstones: [],
    replies: [],
  };
  const file = envelopePath(envelope.docHash);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(envelope));
  return file;
}
const notes = (id: string) => getOrCreateDocument(id).getMap(Y_MAP_ANNOTATIONS).size;

describe("a new file with the words of one that is gone", () => {
  it("does not take on that file's notes, as a copy or by Save As", async () => {
    const kept = await leaveComments("gone.pmd", "Same words.");
    const id = await open("a.md", "Other words.");
    withBrowser(getOrCreateDocument(id), () => {
      const p = getOrCreateDocument(id).getXmlFragment("default").get(0) as Y.XmlElement;
      const text = p.get(0) as Y.XmlText;
      text.delete(0, "Other".length);
      text.insert(0, "Same", {});
    });
    const copy = await prepared(id);
    const saved = (await ask(save, { token: copy.token })).body.data as SavedCopy;
    expect(notes(saved.documentId as string)).toBe(0);

    const converted = await convertToMarkdown(saved.documentId as string);
    expect(notes(converted.documentId)).toBe(0);
    await fs.access(kept);

    // Opened by the user, the same words do find them: the file may have been renamed.
    await fs.writeFile(path.join(dir, "b.md"), "Same words.");
    expect(notes((await openFromDisk(path.join(dir, "b.md"))).documentId)).toBe(1);
  });
});

describe("one copy at a time", () => {
  it("is written once, however often Save is pressed", async () => {
    const copy = await prepared(await open("a.md", "Text."));
    const both = await Promise.all([1, 2].map(() => ask(save, { token: copy.token })));
    expect(both.map((a) => a.status)).toEqual([200, 409]);
    expect(await names()).toEqual(["a.pmd"]);
  });

  it("is not saved once the document has changed", async () => {
    const id = await open("a.md", "Text.");
    const copy = await prepared(id);
    const doc = getOrCreateDocument(id);
    withBrowser(doc, () => {
      const p = doc.getXmlFragment("default").get(0) as Y.XmlElement;
      (p.get(0) as Y.XmlText).insert(0, "More. ", {});
    });
    expect((await ask(save, { token: copy.token })).body).toMatchObject({ reason: "changed" });
    expect(await names()).toEqual([]);
  });

  it("does not come back after a failed write when a newer one was asked for", async () => {
    const id = await open("a.md", "Text.");
    const old = await prepared(id);
    let fail!: (e: Error) => void;
    vi.spyOn(fs, "rename").mockReturnValueOnce(new Promise((_, no) => (fail = no)));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const saving = ask(save, { token: old.token });
    // Only once the old save is held at its write is the newer copy newer.
    await vi.waitFor(() => expect(fs.rename).toHaveBeenCalled(), { timeout: 10_000 });
    const { token } = await prepared(id);
    fail(Object.assign(new Error("full"), { code: "ENOSPC" }));
    expect((await saving).body).toMatchObject({ reason: "full" });
    expect((await ask(save, { token: old.token })).body).toMatchObject({ reason: "gone" });
    expect((await ask(save, { token })).status).toBe(200);
  });

  it("is reported as saved when it could not be opened", async () => {
    const copy = await prepared(await open("a.md", "Text."));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const read = fs.readFile as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]).endsWith("a.pmd")) {
        throw Object.assign(new Error("held"), { code: "EBUSY" });
      }
      return read(...args);
    }) as never);
    const answer = await ask(save, { token: copy.token });
    expect(answer.body.data).toEqual({ documentId: null, fileName: "a.pmd" });
    expect(await names()).toEqual(["a.pmd"]);
  });

  it("is the newest one asked for", async () => {
    const id = await open("a.md", "Text.");
    const first = ask(prepare, choices(id));
    const second = ask(prepare, choices(id, { pageSize: "a4" }));
    // The window drops its first request, which the server hears of last.
    first.gone();
    expect(await first).toMatchObject({ status: 409, body: { reason: "superseded" } });
    const copy = (await second).body.data as PreparedCopy;
    await ask(save, { token: copy.token });
    expect(await fs.readFile(path.join(dir, "a.pmd"), "utf8")).toContain("size: A4");
  });

  it("is not made for a window that gave up", async () => {
    const id = await open("a.md", "Text.");
    const made = ask(prepare, choices(id));
    made.gone();
    expect(await made).toMatchObject({ status: 409, body: { reason: "superseded" } });
  });

  it("is dropped after five minutes, and when its original is closed", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const id = await open("a.md", "Text.");
    const old = await prepared(id);
    const drop = timers.mock.calls.find(([, ms]) => ms && Math.abs(ms - COPY_KEPT_MS) < 1000);
    (drop?.[0] as () => void)();
    expect((await ask(save, { token: old.token })).body).toMatchObject({ reason: "gone" });

    const copy = await prepared(id);
    await closeDocumentById(id);
    expect((await ask(save, { token: copy.token })).body).toMatchObject({ reason: "closed" });
    expect(await names()).toEqual([]);
  });

  it("can be saved again after a write that failed", async () => {
    const id = await open("a.md", "Text.");
    const copy = await prepared(id);
    const rename = vi
      .spyOn(fs, "rename")
      .mockRejectedValueOnce(Object.assign(new Error("full"), { code: "ENOSPC" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await ask(save, { token: copy.token })).toMatchObject({
      status: 409,
      body: { error: "CANNOT_COPY", reason: "full" },
    });
    expect(rename).toHaveBeenCalled();
    expect(warn.mock.calls.join()).not.toContain(dir);
    expect(await names()).toEqual([]);
    expect((await ask(save, { token: copy.token })).status).toBe(200);
    expect(await names()).toEqual(["a.pmd"]);
  });
});

describe("a copy with no place beside its original", () => {
  const textOf = async (token: string) =>
    ((await ask(text, { token })).body.data as { text: string }).text;
  /** Copy `documentId` to `chosen`, as the desktop app does; the token to open it with. */
  async function saveAt(chosen: string, documentId: string): Promise<string> {
    const { token } = await prepared(documentId);
    await fs.writeFile(chosen, await textOf(token));
    return token;
  }

  it("of a scratchpad: its text is handed over, as often as asked, and written nowhere", async () => {
    const { documentId } = await openScratchpad(
      "# Plan\n\n![x](a.png) ![y](https://e.org/b.png) ![z](../c.png)",
    );
    const copy = await prepared(documentId);
    expect(copy).toMatchObject({ fileName: "Scratchpad.pmd", beside: false, pages: { count: 1 } });
    expect(copy.report.pictures.left).toEqual([
      { url: "a.png", reason: "no-folder" },
      { url: "https://e.org/b.png", reason: "web" },
      // No folder would help this one.
      { url: "../c.png", reason: "outside" },
    ]);
    // Beside it would be a path that starts with `upload:`.
    expect((await ask(save, { token: copy.token })).body).toMatchObject({ reason: "no-folder" });
    const made = await textOf(copy.token);
    expect(parseContainer(made).ok).toBe(true);
    expect(await textOf(copy.token)).toBe(made);
  });

  it("of an upload, which is read-only", async () => {
    const { documentId } = await openFromUpload("notes.md", "Text.");
    expect(await prepared(documentId)).toMatchObject({ fileName: "notes.pmd", beside: false });
  });

  it.each([
    ["Tandem's own folder, which an update replaces", () => dir],
    ["what may be that folder", () => undefined],
  ])("of a file in %s", async (_, root) => {
    const id = await open("a.md", "Text.");
    _setInstallRootForTests(root());
    try {
      const copy = await prepared(id);
      expect(copy).toMatchObject({ fileName: "a.pmd", beside: false });
      expect((await ask(save, { token: copy.token })).body).toMatchObject({ reason: "no-folder" });
      expect(await names()).toEqual([]);
    } finally {
      _setInstallRootForTests("unread");
    }
  });

  it("of the welcome page, which the desktop app opens from its data folder", async () => {
    const welcome = path.join(resolveAppDataDir(), "sample", "welcome.md");
    await fs.mkdir(path.dirname(welcome), { recursive: true });
    await fs.writeFile(welcome, "# Welcome");
    const copy = await prepared((await openFromDisk(welcome)).documentId);
    expect(copy).toMatchObject({ fileName: "welcome.pmd", beside: false });
    expect((await ask(save, { token: copy.token })).body).toMatchObject({ reason: "no-folder" });
  });

  it("is refused once the document has changed, or for a token that isn't its own", async () => {
    const { documentId } = await openScratchpad("Text.");
    const copy = await prepared(documentId);
    expect((await ask(text, { token: "other" })).body).toMatchObject({ reason: "gone" });
    const p = getOrCreateDocument(documentId).getXmlFragment("default").get(0) as Y.XmlElement;
    withBrowser(getOrCreateDocument(documentId), () => (p.get(0) as Y.XmlText).insert(0, "More "));
    expect(await ask(text, { token: copy.token })).toMatchObject({
      status: 409,
      body: { error: "CANNOT_COPY", reason: "changed" },
    });
  });

  it("is opened as a new file, without the comment answer of one that was there", async () => {
    const { documentId } = await openScratchpad("Text.");
    const chosen = path.join(dir, "mine.pmd");
    await setCommentChoice(chosen, { answer: "in", name: "Me" });
    const token = await saveAt(chosen, documentId);
    const answer = await ask(openCopy, { token, filePath: chosen });
    const saved = answer.body.data as SavedCopy;
    expect(saved.fileName).toBe("mine.pmd");
    expect(getOpenDocs().get(saved.documentId ?? "")).toMatchObject({
      filePath: chosen,
      format: "pmd",
      readOnly: false,
    });
    expect(commentChoice(chosen)).toBeUndefined();
  });

  /** Edits never saved, in the session of a file that is gone from `chosen`. */
  async function leaveEdits(chosen: string, words = "Old words."): Promise<void> {
    const old = new Y.Doc();
    loadMarkdown(old, words);
    await saveSession(chosen, "pmd", old, { dirty: true });
  }

  it("shows its own text, not the unsaved edits of a deleted file with that name", async () => {
    const chosen = path.join(dir, "mine.pmd");
    await leaveEdits(chosen);
    const { documentId } = await openScratchpad("New words.");
    const token = await saveAt(chosen, documentId);
    const saved = (await ask(openCopy, { token, filePath: chosen })).body.data as SavedCopy;
    const id = saved.documentId as string;
    expect(extractText(getOrCreateDocument(id))).toBe("New words.");
    expect(isDirty(id)).toBe(false);
    const [kept] = await listDocBackups(chosen, resolveAppDataDir());
    expect(kept).toMatchObject({ kind: "unsaved" });
    const at = docBackupSnapshotPath(chosen, resolveAppDataDir(), kept.name) as string;
    expect(await fs.readFile(at, "utf8")).toContain("Old words.");
  });

  it("is not opened, and those edits stay, when they can't be kept", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const chosen = path.join(dir, "mine.pmd");
    await leaveEdits(chosen);
    const { documentId } = await openScratchpad("New words.");
    const token = await saveAt(chosen, documentId);
    vi.mocked(snapshotUnsavedEdits).mockResolvedValueOnce({ outcome: "failed" });
    expect((await ask(openCopy, { token, filePath: chosen })).body.data).toMatchObject({
      documentId: null,
    });
    expect(await loadSession(chosen)).toMatchObject({ dirty: true });
  });

  it("keeps the unsaved edits in both files a session can be in", async () => {
    const chosen = path.join(dir, "mine.pmd");
    await leaveEdits(chosen);
    // The name sessions had before #1750, here with edits of its own.
    const [current] = await sessionNamesNewestFirst(chosen);
    const older = await fs.readFile(current);
    await leaveEdits(chosen, "Newer words.");
    await fs.writeFile(path.join(path.dirname(current), `${legacySessionKey(chosen)}.json`), older);
    expect(await sessionNamesNewestFirst(chosen)).toHaveLength(2);

    const { documentId } = await openScratchpad("New words.");
    const token = await saveAt(chosen, documentId);
    const saved = (await ask(openCopy, { token, filePath: chosen })).body.data as SavedCopy;
    expect(extractText(getOrCreateDocument(saved.documentId as string))).toBe("New words.");
    const kept = await listDocBackups(chosen, resolveAppDataDir());
    const texts = kept.map((k) =>
      fsSync.readFileSync(
        docBackupSnapshotPath(chosen, resolveAppDataDir(), k.name) as string,
        "utf8",
      ),
    );
    expect(texts.join()).toContain("Old words.");
    expect(texts.join()).toContain("Newer words.");
  });

  it("is the only file whose name is cleared, once, and however long the save took", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { documentId } = await openScratchpad("New words.");
    const chosen = path.join(dir, "mine.pmd");
    const token = await saveAt(chosen, documentId);
    const drop = [...timers.mock.calls]
      .reverse()
      .find(([, ms]) => ms && Math.abs(ms - COPY_KEPT_MS) < 1000);
    (drop?.[0] as () => void)();

    const other = path.join(dir, "other.pmd");
    await fs.writeFile(other, `${await fs.readFile(chosen, "utf8")}\n`);
    for (const at of [other, chosen]) {
      await setCommentChoice(at, { answer: "in", name: "Me" });
      await leaveEdits(at);
    }
    const untouched = async (at: string) => {
      expect(commentChoice(at)).toBeDefined();
      expect(await loadSession(at)).toMatchObject({ dirty: true });
    };
    expect((await ask(openCopy, { token: "other", filePath: chosen })).body).toMatchObject({
      reason: "gone",
    });
    await untouched(chosen);
    for (const filePath of [other, path.join(dir, "none.pmd")]) {
      expect((await ask(openCopy, { token, filePath })).body.data).toMatchObject({
        documentId: null,
      });
    }
    await untouched(other);

    // A link is judged by what it leads to.
    if (process.platform !== "win32") {
      const text = path.join(dir, "text.txt");
      await fs.copyFile(chosen, text);
      const link = path.join(dir, "link.pmd");
      await fs.symlink(text, link);
      expect((await ask(openCopy, { token, filePath: link })).body.data).toMatchObject({
        documentId: null,
      });
    }

    expect((await ask(openCopy, { token, filePath: chosen })).body.data).toMatchObject({
      documentId: expect.any(String),
    });
    expect((await ask(openCopy, { token, filePath: chosen })).body).toMatchObject({
      reason: "gone",
    });
  });

  it("is not opened while a tab still holds the file that was there", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { documentId } = await openScratchpad("New words.");
    const chosen = path.join(dir, "mine.pmd");
    const token = await saveAt(chosen, documentId);
    await openFromDisk(chosen);
    expect((await ask(openCopy, { token, filePath: chosen })).body.data).toEqual({
      fileName: "mine.pmd",
      documentId: null,
    });
  });

  it("does not take on the notes of another file with the same words", async () => {
    const { documentId } = await openScratchpad("Loose words.");
    const chosen = path.join(dir, "mine.pmd");
    const token = await saveAt(chosen, documentId);
    // Only now, or the scratchpad would have found them; and words no other test leaves behind,
    // since two files with the same ones are never guessed between.
    await leaveComments("gone.pmd", "Loose words.");
    const saved = (await ask(openCopy, { token, filePath: chosen })).body.data as SavedCopy;
    expect(notes(saved.documentId as string)).toBe(0);
  });

  it("is not opened while that answer can't be taken away", async () => {
    const chosen = path.join(dir, "mine.pmd");
    await setCommentChoice(chosen, { answer: "in", name: "Me" });
    const { documentId } = await openScratchpad("Text.");
    const token = await saveAt(chosen, documentId);
    // Only that answer's file: the new scratchpad's own save may come first.
    const rename = fs.rename;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith(PMD_COMMENTS_FILE_NAME)) {
        throw Object.assign(new Error("no"), { code: "EIO" });
      }
      return rename(from, to);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const answer = await ask(openCopy, { token, filePath: chosen });
    expect(answer.body.data).toEqual({ fileName: "mine.pmd", documentId: null });
    expect(warn.mock.calls.join()).not.toContain(dir);
    expect([...getOpenDocs().values()].map((d) => d.filePath)).not.toContain(chosen);
  });

  it("is never looked for on a share", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { token } = await prepared((await openScratchpad("Text.")).documentId);
    await textOf(token);
    const looks = [
      vi.spyOn(fs, "lstat"),
      vi.spyOn(fs, "stat"),
      vi.spyOn(fsSync, "realpathSync"),
      vi.spyOn(fsSync, "lstatSync"),
    ];
    for (const filePath of ["\\\\host\\share\\a.pmd", "//host/share/a.pmd"]) {
      const answer = await ask(openCopy, { token, filePath });
      expect(answer.body.data).toMatchObject({ documentId: null });
    }
    const looked = looks.flatMap((look) => look.mock.calls.map(([p]) => String(p)));
    expect(looked.filter((p) => p.includes("share"))).toEqual([]);
  });
});

describe("what it refuses", () => {
  it("anything but Tandem's own window", async () => {
    const id = await open("a.md", "Text.");
    const elsewhere = [prepare, save, text, openCopy].map((h) => [h, "http://localhost:5173"]);
    for (const [handler, origin] of [...elsewhere, [makePmdCopyHandler(undefined), OWN]]) {
      const answer = await ask(handler as Handler, choices(id), origin as string);
      expect(answer).toMatchObject({ status: 403, body: { code: "OWN_WINDOW_ONLY" } });
    }
  });

  it("a document that isn't Markdown, and a body that isn't one of its own", async () => {
    const md = await open("a.md", "Text.");
    const txt = await open("b.txt", "Text.");
    const bad = [
      undefined,
      choices(txt),
      choices("none"),
      choices(md, { pageSize: "a5" }),
      choices(md, { pictures: "yes" }),
      choices(md, { sv: 1 }),
      choices(md, { sv: "////" }),
    ];
    for (const body of bad) {
      expect((await ask(prepare, body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const handler of [save, text, openCopy]) {
      expect((await ask(handler, undefined)).status).toBe(400);
    }
    expect((await ask(openCopy, { token: "t", filePath: path.join(dir, "a.md") })).status).toBe(
      400,
    );
  });

  it("to copy before the last keystroke has arrived", async () => {
    const id = await open("a.md", "Text.");
    const ahead = new Y.Doc();
    Y.applyUpdate(ahead, Y.encodeStateAsUpdate(getOrCreateDocument(id)));
    ahead.getMap("m").set("k", 1);
    const theirs = Buffer.from(Y.encodeStateVector(ahead)).toString("base64url");
    const answer = await ask(prepare, choices(id, { sv: theirs }));
    expect(answer).toMatchObject({ status: 200, body: { behind: true } });
  });
});
