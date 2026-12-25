import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

/**
 * #2361: scratchpads open at quit come back, closed ones don't, and what was
 * typed reaches the session file within seconds. A "restart" here drops every
 * in-memory room and runs the startup restore over the same session directory.
 */

vi.mock("../../src/server/platform", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const cryptoMod = await import("node:crypto");
  return {
    ...original,
    SESSION_DIR: pathMod.join(osMod.tmpdir(), `tandem-test-scratchpads-${cryptoMod.randomUUID()}`),
  };
});

vi.mock("../../src/server/file-watcher", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  unwatchFile: vi.fn(),
}));

const store = vi.hoisted(() => ({ readOnly: false }));
vi.mock(import("../../src/server/annotations/store.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  isStoreReadOnly: () => store.readOnly,
}));

const limit = vi.hoisted(() => ({ bytes: Number.POSITIVE_INFINITY }));
vi.mock(import("../../src/server/yjs/provider.js"), async (importOriginal) => {
  const original = await importOriginal();
  return Object.defineProperty({ ...original }, "MAX_DOCUMENT_STATE_BYTES", {
    get: () => Math.min(limit.bytes, original.MAX_DOCUMENT_STATE_BYTES),
    enumerable: true,
  });
});

import {
  resetThreadFieldsTrustForTests,
  threadFieldsTrustedForDoc,
} from "../../src/server/annotations/thread-answers-trust.js";
import { setChatClientWritesUndone } from "../../src/server/chat-client-writes.js";
import { openFromUpload, openScratchpad } from "../../src/server/documents/open.js";
import { removeDoc } from "../../src/server/documents/registry-testing.js";
import { saveChangedScratchpads } from "../../src/server/documents/scratchpad-saves.js";
import { type PreviousTabs, readPreviousTabs } from "../../src/server/documents/tab-order.js";
import {
  closeDocumentById,
  getActiveDocId,
  getOpenDocs,
  restoreOpenDocuments,
  saveCurrentSession,
  saveDocumentAsToDisk,
} from "../../src/server/mcp/document-service.js";
import { getBuffer } from "../../src/server/notifications.js";
import { SESSION_DIR } from "../../src/server/platform.js";
import {
  clearAllSessions,
  listSessionFilePaths,
  listSessionsMetadata,
  saveSession,
  sessionKey,
  stopAutoSave,
} from "../../src/server/session/manager.js";
import { cleanupSessions } from "../../src/server/session/session-sweep.js";
import { clearStartupNotices, getStartupNotices } from "../../src/server/startup-notices.js";
import { getOrCreateDocument, removeDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withBrowser, withMcp } from "../../src/shared/origins.js";

const DAY = 24 * 60 * 60_000;

function dropRooms(): void {
  for (const id of [...getOpenDocs().keys()]) {
    removeDoc(id);
    removeDocument(id);
  }
}

/** Quit cleanly, then start again. */
async function restart(previousTabs: PreviousTabs | null = null): Promise<number> {
  stopAutoSave();
  await saveCurrentSession();
  return crashAndStart(previousTabs);
}

/** Start again without any save: only what is already on disk survives. */
async function crashAndStart(previousTabs: PreviousTabs | null = null): Promise<number> {
  stopAutoSave();
  dropRooms();
  return restoreOpenDocuments(previousTabs);
}

function type(id: string, text: string): void {
  const doc = getOrCreateDocument(id);
  const paragraph = new Y.XmlElement("paragraph");
  withBrowser(doc, () => {
    const fragment = doc.getXmlFragment("default");
    fragment.insert(fragment.length, [paragraph]);
    paragraph.insert(0, [new Y.XmlText(text)]);
  });
}

const bodyOf = (id: string) => getOrCreateDocument(id).getXmlFragment("default").toString();
const sessionFile = (filePath: string) => path.join(SESSION_DIR, `${sessionKey(filePath)}.json`);
const pathOf = (id: string) => getOpenDocs().get(id)?.filePath as string;

async function patchSession(filePath: string, patch: Record<string, unknown>): Promise<void> {
  const file = sessionFile(filePath);
  const data = JSON.parse(await fs.readFile(file, "utf-8"));
  await fs.writeFile(file, JSON.stringify({ ...data, ...patch }));
}

beforeEach(async () => {
  store.readOnly = false;
  limit.bytes = Number.POSITIVE_INFINITY;
  clearStartupNotices();
  await fs.mkdir(SESSION_DIR, { recursive: true });
});

