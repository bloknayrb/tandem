import { saveSession } from "../session/manager.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { readPendingConflict } from "./conflict.js";
import { isDirty } from "./dirty.js";
import { isStillOpenAs, type OpenDoc } from "./registry.js";

/** Write one open document's session, with what a reopen needs to know about its unsaved state. */
export async function saveDocumentSession(
  docId: string,
  { filePath, format }: Pick<OpenDoc, "filePath" | "format">,
  opts?: { skipIfUnchanged?: boolean },
): Promise<void> {
  const doc = getOrCreateDocument(docId);
  await saveSession(filePath, format, doc, {
    dirty: isDirty(docId),
    conflict: readPendingConflict(doc),
    stillOpen: () => isStillOpenAs(docId, filePath),
    ...opts,
  });
}
