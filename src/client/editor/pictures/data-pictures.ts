import {
  type FoundPicture,
  judgePicture,
  MAX_PICTURE_BYTES,
  type PictureAnswer,
  type PictureRefusal,
} from "../../../shared/note-pictures";

/**
 * Pictures that are in their own address (`data:image/png;base64,…`), as a paste
 * puts them. They are in the document, so nothing is asked for; but a few bytes
 * can say that they are a picture of any size, so they are held to the limits of
 * one from a file, and shown by the same shelf.
 */
export interface DataPicture extends FoundPicture {
  src: string;
}

export const isDataPicture = (found: FoundPicture): found is DataPicture => "src" in found;

/** Base64 for the first 48 KB; where that does not hold the size, four times as much. */
const FIRST_READ = 65_536;

function decode(base64: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The base64 itself: it may be wrapped over many lines, and its `+` written `%2B`. */
function payloadOf(src: string): string {
  const text = src.slice(src.indexOf(",") + 1);
  return text.replace(/%2[BF]|%3D|%0[AD]|%20/gi, decodeURIComponent).replace(/\s+/g, "");
}

/** Written out instead, which no picture of bytes is but by a rare program, and an SVG often. */
const isBase64 = (src: string) => /^[^,]*;\s*base64\s*,/i.test(src);

const isTooLong = (base64: string) => base64.length * 0.75 > MAX_PICTURE_BYTES;

function judgeHead(src: string): ReturnType<typeof judgePicture> {
  if (!isBase64(src)) return { reason: "format" };
  const base64 = payloadOf(src);
  if (isTooLong(base64)) return { reason: "too-large" };
  for (let length = FIRST_READ; ; length *= 4) {
    const bytes = decode(base64.slice(0, length));
    if (!bytes) return { reason: "unreadable" };
    const picture = judgePicture(bytes, true);
    const isUnsure = "reason" in picture && picture.reason === "unreadable";
    if (!isUnsure || length >= base64.length) return picture;
  }
}

/** The bytes, looked through to their end, where a GIF can still grow. */
export function bytesOf({ src }: DataPicture): ArrayBuffer | PictureRefusal {
  const bytes = decode(payloadOf(src));
  const picture = bytes && judgePicture(bytes);
  if (!picture) return "unreadable";
  return "reason" in picture ? picture.reason : bytes.buffer;
}

/** What each is, the same object for as long as the editor lives. */
export class DataPictures {
  readonly #answers = new Map<string, PictureAnswer>();

  of(src: string): PictureAnswer {
    const known = this.#answers.get(src);
    if (known) return known;
    const picture = judgeHead(src);
    // Its place is its number: the address itself would be a key of megabytes.
    const at = `#${this.#answers.size}`;
    const answer: PictureAnswer | DataPicture =
      "reason" in picture ? picture : { at, v: "data", src, ...picture };
    this.#answers.set(src, answer);
    return answer;
  }

  refuse({ src }: DataPicture, reason: PictureRefusal): void {
    this.#answers.set(src, { reason });
  }
}
