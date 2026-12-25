/**
 * Every open and reload path refuses a document whose whole Yjs state would not
 * fit in one inbound sync frame (#1982).
 *
 * `MAX_FILE_SIZE` is mocked down to 16 KiB, so `MAX_SYNC_PAYLOAD_BYTES` is
 * 64 KiB and `MAX_DOCUMENT_STATE_BYTES` 60 KiB: both are derived from it, which
 * is what lets a few kilobytes of short lines stand in for a 16 MB file of them.
 * Each refused shape is under `MAX_FILE_SIZE`, so a refusal can only come from
 * the state checks, never from the stat gate.
 */

import fsSync from "fs";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/shared/constants"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/shared/constants")>()),
  MAX_FILE_SIZE: 16 * 1024,
}));

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(
    osMod.tmpdir(),
    `tandem-test-state-cap-${cryptoMod.randomUUID()}`,
  );
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});

vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
  recordSelfWrite: vi.fn(),
  selfWroteSince: vi.fn(async () => false),
}));

vi.mock(import("../../src/server/notifications.js"), () => ({ pushNotification: vi.fn() }));

vi.mock(import("../../src/server/file-io/doc-backup.js"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/file-io/doc-backup.js")>();
  return { ...original, snapshotBeforeFirstWrite: vi.fn(original.snapshotBeforeFirstWrite) };
});

import { flagExternalConflict, readPendingConflict } from "../../src/server/documents/conflict.js";
import { markDirty } from "../../src/server/documents/dirty.js";
import { openFromDisk, openFromUpload, openScratchpad } from "../../src/server/documents/open.js";
import { admitFileContent } from "../../src/server/documents/open-state-cap.js";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import {
  resolveExternalConflict,
  restoreDocumentFromBackup,
} from "../../src/server/documents/reload-family.js";
import { syncStateBytes } from "../../src/server/documents/sync-state-cap.js";
import {
  acquireReloadGuard,
  isReloadInProgress,
  releaseReloadGuard,
  reloadFromDisk,
  wireFileWatcher,
} from "../../src/server/documents/watcher.js";
import { getFileSyncContext } from "../../src/server/events/file-sync-registry.js";
import {
  docBackupSnapshotPath,
  docBackupsRoot,
  listDocBackups,
  snapshotBeforeFirstWrite,
} from "../../src/server/file-io/doc-backup.js";
import { getAdapter } from "../../src/server/file-io/index.js";
import { RESTORE_PARSE_BUDGET_MS } from "../../src/server/file-io/md-parse.js";
import { recordSelfWrite, selfWroteSince, watchFile } from "../../src/server/file-watcher.js";
import { docIdFromPath, extractText } from "../../src/server/mcp/document-model.js";
import { getActiveDocId, getOpenDocs } from "../../src/server/mcp/document-service.js";
import { pushNotification } from "../../src/server/notifications.js";
import { resolveAppDataDir, SESSION_DIR } from "../../src/server/platform.js";
import { saveSession, sessionKey } from "../../src/server/session/manager.js";
import { beginStartupRestore, endStartupRestore } from "../../src/server/startup-notices.js";
import {
  getDocument,
  getOrCreateDocument,
  MAX_DOCUMENT_STATE_BYTES,
  removeDocument,
} from "../../src/server/yjs/provider.js";
import { MAX_FILE_SIZE } from "../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";

/** Passes the block-count fast-fail (4,001 lines) but encodes at ~40 B a line. */
const SHORT_LINES = "x\n".repeat(4000);
/** 12,000 empty lines: refused before parsing, by the block count alone. */
const EMPTY_LINES = "\n".repeat(12_000);
const watchFileMock = vi.mocked(watchFile);
const notifyMock = vi.mocked(pushNotification);

let tmpDir: string;

