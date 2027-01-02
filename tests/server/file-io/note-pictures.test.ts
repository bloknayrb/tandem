import type { BigIntStats } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const names = ["lstat", "readdir", "open", "readlink"] as const;
  const spied = Object.fromEntries(names.map((n) => [n, vi.fn(real[n] as never)]));
  return { ...real, ...spied, default: { ...real, ...spied } };
});

/** Folders that are on another disk than what is in them. */
const disks = vi.hoisted(() => ({ others: new Set<bigint>() }));
vi.mock("../../../src/server/file-io/same-file.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/server/file-io/same-file.js")>();
  const deviceOf = (s: BigIntStats) => (disks.others.has(s.ino) ? -1n : real.deviceOf(s));
  return { ...real, deviceOf };
});

import { takeDiskSlot } from "../../../src/server/file-io/disk-slots.js";
import { findPictures, readPicture } from "../../../src/server/file-io/note-pictures.js";
import { MAX_PICTURE_BYTES, type PictureTarget } from "../../../src/shared/note-pictures.js";
import { grayPng as png } from "../../helpers/png.js";

const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

/** A JPEG whose frame header stands behind `before` bytes of other segments. */
function jpeg(w: number, h: number, before = 0): Buffer {
  const segment = (marker: number, data: Buffer) => {
    const head = Buffer.from([0xff, marker, 0, 0]);
    head.writeUInt16BE(data.length + 2, 2);
    return Buffer.concat([head, data]);
  };
  const frame = Buffer.from([8, 0, 0, 0, 0, 1]);
  frame.writeUInt16BE(h, 1);
  frame.writeUInt16BE(w, 3);
  const others: Buffer[] = [];
  for (let left = before; left > 0; left -= 60_000)
    others.push(segment(0xe2, Buffer.alloc(60_000)));
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...others,
    segment(0xc0, frame),
    segment(0xda, Buffer.alloc(4)),
    Buffer.from([1, 2, 3, 0xff, 0xd9]),
  ]);
}

let base: string;
let home: string;

beforeEach(async () => {
  base = await real.realpath(await real.mkdtemp(path.join(os.tmpdir(), "tandem-pictures-")));
  home = path.join(base, "home");
  await real.mkdir(home);
});
afterEach(async () => {
  disks.others.clear();
  for (const n of ["lstat", "readdir", "open", "readlink"] as const)
    vi.mocked(fsp[n])
      .mockReset()
      .mockImplementation(real[n] as never);
  await real.rm(base, { recursive: true, force: true });
});

/** Pictures, each `width` wide, by their paths below the home folder; one ending in `/` is a folder. */
async function put(files: Record<string, number | Buffer | string>): Promise<void> {
  for (const [f, what] of Object.entries(files)) {
    const at = path.join(home, f);
    await real.mkdir(f.endsWith("/") ? at : path.dirname(at), { recursive: true });
    if (!f.endsWith("/")) await real.writeFile(at, typeof what === "number" ? png(what, 10) : what);
  }
}

const p = (text: string): PictureTarget => ({ form: "path", text });
const n = (text: string): PictureTarget => ({ form: "name", text });
const ask = (from: string, ...targets: PictureTarget[]) =>
  findPictures({ filePath: path.join(home, from), targets, home });
/** The width, or why there is none. */
const shown = async (from: string, ...targets: PictureTarget[]) =>
  (await ask(from, ...targets)).map((a) => ("reason" in a ? a.reason : a.w));

