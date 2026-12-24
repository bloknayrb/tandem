/**
 * #2777: the server's shutdown writes annotations that are still debounced, or
 * still retrying a held file, instead of dropping them at `process.exit`.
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
  flushAllStores,
  getAnnotationsDir,
  resetForTesting,
} from "../../../src/server/annotations/store.js";
import { setWriteRetryForTesting } from "../../../src/server/annotations/write-retry.js";
import { settlesWithin } from "../../../src/server/settles-within.js";
import { annRecord, makeAnnotationDoc } from "../../helpers/annotation-fixtures.js";
import { useTmpAnnotationsEnvWithFlag } from "../../helpers/annotation-store-env.js";

useTmpAnnotationsEnvWithFlag("tandem-flush-all-test-");

const HASHES = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
const fileFor = (hash: string) => `/docs/${hash[0]}.md`;
const docWith = (hash: string, id: string) =>
  makeAnnotationDoc(hash, fileFor(hash), { annotations: [annRecord({ id })] });
const storeFor = (hash: string) => createStore(hash, { filePath: fileFor(hash) });
const idsOnDisk = async (hash: string) => {
  const raw = await fs.readFile(path.join(getAnnotationsDir(), `${hash}.json`), "utf-8");
  return JSON.parse(raw).annotations.map((a: { id: string }) => a.id);
};

beforeEach(() => resetForTesting());
afterEach(() => {
  vi.restoreAllMocks();
  resetForTesting();
});

describe("flushAllStores (#2777)", () => {
  it("writes every document's debounced edit without waiting for the debounce", async () => {
    // Only the debounce is stopped, so a write on disk can only be the flush's.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (const hash of HASHES) storeFor(hash).queueWrite(() => docWith(hash, `ann-${hash[0]}`));
      await flushAllStores();
      for (const hash of HASHES) expect(await idsOnDisk(hash)).toEqual([`ann-${hash[0]}`]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a write that is already retrying a held file", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = () => {};
    const reachedWait = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    setWriteRetryForTesting({
      enabled: true,
      sleep: () => {
        waiting();
        return held;
      },
    });
    const realRename = fs.rename.bind(fs);
    let failures = 1;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      // EBUSY: `atomicWrite` does not retry it itself, so the store's retry does.
      if (failures-- > 0) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return realRename(from, to);
    });
    const [hash] = HASHES;
    const store = storeFor(hash);
    store.queueWrite(() => docWith(hash, "held"));
    void store.flush();
    await reachedWait;

    let done = false;
    const flushing = flushAllStores().then(() => {
      done = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    release();
    await flushing;
    expect(await idsOnDisk(hash)).toEqual(["held"]);
  });

  it("one document that cannot be written neither rejects nor stops the others", async () => {
    const [bad, good] = HASHES;
    storeFor(bad).queueWrite(() => {
      throw new Error("destroyed Y.Doc");
    });
    storeFor(good).queueWrite(() => docWith(good, "kept"));
    await expect(flushAllStores()).resolves.toBeUndefined();
    expect(await idsOnDisk(good)).toEqual(["kept"]);
  });
});

describe("settlesWithin", () => {
  it("answers true for work that settles in time, even with no time left", async () => {
    expect(await settlesWithin(Promise.resolve(), 1000)).toBe(true);
    expect(await settlesWithin(Promise.resolve(), -5)).toBe(true);
  });

  it("answers false for work that does not", async () => {
    expect(await settlesWithin(new Promise(() => {}), 5)).toBe(false);
  });

  it("passes a rejection on to the caller", async () => {
    await expect(settlesWithin(Promise.reject(new Error("disk")), 1000)).rejects.toThrow("disk");
  });
});
