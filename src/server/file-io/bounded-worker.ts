/**
 * A worker thread whose memory can run out without ending the server (#2870).
 *
 * `resourceLimits` alone cannot promise that. At the limit Node asks the worker
 * to stop and lends it 16 MB more; if a garbage collection then still finds the
 * heap over, V8 aborts the PROCESS (exit 134), and the server with it. The
 * collection can be the one in the worker's own teardown, after a clean
 * refusal. So Tandem refuses first, from a watchdog, and V8's limit sits well
 * above that point:
 *
 *     heapLimitMb           what a job's live data may need
 *     + HEAP_HEADROOM_MB    `refuseAtMb`: the watchdog ends the worker
 *     + HEAP_HEADROOM_MB    `hardLimitMb`: V8's own limit
 *
 *  - **Why the watchdog is not at `heapLimitMb`.** It reads used heap, garbage
 *    included, and V8 collects later the higher its limit is: at about halfway
 *    from the live data to the limit. A watchdog at the old limit refused files
 *    that had opened before the limit was raised (measured: 250,000 one-letter
 *    paragraphs at 2,048 MB). Halfway from `heapLimitMb` to `hardLimitMb` is
 *    `refuseAtMb`, so garbage alone does not reach it (measured: 950 MB live
 *    against 1,024 peaks at 1,528, refused at 1,536).
 *  - **What is left.** More than `HEAP_HEADROOM_MB` of live growth between two
 *    answered polls: a poll waits for a long built-in call (`JSON.parse`) and
 *    for a stalled main thread. Node older than 22.16 has no
 *    `getHeapStatistics`, so there V8's limit stays at `heapLimitMb`.
 *  - **`--max-old-space-size`** (NODE_OPTIONS or argv) overrides
 *    `resourceLimits`, so the watchdog also stays below the limit the worker
 *    reports.
 *
 * Going over is an `error` event with code `ERR_WORKER_OUT_OF_MEMORY`, the one
 * Node raises itself, so a caller handles both the same way.
 */

import { Worker } from "node:worker_threads";

export const HEAP_HEADROOM_MB = 512;
const POLL_MS = 200;
const MB = 1024 * 1024;
const OUT_OF_MEMORY = "ERR_WORKER_OUT_OF_MEMORY";

type HeapReading = { used_heap_size: number; heap_size_limit: number };
/** What the watchdog needs of a worker. */
export type WatchedWorker = Pick<Worker, "emit" | "terminate"> & {
  getHeapStatistics?: () => Promise<HeapReading>;
};

/** Polls only while running; `start` and `stop` may be called in any order, any number of times. */
export interface HeapWatch {
  start(): void;
  stop(): void;
}

/** Where a worker is refused, and where V8 would give up. `canWatch` false: no heap statistics. */
export function heapBounds(heapLimitMb: number, canWatch: boolean) {
  const refuseAtMb = heapLimitMb + HEAP_HEADROOM_MB;
  return { refuseAtMb, hardLimitMb: canWatch ? refuseAtMb + HEAP_HEADROOM_MB : heapLimitMb };
}

export function isOutOfMemory(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === OUT_OF_MEMORY;
}

function isOver(heap: HeapReading, refuseAtMb: number): boolean {
  const limit = heap.heap_size_limit;
  const belowLimit = Math.max(limit - HEAP_HEADROOM_MB * MB, limit / 2);
  return heap.used_heap_size > Math.min(refuseAtMb * MB, belowLimit);
}

export function watchHeap(w: WatchedWorker, refuseAtMb: number): HeapWatch {
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const poll = (asked: NodeJS.Timeout) => {
    const answered = w.getHeapStatistics?.().then(
      (heap) => {
        // The answer can come after `stop`, when the worker may be on another job.
        if (asked !== timer || !isOver(heap, refuseAtMb)) return;
        stop();
        const err = new Error("Worker terminated due to reaching memory limit: JS heap");
        void w.terminate();
        w.emit("error", Object.assign(err, { code: OUT_OF_MEMORY }));
      },
      // The worker is gone; its `exit` says so.
      () => undefined,
    );
    // A listener that threw: an unhandled rejection would end the server.
    answered?.catch((err: unknown) => console.error("[worker] an error listener failed:", err));
  };
  return {
    start() {
      if (timer !== undefined) return;
      const started = setInterval(() => poll(started), POLL_MS);
      started.unref();
      timer = started;
    },
    stop,
  };
}

/**
 * Start a worker that is refused past `heapLimitMb` plus headroom, its watch
 * already running until it exits. stdout is reserved (Critical Rule 3): both
 * streams are the caller's to pipe.
 */
export function startBoundedWorker(
  url: URL,
  { heapLimitMb, execArgv }: { heapLimitMb: number; execArgv?: string[] },
): { worker: Worker; watch: HeapWatch } {
  const canWatch = typeof Worker.prototype.getHeapStatistics === "function";
  const { refuseAtMb, hardLimitMb } = heapBounds(heapLimitMb, canWatch);
  const worker = new Worker(url, {
    ...(execArgv ? { execArgv } : {}),
    resourceLimits: { maxOldGenerationSizeMb: hardLimitMb },
    stdout: true,
    stderr: true,
  });
  // Both the watchdog and Node can report the same worker, and a caller's
  // `once("error")` hears only the first: an unlistened second would be thrown.
  worker.on("error", () => undefined);
  const watch = watchHeap(worker, refuseAtMb);
  worker.once("exit", watch.stop);
  watch.start();
  return { worker, watch };
}