describe("a picture written as a path", () => {
  it("is found from the document's folder, then from the top one", async () => {
    await put({
      "v/.obsidian/": 0,
      "v/a/one.png": 1,
      "v/a/my pic.png": 2,
      "v/b/two.png": 3,
      "v/b/one.png": 4,
      "v/three.png": 5,
      "v/a/100%.png": 6,
    });
    expect(
      await shown(
        "v/a/Me.md",
        p("one.png"),
        p("my%20pic.png"),
        p("my pic.png"),
        p("../b/two.png"),
        p("..\\b\\two.png"),
        p("b/one.png"),
        p("/b/one.png"),
        p("/one.png"),
        p("./three.png"),
        p("../three.png?x#y"),
        p("100%.png"),
      ),
    ).toEqual([1, 2, 2, 3, 3, 4, 4, "missing", "missing", 5, 6]);
  });

  it("finds a repository that is a disk of its own, as a container mounts one", async () => {
    await put({ "r/docs/Me.md": "", "r/Me.md": "", "r/img/x.png": 1 });
    disks.others.add((await real.stat(home, { bigint: true })).ino);
    // A disk that is none is looked through by nobody.
    expect(await shown("r/Me.md", p("img/x.png"))).toEqual(["outside"]);
    await put({ "r/.git/": 0 });
    expect(await shown("r/Me.md", p("img/x.png"))).toEqual([1]);
    expect(await shown("r/docs/Me.md", p("../img/x.png"))).toEqual([1]);
    // A name is still not looked for in all of it.
    expect(await shown("r/Me.md", n("x.png"))).toEqual(["missing"]);
  });

  it("can name a file anywhere in a repository, which a name can't be looked for in", async () => {
    await put({ "r/.git": "gitdir: x", "r/docs/Me.md": "", "r/img/x.png": 1 });
    expect(
      await shown("r/docs/Me.md", p("../img/x.png"), p("x.png"), n("x.png"), p("../../x.png")),
    ).toEqual([1, "missing", "missing", "outside"]);
    // A notes folder above it holds the repository too.
    await put({ ".v/": 0, "v/.obsidian/": 0, "v/r/.git/": 0, "v/r/Me.md": "", "v/up.png": 2 });
    expect(await shown("v/r/Me.md", p("../up.png"), n("up.png"))).toEqual([2, 2]);
  });

  it("stays in the document's own folder when nothing marks one above", async () => {
    await put({ "d/Me.md": "", "up.png": 1, "d/sub/in.png": 2 });
    expect(await shown("d/Me.md", p("../up.png"), p("sub/in.png"))).toEqual(["outside", 2]);
  });

  it("is only what lies beside a document in the home folder", async () => {
    await put({
      "Me.md": "",
      "pic.png": 1,
      "Pictures/private.png": 2,
      ".obsidian/": 0,
      ".git/": 0,
    });
    await real.symlink(path.join(home, "Pictures/private.png"), path.join(home, "link.png"));
    expect(
      await shown(
        "Me.md",
        p("pic.png"),
        p("Pictures/private.png"),
        p("link.png"),
        n("private.png"),
      ),
    ).toEqual([1, "outside", "outside", "missing"]);
  });

  it.each([
    "//host/share/x.png",
    "\\\\host\\share\\x.png",
    "\\x.png",
    "C:\\x.png",
    "file:///x.png",
    "https://example.com/x.png",
    "x.png:stream",
    "%2Fetc%2Fx.png",
    "a/../x.png",
    "a/../../x.png",
    "~/../x.png",
    [".git/x.png", "hidden"],
    [".hidden.png", "hidden"],
    ["\u200c.git/x.png", "hidden"],
    ["%E2%80%8C.git/x.png", "hidden"],
  ])("is refused without a look at the disk beyond the folder: %s", async (row) => {
    const [address, why] = typeof row === "string" ? [row, "outside"] : row;
    await put({ "d/Me.md": "", "d/.git/x.png": 1, "d/a/x.png": 1, "x.png": 1, "d/.hidden.png": 1 });
    vi.mocked(fsp.open).mockClear();
    expect(await shown("d/Me.md", p(address))).toEqual([why]);
    expect(fsp.open).not.toHaveBeenCalled();
  });

  it("can lie beside a document that is in a hidden folder itself", async () => {
    await put({ "r/.git/": 0, "r/.github/README.md": "", "r/README.md": "" });
    await put({ "r/.github/a/l.png": 1, "r/.github/.b/l.png": 2 });
    expect(await shown("r/.github/README.md", p("a/l.png"), p(".b/l.png"))).toEqual([1, "hidden"]);
    await put({ "v/.obsidian/": 0, "v/.d/e/Me.md": "", "v/.d/e/b.png": 6, "v/.d/f/c.png": 7 });
    expect(await shown("v/.d/e/Me.md", p("b.png"), n("b.png"), n("c.png"))).toEqual([
      6,
      6,
      "missing",
    ]);
    const named = [p(".github/a/l.png"), n(".github/a/l.png"), n("..\\l.png/.x.png"), n("")];
    expect(await shown("r/README.md", ...named)).toEqual(["hidden", "hidden", "hidden", "missing"]);
  });
});

