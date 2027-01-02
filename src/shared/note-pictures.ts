/**
 * Pictures from the user's own folder, as a Markdown document names them: what
 * the editor asks the server and what it is told (`file-io/note-pictures.ts`).
 */
import { imageSize, imageTypeOf, sizeOk } from "./pmd/image-size.js";
import type { PmdImageType } from "./pmd/view-data.js";

/** At most this many in one question, each at most this long. */
export const MAX_PICTURE_TARGETS = 200;
export const MAX_PICTURE_ADDRESS = 1024;
export const MAX_PICTURE_BYTES = 30 * 1024 * 1024;
/** A 48 megapixel phone photo is 48 million. */
export const MAX_PICTURE_PIXELS = 100_000_000;

export interface PictureTarget {
  /** `![a](text)`, a path as a Markdown address; or `![[text]]`, a name to look for. */
  form: "path" | "name";
  text: string;
}

/** `POST /api/document/pictures`'s answer for one target. */
export interface FoundPicture {
  /** Its path from the top folder, `/` first and between names. What the picture's bytes are asked by. */
  at: string;
  /** Another one when the file has changed. */
  v: string;
  type: PmdImageType;
  w: number;
  h: number;
}

/** Why a picture is not shown. */
export type PictureRefusal =
  | "missing"
  /** Not among those looked through, and the folder holds more than are. */
  | "cut"
  /** Outside the folder it may come from, by its address or through a link on disk. */
  | "outside"
  /** In a hidden folder, or hidden itself. */
  | "hidden"
  /** Not a PNG, JPEG, GIF, or WebP. */
  | "format"
  /** Broken, cut short, or closed to Tandem. */
  | "unreadable"
  | "too-large"
  /** The document has no file yet, and so no folder. */
  | "no-folder"
  /** Not known yet: the disk is slow, or others are asking. Worth asking again. */
  | "later"
  /** The file is no longer the one that was asked for. Worth asking what it is. */
  | "changed"
  /** Past as many as are asked about. The editor's own answer, never the server's. */
  | "too-many";

export interface RefusedPicture {
  reason: PictureRefusal;
}

export type PictureAnswer = FoundPicture | RefusedPicture;

/** What a picture's bytes are, or why they can't be shown. `isHead`: they are the first part of it. */
export function judgePicture(
  bytes: Uint8Array,
  isHead = false,
): Pick<FoundPicture, "type" | "w" | "h"> | RefusedPicture {
  const type = imageTypeOf(bytes);
  if (!type) return { reason: "format" };
  const size = imageSize(type, bytes, isHead, MAX_PICTURE_PIXELS);
  if (!size) return { reason: "unreadable" };
  return sizeOk(size, MAX_PICTURE_PIXELS) ? { type, ...size } : { reason: "too-large" };
}
