/**
 * Which watcher events are edits. The document stands on one version of its
 * file (`documents/base-version.ts`), and an event that leaves exactly those
 * bytes says nothing. The dangerous mistake is the other way round: a version
 * taken for the document's own hides another program's edit, which the next
 * save then overwrites. Real watcher, real files.
 */

import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  forgetBase,
  hashVersion,
  setBase,
  standsOn,
  writeAsBase,
} from "../../src/server/documents/base-version.js";
import { baselineAfterRename, readPendingConflict } from "../../src/server/documents/conflict.js";
import { resetForTesting as resetDirtyState } from "../../src/server/documents/dirty.js";
import { openFromDisk, openScratchpad } from "../../src/server/documents/open.js";
import {
  reloadDocumentFromMarkdown,
  resolveExternalConflict,
} from "../../src/server/documents/reload-family.js";
import { reloadFromDisk } from "../../src/server/documents/watcher.js";
import { getAdapter } from "../../src/server/file-io/index.js";
import { unwatchFile } from "../../src/server/file-watcher.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import {
  closeDocumentById,
  persistSkippedSaveSession,
  renameDocument,
  saveDocumentAsToDisk,
  saveDocumentToDisk,
} from "../../src/server/mcp/document-service.js";
import * as notifications from "../../src/server/notifications.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const OLD = new Date(Date.now() - 60_000);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the watcher's 500 ms debounce, with room for a slow machine. */
const settle = () => wait(1200);
/** Longer than the 2 s in which an event may be an echo of Tandem's own save. */
const pastEcho = () => wait(2200);

let dir: string;
let file: string;

function type(doc: Y.Doc, text: string): void {
  withBrowser(doc, () => {
    const p = new Y.XmlElement("paragraph");
    const t = new Y.XmlText();
    p.insert(0, [t]);
    const body = doc.getXmlFragment("default");
    body.insert(body.length, [p]);
    t.insert(0, text);
  });
}

/** Another program's write that keeps the modified time, as some editors and sync programs do. */
async function writeQuietly(text: string): Promise<void> {
  await fs.writeFile(file, text);
  await fs.utimes(file, OLD, OLD);
}

/** An event about an attribute alone. */
async function changeAttributes(): Promise<void> {
  const { mode } = await fs.stat(file);
  await fs.chmod(file, mode & 0o200 ? 0o444 : 0o644);
  await settle();
}

async function open() {
  const { documentId: id } = await openFromDisk(file);
  return { id, doc: getOrCreateDocument(id) };
}

const reloads = () =>
  vi.mocked(notifications.pushNotification).mock.calls.filter(([n]) => n.type === "file-reloaded");

/** Run `during` inside the next parse of a Markdown file, which takes seconds for a large one. */
function duringNextParse(during: () => Promise<void>): void {
  const adapter = getAdapter("md");
  const parse = adapter.parse.bind(adapter);
  vi.spyOn(adapter, "parse").mockImplementationOnce(async (source) => {
    const prepared = await parse(source);
    await during();
    return prepared;
  });
}

/** Every read of the file fails while `during` runs, as under another program's lock. */
async function locked(during: () => Promise<void>): Promise<void> {
  const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  const spy = vi.spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
    if (String(args[0]) === file) throw Object.assign(new Error("locked"), { code: "EBUSY" });
    return real(...args);
  }) as never);
  await during();
  spy.mockRestore();
}

beforeEach(async () => {
  clearOpenDocs();
  resetDirtyState();
  vi.spyOn(notifications, "pushNotification");
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-base-version-"));
  file = path.join(dir, "notes.md");
  await writeQuietly("Original.\n");
});

