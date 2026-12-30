/**
 * `POST /api/pmd/copy` and `/api/pmd/copy/save`: a `.md` file on disk to a new
 * `.pmd` beside it, for Tandem's own window. The real worker, writer, and open
 * path run; only the file watcher is left out.
 */

import { EventEmitter } from "node:events";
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

import { docHash } from "../../src/server/annotations/doc-hash.js";
import { setCommentChoice } from "../../src/server/annotations/pmd-comment-store.js";
import { envelopePath } from "../../src/server/annotations/store.js";
import { openFromDisk, openScratchpad } from "../../src/server/documents/open.js";
import { getOpenDocs } from "../../src/server/documents/registry.js";
import { addDoc } from "../../src/server/documents/registry-testing.js";
import { parseContainer } from "../../src/server/file-io/pmd/container.js";
import { shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import { closeDocumentById } from "../../src/server/mcp/document-service.js";
import { COPY_KEPT_MS } from "../../src/server/mcp/pmd-copy.js";
import {
  makePmdCopyHandler,
  makePmdCopySaveHandler,
} from "../../src/server/mcp/routes/pmd-copy.js";
import { createOwnWindowPolicy } from "../../src/server/models/own-window.js";
import { SESSION_DIR } from "../../src/server/platform.js";
import { anchoredRange } from "../../src/server/positions.js";
import { saveSession } from "../../src/server/session/manager.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withBrowser } from "../../src/shared/origins.js";
import type { PreparedCopy } from "../../src/shared/pmd/copy.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const OWN = "http://127.0.0.1:3479";
const policy = createOwnWindowPolicy({
  getBound: () => ({ address: "127.0.0.1", port: 3479 }),
  desktop: false,
});
const prepare = makePmdCopyHandler(policy);
const save = makePmdCopySaveHandler(policy);
type Handler = typeof prepare;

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
  const done = handler(req as unknown as Request, res as unknown as Response).then(() => ({
    status: res.statusCode,
    body: res.body as { data?: unknown; error?: string; reason?: string; behind?: true },
    headers: res.headers,
  }));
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
      report: {
        title: "The plan",
        changes: { footnote: 1, "link-file": 1 },
        properties: ["status"],
        pictures: { packed: 1, left: [{ url: "secret-gone.png", reason: "missing" }] },
      },
      included: [{ url: "secret-photo.jpg", bytes: expect.any(Number) }],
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

describe("one copy at a time", () => {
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
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await ask(save, { token: copy.token })).status).toBe(500);
    expect(rename).toHaveBeenCalled();
    expect(await names()).toEqual([]);
    expect((await ask(save, { token: copy.token })).status).toBe(200);
    expect(await names()).toEqual(["a.pmd"]);
  });
});

describe("what it refuses", () => {
  it("anything but Tandem's own window", async () => {
    const id = await open("a.md", "Text.");
    for (const handler of [prepare, save, makePmdCopyHandler(undefined)]) {
      const origin = handler === prepare || handler === save ? "http://localhost:5173" : OWN;
      const answer = await ask(handler, choices(id), origin);
      expect(answer).toMatchObject({ status: 403, body: { code: "OWN_WINDOW_ONLY" } });
    }
  });

  it("a document that isn't a .md file on disk, and a body that isn't one of its own", async () => {
    const md = await open("a.md", "Text.");
    const txt = await open("b.txt", "Text.");
    const { documentId: pad } = await openScratchpad("Text.");
    const bad = [
      undefined,
      choices(txt),
      choices(pad),
      choices("none"),
      choices(md, { pageSize: "a5" }),
      choices(md, { pictures: "yes" }),
      choices(md, { sv: 1 }),
      choices(md, { sv: "////" }),
    ];
    for (const body of bad) {
      expect((await ask(prepare, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await ask(save, undefined)).status).toBe(400);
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
