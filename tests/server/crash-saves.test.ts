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

import {
  noteControlRestore,
  saveForCrash,
  startCrashSaves,
} from "../../src/server/documents/crash-saves.js";
import { openFromDisk, openScratchpad } from "../../src/server/documents/open.js";
import { activateDocument, openDocumentWhenReady } from "../../src/server/documents/registry.js";
import { removeDoc } from "../../src/server/documents/registry-testing.js";
import {
  mayReopen,
  quitDuringStartup,
  settleFailedRestore,
} from "../../src/server/documents/restore-failure.js";
import { saveChangedScratchpads } from "../../src/server/documents/scratchpad-saves.js";
import {
  closeDocumentById,
  getActiveDocId,
  getOpenDocs,
  restoreCtrlSession,
  restoreOpenDocuments,
  saveCurrentSession,
} from "../../src/server/mcp/document-service.js";
import { readModeState } from "../../src/server/mode.js";
import { SESSION_DIR } from "../../src/server/platform.js";
import {
  deleteSession,
  listSessionFilePaths,
  saveSession,
  sessionKey,
  stopAutoSave,
} from "../../src/server/session/manager.js";
import { markSettling } from "../../src/server/session/session-patch.js";
import {
  resetSettlingForTests,
  SETTLE_MS,
  settlingMark,
} from "../../src/server/session/settling.js";
import { markShuttingDown, resetShutdownStateForTests } from "../../src/server/shutdown-state.js";
import { clearStartupNotices, getStartupNotices } from "../../src/server/startup-notices.js";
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

async function crashAndStart(canTellUser = true): Promise<void> {
  stopAutoSave();
  dropRooms();
  resetSettlingForTests();
  clearStartupNotices();
  await restoreOpenDocuments(await restoreCtrlSession(), { canTellUser });
}

const settlingOf = async (filePath: string) =>
  JSON.parse(await fs.readFile(sessionFile(filePath), "utf-8")).settling;
const notices = () => getStartupNotices().map((n) => n.message);

/** Two passes with the settling time between them; the clock then runs on from there. */
async function settle(): Promise<void> {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  await saveForCrash();
  vi.advanceTimersByTime(10_000);
  await saveForCrash();
}

const openPaths = () => [...getOpenDocs().values()].map((d) => path.basename(d.filePath));

let dir: string;
let stopTimer: () => void = () => {};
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
  stopTimer();
  resetShutdownStateForTests();
  resetSettlingForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  stopAutoSave();
  dropRooms();
  await fs.rm(SESSION_DIR, { recursive: true, force: true });
  await fs.rm(dir, { recursive: true, force: true });
});

