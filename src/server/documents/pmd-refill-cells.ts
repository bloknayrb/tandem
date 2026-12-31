/**
 * A `.pmd` session with unsaved edits from before model revision 8, put right
 * against its file as it is restored (`pmd-older-cells.ts` says what was lost).
 */

import * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import { LEAF_CHAR } from "../../shared/pmd/block-digest.js";
import type { SessionData } from "../../shared/types.js";
import { decodePmd } from "../file-io/pmd-adapter.js";
import { readRegularFile } from "../file-io/regular-file.js";
import { isStartupRestoreInProgress } from "../startup-notices.js";
import type { repairClonedAnchors } from "./annotation-wiring.js";
import { openAt } from "./hidden-text-told.js";
import { mayHaveCellEdges, pmdScratchDoc } from "./pmd-older-cells.js";

const TRY_AGAIN_MS = 1000;
const asked = new WeakSet<object>();

/** Handed in by the open, whose modules this one would otherwise make a loop with. */
type Repair = typeof repairClonedAnchors;

/**
 * What holds the text of a cell the loader made, or `undefined` for a cell of any other
 * shape. For an empty cell that is its paragraph, as the editor may drop an empty text.
 */
function cellText(cell: unknown): Y.XmlText | Y.XmlElement | undefined {
  if (!(cell instanceof Y.XmlElement) || cell.length !== 1) return undefined;
  const para = cell.get(0);
  if (!(para instanceof Y.XmlElement) || para.length > 1) return undefined;
  if (para.length === 0) return para;
  const text = para.get(0);
  return text instanceof Y.XmlText ? text : undefined;
}

const plain = (text: Y.XmlText | Y.XmlElement): string =>
  text instanceof Y.XmlText
    ? text
        .toDelta()
        .map(({ insert }: { insert: unknown }) => (typeof insert === "string" ? insert : LEAF_CHAR))
        .join("")
    : "";

/** The text of an empty paragraph, made. */
function newText(para: Y.XmlElement): Y.XmlText {
  const text = new Y.XmlText();
  para.insert(0, [text]);
  return text;
}

interface TableCells {
  /** In order, `undefined` for one of another shape. */
  cells: ReturnType<typeof cellText>[];
  /** The rows with their texts. */
  key: string;
}

/** The tables of `doc`, wherever they are. */
function tablesOf(doc: Y.Doc): TableCells[] {
  const out: TableCells[] = [];
  const visit = (parent: Y.XmlFragment): void => {
    for (const el of parent.toArray()) {
      if (!(el instanceof Y.XmlElement)) continue;
      if (el.nodeName !== "table") {
        visit(el);
        continue;
      }
      const rows = el
        .toArray()
        .map((r) => (r instanceof Y.XmlElement ? r.toArray().map(cellText) : []));
      const key = JSON.stringify(rows.map((r) => r.map((c) => c && plain(c))));
      out.push({ cells: rows.flat(), key });
    }
  };
  visit(doc.getXmlFragment("default"));
  return out;
}

/**
 * The white space `inFile` has before and after the text of `cell`, if any. More than
 * that is a cell whose marks read another way with it there (`<U+FEFF>**(a)**`).
 */
function missing(cell: Y.XmlText | Y.XmlElement, inFile: string): [string, string] | undefined {
  const old = plain(cell);
  const at = inFile.indexOf(old);
  const [lead, tail] = [inFile.slice(0, at), inFile.slice(at + old.length)];
  return at >= 0 && /^\s+$/.test(lead + tail) ? [lead, tail] : undefined;
}

/** The places in `tables` of those that read alike. */
function grouped(tables: TableCells[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  tables.forEach(({ key }, t) => {
    const same = out.get(key);
    if (same) same.push(t);
    else out.set(key, [t]);
  });
  return out;
}

/** Refill the tables of `doc` that are as an older version read them from `source`. */
async function refillFrom(
  doc: Y.Doc,
  filePath: string,
  source: string,
  repair: Repair,
): Promise<void> {
  // The two readings hold the same tables in the same places.
  const before = grouped(tablesOf(await pmdScratchDoc(source, true)));
  const now = tablesOf(await pmdScratchDoc(source));
  const held = tablesOf(doc);
  const work: { cell: Y.XmlText | Y.XmlElement; lead: string; tail: string }[] = [];
  for (const [key, mine] of grouped(held)) {
    // Tables that read alike are paired in order, so not if one came or went.
    const same = before.get(key);
    if (same?.length !== mine.length) continue;
    mine.forEach((m, n) => {
      const inFile = now[same[n]].cells;
      held[m].cells.forEach((cell, k) => {
        const other = inFile[k];
        const edges = cell && other && missing(cell, plain(other));
        if (edges) work.push({ cell, lead: edges[0], tail: edges[1] });
      });
    });
  }
  if (work.length === 0) return;
  // Tied to their text before it moves, and their offsets counted again after.
  const placeComments = () =>
    repair(doc, doc.getMap(Y_MAP_ANNOTATIONS), filePath, { skipTransact: true });
  withInternal(doc, () => {
    placeComments();
    for (const { cell, lead, tail } of work) {
      const text = cell instanceof Y.XmlText ? cell : newText(cell);
      if (tail) text.insert(text.length, tail, {});
      if (lead) text.insert(0, lead, {});
    }
    placeComments();
  });
}

/**
 * Put back what an older version left out at the edges of the table cells of a
 * restored session. Only in a table that is otherwise the one in the file: in one
 * that was edited there is no telling what the user did. Never throws, since the
 * session holds edits that are nowhere else. Once for a session: a fallback is asked
 * about in its own document, and again in the one it is copied into.
 */
export async function refillCellEdges(
  doc: Y.Doc,
  filePath: string,
  session: Pick<SessionData, "format" | "modelRevision">,
  repair: Repair,
): Promise<void> {
  if (session.format !== "pmd" || (session.modelRevision ?? 0) >= 8 || asked.has(session)) return;
  asked.add(session);
  await compare(doc, filePath, repair);
}

async function compare(doc: Y.Doc, filePath: string, repair: Repair): Promise<void> {
  // While the file is held or the parser is busy (as when many tabs come back at
  // start-up), again for as long as it is open: the next session write is stamped 8.
  const later = () =>
    void setTimeout(() => {
      const open = openAt(filePath);
      if (open) void compare(open, filePath, repair);
    }, TRY_AGAIN_MS).unref();
  // Start-up's tabs share one parse budget, and come back before the server answers.
  if (isStartupRestoreInProgress()) return later();
  try {
    if (tablesOf(doc).length === 0) return;
    const raw = await readRegularFile(filePath);
    if (raw === "changing") return later();
    if (raw === null) return;
    const source = decodePmd(raw);
    // `&nbsp;` was never lost, so a file without such a character has nothing to put back.
    if (mayHaveCellEdges(source)) await refillFrom(doc, filePath, source, repair);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code ?? "unreadable";
    if (code === "ENOENT") return;
    if (code === "PARSE_BUSY" || code === "EPERM" || code === "EBUSY") return later();
    console.error("[Tandem] A restored session's tables were not compared with the file:", code);
  }
}