describe("a picture written as a name", () => {
  it("is the one Obsidian would show", async () => {
    await put({
      "v/.obsidian/": 0,
      "v/a/Me.md": "",
      "v/pic.png": 1,
      "v/a/pic.png": 2,
      "v/a/near.png": 3,
      "v/b/near.png": 4,
      "v/b/deep/Far Away.PNG": 5,
      "v/b/deep/pic.png": 6,
    });
    expect(
      await shown(
        "v/a/Me.md",
        n("pic.png"),
        n("near.png"),
        n("far away.png"),
        n("deep/pic.png"),
        n("my%20pic.png"),
        n("../b/near.png"),
        n("gone.png"),
      ),
    ).toEqual([1, 3, 5, 6, "missing", 4, "missing"]);
  });

  it("is looked for when Obsidian wrote it as Markdown, and only then", async () => {
    await put({
      "v/.obsidian/": 0,
      "v/a/Me.md": "",
      "v/b/x y.png": 1,
      "d/Me.md": "",
      "d/s/x.png": 2,
    });
    expect(await shown("v/a/Me.md", p("x%20y.png"), p("./x%20y.png"), p("c/x%20y.png"))).toEqual([
      1,
      "missing",
      "missing",
    ]);
    expect(await shown("d/Me.md", p("x.png"), n("x.png"))).toEqual(["missing", 2]);
  });

  it("is found with one listing for all of them", async () => {
    const files = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`v/p/${i}.png`, i + 1]));
    await put({ "v/Me.md": "", ...files });
    vi.mocked(fsp.readdir).mockClear();
    const names = Array.from({ length: 50 }, (_, i) => n(`${i}.png`));
    expect(await shown("v/Me.md", ...names)).toEqual(names.map((_, i) => i + 1));
    expect(fsp.readdir).toHaveBeenCalledTimes(2);
  });
});

it("a listing that takes too long holds up the names alone", async () => {
  await put({ "v/.obsidian/": 0, "v/Me.md": "", "v/x.png": 1, "v/b/y.png": 2 });
  let go = () => {};
  const until = new Promise<void>((r) => {
    go = r;
  });
  vi.mocked(fsp.readdir).mockImplementation((async (at: string, o: never) => {
    await until;
    return real.readdir(at, o);
  }) as never);
  const filePath = path.join(home, "v/Me.md");
  const targets = [n("y.png"), p("y.png"), p("x.png"), p("./gone.png")];
  const answer = await findPictures({ filePath, targets, home, timeMs: 200 });
  expect(answer).toMatchObject([
    { reason: "later" },
    { reason: "later" },
    { w: 1 },
    { reason: "missing" },
  ]);
  go();
  expect(await shown("v/Me.md", ...targets)).toEqual([2, 2, 1, "missing"]);
});

it("a folder that is large and slow is gone through in part, and not each time", async () => {
  const more = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`v/b${i}/y${i}.png`, 2]));
  await put({ "v/.obsidian/": 0, "v/Me.md": "", "v/x.png": 1, ...more });
  vi.mocked(fsp.readdir).mockImplementation((async (at: string, o: never) => {
    await new Promise((r) => setTimeout(r, 50));
    return real.readdir(at, o);
  }) as never);
  const filePath = path.join(home, "v/Me.md");
  const targets = [n("x.png"), n("gone.png")];
  const listed = () => vi.mocked(fsp.readdir).mock.calls.length;
  for (let i = 0; i < 2; i++) {
    const before = listed();
    const answer = await findPictures({ filePath, targets, home, timeMs: 1_200 });
    expect(answer).toMatchObject([{ w: 1 }, { reason: "cut" }]);
    expect(listed() > before).toBe(i === 0);
  }
  expect(listed()).toBeLessThan(25);

  // The user put it there, and came back.
  await put({ "v/gone.png": 3 });
  const again = await findPictures({ filePath, targets, home, fresh: true, timeMs: 1_200 });
  expect(again).toMatchObject([{ w: 1 }, { w: 3 }]);
});