afterEach(async () => {
  vi.restoreAllMocks();
  unwatchFile(file);
  clearOpenDocs();
  await fs.chmod(file, 0o644).catch(() => {});
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

describe("an attribute change is no edit", () => {
  it("under unsaved edits, set and cleared, and after a save", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await changeAttributes();
    expect(readPendingConflict(doc)).toBeUndefined();
    await changeAttributes();
    expect(readPendingConflict(doc)).toBeUndefined();

    expect(await saveDocumentToDisk(id, "manual")).toMatchObject({ status: "saved" });
    type(doc, "More.");
    await pastEcho();
    await changeAttributes();
    expect(readPendingConflict(doc)).toBeUndefined();
  }, 15_000);

  it("set and cleared within one delivery", async () => {
    const { doc } = await open();
    type(doc, "Mine.");
    await fs.chmod(file, 0o444);
    await fs.chmod(file, 0o644);
    await settle();
    expect(readPendingConflict(doc)).toBeUndefined();
  });

  it("in a document without edits: no reload", async () => {
    await open();
    await changeAttributes();
    expect(reloads()).toEqual([]);
  });

  it("after a reload", async () => {
    const { doc } = await open();
    await fs.writeFile(file, "Theirs.\n");
    await settle();
    expect(extractText(doc)).toBe("Theirs.");
    type(doc, "Mine.");
    await changeAttributes();
    expect(readPendingConflict(doc)).toBeUndefined();
  });

  it("after Keep", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await fs.writeFile(file, "Theirs.\n");
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
    await resolveExternalConflict(id, "keep");
    await changeAttributes();
    expect(readPendingConflict(doc)).toBeUndefined();
  });

  it("after a restart that restored unsaved edits", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await persistSkippedSaveSession(id);
    const again = await restart(id);
    expect(extractText(again.doc)).toContain("Mine.");
    await changeAttributes();
    await changeAttributes(); // Writable again: only root can write a read-only file.
    expect(readPendingConflict(again.doc)).toBeUndefined();
    await writeQuietly("0riginal.\n");
    await settle();
    expect(readPendingConflict(again.doc)).toBeDefined();
  });
});

/** What a restart does: the process forgets, the session file stays. */
async function restart(id: string) {
  const session = await import("../../src/server/session/manager.js");
  const keep = vi.spyOn(session, "deleteSession").mockResolvedValue(undefined as never);
  const sessions = await sessionFiles();
  const saved = await Promise.all(sessions.map(async (p) => [p, await fs.readFile(p)] as const));
  await closeDocumentById(id);
  keep.mockRestore();
  for (const [p, bytes] of saved) await fs.writeFile(p, bytes);
  resetDirtyState();
  return open();
}

async function sessionFiles(): Promise<string[]> {
  const { SESSION_DIR } = await import("../../src/server/platform.js");
  const names = await fs.readdir(SESSION_DIR);
  return names.filter((n) => n.endsWith(".json")).map((n) => path.join(SESSION_DIR, n));
}

