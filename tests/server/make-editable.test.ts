/**
 * "Make editable" and "Edit a copy" (#1590): the one way a read-only document
 * stops being one, and the proof that nothing else does it.
 */

import fsSync from "fs";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(
    osMod.tmpdir(),
    `tandem-test-make-editable-${cryptoMod.randomUUID()}`,
  );
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});

vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
}));

import type { Request, Response } from "express";
import { readPendingConflict } from "../../src/server/documents/conflict.js";
import {
  isDirty,
  markDirty,
  resetForTesting as resetDirtyState,
} from "../../src/server/documents/dirty.js";
import { _setInstallRootForTests, editableTier } from "../../src/server/documents/editable-tier.js";
import { openFromDisk, openFromUpload } from "../../src/server/documents/open.js";
import { getActiveDocEpoch, getOpenDocs } from "../../src/server/documents/registry.js";
import { extractText } from "../../src/server/mcp/document.js";
import { autoSaveAllToDisk, closeDocumentById } from "../../src/server/mcp/document-service.js";
import { makeMakeEditableHandler } from "../../src/server/mcp/routes/make-editable.js";
import { createOwnWindowPolicy } from "../../src/server/models/own-window.js";
import { getBuffer, resetForTesting as resetNotices } from "../../src/server/notifications.js";
import { loadSession } from "../../src/server/session/manager.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  Y_MAP_DOCUMENT_META,
  Y_MAP_OPEN_DOCUMENTS,
  Y_MAP_READ_ONLY,
  Y_MAP_SAVED_AT_VERSION,
} from "../../src/shared/constants.js";
import { withBrowser } from "../../src/shared/origins.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { clearOpenDocs } from "../helpers/doc-service.js";
import { makeRes } from "../helpers/route-recorder.js";

const OWN = "http://127.0.0.1:4999";
const policy = createOwnWindowPolicy({
  getBound: () => ({ address: "127.0.0.1", port: 4999 }),
  desktop: false,
});

let tmpDir = "";

async function call(
  body: unknown,
  opts: { origin?: string; peer?: string; policy?: typeof policy | null } = {},
) {
  const res = makeRes();
  await makeMakeEditableHandler(opts.policy === null ? undefined : policy)(
    {
      body,
      headers: opts.origin === "" ? {} : { origin: opts.origin ?? OWN },
      socket: { remoteAddress: opts.peer ?? "127.0.0.1" },
    } as unknown as Request,
    res as unknown as Response,
  );
  return res;
}

async function openReadOnly(name = "notes.md", text = "# Notes\n\nBody.\n") {
  const filePath = path.join(tmpDir, name);
  await fs.writeFile(filePath, text);
  const { documentId } = await openFromDisk(filePath, { readOnly: true });
  return { id: documentId, filePath };
}

const metaOf = (id: string) => getOrCreateDocument(id).getMap(Y_MAP_DOCUMENT_META);
const published = (id: string) =>
  (
    getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_OPEN_DOCUMENTS) as Array<
      Record<string, unknown>
    >
  ).find((d) => d.id === id);

beforeEach(async () => {
  clearOpenDocs();
  resetDirtyState();
  resetNotices();
  _setInstallRootForTests(null);
  tmpDir = fsSync.realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-editable-")));
});

