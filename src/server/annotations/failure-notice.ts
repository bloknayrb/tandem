/**
 * The annotation store's per-doc write-failure state and its notices, split
 * out of `store.ts` (#2623, the file-size ratchet): the transient toast, its
 * throttle, the disable after N consecutive failures and the one-shot
 * persistent notice.
 */

import * as crypto from "node:crypto";
import path from "node:path";
import { pushNotification } from "../notifications.js";

/** Consecutive failures after which a doc's writes are off until restart. */
const DISABLE_AFTER_FAILURES = 3;

/**
 * Per-doc failure bookkeeping. Consolidated into a single map so the
 * "transient toast / throttle / disable after N failures / persistent
 * one-shot notice" state machine is legible in one place.
 *
 * Lifecycle asymmetry (see `closeStore`): `count` and `lastNotifiedAt` are
 * transient — safe to clear on doc close so reopening gets a clean slate.
 * `disabled` and `persistentNotified` MUST survive doc close: they encode
 * "writes are off for this install until restart" UX, and clearing them on
 * close would let a disabled doc re-arm its first-failure toast on every
 * reopen.
 */
export interface DocFailureState {
  count: number;
  lastNotifiedAt: number;
  disabled: boolean;
  persistentNotified: boolean;
}
export const failureState = new Map<string, DocFailureState>();

export function getOrInitFailureState(docHash: string): DocFailureState {
  let state = failureState.get(docHash);
  if (!state) {
    state = { count: 0, lastNotifiedAt: 0, disabled: false, persistentNotified: false };
    failureState.set(docHash, state);
  }
  return state;
}

/**
 * Bump the per-doc failure counter and emit the appropriate notification.
 * After `DISABLE_AFTER_FAILURES` consecutive failures, the doc is flagged
 * `disabled` and a one-shot persistent notice fires (throttle bypassed);
 * otherwise a throttled transient notice fires. Called from both the debounce
 * timer in `scheduleWrite` and the synchronous flush path in `flushOne`.
 */
export function recordFailure(docHash: string, filePath: string, err: unknown): void {
  const state = getOrInitFailureState(docHash);
  state.count += 1;
  if (state.count >= DISABLE_AFTER_FAILURES) {
    state.disabled = true;
    if (!state.persistentNotified) {
      state.persistentNotified = true;
      // Bypass throttle — persistent notice is a one-shot.
      state.lastNotifiedAt = 0;
      notifyFailure(state, docHash, filePath, err, "persistent");
    }
  } else {
    notifyFailure(state, docHash, filePath, err, "transient");
  }
}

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
