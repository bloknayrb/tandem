import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = vi.fn(real.readdir);
  const lstat = vi.fn(real.lstat);
  return { ...real, readdir, lstat, default: { ...real, readdir, lstat } };
});

import { type FindRequest, findByName } from "../../../src/server/file-io/find-by-name.js";
import { NameMatch, readTarget, type Steps } from "../../../src/server/file-io/note-names.js";
import type { FoundNotes } from "../../../src/shared/wikilink.js";

const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let base: string;
let home: string;

beforeEach(async () => {
  base = await real.realpath(await real.mkdtemp(path.join(os.tmpdir(), "tandem-find-")));
  home = path.join(base, "home");
  await real.mkdir(home);
});
afterEach(async () => {
  vi.mocked(fsp.readdir).mockReset().mockImplementation(real.readdir);
  vi.mocked(fsp.lstat).mockReset().mockImplementation(real.lstat);
  await real.rm(base, { recursive: true, force: true });
});

/** Empty files, by their paths below the home folder; one ending in `/` is a folder. */
async function put(...files: string[]): Promise<void> {
  for (const f of files) {
    const at = path.join(home, f);
    await real.mkdir(f.endsWith("/") ? at : path.dirname(at), { recursive: true });
    if (!f.endsWith("/")) await real.writeFile(at, "");
  }
}

const ask = (from: string, target: string, more: Partial<FindRequest> = {}) =>
  findByName({ filePath: path.join(home, from), target, home, ...more });

async function found(from: string, target: string, more?: Partial<FindRequest>) {
  const answer = await ask(from, target, more);
  if (typeof answer === "string") throw new Error(answer);
  return answer;
}
const shown = async (...a: Parameters<typeof found>) =>
  (await found(...a)).matches.map((m) => m.shown);

describe("which folder is searched", () => {
  it("is the nearest one at or above the document that Obsidian uses", async () => {
    await put("v/.obsidian/", "v/a/b/Me.md", "v/x/Note.md", "Note.md");
    const answer = await found("v/a/b/Me.md", "Note");
    expect(answer).toMatchObject({ folder: "v", topOnly: false, cut: false, unread: false });
    expect(answer.matches).toEqual([
      { filePath: path.join(home, "v", "x", "Note.md"), shown: "x/Note.md", opens: true },
    ]);
    await put("v/a/.obsidian/");
    expect(await shown("v/a/b/Me.md", "Note")).toEqual([]);
  });

  it("is the document's own folder and those below it when there is none", async () => {
    await put("d/Me.md", "d/sub/Note.md", "Other.md");
    expect(await shown("d/Me.md", "Note")).toEqual(["sub/Note.md"]);
    expect(await shown("d/Me.md", "Other")).toEqual([]);
  });

  it("takes no file, and no link, for Obsidian's folder", async () => {
    await put("v/a/Me.md", "v/Note.md", "v/.obsidian", "elsewhere/");
    expect(await shown("v/a/Me.md", "Note")).toEqual([]);
    await real.rm(path.join(home, "v/.obsidian"));
    await real.symlink(path.join(home, "elsewhere"), path.join(home, "v/.obsidian"), "junction");
    expect(await shown("v/a/Me.md", "Note")).toEqual([]);
  });

  it.each(["", ".."])(
    "is never the home folder or one that holds it, below its top (%j)",
    async (up) => {
      await put(`${up}/.obsidian/`, `${up}/Me.md`, `${up}/Beside.md`, `${up}/sub/Note.md`);
      const from = path.join(up, "Me.md");
      expect(await found(from, "Note")).toMatchObject({ matches: [], topOnly: true });
      expect(await shown(from, "Beside")).toEqual(["Beside.md"]);
    },
  );

  it("does not go up to the home folder, whatever is in it", async () => {
    await put(".obsidian/", "d/Me.md", "e/Note.md");
    expect(await shown("d/Me.md", "Note")).toEqual([]);
  });

  it("says so when the document's folder has gone", async () => {
    await put("v/Note.md");
    expect(await ask("gone/Me.md", "Note")).toBe("unreadable");
  });

  it("is none when the home folder can't be found", async () => {
    await put("d/Me.md", "d/Note.md");
    expect(await ask("d/Me.md", "Note", { home: path.join(base, "gone") })).toBe("unreadable");
  });

  it("is a whole drive only when Obsidian uses it, and stops there", async () => {
    await put("drive/Me.md", "drive/Beside.md", "drive/sub/Note.md", "Above.md");
    const drive = path.join(home, "drive");
    vi.mocked(fsp.lstat).mockImplementation((async (p: string, o: { bigint: true }) => {
      const s = await real.lstat(p, o);
      if (p === drive || p.startsWith(drive + path.sep))
        Object.defineProperty(s, "dev", { value: 99n });
      return s;
    }) as unknown as typeof fsp.lstat);
    expect(await found("drive/Me.md", "Note")).toMatchObject({ matches: [], topOnly: true });
    expect(await shown("drive/Me.md", "Beside")).toEqual(["Beside.md"]);
    // Nor does a repository make it one to search.
    await put("drive/.git/");
    expect(await found("drive/Me.md", "Note")).toMatchObject({ matches: [], topOnly: true });
    await put("drive/.obsidian/");
    expect(await shown("drive/Me.md", "Note")).toEqual(["sub/Note.md"]);
    // From above it, the drive is somewhere else.
    await put("top/.obsidian/", "top/Me.md");
    await real.rename(drive, path.join(home, "top/drive"));
    vi.mocked(fsp.lstat).mockImplementation((async (p: string, o: { bigint: true }) => {
      const s = await real.lstat(p, o);
      if (p.startsWith(path.join(home, "top/drive")))
        Object.defineProperty(s, "dev", { value: 99n });
      return s;
    }) as unknown as typeof fsp.lstat);
    expect(await found("top/Me.md", "Note")).toMatchObject({ matches: [], unread: true });
  });
});

