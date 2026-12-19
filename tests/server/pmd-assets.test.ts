import { describe, expect, it } from "vitest";
import {
  imageSize,
  MAX_IMAGES,
  readImageAssets,
  strictBase64,
} from "../../src/server/file-io/pmd/assets";
import type { PmdContainer, PmdSection } from "../../src/server/file-io/pmd/container";

/**
 * pmd-render PR C: which of a `.pmd`'s assets the editor may draw. Each is a
 * stranger's bytes, so only a checked raster image with a sane header passes.
 */

const bytes = (...xs: number[]) => Uint8Array.from(xs);
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >> 8) & 255];

export function png(w: number, h: number): Uint8Array {
  return bytes(
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0,
    0,
    0,
    13,
    73,
    72,
    68,
    82,
    ...be32(w),
    ...be32(h),
    8,
    6,
    0,
    0,
    0,
    ...[0, 0, 0, 0], // IHDR's CRC
    ...chunk("IDAT"),
    ...chunk("IEND"),
  );
}
/** An empty PNG chunk (its CRC is not checked). */
function chunk(type: string): number[] {
  return [0, 0, 0, 0, ...[...type].map((c) => c.charCodeAt(0)), 0, 0, 0, 0];
}
/** A GIF: header (no colour table), one image of one data sub-block, the trailer. */
const gif = (w: number, h: number) =>
  bytes(
    ...[..."GIF89a"].map((c) => c.charCodeAt(0)),
    ...le16(w),
    ...le16(h),
    0,
    0,
    0,
    ...[0x2c, 0, 0, 0, 0, ...le16(w), ...le16(h), 0],
    2,
    ...[2, 0x4c, 0x01],
    0,
    0x3b,
  );
function jpeg(w: number, h: number, sofs = 1): Uint8Array {
  const app0 = [0xff, 0xe0, 0, 4, 0, 0];
  const sof = [
    0xff,
    0xc0,
    0,
    11,
    8,
    (h >> 8) & 255,
    h & 255,
    (w >> 8) & 255,
    w & 255,
    1,
    1,
    0x11,
    0,
  ];
  const sos = [0xff, 0xda, 0, 2];
  return bytes(0xff, 0xd8, ...app0, ...Array(sofs).fill(sof).flat(), ...sos, 0, 0, 0xff, 0xd9);
}
const riff = (chunk: string, body: number[]) => {
  const b = bytes(
    ...[..."RIFF"].map((c) => c.charCodeAt(0)),
    0,
    0,
    0,
    0,
    ...[..."WEBP"].map((c) => c.charCodeAt(0)),
    ...[...chunk].map((c) => c.charCodeAt(0)),
    0,
    0,
    0,
    0,
    ...body,
    ...Array(16).fill(0),
  );
  new DataView(b.buffer).setUint32(4, b.length - 8, true);
  return b;
};

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

function container(...assets: [string, string[]][]): PmdContainer {
  const sections: PmdSection[] = [
    { name: "meta", marker: "%PMD:meta", lines: ["title: T"] },
    { name: "body", marker: "%PMD:body", lines: ["x"] },
    ...assets.map(([marker, lines]) => ({ name: "asset" as const, marker, lines })),
  ];
  return { header: "%PMD-0.1", version: "0.1", sections };
}

describe("strictBase64", () => {
  it("joins lines and accepts padded standard base64", () => {
    expect(strictBase64(["QUJD", "RA=="])).toBe("QUJDRA==");
    expect(strictBase64(["QUJD\r", "RA==\r"])).toBe("QUJDRA==");
  });
  it("refuses another alphabet, spaces, misplaced padding and a bad length", () => {
    for (const lines of [["QU-D"], ["QU JD"], ["QQ==QUJD"], ["QUJ"], ["Q==="], [""]]) {
      expect(strictBase64(lines)).toBeNull();
    }
  });
});

