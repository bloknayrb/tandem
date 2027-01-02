/**
 * Finding a note by its name, for a `[[link]]` the user follows.
 *
 * The document, and so the link, may be a stranger's or a model's. Its text
 * never reaches the filesystem: folders are listed, and their names compared
 * with it. No file is opened or read, no link is followed, hidden folders are
 * left out, and the home folder is never searched below its top. What is found
 * goes to Tandem's own window alone (`routes/find-note.ts`).
 *
 * All of it is asynchronous and bounded: the folder can be on a network drive
 * that has gone, where a call may never return.
 *
 * Nothing here is logged: the names are the user's.
 */
import type { BigIntStats, Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { SUPPORTED_EXTENSIONS } from "../../shared/constants.js";
import {
  type FindNoteRefusal,
  type FoundNotes,
  type NoteMatch,
  noteName,
} from "../../shared/wikilink.js";
import { settlesWithin } from "../settles-within.js";
import { pathBelow } from "./path-below.js";
import { deviceOf, isSameFile } from "./same-file.js";
import { screenedRealPathAsync } from "./screened-real-path.js";

/** The folder Obsidian keeps its settings in, at the top of a folder of notes. */
const NOTES_FOLDER_MARK = ".obsidian";

const MAX_MATCHES = 20;

export interface FindLimits {
  timeMs: number;
  entries: number;
  depth: number;
}

const LIMITS: FindLimits = { timeMs: 5_000, entries: 100_000, depth: 32 };

/** Searches that may be unsettled at once: a hung one holds one of the few threads that read disks. */
const MAX_RUNNING = 2;
const running = new Set<string>();

export interface FindRequest {
  /** The document the link is in. */
  filePath: string;
  target: string;
  signal?: AbortSignal;
  limits?: Partial<FindLimits>;
  home?: string;
}

export async function findByName(request: FindRequest): Promise<FoundNotes | FindNoteRefusal> {
  const wanted = readTarget(request.target);
  if (!wanted) return "outside";
  const dir = path.dirname(request.filePath);
  if (running.has(dir) || running.size >= MAX_RUNNING) return "busy";
  const limits = { ...LIMITS, ...request.limits };
  const stop = new AbortController();
  const signal = request.signal ? AbortSignal.any([request.signal, stop.signal]) : stop.signal;
  const search = new Search(wanted, limits, signal);
  running.add(dir);
  const done = search.run(dir, request.home ?? homedir()).finally(() => running.delete(dir));
  if (await settlesWithin(done, limits.timeMs)) return done;
  stop.abort();
  search.cut = true;
  return search.answer();
}

/** A target taken apart, ready to compare. */
interface Wanted {
  /** Folder names and the file's own, folded. */
  names: string[];
  /** `/` counts from the notes folder, `.` from the document's own, and neither from anywhere. */
  start: "/" | "." | "";
  /** Steps up (`../`) before the names. */
  up: number;
}

/**
 * As a disk without case, and one that keeps accents apart from their letters,
 * would compare names. Obsidian also takes a no-break space for a space.
 */
const fold = (name: string) =>
  name
    .replace(/\u00a0/g, " ")
    .normalize("NFC")
    .toLowerCase();

/** Text alone, and the same answer on every platform. Null for what no note here can be called. */
function readTarget(target: string): Wanted | null {
  const name = noteName(target);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (/[\u0000-\u001f\u007f]|^\\/.test(name)) return null;
  const parts = name.split(/[\\/]/);
  const start = parts[0] === "" ? "/" : /^\.\.?$/.test(parts[0]) ? "." : "";
  let up = 0;
  const names: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (start !== "." || names.length > 0) return null;
      up++;
    } else if (part.startsWith(".")) return null;
    else names.push(fold(part));
  }
  return names.length > 0 ? { names, start, up } : null;
}

const opensHere = (name: string) => SUPPORTED_EXTENSIONS.has(path.extname(name).toLowerCase());