afterEach(async () => {
  clearOpenDocs();
  _setInstallRootForTests("unread");
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

afterAll(async () => {
  await teardownFileAppDataDir();
});

describe("a file of the user's own", () => {
  it("becomes editable in place, stays so in the session, and its edits are saved", async () => {
    const { id, filePath } = await openReadOnly();
    const other = await openFromDisk(await writeOther());
    const entry = getOpenDocs().get(id);
    const epoch = getActiveDocEpoch();
    expect(published(id)).toMatchObject({ readOnly: true, editable: "in-place" });

    const res = await call({ documentId: id });

    expect(res._body).toEqual({ data: { how: "in-place", documentId: id } });
    expect(getOpenDocs().get(id)).toBe(entry); // Same object: see `allowEditing`.
    expect(entry?.readOnly).toBe(false);
    expect(metaOf(id).get(Y_MAP_READ_ONLY)).toBe(false);
    expect(published(id)).toMatchObject({ readOnly: false });
    expect(published(id)).not.toHaveProperty("editable");
    expect(getActiveDocEpoch()).toBe(epoch); // The other tab keeps the focus.
    expect(published(other.documentId)).toBeDefined();
    const session = await loadSession(filePath);
    expect(session).not.toBeNull();
    expect(session).not.toHaveProperty("readOnly");

    const doc = getOrCreateDocument(id);
    withBrowser(doc, () => {
      const p = new Y.XmlElement("paragraph");
      doc.getXmlFragment("default").push([p]);
      p.insert(0, [new Y.XmlText("typed")]);
    });
    await autoSaveAllToDisk();
    expect(await fs.readFile(filePath, "utf-8")).toBe("# Notes\n\nBody.\n\ntyped\n");
  });

  it("is a no-op the second time", async () => {
    const { id } = await openReadOnly();
    await call({ documentId: id });
    resetNotices();
    expect((await call({ documentId: id }))._status).toBe(200);
    expect(getBuffer()).toEqual([]);
  });

  it("with leftover unsaved edits asks before autosave can write them", async () => {
    const { id, filePath } = await openReadOnly();
    markDirty(id);
    await fs.writeFile(filePath, "changed by another program\n");
    await fs.utimes(filePath, new Date(), new Date(Date.now() + 5_000));

    await call({ documentId: id });

    expect(readPendingConflict(getOrCreateDocument(id))).toMatchObject({ diskChanged: true });
    await autoSaveAllToDisk();
    expect(await fs.readFile(filePath, "utf-8")).toBe("changed by another program\n");
  });

  it("does not blame another program for a time within the save guard's tolerance", async () => {
    const { id, filePath } = await openReadOnly();
    markDirty(id);
    const savedAt = metaOf(id).get(Y_MAP_SAVED_AT_VERSION) as number;
    await fs.utimes(filePath, new Date(), new Date(savedAt + 500));
    await call({ documentId: id });
    expect(readPendingConflict(getOrCreateDocument(id))).toMatchObject({ diskChanged: false });
  });
});

async function writeOther(): Promise<string> {
  const p = path.join(tmpDir, "other.md");
  await fs.writeFile(p, "Other.\n");
  return p;
}

describe("a file that came with Tandem, or an upload", () => {
  it("opens an editable copy and leaves the shipped file read-only", async () => {
    _setInstallRootForTests(tmpDir);
    const { id, filePath } = await openReadOnly("CHANGELOG.md", "# Changelog\n\n- One\n");
    expect(published(id)).toMatchObject({ editable: "copy" });

    const { data } = (await call({ documentId: id }))._body as {
      data: { how: string; documentId: string };
    };

    expect(data.how).toBe("copy");
    expect(data.documentId).not.toBe(id);
    expect(getOpenDocs().get(data.documentId)).toMatchObject({ readOnly: false, source: "upload" });
    expect(extractText(getOrCreateDocument(data.documentId))).toContain("Changelog");
    expect(getOpenDocs().get(id)?.readOnly).toBe(true);
    expect(isDirty(id)).toBe(false);
    expect(await fs.readFile(filePath, "utf-8")).toBe("# Changelog\n\n- One\n");
    expect(getBuffer().at(-1)?.message).toContain("copy of CHANGELOG.md");
  });

  it("does the same for an uploaded Markdown file", async () => {
    const { documentId } = await openFromUpload("dropped.md", "Dropped.\n");
    const res = await call({ documentId });
    expect(res._body).toMatchObject({ data: { how: "copy" } });
    expect(getOpenDocs().get(documentId)?.readOnly).toBe(true);
  });
});

describe("editableTier", () => {
  const doc = (over: object) => ({
    filePath: path.join(tmpDir, "app", "a.md"),
    format: "md",
    readOnly: true,
    source: "file" as const,
    ...over,
  });

  it.each([
    ["editable already", { readOnly: false }, null, undefined],
    ["html has no save path", { format: "html" }, null, undefined],
    ["own file", {}, null, "in-place"],
    ["own text file", { format: "txt" }, null, "in-place"],
    ["shipped licence text", { format: "txt" }, "app", undefined],
    ["shipped", {}, "app", "copy"],
    ["a sibling folder sharing the prefix", {}, "ap", "in-place"],
    ["install folder unknown", {}, undefined, "copy"],
    ["upload", { source: "upload" as const }, null, "copy"],
  ])("%s", (_name, over, root, expected) => {
    _setInstallRootForTests(typeof root === "string" ? path.join(tmpDir, root) : root);
    expect(editableTier(doc(over))).toBe(expected);
  });

  it("counts a source checkout's own files as the user's", () => {
    _setInstallRootForTests("unread");
    const filePath = path.resolve(import.meta.dirname, "../../CHANGELOG.md");
    expect(editableTier(doc({ filePath }))).toBe("in-place");
  });
});

describe("who may ask", () => {
  it.each([
    ["another local port", { origin: "http://127.0.0.1:5000" }],
    ["the desktop origin off the desktop app", { origin: "http://tauri.localhost" }],
    ["no Origin", { origin: "" }],
    ["a server with no policy", { policy: null }],
    ["another machine", { peer: "192.168.1.9" }],
  ])("refuses %s", async (_name, opts) => {
    const { id } = await openReadOnly();
    expect((await call({ documentId: id }, opts))._status).toBe(403);
    expect(getOpenDocs().get(id)?.readOnly).toBe(true);
  });

  it("needs a JSON body naming an open document that can be edited", async () => {
    expect((await call(undefined))._status).toBe(400);
    expect((await call({ documentId: "not-open" }))._status).toBe(404);
    const { id } = await openReadOnly("page.html", "<p>Hi</p>");
    expect((await call({ documentId: id }))._status).toBe(400);
  });
});

describe("nothing else clears the flag while the document is open", () => {
  it.each([{}, { force: true }])("opening it again with %o keeps it read-only", async (opts) => {
    const { id, filePath } = await openReadOnly();
    const again = await openFromDisk(filePath, opts);
    expect(again.readOnly).toBe(true);
    expect(getOpenDocs().get(id)?.readOnly).toBe(true);
    expect(metaOf(id).get(Y_MAP_READ_ONLY)).toBe(true);
  });

  it("a file inside the installed app is read-only however it is opened, but not its sample", async () => {
    _setInstallRootForTests(tmpDir);
    const { id, filePath } = await openReadOnly("CHANGELOG.md");
    await closeDocumentById(id);
    expect((await openFromDisk(filePath)).readOnly).toBe(true);

    await fs.mkdir(path.join(tmpDir, "sample"));
    const welcome = path.join(tmpDir, "sample", "welcome.md");
    await fs.writeFile(welcome, "Welcome.\n");
    expect((await openFromDisk(welcome)).readOnly).toBe(false);

    // Only the install's own `sample/`, not any folder of that name.
    const inner = path.join(tmpDir, "skills", "sample");
    await fs.mkdir(inner, { recursive: true });
    await fs.writeFile(path.join(inner, "notes.md"), "Notes.\n");
    expect((await openFromDisk(path.join(inner, "notes.md"))).readOnly).toBe(true);

    _setInstallRootForTests(undefined); // Not found: must not lock the user's files.
    expect((await openFromDisk(await writeOther())).readOnly).toBe(false);
  });

  it("a reload running when the button is pressed does not lock it again", async () => {
    const { id, filePath } = await openReadOnly();
    const reload = openFromDisk(filePath, { force: true });
    await call({ documentId: id });
    expect((await reload).readOnly).toBe(false);
    expect(getOpenDocs().get(id)?.readOnly).toBe(false);
    expect(metaOf(id).get(Y_MAP_READ_ONLY)).toBe(false);
  });

  it("allowEditing has one caller", () => {
    const root = path.resolve(import.meta.dirname, "../../src");
    const callers = (fsSync.readdirSync(root, { recursive: true }) as string[])
      .filter((f) => /\.(ts|svelte)$/.test(f))
      .filter((f) => fsSync.readFileSync(path.join(root, f), "utf-8").includes("allowEditing"))
      .map((f) => f.replace(/\\/g, "/"))
      .sort();
    expect(callers).toEqual(["server/documents/make-editable.ts", "server/documents/registry.ts"]);
  });
});