describe("a link on the way", () => {
  it("is followed inside the folder, and never asked about outside it", async () => {
    await put({ "d/Me.md": "", "d/in/x.png": 1, "out/x.png": 2, "d/.h/x.png": 3 });
    const link = (to: string, at: string) =>
      real.symlink(path.join(home, to), path.join(home, "d", at), "junction");
    await link("d/in", "ok");
    await link("out", "away");
    await link("d/.h", "hid");
    await real.symlink("../out/x.png", path.join(home, "d/rel.png"));
    await real.symlink("/net/host/share/x.png", path.join(home, "d/net.png"));
    for (const call of [fsp.lstat, fsp.readlink, fsp.open]) vi.mocked(call).mockClear();
    expect(
      await shown(
        "d/Me.md",
        p("ok/x.png"),
        p("away/x.png"),
        p("hid/x.png"),
        p("rel.png"),
        p("net.png"),
      ),
    ).toEqual([1, "outside", "hidden", "outside", "outside"]);
    const asked = [fsp.lstat, fsp.readlink, fsp.open].flatMap((call) =>
      vi.mocked(call).mock.calls.map(([at]) => String(at)),
    );
    const beyond = asked.filter((at) => at.startsWith(path.join(home, "out")) || /^\/net/.test(at));
    expect(beyond).toEqual([]);
  });

  it("put in the file's place while it is opened is not read", async () => {
    await put({ "d/Me.md": "", "d/x.png": 1, "out.png": 2 });
    vi.mocked(fsp.open).mockImplementation((async (at: string, flags: number) => {
      const handle = await real.open(at, flags);
      await real.rm(at);
      await real.symlink(path.join(home, "out.png"), at);
      return handle;
    }) as never);
    expect(await shown("d/Me.md", p("x.png"))).toEqual(["outside"]);
  });

  it("is not needed to reach another disk, which is left out too", async () => {
    await put({ "d/Me.md": "", "d/disk/x.png": 1 });
    const disk = path.join(home, "d/disk");
    vi.mocked(fsp.lstat).mockImplementation((async (at: string, o?: { bigint: true }) => {
      const s = await real.lstat(at, o);
      if (o && at.startsWith(disk)) Object.defineProperty(s, "dev", { value: 99n });
      return s;
    }) as never);
    expect(await shown("d/Me.md", p("disk/x.png"))).toEqual(["outside"]);
  });
});

it("a name that Windows made up is refused, and one that only looks like it is not", async () => {
  await put({ "d/Me.md": "", "d/pic~1.png": 1, "d/other~1/x.png": 2 });
  const list = vi.mocked(fsp.readdir);
  expect(await shown("d/Me.md", p("pic~1.png"))).toEqual([1]);
  // A folder lists the long names alone.
  list.mockImplementation((async (at: string, o: never) =>
    (await real.readdir(at, o)).filter((e) => !String(e).includes("other~1"))) as never);
  expect(await shown("d/Me.md", p("other~1/x.png"))).toEqual(["outside"]);
});