describe("imageSize", () => {
  it("reads PNG, GIF, JPEG and the three WebP forms from their headers", () => {
    expect(imageSize("image/png", png(640, 480))).toEqual({ w: 640, h: 480 });
    expect(imageSize("image/gif", gif(3, 5))).toEqual({ w: 3, h: 5 });
    expect(imageSize("image/jpeg", jpeg(300, 200))).toEqual({ w: 300, h: 200 });
    expect(
      imageSize("image/webp", riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(70), ...le16(40)])),
    ).toEqual({ w: 70, h: 40 });
    // VP8L: 14-bit width-1 and height-1 packed after the 0x2f signature.
    const w = 99;
    const h = 49;
    const bits = (w - 1) | ((h - 1) << 14);
    expect(
      imageSize(
        "image/webp",
        riff("VP8L", [0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >> 24) & 255]),
      ),
    ).toEqual({ w, h });
    expect(imageSize("image/webp", riff("VP8X", [0, 0, 0, 0, 199, 0, 0, 99, 0, 0]))).toEqual({
      w: 200,
      h: 100,
    });
  });
  it("swaps a JPEG's width and height when its EXIF orientation turns it (5-8)", () => {
    const exif = (o: number, le: boolean) => {
      const u16 = (n: number) => (le ? [n & 255, n >> 8] : [n >> 8, n & 255]);
      const tiff = [
        ...(le ? [0x49, 0x49] : [0x4d, 0x4d]),
        ...u16(42),
        ...(le ? [8, 0, 0, 0] : [0, 0, 0, 8]),
        ...u16(1),
        ...u16(0x0112),
        ...u16(3),
        ...(le ? [1, 0, 0, 0] : [0, 0, 0, 1]),
        ...u16(o),
        0,
        0,
        0,
        0,
        0,
        0,
      ];
      const payload = [..."Exif"].map((c) => c.charCodeAt(0)).concat([0, 0], tiff);
      const len = payload.length + 2;
      return [0xff, 0xe1, len >> 8, len & 255, ...payload];
    };
    const withExif = (o: number, le = true) => {
      const j = jpeg(300, 200);
      return bytes(...j.slice(0, 2), ...exif(o, le), ...j.slice(2));
    };
    expect(imageSize("image/jpeg", withExif(6))).toEqual({ w: 200, h: 300 });
    expect(imageSize("image/jpeg", withExif(8, false))).toEqual({ w: 200, h: 300 });
    expect(imageSize("image/jpeg", withExif(3))).toEqual({ w: 300, h: 200 });
    expect(imageSize("image/jpeg", withExif(99))).toEqual({ w: 300, h: 200 });
  });

  it("refuses an image cut short, which a browser draws as an empty box without an error", () => {
    const p = png(4, 4);
    expect(imageSize("image/png", p.slice(0, 60 - 24))).toBeNull(); // header only
    expect(imageSize("image/png", p.slice(0, p.length - 12))).toBeNull(); // no IEND
    const noIdat = Uint8Array.from([...p.slice(0, 37), ...p.slice(49)]);
    expect(imageSize("image/png", noIdat)).toBeNull();
    const g = gif(4, 4);
    expect(imageSize("image/gif", g.slice(0, -1))).toBeNull();
    expect(imageSize("image/gif", g.slice(0, -4))).toBeNull(); // cut inside the image data
    const j = jpeg(4, 4);
    expect(imageSize("image/jpeg", j.slice(0, -2))).toBeNull();
    const w = riff("VP8X", [0, 0, 0, 0, 3, 0, 0, 3, 0, 0]);
    expect(imageSize("image/webp", w.slice(0, -4))).toBeNull();
    const huge = Uint8Array.from(w);
    huge[7] = 0x80; // a RIFF size past 2 GiB, read unsigned
    expect(imageSize("image/webp", huge)).toBeNull();
  });

  it("allows bytes after a whole image's end, as browsers do", () => {
    const tail = [0x0a, 0x53, 0x45, 0x46, 0x54, 0xff, 0x00, 0x3b];
    expect(imageSize("image/jpeg", Uint8Array.from([...jpeg(4, 4), ...tail]))).toEqual({
      w: 4,
      h: 4,
    });
    expect(imageSize("image/gif", Uint8Array.from([...gif(4, 4), ...tail]))).toEqual({
      w: 4,
      h: 4,
    });
    expect(imageSize("image/png", Uint8Array.from([...png(4, 4), ...tail]))).toEqual({
      w: 4,
      h: 4,
    });
  });

  it("refuses a wrong signature, a type that lies, and a JPEG with no or two frame headers", () => {
    expect(imageSize("image/png", gif(1, 1))).toBeNull();
    expect(imageSize("image/jpeg", png(1, 1))).toBeNull();
    expect(imageSize("image/jpeg", jpeg(1, 1, 0))).toBeNull();
    expect(imageSize("image/jpeg", jpeg(1, 1, 2))).toBeNull();
    expect(imageSize("image/jpeg", bytes(0xff, 0xd8, 0xff, 0xe0, 0, 200))).toBeNull();
    expect(imageSize("image/webp", riff("VP8 ", [0, 0, 0, 1, 2, 3, 1, 0, 1, 0]))).toBeNull();
  });
});

