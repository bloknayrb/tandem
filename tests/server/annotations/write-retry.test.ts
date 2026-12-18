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
    await vi.waitFor(() => expect(rename.mock.calls.length).toBeGreaterThan(RENAMES_PER_WRITE + 1));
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
  function gatedWait() {
    let release = () => {};
    let waiting = false;
    setWriteRetryForTesting({
      enabled: true,
      sleep: () =>
        new Promise<void>((resolve) => {
          waiting = true;
          release = resolve;
        }),
    });
    return { release: () => release(), isWaiting: () => waiting };
  }

  it("a clear() during the retry wait stops the retry quietly and leaves no envelope", async () => {
    const gate = gatedWait();
    const rename = holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("cleared"));
    const flushing = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true));
    const clearing = store.clear(); // queues its unlink behind the retrying write
    gate.release();

    await flushing; // gave up quietly: the user cleared it, not a failed save
    await clearing;
    expect(rename).toHaveBeenCalledTimes(RENAMES_PER_WRITE); // no retry ran
    expect(pushNotification).not.toHaveBeenCalled();
    await expect(fs.access(envelopePath())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a write already queued behind the retry cannot land after a clear()", async () => {
    const gate = gatedWait();
    holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("first"));
    const first = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true));
    store.queueWrite(() => docWith("second"));
    const second = store.flush(); // queued behind the retrying write
    const clearing = store.clear(); // queued behind both
    gate.release();

    await Promise.all([first, second, clearing]);
    await expect(fs.access(envelopePath())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a newer write queued during the wait supersedes the retry, quietly, and lands", async () => {
    const gate = gatedWait();
    const rename = holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    store.queueWrite(() => docWith("old"));
    const first = store.flush();

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true));
    store.queueWrite(() => docWith("new"));
    const second = store.flush();
    gate.release();

    await first; // resolves only once the newer write that superseded it has landed
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["new"]);
    await second;
    expect(rename).toHaveBeenCalledTimes(RENAMES_PER_WRITE + 1);
    expect(pushNotification).not.toHaveBeenCalled(); // the newer write carried the content
    expect((await readEnvelope()).annotations.map((a: { id: string }) => a.id)).toEqual(["new"]);
  });

  it("an unreported write stopped by a clear() throws, so a caller keeps its source", async () => {
    const gate = gatedWait();
    holdRename(RENAMES_PER_WRITE);
    const store = createStore(HASH_A, { filePath: FILE_A });
    const merging = writeEnvelopeUnreported(docWith("merged"), true);

    await vi.waitFor(() => expect(gate.isWaiting()).toBe(true));
    const clearing = store.clear();
    gate.release();

    await expect(merging).rejects.toMatchObject({ code: "EPERM" });
    await clearing;
    await expect(fs.access(envelopePath())).rejects.toMatchObject({ code: "ENOENT" });
  });
});
