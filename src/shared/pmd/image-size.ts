/**
 * What a picture's own bytes say it is and how large a browser will draw it,
 * read without a decode, by the server and the editor alike. The bytes are a
 * stranger's. What is refused, and why, is in `file-io/pmd/assets.ts`'s header.
 */
import type { PmdImageType } from "./view-data.js";

export const MAX_IMAGE_SIDE = 16384;
export const MAX_IMAGE_PIXELS = 40_000_000;
/** A JPEG header walk stops here: real files reach their frame header in a few segments. */
const MAX_JPEG_SEGMENTS = 1000;

const be16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const le16 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const le24 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const be32 = (b: Uint8Array, i: number) =>
  ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
const ascii = (b: Uint8Array, i: number, s: string) =>
  b.length >= i + s.length && [...s].every((ch, k) => b[i + k] === ch.charCodeAt(0));

type Size = { w: number; h: number } | null;

function pngSize(b: Uint8Array, head: boolean): Size {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || !sig.every((v, i) => b[i] === v) || !ascii(b, 12, "IHDR")) return null;
  return head || pngComplete(b) ? { w: be32(b, 16), h: be32(b, 20) } : null;
}

/**
 * Every chunk whole, at least one IDAT, and an IEND: a browser draws a PNG
 * cut short as an empty box and fires no `error`, so a cut one never reaches
 * it. (CRCs are the decoder's business.) An animation's frame count (acTL) is
 * held to the frames that are there (fcTL): WebKit sets memory aside for the
 * count before it has read one.
 */
function pngComplete(b: Uint8Array): boolean {
  let idat = false;
  let claimed = 0;
  let frames = 0;
  for (let i = 8; i + 12 <= b.length; ) {
    const next = i + 12 + be32(b, i);
    if (next > b.length) return false;
    if (ascii(b, i + 4, "IDAT")) idat = true;
    if (ascii(b, i + 4, "acTL")) claimed = Math.max(claimed, be32(b, i + 8));
    if (ascii(b, i + 4, "fcTL")) frames++;
    if (ascii(b, i + 4, "IEND")) return idat && claimed <= frames;
    i = next;
  }
  return false;
}

/**
 * The size a browser draws: the screen in the header, grown to the FIRST
 * frame's right and bottom edges. Chromium's size exactly; WebKitGTK's is
 * that or smaller. Null for a GIF cut short, which draws as an empty box (as
 * for a PNG's IEND). Blocks are walked to the trailer (0x3B), with at least
 * one frame; bytes after it are allowed, as browsers allow them.
 *
 * Both tried browsers clip a later frame to that size. One reaching past the
 * limits is refused all the same: no real GIF has one, and Apple's decoder
 * (the macOS app) was not tried.
 */
