import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  pictureFolder,
  picturePlace,
  readDocumentPictures,
} from "../../../src/server/file-io/document-pictures.js";

const fixtures = join(import.meta.dirname, "../../fixtures/pictures");
const root = realpathSync(mkdtempSync(join(tmpdir(), "document-pictures-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const docs = join(root, "docs");
mkdirSync(join(docs, "img"), { recursive: true });
mkdirSync(join(docs, ".git"));
const put = (name: string, ...to: string[]) =>
  copyFileSync(join(fixtures, name), join(root, ...to));
put("photo.jpg", "docs", "photo.jpg");
put("photo.jpg", "docs", "img", "my photo.jpg");
put("tagged.png", "docs", "tagged.png");
put("turned.jpg", "docs", "turned.jpg");
put("photo.jpg", "docs", ".git", "photo.jpg");
put("photo.jpg", "private.jpg");
writeFileSync(join(docs, "notes.txt"), "text");

const read = (urls: string[], more: Partial<Parameters<typeof readDocumentPictures>[0]> = {}) =>
  readDocumentPictures({
    filePath: join(docs, "report.md"),
    urls,
    maxChars: 1_000_000,
    signal: new AbortController().signal,
    ...more,
  });
/** Each address's answer: its type, or why it was left out. */
const answers = async (...args: Parameters<typeof read>) =>
  (await read(...args)).map((p) => ("reason" in p ? p.reason : p.type));

describe("picturePlace", () => {
  it.each([
    ["photo.jpg", ["photo.jpg"]],
    ["./img/my%20photo.jpg?raw=1#top", ["img", "my photo.jpg"]],
    ["img\\photo.jpg", ["img", "photo.jpg"]],
    ["img//photo.jpg", ["img", "photo.jpg"]],
    ["100%.png", ["100%.png"]],
    ["bild-%C3%BC.png", ["bild-ü.png"]],
  ])("%s", (url, names) => {
    expect(picturePlace(url)).toEqual({ names });
  });

  it.each([
    "../private.jpg",
    "img/../../private.jpg",
    "img/../photo.jpg",
    "/etc/passwd",
    "\\photo.jpg",
    "//host/share/x.png",
    "\\\\host\\share\\x.png",
    "\\\\?\\C:\\x.png",
    "%5C%5Chost%5Cshare%5Cx.png",
    "%2F%2Fhost/share/x.png",
    "..%2Fprivate.jpg",
    "%2e%2e/private.jpg",
    "C:/x.png",
    "C:x.png",
    "c%3A/x.png",
    "file:///etc/passwd",
    "photo.jpg:stream",
    ".ssh/key.png",
    "img/.hidden.png",
    "a%00b.png",
    "a%0Ab.png",
  ])("%s is outside", (url) => {
    expect(picturePlace(url)).toEqual({ reason: "outside" });
  });

  it.each(["", "#top", "?x", "con.png", "img/NUL", "x.png.", "x.png%20", "a*b.png", "%252e%252e"])(
    "%j names no picture, or none there",
    (url) => {
      const place = picturePlace(url);
      // Decoded once: what is left is an odd name, never a way up.
      expect("reason" in place ? place.reason : place.names).toEqual(
        url === "%252e%252e" ? ["%2e%2e"] : "missing",
      );
    },
  );
});

describe("readDocumentPictures", () => {
  it("answers each address in order", async () => {
    expect(
      await answers([
        "photo.jpg",
        "img/my%20photo.jpg",
        "tagged.png",
        "none.png",
        "notes.txt",
        "turned.jpg",
        "img",
        "../private.jpg",
        ".git/photo.jpg",
      ]),
    ).toEqual([
      "image/jpeg",
      "image/jpeg",
      "image/png",
      "missing",
      "format",
      "turned",
      "unreadable",
      "outside",
      "outside",
    ]);
  });

  // A file symlink needs a privilege on Windows; `screenedRealPath`'s own tests
  // cover a junction to a share there, with the filesystem calls injected.
  it.skipIf(process.platform === "win32")("follows a link only while it stays inside", async () => {
    symlinkSync(join(docs, "photo.jpg"), join(docs, "inside.jpg"));
    symlinkSync(join(root, "private.jpg"), join(docs, "out.jpg"));
    symlinkSync(root, join(docs, "up"));
    symlinkSync(join(docs, ".git"), join(docs, "plain"));
    symlinkSync(join(docs, "nowhere"), join(docs, "dangling.jpg"));
    const urls = ["inside.jpg", "out.jpg", "up/private.jpg", "plain/photo.jpg", "dangling.jpg"];
    expect(await answers(urls)).toEqual(["image/jpeg", "outside", "outside", "outside", "missing"]);
  });

  it("reads a folder that is itself reached through a link", async () => {
    const link = join(root, "link");
    symlinkSync(docs, link, "junction");
    expect(await answers(["photo.jpg"], { filePath: join(link, "report.md") })).toEqual([
      "image/jpeg",
    ]);
  });

  it("stops at the room there is, and goes on with what still fits", async () => {
    const [small] = await read(["photo.jpg"]);
    const room = "base64" in small ? small.base64.length : 0;
    expect(await answers(["tagged.png", "photo.jpg"], { maxChars: room })).toEqual([
      "too-large",
      "image/jpeg",
    ]);
  });

  it("puts in at most two hundred", async () => {
    const urls = Array.from({ length: 202 }, (_, i) => `photo.jpg?${i}`);
    const got = await answers(urls);
    expect(got.filter((a) => a === "image/jpeg")).toHaveLength(200);
    expect(got.slice(200)).toEqual(["too-many", "too-many"]);
  });

  it("answers `time` past its limit, and stops when nobody waits", async () => {
    const late = await answers(["photo.jpg", "tagged.png"], { timeLimitMs: 0 });
    expect(late.at(-1)).toBe("time");
    expect(await read(["photo.jpg"], { signal: AbortSignal.abort() })).toEqual([]);
  });
});

describe("pictureFolder", () => {
  it("is the document's folder, but never a home folder, one above it, or a drive's root", () => {
    expect(pictureFolder(docs, root)).toBe(docs);
    expect(pictureFolder(docs, docs)).toBeNull();
    expect(pictureFolder(root, docs)).toBeNull();
    expect(pictureFolder(root, join(docs, ".git"))).toBeNull();
    expect(pictureFolder(parse(docs).root, docs)).toBeNull();
    expect(pictureFolder(join(docs, "none"))).toBeNull();
  });
});
