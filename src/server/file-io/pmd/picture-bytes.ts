/**
 * A picture from the user's folder, made fit to travel inside a `.pmd`: a PNG
 * or a JPEG told by its bytes, whole, of a size the page engine draws, and
 * written out again from the parts that make up the picture. Everything else
 * in the file stays behind, so a photo's place, time, owner, comments and
 * hidden thumbnail never go along with a document the user shares.
 */
import type { PictureReason } from "../../../shared/pmd/copy.js";
import { exifOrientation, imageSize, jpegMarker, sizeOk } from "./assets.js";

export type CleanPicture =
  | { type: "image/png" | "image/jpeg"; bytes: Buffer; pixels: number }
  | { reason: PictureReason };

export function cleanPicture(b: Buffer): CleanPicture {
  const type = startsWith(b, PNG_START)
    ? "image/png"
    : startsWith(b, JPEG_START)
      ? "image/jpeg"
      : null;
  if (!type) return { reason: "format" };
  const size = imageSize(type, b);
  if (!size) return { reason: "unreadable" };
  if (!sizeOk(size)) return { reason: "too-large" };
  const parts = type === "image/png" ? pngParts(b) : jpegParts(b);
  if (!parts) return { reason: "unreadable" };
  if (parts === "turned") return { reason: "turned" };
  return { type, bytes: Buffer.concat(parts), pixels: size.w * size.h };
}

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_START = [0xff, 0xd8, 0xff];

const startsWith = (b: Buffer, start: readonly number[]) => start.every((v, i) => b[i] === v);

/** What a clean picture is made of, or why it has nothing to be made of. */
type Parts = Uint8Array[] | "turned" | null;

/** The picture itself, its transparency, and its colors. */
const PNG_CHUNKS = new Set([
  "IHDR",
  "PLTE",
  "tRNS",
  "IDAT",
  "IEND",
  "gAMA",
  "cHRM",
  "sRGB",
  "iCCP",
  "cICP",
  "sBIT",
]);

function pngParts(b: Buffer): Parts {
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  for (let i = 8; i + 12 <= b.length; ) {
    const next = i + 12 + b.readUInt32BE(i);
    if (next > b.length) return null;
    const name = b.toString("latin1", i + 4, i + 8);
    if (PNG_CHUNKS.has(name)) parts.push(b.subarray(i, next));
    if (name === "IEND") return parts;
    i = next;
  }
  return null;
}

/** Quantization and Huffman tables, the restart interval, a late line count. */
const JPEG_TABLES = new Set([0xdb, 0xc4, 0xdd, 0xdc]);
/** Baseline, extended, and progressive: the frames a browser draws. */
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2]);
/** The lossless and arithmetic-coded frames and their tables, which none does. */
const isOtherFrame = (m: number) =>
  m >= 0xc3 && m <= 0xcf && !JPEG_TABLES.has(m) && !JPEG_FRAMES.has(m);
const SCAN = 0xda;
/** Real pictures hold a few dozen; only a made-up one gets here. */
const MAX_JPEG_PARTS = 10_000;

function jpegParts(b: Buffer): Parts {
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  for (let i = 2; parts.length < MAX_JPEG_PARTS; ) {
    if (endsAt(b, i)) return [...parts, END_OF_IMAGE];
    const seg = jpegMarker(b, i);
    if (!seg || isOtherFrame(seg.m)) return null;
    const { m, at, len } = seg;
    if (m === 0xe1 && exifOrientation(b, at, len) !== 1) return "turned";
    i = m === SCAN ? scanEnd(b, at + len) : at + len;
    const kept = keptSegment(b, m, at, i);
    if (kept) parts.push(MARKER(m), kept);
  }
  return null;
}

const END_OF_IMAGE = Uint8Array.of(0xff, 0xd9);
const MARKER = (m: number) => Uint8Array.of(0xff, m);

/** Whether the next marker is the end of the image. */
function endsAt(b: Buffer, i: number): boolean {
  if (b[i] !== 0xff) return false;
  let k = i;
  while (b[k] === 0xff) k++; // fill bytes
  return b[k] === 0xd9;
}

/** Where a scan's data ends: at the next marker that isn't a restart, or at the end of the bytes. */
function scanEnd(b: Buffer, from: number): number {
  for (let i = b.indexOf(0xff, from); i !== -1; i = b.indexOf(0xff, i + 1)) {
    const next = b[i + 1];
    // FF 00 is a data byte, FF D0 to D7 a restart, FF FF a fill byte.
    const inData = next === 0 || next === 0xff || (next >= 0xd0 && next <= 0xd7);
    if (!inData) return i;
  }
  return b.length;
}

/** A segment as the copy holds it, after its marker, or null when it stays behind. */
function keptSegment(b: Buffer, m: number, at: number, end: number): Uint8Array | null {
  if (m === SCAN || JPEG_TABLES.has(m) || JPEG_FRAMES.has(m)) return b.subarray(at, end);
  if (m === 0xe0 && named(b, at, end, "JFIF\0") && end - at >= 16) {
    const jfif = Uint8Array.from(b.subarray(at, at + 16));
    jfif.set([0, 16]); // its own length
    jfif.set([0, 0], 14); // no thumbnail
    return jfif;
  }
  // The color profile, and how Adobe's programs say which colors the numbers mean.
  const colors =
    (m === 0xe2 && named(b, at, end, "ICC_PROFILE\0")) ||
    (m === 0xee && named(b, at, end, "Adobe"));
  return colors ? b.subarray(at, end) : null;
}

/** Whether the segment at `at` (its length first) starts with `name`. */
const named = (b: Buffer, at: number, end: number, name: string): boolean =>
  b.toString("latin1", at + 2, Math.min(end, at + 2 + name.length)) === name;
