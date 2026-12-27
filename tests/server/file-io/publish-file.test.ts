import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishFile, publishFileSync } from "../../../src/server/file-io/publish-file.js";

let dir: string;
let temp: string;
let dest: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "publish-file-"));
  temp = path.join(dir, ".dest.tmp");
  dest = path.join(dir, "dest.json");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fsyncError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: fsync`), { code, syscall: "fsync" });
}

/** Options of the one flushed write the helper makes, sync or async. */
function writeOptions(spy: { mock: { calls: unknown[][] } }): unknown {
  expect(spy.mock.calls).toHaveLength(1);
  return spy.mock.calls[0][2];
}

const FLUSHED_PRIVATE_NEW = { flag: "wx", mode: 0o600, flush: true };

describe("publishFile", () => {
  it("writes the data to the destination and leaves no temp file", async () => {
    await publishFile(temp, dest, "one");
    expect(fs.readFileSync(dest, "utf8")).toBe("one");
    expect(fs.readdirSync(dir)).toEqual(["dest.json"]);
  });

  it("replaces an existing destination", async () => {
    fs.writeFileSync(dest, "old");
    await publishFile(temp, dest, new Uint8Array([110, 101, 119]));
    expect(fs.readFileSync(dest, "utf8")).toBe("new");
  });

  it("creates the temp new, owner-only and flushed", async () => {
    const write = vi.spyOn(fs.promises, "writeFile");
    await publishFile(temp, dest, "one");
    expect(writeOptions(write)).toMatchObject(FLUSHED_PRIVATE_NEW);
  });

  it.skipIf(process.platform === "win32")("publishes the file owner-only", async () => {
    await publishFile(temp, dest, "one");
    expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
  });

  it("refuses a temp name that already exists, and leaves the destination alone", async () => {
    fs.writeFileSync(dest, "old");
    fs.writeFileSync(temp, "planted");
    await expect(publishFile(temp, dest, "new")).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(dest, "utf8")).toBe("old");
    expect(fs.readFileSync(temp, "utf8")).toBe("planted");
  });

  it.skipIf(process.platform === "win32")(
    "never writes through a link at the temp name",
    async () => {
      const victim = path.join(dir, "victim");
      fs.writeFileSync(victim, "untouched");
      fs.symlinkSync(victim, temp);
      await expect(publishFile(temp, dest, "new")).rejects.toMatchObject({ code: "EEXIST" });
      expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
    },
  );

  it("removes the temp and rethrows when the rename fails", async () => {
    vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(
      Object.assign(new Error("EPERM"), { code: "EPERM" }),
    );
    await expect(publishFile(temp, dest, "one")).rejects.toMatchObject({ code: "EPERM" });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("removes its own temp when the rename, not the create, answers EEXIST", async () => {
    vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(
      Object.assign(new Error("EEXIST"), { code: "EEXIST", syscall: "rename" }),
    );
    await expect(publishFile(temp, dest, "one")).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("publishes on a filesystem that cannot fsync", async () => {
    const real = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, "writeFile").mockImplementationOnce(async (p, data, opts) => {
      await real(p, data, { ...(opts as object), flush: false });
      throw fsyncError("ENOTSUP");
    });
    await publishFile(temp, dest, "one");
    expect(fs.readFileSync(dest, "utf8")).toBe("one");
  });

  it("refuses when the fsync fails for real, and removes the temp", async () => {
    const real = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, "writeFile").mockImplementationOnce(async (p, data, opts) => {
      await real(p, data, { ...(opts as object), flush: false });
      throw fsyncError("EIO");
    });
    await expect(publishFile(temp, dest, "one")).rejects.toMatchObject({ code: "EIO" });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("with anyFlushFailure, publishes although the fsync failed for real", async () => {
    const real = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, "writeFile").mockImplementationOnce(async (p, data, opts) => {
      await real(p, data, { ...(opts as object), flush: false });
      throw fsyncError("EIO");
    });
    await publishFile(temp, dest, "one", { anyFlushFailure: true });
    expect(fs.readFileSync(dest, "utf8")).toBe("one");
  });

  it("with anyFlushFailure, a failed write is still a failure", async () => {
    vi.spyOn(fs.promises, "writeFile").mockRejectedValueOnce(
      Object.assign(new Error("ENOSPC"), { code: "ENOSPC", syscall: "write" }),
    );
    await expect(publishFile(temp, dest, "one", { anyFlushFailure: true })).rejects.toMatchObject({
      code: "ENOSPC",
    });
    expect(fs.existsSync(dest)).toBe(false);
  });
});

describe("publishFileSync", () => {
  it("writes the data to the destination and leaves no temp file", () => {
    publishFileSync(temp, dest, "one");
    expect(fs.readFileSync(dest, "utf8")).toBe("one");
    expect(fs.readdirSync(dir)).toEqual(["dest.json"]);
  });

  it("creates the temp new, owner-only and flushed, from bytes", () => {
    // A string with a UTF-8 encoding takes Node's fast path, which never fsyncs.
    const write = vi.spyOn(fs, "writeFileSync");
    publishFileSync(temp, dest, "one");
    expect(writeOptions(write)).toMatchObject(FLUSHED_PRIVATE_NEW);
    expect(Buffer.isBuffer(write.mock.calls[0][1])).toBe(true);
  });

  it("refuses a temp name that already exists, and leaves the destination alone", () => {
    fs.writeFileSync(dest, "old");
    fs.writeFileSync(temp, "planted");
    expect(() => publishFileSync(temp, dest, "new")).toThrow(/EEXIST/);
    expect(fs.readFileSync(dest, "utf8")).toBe("old");
    expect(fs.readFileSync(temp, "utf8")).toBe("planted");
  });

  it("removes the temp and rethrows when the rename fails", () => {
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    expect(() => publishFileSync(temp, dest, "one")).toThrow(/EPERM/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("removes its own temp when the rename, not the create, answers EEXIST", () => {
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EEXIST"), { code: "EEXIST", syscall: "rename" });
    });
    expect(() => publishFileSync(temp, dest, "one")).toThrow(/EEXIST/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("replaces an existing destination", () => {
    fs.writeFileSync(dest, "old");
    publishFileSync(temp, dest, "new");
    expect(fs.readFileSync(dest, "utf8")).toBe("new");
  });

  it.skipIf(process.platform === "win32")("publishes owner-only, never through a link", () => {
    const victim = path.join(dir, "victim");
    fs.writeFileSync(victim, "untouched");
    fs.symlinkSync(victim, temp);
    expect(() => publishFileSync(temp, dest, "new")).toThrow(/EEXIST/);
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
    fs.unlinkSync(temp);
    publishFileSync(temp, dest, "new");
    expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
  });

  it("publishes on a filesystem that cannot fsync", () => {
    const real = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce((p, data, opts) => {
      real(p, data, { ...(opts as object), flush: false });
      throw fsyncError("EINVAL");
    });
    publishFileSync(temp, dest, "one");
    expect(fs.readFileSync(dest, "utf8")).toBe("one");
  });

  it("refuses when the fsync fails for real, and removes the temp", () => {
    const real = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce((p, data, opts) => {
      real(p, data, { ...(opts as object), flush: false });
      throw fsyncError("EIO");
    });
    expect(() => publishFileSync(temp, dest, "one")).toThrow(/EIO/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
