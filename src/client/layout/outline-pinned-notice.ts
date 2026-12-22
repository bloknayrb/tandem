import type { TandemNotification } from "../../shared/types";
import { generateNotificationId } from "../../shared/utils";

/** Why the outline shortcut and menu item do nothing in the Console theme. */
export function outlinePinnedNotice(): TandemNotification {
  return {
    id: generateNotificationId(),
    type: "general-error",
    severity: "info",
    message: "The outline stays open in the Console theme.",
    dedupKey: "outline-pinned",
    timestamp: Date.now(),
  };
}