const statOf = (p: string): Promise<BigIntStats | null> =>
  lstat(p, { bigint: true }).catch(() => null);

type Folder = { root: string; topOnly: boolean };

/**
 * The folder to search for a document in `dir`, whose links are resolved: the
 * nearest one at or above it that Obsidian uses, or else its own. Null when the
 * home folder can't be found, because it could be this one.
 */
async function folderFor(dir: string, home: string): Promise<Folder | null> {
  const realHome = await screenedRealPathAsync(home);
  if (!realHome) return null;
  const homeAndAbove: BigIntStats[] = [];
  for (let at = realHome; ; at = path.dirname(at)) {
    const s = await statOf(at);
    if (!s) return null;
    homeAndAbove.push(s);
    if (path.dirname(at) === at) break;
  }
  const own = await statOf(dir);
  if (!own) return null;
  // By the folders themselves and not only their names, which can be written in other capitals.
  const holdsHome = (p: string, s: BigIntStats) =>
    pathBelow(p, realHome) !== null || (s.ino !== 0n && homeAndAbove.some((h) => isSameFile(h, s)));
  if (holdsHome(dir, own)) return { root: dir, topOnly: true };
  let ownIsMount = false;
  for (let at = dir, here = own; ; ) {
    const above = path.dirname(at);
    const next = above === at ? null : await statOf(above);
    const isMount = !next || deviceOf(next) !== deviceOf(here);
    if (at === dir) ownIsMount = isMount;
    if ((await statOf(path.join(at, NOTES_FOLDER_MARK)))?.isDirectory()) {
      return { root: at, topOnly: false };
    }
    if (isMount || holdsHome(above, next)) break;
    at = above;
    here = next;
  }
  // A whole drive, unless Obsidian uses it as a folder of notes.
  return { root: dir, topOnly: ownIsMount };
}

interface Found extends NoteMatch {
  /** Its folders and name from the folder searched, folded. */
  names: string[];
}

class Search {
  cut = false;
  #unread = false;
  #folder: Folder = { root: "", topOnly: false };
  /** The document's own folder, from the one searched, folded. */
  #here: string[] = [];
  /** The one folder the target can mean, folded, when it says where to count from. */
  #only: string[] | null = null;
  #found: Found[] = [];

  constructor(
    private readonly wanted: Wanted,
    private readonly limits: FindLimits,
    private readonly signal: AbortSignal,
  ) {}