function gifSize(b: Uint8Array, head: boolean, maxPixels: number): Size {
  if (b.length < 13 || !(ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a"))) return null;
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  const grown = (s: { w: number; h: number }, at: number) => ({
    w: Math.max(s.w, le16(b, at + 1) + le16(b, at + 5)),
    h: Math.max(s.h, le16(b, at + 3) + le16(b, at + 7)),
  });
  const screen = { w: le16(b, 6), h: le16(b, 8) };
  let size: Size = null;
  let i = 13 + table(b[10]);
  while (i < b.length) {
    const block = b[i];
    if (block === 0x3b) return size;
    if (block === 0x21) {
      if (!gifExtensionOk(b, i)) return null;
      i = gifSubBlocks(b, i + 2);
    } else if (block === 0x2c && i + 10 <= b.length) {
      if (!size) size = grown(screen, i);
      if (head) return size;
      if (sizeOk(size, maxPixels) && !sizeOk(grown(size, i), maxPixels)) return null;
      // Descriptor, its local colour table, the LZW minimum code size, then the data.
      i = gifSubBlocks(b, i + 10 + table(b[i + 9]) + 1);
    } else return null;
  }
  return null;
}

/** Past a run of GIF data sub-blocks starting at `i` (each a length byte, then that many). */
function gifSubBlocks(b: Uint8Array, i: number): number {
  while (i < b.length && b[i] !== 0) i += b[i] + 1;
  return i + 1;
}

/**
 * Whether the extension at `i` has the lengths WebKit takes for granted: it
 * reads 4 bytes of a graphic control block and 3 of a loop block's sub-blocks
 * even when they declare fewer, and so finds its next block, and its first
 * frame, where this walk doesn't look.
 */
function gifExtensionOk(b: Uint8Array, i: number): boolean {
  if (b[i + 1] === 0xf9) return b[i + 2] === 4;
  if (!ascii(b, i + 3, "NETSCAPE2.0") && !ascii(b, i + 3, "ANIMEXTS1.0")) return true;
  for (let k = i + 2 + b[i + 2] + 1; k < b.length && b[k] !== 0; k += b[k] + 1) {
    if (b[k] < 3) return false;
  }
  return true;
}

/** Start-of-frame markers: C0–CF less DHT (C4), JPG (C8) and DAC (CC). */
function isSof(m: number): boolean {
  return m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
}

/**
 * The JPEG marker at `i` (an 0xFF, then fill bytes): its code, where its
 * payload starts and its length (0 for a marker with none), or null when
 * the bytes break off or are not a marker.
 */
export function jpegMarker(
  b: Uint8Array,
  i: number,
): { m: number; at: number; len: number } | null {
  if (i >= b.length || b[i] !== 0xff) return null;
  while (i < b.length && b[i] === 0xff) i++; // fill bytes
  if (i >= b.length) return null;
  const m = b[i++];
  // Markers with no length: TEM and the restart markers.
  if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) return { m, at: i, len: 0 };
  if (m === 0xd9 || i + 2 > b.length) return null; // end of image before any scan
  const len = be16(b, i);
  return len < 2 || i + len > b.length ? null : { m, at: i, len };
}

/** Where the TIFF header of an APP1 Exif payload starts, and its byte order; null if none. */
function tiffHeader(b: Uint8Array, at: number, len: number): { t: number; le: boolean } | null {
  const t = at + 2 + 6; // after the length and "Exif\0\0"
  if (len < 2 + 6 + 8 || !ascii(b, at + 2, "Exif") || b[at + 6] !== 0 || b[at + 7] !== 0)
    return null;
  if (b[t] === 0x49 && b[t + 1] === 0x49) return { t, le: true };
  return b[t] === 0x4d && b[t + 1] === 0x4d ? { t, le: false } : null;
}

/**
 * The EXIF orientation (1–8) in an APP1 payload of `len` bytes at `at`, or 1.
 * Only IFD0's Orientation tag is read, within the segment.
 */
export function exifOrientation(b: Uint8Array, at: number, len: number): number {
  const end = at + len;
  const head = tiffHeader(b, at, len);
  if (!head) return 1;
  const { t, le } = head;
  const u16 = (i: number) => (le ? le16(b, i) : be16(b, i));
  const u32 = (i: number) => (le ? u16(i) + u16(i + 2) * 65536 : u16(i) * 65536 + u16(i + 2));
  const ifd = t + u32(t + 4);
  if (ifd < t || ifd + 2 > end) return 1;
  const count = u16(ifd);
  for (let k = 0; k < count; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > end) return 1;
    if (u16(e) === 0x0112) {
      const o = u16(e + 8);
      return o >= 1 && o <= 8 ? o : 1;
    }
  }
  return 1;
}

const turned = (size: Size, orientation: number): Size =>
  size && orientation >= 5 ? { w: size.h, h: size.w } : size;

/**
 * The size from the one frame header before the scan, as drawn: a browser
 * turns a JPEG by its EXIF orientation, so 5–8 swap width and height. Null
 * for no frame header, two, or a broken walk.
 */
