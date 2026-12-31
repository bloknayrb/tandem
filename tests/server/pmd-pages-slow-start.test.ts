/**
 * A pages worker that takes past the time limit to start is the worker's
 * trouble, not the file's: the layout is refused "unavailable" (asked again),
 * never "time", which the Pages view reads as a file too large or complex.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const posted: unknown[] = [];

vi.mock(import("../../src/server/file-io/bounded-worker"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/file-io/bounded-worker")>();
  return {
    ...original,
    startBoundedWorker: () => {
      // A worker that never answers its `init`.
      const w = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        postMessage: (m: unknown) => posted.push(m),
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
});

describe("a pages worker slow to start", () => {
  it("refuses the layout as unavailable, not as the file's time", { timeout: 30_000 }, async () => {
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
});
