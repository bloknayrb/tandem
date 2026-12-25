/**
 * What a crash would otherwise cost beyond the text: which files were open,
 * which one was in front, the chat, and whether the user was in Solo.
 *
 * All of them live in the `CTRL_ROOM` session, which used to be written only at a
 * clean shutdown, and a file opened since the last 60-second pass had no
 * session at all, so its tab did not come back. Both are now written within a
 * couple of seconds.
 *
 * Its own timer, not the auto-save's, because that one stops with the last tab
 * and chat works with no document open.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type * as Y from "yjs";
import {
  CTRL_ROOM,
  Y_MAP_CHAT,
  Y_MAP_DOCUMENT_META,
  Y_MAP_MODE,
  Y_MAP_USER_AWARENESS,
} from "../../shared/constants.js";
import { isUploadPath } from "../../shared/paths.js";
import { isStoreReadOnly } from "../annotations/store.js";
import { SESSION_DIR } from "../platform.js";
import { saveCtrlSession } from "../session/manager.js";
import { isShuttingDown } from "../shutdown-state.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { saveDocumentSession } from "./autosave.js";
import { getOpenDocs, publishedRoomIds } from "./registry.js";
import { saveIfChanged, TICK_MS, type Tracked } from "./scratchpad-saves.js";

/**
 * How long a file must have been open before its first session. A file whose
 * content crashes the server does so at once, and must not reopen at every start.
 */
const SETTLE_MS = 5_000;

/** By Y.Doc: Hocuspocus replaces it when a tab connects, and a new one counts as changed. */
const control = new WeakMap<Y.Doc, Tracked>();
const documents = new WeakMap<Y.Doc, Tracked & { filePath: string }>();

function trackControl(doc: Y.Doc): Tracked {
  const known = control.get(doc);
  if (known) return known;
  const state: Tracked = { changed: true, nextSaveAt: 0 };
  const onChange = () => {
    state.changed = true;
  };
  doc.getMap(Y_MAP_DOCUMENT_META).observeDeep(onChange);
  doc.getMap(Y_MAP_CHAT).observeDeep(onChange);
  // The mode only: the map also holds the selection, which changes all the time.
  // Unsaved, a switch to Solo just before a crash came back as Tandem.
  doc.getMap(Y_MAP_USER_AWARENESS).observe((event) => {
    if (event.keysChanged.has(Y_MAP_MODE)) onChange();
  });
  control.set(doc, state);
  return state;
}

/** Changed once per path: what the user types after that is the 60-second pass's. */
function trackDocument(doc: Y.Doc, filePath: string): Tracked {
  const known = documents.get(doc);
  if (known?.filePath === filePath) return known;
  const state = { changed: true, nextSaveAt: Date.now() + SETTLE_MS, filePath };
  documents.set(doc, state);
  return state;
}

/** Write the first session of each newly opened file, then the tab list, chat and mode if they changed. */
export async function saveForCrash(): Promise<void> {
  // A second Tandem beside the one that holds the store must not write its files.
  if (isStoreReadOnly()) return;
  // Shutdown writes its own last sessions, in its own order.
  if (isShuttingDown()) return;
  // Published documents only: one still being opened has no content yet, and a
  // session of it would replace the file's text on the next start.
  const ready = new Set(publishedRoomIds());
  for (const [id, state] of getOpenDocs()) {
    if (!ready.has(id) || isUploadPath(state.filePath)) continue;
    const tracked = trackDocument(getOrCreateDocument(id), state.filePath);
    await saveIfChanged(tracked, `the session of ${id}`, () => saveDocumentSession(id, state));
  }
  if (keepUnreadControl) return;
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  await saveIfChanged(trackControl(ctrl), "the open tabs, chat and mode", () =>
    saveCtrlSession(ctrl),
  );
}

/** The last run's tabs and chat are still on disk, unread: a save would replace them. */
let keepUnreadControl = false;

/** Told whether startup read the last run's tabs and chat. No file at all is a first run. */
export async function noteControlRestore(restored: boolean): Promise<void> {
  const file = path.join(SESSION_DIR, `${encodeURIComponent(CTRL_ROOM)}.json`);
  keepUnreadControl =
    !restored &&
    (await fs.stat(file).then(
      () => true,
      (err: NodeJS.ErrnoException) => err.code !== "ENOENT",
    ));
}

let saving = false;

/**
 * Start the timer. Only once startup has restored the last run's tabs and chat:
 * before that, a save would replace them with an empty or half-restored list.
 */
export async function startCrashSaves(restored: boolean): Promise<void> {
  await noteControlRestore(restored);
  const timer = setInterval(() => {
    if (saving) return;
    saving = true;
    void saveForCrash().finally(() => {
      saving = false;
    });
  }, TICK_MS);
  timer.unref();
}
