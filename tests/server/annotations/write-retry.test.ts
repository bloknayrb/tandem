/**
 * #2623: an annotation-store write whose rename keeps failing with EPERM for
 * longer than `atomicWrite`'s own retries (3 tries, ~150 ms) is retried by the
 * store with backoff instead of being dropped until a later edit.
 *
 * The rename is held failing with a spy, so the logic is pinned on every OS;
 * the retry is Windows-only in production and switched on here through
 * `setWriteRetryForTesting`, with short waits.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Same reason as store.test.ts: no real icacls on each test's fresh dir.
vi.mock(import("../../../src/server/integrations/acl-win.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  setRestrictiveAcl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock(import("../../../src/server/notifications.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  pushNotification: vi.fn(),
}));

import {
  closeStore,
  createStore,
  getAnnotationsDir,
  resetForTesting,
  writeEnvelopeUnreported,
} from "../../../src/server/annotations/store.js";
import { setWriteRetryForTesting } from "../../../src/server/annotations/write-retry.js";
import { pushNotification } from "../../../src/server/notifications.js";
import { annRecord, FILE_A, HASH_A, makeAnnotationDoc } from "../../helpers/annotation-fixtures.js";
import { useTmpAnnotationsEnvWithFlag } from "../../helpers/annotation-store-env.js";

useTmpAnnotationsEnvWithFlag("tandem-write-retry-test-");

/** `renameWithRetry`'s attempts per `atomicWrite` call (RENAME_MAX_RETRIES). */
const RENAMES_PER_WRITE = 3;

/**
 * How long a `waitFor` waits for the store to reach a state. Its 1 s default
 * was too short on a loaded Windows runner (#2398); it returns as soon as the
 * state is reached, and no case here asserts how long that takes.
 */
const WAIT = { timeout: 10_000 };

const realRename = fs.rename.bind(fs);
const eperm = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });

/** Fail the first `failures` renames with `makeErr`, then rename for real. */
function holdRename(failures: number, makeErr: () => Error = eperm) {
  let left = failures;
  return vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (left > 0) {
      left--;
      throw makeErr();
    }
    return realRename(from, to);
  });
}

const envelopePath = () => path.join(getAnnotationsDir(), `${HASH_A}.json`);
const readEnvelope = async () => JSON.parse(await fs.readFile(envelopePath(), "utf-8"));
const docWith = (id: string) =>
  makeAnnotationDoc(HASH_A, FILE_A, { annotations: [annRecord({ id })] });

beforeEach(() => {
  resetForTesting();
  setWriteRetryForTesting({ enabled: true, delaysMs: [20, 40, 80] });
  vi.mocked(pushNotification).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetForTesting();
});

