/**
 * The plugin's own time is filed by keystroke serial (`work.ts`): a queued
 * pass files under the serial it was asked in, and a serial opened inside it
 * (an entry point reached through `foreign`) stays counted, so the next
 * keystroke never reuses it.
 */
import { describe, expect, it } from "vitest";
import { currentSerial, foreign, ours } from "../../../src/client/editor/pmd-page-edit/work";

const tick = () => new Promise<void>((r) => queueMicrotask(r));

describe("work serials", () => {
  it("never reuses a serial opened inside a queued entry", async () => {
    let at: number | null = null;
    ours("apply", () => {
      at = currentSerial();
    });
    await tick();
    if (at === null) throw new Error("no serial");
    const asked: number = at;
    let inner: number | null = null;
    ours(
      "view",
      () =>
        foreign(() =>
          ours("apply", () => {
            inner = currentSerial();
          }),
        ),
      asked,
    );
    expect(inner).toBe(asked + 1);
    await tick();
    let next: number | null = null;
    ours("apply", () => {
      next = currentSerial();
    });
    expect(next).toBe(asked + 2);
  });
});
