import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { type AcpNotice, createAcpWaker } from "../../../src/server/acp/wake.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it.each([
  ["at once", 0],
  ["after five minutes", 5 * 60_000],
])("gives up on the third start that fails %s", async (_name, takesMs) => {
  const notices: AcpNotice[] = [];
  let starts = 0;
  const waker = createAcpWaker({
    gate: () => null,
    startMode: () => "auto",
    current: () => null,
    ensureReady: async () => {
      starts += 1;
      await new Promise((resolve) => setTimeout(resolve, takesMs));
      return { ok: false, failure: { code: "crashed" } };
    },
    runTurn: () => Promise.reject(new Error("no run to prompt")),
    otherAiLive: () => false,
    workWaiting: () => true,
    unanswered: () => false,
    reOwe: () => {},
    notify: (notice) => notices.push(notice),
    onChange: () => {},
  });
  waker.wake({ ensure: true });
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(starts).toBe(3);
  expect(notices).toEqual([{ kind: "stopped", failure: { code: "crashed" } }]);
});
