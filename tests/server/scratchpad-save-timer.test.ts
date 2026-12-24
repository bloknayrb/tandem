import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** #2361: when the scratchpad timer runs. What a tick saves is `scratchpad-restore.test.ts`'s. */

const state = vi.hoisted(() => ({
  autoSave: true,
  saves: [] as string[],
  block: null as null | Promise<void>,
}));

vi.mock(import("../../src/server/session/manager.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  isAutoSaveRunning: () => state.autoSave,
  startAutoSave: () => {
    state.autoSave = true;
  },
  saveSession: vi.fn(async (filePath: string) => {
    state.saves.push(filePath);
    if (state.block) await state.block;
  }),
}));

import { openScratchpad } from "../../src/server/documents/open.js";
import { removeDoc } from "../../src/server/documents/registry-testing.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";

beforeEach(() => {
  vi.useFakeTimers();
  state.autoSave = false;
  state.saves = [];
  state.block = null;
});

afterEach(async () => {
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  state.autoSave = false;
  await vi.advanceTimersByTimeAsync(2_000);
  vi.useRealTimers();
});

it("saves within seconds of opening, and ends with auto-save", async () => {
  const pad = await openScratchpad("text");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.saves).toEqual([pad.filePath]);

  state.autoSave = false;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(vi.getTimerCount()).toBe(0);

  // The next open starts both again.
  await openScratchpad("more");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.saves).toHaveLength(2);
});

it("does not start a second pass while one is still saving", async () => {
  let release = () => {};
  state.block = new Promise((resolve) => {
    release = resolve;
  });
  await openScratchpad("slow disk");
  await vi.advanceTimersByTimeAsync(2_000);
  await openScratchpad("second");
  await vi.advanceTimersByTimeAsync(6_000);
  expect(state.saves).toHaveLength(1);

  release();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.saves).toHaveLength(2);
});