describe("saveForCrash", () => {
  it("writes nothing once shutdown has begun", async () => {
    const id = await open("closing.md");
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
    const written = await fs.readFile(session, "utf-8");
    await fs.rm(ctrlFile());
    await settle();
    expect(await fs.readFile(session, "utf-8")).toBe(written);
    expect(await exists(ctrlFile())).toBe(false);

    await open("b.md");
    await settle();
    expect(await fs.readFile(session, "utf-8")).toBe(written);
    expect(await exists(ctrlFile())).toBe(true);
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

  it("brings back a file whose session is weeks old, opened seconds before a crash", async () => {
    const filePath = path.join(dir, "old.md");
    const id = await open("old.md");
    await settle();
    const data = JSON.parse(await fs.readFile(sessionFile(filePath), "utf-8"));
    await closeDocumentById(id);
    const weeksAgo = Date.now() - 20 * 24 * 60 * 60_000;
    await fs.writeFile(sessionFile(filePath), JSON.stringify({ ...data, lastAccessed: weeksAgo }));
    await open("new.md");
    await settle();
    await open("old.md");
    await saveForCrash();
    await crashAndStart();
    expect(openPaths().sort()).toEqual(["new.md", "old.md"]);
  });

  describe("a file open for only seconds when Tandem stopped (#2900)", () => {
    it("reopens once, in front, and stays closed after a second stop", async () => {
      await open("fine.md");
      await settle();
      await open("new.md");
      await saveForCrash();

      await crashAndStart();
      expect(openPaths()).toEqual(["fine.md", "new.md"]);
      expect(getOpenDocs().get(getActiveDocId() as string)?.filePath).toMatch(/new\.md$/);
      expect(notices()).toEqual([]);

      await saveForCrash(); // still not settled
      await crashAndStart();
      expect(openPaths()).toEqual(["fine.md"]);
      expect(notices()).toEqual([
        "Tandem stopped twice soon after opening new.md, so it wasn't reopened. " +
          "The file on disk was not changed. Open it again to retry.",
      ]);

      await crashAndStart();
      expect(openPaths()).toEqual(["fine.md"]);
      expect(notices()).toEqual([]);
    });

    it("counts as any other file once it has stayed open", async () => {
      const id = await open("new.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await saveForCrash();
      expect(await settlingOf(filePath)).toBe("first");
      await crashAndStart();
      expect(await settlingOf(filePath)).toBe("retried");
      await settle();
      expect(await settlingOf(filePath)).toBeUndefined();
      await crashAndStart();
      await crashAndStart();
      expect(openPaths()).toEqual(["new.md"]);
    });

    it("never marks a file that has a session", async () => {
      const id = await open("a.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await settle();
      await crashAndStart();
      await saveForCrash();
      expect(await settlingOf(filePath)).toBeUndefined();
    });

    it("gives an open file whose session was deleted a new one", async () => {
      const id = await open("a.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await settle();
      await deleteSession(filePath);
      await saveForCrash();
      expect(await settlingOf(filePath)).toBe("first");
      await settle();
      expect(await settlingOf(filePath)).toBeUndefined();
    });

    it("does not count a start whose open was refused", async () => {
      const id = await open("a.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await saveForCrash();
      await fs.rm(filePath);
      await fs.mkdir(filePath); // refused, and not as a missing file
      await crashAndStart();
      expect(openPaths()).toEqual([]);
      expect(await settlingOf(filePath)).toBe("first");
    });

    it("lets the 30-day sweep reach one that can never reopen", async () => {
      const id = await open("a.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await saveForCrash();
      await fs.rm(filePath);
      await fs.mkdir(filePath);
      const old = new Date(Date.now() - 20 * 24 * 60 * 60_000);
      await fs.utimes(sessionFile(filePath), old, old);
      await crashAndStart();
      const { mtimeMs } = await fs.stat(sessionFile(filePath));
      expect(Math.abs(mtimeMs - old.getTime())).toBeLessThan(1_000);
    });

    it("is not blamed for a refused open whose mark can't be undone", async () => {
      const id = await open("a.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await saveForCrash();
      await fs.rm(filePath);
      await fs.mkdir(filePath);
      const rename = fs.rename;
      let writes = 0;
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === sessionFile(filePath) && ++writes > 1) throw new Error("full");
        return rename(from, to);
      });
      await crashAndStart();
      expect(writes).toBeGreaterThan(1);
      await crashAndStart();
      expect(notices()).toEqual([]);
    });

    it("keeps its mark whoever writes its session in the first seconds", async () => {
      const id = await open("a.md");
      const state = getOpenDocs().get(id);
      const filePath = state?.filePath as string;
      await saveForCrash();
      const doc = getOrCreateDocument(id);
      await saveSession(filePath, "md", doc, { dirty: false });
      expect(await settlingOf(filePath)).toBe("first");
      await crashAndStart();
      await saveSession(filePath, "md", getOrCreateDocument(id), { dirty: false });
      expect(await settlingOf(filePath)).toBe("retried");
      await settle();
      expect(await settlingOf(filePath)).toBeUndefined();
    });

    it("is not blamed for a stop after it has stayed open, though startup isn't over", async () => {
      await open("a.md");
      const filePath = path.join(dir, "a.md");
      await saveForCrash();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      await crashAndStart();
      expect(await settlingOf(filePath)).toBe("retried");
      vi.advanceTimersByTime(SETTLE_MS);
      vi.useRealTimers();
      // No `saveForCrash`: its timer starts only once every file has been reopened.
      await vi.waitFor(async () => expect(await settlingOf(filePath)).toBeUndefined());
      await crashAndStart();
      expect(openPaths()).toEqual(["a.md"]);
      expect(notices()).toEqual([]);
    });

    it("opens unmarked when its session went away after startup listed it", async () => {
      expect(await markSettling(path.join(dir, "gone.md"), "retried")).toBe(true);
    });

    it("is not blamed for a clean quit", async () => {
      await open("a.md");
      const filePath = path.join(dir, "a.md");
      await saveForCrash();
      expect(await settlingOf(filePath)).toBe("first");
      for (let i = 0; i < 2; i++) {
        markShuttingDown();
        await saveCurrentSession();
        expect(await settlingOf(filePath)).toBeUndefined();
        resetShutdownStateForTests();
        await crashAndStart();
        expect(openPaths()).toEqual(["a.md"]);
      }
      expect(notices()).toEqual([]);
    });

    it("is not blamed for a clean quit while startup is still reopening files", async () => {
      await open("a.md");
      const filePath = path.join(dir, "a.md");
      await saveForCrash();
      const before = await fs.readFile(ctrlFile(), "utf-8");
      const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
      for (let i = 0; i < 2; i++) {
        await crashAndStart();
        expect(await settlingOf(filePath)).toBe("retried");
        await quitDuringStartup();
        expect(exit).toHaveBeenCalledTimes(i + 1);
        expect(await settlingOf(filePath)).toBe("first");
        resetShutdownStateForTests();
      }
      // The half-restored tabs and chat are not written over the last run's.
      expect(await fs.readFile(ctrlFile(), "utf-8")).toBe(before);
    });

    it("is not blamed when the quit comes while it is being marked", async () => {
      await open("a.md");
      const filePath = path.join(dir, "a.md");
      await saveForCrash();
      vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
      let quit: Promise<void> | undefined;
      const rename = fs.rename;
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === sessionFile(filePath)) quit ??= quitDuringStartup();
        return rename(from, to);
      });
      await crashAndStart();
      await quit;
      expect(openPaths()).toEqual([]);
      expect(await settlingOf(filePath)).toBe("first");
    });

    it("keeps its mark for as long as its open takes", async () => {
      await open("a.md");
      const filePath = path.join(dir, "a.md");
      await saveForCrash();
      vi.useFakeTimers({ toFake: ["Date"] });
      const marks: unknown[] = [];
      const stat = fs.stat;
      vi.spyOn(fs, "stat").mockImplementation((async (...args: Parameters<typeof stat>) => {
        if (args[0] === filePath) {
          vi.advanceTimersByTime(SETTLE_MS * 2);
          marks.push(settlingMark(filePath));
        }
        return stat(...args);
      }) as typeof stat);
      await crashAndStart();
      expect(marks[0]).toBe("retried");
    });

    it("keeps the session of a file that was only locked, even when its mark can't be undone", async () => {
      await open("a.md");
      const filePath = path.join(dir, "a.md");
      await saveForCrash();
      const [session] = await listSessionFilePaths();
      expect(await mayReopen(session, Date.now(), true)).toBe(true);
      vi.spyOn(fs, "rename").mockRejectedValue(new Error("locked"));
      const locked = Object.assign(new Error("locked"), { code: "EBUSY" });
      await settleFailedRestore(session, locked, Date.now());
      expect(await exists(sessionFile(filePath))).toBe(true);
    });

    it("gets no third try when its session is deleted just after it reopened", async () => {
      await open("a.md");
      const filePath = path.join(dir, "a.md");
      await saveForCrash();
      await crashAndStart();
      await deleteSession(filePath);
      await saveForCrash();
      expect(await settlingOf(filePath)).toBe("retried");
    });

    it("reopens when only the session's old time can't be put back", async () => {
      await open("a.md");
      await saveForCrash();
      const utimes = vi.spyOn(fs, "utimes").mockRejectedValue(new Error("EPERM"));
      await crashAndStart();
      expect(utimes).toHaveBeenCalled();
      utimes.mockRestore();
      expect(openPaths()).toEqual(["a.md"]);
      expect(notices()).toEqual([]);
    });

    it("reopens one with unsaved work whatever its mark", async () => {
      const id = await open("a.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await saveForCrash();
      const data = JSON.parse(await fs.readFile(sessionFile(filePath), "utf-8"));
      await fs.writeFile(
        sessionFile(filePath),
        JSON.stringify({ ...data, settling: "retried", dirty: true }),
      );
      await crashAndStart();
      expect(openPaths()).toEqual(["a.md"]);
    });

    it("is marked on disk before its file is touched", async () => {
      const id = await open("a.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await saveForCrash();
      const marks: unknown[] = [];
      const stat = fs.stat;
      vi.spyOn(fs, "stat").mockImplementation((async (...args: Parameters<typeof stat>) => {
        if (args[0] === filePath) marks.push(await settlingOf(filePath));
        return stat(...args);
      }) as typeof stat);
      await crashAndStart();
      expect(openPaths()).toEqual(["a.md"]);
      expect(marks[0]).toBe("retried");
    });

    it("stays closed when the mark can't be written, unless it holds unsaved work", async () => {
      const paths: string[] = [];
      for (const name of ["clean.md", "unsaved.md"]) {
        paths.push(getOpenDocs().get(await open(name))?.filePath as string);
      }
      await saveForCrash();
      const file = sessionFile(paths[1]);
      const data = JSON.parse(await fs.readFile(file, "utf-8"));
      await fs.writeFile(file, JSON.stringify({ ...data, dirty: true }));
      vi.spyOn(fs, "rename").mockRejectedValue(
        Object.assign(new Error("full"), { code: "ENOSPC" }),
      );
      await crashAndStart();
      expect(openPaths()).toEqual(["unsaved.md"]);
      expect(notices()).toEqual([expect.stringContaining("clean.md wasn't reopened")]);
      expect(await settlingOf(paths[0])).toBe("first");
    });

    it("is not marked by a second Tandem", async () => {
      const id = await open("a.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await saveForCrash();
      store.readOnly = true;
      await crashAndStart(false);
      expect(openPaths()).toEqual(["a.md"]);
      expect(await settlingOf(filePath)).toBe("first");
    });

    it("gets no session under a path its file has left", async () => {
      const id = await open("old.md");
      const filePath = getOpenDocs().get(id)?.filePath as string;
      await fs.rename(filePath, path.join(dir, "new.md")); // a rename part way through
      await saveForCrash();
      expect(await exists(sessionFile(filePath))).toBe(false);
    });

    it("keeps the session for a start that can tell the user", async () => {
      await open("a.md");
      await saveForCrash();
      await crashAndStart();
      await crashAndStart(false);
      expect([openPaths(), notices()]).toEqual([[], []]);
      await crashAndStart();
      expect(notices()).toHaveLength(1);
    });

    it("names five and counts the rest", async () => {
      for (let i = 1; i <= 7; i++) await open(`f${i}.md`);
      await saveForCrash();
      await crashAndStart();
      await crashAndStart();
      expect(notices()[0]).toMatch(/opening (f\d\.md, ){5}2 more, so they weren't reopened/);
    });

    it("is saved as soon as the tab list changes", async () => {
      stopTimer = await startCrashSaves(false);
      await vi.waitFor(() => fs.stat(ctrlFile()), { timeout: 5_000 });
      const startedAt = performance.now();
      const id = await open("a.md");
      const session = sessionFile(getOpenDocs().get(id)?.filePath as string);
      await vi.waitFor(() => fs.stat(session), { timeout: 5_000, interval: 10 });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
    });
  });

  it("saves a new file right away when startup could not read the last tabs", async () => {
    await fs.writeFile(ctrlFile(), "unread");
    stopTimer = await startCrashSaves(false);
    const startedAt = performance.now();
    const id = await open("a.md");
    const session = sessionFile(getOpenDocs().get(id)?.filePath as string);
    await vi.waitFor(() => fs.stat(session), { timeout: 5_000, interval: 10 });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(await fs.readFile(ctrlFile(), "utf-8")).toBe("unread");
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
