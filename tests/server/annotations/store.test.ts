/**
 * Tests for the durable annotation store.
 *
 * Every test gets its own tempdir via `TANDEM_APP_DATA_DIR`. We also call
 * `resetForTesting()` before each test so the module-level maps (debounce
 * timers, failure counters, disabled docs, readonly flag) don't bleed.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Same reason as sync.test.ts (#2289): the store's fire-and-forget icacls +
// pwsh run on each test's fresh `annotations/` held the directory at teardown
// on Windows (EBUSY). This file's ACL-shaped specs are POSIX mode checks
// (`describe.skipIf(win32)` below); the real icacls path is the
// `windows-acl-proof` job's.
vi.mock(import("../../../src/server/integrations/acl-win.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  setRestrictiveAcl: vi.fn().mockResolvedValue(undefined),
}));

// Notifications are a shared singleton buffer; reset between tests and spy
// on pushNotification so we can assert on failure-mode behaviour.
vi.mock(import("../../../src/server/notifications.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    pushNotification: vi.fn(),
  };
});

import { systemBootMs } from "../../../src/server/annotations/lockfile.js";
import { SCHEMA_VERSION } from "../../../src/server/annotations/schema.js";
import {
  acquireStoreLock,
  closeStore,
  createStore,
  ensureAnnotationsDirPrivate,
  getAnnotationsDir,
  isStoreReadOnly,
  parseLockfile,
  reclaimStoreLock,
  releaseStoreLock,
  resetForTesting,
} from "../../../src/server/annotations/store.js";
import { pushNotification } from "../../../src/server/notifications.js";
import {
  annRecord,
  FILE_A,
  FILE_B,
  HASH_A,
  HASH_B,
  makeAnnotationDoc,
} from "../../helpers/annotation-fixtures.js";
import { useTmpAnnotationsEnvWithFlag } from "../../helpers/annotation-store-env.js";
import { modeOf } from "../../helpers/file-mode.js";

const env = useTmpAnnotationsEnvWithFlag("tandem-store-test-");

beforeEach(() => {
  resetForTesting();
  vi.mocked(pushNotification).mockClear();
});

afterEach(() => {
  resetForTesting();
});

// ---------------------------------------------------------------------------
// #1 fresh load
// ---------------------------------------------------------------------------

describe("createStore + load", () => {
  it("returns an empty migrated doc when no file exists", async () => {
    const store = createStore(HASH_A, { filePath: FILE_A });
    const loaded = await store.load();
    expect(loaded.schemaVersion).toBe(SCHEMA_VERSION);
    expect(loaded.annotations).toEqual([]);
    expect(loaded.replies).toEqual([]);
    expect(loaded.tombstones).toEqual([]);
    expect(loaded.docHash).toBe(HASH_A);
    expect(loaded.meta.filePath).toBe(FILE_A);
  });
});

// ---------------------------------------------------------------------------
// #2 round trip
// ---------------------------------------------------------------------------

describe("queueWrite + flush round-trip", () => {
  it("persists a written doc and round-trips through load", async () => {
    const store = createStore(HASH_A, { filePath: FILE_A });
    const doc = makeAnnotationDoc(HASH_A, FILE_A, {
      annotations: [
        {
          id: "ann_1",
          author: "claude",
          type: "comment",
          range: { from: 0, to: 5 },
          content: "hi",
          status: "pending",
          timestamp: 1_700_000_000_000,
          rev: 1,
        },
      ],
    });

    store.queueWrite(() => doc);
    await store.flush();

    const onDisk = await fs.readFile(
      path.join(env.tmpRoot, "annotations", `${HASH_A}.json`),
      "utf-8",
    );
    expect(JSON.parse(onDisk)).toMatchObject({
      schemaVersion: 1,
      docHash: HASH_A,
      annotations: [{ id: "ann_1", rev: 1 }],
    });

    const loaded = await store.load();
    expect(loaded.annotations).toHaveLength(1);
    expect(loaded.annotations[0]?.id).toBe("ann_1");
  });
});

// ---------------------------------------------------------------------------
// #3 debounce coalescing
// ---------------------------------------------------------------------------

describe("debounce coalescing", () => {
  it("3 rapid writes within 100ms produce exactly 1 file I/O", async () => {
    const store = createStore(HASH_A, { filePath: FILE_A });
    const writeSpy = vi.spyOn(fs, "writeFile");

    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A, { annotations: [] }));
    store.queueWrite(() =>
      makeAnnotationDoc(HASH_A, FILE_A, {
        annotations: [
          {
            id: "ann_mid",
            author: "claude",
            type: "comment",
            range: { from: 0, to: 1 },
            content: "",
            status: "pending",
            timestamp: 1,
            rev: 1,
          },
        ],
      }),
    );
    store.queueWrite(() =>
      makeAnnotationDoc(HASH_A, FILE_A, {
        annotations: [
          {
            id: "ann_last",
            author: "claude",
            type: "comment",
            range: { from: 0, to: 2 },
            content: "",
            status: "pending",
            timestamp: 2,
            rev: 1,
          },
        ],
      }),
    );

    await store.flush();

    // Exactly one writeFile call (the atomicWrite temp-write).
    // Other test-helper reads don't call writeFile so the spy count is clean.
    expect(writeSpy).toHaveBeenCalledTimes(1);

    // And we kept the latest payload.
    const reloaded = await store.load();
    expect(reloaded.annotations).toHaveLength(1);
    expect(reloaded.annotations[0]?.id).toBe("ann_last");
    writeSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// #4 per-doc debounce (not global)
// ---------------------------------------------------------------------------

describe("per-doc debounce", () => {
  it("parallel writes to two docs both produce files", async () => {
    const storeA = createStore(HASH_A, { filePath: FILE_A });
    const storeB = createStore(HASH_B, { filePath: FILE_B });

    storeA.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    storeB.queueWrite(() => makeAnnotationDoc(HASH_B, FILE_B));

    await Promise.all([storeA.flush(), storeB.flush()]);

    const files = await fs.readdir(path.join(env.tmpRoot, "annotations"));
    expect(files).toContain(`${HASH_A}.json`);
    expect(files).toContain(`${HASH_B}.json`);
  });
});

// ---------------------------------------------------------------------------
// #5 corrupt file on load
// ---------------------------------------------------------------------------

describe("corrupt file on load", () => {
  it("returns empty doc and quarantines the file", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    const target = path.join(annotationsDir, `${HASH_A}.json`);
    await fs.writeFile(target, "}{ not json at all");

    const store = createStore(HASH_A, { filePath: FILE_A });
    const loaded = await store.load();
    expect(loaded.annotations).toEqual([]);

    const files = await fs.readdir(annotationsDir);
    const corrupted = files.find((f) => f.startsWith(`${HASH_A}.json.corrupt.`));
    expect(corrupted).toBeDefined();
    // Original file is gone (renamed).
    expect(files).not.toContain(`${HASH_A}.json`);
  });
});

// ---------------------------------------------------------------------------
// #6 future-schema file on load
// ---------------------------------------------------------------------------

describe("future-schema file on load", () => {
  it("returns empty doc and parks the file at .future without timestamp", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    const target = path.join(annotationsDir, `${HASH_A}.json`);
    await fs.writeFile(target, JSON.stringify({ schemaVersion: 2, something: "newer" }));

    const store = createStore(HASH_A, { filePath: FILE_A });
    const loaded = await store.load();
    expect(loaded.annotations).toEqual([]);

    const files = await fs.readdir(annotationsDir);
    expect(files).toContain(`${HASH_A}.json.future`);
    expect(files).not.toContain(`${HASH_A}.json`);

    // No toast for future (expected during downgrade).
    expect(pushNotification).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #7 lock held by live PID
// ---------------------------------------------------------------------------

describe("lock held by live PID", () => {
  it("returns readonly and queueWrite is a no-op", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    await fs.writeFile(path.join(annotationsDir, "store.lock"), String(process.pid));

    const result = await acquireStoreLock();
    expect(result).toBe("readonly");

    const store = createStore(HASH_A, { filePath: FILE_A });
    expect(store.isReadOnly()).toBe(true);

    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await store.flush();

    // File should not have been created.
    const files = await fs.readdir(annotationsDir);
    expect(files).not.toContain(`${HASH_A}.json`);

    await releaseStoreLock();
  });
});

// ---------------------------------------------------------------------------
// #8 lock held by dead PID
// ---------------------------------------------------------------------------

describe("lock held by dead PID", () => {
  it("reclaims the stale lock and proceeds", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    // 999999999 is safely outside any platform PID range.
    await fs.writeFile(path.join(annotationsDir, "store.lock"), "999999999");

    const result = await acquireStoreLock();
    expect(result).toBe("locked");

    // Lock file should now contain our PID in v2 JSON format.
    const lockContents = await fs.readFile(path.join(annotationsDir, "store.lock"), "utf-8");
    expect(JSON.parse(lockContents)).toMatchObject({ pid: process.pid, app: "tandem" });

    await releaseStoreLock();
  });
});

// ---------------------------------------------------------------------------
// #10 lockfile format v2 (#1077)
// ---------------------------------------------------------------------------

describe("lockfile v2 format", () => {
  it("round-trips: acquire writes v2 JSON, parseLockfile reads it back", async () => {
    const before = Date.now();
    expect(await acquireStoreLock()).toBe("locked");

    const raw = await fs.readFile(path.join(getAnnotationsDir(), "store.lock"), "utf-8");
    const parsed = parseLockfile(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.pid).toBe(process.pid);
    expect(parsed?.app).toBe("tandem");
    expect(parsed?.startedAtMs).toBeGreaterThanOrEqual(before);
    expect(parsed?.startedAtMs).toBeLessThanOrEqual(Date.now());

    // releaseStoreLock must recognize its own v2 lockfile and unlink it.
    await releaseStoreLock();
    await expect(fs.access(path.join(getAnnotationsDir(), "store.lock"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("parses legacy raw-PID lockfiles", () => {
    expect(parseLockfile("1234")).toEqual({ pid: 1234 });
    expect(parseLockfile("  1234\n")).toEqual({ pid: 1234 });
  });

  it("returns null for garbage content", () => {
    expect(parseLockfile("")).toBeNull();
    expect(parseLockfile("not-a-pid")).toBeNull();
    expect(parseLockfile("-5")).toBeNull();
    expect(parseLockfile("{")).toBeNull();
    expect(parseLockfile('{"pid":"1234"}')).toBeNull();
    expect(parseLockfile('{"pid":-1}')).toBeNull();
    expect(parseLockfile('{"app":"tandem"}')).toBeNull();
  });

  it("parses v2 JSON without optional fields", () => {
    expect(parseLockfile('{"pid":42}')).toEqual({
      pid: 42,
      startedAtMs: undefined,
      app: undefined,
    });
  });

  it("acquire treats a live-PID legacy lockfile as held (backward compat)", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    await fs.writeFile(path.join(annotationsDir, "store.lock"), String(process.pid));

    expect(await acquireStoreLock()).toBe("readonly");
    await releaseStoreLock();
  });

  it("acquire treats a live-PID v2 lockfile as held", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    await fs.writeFile(
      path.join(annotationsDir, "store.lock"),
      JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), app: "tandem" }),
    );

    expect(await acquireStoreLock()).toBe("readonly");
    await releaseStoreLock();
  });
});

// ---------------------------------------------------------------------------
// #11 reclaimStoreLock decision matrix (#1077)
// ---------------------------------------------------------------------------

describe("reclaimStoreLock", () => {
  const lockPath = () => path.join(getAnnotationsDir(), "store.lock");

  /** Force the module into readOnly by acquiring against a live-PID lock. */
  async function enterReadOnly(lockContents: string): Promise<void> {
    await fs.mkdir(getAnnotationsDir(), { recursive: true });
    await fs.writeFile(lockPath(), lockContents);
    expect(await acquireStoreLock()).toBe("readonly");
    expect(isStoreReadOnly()).toBe(true);
  }

  it("is a no-op when the store is already writable", async () => {
    expect(await acquireStoreLock()).toBe("locked");
    const probe = vi.fn();
    const result = await reclaimStoreLock(probe);
    expect(result).toEqual({ ok: true, reclaimed: false });
    expect(probe).not.toHaveBeenCalled();
    await releaseStoreLock();
  });

  it("is a no-op when the feature is disabled", async () => {
    process.env.TANDEM_ANNOTATION_STORE = "off";
    const result = await reclaimStoreLock(vi.fn());
    expect(result).toEqual({ ok: true, reclaimed: false });
  });

  it("reclaims when the lock PID is dead (no identity probe needed)", async () => {
    await enterReadOnly(String(process.pid));
    // Simulate the holder dying after startup: swap in a dead PID.
    await fs.writeFile(lockPath(), "999999999");

    const probe = vi.fn();
    const result = await reclaimStoreLock(probe);
    expect(result).toEqual({ ok: true, reclaimed: true });
    expect(probe).not.toHaveBeenCalled();
    expect(isStoreReadOnly()).toBe(false);
    expect(JSON.parse(await fs.readFile(lockPath(), "utf-8")).pid).toBe(process.pid);
    await releaseStoreLock();
  });

  it("reclaims when the lockfile vanished", async () => {
    await enterReadOnly(String(process.pid));
    await fs.unlink(lockPath());

    const result = await reclaimStoreLock(vi.fn());
    expect(result).toEqual({ ok: true, reclaimed: true });
    expect(isStoreReadOnly()).toBe(false);
    await releaseStoreLock();
  });

  it("keeps the app-data path out of an unreadable-lock message (#1294)", async () => {
    // The route surfaces this message verbatim in a 409 body, and its
    // `assertLoopbackForMutation` does not actually stop a LAN caller in the
    // default config — so the raw fs message would ship the app-data layout.
    await enterReadOnly(String(process.pid));
    await fs.unlink(lockPath());
    await fs.mkdir(lockPath()); // readFile on a directory → EISDIR, not ENOENT
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await reclaimStoreLock(vi.fn());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Asserted as an EXACT string, not as `not.toContain(<path>)`. Node's
      // EISDIR message happens to omit the path, so an absence assertion here
      // passes against the unfixed code too — it would be a broken instrument
      // (verified: it did). Pinning the format is what actually holds, because
      // the format structurally cannot carry a path; the errno — the only part
      // a user can act on — is still in it.
      expect(result.message).toBe("Could not read the lock file (EISDIR).");
    }
    expect(isStoreReadOnly()).toBe(true);
    await fs.rmdir(lockPath());
  });

  it("reclaims when the live PID belongs to a clearly non-Tandem process (PID reuse)", async () => {
    await enterReadOnly(String(process.pid));

    const probe = vi.fn().mockResolvedValue({ kind: "name", name: "chrome.exe" });
    const result = await reclaimStoreLock(probe);
    expect(result).toEqual({ ok: true, reclaimed: true });
    expect(probe).toHaveBeenCalledWith(process.pid);
    expect(isStoreReadOnly()).toBe(false);
    await releaseStoreLock();
  });

  it("reclaims a live-PID v2 lockfile when identity is non-Tandem", async () => {
    await enterReadOnly(
      JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), app: "tandem" }),
    );

    const probe = vi.fn().mockResolvedValue({ kind: "name", name: "explorer.exe" });
    const result = await reclaimStoreLock(probe);
    expect(result).toEqual({ ok: true, reclaimed: true });
    expect(isStoreReadOnly()).toBe(false);
    await releaseStoreLock();
  });

  it("refuses when the live PID looks like a Tandem/node process", async () => {
    await enterReadOnly(String(process.pid));

    const probe = vi.fn().mockResolvedValue({ kind: "name", name: "node" });
    const result = await reclaimStoreLock(probe);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("node");
    expect(isStoreReadOnly()).toBe(true);
    // Lockfile untouched — we did not steal it.
    expect((await fs.readFile(lockPath(), "utf-8")).trim()).toBe(String(process.pid));
  });

  it("refuses when the live PID is a Node 24 process, whose Linux comm is `MainThread`", async () => {
    await enterReadOnly(String(process.pid));

    const probe = vi.fn().mockResolvedValue({ kind: "name", name: "MainThread" });
    const result = await reclaimStoreLock(probe);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('a Node.js process reported as "MainThread"');
    }
    expect(isStoreReadOnly()).toBe(true);
    expect((await fs.readFile(lockPath(), "utf-8")).trim()).toBe(String(process.pid));
  });

  it("refuses when the live PID identity is indeterminate (fail safe)", async () => {
    await enterReadOnly(String(process.pid));

    const probe = vi.fn().mockResolvedValue({ kind: "indeterminate" });
    const result = await reclaimStoreLock(probe);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(String(process.pid));
    expect(isStoreReadOnly()).toBe(true);
  });

  it("serializes concurrent reclaim requests onto one attempt", async () => {
    await enterReadOnly(String(process.pid));

    let resolveProbe: ((v: { kind: "name"; name: string }) => void) | undefined;
    const probe = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve;
        }),
    );

    const first = reclaimStoreLock(probe);
    const second = reclaimStoreLock(probe);
    // The probe is reached after an async lockfile read — wait for it before
    // resolving, otherwise resolveProbe is still undefined here.
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    resolveProbe?.({ kind: "name", name: "chrome.exe" });

    expect(await first).toEqual({ ok: true, reclaimed: true });
    expect(await second).toEqual({ ok: true, reclaimed: true });
    expect(probe).toHaveBeenCalledTimes(1);
    await releaseStoreLock();
  });
});