beforeEach(async () => {
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  setActiveDocId(null);
  vi.clearAllMocks();
  tmpDir = fsSync.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-cap-")));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

afterAll(async () => {
  await teardownFileAppDataDir();
});

async function writeFile(name: string, content: string): Promise<string> {
  const filePath = path.join(tmpDir, name);
  await fs.writeFile(filePath, content);
  return filePath;
}

async function sessionExists(filePath: string): Promise<boolean> {
  return fs
    .access(path.join(SESSION_DIR, `${sessionKey(filePath)}.json`))
    .then(() => true)
    .catch(() => false);
}

/**
 * Yjs writes a client id as a varint of 1 to 5 bytes, in each item's origin, so
 * the same text's sync state is 30-40% smaller under a small random `clientID`
 * than a large one (#2674: the restore below measures 42,695 B at id 1 and
 * 69,943 B at id 2^32-1, against a 61,440 B limit). A spec whose sizes straddle
 * MAX_DOCUMENT_STATE_BYTES opens its file through this, so the bytes it
 * measures are the same on every run.
 */
const PINNED_CLIENT_ID = 0xdeadbeef;

async function openPinned(filePath: string): Promise<{ documentId: string }> {
  // Created before the open, which then populates this Y.Doc rather than a new one.
  getOrCreateDocument(docIdFromPath(filePath)).clientID = PINNED_CLIENT_ID;
  const opened = await openFromDisk(filePath);
  expect(getOrCreateDocument(opened.documentId).clientID).toBe(PINNED_CLIENT_ID);
  return opened;
}

function docWith(text: string, clientID?: number): Y.Doc {
  const doc = new Y.Doc();
  if (clientID !== undefined) doc.clientID = clientID;
  const adapter = getAdapter("txt");
  withInternal(doc, () => adapter.apply(doc, { format: "other", content: text, issues: [] }));
  return doc;
}

function expectNothingAdmitted(openCountBefore: number, activeBefore: string | null): void {
  expect(getOpenDocs().size).toBe(openCountBefore);
  expect(getActiveDocId()).toBe(activeBefore);
  expect(watchFileMock).not.toHaveBeenCalled();
}

describe("the test's own premise", () => {
  it("runs with the mocked limits and shapes that straddle them", () => {
    expect(MAX_FILE_SIZE).toBe(16 * 1024);
    expect(MAX_DOCUMENT_STATE_BYTES).toBe(60 * 1024);
    const doc = docWith(SHORT_LINES);
    expect(syncStateBytes(doc)).toBeGreaterThan(MAX_DOCUMENT_STATE_BYTES);
    doc.destroy();
  });
});

describe("open refuses a document whose sync state is over the limit", () => {
  it("refuses a short-line .txt under MAX_FILE_SIZE and leaves nothing behind", async () => {
    const filePath = await writeFile("short-lines.txt", SHORT_LINES);
    expect((await fs.stat(filePath)).size).toBeLessThan(MAX_FILE_SIZE);

    await expect(openFromDisk(filePath)).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
      reason: "sync-state",
      message: expect.stringMatching(/too large to open/),
    });
    expectNothingAdmitted(0, null);
    expect(await sessionExists(filePath)).toBe(false);
  });

  it("leaves no Y.Doc, file-sync context or session for the refused id", async () => {
    const filePath = await writeFile("leak.txt", SHORT_LINES);
    const id = docIdFromPath(filePath);
    await expect(openFromDisk(filePath)).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(getDocument(id)).toBeUndefined();
    expect(getFileSyncContext(id)).toBeUndefined();
  });

  it("refuses many empty lines before parsing them (block-count fast-fail)", async () => {
    const filePath = await writeFile("empty-lines.txt", EMPTY_LINES);
    await expect(openFromDisk(filePath)).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
      reason: "block-count",
    });
    expectNothingAdmitted(0, null);
  });

  it("refuses a markdown list of one-character items before parsing it", async () => {
    const filePath = await writeFile("list.md", "- x\n".repeat(3000));
    await expect(openFromDisk(filePath)).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
      reason: "block-count",
    });
  });

  it("still opens an ordinary file of the same size", async () => {
    const filePath = await writeFile("long-lines.txt", `${"y".repeat(3999)}\n`.repeat(3));
    const opened = await openFromDisk(filePath);
    expect(opened.kind).toBe("fresh");
    expect(getOpenDocs().has(opened.documentId)).toBe(true);
  });

  it("keeps the active document when a refused open would have replaced it", async () => {
    const ok = await openFromDisk(await writeFile("ok.txt", "hello"));
    const filePath = await writeFile("short-lines-2.txt", SHORT_LINES);
    await expect(openFromDisk(filePath)).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(getActiveDocId()).toBe(ok.documentId);
    expect(getOpenDocs().size).toBe(1);
  });
});

describe("upload and scratchpad refuse too", () => {
  it("refuses an upload whose state is over the limit", async () => {
    await expect(openFromUpload("x.txt", SHORT_LINES)).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    expect(getOpenDocs().size).toBe(0);
  });

  it("refuses an upload of empty lines before parsing it", async () => {
    await expect(openFromUpload("x.txt", EMPTY_LINES)).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
      reason: "block-count",
    });
  });

  it("refuses a scratchpad whose seed is over the limit", async () => {
    await expect(openScratchpad("x\n\n".repeat(3000))).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    expect(getOpenDocs().size).toBe(0);
  });
});

