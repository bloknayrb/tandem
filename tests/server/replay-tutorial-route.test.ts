/**
 * `POST /api/replay-tutorial` — Settings > Replay tutorial restores the
 * ORIGINAL welcome text (#2605).
 *
 * The bug class: Replay reopening the user's edited `welcome.md` instead of
 * the text Tandem shipped. These cases pin that the route leaves the pristine
 * bytes on disk and in the document, keeps the user's copy in Version history
 * (refusing when it cannot), takes no file or text from the caller, and resets
 * the tutorial seeds.
 *
 * `TANDEM_DATA_DIR` points `resolveWelcomeSamplePath()` at a per-test tmp dir,
 * so no case touches the repo's tracked `sample/welcome.md`. Under vitest there
 * is no build define, so the pristine text is that tracked file, read-only.
 */

import fsSync from "fs";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-replay-${cryptoMod.randomUUID()}`);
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
// A session save that fails must not fail the replay (the text is restored, the envelope kept).
const sessionSave = vi.hoisted(() => ({ fail: false }));
// A read-only directory (an npm package dir): the OS refuses the document write.
const docWrite = vi.hoisted(() => ({
  refuse: false,
  // Runs once right after welcome.md is written: between the write and the reload's swap.
  afterWrite: undefined as undefined | (() => Promise<void>),
}));
vi.mock(import("../../src/server/file-io/index.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    atomicWrite: async (...args: Parameters<typeof actual.atomicWrite>) => {
      if (docWrite.refuse && String(args[0]).endsWith("welcome.md")) {
        throw Object.assign(new Error("read-only"), { code: "EACCES" });
      }
      await actual.atomicWrite(...args);
      const hook = docWrite.afterWrite;
      docWrite.afterWrite = undefined;
      if (hook && String(args[0]).endsWith("welcome.md")) await hook();
    },
  };
});
// An autosave landing in the restore's awaits: runs once while the kept edits are marked newest,
// after the "disk already holds the original" check and before the write.
const midRestore = vi.hoisted(() => ({
  hook: undefined as undefined | (() => Promise<void>),
  // Runs once as the unsaved edits are kept: before the disk snapshot.
  keepHook: undefined as undefined | (() => Promise<void>),
}));
vi.mock(import("../../src/server/file-io/doc-backup.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    snapshotUnsavedEdits: async (...args: Parameters<typeof actual.snapshotUnsavedEdits>) => {
      const hook = midRestore.keepHook;
      midRestore.keepHook = undefined;
      const result = await actual.snapshotUnsavedEdits(...args);
      if (hook) await hook();
      return result;
    },
    markSnapshotNewest: async (...args: Parameters<typeof actual.markSnapshotNewest>) => {
      const hook = midRestore.hook;
      midRestore.hook = undefined;
      if (hook) await hook();
      return actual.markSnapshotNewest(...args);
    },
  };
});
vi.mock(import("../../src/server/session/manager.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    saveSession: async (...args: Parameters<typeof actual.saveSession>) => {
      if (sessionSave.fail) throw new Error("disk full");
      return actual.saveSession(...args);
    },
    // The minute timer would save a test's unsaved edits when a loaded run outlasts it.
    startAutoSave: () => {},
  };
});
vi.mock(import("../../src/server/integrations/acl-win.js"), () => ({
  setRestrictiveAcl: vi.fn().mockResolvedValue(undefined),
}));

import type { Request, Response } from "express";
import { markDirty } from "../../src/server/documents/dirty.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import { removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import {
  restoreDocumentFromBackup,
  restoreWelcomeDocument,
} from "../../src/server/documents/reload-family.js";
import { assertReplaceable } from "../../src/server/documents/replace-content.js";
import {
  _resetDocBackupGateForTests,
  docBackupSnapshotPath,
  docBackupsRoot,
  listDocBackups,
  snapshotBeforeFirstWrite,
} from "../../src/server/file-io/doc-backup.js";
import { getAdapter } from "../../src/server/file-io/index.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { sendEditorBackupFailed } from "../../src/server/mcp/routes/_shared.js";
import { handleReplayTutorial } from "../../src/server/mcp/routes/replay-tutorial.js";
import { TUTORIAL_ANNOTATIONS } from "../../src/server/mcp/tutorial-annotations.js";
import { pushNotification } from "../../src/server/notifications.js";
import { resolveAppDataDir } from "../../src/server/platform.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withMcp } from "../../src/shared/origins.js";
import type { Annotation } from "../../src/shared/types.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { makeMarkdownDoc } from "../helpers/ydoc-factory.js";

const PRISTINE = fsSync.readFileSync(
  path.join(import.meta.dirname, "..", "..", "sample", "welcome.md"),
  "utf8",
);
const EDITED = `${PRISTINE.replace("simplify onboarding", "streamline onboarding")}\nMy own line.\n`;

let tmpDir: string;
let welcome: string;
const originalDataDir = process.env.TANDEM_DATA_DIR;

beforeEach(async () => {
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  setActiveDocId(null);
  midRestore.hook = undefined;
  midRestore.keepHook = undefined;
  docWrite.afterWrite = undefined;
  _resetDocBackupGateForTests();
  vi.clearAllMocks();
  tmpDir = fsSync.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-replay-")));
  process.env.TANDEM_DATA_DIR = tmpDir;
  welcome = path.join(tmpDir, "sample", "welcome.md");
  await fs.rm(docBackupsRoot(resolveAppDataDir()), { recursive: true, force: true });
});

afterEach(async () => {
  if (originalDataDir === undefined) delete process.env.TANDEM_DATA_DIR;
  else process.env.TANDEM_DATA_DIR = originalDataDir;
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

const req = (headers: Record<string, string> = { origin: "http://127.0.0.1:5173" }): Request =>
  ({
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    query: {},
    body: undefined,
  }) as unknown as Request;

async function writeWelcome(content: string): Promise<void> {
  await fs.mkdir(path.dirname(welcome), { recursive: true });
  await fs.writeFile(welcome, content);
}

async function replay(r: Request = req()) {
  const res = mockRes();
  await handleReplayTutorial(r, res);
  return res;
}

type ReplayData = { documentId: string; resetSeedIds: string[] };
const dataOf = (res: { _json: unknown }) => (res._json as { data: ReplayData }).data;

/** The document's text compared as text, through the same parser on both sides. */
function pristineText(): string {
  const doc = makeMarkdownDoc(PRISTINE);
  try {
    return extractText(doc);
  } finally {
    doc.destroy();
  }
}

function seeds(id: string): Annotation[] {
  const map = getOrCreateDocument(id).getMap(Y_MAP_ANNOTATIONS);
  return TUTORIAL_ANNOTATIONS.map((d) => map.get(d.id) as Annotation);
}

async function giveEdits(id: string, edited: string): Promise<void> {
  const doc = getOrCreateDocument(id);
  const adapter = getAdapter("md");
  const prepared = await adapter.parse(edited);
  withMcp(doc, () => adapter.apply(doc, prepared, { fileName: "welcome.md" }));
  markDirty(id);
}

describe("gates (CSRF: the route reads no body, so a simple POST reaches it)", () => {
  it.each([
    ["a foreign origin", { origin: "https://evil.example", "content-type": "text/plain" }],
    ["no origin", { "content-type": "text/plain" }],
  ])("refuses %s with 403 and leaves welcome.md untouched", async (_label, headers) => {
    await writeWelcome(EDITED);
    const before = await fs.stat(welcome);

    const res = await replay(req(headers));

    expect(res._status).toBe(403);
    expect(await fs.readFile(welcome, "utf8")).toBe(EDITED);
    expect((await fs.stat(welcome)).mtimeMs).toBe(before.mtimeMs);
    expect(getOpenDocs().size).toBe(0);
  });

  it("refuses a non-loopback caller", async () => {
    await writeWelcome(EDITED);
    const r = req();
    (r as unknown as { socket: { remoteAddress: string } }).socket.remoteAddress = "192.168.1.9";
    const res = await replay(r);
    expect(res._status).toBe(403);
    expect(await fs.readFile(welcome, "utf8")).toBe(EDITED);
  });
});

describe("restoring the original text", () => {
  it("restores an edited welcome.md that was not open, and keeps the user's copy in Version history", async () => {
    await writeWelcome(EDITED);

    const res = await replay();

    expect(res._status).toBe(200);
    const { documentId, resetSeedIds } = dataOf(res);
    expect(await fs.readFile(welcome, "utf8")).toBe(PRISTINE);
    expect(extractText(getOrCreateDocument(documentId))).toBe(pristineText());
    expect(resetSeedIds.sort()).toEqual(
      // The open injected every seed; the user's own are theirs and stay as they are.
      TUTORIAL_ANNOTATIONS.filter((d) => d.author !== "user")
        .map((d) => d.id)
        .sort(),
    );

    const backups = await listDocBackups(welcome, resolveAppDataDir());
    const disk = backups.filter((b) => b.kind === "disk");
    expect(disk).toHaveLength(1);
    const kept = await fs.readFile(
      docBackupSnapshotPath(welcome, resolveAppDataDir(), disk[0]!.name)!,
      "utf8",
    );
    expect(kept).toBe(EDITED);
  });

  it("resets accepted and dismissed seeds to pending", async () => {
    await writeWelcome(PRISTINE);
    const opened = await openFromDisk(welcome);
    const map = getOrCreateDocument(opened.documentId).getMap(Y_MAP_ANNOTATIONS);
    for (const id of ["tutorial-suggest-1", "tutorial-comment-1"]) {
      const rec = map.get(id) as Annotation;
      map.set(id, { ...rec, status: "accepted", rev: (rec.rev ?? 1) + 1 } as Annotation);
    }

    const res = await replay();

    expect(res._status).toBe(200);
    for (const seed of seeds(opened.documentId)) expect(seed.status, seed.id).toBe("pending");
  });

  it("keeps unsaved edits in Version history before discarding them", async () => {
    await writeWelcome(EDITED);
    const opened = await openFromDisk(welcome);
    await giveEdits(opened.documentId, `${EDITED}\nTyped, not saved.\n`);

    const res = await replay();

    expect(res._status).toBe(200);
    const unsaved = (await listDocBackups(welcome, resolveAppDataDir())).filter(
      (b) => b.kind === "unsaved",
    );
    expect(unsaved).toHaveLength(1);
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe(pristineText());
  });

  it("keeps no copy of a file that already holds the original text, and keeps the unsaved edits", async () => {
    await writeWelcome(PRISTINE);
    const opened = await openFromDisk(welcome);
    await giveEdits(opened.documentId, EDITED);

    const res = await replay();

    expect(res._status).toBe(200);
    expect(await fs.readFile(welcome, "utf8")).toBe(PRISTINE);
    expect(extractText(getOrCreateDocument(opened.documentId))).toBe(pristineText());
    const kinds = (await listDocBackups(welcome, resolveAppDataDir())).map((b) => b.kind);
    expect(kinds).toEqual(["unsaved"]);
  });

  it("refuses, leaving the autosaved file alone, when an autosave lands after the no-backup check", async () => {
    await writeWelcome(PRISTINE);
    const opened = await openFromDisk(welcome);
    await giveEdits(opened.documentId, EDITED);
    const autosaved = `${EDITED}Typed during the replay.\n`;
    midRestore.hook = () => fs.writeFile(welcome, autosaved);

    const res = await replay();

    expect(res._status).toBe(409);
    expect((res._json as { error: string }).error).toBe("CONFLICT");
    expect(await fs.readFile(welcome, "utf8")).toBe(autosaved);
  });

  it("refuses, leaving the autosaved file alone, when an autosave lands after an edited copy was backed up", async () => {
    await writeWelcome(EDITED);
    const opened = await openFromDisk(welcome);
    await giveEdits(opened.documentId, `${EDITED}Unsaved.\n`);
    const autosaved = `${EDITED}Unsaved.\nTyped during the replay.\n`;
    midRestore.hook = () => fs.writeFile(welcome, autosaved);

    const res = await replay();

    expect(res._status).toBe(409);
    expect((res._json as { error: string }).error).toBe("CONFLICT");
    expect(await fs.readFile(welcome, "utf8")).toBe(autosaved);
  });

  it("accepts a refused write when the file already holds the original text (a read-only npm dir)", async () => {
    await writeWelcome(PRISTINE);
    docWrite.refuse = true;
    try {
      const res = await replay();
      expect(res._status).toBe(200);
      expect(await fs.readFile(welcome, "utf8")).toBe(PRISTINE);
    } finally {
      docWrite.refuse = false;
    }
  });

  it("does not accept a refused write over an edited copy", async () => {
    await writeWelcome(EDITED);
    docWrite.refuse = true;
    try {
      const res = await replay();
      expect(res._status).not.toBe(200);
      expect(await fs.readFile(welcome, "utf8")).toBe(EDITED);
    } finally {
      docWrite.refuse = false;
    }
  });

  it("still answers 200 when the session file cannot be saved", async () => {
    await writeWelcome(EDITED);
    sessionSave.fail = true;
    const errors = vi.spyOn(console, "error");
    try {
      const res = await replay();
      expect(res._status).toBe(200);
      expect(await fs.readFile(welcome, "utf8")).toBe(PRISTINE);
      expect(errors.mock.calls.some((c) => String(c[0]).includes("session save failed"))).toBe(
        true,
      );
    } finally {
      sessionSave.fail = false;
      errors.mockRestore();
    }
  });

  it("backs up the original text saved with CRLF line endings and a BOM: those bytes are the user's", async () => {
    const crlf = `\uFEFF${PRISTINE.replace(/\n/g, "\r\n")}`;
    await writeWelcome(crlf);

    const res = await replay();

    expect(res._status).toBe(200);
    expect(await fs.readFile(welcome, "utf8")).toBe(PRISTINE);
    const [backup] = await listDocBackups(welcome, resolveAppDataDir());
    expect(backup?.kind).toBe("disk");
  });

  it("re-mints a pre-#1725 Claude highlight under the highlight seed's key as the user's", async () => {
    await writeWelcome(PRISTINE);
    const opened = await openFromDisk(welcome);
    const doc = getOrCreateDocument(opened.documentId);
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    const highlight = TUTORIAL_ANNOTATIONS.find((d) => d.type === "highlight");
    if (!highlight) throw new Error("no highlight seed");
    const stored = map.get(highlight.id) as Annotation;
    withMcp(doc, () => map.set(highlight.id, { ...stored, author: "claude" }));

    const res = await replay();

    expect(res._status).toBe(200);
    expect(dataOf(res).resetSeedIds).toContain(highlight.id);
    expect((map.get(highlight.id) as Annotation).author).toBe("user");
  });

  it("leaves the user's own tutorial seeds as they made them, and resets Claude's", async () => {
    await writeWelcome(PRISTINE);
    const opened = await openFromDisk(welcome);
    const map = getOrCreateDocument(opened.documentId).getMap(Y_MAP_ANNOTATIONS);
    const userSeeds = TUTORIAL_ANNOTATIONS.filter((d) => d.author === "user").map((d) => d.id);
    expect(userSeeds.length).toBeGreaterThan(0);
    for (const id of userSeeds) {
      const rec = map.get(id) as Annotation;
      map.set(id, { ...rec, content: "My own words", rev: (rec.rev ?? 1) + 1 } as Annotation);
    }
    const claude = "tutorial-suggest-1";
    const rec = map.get(claude) as Annotation;
    map.set(claude, { ...rec, status: "accepted", rev: (rec.rev ?? 1) + 1 } as Annotation);

    const { resetSeedIds } = dataOf(await replay());

    for (const id of userSeeds) {
      expect((map.get(id) as Annotation).content, id).toBe("My own words");
      expect(resetSeedIds).not.toContain(id);
    }
    expect((map.get(claude) as Annotation).status).toBe("pending");
  });

  it("re-anchors a kept user seed that holds a stale offset on its shipped text", async () => {
    await writeWelcome(PRISTINE);
    const opened = await openFromDisk(welcome);
    const doc = getOrCreateDocument(opened.documentId);
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    const highlight = TUTORIAL_ANNOTATIONS.find((d) => d.type === "highlight");
    if (!highlight) throw new Error("no highlight seed");
    const { relRange: _drop, ...stored } = map.get(highlight.id) as Annotation;
    const stale = { from: stored.range.from - 4, to: stored.range.to - 4 };
    map.set(highlight.id, { ...stored, range: stale, content: "Mine" } as Annotation);

    expect((await replay())._status).toBe(200);

    const after = map.get(highlight.id) as Annotation;
    expect(extractText(doc).slice(after.range.from, after.range.to)).toBe(highlight.targetText);
    expect(after.content).toBe("Mine");
    expect(after.relRange).toBeDefined();
  });

  it("refuses with 409 and leaves the text unchanged when the user's copy cannot be backed up", async () => {
    await writeWelcome(EDITED);
    // The backups root is a FILE, so no snapshot can be written under it.
    const root = docBackupsRoot(resolveAppDataDir());
    await fs.mkdir(path.dirname(root), { recursive: true });
    await fs.writeFile(root, "not a directory");
    try {
      const res = await replay();

      expect(res._status).toBe(409);
      expect((res._json as { error: string }).error).toBe("BACKUP_FAILED");
      expect(await fs.readFile(welcome, "utf8")).toBe(EDITED);
      // No "Saving is unaffected" toast contradicting the refusal.
      const messages = vi.mocked(pushNotification).mock.calls.map((c) => c[0].message);
      expect(messages.some((m) => m.includes("Saving is unaffected"))).toBe(false);
    } finally {
      await fs.rm(root, { force: true });
    }
  });
});

describe("guards below the route", () => {
  it("refuses to restore a document that is not welcome.md, writing nothing", async () => {
    const other = path.join(tmpDir, "notes.md");
    await fs.writeFile(other, "My notes.\n");
    const opened = await openFromDisk(other);

    await expect(restoreWelcomeDocument(opened.documentId, PRISTINE)).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
    expect(await fs.readFile(other, "utf8")).toBe("My notes.\n");
    expect(getOrCreateDocument(opened.documentId).getMap(Y_MAP_ANNOTATIONS).size).toBe(0);
  });

  it("does not take a folder merely ending in 'sample' for the welcome document", async () => {
    const lookalike = path.join(tmpDir, "mysample", "welcome.md");
    await fs.mkdir(path.dirname(lookalike), { recursive: true });
    await fs.writeFile(lookalike, "Not the tutorial.\n");
    const opened = await openFromDisk(lookalike);

    await expect(restoreWelcomeDocument(opened.documentId, PRISTINE)).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
    expect(await fs.readFile(lookalike, "utf8")).toBe("Not the tutorial.\n");
  });

  it("does not recreate or save a welcome tab closed after the write", async () => {
    await writeWelcome(EDITED);
    const opened = await openFromDisk(welcome);
    const id = opened.documentId;
    await giveEdits(id, `${EDITED}Unsaved.\n`);
    // Typing after the write makes the swap keep edits (file I/O), and the tab closes meanwhile.
    docWrite.afterWrite = async () => {
      await giveEdits(id, `${EDITED}Unsaved.\nTyped after the write.\n`);
      midRestore.keepHook = async () => {
        removeDoc(id);
      };
    };

    const res = await replay();

    expect(res._status).toBe(404);
    expect((res._json as { error: string }).error).toBe("NO_DOCUMENT");
    expect(getOpenDocs().has(id)).toBe(false);
    expect(await fs.readFile(welcome, "utf8")).toBe(PRISTINE);
  });

  it("a backup restore still writes the backup back over a file deleted mid-restore", async () => {
    const notes = path.join(tmpDir, "notes.md");
    await fs.writeFile(notes, "Backed up.\n");
    await snapshotBeforeFirstWrite(notes, { appDataDir: resolveAppDataDir(), ignoreRunGate: true });
    const [backup] = await listDocBackups(notes, resolveAppDataDir());
    if (!backup) throw new Error("no backup");
    await fs.writeFile(notes, "Edited.\n");
    const opened = await openFromDisk(notes);
    await giveEdits(opened.documentId, "Edited, unsaved.\n");
    midRestore.hook = () => fs.rm(notes); // as the kept edits are marked newest

    await restoreDocumentFromBackup(opened.documentId, backup.name, {
      keepUnsavedEdits: true,
      actor: "user",
    });

    expect(await fs.readFile(notes, "utf8")).toBe("Backed up.\n");
  });

  it("refuses a document that is not open", () => {
    expect(() => assertReplaceable("no-such-doc")).toThrow(
      expect.objectContaining({ code: "NO_DOCUMENT" }),
    );
  });

  it("carries the kept-edits sentence through the fixed BACKUP_FAILED message", () => {
    const res = mockRes();
    const err = Object.assign(new Error("x"), {
      code: "BACKUP_FAILED",
      keptBackupNote: "Your unsaved edits are in Version history.",
    });
    expect(sendEditorBackupFailed(res, err, "Couldn't keep a copy.")).toBe(true);
    expect((res._json as { message: string }).message).toBe(
      "Couldn't keep a copy. Your unsaved edits are in Version history.",
    );
  });
});

describe("a missing welcome.md", () => {
  it("is refused, writing nothing, when it is deleted during the replay", async () => {
    await writeWelcome(EDITED);
    const opened = await openFromDisk(welcome);
    await giveEdits(opened.documentId, `${EDITED}Unsaved.\n`);
    midRestore.keepHook = () => fs.rm(welcome);

    const res = await replay();

    expect(res._status).toBe(409);
    expect((res._json as { error: string }).error).toBe("CONFLICT");
    await expect(fs.lstat(welcome)).rejects.toMatchObject({ code: "ENOENT" });
    expect(extractText(getOrCreateDocument(opened.documentId))).not.toBe(pristineText());
  });

  it("is refused, not recreated, while its tab is still open", async () => {
    await writeWelcome(EDITED);
    const opened = await openFromDisk(welcome);
    await fs.rm(welcome);

    const res = await replay();

    expect(res._status).toBe(409);
    await expect(fs.lstat(welcome)).rejects.toMatchObject({ code: "ENOENT" });
    expect(extractText(getOrCreateDocument(opened.documentId))).not.toBe(pristineText());
  });

  it("is refused while its tab is open even when the whole sample folder was deleted", async () => {
    await writeWelcome(EDITED);
    const opened = await openFromDisk(welcome);
    await fs.rm(path.dirname(welcome), { recursive: true });

    const res = await replay();

    expect(res._status).toBe(409);
    await expect(fs.lstat(path.dirname(welcome))).rejects.toMatchObject({ code: "ENOENT" });
    expect(extractText(getOrCreateDocument(opened.documentId))).not.toBe(pristineText());
  });

  it("answers a readable NOT_FOUND, creating nothing, when the folder above sample is missing", async () => {
    const gone = path.join(tmpDir, "no-such-dir");
    process.env.TANDEM_DATA_DIR = gone;

    const res = await replay();

    expect(res._status).toBe(404);
    expect((res._json as { error: string }).error).toBe("NOT_FOUND");
    expect(fsSync.existsSync(gone)).toBe(false);
  });

  it("is recreated from the original text", async () => {
    const res = await replay();

    expect(res._status).toBe(200);
    expect(await fs.readFile(welcome, "utf8")).toBe(PRISTINE);
    expect(dataOf(res).resetSeedIds).toHaveLength(
      TUTORIAL_ANNOTATIONS.filter((d) => d.author !== "user").length,
    );
  });

  it.skipIf(process.platform === "win32")(
    "is not created through a dangling symbolic link",
    async () => {
      const target = path.join(tmpDir, "elsewhere", "CLAUDE.md");
      await fs.mkdir(path.dirname(welcome), { recursive: true });
      await fs.symlink(target, welcome);

      const res = await replay();

      expect(res._status).not.toBe(200);
      expect(fsSync.existsSync(target)).toBe(false);
    },
  );
});
