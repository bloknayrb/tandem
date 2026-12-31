/**
 * `pmd-comments.json`: for each `.pmd`, whether the user wants the comments
 * made in Tandem written into it, the name theirs are signed with, and the ids
 * of those Tandem wrote. The question comes up once for each file, after the
 * first save that had any.
 *
 * Only the user's answer in Tandem's own window is stored here
 * (`routes/pmd-comments.ts`), because it lets text leave Tandem with the file:
 * anyone the file is sent to can read it, and so can Claude. A missing,
 * unreadable or unknown file reads as no answer, so nothing is written into a
 * document and the question is asked again.
 *
 * The ids are what makes a comment in the file ours once its record here is
 * gone: a deleted one then comes out at the next save, where otherwise it
 * would stay, or come back as someone else's. They hold only beside the
 * records themselves, so an annotation file with ids here is kept
 * (`filesWithComments`), and ids whose records were lost are forgotten
 * (`forgetCommentIds`): what is in the document is never deleted for that.
 *
 * Files are named by the hash of their path, as the annotation store does.
 */
import path from "node:path";
import { MAX_COMMENT_NAME } from "../../shared/pmd/comments-state.js";
import { atomicWriteConfigFile, readBoundedJsonFileSync } from "../integrations/storage.js";
import { resolveAppDataDir } from "../platform.js";
import { docHash } from "./doc-hash.js";

export const PMD_COMMENTS_FILE_NAME = "pmd-comments.json";
const VERSION = 1;
const MAX_FILES = 2_000;
const MAX_BYTES = 4 * 1024 * 1024;
/** Newest kept: twice what a file's comments section is read for. */
const MAX_IDS = 2_000;

export interface CommentChoice {
  answer: "in" | "out";
  /** What the user's own comments are signed with. */
  name: string;
  /** The ids Tandem has written into the file (`ownCommentId`). */
  ids: string[];
}

let writes: Promise<unknown> = Promise.resolve();
const storePath = () => path.join(resolveAppDataDir(), PMD_COMMENTS_FILE_NAME);

function isChoice(v: unknown): v is CommentChoice {
  const c = v as Partial<CommentChoice> | null;
  return (
    typeof c === "object" &&
    c !== null &&
    (c.answer === "in" || c.answer === "out") &&
    typeof c.name === "string" &&
    c.name.length <= MAX_COMMENT_NAME &&
    Array.isArray(c.ids) &&
    c.ids.every((id) => typeof id === "string")
  );
}

/** Oldest change first. */
function readAll(forWriting = false): Map<string, CommentChoice> {
  const raw = readBoundedJsonFileSync(storePath(), MAX_BYTES) as {
    version?: unknown;
    files?: unknown;
  } | null;
  if (forWriting && typeof raw?.version === "number" && raw.version > VERSION) {
    throw new Error(`${PMD_COMMENTS_FILE_NAME} was written by a newer version of Tandem.`);
  }
  if (raw?.version !== VERSION || !Array.isArray(raw.files)) return new Map();
  const files = raw.files as unknown[];
  return new Map(
    files.filter(
      (e): e is [string, CommentChoice] =>
        Array.isArray(e) && typeof e[0] === "string" && isChoice(e[1]),
    ),
  );
}

/** One change at a time. Rejects when it can't be written. */
function update(change: (all: Map<string, CommentChoice>) => boolean): Promise<void> {
  const write = writes.then(async () => {
    const all = readAll(true);
    if (!change(all)) return;
    await atomicWriteConfigFile(
      storePath(),
      `${JSON.stringify({ version: VERSION, files: kept([...all]) })}\n`,
    );
  });
  writes = write.catch(() => {});
  return write;
}

/**
 * What fits, newest first, in the order given. An entry holding ids goes
 * before any that holds none: its ids are what keep its file's records, and
 * so its comments known as Tandem's (`filesWithComments`). An answer alone is
 * asked for again at the next save.
 */
export function kept(entries: [string, CommentChoice][]): [string, CommentChoice][] {
  let room = MAX_BYTES - 100;
  const keep = new Set<string>();
  const newest = [...entries].reverse();
  for (const withIds of [true, false]) {
    for (const e of newest) {
      if (e[1].ids.length > 0 !== withIds) continue;
      const cost = Buffer.byteLength(JSON.stringify(e)) + 1;
      if (cost > room || keep.size === MAX_FILES) continue;
      room -= cost;
      keep.add(e[0]);
    }
  }
  return entries.filter(([key]) => keep.has(key));
}

/** The user's answer for this file, read when it is needed: a save is not often. */
export function commentChoice(filePath: string): CommentChoice | undefined {
  return readAll().get(docHash(filePath));
}

/** Store the answer. Rejects when it can't be written, so the user is not told it was. */
export function setCommentChoice(
  filePath: string,
  { answer, name }: Pick<CommentChoice, "answer" | "name">,
): Promise<void> {
  const key = docHash(filePath);
  return update((all) => {
    const ids = all.get(key)?.ids ?? [];
    all.delete(key);
    all.set(key, { answer, name, ids });
    return true;
  });
}

/** Before these are written into the file: a crash in between must not disown them. */
export async function recordCommentIds(filePath: string, ids: string[]): Promise<void> {
  const known = new Set(commentChoice(filePath)?.ids);
  if (ids.every((id) => known.has(id))) return;
  const key = docHash(filePath);
  await update((all) => {
    const now = all.get(key);
    if (!now) return false;
    all.delete(key);
    all.set(key, { ...now, ids: [...new Set([...now.ids, ...ids])].slice(-MAX_IDS) });
    return true;
  });
}

/** The records these ids were of are lost: what the file holds is no longer known as ours. */
export function forgetCommentIds(filePath: string): Promise<void> {
  const now = docHash(filePath);
  return update((all) => {
    const own = all.get(now);
    if (!own) return false;
    all.set(now, { ...own, ids: [] });
    return true;
  });
}

/** A new file has taken this path: the answer given for the one before it is not about this one. */
export function forgetCommentChoice(filePath: string): Promise<void> {
  const key = docHash(filePath);
  return update((all) => all.delete(key));
}

/**
 * The file has a new path, and with it its records. Best effort: at worst the
 * question is asked again. The old path keeps no answer, since another file may
 * come to stand there.
 */
export async function moveCommentChoice(from: string, to: string): Promise<void> {
  if (from === to || !readAll().has(from)) return;
  await update((all) => {
    const own = all.get(from);
    if (!own) return false;
    all.delete(from);
    all.delete(to);
    all.set(to, own);
    return true;
  }).catch((err) => {
    console.error(
      "[pmd-comments] could not carry an answer to a new path:",
      (err as NodeJS.ErrnoException).code ?? "unknown",
    );
  });
}

/** The hashes of the files with comments of ours in them: their records must not age out. */
export function filesWithComments(): Set<string> {
  return new Set([...readAll()].filter(([, c]) => c.ids.length > 0).map(([hash]) => hash));
}
