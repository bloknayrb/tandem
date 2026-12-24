import { acpStoppedText } from "../../shared/acp/stopped-text.js";
import type { TandemNotification } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils.js";
import { pushNotification } from "../notifications.js";
import type { AcpNotice } from "./wake.js";

/** What the user is told about the managed agent. Fixed sentences: nothing the
 *  agent wrote (an error, a tool's name) ever reaches one. */

function textFor(notice: AcpNotice): string {
  switch (notice.kind) {
    case "no-answer":
      return "OpenCode finished without answering in Tandem.";
    case "stopped":
      return `${acpStoppedText(notice.failure.code)}${notice.changed ? " It had already made changes." : ""}`;
    case "turn-failed": {
      const what =
        notice.reason === "timed-out"
          ? "OpenCode stopped responding while it was working. Its model provider may be slow or over its usage limit."
          : "OpenCode ran into a problem while it was working.";
      return notice.changed
        ? `${what} It had already made changes, so Tandem did not start it over.`
        : `${what} Tandem tried twice.`;
    }
  }
}

export function pushAcpNotice(notice: AcpNotice): void {
  const notification: TandemNotification = {
    id: generateNotificationId(),
    type: "launcher",
    severity: "warning",
    message: textFor(notice),
    dedupKey: `acp:${notice.kind}:${notice.kind === "stopped" ? notice.failure.code : ""}`,
    timestamp: Date.now(),
  };
  pushNotification(notification);
}
