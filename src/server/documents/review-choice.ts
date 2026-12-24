/**
 * Saves the user's "Review the AI's direct edits" choice when it changes.
 *
 * It lives in CTRL_ROOM, whose session is otherwise written at shutdown and at
 * a few chat actions, so a crash would bring an earlier choice back.
 */

import type * as Y from "yjs";
import { Y_MAP_REVIEW_DIRECT_EDITS, Y_MAP_USER_AWARENESS } from "../../shared/constants.js";
import { saveCtrlSession } from "../session/manager.js";

/** Returns the cleanup. Installed with the other CTRL_ROOM observers, so a doc swap re-installs it. */
export function installReviewChoiceSaver(ctrlDoc: Y.Doc): () => void {
  const awareness = ctrlDoc.getMap(Y_MAP_USER_AWARENESS);
  const onChange = (event: Y.YMapEvent<unknown>): void => {
    if (!event.keysChanged.has(Y_MAP_REVIEW_DIRECT_EDITS)) return;
    saveCtrlSession(ctrlDoc).catch((err: unknown) => {
      console.error("[Tandem] Could not save the review setting:", err);
    });
  };
  awareness.observe(onChange);
  return () => awareness.unobserve(onChange);
}
