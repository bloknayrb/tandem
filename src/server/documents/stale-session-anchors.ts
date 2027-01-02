/**
 * Annotation anchors across a document-model change.
 *
 * A session written before the current `DOCUMENT_MODEL_REVISION` is dropped and
 * the file is parsed again (`sessionModelIsStale`). The new parse can hold
 * different text: revision 6 keeps the backslashes of a formula the old one
 * swallowed, so everything after it sits further along. The durable envelope's
 * records still carry offsets into the OLD text, and a comment made in the
 * browser has no `textSnapshot` to notice that with, so it would be pinned to
 * the wrong words.
 *
 * This finds the old text; `closed-file-anchors.ts` moves the records by it. It
 * comes from the dropped session. A file that was closed at the upgrade has
 * none, so there it is read from the file as the older versions did, and used
 * only if it is the very text the envelope was written against. A session dropped
 * because the file changed is an old text too, for the records alive in it.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import * as Y from "yjs";
import { DOLLAR_REFERENCE, scanMath } from "../../shared/math/scan.js";
import { withInternal } from "../../shared/origins.js";
import type { SessionData } from "../../shared/types.js";
import { contentHash, docHash } from "../annotations/doc-hash.js";
import type { OlderHash } from "../annotations/rename-recovery.js";
import { StoredAnchorsSchema } from "../annotations/schema.js";
import { getAnnotationsDir } from "../annotations/store.js";
import { stripBom, toLf } from "../file-io/line-endings.js";
import { loadMarkdownTree, type Writer } from "../file-io/markdown.js";
import { parseMarkdownTree } from "../file-io/md-parse.js";
import { extractText } from "../mcp/document-model.js";
import { decodeSessionToScratchDoc } from "../session/manager.js";
import { mayHaveCellEdges, pmdScratchDoc } from "./pmd-older-cells.js";
import { captureRemapInput } from "./reload-remap.js";
import type { Hunk } from "./touched-hunks.js";

/** An older text, as `reload-remap.ts` takes it. */
export type OldText = ReturnType<typeof captureRemapInput>;

/** An older text of the file, and whether it also speaks for records not alive in it. */
export interface OlderText {
  /** `undefined` when it could not be read (logged). Decoded once, when first asked for. */
  read: () => OldText | undefined;
  forAll: boolean;
}

/** What `wireAnnotationStore` needs to place comments that were stored against older text. */
export interface StaleAnchors {
  older: readonly OlderText[];
  /** The older text's content hash, for a file that was also renamed. */
  olderHash?: OlderHash;
}

/** A line that may be a table's `|---|---|`, in a list or quote too. One plain class, so linear. */
const TABLE_DELIMITER = /^[ \t>|:*+\d.)-]*$/;
const mayHoldTable = (text: string): boolean =>
  text.includes("|") &&
  text.split("\n").some((line) => line.includes("-") && TABLE_DELIMITER.test(line));

/**
 * The changed regions when `newText` is `oldText` with blank lines added, else
 * `null`. That is all a filled-up table row does, and it can do it thousands of
 * times, past what `lineHunks` spends on a diff before it settles for one region
 * over the whole file, which detaches the comments in it.
 */
export function addedBlankLines(oldText: string, newText: string): Hunk[] | null {
  const olds = oldText.split("\n");
  const hunks: Hunk[] = [];
  let i = 0;
  let from = 0;
  let to = 0;
  for (const line of newText.split("\n")) {
    if (i < olds.length && olds[i] === line) {
      i++;
      from += line.length + 1;
    } else if (line !== "") {
      return null;
    } else {
      const last = hunks.at(-1);
      if (last?.newTo === to) last.newTo++;
      else hunks.push({ oldFrom: from, oldTo: from, newFrom: to, newTo: to + 1 });
    }
    to += line.length + 1;
  }
  if (i < olds.length) return null;
  // After the last line there is no line end to add before: the added ones follow it.
  const last = hunks.at(-1);
  if (last && last.oldFrom > oldText.length) {
    hunks[hunks.length - 1] = {
      oldFrom: oldText.length,
      oldTo: oldText.length,
      newFrom: last.newFrom - 1,
      newTo: last.newTo - 1,
    };
  }
  return hunks;
}

const reason = (err: unknown): unknown => (err instanceof Error ? err.message : err);

/** Read what the remap needs from a scratch document, and free it. */
function capture(scratch: Y.Doc, filePath: string): OldText {
  try {
    return captureRemapInput(scratch, filePath);
  } finally {
    try {
      scratch.destroy();
    } catch (err) {
      console.error("[Tandem] Could not free the outdated text:", reason(err));
    }
  }
}

/** A dropped session's text, decoded only once there are records to move. */
function sessionText(session: SessionData, filePath: string, forAll: boolean): OlderText {
  let decoded: { old?: OldText } | undefined;
  const decode = (): { old?: OldText } => {
    try {
      return { old: capture(decodeSessionToScratchDoc(session), filePath) };
    } catch (err) {
      console.error("[Tandem] Could not read the outdated text:", reason(err));
      return {};
    }
  };
  return { read: () => (decoded ??= decode()).old, forAll };
}