describe("what is left out", () => {
  it("is every link, hidden name and node_modules", async () => {
    await put("out/Note.md", "v/.obsidian/Note.md", "v/.trash/Note.md", "v/node_modules/a/Note.md");
    await put("v/Me.md", "v/.Note.md");
    await real.symlink(path.join(home, "out"), path.join(home, "v/linked"), "junction");
    expect(await found("v/Me.md", "Note")).toMatchObject({ matches: [], unread: false });
  });

  it.skipIf(process.platform === "win32")("is a link to a file", async () => {
    await put("out/Note.md", "v/Me.md");
    await real.symlink(path.join(home, "out/Note.md"), path.join(home, "v/Note.md"));
    expect(await shown("v/Me.md", "Note")).toEqual([]);
  });

  it("is said of a folder that can't be listed", async () => {
    await put("v/Me.md", "v/shut/Note.md", "v/open/Note.md");
    vi.mocked(fsp.readdir).mockImplementation((async (p: string, o: object) => {
      if (p.endsWith("shut")) throw Object.assign(new Error("no"), { code: "EPERM" });
      return real.readdir(p, o as { withFileTypes: true });
    }) as unknown as typeof fsp.readdir);
    expect(await found("v/Me.md", "Note")).toMatchObject({
      matches: [{ shown: "open/Note.md" }],
      unread: true,
      cut: false,
    });
  });
});

describe("what a name means", () => {
  it("takes no notice of case, accents kept apart, no-break spaces, or a heading", async () => {
    await put("v/Me.md", `v/Caf${"e\u0301"} Notes.md`);
    for (const t of [
      "café notes",
      "CAFÉ NOTES",
      "Café\u00a0Notes",
      " Café Notes #Top#Sub",
      "Café Notes#^b1",
    ])
      expect(await shown("v/Me.md", t), t).toHaveLength(1);
  });

  it("adds .md, also after a dot, and prefers the file with that very name", async () => {
    await put(
      "v/Me.md",
      "v/Plan.v2.md",
      "v/Log.txt",
      "v/Log.txt.md",
      "v/Log.md",
      "v/My Plan.v2.md",
    );
    expect(await shown("v/Me.md", "Plan.v2")).toEqual(["Plan.v2.md"]);
    expect(await shown("v/Me.md", "Log.txt")).toEqual(["Log.txt"]);
    expect(await shown("v/Me.md", "Log")).toEqual(["Log.md"]);
  });

  it("finds a file Tandem can't open only when there is no note", async () => {
    await put("v/Me.md", "v/Book.pdf");
    expect((await found("v/Me.md", "Book.pdf")).matches).toMatchObject([{ opens: false }]);
    await put("v/sub/Book.pdf.md");
    expect(await shown("v/Me.md", "Book.pdf")).toEqual(["sub/Book.pdf.md"]);
  });

  it("matches folders by their whole names, from the end of the path", async () => {
    await put("v/.obsidian/", "v/Me.md", "v/x/Work/Note.md", "v/Homework/Note.md");
    expect(await shown("v/Me.md", "Work/Note")).toEqual(["x/Work/Note.md"]);
    expect(await shown("v/Me.md", "work\\note")).toEqual(["x/Work/Note.md"]);
  });

  it("gives every match, those below the document first, then the shortest path", async () => {
    await put(
      "v/.obsidian/",
      "v/b/Me.md",
      "v/b/deep/er/N.md",
      "v/c/N.md",
      "v/a/N.md",
      "v/a/a/N.md",
    );
    expect(await shown("v/b/Me.md", "N")).toEqual([
      "b/deep/er/N.md",
      "a/N.md",
      "c/N.md",
      "a/a/N.md",
    ]);
  });

  it("lets a file whose whole path is the target win", async () => {
    await put("v/.obsidian/", "v/b/Me.md", "v/b/N.md", "v/N.md", "v/x/b/N.md");
    expect(await shown("v/b/Me.md", "N")).toEqual(["N.md"]);
    expect(await shown("v/b/Me.md", "b/N")).toEqual(["b/N.md"]);
  });

  it("counts / from the notes folder, and ./ and ../ from the document's", async () => {
    await put("v/.obsidian/", "v/a/b/Me.md", "v/a/N.md", "v/a/b/N.md", "v/x/N.md", "v/N.md");
    const from = "v/a/b/Me.md";
    expect(await shown(from, "/x/N")).toEqual(["x/N.md"]);
    expect(await shown(from, "/b/N")).toEqual([]);
    expect(await shown(from, "./N")).toEqual(["a/b/N.md"]);
    expect(await shown(from, "../N")).toEqual(["a/N.md"]);
    expect(await shown(from, "../../N")).toEqual(["N.md"]);
    expect(await ask(from, "../../../N")).toBe("outside");
  });

  it.each(["C:\\x\\Note", "https://a.b/Note", "Note:stream"])(
    "takes %j for a name like any other, which no file here has",
    async (target) => {
      await put("v/Me.md", "v/Note.md");
      expect(await shown("v/Me.md", target)).toEqual([]);
    },
  );

  // Windows has no such names.
  it.skipIf(process.platform === "win32")("finds a note with a colon in its name", async () => {
    await put("v/Me.md", "v/Standup 09:00.md");
    expect(await shown("v/Me.md", "Standup 09:00")).toEqual(["Standup 09:00.md"]);
  });

  it.each([
    "\\\\server\\share\\Note",
    "\\Note",
    ".hidden",
    "a/.hidden/Note",
    "a/../../Note",
    "No\u0000te",
    "..",
    "/",
    "#Heading",
    "",
  ])("refuses %j before touching the disk", async (target) => {
    expect(await ask("v/Me.md", target)).toBe("outside");
    expect(fsp.lstat).not.toHaveBeenCalled();
    expect(fsp.readdir).not.toHaveBeenCalled();
  });
});

