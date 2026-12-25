import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What a crash leaves behind. No clean shutdown runs here: a "crash" drops every
 * in-memory room, so only what `saveForCrash` wrote can come back.
 */

vi.mock("../../src/server/platform", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const cryptoMod = await import("node:crypto");
  return {
    ...original,
    SESSION_DIR: pathMod.join(osMod.tmpdir(), `tandem-test-crash-${cryptoMod.randomUUID()}`),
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

import { noteControlRestore, saveForCrash } from "../../src/server/documents/crash-saves.js";
import { openFromDisk, openScratchpad } from "../../src/server/documents/open.js";
import { activateDocument, openDocumentWhenReady } from "../../src/server/documents/registry.js";
import { removeDoc } from "../../src/server/documents/registry-testing.js";
import { saveChangedScratchpads } from "../../src/server/documents/scratchpad-saves.js";
import {
  closeDocumentById,
  getActiveDocId,
  getOpenDocs,
  restoreCtrlSession,
  restoreOpenDocuments,
} from "../../src/server/mcp/document-service.js";
import { readModeState } from "../../src/server/mode.js";
import { SESSION_DIR } from "../../src/server/platform.js";
import { sessionKey, stopAutoSave } from "../../src/server/session/manager.js";
import { markShuttingDown, resetShutdownStateForTests } from "../../src/server/shutdown-state.js";
import { getOrCreateDocument, removeDocument } from "../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  Y_MAP_CHAT,
  Y_MAP_MODE,
  Y_MAP_USER_AWARENESS,
} from "../../src/shared/constants.js";
import { withBrowser } from "../../src/shared/origins.js";

const ctrlFile = () => path.join(SESSION_DIR, `${encodeURIComponent(CTRL_ROOM)}.json`);
const sessionFile = (filePath: string) => path.join(SESSION_DIR, `${sessionKey(filePath)}.json`);
const exists = (file: string) =>
  fs.stat(file).then(
    () => true,
    () => false,
  );

function dropRooms(): void {
  for (const id of [...getOpenDocs().keys()]) {
    removeDoc(id);
    removeDocument(id);
  }
  removeDocument(CTRL_ROOM);
}

async function crashAndStart(): Promise<void> {
  stopAutoSave();
  dropRooms();
  await restoreOpenDocuments(await restoreCtrlSession());
}

/** Two passes with the settling time between them; the clock then runs on from there. */
async function settle(): Promise<void> {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  await saveForCrash();
  vi.advanceTimersByTime(10_000);
  await saveForCrash();
}

const openPaths = () => [...getOpenDocs().values()].map((d) => path.basename(d.filePath));

let dir: string;
async function open(name: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, `# ${name}\n`);
  return (await openFromDisk(filePath)).documentId;
}

beforeEach(async () => {
  store.readOnly = false;
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-crash-docs-")));
  await fs.mkdir(SESSION_DIR, { recursive: true });
});

afterEach(async () => {
  resetShutdownStateForTests();
  vi.useRealTimers();
  stopAutoSave();
  dropRooms();
  await fs.rm(SESSION_DIR, { recursive: true, force: true });
  await fs.rm(dir, { recursive: true, force: true });
});

