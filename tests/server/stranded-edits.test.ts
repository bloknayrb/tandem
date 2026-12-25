/**
 * Unsaved edits whose document can no longer be reopened (#2619): copied into a
 * backup, announced once, and never deleted before the user was told.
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
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-stranded-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});
vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
  recordSelfWrite: vi.fn(),
}));
// The worker itself is covered by session-text-worker.test.ts.
vi.mock(import("../../src/server/file-io/md-parse"), async (importOriginal) => {
  const { sessionText } = await import("../../src/server/file-io/md-parse-worker");
  return {
    ...(await importOriginal<typeof import("../../src/server/file-io/md-parse")>()),
    readSessionTextInWorker: vi.fn(async (state: string, format: string) =>
      sessionText(state, format),
    ),
  };
});

import { openFromDisk } from "../../src/server/documents/open.js";
import { removeDoc } from "../../src/server/documents/registry-testing.js";
import {
  rescueStrandedEdits,
  strandedRescuesSettled,
} from "../../src/server/documents/stranded-edits.js";
import {
  docBackupSnapshotPath,
  docBackupsRoot,
  listDocBackups,
} from "../../src/server/file-io/doc-backup.js";
import { getAdapter } from "../../src/server/file-io/index.js";
import { readSessionTextInWorker } from "../../src/server/file-io/md-parse.js";
import { getOpenDocs, restoreOpenDocuments } from "../../src/server/mcp/document-service.js";
import {
  getBuffer,
  resetForTesting,
  subscribe as subscribeNotifications,
} from "../../src/server/notifications.js";
import { resolveAppDataDir, SESSION_DIR } from "../../src/server/platform.js";
import {
  legacySessionKey,
  saveSession,
  sessionKey,
  stopAutoSave,
} from "../../src/server/session/manager.js";
import {
  cleanupSessions,
  markToldOfStrandedEdits,
} from "../../src/server/session/session-sweep.js";
import {
  clearStartupNotices,
  getStartupNotices,
  markStartupNoticeDelivered,
} from "../../src/server/startup-notices.js";
import { SESSION_MAX_AGE } from "../../src/shared/constants.js";
import { withInternal } from "../../src/shared/origins.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";

const EDITED = "# Report\n\nEdits nobody saved.\n";
const TOO_BIG = "x".repeat(17 * 1024);
const extract = vi.mocked(readSessionTextInWorker);

let dir: string;

beforeEach(async () => {
  dir = fsSync.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-stranded-")));
  await fs.mkdir(SESSION_DIR, { recursive: true });
});

afterEach(async () => {
  await strandedRescuesSettled();
  stopAutoSave();
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  clearStartupNotices();
  resetForTesting();
  extract.mockClear();
  await fs.rm(SESSION_DIR, { recursive: true, force: true });
  await fs.rm(docBackupsRoot(resolveAppDataDir()), { recursive: true, force: true });
  await fs.rm(dir, { recursive: true, force: true });
});

afterAll(() => teardownFileAppDataDir());

const sessionFile = (file: string) => path.join(SESSION_DIR, `${sessionKey(file)}.json`);
const exists = (p: string) =>
  fs.stat(p).then(
    () => true,
    () => false,
  );

/** A session of `file` holding `EDITED`, dirty unless told otherwise. */
async function seedSession(file: string, opts = { dirty: true }, format = "md"): Promise<void> {
  const doc = new Y.Doc();
  const adapter = getAdapter("md");
  const prepared = await adapter.parse(EDITED);
  withInternal(doc, () => adapter.apply(doc, prepared));
  await saveSession(file, format, doc, opts);
}

async function markTold(file: string): Promise<void> {
  const { mtimeMs } = await fs.stat(sessionFile(file));
  await markToldOfStrandedEdits(file, sessionFile(file), mtimeMs);
}

async function boot(): Promise<void> {
  await restoreOpenDocuments(null, { canTellUser: true });
  await strandedRescuesSettled();
}

async function keptCopy(file: string): Promise<string | null> {
  const [newest] = await listDocBackups(file, resolveAppDataDir());
  if (!newest) return null;
  const at = docBackupSnapshotPath(file, resolveAppDataDir(), newest.name) as string;
  return fs.readFile(at, "utf-8");
}

/** What `handleNotifyStream` does for the first window that connects. */
async function connectWindow(): Promise<string[]> {
  const notices = getStartupNotices();
  for (const n of notices) markStartupNoticeDelivered(n);
  // The marker is written without being awaited.
  await vi.waitFor(async () => {
    const markers = (await fs.readdir(SESSION_DIR)).filter((f) => f.endsWith(".told"));
    expect(markers.length).toBeGreaterThanOrEqual(notices.length);
  });
  return notices.map((n) => n.message);
}

async function age(p: string, ms: number): Promise<void> {
  const at = new Date(Date.now() - ms);
  await fs.utimes(p, at, at);
}

