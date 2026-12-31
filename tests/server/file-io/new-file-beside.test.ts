import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  carryInternetMark,
  freeNameBeside,
  writeBeside,
} from "../../../src/server/file-io/new-file-beside.js";

const WIN = process.platform === "win32";
let dir: string;
let source: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "new-file-beside-"));
  source = join(dir, "v1.2 notes.md");
  writeFileSync(source, "# Notes");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("writeBeside", () => {
  it("numbers a name that is in use, by a file or by `taken`", async () => {
    expect(await freeNameBeside(source, ".pmd")).toBe("v1.2 notes.pmd");
    writeFileSync(join(dir, "v1.2 notes.pmd"), "other");
    const taken = async (p: string) => p.endsWith("-1.pmd");
    expect(await freeNameBeside(source, ".pmd", taken)).toBe("v1.2 notes-2.pmd");
    const target = await writeBeside(source, ".pmd", "new", taken);
    expect(target).toBe(join(dir, "v1.2 notes-2.pmd"));
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(readFileSync(join(dir, "v1.2 notes.pmd"), "utf8")).toBe("other");
  });

  it.skipIf(WIN)("counts a link to nothing as a name in use, and never replaces it", async () => {
    symlinkSync(join(dir, "nowhere"), join(dir, "v1.2 notes.pmd"));
    expect(await writeBeside(source, ".pmd", "new")).toBe(join(dir, "v1.2 notes-1.pmd"));
  });

  it("leaves alone a file that took the name after it was found free", async () => {
    const first = join(dir, "v1.2 notes.pmd");
    const target = await writeBeside(source, ".pmd", "new", async (p) => {
      if (p === first) writeFileSync(first, "theirs");
      return false;
    });
    expect(target).toBe(join(dir, "v1.2 notes-1.pmd"));
    expect(readFileSync(first, "utf8")).toBe("theirs");
  });

  it("gives two at once a file each", async () => {
    const [a, b] = await Promise.all(["one", "two"].map((t) => writeBeside(source, ".pmd", t)));
    expect(a).not.toBe(b);
    expect([readFileSync(a, "utf8"), readFileSync(b, "utf8")]).toEqual(["one", "two"]);
  });

  it("leaves nothing behind when the write fails", async () => {
    const full = Object.assign(new Error("full"), { code: "ENOSPC" });
    vi.spyOn(fs, "rename").mockRejectedValue(full);
    await expect(writeBeside(source, ".pmd", "new")).rejects.toBe(full);
    expect(readdirSync(dir)).toEqual(["v1.2 notes.md"]);
  });

  it("carries the internet mark", async () => {
    // Off Windows the stream is an ordinary file name.
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    writeFileSync(`${source}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
    const target = await writeBeside(source, ".pmd", "new");
    expect(readFileSync(`${target}:Zone.Identifier`, "utf8")).toContain("ZoneId=3");
  });
});

// The stream is an ordinary file name off Windows, so the reading and the
// writing run everywhere; a real drive is the Windows CI job's.
describe("carryInternetMark", () => {
  const target = () => join(dir, "copy.pmd");
  const mark = (text: string) => writeFileSync(`${source}:Zone.Identifier`, text);
  const carried = async (platform?: NodeJS.Platform) => {
    await carryInternetMark(source, target(), platform);
    try {
      return readFileSync(`${target()}:Zone.Identifier`, "utf8");
    } catch {
      return null;
    }
  };

  it.each([
    "[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://secret.test\r\n",
    "zoneid = 4",
    "ZoneId=03x",
  ])("marks the copy of a file from the internet, without its address (%j)", async (text) => {
    mark(text);
    expect(await carried("win32")).toBe("[ZoneTransfer]\r\nZoneId=3\r\n");
  });

  it.each(["[ZoneTransfer]\r\nZoneId=2\r\n", "ZoneId=33", "ZoneId=", "nothing"])(
    "leaves any other alone (%j)",
    async (text) => {
      mark(text);
      expect(await carried("win32")).toBeNull();
    },
  );

  it("does nothing for a file with no mark, or a share", async () => {
    expect(await carried("win32")).toBeNull();
    await carryInternetMark("\\\\host\\share\\a.md", target(), "win32");
    expect(readdirSync(dir).filter((n) => n.includes("copy"))).toEqual([]);
  });

  it.skipIf(WIN)("reads no such file on another platform", async () => {
    mark("ZoneId=3");
    expect(await carried()).toBeNull();
  });
});
