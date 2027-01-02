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
  checkSource,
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
  // performance.now(): the second test fakes Date.
  const until = performance.now() + 20_000;
  while (posted.length < n && performance.now() < until) await new Promise((r) => setImmediate(r));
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
    const until = performance.now() + 20_000;
    while (posted.length === 0 && performance.now() < until) {
      await new Promise((r) => setImmediate(r));
    }
    expect(posted).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LAYOUT_TIME_LIMIT_MS + 1);
    const err = await job;
    expect(err).toBeInstanceOf(PmdPagesError);
    expect((err as PmdPagesError).failure).toBe("unavailable");
  });

  it("a layout that ran out of time twice is refused at once for the same input, for a while", {
    timeout: 30_000,
  }, async () => {
    answerInit = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const text = "%PMD-0.1\n%PMD:body\nbig\n%PMD:end\n";
    /** One real try: a worker started (init) and given the layout, which runs out. */
    const tries = async (key: string, sent: number) => {
      // Caught at once: the time-out rejects while the timers run.
      const failed = failureOf(layOut(key, text));
      await postedCount(sent);
      await vi.advanceTimersByTimeAsync(LAYOUT_TIME_LIMIT_MS + 1);
      expect(await failed).toBe("time");
    };
    await tries("big", 2);
    // Once is not enough (a laptop asleep mid-layout): it is tried again.
    await tries("big", 4);
    // Twice: the same input is refused with nothing sent to a worker.
    expect(await failureOf(layOut("big", text))).toBe("time");
    expect(posted).toHaveLength(4);
    // Other input is tried.
    await tries("other", 6);
    // And the same input again, ten minutes on.
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    await tries("big", 8);
  });

  it("a source check that ran out of time twice rests, though each text is another", {
    timeout: 30_000,
  }, async () => {
    answerInit = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const disk = "%PMD-0.1\n%PMD:body\nbig\n%PMD:end\n";
    const tries = async (id: string, body: string, sent: number) => {
      const failed = failureOf(checkSource(id, disk, body, []));
      await postedCount(sent);
      await vi.advanceTimersByTimeAsync(LAYOUT_TIME_LIMIT_MS + 1);
      expect(await failed).toBe("time");
    };
    await tries("doc", "b", 2);
    await tries("doc", "bi", 4);
    expect(await failureOf(checkSource("doc", disk, "bigger", []))).toBe("time");
    expect(posted).toHaveLength(4);
    await tries("another", "b", 6);
  });
});