describe("a dirty session whose file cannot be reopened at boot", () => {
  it("copies the edits of a file over the size limit and says where", async () => {
    const file = path.join(dir, "report.md");
    await fs.writeFile(file, TOO_BIG);
    await seedSession(file);
    await boot();

    expect(await keptCopy(file)).toBe(EDITED);
    // Its path is worth copying, so it is not on a timer the first time.
    expect(getStartupNotices()[0].stay).toBe(true);
    const [message] = await connectWindow();
    expect(getStartupNotices()[0].stay).toBeUndefined();
    expect(message).toMatch(
      /^report\.md was over Tandem's .* MB limit, so its last session was not reopened\./,
    );
    expect(message).toMatch(/kept in a copy.*30 days: .*doc-backups/);
    expect(await exists(sessionFile(file))).toBe(true);
  });

  it("does the same for a file that is gone, and keeps the session", async () => {
    const file = path.join(dir, "gone.md");
    await seedSession(file);
    await boot();

    expect(await keptCopy(file)).toBe(EDITED);
    expect(getStartupNotices()[0].message).toMatch(/^gone\.md was not found/);
    expect(await exists(sessionFile(file))).toBe(true);
  });

  it("brings the edits back by itself once the file can be opened", async () => {
    const file = path.join(dir, "back.md");
    await seedSession(file);
    await boot();
    await connectWindow();
    await fs.writeFile(file, "# Report\n");
    await boot();
    expect(getOpenDocs().size).toBe(1);
  });

  it("still drops a clean session of a deleted file, without a word", async () => {
    const file = path.join(dir, "clean.md");
    await seedSession(file, { dirty: false });
    await boot();
    await vi.waitFor(async () => expect(await exists(sessionFile(file))).toBe(false));
    expect(getStartupNotices()).toEqual([]);
  });

  it("says so when the edits could not be copied", async () => {
    const file = path.join(dir, "huge.md");
    await seedSession(file);
    extract.mockRejectedValueOnce(new Error("out of memory"));
    await boot();
    expect(await keptCopy(file)).toBeNull();
    expect(getStartupNotices()[0].message).toMatch(
      /could not be copied\. Tandem still holds them, and will try/,
    );
  });

  it("tries the copy again on the next boot, and never expires the session before one works", async () => {
    const file = path.join(dir, "retry.md");
    await seedSession(file);
    extract.mockRejectedValueOnce(
      Object.assign(new Error("slow"), { code: "FILE_TOO_LARGE", reason: "parse-time" }),
    );
    await boot();
    expect(getStartupNotices()[0].message).toMatch(/will try again the next time it starts\.$/);
    for (const n of getStartupNotices()) markStartupNoticeDelivered(n);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await exists(`${sessionFile(file)}.told`)).toBe(false);
    await age(sessionFile(file), SESSION_MAX_AGE * 2);
    await cleanupSessions();
    expect(await exists(sessionFile(file))).toBe(true);

    clearStartupNotices();
    await boot();
    expect(await keptCopy(file)).toBe(EDITED);
    await connectWindow();
  });

  it("does not try again when the session needs more memory than the worker may use", async () => {
    const file = path.join(dir, "memory.md");
    await seedSession(file);
    extract.mockRejectedValueOnce(
      Object.assign(new Error("memory"), { code: "FILE_TOO_LARGE", reason: "parse-memory" }),
    );
    await boot();
    expect(await connectWindow()).toEqual([expect.stringMatching(/within 30 days\.$/)]);
  });

  it("promises no copy for a format Tandem does not save", async () => {
    const file = path.join(dir, "page.html");
    await seedSession(file, { dirty: true }, "html");
    await boot();
    expect(extract).not.toHaveBeenCalled();
    expect(getStartupNotices()[0].message).toMatch(/could not be copied/);
  });
});

