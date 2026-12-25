import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readRegularFile } from "../../src/server/file-io/regular-file.js";

describe("readRegularFile", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-regular-"));
    file = path.join(dir, "a.pmd");
    await fs.writeFile(file, "whole");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** Report a file longer than it is, as if it shrank after the stat, for the first `times` opens. */
  function shrinking(times: number) {
    const open = fs.open;
    let left = times;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (left-- > 0) {
        const stat = await handle.stat();
        stat.size += 10;
        vi.spyOn(handle, "stat").mockResolvedValue(stat as never);
      }
      return handle;
    });
  }

  it("reads again when the file shrank meanwhile", async () => {
    shrinking(1);
    expect((await readRegularFile(file))?.toString()).toBe("whole");
  });

  it("answers no half of a file that keeps shrinking: it is changing, not unfit", async () => {
    shrinking(9);
    // A save takes it as a change on disk (FILE_MODIFIED), never as a file it can't save into.
    expect(await readRegularFile(file)).toBe("changing");
  });
});