describe("a restored session over the limit", () => {
  it("is skipped when clean: the file opens from disk", async () => {
    const filePath = await writeFile("clean-session.txt", "small");
    const big = docWith(SHORT_LINES);
    await saveSession(filePath, "txt", big);
    big.destroy();

    const opened = await openFromDisk(filePath);
    expect(opened.kind).toBe("fresh");
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe("small");
  });

  // #2621 review: refusing here locked a small file out until the 30-day GC,
  // with advice ("split it") that could not help. The edits are kept instead.
  it("when dirty, keeps the edits as an unsaved backup and opens the file from disk", async () => {
    const filePath = await writeFile("dirty-session.txt", "small");
    const big = docWith(SHORT_LINES);
    await saveSession(filePath, "txt", big, { dirty: true });
    big.destroy();

    const opened = await openFromDisk(filePath);
    expect(opened.kind).toBe("fresh");
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe("small");
    const backups = await listDocBackups(filePath, resolveAppDataDir());
    expect(backups.map((b) => b.kind)).toEqual(["unsaved"]);
    const kept = docBackupSnapshotPath(filePath, resolveAppDataDir(), backups[0].name) as string;
    expect((await fs.readFile(kept, "utf-8")).trimEnd()).toBe(SHORT_LINES.trimEnd());
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "unsaved-edits-kept",
        documentId: opened.documentId,
        backupName: backups[0].name,
      }),
    );
  });

  it("when dirty and boot restore has no time left to read it, answers busy, not too large", async () => {
    const filePath = await writeFile("dirty-late.txt", "small");
    const big = docWith(SHORT_LINES);
    await saveSession(filePath, "txt", big, { dirty: true });
    big.destroy();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now - RESTORE_PARSE_BUDGET_MS);
    beginStartupRestore();
    clock.mockRestore();
    try {
      await expect(openFromDisk(filePath)).rejects.toMatchObject({ code: "PARSE_BUSY" });
      expect(await sessionExists(filePath)).toBe(true);
    } finally {
      endStartupRestore();
    }
    expect((await openFromDisk(filePath)).kind).toBe("fresh");
  });

  it("when dirty and the edits cannot be kept, refuses naming the session, and keeps it", async () => {
    const filePath = await writeFile("dirty-unkept.txt", "small");
    const big = docWith(SHORT_LINES);
    await saveSession(filePath, "txt", big, { dirty: true });
    big.destroy();
    // A file where the backup folder belongs: every backup write fails.
    const root = docBackupsRoot(resolveAppDataDir());
    await fs.rm(root, { recursive: true, force: true });
    await fs.mkdir(path.dirname(root), { recursive: true });
    await fs.writeFile(root, "");
    try {
      const refusal = openFromDisk(filePath);
      await expect(refusal).rejects.toMatchObject({
        code: "FILE_TOO_LARGE",
        message: expect.stringMatching(/saved session .* editing history/),
      });
      await expect(refusal).rejects.toSatisfy(
        (err: Error) => !/Split it into smaller files/.test(err.message),
      );
      expect(getOpenDocs().size).toBe(0);
      expect(await sessionExists(filePath)).toBe(true);
    } finally {
      await fs.rm(root, { force: true });
    }
  });
});

describe("admitFileContent re-reads a clean over-limit restore into a fresh Y.Doc", () => {
  it("falls back to the file on a new Y.Doc instance", async () => {
    const filePath = await writeFile("fallback.txt", "from disk");
    const id = "fallback-direct";
    const first = getOrCreateDocument(id);
    const admitted = await admitFileContent({
      doc: first,
      id,
      resolved: filePath,
      fileName: "fallback.txt",
      format: "txt",
      restoreInto: async (doc) => {
        withInternal(doc, () =>
          getAdapter("txt").apply(doc, { format: "other", content: SHORT_LINES, issues: [] }),
        );
        return { restored: true, sessionDirty: false };
      },
    });
    expect(admitted.restore.restored).toBe(false);
    expect(admitted.doc).not.toBe(first);
    expect(getDocument(id)).toBe(admitted.doc);
    expect(extractText(admitted.doc)).toBe("from disk");
  });

  it("keeps an over-limit restore carrying a conflict prompt as a backup, then falls back", async () => {
    const filePath = await writeFile("fallback-conflict.txt", "from disk");
    const id = "fallback-conflict";
    const admitted = await admitFileContent({
      doc: getOrCreateDocument(id),
      id,
      resolved: filePath,
      fileName: "fallback-conflict.txt",
      format: "txt",
      restoreInto: async (doc) => {
        withInternal(doc, () =>
          getAdapter("txt").apply(doc, { format: "other", content: SHORT_LINES, issues: [] }),
        );
        return {
          restored: true,
          unsavedRestore: { diskChanged: false, sessionMtime: 0 },
        };
      },
    });
    expect(admitted.restore.restored).toBe(false);
    expect(extractText(admitted.doc)).toBe("from disk");
    const backups = await listDocBackups(filePath, resolveAppDataDir());
    expect(backups.map((b) => b.kind)).toEqual(["unsaved"]);
  });
});