describe("telling the user", () => {
  it("happens once a window has the notice, and not again on the next boot", async () => {
    const file = path.join(dir, "once.md");
    await seedSession(file);
    await boot();
    await connectWindow();
    clearStartupNotices();

    await boot();
    expect(getStartupNotices()).toEqual([]);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("repeats on the next boot when no window was ever there", async () => {
    const file = path.join(dir, "unseen.md");
    await seedSession(file);
    await boot();
    clearStartupNotices();
    await boot();
    expect(getStartupNotices()).toHaveLength(1);
  });

  it("starts over when the session is saved again with newer edits", async () => {
    const file = path.join(dir, "again.md");
    await seedSession(file);
    await markTold(file);
    await age(`${sessionFile(file)}.told`, 60_000);
    await boot();
    expect(getStartupNotices()).toHaveLength(1);
  });

  it("goes straight to a window that is already open", async () => {
    const file = path.join(dir, "live.md");
    await seedSession(file);
    subscribeNotifications(() => {}, { ownWindow: true });
    await boot();
    expect(getBuffer()).toHaveLength(1);
    expect(getStartupNotices()).toEqual([]);
    await vi.waitFor(async () => expect(await exists(`${sessionFile(file)}.told`)).toBe(true));
  });

  it("does not count another program listening to the stream", async () => {
    const file = path.join(dir, "other.md");
    await seedSession(file);
    subscribeNotifications(() => {});
    await boot();
    expect(getStartupNotices()).toHaveLength(1);
    expect(await exists(`${sessionFile(file)}.told`)).toBe(false);
  });
});

describe("a session or a document that changes after the copy was made", () => {
  it("does not count newer edits as told when an old notice is delivered late", async () => {
    const file = path.join(dir, "late.md");
    await seedSession(file);
    await boot();
    await seedSession(file);
    await age(sessionFile(file), -5000);
    for (const n of getStartupNotices()) markStartupNoticeDelivered(n);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await exists(`${sessionFile(file)}.told`)).toBe(false);
  });

  it("withdraws the notice once the document opens", async () => {
    const file = path.join(dir, "returned.md");
    await seedSession(file);
    await boot();
    expect(getStartupNotices()).toHaveLength(1);
    await fs.writeFile(file, "# Report\n");
    await openFromDisk(file);
    expect(getStartupNotices()).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "rescues a session whose path now opens a document at another path",
    async () => {
      const real = path.join(dir, "real");
      await fs.mkdir(real);
      await fs.writeFile(path.join(real, "a.md"), "# Saved\n");
      const file = path.join(dir, "link", "a.md");
      await seedSession(file);
      await fs.symlink(real, path.join(dir, "link"));
      await boot();
      expect(getOpenDocs().size).toBe(1);
      expect(await keptCopy(file)).toBe(EDITED);
      expect(getStartupNotices()[0].message).toMatch(/^a\.md is now at another path/);
    },
  );
});

describe("opening the oversized file by hand", () => {
  it("refuses at once and rescues the edits behind it", async () => {
    const file = path.join(dir, "byhand.md");
    await fs.writeFile(file, TOO_BIG);
    await seedSession(file);
    await expect(openFromDisk(file)).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    await strandedRescuesSettled();
    expect(await keptCopy(file)).toBe(EDITED);
  });

  it("leaves a document that is still open alone", async () => {
    const file = path.join(dir, "open.md");
    await fs.writeFile(file, "# Small\n");
    await openFromDisk(file);
    await seedSession(file);
    await fs.writeFile(file, TOO_BIG);
    await expect(openFromDisk(file)).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    await strandedRescuesSettled();
    expect(extract).not.toHaveBeenCalled();
    expect(getStartupNotices()).toEqual([]);
  });

  it("drops the notice when the document was opened while its edits were being copied", async () => {
    const file = path.join(dir, "race.md");
    await fs.writeFile(file, "# Small\n");
    await seedSession(file);
    extract.mockImplementationOnce(async () => {
      await openFromDisk(file);
      return EDITED;
    });
    rescueStrandedEdits(file, new Error("x"));
    await strandedRescuesSettled();
    expect(getStartupNotices()).toEqual([]);
  });
});

describe("the 30-day session sweep", () => {
  const EXPIRED = SESSION_MAX_AGE + 60_000;

  it("keeps unsaved edits the user was never told about", async () => {
    const file = path.join(dir, "a.md");
    await seedSession(file);
    await age(sessionFile(file), EXPIRED);
    expect(await cleanupSessions()).toBe(0);
    expect(await exists(sessionFile(file))).toBe(true);
  });

  it("lets an older copy under the pre-#1750 name expire with the session that was announced", async () => {
    const file = path.join(dir, "two-names.md");
    const older = path.join(SESSION_DIR, `${legacySessionKey(file)}.json`);
    await seedSession(file);
    await fs.copyFile(sessionFile(file), older);
    await age(older, EXPIRED + 60_000);
    await age(sessionFile(file), EXPIRED);
    await markTold(file);
    await age(`${sessionFile(file)}.told`, EXPIRED);
    await age(`${older}.told`, EXPIRED);
    await cleanupSessions();
    expect(await fs.readdir(SESSION_DIR)).toEqual([]);
  });

  it("deletes them, and the marker, 30 days after the user was told", async () => {
    const file = path.join(dir, "b.md");
    await seedSession(file);
    await age(sessionFile(file), EXPIRED + 1000);
    await markTold(file);
    expect(await cleanupSessions()).toBe(0);
    await age(`${sessionFile(file)}.told`, EXPIRED);
    expect(await cleanupSessions()).toBe(2);
    expect(await fs.readdir(SESSION_DIR)).toEqual([]);
  });

  it("still deletes clean, upload and unreadable sessions", async () => {
    const clean = path.join(dir, "c.md");
    await seedSession(clean, { dirty: false });
    const upload = "upload://abc/d.md";
    await seedSession(upload);
    const corrupt = path.join(SESSION_DIR, "x.json");
    await fs.writeFile(corrupt, "{");
    for (const f of [sessionFile(clean), sessionFile(upload), corrupt]) await age(f, EXPIRED);
    expect(await cleanupSessions()).toBe(3);
  });
});
