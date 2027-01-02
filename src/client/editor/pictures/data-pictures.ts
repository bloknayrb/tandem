import {
  type FoundPicture,
  judgePicture,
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

const payloadOf = (src: string) => src.slice(src.indexOf(",") + 1).trim();

function judgeHead(src: string): ReturnType<typeof judgePicture> {
  const base64 = payloadOf(src);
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
