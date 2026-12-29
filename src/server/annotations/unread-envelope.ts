/**
 * Documents that are open without the comments their annotation file holds.
 *
 * A snapshot replaces the whole file, so a document that lacks its file's rows
 * must never write one: the first new comment would delete every old one. When
 * the file can't be read or merged, `wireAnnotationStore` therefore leaves the
 * document without a store and notes it here, until a later open or reload of
 * the document reads the file after all.
 */

const unread = new Set<string>();

export function noteEnvelopeUnread(docHash: string, isUnread: boolean): void {
  if (isUnread) unread.add(docHash);
  else unread.delete(docHash);
}

/** Is this document's file one whose comments are not in the document? */
export function isEnvelopeUnread(docHash: string): boolean {
  return unread.has(docHash);
}

export function resetUnreadForTesting(): void {
  unread.clear();
}