describe("reloads that would grow an open document past the limit are refused", () => {
  it("tandem_open force: refused before the swap, document and store untouched", async () => {
    const filePath = await writeFile("force.txt", "small");
    const opened = await openFromDisk(filePath);
    await fs.writeFile(filePath, SHORT_LINES);

    await expect(openFromDisk(filePath, { force: true })).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
      message: expect.stringMatching(/too large to load/),
    });
    const doc = getOrCreateDocument(opened.documentId);
    expect(extractText(doc)).toBe("small");
    expect(getOpenDocs().has(opened.documentId)).toBe(true);
    // Pins the check ahead of clearAndReload's store teardown.
    expect(getFileSyncContext(opened.documentId)).toBeDefined();
  });

  it("reloadFromDisk: refused, content unchanged, guard released", async () => {
    const filePath = await writeFile("watch.txt", "small");
    const opened = await openFromDisk(filePath);
    await fs.writeFile(filePath, SHORT_LINES);

    await expect(reloadFromDisk(opened.documentId, filePath, "txt")).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe("small");
    expect(isReloadInProgress(opened.documentId)).toBe(false);
  });

  it("reloadFromDisk: abortIf after the parse swaps nothing and releases the guard (#2610)", async () => {
    const filePath = await writeFile("abort.txt", "small");
    const opened = await openFromDisk(filePath);
    await fs.writeFile(filePath, "changed");

    await expect(
      reloadFromDisk(opened.documentId, filePath, "txt", { abortIf: () => true }),
    ).resolves.toBe(false);
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe("small");
    expect(isReloadInProgress(opened.documentId)).toBe(false);
  });

  it("the watcher flags, not overwrites, edits made while the reload parsed (#2610)", async () => {
    const filePath = await writeFile("slow-parse.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, "from disk");
    const adapter = getAdapter("txt");
    const realParse = adapter.parse.bind(adapter);
    // The user edits while a slow (worker) parse is in flight.
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      const doc = getOrCreateDocument(opened.documentId);
      withBrowser(doc, () => adapter.apply(doc, { format: "other", content: "typed", issues: [] }));
      markDirty(opened.documentId);
      return realParse(content);
    });

    try {
      await onChange();
    } finally {
      parseSpy.mockRestore();
    }
    const doc = getOrCreateDocument(opened.documentId);
    expect(extractText(doc)).toBe("typed");
    expect(readPendingConflict(doc)).toMatchObject({ kind: "external-edit" });
    expect(isReloadInProgress(opened.documentId)).toBe(false);
  });

  it("reloadFromDisk: a document closed during the parse is not swapped (#2610 review)", async () => {
    const filePath = await writeFile("closed.txt", "small");
    const opened = await openFromDisk(filePath);
    const doc = getOrCreateDocument(opened.documentId);
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    const realParse = adapter.parse.bind(adapter);
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      removeDoc(opened.documentId);
      return realParse(content);
    });
    try {
      await expect(reloadFromDisk(opened.documentId, filePath, "txt")).rejects.toMatchObject({
        code: "NO_DOCUMENT",
      });
    } finally {
      parseSpy.mockRestore();
    }
    expect(extractText(doc)).toBe("small");
    expect(isReloadInProgress(opened.documentId)).toBe(false);
  });

  it("a watcher delivery that finds a reload in progress runs when it ends (#2610 review)", async () => {
    const filePath = await writeFile("deferred.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    const adapter = getAdapter("txt");
    const realParse = adapter.parse.bind(adapter);
    await fs.writeFile(filePath, "first");
    // A second external write lands, and is delivered, while the first parses.
    let second: Promise<void> | undefined;
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      if (second === undefined) {
        await fs.writeFile(filePath, "second");
        second = onChange();
        await second;
      }
      return realParse(content);
    });
    try {
      await onChange();
      await vi.waitFor(() =>
        expect(extractText(getOrCreateDocument(opened.documentId))).toBe("second"),
      );
    } finally {
      parseSpy.mockRestore();
    }
    expect(isReloadInProgress(opened.documentId)).toBe(false);
  });

  it("a refused watcher reload still flags edits typed during its parse (#2610 review)", async () => {
    const filePath = await writeFile("refused-dirty.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, SHORT_LINES);
    const adapter = getAdapter("txt");
    const realParse = adapter.parse.bind(adapter);
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      const doc = getOrCreateDocument(opened.documentId);
      withBrowser(doc, () => adapter.apply(doc, { format: "other", content: "typed", issues: [] }));
      markDirty(opened.documentId);
      return realParse(content);
    });
    try {
      await onChange();
    } finally {
      parseSpy.mockRestore();
    }
    const doc = getOrCreateDocument(opened.documentId);
    expect(extractText(doc)).toBe("typed");
    expect(readPendingConflict(doc)).toMatchObject({ kind: "external-edit" });
    // The banner's Reload would be refused the same way, so the reason is told too.
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({ dedupKey: `reload-too-large:${opened.documentId}` }),
    );
  });

  it("reloadFromDisk: a registry entry replaced during the parse (rename, Save As) still reloads (#2610 review)", async () => {
    const filePath = await writeFile("replaced.txt", "small");
    const opened = await openFromDisk(filePath);
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    const realParse = adapter.parse.bind(adapter);
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      const entry = getOpenDocs().get(opened.documentId);
      if (entry) addDoc(opened.documentId, { ...entry });
      return realParse(content);
    });
    try {
      await expect(reloadFromDisk(opened.documentId, filePath, "txt")).resolves.toBe(true);
    } finally {
      parseSpy.mockRestore();
    }
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe("changed");
  });

  it("reloadFromDisk: a second reload started during the first's parse is skipped (#2610)", async () => {
    const filePath = await writeFile("overlap.txt", "small");
    const opened = await openFromDisk(filePath);
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    const realParse = adapter.parse.bind(adapter);
    let inner: Promise<boolean> | undefined;
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      inner ??= reloadFromDisk(opened.documentId, filePath, "txt");
      return realParse(content);
    });
    try {
      await expect(reloadFromDisk(opened.documentId, filePath, "txt")).resolves.toBe(true);
    } finally {
      parseSpy.mockRestore();
    }
    await expect(inner).resolves.toBe(false);
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe("changed");
    expect(isReloadInProgress(opened.documentId)).toBe(false);
  });

  it("a watcher reload refused as PARSE_BUSY is retried, not dropped (#2610 review)", async () => {
    const filePath = await writeFile("busy.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    const parseSpy = vi
      .spyOn(adapter, "parse")
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "PARSE_BUSY" }));
    try {
      await onChange();
      expect(extractText(getOrCreateDocument(opened.documentId))).toBe("small");
      await vi.waitFor(
        () => expect(extractText(getOrCreateDocument(opened.documentId))).toBe("changed"),
        { timeout: 5_000 },
      );
    } finally {
      parseSpy.mockRestore();
    }
    expect(notifyMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ dedupKey: `reload-error:${opened.documentId}` }),
    );
  });

  it("tandem_open force: a document closed during the parse is not swapped (#2610 review)", async () => {
    const filePath = await writeFile("force-closed.txt", "small");
    const opened = await openFromDisk(filePath);
    const doc = getOrCreateDocument(opened.documentId);
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    const realParse = adapter.parse.bind(adapter);
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      removeDoc(opened.documentId);
      return realParse(content);
    });
    try {
      await expect(openFromDisk(filePath, { force: true })).rejects.toMatchObject({
        code: "NO_DOCUMENT",
      });
    } finally {
      parseSpy.mockRestore();
    }
    expect(extractText(doc)).toBe("small");
  });

  it("tandem_open force: a Y.Doc swapped in during the parse is refused as retryable, not closed (#2610 review)", async () => {
    const filePath = await writeFile("force-swapped.txt", "small");
    const opened = await openFromDisk(filePath);
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    const realParse = adapter.parse.bind(adapter);
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      // Hocuspocus merges into a new Y.Doc and destroys the old one.
      const old = getDocument(opened.documentId);
      removeDocument(opened.documentId);
      old?.destroy();
      getOrCreateDocument(opened.documentId);
      return realParse(content);
    });
    try {
      await expect(openFromDisk(filePath, { force: true })).rejects.toMatchObject({
        code: "RELOAD_IN_PROGRESS",
      });
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("tandem_open force keeping edits parses the file once (#2610 review)", async () => {
    const filePath = await writeFile("force-once.txt", "small");
    const opened = await openFromDisk(filePath);
    const doc = getOrCreateDocument(opened.documentId);
    withBrowser(doc, () =>
      getAdapter("txt").apply(doc, { format: "other", content: "edited", issues: [] }),
    );
    markDirty(opened.documentId);
    await fs.writeFile(filePath, "changed");
    const parseSpy = vi.spyOn(getAdapter("txt"), "parse");
    try {
      await openFromDisk(filePath, { force: true, keepUnsavedEdits: {} });
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe("changed");
  });

  it("a deferred delivery for a document closed meanwhile reads nothing (#2610 review)", async () => {
    const filePath = await writeFile("closed-deferred.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, "changed");
    expect(acquireReloadGuard(opened.documentId)).toBe(true);
    await onChange();
    removeDoc(opened.documentId); // the Y.Doc stays in the provider map
    const parseSpy = vi.spyOn(getAdapter("txt"), "parse");
    try {
      releaseReloadGuard(opened.documentId);
      await new Promise((r) => setTimeout(r, 50));
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("a watcher reload whose Y.Doc was swapped during the parse retries against the new one", async () => {
    const filePath = await writeFile("swapped.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    // What reloadFromDisk throws when the document is open but its Y.Doc changed.
    const parseSpy = vi
      .spyOn(adapter, "parse")
      .mockRejectedValueOnce(Object.assign(new Error("swapped"), { code: "RELOAD_IN_PROGRESS" }));
    try {
      await onChange();
      await vi.waitFor(() =>
        expect(extractText(getOrCreateDocument(opened.documentId))).toBe("changed"),
      );
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("edits typed into a Y.Doc swapped in during the parse get the conflict banner there (#2610 review)", async () => {
    const filePath = await writeFile("swapped-dirty.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    const realParse = adapter.parse.bind(adapter);
    let fresh: Y.Doc | undefined;
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      removeDocument(opened.documentId);
      fresh = getOrCreateDocument(opened.documentId);
      const live = fresh;
      withBrowser(live, () =>
        adapter.apply(live, { format: "other", content: "typed", issues: [] }),
      );
      markDirty(opened.documentId);
      return realParse(content);
    });
    try {
      await onChange();
    } finally {
      parseSpy.mockRestore();
    }
    expect(fresh).toBe(getDocument(opened.documentId));
    expect(extractText(fresh as Y.Doc)).toBe("typed");
    expect(readPendingConflict(fresh as Y.Doc)).toMatchObject({ kind: "external-edit" });
  });

  it("a deferred delivery skips a change the guard holder's own save replaced (#2610 review)", async () => {
    const filePath = await writeFile("self-saved.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, "tandem's own save");
    expect(acquireReloadGuard(opened.documentId)).toBe(true);
    await onChange();
    vi.mocked(selfWroteSince).mockResolvedValueOnce(true);
    releaseReloadGuard(opened.documentId);
    await vi.waitFor(() =>
      expect(selfWroteSince).toHaveBeenCalledWith(filePath, expect.any(Number)),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe("small");
    expect(notifyMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "file-reloaded" }));
  });

  it("a renamed document's delivery is deferred apart from the old path's (#2610 review)", async () => {
    const oldPath = await writeFile("before-rename.txt", "small");
    const opened = await openFromDisk(oldPath);
    const onOld = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    expect(acquireReloadGuard(opened.documentId)).toBe(true);
    await fs.writeFile(oldPath, "old path changed");
    await onOld();
    // The rename: same id, another path, its own watcher.
    const newPath = await writeFile("after-rename.txt", "new path changed");
    const entry = getOpenDocs().get(opened.documentId);
    if (entry) addDoc(opened.documentId, { ...entry, filePath: newPath });
    wireFileWatcher(opened.documentId, newPath, "txt");
    const onNew = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await onNew();
    releaseReloadGuard(opened.documentId);
    await vi.waitFor(() =>
      expect(extractText(getOrCreateDocument(opened.documentId))).toBe("new path changed"),
    );
  });

  it("a retry scheduled before a rename does not reload from the old path (#2610 review)", async () => {
    const filePath = await writeFile("renamed-away.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    const parseSpy = vi
      .spyOn(adapter, "parse")
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "PARSE_BUSY" }));
    try {
      await onChange();
      // The rename lands before the retry: same id, another path.
      const entry = getOpenDocs().get(opened.documentId);
      if (entry) addDoc(opened.documentId, { ...entry, filePath: path.join(tmpDir, "new.txt") });
      await new Promise((r) => setTimeout(r, 2_500));
      expect(extractText(getOrCreateDocument(opened.documentId))).toBe("small");
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("reloadFromDisk: a file over MAX_FILE_SIZE is refused by its size before it is read", async () => {
    const filePath = await writeFile("grown.txt", "small");
    const opened = await openFromDisk(filePath);
    await fs.truncate(filePath, MAX_FILE_SIZE + 1);
    const readSpy = vi.spyOn(fs, "readFile");

    await expect(reloadFromDisk(opened.documentId, filePath, "txt")).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
      reason: "file-size",
    });
    expect(readSpy.mock.calls.some(([p]) => p === path.resolve(filePath))).toBe(false);
    readSpy.mockRestore();
  });

  it("counts the history a reload leaves behind, not just the new content", async () => {
    // Each half fits on its own; the second reload's tombstones push it over.
    const half = "x\n".repeat(1400);
    const filePath = await writeFile("history.txt", half);
    const opened = await openPinned(filePath);
    const before = extractText(getOrCreateDocument(opened.documentId));
    const fresh = docWith(half.replaceAll("x", "y"), PINNED_CLIENT_ID);
    expect(syncStateBytes(fresh)).toBeLessThan(MAX_DOCUMENT_STATE_BYTES);
    fresh.destroy();

    await fs.writeFile(filePath, half.replaceAll("x", "y"));
    await expect(reloadFromDisk(opened.documentId, filePath, "txt")).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
      message: expect.stringMatching(/editing history/),
    });
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe(before);
  });

  it("the watcher pushes a dedicated notice and raises no conflict on a clean document", async () => {
    const filePath = await writeFile("watched.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, SHORT_LINES);

    await onChange();
    const doc = getOrCreateDocument(opened.documentId);
    expect(readPendingConflict(doc)).toBeUndefined();
    expect(extractText(doc)).toBe("small");
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: opened.documentId,
        message: expect.stringMatching(/too large to load/),
      }),
    );
  });

  it("restoreDocumentFromBackup refuses an oversized backup before writing it", async () => {
    const filePath = await writeFile("restore.txt", "small");
    const opened = await openFromDisk(filePath);
    const name = "restore-20260101-100000-aaaaaaaa.txt";
    const snapshotPath = docBackupSnapshotPath(filePath, resolveAppDataDir(), name);
    expect(snapshotPath).not.toBeNull();
    await fs.mkdir(path.dirname(snapshotPath as string), { recursive: true });
    await fs.writeFile(snapshotPath as string, SHORT_LINES);

    await expect(restoreDocumentFromBackup(opened.documentId, name)).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    expect(await fs.readFile(filePath, "utf-8")).toBe("small");
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe("small");
  });

  it("a restore's reload swaps in what its check parsed, with no parse after the write (#2610 review)", async () => {
    const filePath = await writeFile("reuse.md", "# small\n");
    const opened = await openFromDisk(filePath);
    const name = "reuse-20260101-100000-dddddddd.md";
    const snapshotPath = docBackupSnapshotPath(filePath, resolveAppDataDir(), name) as string;
    await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
    await fs.writeFile(snapshotPath, "# restored\n");
    const adapter = getAdapter("md");
    const realParse = adapter.parse.bind(adapter);
    let written = false;
    const parseSpy = vi.spyOn(adapter, "parse").mockImplementation(async (content) => {
      // A parse after the write could be refused (time, memory, a full queue).
      if (written) throw new Error("parsed after the restore's write");
      return realParse(content);
    });
    const recordSpy = vi.mocked(recordSelfWrite).mockImplementation(() => {
      written = true;
    });
    try {
      await restoreDocumentFromBackup(opened.documentId, name);
    } finally {
      parseSpy.mockRestore();
      recordSpy.mockReset();
    }
    expect(written).toBe(true);
    expect(extractText(getOrCreateDocument(opened.documentId))).toContain("restored");
  });

  it("a restore whose reload meets a tab's Y.Doc swap says the backup is on disk (#2610 review)", async () => {
    const filePath = await writeFile("restore-swap.md", "# small\n");
    const opened = await openFromDisk(filePath);
    const name = "restore-swap-20260101-100000-eeeeeeee.md";
    const snapshotPath = docBackupSnapshotPath(filePath, resolveAppDataDir(), name) as string;
    await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
    await fs.writeFile(snapshotPath, "# restored\n");
    let written = false;
    const recordSpy = vi.mocked(recordSelfWrite).mockImplementation(() => {
      written = true;
    });
    const realStat = fs.stat.bind(fs);
    const statSpy = vi.spyOn(fs, "stat").mockImplementation(async (p, ...rest) => {
      if (written && p === path.resolve(filePath)) {
        // The reload's stat: a tab connects, and Hocuspocus swaps the Y.Doc.
        written = false;
        const old = getDocument(opened.documentId);
        removeDocument(opened.documentId);
        old?.destroy();
        getOrCreateDocument(opened.documentId);
      }
      return realStat(p, ...(rest as []));
    });
    try {
      await expect(restoreDocumentFromBackup(opened.documentId, name)).rejects.toMatchObject({
        code: "RELOAD_IN_PROGRESS",
        message: expect.stringContaining("The restored file is on disk"),
      });
    } finally {
      statSpy.mockRestore();
      recordSpy.mockReset();
    }
    expect(await fs.readFile(filePath, "utf-8")).toBe("# restored\n");
  });

  it("a retry from before a close and reopen does not act on the reopened document (#2610 review)", async () => {
    const filePath = await writeFile("reopened.txt", "small");
    const opened = await openFromDisk(filePath);
    const onChange = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, "changed");
    const adapter = getAdapter("txt");
    const parseSpy = vi
      .spyOn(adapter, "parse")
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "PARSE_BUSY" }));
    try {
      await onChange();
      removeDoc(opened.documentId);
      await openFromDisk(filePath); // the reopen reads "changed" itself
      parseSpy.mockClear();
      await new Promise((r) => setTimeout(r, 2_500));
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
    expect(notifyMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "file-reloaded" }));
  });

  it("a reopened document's deferred delivery is not dropped behind the old watcher's (#2610 review)", async () => {
    const filePath = await writeFile("reopen-deferred.txt", "small");
    const opened = await openFromDisk(filePath);
    const onOld = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    expect(acquireReloadGuard(opened.documentId)).toBe(true);
    await fs.writeFile(filePath, "second");
    await onOld(); // deferred
    removeDoc(opened.documentId); // the close
    removeDocument(opened.documentId);
    await openFromDisk(filePath);
    const onNew = watchFileMock.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await fs.writeFile(filePath, "third");
    await onNew(); // deferred too, apart from the old one
    releaseReloadGuard(opened.documentId);
    await vi.waitFor(() =>
      expect(extractText(getOrCreateDocument(opened.documentId))).toBe("third"),
    );
  });

  it("restoreDocumentFromBackup refuses a backup over MAX_FILE_SIZE by its size", async () => {
    const filePath = await writeFile("restore-big.txt", "small");
    const opened = await openFromDisk(filePath);
    const name = "restore-big-20260101-100000-bbbbbbbb.txt";
    const snapshotPath = docBackupSnapshotPath(filePath, resolveAppDataDir(), name) as string;
    await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
    await fs.writeFile(snapshotPath, "");
    await fs.truncate(snapshotPath, MAX_FILE_SIZE + 1);

    await expect(restoreDocumentFromBackup(opened.documentId, name)).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
      reason: "file-size",
    });
    expect(await fs.readFile(filePath, "utf-8")).toBe("small");
  });
});