function jpegSize(b: Uint8Array, head: boolean): Size {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  let size: Size = null;
  let orientation = 1;
  for (let n = 0; n < MAX_JPEG_SEGMENTS; n++) {
    const seg = jpegMarker(b, i);
    if (!seg) return null;
    // Start of scan: the frame header came first, or none did.
    if (seg.m === 0xda) {
      if (!head && !jpegEnds(b, seg.at)) return null;
      return turned(size, orientation);
    }
    if (seg.m === 0xe1 && orientation === 1) orientation = exifOrientation(b, seg.at, seg.len);
    if (isSof(seg.m)) {
      if (size || seg.len < 7) return null;
      size = { h: be16(b, seg.at + 3), w: be16(b, seg.at + 5) };
    }
    i = seg.at + seg.len;
  }
  return null;
}

/**
 * An end-of-image marker somewhere after the first scan: a JPEG cut short
 * draws as a part-grey box and fires no `error`. Scan data stuffs every 0xFF
 * (FF 00), so FF D9 there is the end; bytes after it are allowed, as browsers
 * allow them (a phone's trailer, a motion photo's video).
 */
function jpegEnds(b: Uint8Array, scan: number): boolean {
  for (let i = b.indexOf(0xff, scan + 2); i >= 0; i = b.indexOf(0xff, i + 1)) {
    if (b[i + 1] === 0xd9) return true;
  }
  return false;
}

function webpSize(b: Uint8Array, head: boolean): Size {
  if (b.length < 30 || !ascii(b, 0, "RIFF") || !ascii(b, 8, "WEBP")) return null;
  // The RIFF size covers the whole file: one cut short holds less.
  const end = 8 + ((b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0);
  if (!head && end > b.length) return null;
  if (ascii(b, 12, "VP8 ")) {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { w: le16(b, 26) & 0x3fff, h: le16(b, 28) & 0x3fff };
  }
  if (ascii(b, 12, "VP8L")) {
    if (b[20] !== 0x2f) return null;
    const [b0, b1, b2, b3] = [b[21], b[22], b[23], b[24]];
    return {
      w: 1 + (b0 | ((b1 & 0x3f) << 8)),
      h: 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)),
    };
  }
  if (ascii(b, 12, "VP8X")) return { w: 1 + le24(b, 24), h: 1 + le24(b, 27) };
  return null;
}

const STARTS: readonly [PmdImageType, string, string?][] = [
  ["image/png", "\x89PNG\r\n\x1a\n"],
  ["image/jpeg", "\xff\xd8\xff"],
  ["image/gif", "GIF8"],
  ["image/webp", "RIFF", "WEBP"],
];

/** What the bytes say they are, whatever the file is called. */
export const imageTypeOf = (b: Uint8Array): PmdImageType | null =>
  STARTS.find(([, start, at8 = ""]) => ascii(b, 0, start) && ascii(b, 8, at8))?.[0] ?? null;

/**
 * Width and height from the header of `bytes` as `type`, or null when it isn't
 * one. With `head`, `bytes` may be the first part of a file: null then also
 * means that the size comes further on, and nothing is said about its end.
 * `maxPixels` is the caller's limit, which a GIF's later frames are held to here.
 */
export function imageSize(
  type: PmdImageType,
  bytes: Uint8Array,
  head = false,
  maxPixels = MAX_IMAGE_PIXELS,
): Size {
  switch (type) {
    case "image/png":
      return pngSize(bytes, head);
    case "image/gif":
      return gifSize(bytes, head, maxPixels);
    case "image/jpeg":
      return jpegSize(bytes, head);
    case "image/webp":
      return webpSize(bytes, head);
  }
}

export function sizeOk(s: Size, maxPixels = MAX_IMAGE_PIXELS): s is { w: number; h: number } {
  return (
    s !== null &&
    s.w >= 1 &&
    s.h >= 1 &&
    s.w <= MAX_IMAGE_SIDE &&
    s.h <= MAX_IMAGE_SIDE &&
    s.w * s.h <= maxPixels
  );
}
