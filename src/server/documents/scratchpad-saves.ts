/**
 * Saving scratchpad sessions within seconds of a change (#2361).
 *
 * A document's text reaches its file, so losing up to a minute of session is
 * survivable. A scratchpad's session is its only copy on the server, and the
 * restored copy replaces the browser's own, so a crash would otherwise cost
 * everything typed since the last 60-second pass.
 *
 * The timer runs only while the 60-second auto-save does: it is armed beside it
 * (`ensureAutoSave`) and stops itself on the first tick that finds it stopped,
 * so shutdown and the last tab's close need no second call.
 */

import type * as Y from "yjs";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import { isScratchpadPath } from "../../shared/paths.js";
import { isAutoSaveRunning, saveSession } from "../session/manager.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { isDirty } from "./dirty.js";
import { getOpenDocs, isStillOpenAs } from "./registry.js";

export const TICK_MS = 2_000;
/** After a save, wait this many times as long as it took, so a large scratchpad isn't rewritten nonstop. */
const REST_FACTOR = 20;
/** After a failed save. The 60-second pass retries it too, and is what tells the user. */
const RETRY_MS = 30_000;

export interface Tracked {
  changed: boolean;
  nextSaveAt: number;
}

/** Run `save` if something changed since the last one, resting after it and longer after a failure. */
export async function saveIfChanged(
  state: Tracked,
  label: string,
  save: () => Promise<void>,
): Promise<void> {
  const startedAt = Date.now();
  if (!state.changed || startedAt < state.nextSaveAt) return;
  // Cleared first: a change that lands during the save must count as new.
  state.changed = false;
  try {
    await save();
    const now = Date.now();
    state.nextSaveAt = now + (now - startedAt) * REST_FACTOR;
  } catch (err) {
    state.changed = true;
    state.nextSaveAt = Date.now() + RETRY_MS;
    console.error("[Tandem] Failed to save %s:", label, err);
  }
}

/**
 * By Y.Doc, not document id: Hocuspocus replaces the Y.Doc when a tab connects,
 * and a new one needs its own observers and counts as changed. Only the body
 * and the notes are watched, because every cursor move writes to other maps.
 */
const tracked = new WeakMap<Y.Doc, Tracked>();

function track(doc: Y.Doc): Tracked {
  const known = tracked.get(doc);
  if (known) return known;
  const state: Tracked = { changed: true, nextSaveAt: 0 };
  const onChange = () => {
    state.changed = true;
  };
  doc.getXmlFragment("default").observeDeep(onChange);
  doc.getMap(Y_MAP_ANNOTATIONS).observeDeep(onChange);
  doc.getMap(Y_MAP_ANNOTATION_REPLIES).observeDeep(onChange);
  tracked.set(doc, state);
  return state;
}

/** Save the session of every open scratchpad that changed since its last save here. */
export async function saveChangedScratchpads(): Promise<void> {
  for (const [id, { filePath, format }] of getOpenDocs()) {
    if (!isScratchpadPath(filePath)) continue;
    const doc = getOrCreateDocument(id);
    await saveIfChanged(track(doc), `scratchpad ${id}`, () =>
      saveSession(filePath, format, doc, {
        dirty: isDirty(id),
        stillOpen: () => isStillOpenAs(id, filePath),
      }),
    );
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let saving = false;

async function tick(): Promise<void> {
  if (!isAutoSaveRunning()) {
    if (timer) clearInterval(timer);
    timer = null;
    return;
  }
  if (saving) return;
  saving = true;
  try {
    await saveChangedScratchpads();
  } finally {
    saving = false;
  }
}

/** Start the timer. A no-op while it runs. */
export function ensureScratchpadSaves(): void {
  if (timer) return;
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
}