afterEach(async () => {
  vi.useRealTimers();
  setChatClientWritesUndone(undefined);
  resetThreadFieldsTrustForTests();
  stopAutoSave();
  dropRooms();
  await fs.rm(SESSION_DIR, { recursive: true, force: true });
});

describe("restoring scratchpads", () => {
  it("brings every open one back with its text, marks, notes and id", async () => {
    const [a, b, empty] = [
      await openScratchpad("# Plan\n\nfirst **bold** words"),
      await openScratchpad("second"),
      await openScratchpad(),
    ].map((r) => r.documentId);
    const note = { id: "n1", author: "user", type: "comment", content: "hm", status: "pending" };
    withMcp(getOrCreateDocument(a), () =>
      getOrCreateDocument(a).getMap(Y_MAP_ANNOTATIONS).set("n1", note),
    );
    const before = bodyOf(a);

    // An order that is neither the save order nor its reverse.
    const tabs = [b, a, empty].map((id) => ({ id, filePath: getOpenDocs().get(id)?.filePath }));
    expect(await restart(readPreviousTabs(tabs, b))).toBe(3);

    expect([...getOpenDocs().keys()]).toEqual([b, a, empty]);
    expect(getActiveDocId()).toBe(b);
    expect(bodyOf(a)).toBe(before);
    expect(before).toContain("bold");
    expect(getOrCreateDocument(a).getMap(Y_MAP_ANNOTATIONS).get("n1")).toMatchObject(note);
    expect(getOpenDocs().get(a)).toMatchObject({ source: "upload", readOnly: false, format: "md" });
    expect(getStartupNotices()).toEqual([]);
  });

  it("does not bring back a closed one, or an upload", async () => {
    const kept = await openScratchpad("kept");
    const closed = await openScratchpad("closed");
    const upload = await openFromUpload("notes.md", "an upload");
    await saveCurrentSession();
    await closeDocumentById(closed.documentId);

    expect(await restart()).toBe(1);
    expect([...getOpenDocs().keys()]).toEqual([kept.documentId]);
    expect(getOpenDocs().has(upload.documentId)).toBe(false);
  });

  it("keeps a closed one closed when a save was still running", async () => {
    const pad = await openScratchpad("typed");
    const filePath = pathOf(pad.documentId);
    // Both orders: the write queued before the close, and the save that has not
    // reached its write when the close happens.
    const saves = [saveChangedScratchpads(), saveCurrentSession()];
    await closeDocumentById(pad.documentId);
    await Promise.all(saves);

    await expect(fs.stat(sessionFile(filePath))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await crashAndStart()).toBe(0);
  });

  it("reopens a saved-as scratchpad once, as its file", async () => {
    const pad = await openScratchpad("becoming a file");
    const target = path.join(SESSION_DIR, "..", `tandem-saved-as-${process.pid}.md`);
    try {
      await saveCurrentSession();
      const result = await saveDocumentAsToDisk(pad.documentId, target, "md");
      expect(result.status).toBe("saved");
      expect(await restart()).toBe(1);
      expect([...getOpenDocs().values()].map((d) => d.source)).toEqual(["file"]);
    } finally {
      await fs.rm(target, { force: true });
    }
  });

  it("applies the window to an older version's leftovers only", async () => {
    const recent = await openScratchpad("open now");
    const marked = await openScratchpad("open when it stopped");
    const leftover = await openScratchpad("forgotten");
    const paths = [marked, leftover].map((r) => pathOf(r.documentId));
    await saveCurrentSession();
    const old = Date.now() - 20 * DAY;
    await patchSession(paths[0], { lastAccessed: old });
    await patchSession(paths[1], { lastAccessed: old, openAtSave: undefined, dirty: true });

    expect(await crashAndStart()).toBe(2);
    expect(getOpenDocs().has(recent.documentId)).toBe(true);
    expect(getOpenDocs().has(marked.documentId)).toBe(true);
    // Not reopened, and not deleted either.
    await expect(fs.stat(sessionFile(paths[1]))).resolves.toBeTruthy();
  });

  it("never lets a scratchpad's newer save push a document out of the window", async () => {
    const file = path.join(SESSION_DIR, "..", `tandem-window-${process.pid}.md`);
    await fs.writeFile(file, "# doc\n");
    try {
      const doc = new Y.Doc();
      doc.getText("x").insert(0, "x");
      await saveSession(file, "md", doc);
      await patchSession(file, { lastAccessed: Date.now() - DAY });
      await openScratchpad("fresh");
      await saveChangedScratchpads();
      expect(await crashAndStart()).toBe(2);
    } finally {
      await fs.rm(file, { force: true });
    }
  });

  it("opens only names it wrote, whatever is stored inside", async () => {
    const pad = await openScratchpad("mine");
    await saveCurrentSession();
    const raw = JSON.parse(await fs.readFile(sessionFile(pathOf(pad.documentId)), "utf-8"));
    await patchSession(pathOf(pad.documentId), { filePath: "/etc/passwd", readOnly: true });
    const uuid = "11111111-1111-4111-8111-111111111111";
    for (const name of [
      `upload://scratchpad/${uuid}/../../x.md`,
      `upload://scratchpad/${uuid}/Other.md`,
      `upload://other/${uuid}/Scratchpad.md`,
    ]) {
      await fs.writeFile(
        path.join(SESSION_DIR, `${encodeURIComponent(name)}.json`),
        JSON.stringify(raw),
      );
    }

    expect(await crashAndStart()).toBe(1);
    expect(getOpenDocs().get(pad.documentId)).toMatchObject({
      filePath: pad.filePath,
      readOnly: false,
    });
  });

  it("sets a corrupt one aside, opens the rest, and says so once", async () => {
    const good = await openScratchpad("good");
    const corrupt = await openScratchpad("corrupt state");
    const garbled = await openScratchpad("not json");
    const [, corruptPath, garbledPath] = [good, corrupt, garbled].map((r) => pathOf(r.documentId));
    await saveCurrentSession();
    await patchSession(corruptPath, { ydocState: "/////w==" });
    await fs.writeFile(sessionFile(garbledPath), "{");

    expect(await crashAndStart()).toBe(1);
    // There is no file it could have been "Recovered … from disk" out of.
    expect(
      getBuffer()
        .map((n) => n.message)
        .join(),
    ).not.toContain("from disk");
    expect([...getOpenDocs().keys()]).toEqual([good.documentId]);
    const names = await fs.readdir(SESSION_DIR);
    expect(names.filter((n) => n.includes(".corrupt."))).toHaveLength(2);
    expect(getStartupNotices().map((n) => n.message)).toEqual([
      "2 scratchpads from last time could not be reopened. Their saved data is still in Tandem's sessions folder.",
    ]);
  });

  it("outlives the 30-day clean-up while open, but not once left behind by an older build", async () => {
    const open = pathOf((await openScratchpad("still open")).documentId);
    const old = pathOf((await openScratchpad("left behind")).documentId);
    await saveCurrentSession();
    await patchSession(old, { openAtSave: undefined });
    const longAgo = new Date(Date.now() - 31 * DAY);
    for (const p of [open, old]) await fs.utimes(sessionFile(p), longAgo, longAgo);

    expect(await cleanupSessions()).toBe(1);
    await expect(fs.stat(sessionFile(open))).resolves.toBeTruthy();
    await expect(fs.stat(sessionFile(old))).rejects.toThrow();
  });

  it("reopens one whose editing history is over the sync limit, without the history", async () => {
    const pad = await openScratchpad("kept text");
    const doc = getOrCreateDocument(pad.documentId);
    const scratch = doc.getXmlFragment("default");
    // One client id per edit, so that neither Yjs's merging nor its garbage
    // collection can shrink the history.
    for (let i = 0; i < 400; i++) {
      doc.clientID = 1_000 + i;
      type(pad.documentId, "gone");
      withBrowser(doc, () => scratch.delete(1, 1));
    }
    withBrowser(doc, () =>
      doc.getMap(Y_MAP_ANNOTATIONS).set("n1", {
        id: "n1",
        type: "note",
        author: "user",
        content: "mine",
        status: "pending",
        timestamp: 1,
        range: { from: 0, to: 4 },
      }),
    );
    await saveCurrentSession();
    limit.bytes = 3_000;
    expect(Y.encodeStateAsUpdate(doc).byteLength).toBeGreaterThan(limit.bytes);

    expect(await crashAndStart()).toBe(1);
    expect(bodyOf(pad.documentId)).toBe("<paragraph>kept text</paragraph>");
    expect(getOrCreateDocument(pad.documentId).getMap(Y_MAP_ANNOTATIONS).size).toBe(1);
  });

  it("leaves them alone, with a notice, when another Tandem holds the store", async () => {
    const pad = await openScratchpad("in the other window");
    const filePath = pathOf(pad.documentId);
    await saveCurrentSession();
    store.readOnly = true;

    expect(await crashAndStart()).toBe(0);
    expect(getStartupNotices()).toHaveLength(1);
    await expect(fs.stat(sessionFile(filePath))).resolves.toBeTruthy();
  });

  it("stays out of Recent sessions and Clear all", async () => {
    const pad = await openScratchpad("private");
    await saveCurrentSession();
    expect(await listSessionFilePaths()).toEqual([]);
    expect(await listSessionsMetadata()).toEqual([]);
    expect(await clearAllSessions()).toBe(0);
    await expect(fs.stat(sessionFile(pathOf(pad.documentId)))).resolves.toBeTruthy();
  });

  it("keeps the server's own reply fields across a restart with ownership on", async () => {
    setChatClientWritesUndone(() => true);
    const { documentId } = await openScratchpad("thread");
    const row = { id: "r1", annotationId: "n1", author: "claude", text: "done", answers: ["n1"] };
    withMcp(getOrCreateDocument(documentId), () =>
      getOrCreateDocument(documentId).getMap(Y_MAP_ANNOTATION_REPLIES).set("r1", row),
    );
    expect(threadFieldsTrustedForDoc(getOrCreateDocument(documentId), undefined)).toBe(true);

    await restart();

    const doc = getOrCreateDocument(documentId);
    expect(doc.getMap(Y_MAP_ANNOTATION_REPLIES).get("r1")).toMatchObject({ answers: ["n1"] });
    // What the attach-time sweep asks: untrusted, it would strip `answers`.
    expect(threadFieldsTrustedForDoc(doc, undefined)).toBe(true);
  });

  it("does not trust reply fields from a file no ownership build marked", async () => {
    const { documentId } = await openScratchpad("thread");
    const row = { id: "r1", annotationId: "n1", author: "claude", text: "x", answers: ["n1"] };
    withBrowser(getOrCreateDocument(documentId), () =>
      getOrCreateDocument(documentId).getMap(Y_MAP_ANNOTATION_REPLIES).set("r1", row),
    );
    await saveCurrentSession();
    setChatClientWritesUndone(() => true);
    await crashAndStart();
    expect(
      getOrCreateDocument(documentId).getMap(Y_MAP_ANNOTATION_REPLIES).get("r1"),
    ).not.toHaveProperty("answers");
  });
});

