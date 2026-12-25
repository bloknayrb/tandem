import path from "path";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import { generateNotificationId } from "../../shared/utils.js";
import { pushNotification } from "../notifications.js";

const warned = new Set<string>();

/**
 * Tell the user when a save leaves a file larger than Tandem opens: it grew
 * while open, and once its tab closes it stays closed. Once per file per run,
 * and again only if it went back under the limit in between.
 */
export function warnIfTooLargeToReopen(filePath: string, content: string): void {
  if (Buffer.byteLength(content) <= MAX_FILE_SIZE) {
    warned.delete(filePath);
    return;
  }
  if (warned.has(filePath)) return;
  warned.add(filePath);
  pushNotification({
    id: generateNotificationId(),
    type: "general-error",
    severity: "warning",
    message:
      `${path.basename(filePath)} was saved, but it is now over the ${MAX_FILE_SIZE / (1024 * 1024)} MB ` +
      "Tandem can open. Split it into smaller files before you close its tab, or Tandem will not " +
      "open it again.",
    dedupKey: `file-too-large-to-reopen:${filePath}`,
    timestamp: Date.now(),
  });
}
