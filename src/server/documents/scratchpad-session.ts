/**
 * Bringing scratchpads back after a restart (#2361).
 *
 * A scratchpad's session file is its only full copy, so there is no file to
 * fall back to the way a document's restore does. Three consequences:
 *
 * - Closing a scratchpad deletes its session, so a file marked `openAtSave` was
 *   open when Tandem stopped and is always reopened. The restore window applies
 *   only to unmarked files, which an older build wrote and never cleaned up:
 *   without it, up to 30 days of forgotten scratchpads would open on the first
 *   start after the update.
 * - A session that will not restore is kept (or set aside, when its state is
 *   corrupt) and counted in one startup notice, never deleted.
 * - `listSessionFilePaths` stays file-only. Recent sessions and Clear all read
 *   it too, and neither should offer or clear a scratchpad.
 */

import fs from "fs/promises";
import { scratchpadPath } from "../../shared/paths.js";
import { generateNotificationId } from "../../shared/utils.js";
import { reconcileAnnotationKeys } from "../annotations/key-identity.js";
import { isStoreReadOnly } from "../annotations/store.js";
import { SESSION_DIR } from "../platform.js";
import {
  type LoadedSession,
  loadSessionWithPath,
  quarantineSession,
  restoreYDoc,
  sessionKey,
} from "../session/manager.js";
import { addStartupNotice } from "../startup-notices.js";
import { openScratchpadAs } from "./open.js";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/**
 * The UUIDs that have a scratchpad session file. Read from the file NAMES, so
 * nothing stored inside a file decides which document it opens, and no other
 * document's session has to be read.
 */
async function listScratchpadUuids(): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(SESSION_DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[Tandem] Failed to list scratchpad sessions:", err);
    }
    return [];
  }
  return names.flatMap((name) => {
    const uuid = UUID.exec(name)?.[0];
    return uuid !== undefined && name === `${sessionKey(scratchpadPath(uuid))}.json` ? [uuid] : [];
  });
}

interface SavedScratchpad {
  uuid: string;
  loaded: LoadedSession;
}

/** A stored stamp is untrusted: anything but a finite number counts as oldest. */
function stampOf({ loaded: { session } }: SavedScratchpad): number {
  return Number.isFinite(session.lastAccessed) ? session.lastAccessed : 0;
}

async function reopen({ uuid, loaded }: SavedScratchpad): Promise<void> {
  await openScratchpadAs(uuid, async (doc) => {
    try {
      restoreYDoc(doc, loaded.session);
    } catch (err) {
      // No options: the document wordings say "Recovered … from disk".
      await quarantineSession(loaded.path);
      throw err;
    }
    reconcileAnnotationKeys(doc);
  });
}

function notice(message: string): void {
  console.error(`[Tandem] ${message}`);
  addStartupNotice({
    id: generateNotificationId(),
    type: "documents-not-reopened",
    severity: "warning",
    message,
    dedupKey: "scratchpads-not-reopened",
    timestamp: Date.now(),
  });
}

/**
 * Reopen the scratchpads that were open when Tandem last stopped, empty ones
 * included, under their old document ids. Returns how many reopened.
 *
 * `newestDocument` is the newest document session's stamp, and `windowMs` the
 * restore window, both for the unmarked files only. A scratchpad's own stamp
 * must never move the documents' window: it can be saved seconds after them.
 */
export async function restoreScratchpads(
  newestDocument: number,
  windowMs: number,
): Promise<number> {
  const uuids = await listScratchpadUuids();
  if (uuids.length === 0) return 0;

  // Another Tandem holds the store and may have these very scratchpads open.
  // Two processes writing one session would lose text or bring back a closed one.
  if (isStoreReadOnly()) {
    notice("Scratchpads weren't reopened, because another copy of Tandem is running.");
    return 0;
  }

  const saved: SavedScratchpad[] = [];
  let failed = 0;
  for (const uuid of uuids) {
    const loaded = await loadSessionWithPath(scratchpadPath(uuid));
    if (loaded) saved.push({ uuid, loaded });
    else failed++; // Unreadable (kept) or not JSON (already set aside); both logged.
  }

  const newest = Math.min(
    Date.now(),
    saved.reduce((max, s) => Math.max(max, stampOf(s)), newestDocument),
  );
  const wasOpen = saved.filter(
    (s) => s.loaded.session.openAtSave === true || newest - stampOf(s) <= windowMs,
  );
  if (wasOpen.length < saved.length) {
    console.error(
      `[Tandem] Not reopening ${saved.length - wasOpen.length} scratchpad(s) left by an older version`,
    );
  }

  // Oldest first: shutdown saves them in tab order, so this is that order.
  wasOpen.sort((a, b) => stampOf(a) - stampOf(b));
  let restored = 0;
  for (const scratchpad of wasOpen) {
    try {
      await reopen(scratchpad);
      restored++;
    } catch (err) {
      failed++;
      console.error("[Tandem] Failed to reopen scratchpad %s:", scratchpad.uuid, err);
    }
  }

  if (failed > 0) {
    notice(
      failed === 1
        ? "A scratchpad from last time could not be reopened. Its saved copy was kept."
        : `${failed} scratchpads from last time could not be reopened. Their saved copies were kept.`,
    );
  }
  return restored;
}
