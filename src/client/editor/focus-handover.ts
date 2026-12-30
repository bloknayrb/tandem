/**
 * The focus, from a control that is about to go (the rename field, the "Make
 * editable" button, Save As) to the editor of its document. The editor learns of
 * the change only by the tab being replaced, and Claude or another window can
 * cause that too: then the focus is not the editor's to take.
 */
let handedTo: string | null = null;

/** For the next replacement of this document's tab only. `null` takes it back. */
export function handFocusToEditor(documentId: string | null): void {
  handedTo = documentId;
}

export function takeHandedFocus(documentId: string): boolean {
  if (handedTo !== documentId) return false;
  handedTo = null;
  return true;
}
