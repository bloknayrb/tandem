import syncFs from "node:fs";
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

import { createHocuspocusLifecycle } from "../../src/server/bootstrap/hocuspocus-lifecycle.js";
import {
  noteControlRestore,
  saveForCrash,
  startCrashSaves,
} from "../../src/server/documents/crash-saves.js";
import { markDirty } from "../../src/server/documents/dirty.js";
import {
  endRunForTests,
  justOpenedFile,
  noteCleanExit,
  noteFatalError,
  noteReopening,
  noteReplacing,
  noteTrying,
  REOPENED_SETTLE_MS,
  SETTLE_MS,
  settle as settleFile,
  startCounting,
  startRecording,
} from "../../src/server/documents/just-opened.js";
import { openFromDisk, openScratchpad } from "../../src/server/documents/open.js";
import { activateDocument, openDocumentWhenReady } from "../../src/server/documents/registry.js";
import { removeDoc } from "../../src/server/documents/registry-testing.js";
import { saveChangedScratchpads } from "../../src/server/documents/scratchpad-saves.js";
import { reloadFromDisk } from "../../src/server/documents/watcher.js";
import { getAdapter } from "../../src/server/file-io/index.js";
import { exitOnStartupFailure } from "../../src/server/listen-failure.js";
import {
  closeDocumentById,
  getActiveDocId,
  getOpenDocs,
  restoreCtrlSession,
  restoreOpenDocuments,
} from "../../src/server/mcp/document-service.js";
import { readModeState } from "../../src/server/mode.js";
import { OwnershipWiringError } from "../../src/server/ownership/seams.js";
import { SESSION_DIR } from "../../src/server/platform.js";
import {
  deleteSession,
  saveSession,
  sessionKey,
  stopAutoSave,
} from "../../src/server/session/manager.js";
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

async function start(canTellUser = true): Promise<void> {
  stopAutoSave();
  dropRooms();
  clearStartupNotices();
  await restoreOpenDocuments(await restoreCtrlSession(), { canTellUser });
}

async function crashAndStart(canTellUser = true): Promise<void> {
  endRunForTests("crash");
  await start(canTellUser);
}

/** The last run ended by itself, with what it had saved so far. */
async function exitAndStart(): Promise<void> {
  endRunForTests("exit");
  await start();
}

const justOpened = async () =>
  JSON.parse(await fs.readFile(justOpenedFile(), "utf-8").catch(() => "{}"));
const notices = () => getStartupNotices().map((n) => n.message);

/** Two passes with the settling time between them. */
async function settle(): Promise<void> {
  await saveForCrash();
  vi.advanceTimersByTime(10_000);
  await saveForCrash();
}

/** No two-second pass: only one that a new tab asks for can write. */
function withoutTicks(): void {
  vi.spyOn(globalThis, "setInterval").mockImplementation((() => ({ unref() {} })) as never);
}

/** New content went into a file that is open. */
function replaced(filePath: string): void {
  noteReplacing(filePath);
  settleFile(filePath);
}

const openPaths = () => [...getOpenDocs().values()].map((d) => path.basename(d.filePath));

let dir: string;
let stopTimer: () => void = () => {};
async function open(name: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, `# ${name}\n`);
  return (await openFromDisk(filePath)).documentId;
}
async function openPath(name: string): Promise<string> {
  return getOpenDocs().get(await open(name))?.filePath as string;
}

beforeEach(async () => {
  store.readOnly = false;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  startRecording();
  startCounting();
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-crash-docs-")));
  await fs.mkdir(SESSION_DIR, { recursive: true });
});

