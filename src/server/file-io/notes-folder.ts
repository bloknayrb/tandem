/**
 * The folder a Markdown document's notes and pictures may come from, and the
 * walk through it that finds one by name (`find-by-name.ts`, `note-pictures.ts`).
 *
 * A document may be a stranger's. So the folder is picked by what is on the
 * disk and never by the document's text; it is never the home folder below its
 * top; and the walk follows no link and goes into no hidden folder.
 *
 * All of it is asynchronous and bounded: the folder can be on a network drive
 * that has gone, where a call may never return.
 */
import type { BigIntStats, Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { isHiddenName } from "./note-names.js";
import { pathBelow } from "./path-below.js";
import { deviceOf, isSameFile } from "./same-file.js";
import { screenedRealPathAsync } from "./screened-real-path.js";

/** The folder Obsidian keeps its settings in, at the top of a folder of notes. */
const NOTES_FOLDER_MARK = ".obsidian";
/** A folder, or a file in a worktree or a submodule. */
const REPOSITORY_MARK = ".git";

export interface Folder {
  root: string;
  topOnly: boolean;
  /** One that is looked in although it, or a folder that holds it, is hidden. */
  own?: string;
}

export interface NotesFolders {
  /** Where a name is looked for. */
  names: string;
  /** What a written path may not lead out of. A repository's top, when no notes folder is above. */
  paths: string;
  /** A name is looked for only directly in it: it is the home folder, or a whole drive. */
  topOnly: boolean;
  /** So is what a written path leads to, but in a drive that is a repository. */
  pathsTopOnly: boolean;
  /** Whether Obsidian uses it. */
  obsidian: boolean;
}

export const statOf = (p: string): Promise<BigIntStats | null> =>
  lstat(p, { bigint: true }).catch(() => null);

/** Whether a folder is the home folder or one that holds it; null when the home folder can't be found. */
async function homeTest(home: string): Promise<((p: string, s: BigIntStats) => boolean) | null> {
  const real = await screenedRealPathAsync(home);
  if (!real) return null;
  const chain: BigIntStats[] = [];
  for (let at = real; ; at = path.dirname(at)) {
    const s = await statOf(at);
    if (!s) return null;
    chain.push(s);
    if (path.dirname(at) === at) break;
  }
  // By the folders themselves and not only their names, which can be written in other capitals.
  return (p, s) =>
    pathBelow(p, real) !== null || (s.ino !== 0n && chain.some((h) => isSameFile(h, s)));
}

const isRepository = async (dir: string): Promise<boolean> => {
  const mark = await statOf(path.join(dir, REPOSITORY_MARK));
  return !!mark && (mark.isDirectory() || mark.isFile());
};

const only = (root: string, topOnly = false): NotesFolders => ({
  names: root,
  paths: root,
  topOnly,
  pathsTopOnly: topOnly,
  obsidian: false,
});

/**
 * The folders for a document in `dir`, whose links are resolved: the nearest
 * one at or above it that Obsidian uses, or else its own. Null when the home
 * folder can't be found, because it could be this one.
 */
export async function foldersFor(dir: string, home: string): Promise<NotesFolders | null> {
  const holdsHome = await homeTest(home);
  const own = await statOf(dir);
  if (!holdsHome || !own) return null;
  return holdsHome(dir, own) ? only(dir, true) : foldersAbove(dir, own, holdsHome);
}

async function foldersAbove(
  dir: string,
  own: BigIntStats,
  holdsHome: (p: string, s: BigIntStats) => boolean,
): Promise<NotesFolders> {
  let repository: string | null = null;
  for (let at = dir, here = own; ; ) {
    const above = path.dirname(at);
    const next = above === at ? null : await statOf(above);
    const isMount = !next || deviceOf(next) !== deviceOf(here);
    if ((await statOf(path.join(at, NOTES_FOLDER_MARK)))?.isDirectory()) {
      return { ...only(at), obsidian: true };
    }
    repository ??= (await isRepository(at)) ? at : null;
    // A whole drive, and no folder of notes. A container mounts a repository as one.
    if (isMount && at === dir) return { ...only(dir, true), pathsTopOnly: repository === null };
    if (isMount) break;
    if (holdsHome(above, next)) break;
    at = above;
    here = next;
  }
  return { ...only(dir), paths: repository ?? dir };
}

export interface WalkLimits {
  entries: number;
  depth: number;
}

/** Read while the walk runs, too: one that is given up still answers with what it found. */
export interface WalkState {
  /** It stopped early. */
  cut: boolean;
  /** Some folders could not be looked in. */
  unread: boolean;
}

/** Calls `onFile` for every file below `folder`, level by level. */
export async function walkFolder(
  folder: Folder,
  limits: WalkLimits,
  signal: AbortSignal,
  state: WalkState,
  onFile: (at: string) => void,
  goesInto: (name: string, depth: number) => boolean = () => true,
): Promise<void> {
  const top = await statOf(folder.root);
  if (!top) return;
  const seen: Set<string> = new Set();
  let entries = 0;
  /** False when that was one too many. */
  const visit = async (dir: string, depth: number, below: string[]): Promise<boolean> => {
    for (const entry of await entriesOf(dir, top, seen, state)) {
      if (++entries > limits.entries) return false;
      const at = path.join(dir, entry.name);
      const isOwn = folder.own !== undefined && pathBelow(at, folder.own) !== null;
      if (isHiddenName(entry.name) && !isOwn) continue;
      const kind = await kindOf(entry, at);
      if (kind === "file") onFile(at);
      const into = !folder.topOnly && entry.name !== "node_modules";
      if (kind === "folder" && into && goesInto(entry.name, depth)) below.push(at);
    }
    return true;
  };
  let level: string[] = [folder.root];
  for (let depth = 0; level.length > 0 && !state.cut; depth++) {
    const below: string[] = [];
    for (const dir of level) {
      if (signal.aborted) return;
      if (!(await visit(dir, depth, below))) {
        state.cut = true;
        return;
      }
    }
    if (below.length > 0 && depth + 1 >= limits.depth) state.cut = true;
    level = below;
  }
}

/** What a folder holds: nothing when it was listed already, or can't be. */
async function entriesOf(
  dir: string,
  top: BigIntStats,
  seen: Set<string>,
  state: WalkState,
): Promise<Dirent[]> {
  // Asked again just before listing it: a link put there meanwhile would be followed.
  const s = await statOf(dir);
  if (!s?.isDirectory() || deviceOf(s) !== deviceOf(top)) {
    state.unread = true;
    return [];
  }
  const id = `${s.dev}:${s.ino}`;
  if (s.ino !== 0n && seen.has(id)) return [];
  seen.add(id);
  const listed = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!listed) state.unread = true;
  return listed ?? [];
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
