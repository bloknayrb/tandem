import path from "node:path";
import type * as Y from "yjs";
import { TUTORIAL_ANNOTATION_PREFIX, Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import { isDetached } from "../../shared/detached.js";
import type { Annotation } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils.js";
import { pushNotification } from "../notifications.js";
import type { ReloadRemap } from "./reload-remap.js";

/** The records as they were before their file's text changed. */
export type RemappedRecords = Pick<ReloadRemap, "entries" | "filePath">;

const isOpenAndDetached = (ann: Annotation | undefined): boolean =>
  ann?.status === "pending" && isDetached(ann);

/**
 * Tell the editor how many annotations a reload, or a reopened file, took the text away from. Call it
 * once the reload has settled, after any envelope merge. A count only: private
 * notes are in it. Not counted: the tutorial's own, which are put back, and a
 * file's comments, which a sync places again. Not for a source view commit,
 * which is the user's own edit.
 */
export function notifyDetached(id: string, doc: Y.Doc, remap: RemappedRecords | undefined): void {
  if (!remap) return;
  const map = doc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  let count = 0;
  for (const [key, before] of remap.entries) {
    if (key.startsWith(TUTORIAL_ANNOTATION_PREFIX) || before.ann.author === "import") continue;
    if (!isDetached(before.ann) && isOpenAndDetached(map.get(key))) count++;
  }
  if (count === 0) return;
  const [were, cards] =
    count === 1 ? ["annotation was", "Its card"] : ["annotations were", "Their cards"];
  const noticeId = generateNotificationId();
  pushNotification({
    id: noticeId,
    type: "file-reloaded",
    severity: "warning",
    message:
      `${count} ${were} on text that changed in ${path.basename(remap.filePath.replace(/\\/g, "/"))}. ` +
      `${cards} still ${count === 1 ? "shows" : "show"} the old text.`,
    documentId: id,
    // One of its own: a repeat count beside this message would read as annotations.
    dedupKey: `detached:${noticeId}`,
    timestamp: Date.now(),
  });
}
