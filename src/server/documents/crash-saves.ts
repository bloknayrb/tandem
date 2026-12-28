/**
 * What a crash would otherwise cost beyond the text: which files were open,
 * which one was in front, the chat, and whether the user was in Solo.
 *
 * All of them live in the `CTRL_ROOM` session, which used to be written only at a
 * clean shutdown, and a file opened since the last 60-second pass had no
 * session at all, so its tab did not come back. Both are now written right after
 * the tab list changes, and otherwise within a couple of seconds.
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
  Y_MAP_OPEN_DOCUMENTS,
  Y_MAP_USER_AWARENESS,
} from "../../shared/constants.js";
import { isUploadPath } from "../../shared/paths.js";
import { isStoreReadOnly } from "../annotations/store.js";
import { SESSION_DIR } from "../platform.js";
import { saveCtrlSession, sessionNamesNewestFirst } from "../session/manager.js";
import { isShuttingDown } from "../shutdown-state.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { mayHaveSession, saveDocumentSession } from "./autosave.js";
import { retryUnwritten, SETTLE_MS, startRecording } from "./just-opened.js";
import { getOpenDocs, isStillOpenAs, type OpenDoc, publishedRoomIds } from "./registry.js";
import { saveIfChanged, TICK_MS, type Tracked } from "./scratchpad-saves.js";

/** By Y.Doc: Hocuspocus replaces it when a tab connects, and a new one counts as changed. */
const control = new WeakMap<Y.Doc, Tracked>();
const documents = new WeakMap<Y.Doc, TrackedFile>();

interface TrackedFile extends Tracked {
  filePath: string;
  /** When a first session may next be written; it is, whenever the file has none. */
  firstAt: number;
}

const openIds = (doc: Y.Doc): string => {
  const list = doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_OPEN_DOCUMENTS);
  return Array.isArray(list) ? list.map((entry) => entry?.id).join() : "";
};

/** Also told of a `CTRL_ROOM` that Hocuspocus swaps in, whose next new tab must be saved right away too. */
export function trackControl(doc: Y.Doc): Tracked {
  const known = control.get(doc);
  if (known) return known;
  const state: Tracked = { changed: true, nextSaveAt: 0 };
  const onChange = () => {
    state.changed = true;
  };
  let ids = openIds(doc);
  doc.getMap(Y_MAP_DOCUMENT_META).observeDeep(() => {
    onChange();
    // Not for a switch between tabs, which the next tick writes.
    const now = openIds(doc);
    if (now !== ids) saveSoon?.();
    ids = now;
  });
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
function trackDocument(doc: Y.Doc, filePath: string): TrackedFile {
  const known = documents.get(doc);
  if (known?.filePath === filePath) return known;
  const state = {
    changed: true,
    nextSaveAt: Date.now() + SETTLE_MS,
    filePath,
    firstAt: 0,
  };
  documents.set(doc, state);
  return state;
}

const isMissing = (file: string): Promise<boolean> =>
  fs.stat(file).then(
    () => false,
    (err: NodeJS.ErrnoException) => err.code === "ENOENT",
  );

/**
 * Write a session for a file that has none: just opened, or its session was
 * deleted under it (a forced reload, "Clear all").
 */
async function saveFirst(id: string, state: OpenDoc, tracked: TrackedFile): Promise<void> {
  const { filePath } = state;
  if ((await sessionNamesNewestFirst(filePath)).length > 0) return;
  // A rename moves the file and its session before the open document's path.
  if (await isMissing(filePath)) return;
  if (!isStillOpenAs(id, filePath) || !mayHaveSession(id, state)) return;
  const first: Tracked = { changed: true, nextSaveAt: tracked.firstAt };
  await saveIfChanged(first, `the first session of ${id}`, async () => {
    await saveDocumentSession(id, state);
    tracked.changed = false;
  });
  tracked.firstAt = first.nextSaveAt;
}

/** Write the first session of each newly opened file, then the tab list, chat and mode if they changed. */
export async function saveForCrash(): Promise<void> {
  // A second Tandem beside the one that holds the store must not write its files.
  if (isStoreReadOnly()) return;
  // Shutdown writes its own last sessions, in its own order.
  if (isShuttingDown()) return;
  retryUnwritten();
  // Published documents only: one still being opened may have no content yet, and
  // a session of it would replace the file's text on the next start.
  const ready = new Set(publishedRoomIds());
  let held = false;
  for (const [id, state] of getOpenDocs()) {
    if (!ready.has(id) || isUploadPath(state.filePath)) continue;
    const tracked = trackDocument(getOrCreateDocument(id), state.filePath);
    await saveFirst(id, state, tracked);
    if (!mayHaveSession(id, state)) {
      held = true;
      continue;
    }
    await saveIfChanged(tracked, `the session of ${id}`, () => saveDocumentSession(id, state));
  }
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  // Tracked even when it isn't saved: a new tab is what calls for a pass right away.
  const tracked = trackControl(ctrl);
  // The tab list reopens a file too, where an older session of it is on disk.
  if (keepUnreadControl || held) return;
  await saveIfChanged(tracked, "the open tabs, chat and mode", () => saveCtrlSession(ctrl));
}

/** The last run's tabs and chat are still on disk, unread: a save would replace them. */
let keepUnreadControl = false;

/** Told whether startup read the last run's tabs and chat. No file at all is a first run. */
export async function noteControlRestore(restored: boolean): Promise<void> {
  const file = path.join(SESSION_DIR, `${encodeURIComponent(CTRL_ROOM)}.json`);
  keepUnreadControl = !restored && !(await isMissing(file));
}

let saving = false;
/** Set once the timer runs: a pass now, for a tab list that just changed. */
let saveSoon: (() => void) | null = null;
/** Lets one gesture's writes to several rooms finish first. */
const SOON_MS = 50;

/**
 * Start the timer. Only once startup has restored the last run's tabs and chat:
 * before that, a save would replace them with an empty or half-restored list.
 * Returns a stop, which only the tests need.
 */
export async function startCrashSaves(restored: boolean): Promise<() => void> {
  await noteControlRestore(restored);
  startRecording();
  trackControl(getOrCreateDocument(CTRL_ROOM));
  let soon: NodeJS.Timeout | null = null;
  const pass = () => {
    if (saving) return;
    saving = true;
    void saveForCrash().finally(() => {
      saving = false;
    });
  };
  saveSoon = () => {
    soon ??= setTimeout(() => {
      soon = null;
      // A pass already running may be past the new tab: come back after it.
      if (saving) saveSoon?.();
      else pass();
    }, SOON_MS).unref();
  };
  const timer = setInterval(pass, TICK_MS).unref();
  return () => {
    clearInterval(timer);
    if (soon) clearTimeout(soon);
    saveSoon = null;
  };
}