describe("saving scratchpads", () => {
  const savedAt = async (id: string) =>
    (JSON.parse(await fs.readFile(sessionFile(pathOf(id)), "utf-8")) as { lastAccessed: number })
      .lastAccessed;

  it("saves a change without the minute pass, and only a change", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { documentId } = await openScratchpad();
    await saveChangedScratchpads();
    const first = await savedAt(documentId);

    vi.advanceTimersByTime(5_000);
    await saveChangedScratchpads();
    expect(await savedAt(documentId)).toBe(first);

    type(documentId, "typed just before a crash");
    await saveChangedScratchpads();
    expect(await savedAt(documentId)).toBeGreaterThan(first);
    vi.useRealTimers();

    await crashAndStart();
    expect(bodyOf(documentId)).toContain("typed just before a crash");
  });

  it("saves a note or a reply made with no typing", async () => {
    // A save is followed by a short rest; the clock moves past it each time.
    vi.useFakeTimers({ toFake: ["Date"] });
    const { documentId } = await openScratchpad("text");
    await saveChangedScratchpads();
    for (const key of [Y_MAP_ANNOTATIONS, Y_MAP_ANNOTATION_REPLIES]) {
      withBrowser(getOrCreateDocument(documentId), () =>
        getOrCreateDocument(documentId).getMap(key).set("k", { id: "k", text: key }),
      );
      vi.advanceTimersByTime(5_000);
      await saveChangedScratchpads();
    }
    await crashAndStart();
    const doc = getOrCreateDocument(documentId);
    expect(doc.getMap(Y_MAP_ANNOTATIONS).has("k")).toBe(true);
    expect(doc.getMap(Y_MAP_ANNOTATION_REPLIES).has("k")).toBe(true);
  });

  it("leaves files to the minute pass", async () => {
    await openFromUpload("notes.md", "upload");
    await saveChangedScratchpads();
    expect(await fs.readdir(SESSION_DIR)).toEqual([]);
  });
});