describe("annotation store retries a held envelope (#2623)", () => {
  it("debounce path: a rename failing past atomicWrite's retries still lands, unreported", async () => {
    const rename = holdRename(RENAMES_PER_WRITE + 1);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("kept"));

    // The debounce fires the write; the first atomicWrite fails, the store retries.
    await vi.waitFor(
      () => expect(rename.mock.calls.length).toBeGreaterThan(RENAMES_PER_WRITE + 1),
      WAIT,
    );
    await store.flush(); // nothing pending: waits for the in-flight retry

    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["kept"]);
    expect(pushNotification).not.toHaveBeenCalled();
    expect(store.isDisabled(HASH_A)).toBe(false);
  });

  it("flush path: flush resolves once a retry gets the file written", async () => {
    holdRename(2 * RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("flushed"));
    await store.flush();

    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual([
      "flushed",
    ]);
    expect(pushNotification).not.toHaveBeenCalled();
  });

  it("gives up after its retries and reports exactly one failure", async () => {
    const rename = holdRename(Number.POSITIVE_INFINITY);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("lost"));

    await expect(store.flush()).rejects.toMatchObject({ code: "EPERM" });
    expect(rename).toHaveBeenCalledTimes(RENAMES_PER_WRITE * 4); // first try + 3 retries
    expect(pushNotification).toHaveBeenCalledTimes(1);
    expect(store.isDisabled(HASH_A)).toBe(false); // one write = one counted failure
    await expect(fs.access(envelopePath())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not retry where the retry is off (POSIX in production)", async () => {
    setWriteRetryForTesting({ enabled: false });
    const rename = holdRename(Number.POSITIVE_INFINITY);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("x"));

    await expect(store.flush()).rejects.toMatchObject({ code: "EPERM" });
    expect(rename).toHaveBeenCalledTimes(RENAMES_PER_WRITE);
  });

  it("does not retry a non-transient error (EACCES)", async () => {
    const eacces = () => Object.assign(new Error("EACCES"), { code: "EACCES" });
    const rename = holdRename(Number.POSITIVE_INFINITY, eacces);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("x"));

    await expect(store.flush()).rejects.toMatchObject({ code: "EACCES" });
    expect(rename).toHaveBeenCalledTimes(RENAMES_PER_WRITE);
  });

  /** A retry wait the test releases by hand, so these cases do not race a timer. */
  /** Only the first wait is held; once released, later waits pass at once. */
  function gatedWait(delaysMs?: readonly number[]) {
    let release = () => {};
    let waiting = false;
    let released = false;
    setWriteRetryForTesting({
      enabled: true,
      delaysMs,
      sleep: () =>
        released
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              waiting = true;
              release = () => {
                released = true;
                resolve();
              };
            }),
    });
    return { release: () => release(), isWaiting: () => waiting };
  }

  it("a clear() during the retry wait runs after it, so the envelope stays cleared", async () => {
    const gate = gatedWait();
    const rename = holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("cleared"));
    const flushing = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true), WAIT);
    const clearing = store.clear(); // queues its unlink behind the retrying write
    gate.release();

    await flushing; // the retry landed...
    await clearing; // ...and the unlink ran after it
    expect(rename).toHaveBeenCalledTimes(RENAMES_PER_WRITE + 1);
    expect(pushNotification).not.toHaveBeenCalled();
    await expect(fs.access(envelopePath())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a write already queued behind the retry cannot land after a clear()", async () => {
    const gate = gatedWait();
    holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("first"));
    const first = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true), WAIT);
    store.queueWrite(() => docWith("second"));
    const second = store.flush(); // queued behind the retrying write
    const clearing = store.clear(); // queued behind both
    gate.release();

    await Promise.all([first, second, clearing]);
    await expect(fs.access(envelopePath())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a write flushed during the wait lands after the retry, in order", async () => {
    const gate = gatedWait();
    const rename = holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("old"));
    const first = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true), WAIT);
    store.queueWrite(() => docWith("new"));
    const second = store.flush();
    gate.release();

    await first;
    await second;
    expect(rename).toHaveBeenCalledTimes(RENAMES_PER_WRITE + 2);
    expect(pushNotification).not.toHaveBeenCalled();
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["new"]);
  });

  it("edits during a retry coalesce into one write instead of queueing a backlog", async () => {
    const gate = gatedWait();
    const rename = holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("a"));
    const first = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true), WAIT);
    store.queueWrite(() => docWith("b"));
    await new Promise((resolve) => setTimeout(resolve, 250)); // its timer snapshots and waits
    store.queueWrite(() => docWith("c"));
    await new Promise((resolve) => setTimeout(resolve, 250)); // replaces the waiting "b"
    gate.release();

    await first;
    await store.flush(); // nothing pending: waits for the queued write
    // 3 failed renames, the retry of "a", then one write carrying "c"; "b" was replaced.
    expect(rename).toHaveBeenCalledTimes(RENAMES_PER_WRITE + 2);
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["c"]);
  });

  it("writeEnvelopeUnreported retries only when asked (the short-name merge)", async () => {
    holdRename(RENAMES_PER_WRITE);
    await writeEnvelopeUnreported(docWith("merged"), true);
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["merged"]);

    vi.restoreAllMocks();
    const rename = holdRename(RENAMES_PER_WRITE);
    await expect(writeEnvelopeUnreported(docWith("trim"))).rejects.toMatchObject({ code: "EPERM" });
    expect(rename).toHaveBeenCalledTimes(RENAMES_PER_WRITE);
    expect(pushNotification).not.toHaveBeenCalled();
  });

  it("a write armed during a close that waits on a retry snapshots before the close ends", async () => {
    const gate = gatedWait();
    holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("a"));
    const first = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true), WAIT);
    const closing = closeStore(HASH_A); // awaits the retrying write
    let closed = false;
    store.queueWrite(() => {
      if (closed) throw new Error("snapshot after close: the tombstone ledger is gone");
      return docWith("b");
    });
    await new Promise((resolve) => setTimeout(resolve, 250)); // its timer snapshots now
    gate.release();

    await first;
    await closing;
    // On disk by the time the close returns, so a reopen reads it.
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["b"]);
    closed = true; // what clearFileSyncContext("close") does next
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["b"]);
    expect(pushNotification).not.toHaveBeenCalled();
  });

  it("a reload's load waits for a snapshot its cancel missed (tandem_open force)", async () => {
    const gate = gatedWait();
    holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("a"));
    const flushing = store.flush(); // clearAndReload's flush

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true), WAIT);
    store.queueWrite(() => docWith("b"));
    await new Promise((resolve) => setTimeout(resolve, 250)); // its timer queues a snapshot
    store.cancelPendingWrite(); // nothing pending any more: the cancel misses it
    const loading = store.load(); // the re-wire's load
    gate.release();

    await flushing;
    expect((await loading).annotations.map((a) => a.id)).toEqual(["b"]);
  });

  it("a waiting snapshot is never replaced once a flush queued behind it", async () => {
    const gate = gatedWait();
    holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("a"));
    const first = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true), WAIT);
    store.queueWrite(() => docWith("b"));
    await new Promise((resolve) => setTimeout(resolve, 250)); // "b" waits at the tail
    store.queueWrite(() => docWith("f"));
    const flushed = store.flush(); // "f" queues behind "b"
    store.queueWrite(() => docWith("c"));
    await new Promise((resolve) => setTimeout(resolve, 250)); // must queue after "f", not replace "b"
    gate.release();

    await Promise.all([first, flushed]);
    await store.flush();
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["c"]);
  });

  it("a write armed during a close whose timer fires after the retry still lands inside the close", async () => {
    const gate = gatedWait();
    holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("a"));
    const first = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true), WAIT);
    const closing = closeStore(HASH_A); // awaits the retrying write
    let closed = false;
    store.queueWrite(() => {
      if (closed) throw new Error("snapshot after close: the tombstone ledger is gone");
      return docWith("b");
    });
    gate.release(); // the retry ends before the 100 ms debounce fires

    await first;
    await closing;
    // On disk by the time the close returns, so a reopen reads it.
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["b"]);
    closed = true; // what clearFileSyncContext("close") does next
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["b"]);
    expect(pushNotification).not.toHaveBeenCalled();
  });

  it("clear() retries an unlink refused by a held file", async () => {
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("x"));
    await store.flush();
    const realUnlink = fs.unlink.bind(fs);
    let left = 2;
    vi.spyOn(fs, "unlink").mockImplementation(async (p) => {
      if (left-- > 0) throw eperm();
      return realUnlink(p);
    });
    await store.clear();
    await expect(fs.access(envelopePath())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("an unreported write's success does not reset the doc's failure count", async () => {
    const enospc = () => Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    const store = createStore(HASH_A, { filePath: FILE_A });
    const failWrites = () => vi.spyOn(fs, "writeFile").mockRejectedValue(enospc());
    for (let i = 0; i < 2; i++) {
      failWrites();
      store.queueWrite(() => docWith("x"));
      await expect(store.flush()).rejects.toMatchObject({ code: "ENOSPC" });
      vi.restoreAllMocks();
    }
    await writeEnvelopeUnreported(docWith("sweep"));
    failWrites();
    store.queueWrite(() => docWith("x"));
    await expect(store.flush()).rejects.toMatchObject({ code: "ENOSPC" });
    expect(store.isDisabled(HASH_A)).toBe(true); // third consecutive store failure
  });

  it("a close over a file that stays held leaves no snapshot to run after it", async () => {
    // EBUSY: atomicWrite does not retry it itself, so each attempt fails at once.
    const gate = gatedWait([0]);
    const ebusy = () => Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    holdRename(Number.POSITIVE_INFINITY, ebusy);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("a"));
    const first = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true), WAIT);
    const closing = closeStore(HASH_A);
    let closed = false;
    let snapshotAfterClose = false;
    store.queueWrite(() => {
      if (closed) snapshotAfterClose = true;
      return docWith("b");
    });
    gate.release(); // "a" fails for good; the close then flushes "b", which fails too

    await expect(first).rejects.toMatchObject({ code: "EBUSY" });
    await closing;
    closed = true;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(snapshotAfterClose).toBe(false);
    expect(pushNotification).toHaveBeenCalledTimes(1); // throttled: one toast for the doc
  });
});
