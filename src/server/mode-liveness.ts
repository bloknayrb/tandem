import type * as Y from "yjs";
import { Y_MAP_MODE_LIVE, Y_MAP_USER_AWARENESS } from "../shared/constants.js";
import { withInternal } from "../shared/origins.js";

/**
 * #1899: whether CTRL_ROOM's mode was written by a window during THIS server run.
 *
 * Every window writes `Y_MAP_MODE_LIVE: true` in the same transaction as its
 * `Y_MAP_MODE` broadcast. The restored CTRL session carries the previous run's
 * `true` along with its mode, so restore drops it here, before the WS port is
 * bound (`restoreCtrlSession` runs ahead of `startHocuspocus`). A window that
 * syncs and finds `true` knows another live window set the mode, and adopts it
 * rather than broadcasting its own stored mode over it. Without that, the window
 * that reconnected LAST after a restart (often a background tab) set the mode
 * for every window. This moves that power to the window that reconnects FIRST;
 * it does not remove it. A window reconnecting first still writes its stored
 * mode, which differs from the others only if it missed a change while it was
 * disconnected (a live window persists every adopted mode to its storage).
 *
 * "Live" means written during this server run, not "a window is connected now":
 * a window that opens after every other has closed still adopts what they left
 * (the app's mode has not changed since). The user guide says so.
 *
 * Absent means "no live window has written": the room holds a restored value or
 * none, and a syncing window writes its own stored mode exactly as #1621 does.
 * Only the server ever deletes the key; only the hook ever sets it, and only to
 * `true`. A client cannot forge more than "adopt this room's value", which any
 * client could already cause by writing the mode itself.
 */
export function dropRestoredModeLiveness(ctrlDoc: Y.Doc): void {
  const awareness = ctrlDoc.getMap(Y_MAP_USER_AWARENESS);
  if (!awareness.has(Y_MAP_MODE_LIVE)) return;
  withInternal(ctrlDoc, () => awareness.delete(Y_MAP_MODE_LIVE));
}