/**
 * #2621 review: a refusal must come before anything the action writes first.
 * Each action below keeps the document's unsaved edits (ADR-057) and, for a
 * restore, snapshots the file on disk; a size refusal after those used to
 * leave an `-unsaved` backup (recorded unseen for Claude) for a discard that
 * never happened.
 */
describe("a refused reload keeps and snapshots nothing", () => {
  async function dirtyOpen(name: string): Promise<{ filePath: string; id: string }> {
    const filePath = await writeFile(name, "small");
    const opened = await openFromDisk(filePath);
    const doc = getOrCreateDocument(opened.documentId);
    withBrowser(doc, () =>
      getAdapter("txt").apply(doc, { format: "other", content: "edited", issues: [] }),
    );
    markDirty(opened.documentId);
    return { filePath, id: opened.documentId };
  }

  const backupNames = async (filePath: string) =>
    (await listDocBackups(filePath, resolveAppDataDir())).map((b) => b.name);

  it("a restore keeping unsaved edits", async () => {
    const { filePath, id } = await dirtyOpen("refused-restore.txt");
    const name = "refused-restore-20260101-100000-cccccccc.txt";
    const snapshotPath = docBackupSnapshotPath(filePath, resolveAppDataDir(), name) as string;
    await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
    await fs.writeFile(snapshotPath, SHORT_LINES);

    await expect(
      restoreDocumentFromBackup(id, name, { keepUnsavedEdits: true }),
    ).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(await backupNames(filePath)).toEqual([name]);
    expect(await fs.readFile(filePath, "utf-8")).toBe("small");
  });

  it("tandem_open force keeping unsaved edits", async () => {
    const { filePath, id } = await dirtyOpen("refused-force.txt");
    await fs.writeFile(filePath, SHORT_LINES);
    const holder = {};

    await expect(
      openFromDisk(filePath, { force: true, keepUnsavedEdits: holder }),
    ).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(await backupNames(filePath)).toEqual([]);
    expect(extractText(getOrCreateDocument(id))).toBe("edited");
  });

  it("the conflict banner's Reload", async () => {
    const { filePath, id } = await dirtyOpen("refused-conflict.txt");
    await fs.writeFile(filePath, SHORT_LINES);
    const doc = getOrCreateDocument(id);
    flagExternalConflict(id, doc, filePath, {
      kind: "external-edit",
      diskChanged: true,
      detectedAt: Date.now(),
    });

    await expect(resolveExternalConflict(id, "reload")).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    expect(await backupNames(filePath)).toEqual([]);
    expect(extractText(doc)).toBe("edited");
    expect(readPendingConflict(doc)).toBeDefined();
  });
});

