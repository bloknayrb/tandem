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
import type * as Y from "yjs";
import { scratchpadPath } from "../../shared/paths.js";
import { generateNotificationId } from "../../shared/utils.js";
import { reconcileAnnotationKeys } from "../annotations/key-identity.js";
import { isStoreReadOnly } from "../annotations/store.js";
import { SESSION_DIR } from "../platform.js";
import {
  decodeSessionToScratchDoc,
  type LoadedSession,
  loadSessionWithPath,
  quarantineSession,
  restoreYDoc,
  sessionKey,
} from "../session/manager.js";
import { addStartupNotice } from "../startup-notices.js";
import { MAX_DOCUMENT_STATE_BYTES } from "../yjs/provider.js";
import { cloneFallbackIntoDoc, openScratchpadAs } from "./open.js";
import { sessionStateBytes } from "./open-state-cap.js";
import { orderDocuments } from "./registry.js";
import { inTabOrder, type PreviousTabs } from "./tab-order.js";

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

/**
 * Put the saved state into `doc`. State over the sync limit is mostly editing
 * history, and there is no file to open instead, so only its content, notes
 * and replies are carried over; if those alone are too big, the open refuses.
 */
function restoreInto(doc: Y.Doc, { uuid, loaded: { session } }: SavedScratchpad): void {
  if (sessionStateBytes(session) <= MAX_DOCUMENT_STATE_BYTES) return restoreYDoc(doc, session);
  const full = decodeSessionToScratchDoc(session);
  cloneFallbackIntoDoc(doc, full, scratchpadPath(uuid));
  full.destroy();
}

async function reopen(saved: SavedScratchpad): Promise<void> {
  await openScratchpadAs(saved.uuid, async (doc) => {
    try {
      restoreInto(doc, saved);
    } catch (err) {
      // No options: the document wordings say "Recovered … from disk".
      await quarantineSession(saved.loaded.path);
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
  previousTabs: PreviousTabs | null = null,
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

  // The last run's tab order, like the documents before them; oldest-saved first
  // where that run's list is missing.
  wasOpen.sort((a, b) => stampOf(b) - stampOf(a));
  const ordered = inTabOrder(
    wasOpen.map((s) => ({ ...s, filePath: scratchpadPath(s.uuid) })),
    previousTabs,
  );
  let restored = 0;
  for (const scratchpad of ordered) {
    try {
      await reopen(scratchpad);
      restored++;
    } catch (err) {
      failed++;
      console.error("[Tandem] Failed to reopen scratchpad %s:", scratchpad.uuid, err);
    }
  }

  // They opened after the files, so the tabs are put back in the last run's order.
  if (restored > 0 && previousTabs) orderDocuments(previousTabs.paths);

  if (failed > 0) {
    notice(
      failed === 1
        ? "A scratchpad from last time could not be reopened. Its saved data is still in Tandem's sessions folder."
        : `${failed} scratchpads from last time could not be reopened. Their saved data is still in Tandem's sessions folder.`,
    );
  }
  return restored;
}