  async run(dir: string, home: string): Promise<FoundNotes | FindNoteRefusal> {
    const real = await screenedRealPathAsync(dir);
    const folder = real && (await folderFor(real, home));
    if (!real || !folder) return "unreadable";
    this.#folder = folder;
    this.#here = namesOf(path.relative(folder.root, real));
    const { names, start, up } = this.wanted;
    if (start === "." && up > this.#here.length) return "outside";
    if (start) {
      const base = start === "/" ? [] : this.#here.slice(0, this.#here.length - up);
      this.#only = [...base, ...names.slice(0, -1)];
    }
    await this.#list();
    return this.answer();
  }

  /** Folder by folder, the nearest to the top first. */
  async #list(): Promise<void> {
    const { root } = this.#folder;
    const top = await statOf(root);
    if (!top) return;
    const seen: Set<string> = new Set();
    let entries = 0;
    let level: string[] = [root];
    for (let depth = 0; level.length > 0; depth++) {
      const below: string[] = [];
      for (const dir of level) {
        if (this.signal.aborted) return;
        for (const entry of await this.#entriesOf(dir, top, seen)) {
          if (++entries > this.limits.entries) {
            this.cut = true;
            return;
          }
          if (entry.name.startsWith(".")) continue;
          const at = path.join(dir, entry.name);
          const kind = await kindOf(entry, at);
          if (kind === "file") this.#look(at);
          if (kind === "folder" && this.#goesInto(entry.name, depth)) below.push(at);
        }
      }
      if (below.length > 0 && depth + 1 >= this.limits.depth) {
        this.cut = true;
        return;
      }
      level = below;
    }
  }

  /** What a folder holds: nothing when it was listed already, or can't be. */
  async #entriesOf(dir: string, top: BigIntStats, seen: Set<string>): Promise<Dirent[]> {
    // Asked again just before listing it: a link put there meanwhile would be followed.
    const s = await statOf(dir);
    if (!s?.isDirectory() || deviceOf(s) !== deviceOf(top)) {
      this.#unread = true;
      return [];
    }
    const id = `${s.dev}:${s.ino}`;
    if (s.ino !== 0n && seen.has(id)) return [];
    seen.add(id);
    const listed = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!listed) this.#unread = true;
    return listed ?? [];
  }

  #goesInto(name: string, depth: number): boolean {
    if (this.#folder.topOnly || name === "node_modules") return false;
    return !this.#only || fold(name) === this.#only[depth];
  }

  #look(filePath: string): void {
    const file = this.wanted.names.at(-1) as string;
    const name = fold(path.basename(filePath));
    // `Plan` is Plan.md, and so is `Plan.v2` Plan.v2.md. A name with its ending is that file.
    if (name !== file && name !== `${file}.md`) return;
    const shown = path.relative(this.#folder.root, filePath);
    const names = namesOf(shown);
    if (!this.#fits(names.slice(0, -1))) return;
    this.#found.push({
      filePath,
      shown: shown.split(path.sep).join("/"),
      opens: opensHere(name),
      names,
    });
  }

  /** Whether a file in these folders is where the target says. */
  #fits(folders: string[]): boolean {
    if (this.#only) return equal(folders, this.#only);
    return endsWith(folders, this.wanted.names.slice(0, -1));
  }

  answer(): FoundNotes {
    const { root, topOnly } = this.#folder;
    // A file Tandem can't show counts only when there is no note to open.
    let found = prefer([...this.#found], (f) => f.opens);
    // Obsidian writes the whole path when the name alone could mean another note.
    found = prefer(found, (f) => equal(f.names.slice(0, -1), this.wanted.names.slice(0, -1)));
    // `Plan.md` is that file before it is Plan.md.md.
    found = prefer(found, (f) => f.names.at(-1) === this.wanted.names.at(-1));
    const near = (f: Found) => (startsWith(f.names, this.#here) ? 0 : 1);
    found.sort(
      (a, b) =>
        near(a) - near(b) ||
        a.names.length - b.names.length ||
        (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0),
    );
    return {
      matches: found
        .slice(0, MAX_MATCHES)
        .map(({ filePath, shown, opens }) => ({ filePath, shown, opens })),
      folder: path.basename(root) || root,
      topOnly,
      cut: this.cut,
      more: found.length > MAX_MATCHES,
      unread: this.#unread,
    };
  }
}

/**
 * What a listed name is. Links are left out. Windows lists a file that is kept
 * in the cloud as one too, and `lstat`, which follows no link, tells them apart.
 */
async function kindOf(entry: Dirent, at: string): Promise<"file" | "folder" | null> {
  const s = entry.isSymbolicLink() && process.platform === "win32" ? await statOf(at) : entry;
  if (!s || s.isSymbolicLink()) return null;
  return s.isFile() ? "file" : s.isDirectory() ? "folder" : null;
}

/** The ones that pass, or all of them when none does. */
function prefer(list: Found[], passes: (f: Found) => boolean): Found[] {
  const some = list.filter(passes);
  return some.length > 0 ? some : list;
}

const namesOf = (relative: string) => relative.split(path.sep).filter(Boolean).map(fold);
const equal = (a: string[], b: string[]) => a.length === b.length && a.every((n, i) => n === b[i]);
const startsWith = (a: string[], b: string[]) => equal(a.slice(0, b.length), b);
const endsWith = (a: string[], b: string[]) => b.length === 0 || equal(a.slice(-b.length), b);