describe("another program's edit is never taken for one", () => {
  it.each([
    ["the same length and modified time", () => writeQuietly("0riginal.\n")],
    [
      "a newer modified time alone: the save guard would refuse",
      () => fs.utimes(file, new Date(), new Date()),
    ],
  ])("%s", async (_what, change) => {
    const { doc } = await open();
    type(doc, "Mine.");
    await change();
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });

  it("the old version put back after Keep", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await fs.writeFile(file, "Theirs.\n");
    await settle();
    await resolveExternalConflict(id, "keep");
    await writeQuietly("Original.\n");
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });

  it("one whose reload failed, with the modified time kept", async () => {
    const { doc } = await open();
    await locked(async () => {
      await writeQuietly("Theirs.\n");
      await settle();
    });
    type(doc, "Mine.");
    await changeAttributes();
    expect(readPendingConflict(doc)).toBeDefined();
  });

  it("one whose reload failed, after a restart", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await locked(() => expect(reloadFromDisk(id, file, "md")).rejects.toThrow("locked"));
    await persistSkippedSaveSession(id);
    await writeQuietly("Theirs.\n");
    const again = await restart(id);
    await changeAttributes();
    expect(readPendingConflict(again.doc)).toBeDefined();
  });

  it("a touch taken for the echo of Tandem's own save", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await saveDocumentToDisk(id, "manual");
    await wait(1150); // Past the save guard's second, still inside the echo's two.
    await fs.utimes(file, new Date(), new Date());
    type(doc, "More.");
    await pastEcho();
    await changeAttributes();
    expect(readPendingConflict(doc)).toBeDefined();
  }, 15_000);

  it("Save As by another document over this one's file", async () => {
    const { doc } = await open();
    type(doc, "Mine.");
    const other = await openScratchpad("Scratch.\n");
    expect(await saveDocumentAsToDisk(other.documentId, file, "md")).toMatchObject({
      status: "saved",
    });
    await pastEcho();
    await changeAttributes();
    expect(readPendingConflict(doc)).toBeDefined();
  }, 15_000);

  it.each([
    ["a reload", (id: string) => reloadFromDisk(id, file, "md")],
    ["a forced open", () => openFromDisk(file, { force: true })],
  ])("put back to the old version while %s was parsing another", async (_what, reload) => {
    const { id, doc } = await open();
    await writeQuietly("Theirs.\n");
    duringNextParse(async () => {
      await writeQuietly("Original.\n");
      await settle();
    });
    await reload(id);
    await settle();
    expect(extractText(doc)).toBe("Original.");
  });

  it("an edit to a document closed while its event was being read", async () => {
    const { id, doc } = await open();
    const reloadReads = vi.spyOn(fs, "readFile");
    type(doc, "Mine.");
    const real = fs.open.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    let looks = 0;
    vi.spyOn(fs, "open").mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]) === file && ++looks === 1) await closeDocumentById(id);
      return real(...args);
    }) as never);
    await fs.writeFile(file, "Theirs.\n");
    await settle();
    expect(readPendingConflict(doc)).toBeUndefined();
    expect(reloads()).toEqual([]);
    expect(looks).toBe(1);
    expect(reloadReads).not.toHaveBeenCalledWith(file); // None was even tried.
  });
});

