/** The review option is saved when it changes, and only then. */

import { beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";

const saveCtrlSession = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("../../src/server/session/manager.js", () => ({ saveCtrlSession }));

import { installReviewChoiceSaver } from "../../src/server/documents/review-choice.js";
import {
  Y_MAP_DWELL_MS,
  Y_MAP_REVIEW_DIRECT_EDITS,
  Y_MAP_USER_AWARENESS,
} from "../../src/shared/constants.js";
import { withBrowser } from "../../src/shared/origins.js";

beforeEach(() => saveCtrlSession.mockClear());

function room() {
  const doc = new Y.Doc();
  const uninstall = installReviewChoiceSaver(doc);
  const set = (key: string, value: unknown) =>
    withBrowser(doc, () => doc.getMap(Y_MAP_USER_AWARENESS).set(key, value));
  return { doc, uninstall, set };
}

it("saves the control room when the choice changes, and for nothing else there", () => {
  const { doc, uninstall, set } = room();
  set(Y_MAP_DWELL_MS, 500);
  expect(saveCtrlSession).not.toHaveBeenCalled();
  set(Y_MAP_REVIEW_DIRECT_EDITS, true);
  expect(saveCtrlSession.mock.calls).toEqual([[doc]]);
  uninstall();
  set(Y_MAP_REVIEW_DIRECT_EDITS, false);
  expect(saveCtrlSession).toHaveBeenCalledTimes(1);
});

it("logs a failed save instead of throwing into the user's write", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  saveCtrlSession.mockRejectedValueOnce(new Error("disk full"));
  const { set } = room();
  set(Y_MAP_REVIEW_DIRECT_EDITS, true);
  await vi.waitFor(() => expect(log).toHaveBeenCalled());
  log.mockRestore();
});
