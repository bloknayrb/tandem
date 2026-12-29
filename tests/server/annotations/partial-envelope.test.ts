import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preservePartialEnvelope } from "../../../src/server/annotations/partial-envelope.js";
import { setWriteRetryForTesting } from "../../../src/server/annotations/write-retry.js";

let dir: string;
let file: string;
const RAW = '{"annotations":[{"id":"a"},';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-partial-"));
  file = path.join(dir, "doc.json");
  await fs.writeFile(file, RAW, "utf-8");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

const copies = async () => (await fs.readdir(dir)).filter((name) => name.includes(".partial."));

describe("preservePartialEnvelope", () => {
  it("copies the file and answers the copy's path, again when the copy already exists", async () => {
    const first = await preservePartialEnvelope(file, RAW);
    expect(first).toMatch(/doc\.json\.partial\.[0-9a-f]{8}$/);
    expect(await fs.readFile(first as string, "utf-8")).toBe(RAW);
    expect(await preservePartialEnvelope(file, RAW)).toBe(first);
    expect(await copies()).toHaveLength(1);
  });

  it("leaves the document's text out of the copy, and moves the rows to where it had them", async () => {
    const rows = [
      { id: "a", range: { from: 1, to: 2 } },
      { id: "b", range: { from: 3, to: 4 } },
      7,
    ];
    const anchors = { text: "All of the document.", places: [["a", 7, 10]] };
    const raw = JSON.stringify({ schemaVersion: 1, annotations: rows, anchors });
    const copy = (await preservePartialEnvelope(file, raw)) as string;
    expect(JSON.parse(await fs.readFile(copy, "utf-8"))).toEqual({
      schemaVersion: 1,
      annotations: [{ id: "a", range: { from: 7, to: 10 } }, rows[1], 7],
    });
    if (process.platform !== "win32") expect((await fs.stat(copy)).mode & 0o777).toBe(0o600);
    expect(await preservePartialEnvelope(file, raw)).toBe(copy);
  });

  it("removes a copy that stopped partway, so a later run cannot report it as preserved", async () => {
    vi.spyOn(fs, "copyFile").mockImplementationOnce(async (_src, dest) => {
      await fs.writeFile(dest as string, RAW.slice(0, 5));
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await preservePartialEnvelope(file, RAW)).toBeNull();
    expect(error).toHaveBeenCalledOnce();
    expect(await copies()).toEqual([]);
    // The next run copies afresh instead of trusting the torn one.
    const again = await preservePartialEnvelope(file, RAW);
    expect(await fs.readFile(again as string, "utf-8")).toBe(RAW);
  });

  it("is tried again when the file is only held for a moment", async () => {
    setWriteRetryForTesting({ enabled: true, sleep: async () => {} });
    vi.spyOn(fs, "copyFile").mockImplementationOnce(async (_src, dest) => {
      await fs.writeFile(dest as string, RAW.slice(0, 5));
      throw Object.assign(new Error("held"), { code: "EBUSY" });
    });
    try {
      const kept = await preservePartialEnvelope(file, RAW);
      expect(await fs.readFile(kept as string, "utf-8")).toBe(RAW);
    } finally {
      setWriteRetryForTesting(undefined);
    }
  });

  it("does not report a copy that stopped partway and could not be removed", async () => {
    const torn = await preservePartialEnvelope(file, RAW);
    await fs.writeFile(torn as string, RAW.slice(0, 5));
    setWriteRetryForTesting({ enabled: true, sleep: async () => {} });
    const held = Object.assign(new Error("held"), { code: "EBUSY" });
    const rm = vi.spyOn(fs, "rm").mockRejectedValue(held);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await preservePartialEnvelope(file, RAW)).toBeNull();
      expect(error).toHaveBeenCalledOnce();
      // Once it can be removed, it is copied afresh.
      rm.mockRestore();
      expect(await preservePartialEnvelope(file, RAW)).toBe(torn);
      expect(await fs.readFile(torn as string, "utf-8")).toBe(RAW);
    } finally {
      setWriteRetryForTesting(undefined);
    }
  });

  it("keeps a whole copy whose flush failed: an unflushed copy is better than none", async () => {
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      vi.spyOn(handle, "sync").mockRejectedValueOnce(
        Object.assign(new Error("i/o error"), { code: "EIO", syscall: "fsync" }),
      );
      return handle;
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const kept = await preservePartialEnvelope(file, RAW);
    expect(kept).not.toBeNull();
    expect(error).toHaveBeenCalledOnce();
    expect(await fs.readFile(kept as string, "utf-8")).toBe(RAW);
  });
});
