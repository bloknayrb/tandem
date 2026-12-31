/**
 * Telling the user, once for a document, that its `.pmd` file holds hidden
 * text (SPEC 4). An open or a reload says so as it reads the file. A save
 * merges into whatever is on disk, so it may be the first to find some: what an
 * edit put in, or what another program wrote while the document held unsaved
 * edits.
 *
 * A notice reaches only the windows that are there (`pushNotification` has no
 * replay), and there may be none: at start-up, or while Claude works with the
 * browser tab closed. Such a file waits, and is read again when a window
 * connects, as it may have changed or been closed by then.
 */
import path from "node:path";
import type * as Y from "yjs";
import { isUploadPath } from "../../shared/paths.js";
import { generateNotificationId } from "../../shared/utils.js";
import { getAdapter } from "../file-io/index.js";
import { hiddenTextNotice, mayHide } from "../file-io/pmd/hidden-text.js";
import { readRegularFile } from "../file-io/regular-file.js";
import { onNextOwnWindow, ownWindowSubscriberCount, pushNotification } from "../notifications.js";
import { getDocument } from "../yjs/provider.js";
import { getOpenDocs } from "./registry.js";

const CHECK_AGAIN_MS = 5000;

const told = new WeakSet<Y.Doc>();
/** The files whose notice no window was there to show. */
const waiting = new Set<string>();

/** The file of `doc` was read or written, and holds hidden text or none: has the user yet to hear? */
export function hiddenTextIsNews(doc: Y.Doc, hidden: boolean): boolean {
  if (!hidden) told.delete(doc);
  return hidden && !told.has(doc);
}

/** The user has heard, from the answer to their own save. */
export const hiddenTextIsTold = (doc: Y.Doc): void => void told.add(doc);

/** A notice has just been pushed: the user has heard if there was a window to show it. */
export function toldInWindow(doc: Y.Doc, filePath: string): void {
  if (ownWindowSubscriberCount() > 0) told.add(doc);
  else waitForWindow(filePath);
}

/** Say so in the editor, by name: the file may not be the one on show. */
export function tellHiddenText(doc: Y.Doc, holds: "holds" | "now holds", filePath: string): void {
  pushNotification({
    id: generateNotificationId(),
    type: "annotation-error",
    severity: "warning",
    message: hiddenTextNotice(`${path.basename(filePath)} ${holds}`),
    dedupKey: `hidden-text:${path.resolve(filePath)}`,
    timestamp: Date.now(),
  });
  toldInWindow(doc, filePath);
}

/** The Y.Doc Hocuspocus puts in another's place (`onDocSwapped`) is of the same file. */
export function copyHiddenTextTold(from: Y.Doc, to: Y.Doc): void {
  if (told.has(from)) told.add(to);
}

/**
 * A document that came back from its session was not read from its file, so the
 * file is read for hidden text alone. At start-up that waits for the window:
 * the last run's tabs share one parse budget, and come back before the server
 * answers. Best effort: the document is open whatever becomes of this.
 */
export async function checkHiddenText(doc: Y.Doc, filePath: string): Promise<void> {
  if (ownWindowSubscriberCount() === 0) waitForWindow(filePath);
  else await check(doc, filePath);
}

async function check(doc: Y.Doc, filePath: string): Promise<void> {
  try {
    const source = await readRegularFile(filePath);
    if (source === "changing") return checkLater(filePath);
    if (source === null || !mayHide(source.toString("utf-8"))) return;
    const prepared = await getAdapter("pmd").parse(source);
    // Hocuspocus may have put another Y.Doc in its place meanwhile.
    const now = openAt(filePath) ?? doc;
    if (prepared.format !== "pmd" || !hiddenTextIsNews(now, prepared.hidden)) return;
    tellHiddenText(now, "holds", filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code ?? "unreadable";
    if (code === "PARSE_BUSY") return checkLater(filePath);
    console.error("[Tandem] A .pmd was not checked for hidden text:", code);
  }
}

/** While another program writes the file, or the parser is too busy, for as long as it is open. */
function checkLater(filePath: string): void {
  setTimeout(() => {
    const doc = openAt(filePath);
    if (doc) void check(doc, filePath);
  }, CHECK_AGAIN_MS).unref();
}

/** The open document of a file. */
export function openAt(filePath: string): Y.Doc | undefined {
  for (const [id, open] of getOpenDocs()) {
    if (open.filePath === filePath) return getDocument(id);
  }
  return undefined;
}

/** For the next window. An upload has no file to read again, and comes from a window. */
function waitForWindow(filePath: string): void {
  if (isUploadPath(filePath)) return;
  if (waiting.size === 0) onNextOwnWindow(() => void tellWaiting());
  waiting.add(filePath);
}

/** One file after another: a document the user opens meanwhile is not behind them all. */
async function tellWaiting(): Promise<void> {
  const files = [...waiting];
  waiting.clear();
  for (const filePath of files) {
    const doc = openAt(filePath);
    if (doc) await check(doc, filePath);
  }
}
