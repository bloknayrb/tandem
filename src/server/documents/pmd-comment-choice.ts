/**
 * `pmd-comments.json`: for each `.pmd`, whether the user wants the comments
 * made in Tandem written into it, and the name theirs are signed with. The
 * question comes up once for each file, after the first save that had any.
 *
 * Only the user's answer in Tandem's own window is stored here
 * (`routes/pmd-comments.ts`), because it lets text leave Tandem with the file:
 * anyone the file is sent to can read it, and so can Claude. A missing,
 * unreadable or unknown file reads as no answer, so nothing is written into a
 * document and the question is asked again.
 *
 * Files are named by the hash of their path, as the annotation store does.
 */
import path from "node:path";
import type * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_PMD_COMMENTS } from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import { MAX_COMMENT_NAME, type PmdCommentsState } from "../../shared/pmd/comments-state.js";
import { docHash } from "../annotations/doc-hash.js";
import { atomicWriteConfigFile, readBoundedJsonFileSync } from "../integrations/storage.js";
import { resolveAppDataDir } from "../platform.js";

export const PMD_COMMENTS_FILE_NAME = "pmd-comments.json";
const VERSION = 1;
const MAX_FILES = 2_000;
const MAX_BYTES = 1024 * 1024;

export interface CommentChoice {
  answer: "in" | "out";
  /** What the user's own comments are signed with. */
  name: string;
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
    c.name.length <= MAX_COMMENT_NAME
  );
}

/** Oldest answer first. */
function readAll(): Map<string, CommentChoice> {
  const raw = readBoundedJsonFileSync(storePath(), MAX_BYTES) as {
    version?: unknown;
    files?: unknown;
  } | null;
  if (raw?.version !== VERSION || !Array.isArray(raw.files)) return new Map();
  const files = raw.files as unknown[];
  return new Map(
    files.filter(
      (e): e is [string, CommentChoice] =>
        Array.isArray(e) && typeof e[0] === "string" && isChoice(e[1]),
    ),
  );
}

/** The user's answer for this file, read when it is needed: a save is not often. */
export function commentChoice(filePath: string): CommentChoice | undefined {
  return readAll().get(docHash(filePath));
}

/** Store the answer. Rejects when it can't be written, so the user is not told it was. */
export function setCommentChoice(filePath: string, choice: CommentChoice): Promise<void> {
  const write = writes.then(async () => {
    const all = readAll();
    const key = docHash(filePath);
    all.delete(key);
    all.set(key, { answer: choice.answer, name: choice.name });
    const files = [...all].slice(-MAX_FILES);
    await atomicWriteConfigFile(storePath(), `${JSON.stringify({ version: VERSION, files })}\n`);
  });
  writes = write.catch(() => {});
  return write;
}

/**
 * Show the editor what is stored, and the question when `waiting` comments want
 * an answer. Without `waiting`, a question that is up stays as it is.
 */
export function mirrorCommentChoice(doc: Y.Doc, filePath: string, waiting?: number): void {
  const answer = commentChoice(filePath)?.answer ?? null;
  const meta = doc.getMap(Y_MAP_DOCUMENT_META);
  const now = meta.get(Y_MAP_PMD_COMMENTS) as PmdCommentsState | undefined;
  const next: PmdCommentsState = {
    answer,
    waiting: answer === null ? (waiting ?? now?.waiting ?? 0) : 0,
  };
  if (now?.answer === next.answer && now.waiting === next.waiting) return;
  withInternal(doc, () => meta.set(Y_MAP_PMD_COMMENTS, next));
}
