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
import {
  cellsGivenUp,
  cellsPutRight,
  noteOlderForms,
  oweCells,
} from "../session/older-cells-owed.js";
import { isStartupRestoreInProgress } from "../startup-notices.js";
import type { repairClonedAnchors } from "./annotation-wiring.js";
import { openAt } from "./hidden-text-told.js";
import { mayHaveCellEdges, pmdScratchDoc } from "./pmd-older-cells.js";

const TRY_AGAIN_MS = 1000;
/** Errors that pass: a busy parser, or a file that Windows holds for a moment. */
const PASSING = new Set(["PARSE_BUSY", "EPERM", "EBUSY"]);
/** For a file that is held, a parser that is busy, and a document that is still opening. */
const TRIES = 60;
const asked = new WeakSet<object>();

/** The document to put right. Hocuspocus may put another Y.Doc in its place while a file is read. */
type Target = () => Y.Doc | undefined;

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
  texts: (string | undefined)[];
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
      const texts = rows.map((r) => r.map((c) => c && plain(c)));
      out.push({ cells: rows.flat(), texts: texts.flat(), key: JSON.stringify(texts) });
    }
  };
  visit(doc.getXmlFragment("default"));
  return out;
}

/** The tables of a file, read as now or as an older version did. */
async function tablesIn(source: string, asBefore8: boolean): Promise<TableCells[]> {
  const doc = await pmdScratchDoc(source, asBefore8);
  try {
    return tablesOf(doc);
  } finally {
    doc.destroy();
  }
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

/**
 * Refill the tables of `target()` that are as an older version read them from `source`.
 * False if there is no document to do it in.
 */
async function refillFrom(
  target: Target,
  filePath: string,
  source: string,
  repair: Repair,
): Promise<boolean> {
  // The two readings hold the same tables in the same places.
  const before = grouped(await tablesIn(source, true));
  const now = await tablesIn(source, false);
  // Asked for only here: nothing waits from now on.
  const doc = target();
  if (!doc) return false;
  const held = tablesOf(doc);
  const work: { cell: Y.XmlText | Y.XmlElement; lead: string; tail: string }[] = [];
  for (const [key, mine] of grouped(held)) {
    // Tables that read alike are paired in order, so not if one came or went.
    const same = before.get(key);
    if (same?.length !== mine.length) continue;
    mine.forEach((m, n) => {
      const inFile = now[same[n]].texts;
      held[m].cells.forEach((cell, k) => {
        const other = inFile[k];
        const edges = cell && other && missing(cell, other);
        if (edges) work.push({ cell, lead: edges[0], tail: edges[1] });
      });
    });
  }
  if (work.length === 0) return true;
  // Tied to their text before it moves, and their offsets counted again after.
  const placeComments = () =>
    repair(doc, doc.getMap(Y_MAP_ANNOTATIONS), filePath, { skipTransact: false });
  placeComments();
  withInternal(doc, () => {
    for (const { cell, lead, tail } of work) {
      const text = cell instanceof Y.XmlText ? cell : newText(cell);
      if (tail) text.insert(text.length, tail, {});
      if (lead) text.insert(0, lead, {});
    }
  });
  placeComments();
  return true;
}

/**
 * Put back what an older version left out at the edges of the table cells of a
 * restored session. Only in a table that is otherwise the one in the file: in one
 * that was edited there is no telling what the user did. Never throws, since the
 * session holds edits that are nowhere else. Once for a session: a fallback is asked
 * about in its own document, and again in the one it is copied into. And either says
 * so itself if its text was read by older rules.
 */
export async function refillCellEdges(
  doc: Y.Doc,
  filePath: string,
  session: Pick<SessionData, "format" | "modelRevision">,
  repair: Repair,
): Promise<void> {
  if (session.format !== "pmd") return;
  const revision = session.modelRevision ?? 0;
  noteOlderForms(doc, revision);
  if (revision >= 8 || asked.has(session)) return;
  asked.add(session);
  oweCells(filePath, session.modelRevision);
  await compare(() => (doc.isDestroyed ? undefined : doc), filePath, repair);
}

async function compare(
  target: Target,
  filePath: string,
  repair: Repair,
  tries = TRIES,
): Promise<void> {
  const later = (left: number) =>
    void setTimeout(
      () => void compare(() => openAt(filePath), filePath, repair, left),
      TRY_AGAIN_MS,
    ).unref();
  // Start-up's tabs share one parse budget, and come back before the server answers.
  if (isStartupRestoreInProgress()) return later(tries);
  try {
    if (await compared(target, filePath, repair)) return cellsPutRight(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code ?? "unreadable";
    if (code === "ENOENT") return cellsGivenUp(filePath);
    if (!PASSING.has(code)) {
      console.error("[Tandem] A restored session's tables were not compared with the file:", code);
      return cellsGivenUp(filePath);
    }
  }
  if (tries > 0) return later(tries - 1);
  console.error("[Tandem] A restored session's tables were not compared with the file: no answer");
  cellsGivenUp(filePath);
}

/** One try. False if another is worth it. */
async function compared(target: Target, filePath: string, repair: Repair): Promise<boolean> {
  const doc = target();
  if (!doc) return false;
  if (tablesOf(doc).length === 0) return true;
  const raw = await readRegularFile(filePath);
  if (raw === "changing") return false;
  if (raw === null) return true;
  const source = decodePmd(raw);
  // `&nbsp;` was never lost, so a file without such a character has nothing to put back.
  return !mayHaveCellEdges(source) || (await refillFrom(target, filePath, source, repair));
}