describe("what a file holds", () => {
  it("says what it is, whatever it is called", async () => {
    await put({
      "d/Me.md": "",
      "d/a.png": jpeg(30, 20),
      "d/b.jpg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
      "d/c.txt": 7,
      "d/late.jpg": jpeg(40, 30, 900_000),
      "d/never.jpg": jpeg(40, 30, 5_000_000),
      "d/cut.png": png(8, 8).subarray(0, 20),
      "d/wide.png": png(20_000, 10),
      "d/many.png": png(12_000, 12_000),
      "d/photo.png": png(8_000, 6_000),
      "d/dir.png/": 0,
      "d/empty.png": "",
    });
    const [a] = await ask("d/Me.md", p("a.png"));
    expect(a).toEqual({ at: "/a.png", v: expect.any(String), type: "image/jpeg", w: 30, h: 20 });
    const rest = ["b.jpg", "c.txt", "late.jpg", "never.jpg", "cut.png", "wide.png", "many.png"];
    expect(
      await shown(
        "d/Me.md",
        ...[...rest, "photo.png", "dir.png", "empty.png"].map((name) => p(name)),
      ),
    ).toEqual([
      "format",
      7,
      40,
      "unreadable",
      "unreadable",
      "too-large",
      "too-large",
      8_000,
      "missing",
      "format",
    ]);
  });

  it("is no WebP picture for the word alone", async () => {
    await put({ "d/Me.md": "", "d/a.png": `12345678WEBP${"x".repeat(40)}` });
    expect(await shown("d/Me.md", p("a.png"))).toEqual(["format"]);
  });

  it("is not read at all past the size limit", async () => {
    await put({ "d/Me.md": "", "d/big.png": 1 });
    await real.truncate(path.join(home, "d/big.png"), MAX_PICTURE_BYTES + 1);
    expect(await shown("d/Me.md", p("big.png"))).toEqual(["too-large"]);
  });
});

describe("its bytes", () => {
  const read = async (from: string, at: string, v: string) =>
    readPicture({ filePath: path.join(home, from), at, v, home });

  // Windows has no such files.
  it.skipIf(process.platform === "win32")("are sent whatever the file is called", async () => {
    const names = ["What now?.png", 'a "b".png', "con.png", "Trip: day 1/x.png", "end /x.png"];
    const long = `${"d".repeat(200)}/`.repeat(6);
    await put({ "v/.obsidian/": 0, "v/Me.md": "" });
    await put(Object.fromEntries([...names, `${long}y.png`].map((f) => [`v/${f}`, 1])));
    for (const f of [...names, "y.png"]) {
      const [found] = await ask("v/Me.md", n(f));
      if ("reason" in found) throw new Error(`${f}: ${found.reason}`);
      expect(await read("v/Me.md", found.at, found.v)).toHaveProperty("bytes");
    }
    expect(await shown("v/Me.md", p("What now%3F.png"), p("con.png"))).toEqual([1, 1]);
  });

  it("are not sent for a GIF with a frame past the limits, large as its first may be", async () => {
    const frame = (w: number, h: number) => {
      const b = Buffer.from([0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 0, 0]);
      b.writeUInt16LE(w, 5);
      b.writeUInt16LE(h, 7);
      return b;
    };
    const gif = (...frames: Buffer[]) =>
      Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(7), ...frames, Buffer.from(";")]);
    await put({
      "d/Me.md": "",
      "d/a.gif": gif(frame(7_000, 7_000), frame(60_000, 60_000)),
      "d/b.gif": gif(frame(7_000, 7_000), frame(10, 10)),
    });
    const got: unknown[] = [];
    for (const f of await ask("d/Me.md", p("a.gif"), p("b.gif"))) {
      if ("reason" in f) throw new Error(f.reason);
      got.push(await read("d/Me.md", f.at, f.v));
    }
    expect(got).toEqual([{ reason: "unreadable" }, expect.objectContaining({ type: "image/gif" })]);
  });

  it("are those of the version that was found, by its place from the top", async () => {
    await put({ "v/.obsidian/": 0, "v/a/Me.md": "", "v/b/50% off.png": 9 });
    const [found] = await ask("v/a/Me.md", n("50% off.png"));
    if ("reason" in found) throw new Error(found.reason);
    expect(found.at).toBe("/b/50% off.png");
    expect(await read("v/a/Me.md", found.at, found.v)).toEqual({
      type: "image/png",
      bytes: png(9, 10),
    });
    await put({ "v/b/50% off.png": png(9, 10, 5) });
    expect(await read("v/a/Me.md", found.at, found.v)).toEqual({ reason: "changed" });
  });

  it("are whole, or not sent", async () => {
    await put({ "d/Me.md": "", "d/x.png": png(8, 8, 100).subarray(0, 90) });
    const [found] = await ask("d/Me.md", p("x.png"));
    if ("reason" in found) throw new Error(found.reason);
    expect(await read("d/Me.md", found.at, found.v)).toEqual({ reason: "unreadable" });
  });

  it.each(["x.png", "../x.png", "/../x.png", "/.git/x.png", "//x.png", "/c:/x.png", "/", ""])(
    "are not sent for a place no answer gave: %j",
    async (at) => {
      await put({ "d/Me.md": "", "d/x.png": 1, "d/.git/x.png": 1, "x.png": 1 });
      expect(await read("d/Me.md", at, "1")).toHaveProperty("reason");
    },
  );
});

