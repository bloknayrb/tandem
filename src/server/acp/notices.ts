import { ACP_AGENT_NAMES, type AcpAgentKind } from "../../shared/acp/contract.js";
import { acpStoppedText } from "../../shared/acp/stopped-text.js";
import type { TandemNotification } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils.js";
import { pushNotification } from "../notifications.js";
import type { AcpNotice } from "./wake.js";

/** What the user is told about the managed agent. Fixed sentences: nothing the
 *  agent wrote (an error, a tool's name) ever reaches one. */

function textFor(notice: AcpNotice, agent: AcpAgentKind): string {
  const name = ACP_AGENT_NAMES[agent];
  switch (notice.kind) {
    case "no-answer":
      return `${name} finished without answering in Tandem.`;
    case "stopped":
      return `${acpStoppedText(notice.failure.code, agent)}${notice.changed ? " It had already made changes." : ""}`;
    case "turn-failed": {
      const what =
        notice.reason === "timed-out"
          ? `${name} stopped responding while it was working. Its model provider may be slow or over its usage limit.`
          : `${name} ran into a problem while it was working.`;
      return notice.changed
        ? `${what} It had already made changes, so Tandem did not start it over.`
        : `${what} Tandem tried twice.`;
    }
  }
}

export function pushAcpNotice(notice: AcpNotice, agent: AcpAgentKind): void {
  const notification: TandemNotification = {
    id: generateNotificationId(),
    type: "launcher",
    severity: "warning",
    message: textFor(notice, agent),
    dedupKey: `acp:${agent}:${notice.kind}:${notice.kind === "stopped" ? notice.failure.code : ""}`,
    timestamp: Date.now(),
  };
  pushNotification(notification);
}
