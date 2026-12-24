/**
 * The saved chat keeps the newest 200 messages (#2631: raising that limit to
 * 200,000 left every suite green). The limit is on the saved file only: the
 * open document keeps its rows until the save has landed.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { SESSION_DIR } from "../../src/server/platform.js";
import {
  loadCtrlSession,
  restoreCtrlDoc,
  saveCtrlSession,
} from "../../src/server/session/manager.js";
import { CTRL_ROOM, Y_MAP_CHAT } from "../../src/shared/constants.js";

const KEPT = 200;

afterEach(async () => {
  await fs.rm(path.join(SESSION_DIR, `${encodeURIComponent(CTRL_ROOM)}.json`), { force: true });
});

/** Rows `m000`.. in time order, inserted newest first so map order cannot stand in for age. */
function chatOf(count: number): Y.Doc {
  const doc = new Y.Doc();
  const chat = doc.getMap(Y_MAP_CHAT);
  for (let i = count - 1; i >= 0; i--) {
    const id = `m${String(i).padStart(3, "0")}`;
    chat.set(id, { id, author: "user", text: `message ${i}`, timestamp: 1_000 + i, read: true });
  }
  return doc;
}

async function savedIds(live: Y.Doc): Promise<string[]> {
  await saveCtrlSession(live);
  const saved = await loadCtrlSession();
  if (saved === null) throw new Error("the chat was not saved");
  const restored = new Y.Doc();
  restoreCtrlDoc(restored, saved);
  return [...restored.getMap(Y_MAP_CHAT).keys()].sort();
}

it("saves the newest 200 messages and leaves the open chat whole", async () => {
  const live = chatOf(KEPT + 3);
  const all = [...live.getMap(Y_MAP_CHAT).keys()].sort();
  expect(await savedIds(live)).toEqual(all.slice(3));
  expect(live.getMap(Y_MAP_CHAT).size).toBe(KEPT + 3);
});

it("drops nothing at exactly 200", async () => {
  expect(await savedIds(chatOf(KEPT))).toHaveLength(KEPT);
});