describe("limits", () => {
  it("looks in one folder only for a link that says which", async () => {
    await put("v/Me.md", "v/N.md", "v/a/N.md", "v/b/c/N.md", "v/b/x/y/N.md");
    const limits = { depth: 2 };
    for (const [target, note] of [
      ["./N", "N.md"],
      ["./A/N", "a/N.md"],
    ]) {
      const r = await found("v/Me.md", target, {
        limits: target === "./N" ? { depth: 1 } : limits,
      });
      expect(r).toMatchObject({ cut: false, matches: [{ shown: note }] });
    }
  });

  it("says so when it stops early, or has more than it lists", async () => {
    await put("v/Me.md", "v/a/N.md", "v/b/c/N.md", "v/b/c/d/N.md");
    expect(await found("v/Me.md", "N", { limits: { entries: 4 } })).toMatchObject({ cut: true });
    expect(await found("v/Me.md", "N", { limits: { depth: 2 } })).toMatchObject({
      cut: true,
      matches: [{ shown: "a/N.md" }],
    });
    await put(...Array.from({ length: 21 }, (_, i) => `v/many/${i}/Same.md`));
    const many = await found("v/Me.md", "Same");
    expect(many.matches).toHaveLength(20);
    expect(many).toMatchObject({ cut: false, more: true });
  });

  it("answers in time from a drive that has gone, and holds up only so many", async () => {
    await put("v/Me.md", "w/Me.md", "x/Me.md", "x/N.md");
    const release: (() => void)[] = [];
    vi.mocked(fsp.readdir).mockImplementation((async (p: string, o: object) => {
      if (/[vw]$/.test(p)) await new Promise<void>((r) => release.push(r));
      return real.readdir(p, o as { withFileTypes: true });
    }) as unknown as typeof fsp.readdir);
    const limits = { timeMs: 30 };
    expect(await found("v/Me.md", "N", { limits })).toMatchObject({ matches: [], cut: true });
    expect(await ask("v/Me.md", "N", { limits })).toBe("busy");
    expect(await shown("x/Me.md", "N")).toEqual(["N.md"]);
    await ask("w/Me.md", "N", { limits });
    expect(await ask("x/Me.md", "N")).toBe("busy");
    for (const r of release) r();
    await vi.waitFor(async () => expect(await shown("x/Me.md", "N")).toEqual(["N.md"]));
  });

  it("stops when the window gives up", async () => {
    await put("v/Me.md", "v/a/N.md");
    expect(
      ((await ask("v/Me.md", "N", { signal: AbortSignal.abort() })) as FoundNotes).matches,
    ).toEqual([]);
    expect(fsp.readdir).not.toHaveBeenCalled();
  });
});

it("names that differ in capitals alone are in one order, whatever the disk's is", () => {
  const match = new NameMatch(readTarget("note") as Steps, []);
  const found = ["/v/note.md", "/v/Note.md", "/v/NOTE.md"].map((filePath) => ({
    filePath,
    names: ["note.md"],
  }));
  const order = ["/v/NOTE.md", "/v/Note.md", "/v/note.md"];
  expect(match.inOrder(found).map((f) => f.filePath)).toEqual(order);
  expect(match.inOrder([...found].reverse()).map((f) => f.filePath)).toEqual(order);
});
