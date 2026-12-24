// @vitest-environment happy-dom
import { flushSync } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBugReportUrl } from "../../src/client/hooks/useBugReportUrl.svelte";
import { fetchDiagnostics } from "../../src/client/utils/diagnostics-fetch";

vi.mock(import("../../src/client/utils/diagnostics-fetch"), () => ({
  fetchDiagnostics: vi.fn(async () => ({ ok: false as const, reason: "unreachable" as const })),
}));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** One visit to Help & about: the page is built, the link is hovered, the page goes away. */
async function visit(): Promise<void> {
  let link!: ReturnType<typeof createBugReportUrl>;
  const leave = $effect.root(() => {
    link = createBugReportUrl(() => true);
  });
  flushSync();
  link.primeOnDwell();
  await vi.advanceTimersByTimeAsync(200);
  leave();
}

it("does not run a failing report again because the page was left and reopened", async () => {
  await visit();
  await visit();
  expect(fetchDiagnostics).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(10_000);
  await visit();
  expect(fetchDiagnostics).toHaveBeenCalledTimes(2);
});