/**
 * The older texts for an open that read the file again, or `undefined` when its
 * session was restored, anchors and all.
 */
export async function findStaleText(
  doc: Y.Doc,
  opened: { restored: boolean; staleSession?: SessionData; changedSession?: SessionData },
  filePath: string,
  format: string,
): Promise<StaleAnchors | undefined> {
  const { restored, staleSession, changedSession } = opened;
  if (restored) return undefined;
  if (staleSession) return { older: [sessionText(staleSession, filePath, true)] };
  const session = changedSession ? [sessionText(changedSession, filePath, false)] : [];
  const onlySession = { older: session };
  if (format !== "md" && format !== "pmd") return onlySession;

  // Asked now if this file's stored comments were placed in other text, or later
  // if a renamed file's are looked for.
  let old: OldText | undefined;
  const olderHash: OlderHash = async (wanted) => {
    for await (const reading of olderReadings(filePath, format)) {
      const hash = contentHash(reading.oldText);
      if (!(await wanted(hash))) continue;
      old = reading;
      return hash;
    }
    return undefined;
  };
  const stored = await storedContentHash(filePath);
  if (stored === "has its text") return onlySession;
  if (stored) {
    if (stored === contentHash(extractText(doc))) return onlySession;
    if (!(await olderHash((hash) => hash === stored))) return onlySession;
  }
  return { older: [...session, { read: () => old, forAll: true }], olderHash };
}

/**
 * The text the file's stored comments were placed in, by hash, or `undefined`
 * when it has none. `"has its text"` when the file keeps that text itself, which
 * is used first, so that the readings need not be made. A plain look at the file: `store.load()` would move a
 * damaged one aside, which is for the merge to do.
 */
async function storedContentHash(filePath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(
      path.join(getAnnotationsDir(), `${docHash(filePath)}.json`),
      "utf-8",
    );
    if (raw.includes('"annotations":[]')) return undefined;
    // A damaged one is read as none (`schema.ts`), so it must not count here either.
    if (
      raw.includes('"anchors":') &&
      StoredAnchorsSchema.safeParse(JSON.parse(raw).anchors).success
    )
      return "has its text";
    return /"contentHash":"([a-f0-9]+)"/.exec(raw)?.[1];
  } catch {
    return undefined;
  }
}

/** The older ways to read `text` that can differ from today's, for `olderReadings`. */
function waysToRead(text: string): { math: boolean; evenTables: boolean; as?: Writer }[] {
  // An escaped dollar can read differently too, so those count.
  const math = /\$\$|\\\$/.test(text) || DOLLAR_REFERENCE.test(text) || scanMath(text).length > 0;
  const table = mayHoldTable(text);
  // A definition, or an image in a sentence, was kept with other backslashes.
  const keptAsSource = text.includes("]:") || text.includes("![");
  return [
    ...(keptAsSource
      ? [
          { math: true, evenTables: true, as: "1.6.2" as const },
          { math: true, evenTables: true, as: "1.6.1" as const },
          { math: true, evenTables: true, as: "1.6.0" as const },
          { math: true, evenTables: true },
        ]
      : []),
    ...(table ? [{ math: true, evenTables: false }] : []),
    ...(math ? [{ math: false, evenTables: true }] : []),
    ...(math && table ? [{ math: false, evenTables: false }] : []),
  ];
}

// Safe FS sink (CodeQL js/path-injection): `filePath` is the path `openValidated`
// screened (`resolveAndValidatePath`: UNC, extension, size) and has just read to
// open this document, so the read below reaches nothing the open did not.
/**
 * The file as older versions read it, newest first, or nothing where it holds
 * nothing they read differently. Those are the versions before revisions 11
 * (in what is kept as source, a line starting with a tag or a mark was joined to the
 * one above), 10 (it had a link in `[[a@b.example]]`, and other backslashes in a few
 * rarer places), 9 (it had backslashes in `[[a]]` and `==a==`, and lacked one in a
 * `\[a&b]` whose definition is spelled `[a&amp;b]:`), 7 (short table rows,
 * more backslashes in what is kept as source), and 6 (math). Before 7 a table was
 * stored even or not, depending on whether an editor had shown it, so math is
 * tried with both. All but the first three keep source as 1.2.1 did: 6 and 7 came out
 * together. A `.pmd` has the one reading of its own, from before revision 8.
 */
async function* olderReadings(filePath: string, format: string): AsyncGenerator<OldText> {
  try {
    const source = await readFile(filePath, "utf-8");
    if (format === "pmd") {
      if (mayHaveCellEdges(source)) yield capture(await pmdScratchDoc(source, true), filePath);
      return;
    }
    const text = stripBom(toLf(source));
    for (const { as = "1.2.1", ...reading } of waysToRead(text)) {
      const tree = await parseMarkdownTree(text, reading);
      const scratch = new Y.Doc();
      withInternal(scratch, () => loadMarkdownTree(scratch, source, tree, { as }));
      yield capture(scratch, filePath);
    }
  } catch (err) {
    console.error(
      "[Tandem] Could not check stored comments against the older reading of the file:",
      reason(err),
    );
  }
}
