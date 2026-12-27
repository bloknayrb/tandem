import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  flushHandle,
  isRefusedFlush,
  tolerateFlushUnsupported,
  tolerateFlushUnsupportedSync,
} from "../../src/server/file-io/flush-unsupported.js";

const errno = (code: string, syscall: string) =>
  Object.assign(new Error(`${code}: ${syscall}`), { code, syscall });

describe("flush-unsupported helpers", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-unsupported-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a refused flush is the unsupported errno from fsync, and nothing else", () => {
    for (const code of ["EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]) {
      expect(isRefusedFlush(errno(code, "fsync")), code).toBe(true);
    }
    // The same errno from the write itself is a real failure.
    expect(isRefusedFlush(errno("EINVAL", "write"))).toBe(false);
    expect(isRefusedFlush(errno("EINVAL", "open"))).toBe(false);
    // A real fsync failure is not "unsupported".
    expect(isRefusedFlush(errno("EIO", "fsync"))).toBe(false);
    expect(isRefusedFlush(errno("ENOSPC", "fsync"))).toBe(false);
    expect(isRefusedFlush(undefined)).toBe(false);
  });

  it("the async form writes for real, swallows a refused flush and rethrows the rest", async () => {
    const file = path.join(dir, "a.txt");
    await tolerateFlushUnsupported(
      fs.promises.writeFile(file, "whole", { flag: "wx", mode: 0o600, flush: true }),
    );
    expect(fs.readFileSync(file, "utf8")).toBe("whole");

    await expect(
      tolerateFlushUnsupported(Promise.reject(errno("EINVAL", "fsync"))),
    ).resolves.toBeUndefined();
    await expect(tolerateFlushUnsupported(Promise.reject(errno("EIO", "fsync")))).rejects.toThrow(
      "EIO",
    );
    await expect(
      tolerateFlushUnsupported(Promise.reject(errno("EINVAL", "write"))),
    ).rejects.toThrow("EINVAL");
    // `wx` over an existing name is the caller's error to see, never swallowed.
    await expect(
      tolerateFlushUnsupported(fs.promises.writeFile(file, "again", { flag: "wx", flush: true })),
    ).rejects.toMatchObject({ code: "EEXIST" });
  });

  it("the sync form does the same", () => {
    const file = path.join(dir, "b.txt");
    tolerateFlushUnsupportedSync(() =>
      fs.writeFileSync(file, Buffer.from("whole"), { mode: 0o600, flush: true }),
    );
    expect(fs.readFileSync(file, "utf8")).toBe("whole");

    expect(() =>
      tolerateFlushUnsupportedSync(() => {
        throw errno("ENOTSUP", "fsync");
      }),
    ).not.toThrow();
    expect(() =>
      tolerateFlushUnsupportedSync(() => {
        throw errno("ENOSPC", "write");
      }),
    ).toThrow("ENOSPC");
  });

  it("flushHandle syncs a real handle and tolerates a handle that cannot", async () => {
    const file = path.join(dir, "c.txt");
    const handle = await fs.promises.open(file, "wx", 0o600);
    try {
      await handle.writeFile("whole");
      await flushHandle(handle);
    } finally {
      await handle.close();
    }
    expect(fs.readFileSync(file, "utf8")).toBe("whole");

    await expect(
      flushHandle({ sync: () => Promise.reject(errno("EINVAL", "fsync")) }),
    ).resolves.toBeUndefined();
    await expect(
      flushHandle({ sync: () => Promise.reject(errno("EIO", "fsync")) }),
    ).rejects.toThrow("EIO");
  });
});