describe("an event whose file is still being read", () => {
  /** The content of the watcher's first `count` looks is read, and held until `go(n)`. */
  function holdLooks(count: number): (n: number) => void {
    const go: Array<() => void> = [];
    const held = Array.from({ length: count }, () => new Promise<void>((r) => go.push(r)));
    const real = fs.open.bind(fs) as (...args: unknown[]) => Promise<fs.FileHandle>;
    let looks = 0;
    vi.spyOn(fs, "open").mockImplementation((async (...args: unknown[]) => {
      const handle = await real(...args);
      if (String(args[0]) !== file || typeof args[1] !== "number") return handle;
      const hold = held[looks++];
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await hold;
        return close();
      };
      return handle;
    }) as never);
    return (n) => go[n]();
  }
  const holdLook = () => {
    const go = holdLooks(1);
    return () => go(0);
  };

  it("does not count when a later one found the old version back", async () => {
    const { doc } = await open();
    type(doc, "Mine.");
    const go = holdLooks(1);
    await writeQuietly("Theirs.\n");
    await wait(700);
    await writeQuietly("Original.\n");
    await wait(700);
    go(0);
    await wait(50);
    expect(readPendingConflict(doc)).toBeUndefined();
  });

  it("holds a save for the later one too, when two are being read", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await saveDocumentToDisk(id, "manual");
    await fs.writeFile(file, "Theirs.\n");
    type(doc, "More.");
    const go = holdLooks(2);
    await wait(700);
    const saving = saveDocumentToDisk(id, "manual");
    await fs.writeFile(file, "Theirs again.\n");
    await wait(700);
    go(0);
    await wait(50);
    go(1);
    expect(await saving).toMatchObject({ skipCode: "EXTERNAL_CONFLICT" });
  });

  it("is waited for by a close, which then keeps the edits for the next open", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    const go = holdLook();
    await writeQuietly("Theirs.\n");
    await wait(700);
    const closing = closeDocumentById(id);
    await wait(50);
    go();
    expect(await closing).toMatchObject({ success: true, sessionKept: true });
  });

  it("holds a save while the open's last look reads it", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await persistSkippedSaveSession(id);
    const wiring = await import("../../src/server/documents/annotation-wiring.js");
    const wire = wiring.wireAnnotationStore;
    let go = () => {};
    vi.spyOn(wiring, "wireAnnotationStore").mockImplementationOnce(async (...args) => {
      await writeQuietly("Theirs.\n");
      go = holdLook();
      return wire(...args);
    });
    const opening = restart(id);
    await wait(300);
    const saving = saveDocumentToDisk(id, "auto-save");
    await wait(50);
    go();
    expect(await saving).toMatchObject({ skipCode: "EXTERNAL_CONFLICT" });
    expect(readPendingConflict((await opening).doc)).toBeDefined();
    expect(await fs.readFile(file, "utf-8")).toBe("Theirs.\n");
  });

  it("does not hold a close for good when the file's folder stops answering", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    const go = holdLook();
    await writeQuietly("Theirs.\n");
    await wait(700);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const closing = closeDocumentById(id);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await closing).toMatchObject({ success: true });
    } finally {
      vi.useRealTimers();
      go();
    }
  });

  it("holds a save, which would otherwise overwrite an edit made right after the last one", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await saveDocumentToDisk(id, "manual");
    await fs.writeFile(file, "Theirs.\n");
    type(doc, "More.");
    const go = holdLook();
    await wait(700);
    const saving = saveDocumentToDisk(id, "manual");
    await wait(50);
    go();
    expect(await saving).toMatchObject({ skipCode: "EXTERNAL_CONFLICT" });
    expect(await fs.readFile(file, "utf-8")).toBe("Theirs.\n");
  });

  it.each([
    ["is no conflict for a source-view commit when only an attribute changed", false],
    ["is a conflict for a source-view commit when the text changed", true],
  ])("%s", async (_what, edited) => {
    const { id, doc } = await open();
    let go = () => {};
    duringNextParse(async () => {
      if (edited) await fs.writeFile(file, "Theirs.\n");
      else await fs.chmod(file, 0o600);
      go = holdLook();
      await wait(700);
    });
    setTimeout(() => go(), 900);
    await reloadDocumentFromMarkdown(id, "Committed.\n");
    expect(readPendingConflict(doc) !== undefined).toBe(edited);
    expect(await fs.readFile(file, "utf-8")).toBe(edited ? "Theirs.\n" : "Committed.\n");
  });
});

describe("a reload that ends before its swap", () => {
  it.each([
    ["a reload", (id: string) => reloadFromDisk(id, file, "md")],
    ["a forced open", () => openFromDisk(file, { force: true })],
  ])("leaves the document on its version: %s", async (_what, reload) => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    vi.spyOn(getAdapter("md"), "parse").mockRejectedValueOnce(new Error("refused"));
    await expect(reload(id)).rejects.toThrow("refused");
    await changeAttributes();
    expect(readPendingConflict(doc)).toBeUndefined();
  });
});

