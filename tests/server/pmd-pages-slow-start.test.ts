/**
 * A pages worker that takes past the time limit to start is the worker's
 * trouble, not the file's: the layout is refused "unavailable" (asked again),
 * never "time", which the Pages view reads as a file too large or complex.
 * And a layout that did run out of time is refused at once when the same
 * input is asked again soon, rather than ending the worker each time.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const posted: { kind: string; id: number }[] = [];
let answerInit = false;

vi.mock(import("../../src/server/file-io/bounded-worker"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/file-io/bounded-worker")>();
  return {
    ...original,
    startBoundedWorker: () => {
      // A worker that never answers its `init`.
      const w: EventEmitter = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        postMessage: (m: { kind: string; id: number }) => {
          posted.push(m);
          // Started, when asked to; a layout never comes back.
          if (m.kind === "init" && answerInit) {
            queueMicrotask(() => w.emit("message", { id: m.id, ok: true }));
          }
        },
        unref: () => undefined,
        terminate: async () => 0,
      });
      return { worker: w as never, watch: { start: () => undefined, stop: () => undefined } };
    },
  };
});

import {
  LAYOUT_TIME_LIMIT_MS,
  layOut,
  PmdPagesError,
  shutdownPmdPages,
} from "../../src/server/file-io/pmd-pages.js";

afterEach(async () => {
  vi.useRealTimers();
  await shutdownPmdPages();
  posted.length = 0;
});

/** Wait, in real time (only timers are faked), until `n` messages were posted. */
async function postedCount(n: number): Promise<void> {
  const until = Date.now() + 20_000;
  while (posted.length < n && Date.now() < until) await new Promise((r) => setImmediate(r));
  expect(posted).toHaveLength(n);
}

const failureOf = async (job: Promise<unknown>) =>
  ((await job.catch((e: unknown) => e)) as PmdPagesError).failure;

describe("a pages worker slow to start", () => {
  it("refuses the layout as unavailable, not as the file's time", { timeout: 30_000 }, async () => {
    answerInit = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const job = layOut("k", "%PMD-0.1\n%PMD:body\nx\n%PMD:end\n").catch((e: unknown) => e);
    // The engine compiles first, in real time (only timers are faked).
    const until = Date.now() + 20_000;
    while (posted.length === 0 && Date.now() < until) {
      await new Promise((r) => setImmediate(r));
    }
    expect(posted).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LAYOUT_TIME_LIMIT_MS + 1);
    const err = await job;
    expect(err).toBeInstanceOf(PmdPagesError);
    expect((err as PmdPagesError).failure).toBe("unavailable");
  });

  it("a layout that ran out of time is refused at once for the same input, for a while", {
    timeout: 30_000,
  }, async () => {
    answerInit = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const text = "%PMD-0.1\n%PMD:body\nbig\n%PMD:end\n";
    const first = layOut("big", text);
    await postedCount(2); // init, then the layout
    await vi.advanceTimersByTimeAsync(LAYOUT_TIME_LIMIT_MS + 1);
    expect(await failureOf(first)).toBe("time");
    // The same input: refused with nothing sent to a worker.
    expect(await failureOf(layOut("big", text))).toBe("time");
    expect(posted).toHaveLength(2);
    // Other input is tried.
    const other = layOut("other", text);
    await postedCount(4);
    await vi.advanceTimersByTimeAsync(LAYOUT_TIME_LIMIT_MS + 1);
    expect(await failureOf(other)).toBe("time");
    // And the same input again, ten minutes on.
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    const again = layOut("big", text);
    await postedCount(6);
    await vi.advanceTimersByTimeAsync(LAYOUT_TIME_LIMIT_MS + 1);
    expect(await failureOf(again)).toBe("time");
  });
});
