/**
 * What a link or a picture in a Markdown document names, read as text alone:
 * nothing here asks the disk.
 */
import path from "node:path";
import { noteName } from "../../shared/wikilink.js";
import { validateRenameFilename } from "./filename-safety.js";

/**
 * As a disk without case, and one that keeps accents apart from their letters,
 * would compare names. Obsidian also takes a no-break space for a space.
 */
export const fold = (name: string) =>
  name
    .replace(/\u00a0/g, " ")
    .normalize("NFC")
    .toLowerCase();

/** macOS's older disks leave these characters out of a name, so `\u200c.git` is `.git` there. */
const HIDDEN = /^\p{Default_Ignorable_Code_Point}*\./u;
export const isHiddenName = (name: string) => HIDDEN.test(name);

export const namesOf = (relative: string) => relative.split(path.sep).filter(Boolean).map(fold);
const sameNames = (a: string[], b: string[]) =>
  a.length === b.length && a.every((n, i) => n === b[i]);

export interface Steps {
  /** `/` counts from the top folder, `.` from the document's own, and neither from anywhere. */
  start: "/" | "." | "";
  /** Steps up (`../`) before the names. */
  up: number;
  /** Folder names and the file's own. */
  names: string[];
}

type NoSteps = { reason: "outside" | "hidden" | "missing" };

/** Not for a hidden name, nor for a step up anywhere but at the start. */
function readSteps(text: string): Steps | NoSteps {
  const parts = text.split(/[\\/]/);
  const start = parts[0] === "" ? "/" : /^\.\.?$/.test(parts[0]) ? "." : "";
  let up = 0;
  const names: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (start !== "." || names.length > 0) return { reason: "outside" };
      up++;
    } else if (isHiddenName(part)) return { reason: "hidden" };
    else names.push(part);
  }
  return { start, up, names };
}

/** The target of a `[[link]]`, its names folded to compare, or why no file here can be called that. */
export function readTarget(target: string): Steps | NoSteps {
  const name = noteName(target);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (/[\u0000-\u001f\u007f]|^\\/.test(name)) return { reason: "outside" };
  const steps = readSteps(name);
  if ("reason" in steps) return steps;
  return steps.names.length > 0
    ? { ...steps, names: steps.names.map(fold) }
    : { reason: "missing" };
}

/** The names of a path written as a Markdown address, or why there are none. */
export function readAddress(address: string): Steps | NoSteps {
  const plain = address.split(/[?#]/, 1)[0];
  // An encoded separator or control character would be one only after the checks.
  if (/%(?:2f|5c|[01][0-9a-f]|7f)/i.test(plain)) return { reason: "outside" };
  return readPath(decode(plain));
}

/** One that a file can have here. On Windows some are a device, or another file. */
const isSoundName = (name: string): boolean =>
  process.platform === "win32"
    ? validateRenameFilename(name).ok
    : // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
      !/[\u0000-\u001f\u007f]/.test(name);

/** {@link readAddress} for a path with nothing encoded in it. */
function readPath(text: string): Steps | NoSteps {
  // A `:` is a drive letter, another scheme, or a second stream of a Windows file.
  if (/^\\|^\/[\\/]|:/.test(text)) return { reason: "outside" };
  const steps = readSteps(text);
  if ("reason" in steps) return steps;
  return steps.names.length > 0 && steps.names.every(isSoundName) ? steps : { reason: "missing" };
}

/** The names of a file's place as it was given out: from the top folder, `/` before each. */
export function readPlace(at: string): string[] | null {
  const [first, ...names] = at.split("/");
  const sound = names.every((n) => n !== "" && n !== "." && n !== ".." && isSoundName(n));
  return first === "" && names.length > 0 && sound ? names : null;
}

/** Percent-decoded once, or as it stands when it isn't percent-encoded text. */
function decode(address: string): string {
  try {
    return decodeURIComponent(address);
  } catch {
    return address;
  }
}

/** Which files a target can mean, by their names from the folder searched, folded. */
export class NameMatch {
  /** The one folder it can mean, when it says where to count from. */
  readonly only: string[] | null = null;
  /** It steps out of the folder searched. */
  readonly outside: boolean;

  /** `here`: the document's own folder, from the one searched, folded. */
  constructor(
    private readonly wanted: Steps,
    private readonly here: string[],
  ) {
    const { start, up, names } = wanted;
    this.outside = start === "." && up > here.length;
    if (start) {
      const base = start === "/" ? [] : here.slice(0, here.length - up);
      this.only = [...base, ...names.slice(0, -1)];
    }
  }

  /** Whether a file in `folders` is where the target says. */
  fits(folders: string[]): boolean {
    if (this.only) return sameNames(folders, this.only);
    const above = this.wanted.names.slice(0, -1);
    return above.length === 0 || sameNames(folders.slice(-above.length), above);
  }

  /** The likeliest first. */
  inOrder<F extends { names: string[]; filePath: string }>(found: readonly F[]): F[] {
    const { names } = this.wanted;
    // Obsidian writes the whole path when the name alone could mean another note.
    let list = prefer(found, (f) => sameNames(f.names.slice(0, -1), names.slice(0, -1)));
    // `Plan.md` is that file before it is Plan.md.md.
    list = prefer(list, (f) => f.names.at(-1) === names.at(-1));
    const near = (f: F) => (sameNames(f.names.slice(0, this.here.length), this.here) ? 0 : 1);
    return [...list].sort(
      (a, b) =>
        near(a) - near(b) ||
        a.names.length - b.names.length ||
        // As it is written: folded, `Note.md` and `note.md` would be in the disk's order.
        (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0),
    );
  }
}

/** The ones that pass, or all of them when none does. */
export function prefer<F>(list: readonly F[], passes: (f: F) => boolean): readonly F[] {
  const some = list.filter(passes);
  return some.length > 0 ? some : list;
}
