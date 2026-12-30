/**
 * Whether the user was told that a document's `.pmd` file holds hidden text
 * (SPEC 4). An open or a reload says so as it reads the file. A save merges
 * into whatever is on disk, so it may be the first to find some: what an edit
 * put in, or what another program wrote while the document held unsaved edits.
 */
import type * as Y from "yjs";

const told = new WeakSet<Y.Doc>();

/**
 * The file of `doc` was read or written, and holds hidden text or none: is
 * that news to the user? `heard`: this read or write tells the user, if it is.
 */
export function hiddenTextIsNews(doc: Y.Doc, hidden: boolean, heard = true): boolean {
  if (!hidden) {
    told.delete(doc);
    return false;
  }
  const news = !told.has(doc);
  if (heard) told.add(doc);
  return news;
}