// ---------------------------------------------------------------------------
// #2038 acquireStoreLock reused-PID-after-reboot corroboration
// ---------------------------------------------------------------------------

describe("acquireStoreLock — reused PID after reboot (#2038)", () => {
  async function writeLock(startedAtMs: number): Promise<void> {
    await fs.mkdir(getAnnotationsDir(), { recursive: true });
    await fs.writeFile(
      path.join(getAnnotationsDir(), "store.lock"),
      JSON.stringify({ pid: process.pid, startedAtMs, app: "tandem" }),
    );
  }

  it("reclaims a live-PID lock that predates this boot AND probes as non-Tandem", async () => {
    await writeLock(1); // startedAtMs: 1 predates any real boot
    const probe = vi.fn().mockResolvedValue({ kind: "name", name: "explorer.exe" });
    expect(await acquireStoreLock(probe)).toBe("locked");
    expect(probe).toHaveBeenCalledWith(process.pid);
    await releaseStoreLock();
  });

  it("refuses when the probe reports a Tandem-like identity", async () => {
    await writeLock(1);
    expect(await acquireStoreLock(vi.fn().mockResolvedValue({ kind: "name", name: "node" }))).toBe(
      "readonly",
    );
    await releaseStoreLock();
  });

  it("refuses when the probe reports Node 24's Linux comm, `MainThread`", async () => {
    await writeLock(1);
    expect(
      await acquireStoreLock(vi.fn().mockResolvedValue({ kind: "name", name: "MainThread" })),
    ).toBe("readonly");
    await releaseStoreLock();
  });

  it("refuses when the probe is indeterminate", async () => {
    await writeLock(1);
    expect(await acquireStoreLock(vi.fn().mockResolvedValue({ kind: "indeterminate" }))).toBe(
      "readonly",
    );
    await releaseStoreLock();
  });

  it("refuses a live, current-boot lock without ever calling the probe", async () => {
    // cr-1 / annotation-model-reviewer-1: derive the fixture from
    // systemBootMs(), not a fixed wall-clock offset from Date.now(). A
    // hard-coded "60s ago" is only current-boot when the machine has been up
    // for over 60s at test time — false on a CI VM or a freshly rebooted box
    // still inside its first minute of uptime, which would flip
    // isLockFromPriorBoot to true and invert this test's premise.
    // systemBootMs() + 1s is current-boot by construction, matching the
    // sibling lockfile.test.ts fixture style.
    await writeLock(systemBootMs() + 1_000);
    const probe = vi.fn().mockResolvedValue({ kind: "name", name: "explorer.exe" });
    expect(await acquireStoreLock(probe)).toBe("readonly");
    expect(probe).not.toHaveBeenCalled();
    await releaseStoreLock();
  });
});

