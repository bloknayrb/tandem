/**
 * The annotation store's failure notice, split out of `store.ts` (#2623, the
 * file-size ratchet). The caller owns the per-doc failure state; this module
 * only throttles transient notices against its `lastNotifiedAt` and emits.
 */

import * as crypto from "node:crypto";
import path from "node:path";
import { pushNotification } from "../notifications.js";

/** Transient notices for one doc are throttled to one per this window. */
const NOTIFY_THROTTLE_MS = 60_000;

export function notifyFailure(
  state: { lastNotifiedAt: number },
  docHash: string,
  filePath: string,
  err: unknown,
  kind: "transient" | "persistent",
): void {
  const now = Date.now();
  if (kind === "transient" && now - state.lastNotifiedAt < NOTIFY_THROTTLE_MS) {
    return; // Throttled
  }
  state.lastNotifiedAt = now;

  const fileName = path.basename(filePath) || docHash;
  // cr-4 (#1816 follow-up): this producer shares `type: "save-error"` with
  // document-service.ts's save/save-as/rename notifications, which the
  // client's `formatActivityMessage` (activityCenter.ts) renders by folding
  // `errorCode` back into `message` as a "(CODE)" suffix. `message` here
  // used to embed the RAW `err.message` too — Node's fs errors both name
  // the code AND the absolute path ("EACCES: permission denied, open
  // '/Users/…/x.md.annotations.json'") — so the tray/toast doubled the code
  // and leaked the exact path #1816 went to some trouble to remove
  // elsewhere. Keep `message` generic, the same shape document-service.ts's
  // producers use, and let `errorCode` (still set below) carry the one
  // technical detail through the shared formatter.
  const message =
    kind === "persistent"
      ? `Annotation saving disabled for ${fileName}; restart Tandem to retry.`
      : `Failed to save annotations for ${fileName}.`;

  try {
    pushNotification({
      id: crypto.randomUUID(),
      type: "save-error",
      severity: "error",
      message,
      dedupKey: `annotation-store:${docHash}:${kind}`,
      timestamp: now,
      errorCode: (err as NodeJS.ErrnoException)?.code,
    });
  } catch (notifyErr) {
    console.error("[ANNOTATION-STORE] pushNotification threw:", notifyErr);
  }

  // Mirror the RAW error (path + code intact) to stderr for power users
  // debugging without the UI — the scrub above only affects what reaches
  // the client-facing notification. `message` carries the user-named file
  // basename, so it goes in as a `%s` argument, never as the format string
  // itself (CodeQL js/tainted-format-string; same shape as document-service).
  console.error("[ANNOTATION-STORE] %s", message, err);
}