describe("a disk that does not answer", () => {
  const hang = () => {
    let go = () => {};
    const until = new Promise<void>((r) => {
      go = r;
    });
    vi.mocked(fsp.open).mockImplementation((async (at: string, flags: number) => {
      await until;
      return real.open(at, flags);
    }) as never);
    return () => {
      go();
      vi.mocked(fsp.open).mockImplementation(real.open as never);
    };
  };

  it("holds up pictures until it does, and one link at a time still gets through", async () => {
    await put({ "d/Me.md": "", "d/x.png": 1 });
    const wait = (timeMs: number) =>
      findPictures({
        filePath: path.join(home, "d/Me.md"),
        targets: [p("no.png"), p("x.png")],
        home,
        timeMs,
      });
    const go = hang();
    // What it got to is answered.
    expect(await wait(150)).toEqual([{ reason: "missing" }, { reason: "later" }]);
    expect(await wait(50)).toEqual([{ reason: "later" }, { reason: "later" }]);
    const link = takeDiskSlot("/a");
    expect([link !== null, takeDiskSlot("/b")]).toEqual([true, null]);
    link?.();
    go();
    expect(await wait(2_000)).toMatchObject([{ reason: "missing" }, { w: 1 }]);
  });

  it("is waited for longer than a lookup takes, and not by a window that goes", async () => {
    await put({ "d/Me.md": "", "d/x.png": 1 });
    const request = { filePath: path.join(home, "d/Me.md"), targets: [p("x.png")], home };
    const go = hang();
    const first = findPictures({ ...request, timeMs: 20 });
    const gone = new AbortController();
    const second = findPictures({ ...request, signal: gone.signal });
    const third = findPictures(request);
    expect(await first).toEqual([{ reason: "later" }]);
    gone.abort();
    expect(await second).toEqual([{ reason: "later" }]);
    go();
    expect(await third).toMatchObject([{ w: 1 }]);
  });

  it("is not asked for a window that has gone", async () => {
    await put({ "d/Me.md": "", "d/x.png": 1 });
    vi.mocked(fsp.open).mockClear();
    const filePath = path.join(home, "d/Me.md");
    const answer = await findPictures({
      filePath,
      targets: [p("x.png")],
      home,
      signal: AbortSignal.abort(),
    });
    expect(answer).toEqual([{ reason: "later" }]);
    expect(fsp.open).not.toHaveBeenCalled();
  });
});

it("is asked again when the document's folder can't be found, as it can come back", async () => {
  expect(await shown("gone/Me.md", p("x.png"))).toEqual(["later"]);
  const at = { filePath: path.join(home, "gone/Me.md"), home, at: "/x.png", v: "1" };
  expect(await readPicture(at)).toEqual({ reason: "later" });
});

it("tells a folder that is closed to the user from a picture that is not there", async () => {
  await put({ "d/Me.md": "", "d/img/x.png": 1 });
  vi.mocked(fsp.lstat).mockImplementation((async (at: string, ...rest: []) => {
    if (at.startsWith(path.join(home, "d/img/"))) {
      throw Object.assign(new Error("closed"), { code: "EACCES" });
    }
    return real.lstat(at, ...rest);
  }) as never);
  expect(await shown("d/Me.md", p("img/x.png"), p("no/x.png"))).toEqual(["unreadable", "missing"]);
});
