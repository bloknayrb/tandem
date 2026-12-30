import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { imageSize } from "../../../src/server/file-io/pmd/assets.js";
import { cleanPicture } from "../../../src/server/file-io/pmd/picture-bytes.js";

/**
 * A picture that goes into a file the user will share holds the picture and
 * nothing else: no place, name, time, comment, or thumbnail. The fixtures are
 * made by `tests/fixtures/pictures/make.py`, with SECRET in each such part.
 */
const dir = join(import.meta.dirname, "../../fixtures/pictures");
const read = (name: string) => readFileSync(join(dir, name));

function clean(bytes: Buffer) {
  const picture = cleanPicture(bytes);
  if ("reason" in picture) throw new Error(picture.reason);
  return picture;
}

/** The chunks of a PNG, by name. */
function chunks(png: Buffer): string[] {
  const names: string[] = [];
  for (let i = 8; i < png.length; i += 12 + png.readUInt32BE(i)) {
    names.push(png.toString("latin1", i + 4, i + 8));
  }
  return names;
}

/** `jpeg` with a segment put in right after its start. */
function withSegment(jpeg: Buffer, marker: number, body: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]);
}

describe("cleanPicture", () => {
  it.each(["photo.jpg", "progressive.jpg", "tagged.png"])("%s keeps no tag", (name) => {
    const before = read(name);
    expect(before.toString("latin1")).toContain("SECRET");
    const { bytes, type } = clean(before);
    expect(bytes.toString("latin1")).not.toMatch(/SECRET|Exif|XMP|xmp/);
    expect(imageSize(type, bytes)).toEqual({ w: 64, h: 48 });
  });

  it("keeps the colors: a profile, and Adobe's marker for a CMYK photo", () => {
    expect(clean(read("photo.jpg")).bytes.toString("latin1")).toContain("ICC_PROFILE\0");
    expect(chunks(clean(read("tagged.png")).bytes)).toContain("iCCP");
    expect(clean(read("cmyk.jpg")).bytes).toEqual(read("cmyk.jpg"));
  });

  it("keeps every scan of a progressive photo", () => {
    const scans = (b: Buffer) => b.toString("latin1").split("\xff\xda").length - 1;
    const before = read("progressive.jpg");
    expect(scans(before)).toBeGreaterThan(1);
    expect(scans(clean(before).bytes)).toBe(scans(before));
  });

  it("keeps the still picture of an animated one", () => {
    const before = read("animated.png");
    expect(chunks(before)).toContain("acTL");
    expect(new Set(chunks(clean(before).bytes))).toEqual(new Set(["IHDR", "IDAT", "IEND"]));
  });

  it("leaves a thumbnail in the JFIF header behind", () => {
    const thumb = Buffer.concat([Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\x01\x01", "latin1")]);
    const bytes = withSegment(read("cmyk.jpg"), 0xe0, Buffer.concat([thumb, Buffer.from("RGB")]));
    const out = clean(bytes).bytes;
    expect(out.subarray(2, 6)).toEqual(Buffer.from([0xff, 0xe0, 0, 16]));
    expect(out.subarray(18, 20)).toEqual(Buffer.from([0, 0]));
    expect(out.subarray(20)).toEqual(read("cmyk.jpg").subarray(2));
  });

  it("leaves what follows the end of the picture behind", () => {
    const after = Buffer.from("SECRETVIDEO");
    for (const name of ["photo.jpg", "tagged.png"]) {
      const bytes = clean(Buffer.concat([read(name), after])).bytes;
      expect(bytes).toEqual(clean(read(name)).bytes);
    }
  });

  it("changes nothing the second time", () => {
    for (const name of ["photo.jpg", "progressive.jpg", "tagged.png", "animated.png"]) {
      const once = clean(read(name)).bytes;
      expect(clean(once).bytes).toEqual(once);
    }
  });

  it("refuses what it can't put in, and says why", () => {
    const reason = (b: Buffer) => (cleanPicture(b) as { reason?: string }).reason;
    expect(reason(read("turned.jpg"))).toBe("turned");
    expect(reason(Buffer.from("GIF89a"))).toBe("format");
    expect(reason(Buffer.from("<svg/>"))).toBe("format");
    expect(reason(Buffer.alloc(0))).toBe("format");
    for (const name of ["photo.jpg", "progressive.jpg", "tagged.png"]) {
      const whole = read(name);
      expect(reason(whole.subarray(0, whole.length - 20)), name).toBe("unreadable");
    }
    const huge = Buffer.from(read("tagged.png"));
    huge.writeUInt32BE(20_000, 16);
    expect(reason(huge)).toBe("too-large");
  });

  it("refuses a frame no browser draws, and a file of endless segments", () => {
    const lossless = withSegment(read("cmyk.jpg"), 0xc3, Buffer.alloc(6));
    expect(cleanPicture(lossless)).toEqual({ reason: "unreadable" });
    const restart = Buffer.from([0xff, 0xdd, 0, 4, 0, 0]);
    const jpeg = read("cmyk.jpg");
    const end = jpeg.length - 2;
    const many = Buffer.concat([
      jpeg.subarray(0, end),
      ...Array<Buffer>(20_000).fill(restart),
      jpeg.subarray(end),
    ]);
    expect(cleanPicture(many)).toEqual({ reason: "unreadable" });
  });

  it("never throws, whatever the bytes", () => {
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (const name of ["photo.jpg", "progressive.jpg", "tagged.png"]) {
      for (let i = 0; i < 1500; i++) {
        const bytes = Buffer.from(read(name));
        for (let k = 0; k < 3; k++) bytes[2 + next(bytes.length - 2)] = next(256);
        const out = cleanPicture(bytes);
        if ("bytes" in out) expect(imageSize(out.type, out.bytes)).not.toBeNull();
      }
    }
  });
});