describe("saveForCrash", () => {
  it("writes nothing once shutdown has begun", async () => {
    const id = await open("closing.md");
    await saveForCrash();
    markShuttingDown();
    await settle();
    expect(await exists(sessionFile(getOpenDocs().get(id)?.filePath as string))).toBe(false);
  });

  it("brings back a file opened seconds before a crash, the front tab and the chat", async () => {
    const first = await open("first.md");
    await open("second.md");
    activateDocument(first);
    withBrowser(getOrCreateDocument(CTRL_ROOM), () =>
      getOrCreateDocument(CTRL_ROOM)
        .getMap(Y_MAP_CHAT)
        .set("m1", { id: "m1", author: "user", text: "hello", timestamp: 1, read: false }),
    );
    await settle();

    await crashAndStart();
    expect(openPaths()).toEqual(["first.md", "second.md"]);
    expect(getActiveDocId()).toBe(first);
    expect(getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT).get("m1")).toMatchObject({
      text: "hello",
    });
  });

  it("keeps a scratchpad's place among the files", async () => {
    await open("first.md");
    await openScratchpad("notes");
    await open("last.md");
    await saveChangedScratchpads();
    await settle();
    const before = openPaths();
    await crashAndStart();
    expect(openPaths()).toEqual(before);
    expect(before).toEqual(["first.md", expect.stringContaining("cratchpad"), "last.md"]);
  });

  it("keeps a switch to Solo made just before a crash, but does not save for a selection", async () => {
    await open("a.md");
    await settle();
    await fs.rm(ctrlFile());
    const awareness = () => getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_USER_AWARENESS);
    withBrowser(getOrCreateDocument(CTRL_ROOM), () => awareness().set("selection", { from: 1 }));
    await settle();
    expect(await exists(ctrlFile())).toBe(false);

    withBrowser(getOrCreateDocument(CTRL_ROOM), () => awareness().set(Y_MAP_MODE, "solo"));
    await settle();
    await crashAndStart();
    expect(readModeState()).toBe("solo");
  });

  it("keeps yesterday's reopened files when a new one is opened just before a crash", async () => {
    const old = await open("old.md");
    await settle();
    const file = sessionFile(getOpenDocs().get(old)?.filePath as string);
    const data = JSON.parse(await fs.readFile(file, "utf-8"));
    const yesterday = Date.now() - 24 * 60 * 60_000;
    await fs.writeFile(file, JSON.stringify({ ...data, lastAccessed: yesterday }));

    await crashAndStart();
    await open("new.md");
    await settle();
    await crashAndStart();
    expect(openPaths()).toEqual(["old.md", "new.md"]);
  });

  it("writes a file's session once, and the tab list only when it changes", async () => {
    const id = await open("a.md");
    const session = sessionFile(getOpenDocs().get(id)?.filePath as string);
    await settle();
    await Promise.all([fs.rm(session), fs.rm(ctrlFile())]);
    await settle();
    expect([await exists(session), await exists(ctrlFile())]).toEqual([false, false]);

    await open("b.md");
    await settle();
    expect([await exists(session), await exists(ctrlFile())]).toEqual([false, true]);
  });

  it("reopens every tab when the crash came part way through a pass", async () => {
    const old = await open("old.md");
    await open("saved.md");
    await settle();
    const file = sessionFile(getOpenDocs().get(old)?.filePath as string);
    const data = JSON.parse(await fs.readFile(file, "utf-8"));
    await fs.writeFile(
      file,
      JSON.stringify({ ...data, lastAccessed: Date.now() - 24 * 60 * 60_000 }),
    );
    await crashAndStart();
    expect(openPaths()).toEqual(["old.md", "saved.md"]);
  });

  it("does not reopen a file whose opening crashed the server", async () => {
    await open("fine.md");
    await settle();
    await open("poison.md");
    await saveForCrash();
    await crashAndStart();
    expect(openPaths()).toEqual(["fine.md"]);
  });

  it("leaves tabs and chat that startup could not read alone", async () => {
    await fs.writeFile(ctrlFile(), "unread");
    await noteControlRestore(false);
    await open("a.md");
    await settle();
    expect(await fs.readFile(ctrlFile(), "utf-8")).toBe("unread");
    await fs.rm(ctrlFile());
    await noteControlRestore(false); // a first run
    await settle();
    expect(await exists(ctrlFile())).toBe(true);
  });

  it("does not bring back a file closed before the crash", async () => {
    const id = await open("a.md");
    await open("b.md");
    await settle();
    await closeDocumentById(id);
    await settle();
    await crashAndStart();
    expect(openPaths()).toEqual(["b.md"]);
  });

  it("writes no session for a document still being opened", async () => {
    const filePath = path.join(dir, "half.md");
    await openDocumentWhenReady(
      { id: "half", filePath, format: "md", readOnly: false, source: "file" },
      () => saveForCrash(),
    );
    expect(await exists(sessionFile(filePath))).toBe(false);
  });

  it("writes nothing while another Tandem holds the store", async () => {
    const id = await open("a.md");
    store.readOnly = true;
    await settle();
    const session = sessionFile(getOpenDocs().get(id)?.filePath as string);
    expect([await exists(session), await exists(ctrlFile())]).toEqual([false, false]);
  });
});
