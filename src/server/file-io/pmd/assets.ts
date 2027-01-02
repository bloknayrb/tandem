/**
 * The image assets of a `.pmd` (SPEC 2.2) the editor may draw, checked in the
 * load worker before any byte reaches a browser (pmd-render PR C).
 *
 * A file's assets are a stranger's bytes, so an asset is drawn only when:
 *
 *  - its marker is exactly `%PMD:asset <id> <type> base64` with an id of
 *    SPEC 2.2's shape, and the type one of `PMD_IMAGE_TYPES` (never SVG, which
 *    is a document that can run script);
 *  - its content is strict base64 (standard alphabet, padded; line breaks
 *    ignored, nothing else);
 *  - its first bytes are that type's signature, and the size a browser will
 *    draw is within `MAX_IMAGE_SIDE` and `MAX_IMAGE_PIXELS`, read without a
 *    decode, so the editor can reserve the box before it loads. A GIF's comes
 *    from its first frame too (`gifSize`);
 *  - it is whole: every PNG chunk complete with an IDAT and an IEND, a GIF's
 *    blocks walked to its trailer, a JPEG's end-of-image marker after its
 *    scan, a WebP's full RIFF size (bytes after the end are allowed). A browser
 *    draws an image cut short as an empty or part-grey box and fires no
 *    `error`, so the editor's fallback to the alternative text never runs;
 *  - the document is within `MAX_IMAGES` and `MAX_TOTAL_PIXELS` so far.
 *
 * Anything else is left out and the editor shows the image's alternative text.
 * The first asset of a repeated id wins (a repeat makes the file invalid).
 * GIF and WebP frame counts are not read: an animation draws like any other.
 * An animated PNG may not claim more frames than it holds (`pngComplete`).
 * Only a JPEG's EXIF orientation is applied to its size; a PNG or WebP that
 * carries one (rare) gets the stored size, and CSS's `height: auto` keeps the
 * drawn image's own proportions once it loads.
 */
import { createHash } from "node:crypto";
import { imageSize, sizeOk } from "../../../shared/pmd/image-size.js";
import {
  PMD_ASSET_ID,
  PMD_IMAGE_TYPES,
  type PmdAsset,
  type PmdImageType,
} from "../../../shared/pmd/view-data.js";
import type { PmdContainer } from "./container.js";

export const MAX_IMAGES = 200;
export const MAX_TOTAL_PIXELS = 200_000_000;

export interface PmdImageAssets {
  assets: PmdAsset[];
  /** Each listed asset's base64, line breaks removed, keyed by id. */
  base64: Record<string, string>;
}

function isImageType(t: string): t is PmdImageType {
  return (PMD_IMAGE_TYPES as readonly string[]).includes(t);
}

/** The content lines joined, or null unless strict base64 (standard alphabet, padded). */
export function strictBase64(lines: readonly string[]): string | null {
  // A CR line end (a Windows checkout) is a line break too.
  const s = lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l)).join("");
  if (s.length === 0 || s.length % 4 !== 0) return null;
  let pad = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61 /* = */) {
      pad++;
      continue;
    }
    if (pad > 0) return null;
    const ok =
      (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47;
    if (!ok) return null;
  }
  return pad <= 2 ? s : null;
}

/** The container's image assets that pass every check, in file order. */
export function readImageAssets(c: PmdContainer): PmdImageAssets {
  const assets: PmdAsset[] = [];
  const base64: Record<string, string> = {};
  const seen = new Set<string>();
  let pixels = 0;
  for (const section of c.sections) {
    if (section.name !== "asset") continue;
    if (assets.length >= MAX_IMAGES) break;
    const parts = section.marker.split(" ");
    const [, id = "", type, encoding] = parts;
    // A repeat is skipped whether or not the first was drawable, even with a
    // malformed marker: the first is the asset.
    if (seen.has(id)) continue;
    seen.add(id);
    if (parts.length !== 4 || !PMD_ASSET_ID.test(id)) continue;
    if (encoding !== "base64" || !isImageType(type)) continue;
    const b64 = strictBase64(section.lines);
    if (b64 === null) continue;
    const bytes = Buffer.from(b64, "base64");
    const size = imageSize(type, bytes);
    if (!sizeOk(size)) continue;
    // Past the document's pixel budget nothing more is drawn, in file order.
    if (pixels + size.w * size.h > MAX_TOTAL_PIXELS) break;
    pixels += size.w * size.h;
    const v = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    assets.push({ id, type, w: size.w, h: size.h, v });
    base64[id] = b64;
  }
  return { assets, base64 };
}