describe("readImageAssets", () => {
  it("lists checked images with their size and a version hash, and their base64", () => {
    const got = readImageAssets(
      container(["%PMD:asset logo image/png base64", [b64(png(32, 16))]]),
    );
    expect(got.assets).toEqual([
      { id: "logo", type: "image/png", w: 32, h: 16, v: expect.stringMatching(/^[0-9a-f]{16}$/) },
    ]);
    expect(Buffer.from(got.base64.logo, "base64")).toEqual(Buffer.from(png(32, 16)));
  });

  it("leaves out SVG, fonts, utf8 assets, bad ids, bad base64, bad headers and oversize images", () => {
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64");
    const got = readImageAssets(
      container(
        ["%PMD:asset s image/svg+xml base64", [svg]],
        ["%PMD:asset f font/ttf base64", [b64(png(1, 1))]],
        ["%PMD:asset u image/png utf8", ["hello"]],
        ["%PMD:asset Bad image/png base64", [b64(png(1, 1))]],
        ["%PMD:asset b64 image/png base64", ["!!!!"]],
        ["%PMD:asset lie image/png base64", [b64(gif(1, 1))]],
        ["%PMD:asset huge image/png base64", [b64(png(20000, 1))]],
        ["%PMD:asset many image/png base64", [b64(png(10000, 10000))]],
        ["%PMD:asset zero image/gif base64", [b64(gif(0, 5))]],
        ["%PMD:asset extra image/png base64 x", [b64(png(1, 1))]],
      ),
    );
    expect(got.assets).toEqual([]);
    expect(got.base64).toEqual({});
  });

  it("keeps the first of a repeated id, even when the first is not drawable", () => {
    const got = readImageAssets(
      container(
        ["%PMD:asset a image/png base64", ["!!!!"]],
        ["%PMD:asset a image/png base64", [b64(png(1, 1))]],
        ["%PMD:asset b image/png base64", [b64(png(2, 2))]],
        ["%PMD:asset b image/png base64", [b64(png(3, 3))]],
        ["%PMD:asset c image/png base64 extra", [b64(png(4, 4))]],
        ["%PMD:asset c image/png base64", [b64(png(5, 5))]],
      ),
    );
    expect(got.assets.map((a) => [a.id, a.w])).toEqual([["b", 2]]);
  });

  it("stops at the per-document image count and total pixels", () => {
    const many = Array.from({ length: MAX_IMAGES + 5 }, (_, i): [string, string[]] => [
      `%PMD:asset i${i} image/gif base64`,
      [b64(gif(1, 1))],
    ]);
    expect(readImageAssets(container(...many)).assets).toHaveLength(MAX_IMAGES);
    const big = Array.from({ length: 7 }, (_, i): [string, string[]] => [
      `%PMD:asset p${i} image/png base64`,
      [b64(png(8000, 4000))],
    ]);
    // 32 Mpx each: a seventh would pass 200 Mpx, so it is left out.
    expect(readImageAssets(container(...big)).assets).toHaveLength(6);
    // Nothing after the budget is reached, even a small one: the cut is in file order.
    const after: [string, string[]] = ["%PMD:asset small image/gif base64", [b64(gif(1, 1))]];
    expect(readImageAssets(container(...big, after)).assets.map((a) => a.id)).not.toContain(
      "small",
    );
  });
});