/**
 * The restore's second check, just before the write: the backups' awaits are
 * long enough for edits to arrive, and a document they push over the limit is
 * refused with the file untouched and the kept backup named in the error.
 */
describe("a restore re-checks just before its write", () => {
  it("refuses when the document grew past the limit during the backups, naming the kept edits", async () => {
    const filePath = await writeFile("grew-before-write.txt", "small");
    const opened = await openPinned(filePath);
    const doc = getOrCreateDocument(opened.documentId);
    withBrowser(doc, () =>
      getAdapter("txt").apply(doc, { format: "other", content: "edited", issues: [] }),
    );
    markDirty(opened.documentId);
    const backup = "y\n".repeat(1000);
    const name = "grew-before-write-20260101-100000-eeeeeeee.txt";
    const snapshotPath = docBackupSnapshotPath(filePath, resolveAppDataDir(), name) as string;
    await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
    await fs.writeFile(snapshotPath, backup);
    // Runs between the two checks, after the edits were kept: the user types a lot.
    let grownBytes = 0;
    vi.mocked(snapshotBeforeFirstWrite).mockImplementationOnce(async () => {
      withBrowser(doc, () =>
        getAdapter("txt").apply(doc, { format: "other", content: "x\n".repeat(1400), issues: [] }),
      );
      grownBytes = syncStateBytes(doc);
      return { kind: "skipped" } as never;
    });

    const err = await restoreDocumentFromBackup(opened.documentId, name, {
      keepUnsavedEdits: true,
      actor: "user",
    }).catch((e: unknown) => e as Error & { code?: string; keptBackupNote?: string });

    // The premise: the growth alone puts the document over the limit.
    expect(grownBytes).toBeGreaterThan(MAX_DOCUMENT_STATE_BYTES);
    expect(err).toMatchObject({ code: "FILE_TOO_LARGE" });
    expect((err as { keptBackupNote?: string }).keptBackupNote).toMatch(/Version history/);
    expect(await fs.readFile(filePath, "utf-8")).toBe("small");
  });
});

