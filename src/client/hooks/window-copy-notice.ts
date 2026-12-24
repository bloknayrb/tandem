/** The notice for text or comments a restarted server never received (#2837). */
import type { TandemNotification } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils.js";
import { reopenNotice } from "../notifications/reopen-notice.js";
import type { ToastAction } from "./useNotifications.svelte.js";
import type { WindowCopyReport } from "./window-copy.js";

const count = (n: number) => (n === 1 ? "1 comment" : `${n} comments`);

function describe(report: WindowCopyReport): string {
  const { fileName, comments } = report;
  const text = report.text.kind;
  const what = text === "nothing-lost" ? `comments on ${fileName}` : `changes to ${fileName}`;
  const parts = [`Tandem restarted before it had received your latest ${what}.`];
  if (text === "backup") parts.push("They were kept in Version history.");
  if (text === "scratchpad") parts.push("They were kept in a new scratchpad.");
  if (text === "failed") parts.push("They could not be kept.");
  if (comments.added > 0) {
    parts.push(`${count(comments.added)} ${comments.added === 1 ? "was" : "were"} added back.`);
  }
  if (comments.unplaced > 0) {
    parts.push(
      `${count(comments.unplaced)} covered text that is gone, so ` +
        `${comments.unplaced === 1 ? "it has" : "they have"} no place in the document.`,
    );
  }
  if (comments.lost > 0) parts.push(`${count(comments.lost)} could not be added back.`);
  return parts.join(" ");
}

/**
 * `warning` or `error`, never `info`: both stay in the activity tray, and the
 * user may not be at the screen when the server comes back.
 */
function windowCopyNotice(
  report: WindowCopyReport,
  viewBackups: (documentId: string) => void,
  openTab: (documentId: string) => void,
): { notification: TandemNotification; action?: ToastAction } {
  const { documentId, text } = report;
  const notification: TandemNotification = {
    id: generateNotificationId(),
    // The one type whose tray row carries "View" (`resolveActivityAction`).
    type: text.kind === "backup" ? "unsaved-edits-kept" : "general-error",
    severity: text.kind === "failed" || report.comments.lost > 0 ? "error" : "warning",
    message: describe(report),
    documentId,
    ...(text.kind === "backup" ? { backupName: text.backupName } : {}),
    dedupKey: `window-copy:${report.copyId}`,
    timestamp: Date.now(),
  };
  if (text.kind === "backup") {
    return {
      notification,
      action: { label: "View", onClick: () => viewBackups(documentId) },
    };
  }
  if (text.kind === "scratchpad") {
    return {
      notification,
      action: { label: "Open", onClick: () => openTab(text.documentId) },
    };
  }
  return { notification };
}

/** Tell the user, with "Open" leading to the scratchpad for as long as it has a tab. */
export function reportWindowCopy(
  report: WindowCopyReport,
  tabs: { tabs: readonly { id: string }[]; setActiveTabId: (id: string) => void },
  push: (notification: TandemNotification, action?: ToastAction) => void,
  viewBackups: (documentId: string) => void,
): void {
  const { notification, action } = windowCopyNotice(report, viewBackups, (id) => {
    if (tabs.tabs.some((tab) => tab.id === id)) tabs.setActiveTabId(id);
    else push(reopenNotice("scratchpad-closed", id));
  });
  push(notification, action);
}