afterEach(async () => {
  stopTimer();
  resetShutdownStateForTests();
  endRunForTests("crash");
  vi.useRealTimers();
  vi.restoreAllMocks();
  stopAutoSave();
  dropRooms();
  // Retried: a pass the timer started may still be writing.
  await fs.rm(SESSION_DIR, { recursive: true, force: true, maxRetries: 10 });
  await fs.rm(justOpenedFile(), { force: true });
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

    it("counts as any other file once it has stayed open, timed from when startup is over", async () => {
      const filePath = await openPath("new.md");
      await saveForCrash();
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
      await crashAndStart();
      // No window can load it before the server listens, however long startup takes.
      vi.advanceTimersByTime(REOPENED_SETTLE_MS * 2);
      expect(await justOpened()).toEqual({ [filePath]: "reopening" });
      startCounting();
      // The fake clock also follows the real one, so a slow machine needs the slack.
      vi.advanceTimersByTime(REOPENED_SETTLE_MS - 5_000);
      expect(await justOpened()).toEqual({ [filePath]: "reopening" });
      vi.advanceTimersByTime(5_000);
      expect(await justOpened()).toEqual({});
      await crashAndStart();
      await crashAndStart();
      expect(openPaths()).toEqual(["new.md"]);
    });

    it("is counted whatever session it already had, and whoever writes it", async () => {
      const id = await open("a.md");
      const filePath = path.join(dir, "a.md");
      await settle();
      expect(await exists(sessionFile(filePath))).toBe(true);
      removeDoc(id); // closed, its session left behind, and opened again
      removeDocument(id);
      await openFromDisk(filePath);
      await saveSession(filePath, "md", getOrCreateDocument(id), { dirty: false });
      await saveForCrash();
      await crashAndStart();
      expect(openPaths()).toEqual(["a.md"]);
      await saveSession(filePath, "md", getOrCreateDocument(id), { dirty: false });
      await crashAndStart();
      expect(openPaths()).toEqual([]);
    });

    it("is not counted when it was only reopened, or raised again", async () => {
      const filePath = await openPath("a.md");
      await settle();
      await openFromDisk(filePath);
      expect(await justOpened()).toEqual({});
      await crashAndStart();
      expect(await justOpened()).toEqual({});
    });

    it("gives an open file whose session was deleted a new one", async () => {
      const filePath = await openPath("a.md");
      await settle();
      await deleteSession(filePath);
      await saveForCrash();
      expect(await exists(sessionFile(filePath))).toBe(true);
      expect(await justOpened()).toEqual({});
    });

    it("does not count a start whose open was refused, even across a clean quit", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      await fs.rm(filePath);
      await fs.mkdir(filePath); // refused, and not as a missing file
      await crashAndStart();
      expect(openPaths()).toEqual([]);
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
      await exitAndStart();
      await fs.rmdir(filePath);
      await fs.writeFile(filePath, "# back\n");
      await exitAndStart();
      expect(openPaths()).toEqual(["a.md"]);
      expect(await justOpened()).toEqual({ [filePath]: "reopening" });
      expect(notices()).toEqual([]);
    });

    it("stays counted for as long as its open takes", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      const seen: unknown[] = [];
      const stat = fs.stat;
      vi.spyOn(fs, "stat").mockImplementation((async (...args: Parameters<typeof stat>) => {
        if (args[0] === filePath) {
          vi.advanceTimersByTime(SETTLE_MS * 2);
          seen.push(await justOpened());
        }
        return stat(...args);
      }) as typeof stat);
      await crashAndStart();
      expect(openPaths()).toEqual(["a.md"]);
      // Recorded before the file is touched, too.
      expect(seen[0]).toEqual({ [filePath]: "reopening" });
    });

    it("is not blamed for a clean quit, or for a start that ended by itself", async () => {
      await open("a.md");
      await saveForCrash();
      await crashAndStart();
      for (let i = 0; i < 3; i++) {
        await exitAndStart();
        expect(openPaths()).toEqual(["a.md"]);
      }
      expect(notices()).toEqual([]);
      // Nor does the clean quit forget the one real stop.
      await crashAndStart();
      expect(openPaths()).toEqual([]);
    });

    it("is forgotten by a clean quit of the run that opened it", async () => {
      await open("a.md");
      await saveForCrash();
      endRunForTests("exit");
      expect(await justOpened()).toEqual({});
    });

    it("is still counted when an error ends Tandem", async () => {
      const filePath = await openPath("a.md");
      noteFatalError();
      vi.advanceTimersByTime(SETTLE_MS);
      endRunForTests("exit");
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
    });

    it("reopens one with unsaved work however often Tandem stopped", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      const data = JSON.parse(await fs.readFile(sessionFile(filePath), "utf-8"));
      await fs.writeFile(sessionFile(filePath), JSON.stringify({ ...data, dirty: true }));
      for (let i = 0; i < 3; i++) await crashAndStart();
      expect(openPaths()).toEqual(["a.md"]);
    });

    it("stays closed when it can't be recorded, unless it holds unsaved work", async () => {
      await open("clean.md");
      const unsaved = await openPath("unsaved.md");
      await saveForCrash();
      const data = JSON.parse(await fs.readFile(sessionFile(unsaved), "utf-8"));
      await fs.writeFile(sessionFile(unsaved), JSON.stringify({ ...data, dirty: true }));
      const full = vi.spyOn(syncFs, "renameSync").mockImplementation(() => {
        throw new Error("full");
      });
      await crashAndStart();
      expect(openPaths()).toEqual(["unsaved.md"]);
      expect(notices()).toEqual([expect.stringContaining("clean.md wasn't reopened")]);
      full.mockRestore();
      // A later open writes the list again, and must not name it as one that was tried.
      startCounting();
      await open("later.md");
      expect(await justOpened()).toMatchObject({ [path.join(dir, "clean.md")]: "opened" });
      await crashAndStart();
      expect(openPaths()).toContain("clean.md");
      expect(notices()).toEqual([]);
    });

    it("gets no session until its open is recorded", async () => {
      const full = vi.spyOn(syncFs, "renameSync").mockImplementation(() => {
        throw new Error("full");
      });
      const filePath = await openPath("a.md");
      await saveForCrash();
      expect(await exists(sessionFile(filePath))).toBe(false);
      full.mockRestore();
      vi.advanceTimersByTime(2_000);
      await saveForCrash();
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
      expect(await exists(sessionFile(filePath))).toBe(true);
    });

    it("is not named in the saved tab list either while its open is unrecorded, whatever session it has", async () => {
      const id = await open("a.md");
      await settle();
      const old = await fs.readFile(sessionFile(path.join(dir, "a.md")));
      await closeDocumentById(id);
      await saveForCrash();
      await fs.writeFile(sessionFile(path.join(dir, "a.md")), old);
      const full = vi.spyOn(syncFs, "renameSync").mockImplementation(() => {
        throw new Error("full");
      });
      const tabs = await fs.readFile(ctrlFile(), "utf-8");
      await open("a.md");
      vi.advanceTimersByTime(2_000);
      await saveForCrash();
      expect(await fs.readFile(ctrlFile(), "utf-8")).toBe(tabs);
      full.mockRestore();
      vi.advanceTimersByTime(2_000);
      await saveForCrash();
      expect(await fs.readFile(ctrlFile(), "utf-8")).not.toBe(tabs);
    });

    it("gets no session in later passes either while its open is unrecorded, unless it has unsaved work", async () => {
      vi.spyOn(syncFs, "renameSync").mockImplementation(() => {
        throw new Error("full");
      });
      const logged = vi.spyOn(console, "error");
      endRunForTests("crash");
      startRecording(); // no window can connect yet, so nothing settles
      const id = await open("a.md");
      const filePath = path.join(dir, "a.md");
      for (let pass = 0; pass < 4; pass++) {
        await saveForCrash();
        vi.advanceTimersByTime(SETTLE_MS);
      }
      expect(await exists(sessionFile(filePath))).toBe(false);
      const told = logged.mock.calls.filter(([m]) => String(m).includes("just opened"));
      expect(told).toHaveLength(1);
      markDirty(id);
      vi.advanceTimersByTime(SETTLE_MS);
      await saveForCrash();
      expect(await exists(sessionFile(filePath))).toBe(true);
    });

    it("stays closed when startup hung on it until somebody stopped Tandem", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      endRunForTests("crash");
      const next = path.join(dir, "next.md");
      noteReopening([filePath, next], []);
      noteTrying(filePath); // and its open never ends
      endRunForTests("exit");
      // The one after it was never tried, so nothing is held against it.
      expect(await justOpened()).toEqual({ [filePath]: "reopening", [next]: "opened" });
      await start();
      expect(openPaths()).not.toContain("a.md");
    });

    it("is counted from when its tab shows, not from when the open began", async () => {
      const filePath = path.join(dir, "slow.md");
      await openDocumentWhenReady(
        { id: "slow", filePath, format: "md", readOnly: false, source: "file" },
        () => void vi.advanceTimersByTime(SETTLE_MS * 2),
      );
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
      vi.advanceTimersByTime(SETTLE_MS);
      expect(await justOpened()).toEqual({});
    });

    it("is counted again when a forced reload brings in new content", async () => {
      const filePath = await openPath("a.md");
      await settle();
      await fs.writeFile(filePath, "# other\n");
      await openFromDisk(filePath, { force: true });
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
    });

    it("is counted again when its content is replaced, but keeps its last chance", async () => {
      const filePath = await openPath("a.md");
      replaced(filePath);
      await settle();
      expect(await justOpened()).toEqual({});
      replaced(filePath);
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
      await crashAndStart();
      startCounting();
      replaced(filePath);
      expect(await justOpened()).toEqual({ [filePath]: "reopening" });
    });

    it("keeps its last chance when it is closed and opened again", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      await crashAndStart();
      startRecording();
      startCounting();
      await closeDocumentById([...getOpenDocs().keys()][0]);
      await openFromDisk(filePath);
      expect(await justOpened()).toEqual({ [filePath]: "reopening" });
      vi.advanceTimersByTime(REOPENED_SETTLE_MS);
      expect(await justOpened()).toEqual({});
    });

    it("is counted when the reload of an external edit brings the content in", async () => {
      const id = await open("a.md");
      const filePath = path.join(dir, "a.md");
      await settle();
      expect(await justOpened()).toEqual({});
      await fs.writeFile(filePath, "# from outside\n");
      await reloadFromDisk(id, filePath, "md");
      expect(getOrCreateDocument(id).getXmlFragment("default").toString()).toContain("outside");
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
    });

    it("leaves the list alone once a clean quit has let go of the store", async () => {
      await open("a.md");
      store.readOnly = true; // a second Tandem beside the first
      noteCleanExit();
      store.readOnly = false; // it released the lock, and now its process ends
      endRunForTests("exit");
      expect(await justOpened()).toEqual({ [path.join(dir, "a.md")]: "opened" });
    });

    it("is left alone by a Tandem that ends before it has restored anything", async () => {
      const filePath = await openPath("a.md");
      endRunForTests("crash");
      noteCleanExit(); // the port was taken by the Tandem that is running
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
    });

    it("is taken off the list later when that could not be written at once", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      const full = vi.spyOn(syncFs, "rmSync").mockImplementation(() => {
        throw new Error("held");
      });
      vi.advanceTimersByTime(SETTLE_MS);
      full.mockRestore();
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
      await saveForCrash();
      expect(await justOpened()).toEqual({});
    });

    it("gets no session from the 60-second pass either until its open is recorded", async () => {
      let tick: () => Promise<void> = async () => {};
      stopAutoSave();
      vi.spyOn(globalThis, "setInterval").mockImplementation(((
        fn: () => Promise<void>,
        ms: number,
      ) => {
        if (ms >= 60_000) tick = fn;
        return { unref() {} };
      }) as never);
      const full = vi.spyOn(syncFs, "renameSync").mockImplementation(() => {
        throw new Error("full");
      });
      const filePath = await openPath("a.md");
      await tick();
      expect(await exists(sessionFile(filePath))).toBe(false);
      full.mockRestore();
    });

    it("stays closed at the next start too when its session could not be deleted", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      await crashAndStart();
      const session = await fs.readFile(sessionFile(filePath));
      await crashAndStart();
      await fs.writeFile(sessionFile(filePath), session); // as if the delete had failed
      await exitAndStart();
      expect(openPaths()).toEqual([]);
      expect(notices()).toHaveLength(1);
    });

    it("is still counted when start-up fails for another reason than a taken port", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      await crashAndStart();
      vi.spyOn(process, "exit").mockImplementation((() => endRunForTests("exit")) as never);
      exitOnStartupFailure(Object.assign(new Error("x"), { syscall: "listen", port: 1 }));
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
      await start();
      exitOnStartupFailure(new Error("a later step"));
      expect(await justOpened()).toEqual({ [filePath]: "reopening" });
    });

    it("is not counted when start-up fails on the build's own ownership wiring", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      await crashAndStart();
      vi.spyOn(process, "exit").mockImplementation((() => endRunForTests("exit")) as never);
      exitOnStartupFailure(
        new OwnershipWiringError("Ownership seams not wired at start-up: presence"),
      );
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
    });

    it("is neither judged nor recorded by a second Tandem", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      await crashAndStart();
      store.readOnly = true;
      await crashAndStart(false);
      expect(openPaths()).toEqual(["a.md"]);
      startCounting();
      await open("b.md");
      endRunForTests("exit");
      expect(await justOpened()).toEqual({ [filePath]: "reopening" });
    });

    it("gets no session under a path its file has left", async () => {
      const filePath = await openPath("old.md");
      await fs.rename(filePath, path.join(dir, "new.md")); // a rename part way through
      await saveForCrash();
      expect(await exists(sessionFile(filePath))).toBe(false);
    });

    it("stays closed but remembered until a start that can tell the user", async () => {
      await open("a.md");
      await saveForCrash();
      await crashAndStart();
      await crashAndStart(false);
      expect([openPaths(), notices()]).toEqual([[], []]);
      startCounting();
      await open("b.md");
      endRunForTests("exit");
      await crashAndStart();
      expect(notices()).toEqual([expect.stringContaining("opening a.md,")]);
    });

    it("reopens everything when the record can't be read", async () => {
      await open("a.md");
      await saveForCrash();
      await fs.writeFile(justOpenedFile(), "{ torn");
      await crashAndStart();
      expect(openPaths()).toEqual(["a.md"]);
    });

    it("names five and counts the rest", async () => {
      for (let i = 1; i <= 7; i++) await open(`f${i}.md`);
      await saveForCrash();
      await crashAndStart();
      await crashAndStart();
      expect(notices()[0]).toMatch(/opening (f\d\.md, ){5}2 more, so they weren't reopened/);
    });

    it("is not counted as fine while no window can load it yet", async () => {
      endRunForTests("crash");
      stopTimer = await startCrashSaves(true);
      const filePath = await openPath("double-clicked.md");
      vi.advanceTimersByTime(SETTLE_MS * 3);
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
      startCounting(); // the servers listen
      vi.advanceTimersByTime(SETTLE_MS);
      expect(await justOpened()).toEqual({});
    });

    it("has its time started by index.ts only once the servers listen", async () => {
      const source = await fs.readFile(path.resolve("src/server/index.ts"), "utf-8");
      expect(source.match(/startCounting\(\);/g)).toHaveLength(2);
      expect(source).toMatch(/httpServer = srv;\s+startCounting\(\);/);
      expect(source).toMatch(/await startHocuspocus\(wsPort\);\s+startCounting\(\);/);
    });

    it.each(["reload", "forced open"])(
      "is counted before a %s parses the new content, and is fine again if that fails",
      async (how) => {
        const id = await open("a.md");
        const filePath = path.join(dir, "a.md");
        await settle();
        await fs.writeFile(filePath, "# from outside\n");
        let during: unknown;
        const parse = vi.spyOn(getAdapter("md"), "parse").mockImplementation(async () => {
          vi.advanceTimersByTime(SETTLE_MS * 2);
          during = await justOpened();
          throw new Error("unreadable");
        });
        const replacing =
          how === "reload"
            ? reloadFromDisk(id, filePath, "md")
            : openFromDisk(filePath, { force: true });
        await expect(replacing).rejects.toThrow("unreadable");
        parse.mockRestore();
        expect(during).toEqual({ [filePath]: "opened" });
        vi.advanceTimersByTime(SETTLE_MS);
        expect(await justOpened()).toEqual({});
      },
    );

    it("keeps the last run's list when the restore failed before reading it", async () => {
      const filePath = await openPath("a.md");
      await saveForCrash();
      await crashAndStart();
      expect(await justOpened()).toEqual({ [filePath]: "reopening" });
      endRunForTests("crash");
      dropRooms();
      startRecording(); // no restore
      startCounting();
      const other = await openPath("b.md");
      expect(await justOpened()).toEqual({ [filePath]: "reopening", [other]: "opened" });
      endRunForTests("exit");
      expect(await justOpened()).toEqual({ [filePath]: "reopening" });
    });

    it("is not called fine when its open failed", async () => {
      const filePath = path.join(dir, "broken.md");
      const failing = openDocumentWhenReady(
        { id: "broken", filePath, format: "md", readOnly: false, source: "file" },
        () => Promise.reject(new Error("no store")),
      );
      await expect(failing).rejects.toThrow("no store");
      vi.advanceTimersByTime(SETTLE_MS * 2);
      expect(await justOpened()).toEqual({ [filePath]: "opened" });
    });

    it("is saved right away in a tab list Hocuspocus has just swapped in", async () => {
      withoutTicks();
      stopTimer = await startCrashSaves(false);
      removeDocument(CTRL_ROOM);
      createHocuspocusLifecycle().onDocSwapped(CTRL_ROOM, getOrCreateDocument(CTRL_ROOM));
      const id = await open("a.md");
      const session = sessionFile(getOpenDocs().get(id)?.filePath as string);
      await vi.waitFor(() => fs.stat(session), { timeout: 5_000, interval: 10 });
    });

    it("is saved as soon as the tab list changes", async () => {
      withoutTicks();
      stopTimer = await startCrashSaves(false);
      const id = await open("a.md");
      const session = sessionFile(getOpenDocs().get(id)?.filePath as string);
      await vi.waitFor(() => fs.stat(session), { timeout: 5_000, interval: 10 });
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