/**
 * #2621 review: a restore checks before its write; its reload then must not
 * refuse, or the backup's bytes sit on disk under the old content (#1310's
 * split). Edits typed between the check and the reload are what could tip it.
 */
describe("a restore's reload does not refuse after the file is written", () => {
  it("restores even when the document grew between the pre-write check and the reload", async () => {
    const half = "x\n".repeat(1400);
    const backup = "y\n".repeat(1000);
    const filePath = await writeFile("grew.txt", "small");
    const opened = await openFromDisk(filePath);
    const doc = getOrCreateDocument(opened.documentId);
    const name = "grew-20260101-100000-dddddddd.txt";
    const snapshotPath = docBackupSnapshotPath(filePath, resolveAppDataDir(), name) as string;
    await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
    await fs.writeFile(snapshotPath, backup);
    // Runs after the write and before the reload: the user types a lot.
    vi.mocked(recordSelfWrite).mockImplementationOnce(() => {
      withBrowser(doc, () =>
        getAdapter("txt").apply(doc, { format: "other", content: half, issues: [] }),
      );
    });

    await restoreDocumentFromBackup(opened.documentId, name);
    // The file and the document agree: both hold the backup.
    expect(await fs.readFile(filePath, "utf-8")).toBe(backup);
    expect(extractText(doc)).toBe(extractText(docWith(backup)));
  });
});