// ---------------------------------------------------------------------------
// #9 disk-full / write failure disables after 3 consecutive
// ---------------------------------------------------------------------------

describe("write failure → throttled notify → disable after 3", () => {
  it("emits throttled notifications and disables the doc after 3 failures", async () => {
    const writeSpy = vi
      .spyOn(fs, "writeFile")
      .mockRejectedValue(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));

    const store = createStore(HASH_A, { filePath: FILE_A });
    const notify = vi.mocked(pushNotification);

    // Attempt 1 — transient failure, 1 notification.
    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await expect(store.flush()).rejects.toThrow();
    expect(store.isDisabled(HASH_A)).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);

    // Attempt 2 — within the 60s window, throttled (no new notification).
    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await expect(store.flush()).rejects.toThrow();
    expect(store.isDisabled(HASH_A)).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1); // throttled

    // Attempt 3 — third consecutive failure flips to "persistent" and disables.
    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await expect(store.flush()).rejects.toThrow();
    expect(store.isDisabled(HASH_A)).toBe(true);
    // Persistent notification bypasses the throttle.
    expect(notify).toHaveBeenCalledTimes(2);

    // Attempt 4 — disabled: queueWrite is a no-op; writeFile not called again.
    const prevWriteCount = writeSpy.mock.calls.length;
    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await store.flush();
    expect(writeSpy.mock.calls.length).toBe(prevWriteCount);
    // Still exactly 2 notifications total (no extras once disabled).
    expect(notify).toHaveBeenCalledTimes(2);

    writeSpy.mockRestore();
  });

  // cr-4 (J2 review round 3): this producer shares `type: "save-error"` with
  // document-service.ts's save/save-as/rename notifications, whose `message`
  // is deliberately generic (no path, no raw errno text) so the client's
  // shared `formatActivityMessage` can fold `errorCode` back in as a single
  // "(CODE)" suffix without doubling it or leaking a path that was never in
  // `message` to begin with. Pin the same shape here.
  it("keeps the notified message generic — no raw errno text or absolute path (cr-4)", async () => {
    const writeSpy = vi.spyOn(fs, "writeFile").mockRejectedValue(
      Object.assign(new Error(`EACCES: permission denied, open '${FILE_A}.annotations.json'`), {
        code: "EACCES",
      }),
    );

    const store = createStore(HASH_A, { filePath: FILE_A });
    const notify = vi.mocked(pushNotification);

    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await expect(store.flush()).rejects.toThrow();

    expect(notify).toHaveBeenCalledTimes(1);
    const notified = notify.mock.calls[0]?.[0] as { message: string; errorCode?: string };
    expect(notified.message).not.toContain("EACCES");
    expect(notified.message).not.toContain(FILE_A);
    expect(notified.message).toBe("Failed to save annotations for doc-a.md.");
    expect(notified.errorCode).toBe("EACCES");

    writeSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// #10 feature flag off
// ---------------------------------------------------------------------------

describe("TANDEM_ANNOTATION_STORE=off", () => {
  it("returns inert store: load gives empty, writes are no-ops", async () => {
    process.env.TANDEM_ANNOTATION_STORE = "off";
    const store = createStore(HASH_A, { filePath: FILE_A });
    expect(store.isReadOnly()).toBe(false);

    const loaded = await store.load();
    expect(loaded.annotations).toEqual([]);
    expect(loaded.schemaVersion).toBe(SCHEMA_VERSION);

    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await store.flush();
    await store.clear();

    // No annotations dir should have been created.
    const annotationsDir = path.join(env.tmpRoot, "annotations");
    await expect(fs.readdir(annotationsDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

// ---------------------------------------------------------------------------
// #11 clear
// ---------------------------------------------------------------------------

describe("clear()", () => {
  it("deletes the file and is idempotent", async () => {
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await store.flush();

    const target = path.join(env.tmpRoot, "annotations", `${HASH_A}.json`);
    await fs.access(target); // exists

    await store.clear();
    await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });

    // Idempotent — second clear doesn't throw.
    await expect(store.clear()).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// #12 TANDEM_APP_DATA_DIR honored
// ---------------------------------------------------------------------------

describe("getAnnotationsDir override", () => {
  it("honors TANDEM_APP_DATA_DIR", () => {
    const custom = path.join(os.tmpdir(), `tandem-store-override-${crypto.randomUUID()}`);
    process.env.TANDEM_APP_DATA_DIR = custom;
    expect(getAnnotationsDir()).toBe(path.join(custom, "annotations"));
  });
});

// ---------------------------------------------------------------------------
// #13 closeStore: per-doc lifecycle cleanup
// ---------------------------------------------------------------------------

describe("closeStore", () => {
  it("flushes pending writes, clears transient state, preserves disabled/persistent flags", async () => {
    // First: a healthy doc that had a pending write. closeStore should flush it
    // and evict the (absent) failure state entry entirely.
    const storeA = createStore(HASH_A, { filePath: FILE_A });
    storeA.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await closeStore(HASH_A);
    // The pending write flushed as part of close.
    const aFiles = await fs.readdir(path.join(env.tmpRoot, "annotations"));
    expect(aFiles).toContain(`${HASH_A}.json`);

    // Second: drive storeB into the disabled state via 3 consecutive failures,
    // then closeStore(B) and verify the disabled flag survives (i.e. the doc
    // stays disabled, matching the "restart to retry" UX).
    const writeSpy = vi
      .spyOn(fs, "writeFile")
      .mockRejectedValue(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
    const storeB = createStore(HASH_B, { filePath: FILE_B });
    for (let i = 0; i < 3; i++) {
      storeB.queueWrite(() => makeAnnotationDoc(HASH_B, FILE_B));
      await expect(storeB.flush()).rejects.toThrow();
    }
    expect(storeB.isDisabled(HASH_B)).toBe(true);

    await closeStore(HASH_B);
    // Disabled flag MUST survive close.
    expect(storeB.isDisabled(HASH_B)).toBe(true);

    writeSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Thunk-throw isolation: a snapshot function that throws MUST NOT escape the
// timer or flush boundary. If it did, it would hit uncaughtException in
// index.ts and kill the whole server — a per-doc save bug must not take the
// process down.
// ---------------------------------------------------------------------------

describe("queueWrite thunk that throws", () => {
  it("debounce path: routes to recordFailure; no process crash; no file written", async () => {
    const store = createStore(HASH_A, { filePath: FILE_A });
    const boom = () => {
      throw new Error("simulated snapshot failure");
    };
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      store.queueWrite(boom);
      // Wait past the debounce window so the timer fires.
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      process.off("uncaughtException", uncaught);
    }

    // The timer must have absorbed the throw.
    expect(uncaught).not.toHaveBeenCalled();
    // Failure routed through pushNotification (one transient call).
    expect(pushNotification).toHaveBeenCalled();
    // And no file should have landed on disk.
    await expect(
      fs.access(path.join(env.tmpRoot, "annotations", `${HASH_A}.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("flush path: rethrows to caller but still routes through recordFailure", async () => {
    const store = createStore(HASH_A, { filePath: FILE_A });
    const boom = () => {
      throw new Error("simulated flush-time failure");
    };

    store.queueWrite(boom);
    await expect(store.flush()).rejects.toThrow("simulated flush-time failure");
    // recordFailure was hit, so pushNotification fired once.
    expect(pushNotification).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #1791(a) — partially-readable file on load
// ---------------------------------------------------------------------------

describe("partially-readable file on load (#1791)", () => {
  const goodRow = {
    id: "ann_good",
    author: "claude",
    type: "comment",
    range: { from: 0, to: 5 },
    content: "kept",
    status: "pending",
    timestamp: 1,
    rev: 1,
  };

  function partialEnvelope(marker: string) {
    return JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      docHash: HASH_A,
      meta: { filePath: FILE_A, lastUpdated: 1, marker },
      annotations: [goodRow, { ...goodRow, id: `ann_future_${marker}`, type: "suggestion" }],
      tombstones: [],
      replies: [],
    });
  }

  it("loads the readable rows, keeps the original, and parks a full copy", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    const target = path.join(annotationsDir, `${HASH_A}.json`);
    await fs.writeFile(target, partialEnvelope("one"));

    const loaded = await createStore(HASH_A, { filePath: FILE_A }).load();
    expect(loaded.annotations.map((a) => a.id)).toEqual(["ann_good"]);

    const files = await fs.readdir(annotationsDir);
    // The original is NOT renamed away — this is not a quarantine.
    expect(files).toContain(`${HASH_A}.json`);
    const copies = files.filter((f) => f.startsWith(`${HASH_A}.json.partial.`));
    expect(copies).toHaveLength(1);
    // The parked copy holds the row the load dropped.
    const parked = await fs.readFile(path.join(annotationsDir, copies[0] as string), "utf-8");
    expect(parked).toContain("ann_future_one");
  });

  it("does not claim a copy was kept when the copy failed", async () => {
    // The partial branch's only surface is this stderr line; claiming a copy
    // that does not exist tells a reader the dropped rows are safe on disk.
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    await fs.writeFile(path.join(annotationsDir, `${HASH_A}.json`), partialEnvelope("one"));
    const copySpy = vi
      .spyOn(fs, "copyFile")
      .mockRejectedValueOnce(Object.assign(new Error("no space"), { code: "ENOSPC" }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Without a copy the file is the only one with those rows, so it isn't loaded.
      const loading = createStore(HASH_A, { filePath: FILE_A }).load();
      await expect(loading).rejects.toThrow(/1 unreadable annotation.*no copy was kept/);
      const lines = errorSpy.mock.calls.map((c) => c.map(String).join(" "));
      expect(lines.some((l) => l.includes("a copy of all its rows was kept"))).toBe(false);
    } finally {
      copySpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("is idempotent for identical content but parks a SECOND, different partial", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    const target = path.join(annotationsDir, `${HASH_A}.json`);

    await fs.writeFile(target, partialEnvelope("one"));
    await createStore(HASH_A, { filePath: FILE_A }).load();
    await createStore(HASH_A, { filePath: FILE_A }).load();
    let copies = (await fs.readdir(annotationsDir)).filter((f) =>
      f.startsWith(`${HASH_A}.json.partial.`),
    );
    expect(copies).toHaveLength(1);

    // A different partial envelope must park its own copy — a single fixed
    // name under COPYFILE_EXCL would preserve nothing here, which is #1791(b)
    // reproduced inside the fix for #1791(a).
    await fs.writeFile(target, partialEnvelope("two"));
    await createStore(HASH_A, { filePath: FILE_A }).load();
    copies = (await fs.readdir(annotationsDir)).filter((f) =>
      f.startsWith(`${HASH_A}.json.partial.`),
    );
    expect(copies).toHaveLength(2);
    const bodies = await Promise.all(
      copies.map((f) => fs.readFile(path.join(annotationsDir, f), "utf-8")),
    );
    expect(bodies.some((b) => b.includes("ann_future_one"))).toBe(true);
    expect(bodies.some((b) => b.includes("ann_future_two"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #1791(b) — two downgrade cycles must not destroy the first park
// ---------------------------------------------------------------------------

describe("repeated future-schema parks (#1791)", () => {
  it("archives the previous .future instead of unlinking it", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    const target = path.join(annotationsDir, `${HASH_A}.json`);

    // Cycle 1: a v2 envelope carrying the user's personal note (ADR-027).
    await fs.writeFile(target, JSON.stringify({ schemaVersion: 2, marker: "CYCLE-1" }));
    await createStore(HASH_A, { filePath: FILE_A }).load();
    expect(
      await fs.readFile(path.join(annotationsDir, `${HASH_A}.json.future`), "utf-8"),
    ).toContain("CYCLE-1");

    // Cycle 2: upgrade → downgrade again. One cycle looks fine; two is what
    // showed the old `fs.unlink(futurePath)` destroying the only copy.
    await fs.writeFile(target, JSON.stringify({ schemaVersion: 2, marker: "CYCLE-2" }));
    await createStore(HASH_A, { filePath: FILE_A }).load();

    const files = await fs.readdir(annotationsDir);
    expect(
      await fs.readFile(path.join(annotationsDir, `${HASH_A}.json.future`), "utf-8"),
    ).toContain("CYCLE-2");
    const archives = files.filter(
      (f) => f.startsWith(`${HASH_A}.json.future.`) && f !== `${HASH_A}.json.future`,
    );
    expect(archives).toHaveLength(1);
    expect(await fs.readFile(path.join(annotationsDir, archives[0] as string), "utf-8")).toContain(
      "CYCLE-1",
    );
  });
});

describe("a damaged file that another load set aside first", () => {
  it("is not taken for one that could not be read", async () => {
    const target = path.join(getAnnotationsDir(), `${HASH_A}.json`);
    await fs.mkdir(getAnnotationsDir(), { recursive: true });
    await fs.writeFile(target, "{ not json");
    const load = () => createStore(HASH_A, { filePath: FILE_A }).load();
    const docs = await Promise.all([load(), load()]);
    expect(docs.map((doc) => doc.annotations)).toEqual([[], []]);
    expect((await fs.readdir(getAnnotationsDir())).join()).toContain(".corrupt.");
  });
});

describe("a previous .future that can't be archived", () => {
  it("stays, and so does the file that would have replaced it", async () => {
    const annotationsDir = getAnnotationsDir();
    await fs.mkdir(annotationsDir, { recursive: true });
    const target = path.join(annotationsDir, `${HASH_A}.json`);
    const newer = (marker: string) => JSON.stringify({ schemaVersion: 2, marker });
    await fs.writeFile(`${target}.future`, newer("CYCLE-1"));
    await fs.writeFile(target, newer("CYCLE-2"));
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (from === `${target}.future`) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return rename(from, to);
    });
    try {
      await expect(createStore(HASH_A, { filePath: FILE_A }).load()).rejects.toThrow("park");
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(`${target}.future`, "utf-8")).toBe(newer("CYCLE-1"));
    expect(await fs.readFile(target, "utf-8")).toBe(newer("CYCLE-2"));
  });
});

// ---------------------------------------------------------------------------
// #2266 — owner-only store: `annotations/` at 0700, envelopes and lock at 0600
// ---------------------------------------------------------------------------

describe.skipIf(process.platform === "win32")("annotation store modes (#2266)", () => {
  let savedUmask: number;

  beforeEach(() => {
    savedUmask = process.umask(0o022);
  });

  afterEach(async () => {
    process.umask(savedUmask);
    await releaseStoreLock();
  });

  it("tightens a pre-existing 0755 dir and rewrites a 0644 envelope at 0600", async () => {
    // The shape an older build left behind: umask-default dir and files.
    const annotationsDir = path.join(env.tmpRoot, "annotations");
    const envelope = path.join(annotationsDir, `${HASH_A}.json`);
    const parked = path.join(annotationsDir, `${HASH_B}.json.corrupt.1700000000000`);
    await fs.mkdir(annotationsDir, { mode: 0o755 });
    await fs.chmod(annotationsDir, 0o755);
    await fs.writeFile(envelope, JSON.stringify(makeAnnotationDoc(HASH_A, FILE_A)));
    await fs.chmod(envelope, 0o644);
    await fs.writeFile(parked, "not json");
    await fs.chmod(parked, 0o644);

    expect(await acquireStoreLock()).toBe("locked");
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await store.flush();

    expect(modeOf(annotationsDir)).toBe(0o700);
    expect(modeOf(envelope)).toBe(0o600);
    expect(modeOf(path.join(annotationsDir, "store.lock"))).toBe(0o600);
    // Never rewritten, so untouched: the 0700 directory is what covers it.
    expect(modeOf(parked)).toBe(0o644);
  });

  it("creates a fresh store dir at 0700 and a fresh envelope at 0600", async () => {
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A));
    await store.flush();

    expect(modeOf(getAnnotationsDir())).toBe(0o700);
    expect(modeOf(path.join(getAnnotationsDir(), `${HASH_A}.json`))).toBe(0o600);
  });

  it("the boot hook tightens an existing dir", async () => {
    await fs.mkdir(getAnnotationsDir(), { mode: 0o755 });
    await fs.chmod(getAnnotationsDir(), 0o755);

    await ensureAnnotationsDirPrivate();

    expect(modeOf(getAnnotationsDir())).toBe(0o700);
  });

  it("with TANDEM_ANNOTATION_STORE=off, neither boot step creates the dir", async () => {
    process.env.TANDEM_ANNOTATION_STORE = "off";

    expect(await acquireStoreLock()).toBe("locked");
    await ensureAnnotationsDirPrivate();

    await expect(fs.stat(getAnnotationsDir())).rejects.toMatchObject({ code: "ENOENT" });
  });
});

// ---------------------------------------------------------------------------
// Write ordering: a flush must not race a timer-fired write that is still in
// flight. atomicWrite fsyncs before its rename, so "in flight" is long enough
// for an older envelope's rename to land after a newer one's.
// ---------------------------------------------------------------------------

describe("disk-write ordering per doc", () => {
  let writeSpy: { mockRestore(): void } | undefined;
  afterEach(() => {
    writeSpy?.mockRestore();
    writeSpy = undefined;
  });

  function gateFirstWrite() {
    const realWrite = fs.writeFile;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const counter = { calls: 0 };
    writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      counter.calls += 1;
      if (counter.calls === 1) await gate;
      return realWrite.apply(fs, args as never);
    });
    return { counter, release };
  }

  async function onDiskIds(): Promise<string[]> {
    const raw = await fs.readFile(path.join(getAnnotationsDir(), `${HASH_A}.json`), "utf-8");
    return (JSON.parse(raw) as { annotations: { id: string }[] }).annotations.map((a) => a.id);
  }

  it("a flush queues behind an in-flight timer write, so the newer envelope lands last", async () => {
    const { counter, release } = gateFirstWrite();
    const store = createStore(HASH_A, { filePath: FILE_A });

    store.queueWrite(() =>
      makeAnnotationDoc(HASH_A, FILE_A, { annotations: [annRecord({ id: "ann_removed" })] }),
    );
    await vi.waitFor(() => expect(counter.calls).toBe(1)); // timer fired; write held open

    store.queueWrite(() => makeAnnotationDoc(HASH_A, FILE_A, { annotations: [] }));
    const flushed = store.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(counter.calls, "the newer write must wait, not race the older one").toBe(1);

    release();
    await flushed;
    expect(await onDiskIds()).toEqual([]);
  });

  it("a flush with nothing pending still waits for the in-flight write", async () => {
    const { counter, release } = gateFirstWrite();
    const store = createStore(HASH_A, { filePath: FILE_A });

    store.queueWrite(() =>
      makeAnnotationDoc(HASH_A, FILE_A, { annotations: [annRecord({ id: "ann_kept" })] }),
    );
    await vi.waitFor(() => expect(counter.calls).toBe(1));

    let done = false;
    const flushed = store.flush().then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);

    release();
    await flushed;
    expect(await onDiskIds()).toEqual(["ann_kept"]);
  });
});
