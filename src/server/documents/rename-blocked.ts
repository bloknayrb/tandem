/** What keeps an open document from being renamed for the moment. */
import { isEnvelopeUnread } from "../annotations/unread-envelope.js";

export interface RenameBlocked {
  status: "error";
  reason: string;
  errorCode: string;
}

/** `saving`: a save holds the lock a rename shares. `hash`: of the path it has now. */
export function renameBlocked(saving: boolean, hash: string): RenameBlocked | undefined {
  if (saving) {
    return {
      status: "error",
      reason: "A save is in progress; try again.",
      errorCode: "RENAME_IN_PROGRESS",
    };
  }
  // Its comments would stay under the old name, where nothing looks for them.
  if (isEnvelopeUnread(hash)) {
    return {
      status: "error",
      reason:
        "Tandem couldn't read this document's saved comments, and renaming it now would lose them. Close it, open it again, and then rename it.",
      errorCode: "COMMENTS_UNREAD",
    };
  }
  return undefined;
}