describe("an edit made while the file is being opened", () => {
  it("is loaded", async () => {
    duringNextParse(() => fs.writeFile(file, "Theirs.\n"));
    const { doc } = await open();
    expect(extractText(doc)).toBe("Theirs.");
  });

  it("is loaded when it keeps the modified time", async () => {
    duringNextParse(() => writeQuietly("Theirs.\n"));
    const { doc } = await open();
    expect(extractText(doc)).toBe("Theirs.");
  });

  it("is loaded after a forced open, which would otherwise put the older text over it", async () => {
    const { doc } = await open();
    duringNextParse(async () => {
      await writeQuietly("Theirs.\n");
      await settle();
    });
    await openFromDisk(file, { force: true });
    expect(extractText(doc)).toBe("Theirs.");
  });

  it("is loaded after a rename, during which nothing watched the file", async () => {
    const { id, doc } = await open();
    const renamed = path.join(dir, "renamed.md");
    const real = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      await real(from, to);
      if (String(to) === renamed) await fs.writeFile(renamed, "Theirs.\n");
    });
    expect(await renameDocument(id, "renamed.md")).toMatchObject({ status: "renamed" });
    expect(extractText(doc)).toBe("Theirs.");
    unwatchFile(renamed);
  });

  it("is seen after a rename right after a save, when it looks no newer than the save", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await saveDocumentToDisk(id, "manual");
    type(doc, "More.");
    const renamed = path.join(dir, "renamed.md");
    const real = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      await real(from, to);
      if (String(to) === renamed) await fs.writeFile(renamed, "Theirs.\n");
    });
    expect(await renameDocument(id, "renamed.md")).toMatchObject({ status: "renamed" });
    expect(readPendingConflict(doc)).toBeDefined();
    unwatchFile(renamed);
  });

  it("raises the conflict when a session's unsaved edits were restored", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await persistSkippedSaveSession(id);
    const wiring = await import("../../src/server/documents/annotation-wiring.js");
    const wire = wiring.wireAnnotationStore;
    vi.spyOn(wiring, "wireAnnotationStore").mockImplementationOnce(async (...args) => {
      await fs.writeFile(file, "Theirs.\n");
      return wire(...args);
    });
    const again = await restart(id);
    expect(readPendingConflict(again.doc)).toMatchObject({ diskChanged: true });
    expect(extractText(again.doc)).toContain("Mine.");
    expect(await saveDocumentToDisk(again.id, "auto-save")).toMatchObject({ status: "skipped" });
    expect(await fs.readFile(file, "utf-8")).toBe("Theirs.\n");
  });

  it("is not asked about again when the restored session already asks", async () => {
    const { id, doc } = await open();
    type(doc, "Mine.");
    await persistSkippedSaveSession(id);
    await fs.writeFile(file, "Theirs.\n");
    const again = await restart(id);
    expect(readPendingConflict(again.doc)).toMatchObject({
      kind: "unsaved-restore",
      diskChanged: true,
    });
  });

  it("is no save baseline after a rename, unless a question about it holds every save", async () => {
    const { doc } = await open();
    await fs.writeFile(file, "Theirs.\n");
    const ask = (diskChanged: boolean) =>
      withInternal(doc, () =>
        doc
          .getMap(Y_MAP_DOCUMENT_META)
          .set(Y_MAP_EXTERNAL_CONFLICT, { kind: "unsaved-restore", diskChanged, detectedAt: 1 }),
      );
    ask(false);
    expect(await baselineAfterRename(doc, file)).toBeNull();
    ask(true);
    expect(await baselineAfterRename(doc, file)).not.toBeNull();
  });
});

describe("a write", () => {
  it("is the version the document stands on, unless a reload or a close came during it", async () => {
    setBase("d", hashVersion("old"));
    await writeAsBase("d", "new", Promise.resolve());
    expect(standsOn("d", hashVersion("new"))).toBe(true);

    const reloaded = writeAsBase("d", "newer", Promise.resolve());
    setBase("d", hashVersion("theirs"));
    await reloaded;
    expect(standsOn("d", hashVersion("theirs"))).toBe(true);

    const closed = writeAsBase("d", "newest", Promise.resolve());
    forgetBase("d");
    await closed;
    expect(standsOn("d", hashVersion("newest"))).toBe(false);

    // The same for one that stood on no version before the write.
    const closedWithout = writeAsBase("d", "newest", Promise.resolve());
    forgetBase("d");
    await closedWithout;
    expect(standsOn("d", hashVersion("newest"))).toBe(false);
  });
});
