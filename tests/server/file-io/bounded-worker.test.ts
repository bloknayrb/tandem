/**
 * A worker past its memory limit is refused and never ends the server (#2870).
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HEAP_HEADROOM_MB,
  heapBounds,
  isOutOfMemory,
  watchHeap,
} from "../../../src/server/file-io/bounded-worker.js";
import { REPO_ROOT, SRC_FILES } from "../../helpers/src-tree.js";

const MB = 1024 * 1024;

describe("heapBounds", () => {
  it("keeps V8's own limit a headroom above the refusal, and the refusal above the live data", () => {
    expect(heapBounds(2048, true)).toEqual({
      refuseAtMb: 2048 + HEAP_HEADROOM_MB,
      hardLimitMb: 2048 + 2 * HEAP_HEADROOM_MB,
    });
  });

  it("without heap statistics V8's limit is the only bound, however small it is", () => {
    expect(heapBounds(2048, false).hardLimitMb).toBe(2048);
    expect(heapBounds(64, false).hardLimitMb).toBe(64);
  });
});

describe("watchHeap", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** A worker whose heap readings the test hands out one by one. */
  function fake() {
    const answers: ((usedMb: number, limitMb?: number) => Promise<void>)[] = [];
    const w = {
      emit: vi.fn(() => true),
      terminate: vi.fn(async () => 1),
      getHeapStatistics: vi.fn(
        () =>
          new Promise<{ used_heap_size: number; heap_size_limit: number }>((resolve) => {
            answers.push(async (usedMb, limitMb = 4096) => {
              resolve({ used_heap_size: usedMb * MB, heap_size_limit: limitMb * MB });
              await Promise.resolve();
              await Promise.resolve();
            });
          }),
      ),
    };
    return { w, answers };
  }

  it("ends a worker over the line with the error Node raises itself, once", async () => {
    const { w, answers } = fake();
    watchHeap(w, 1000).start();
    vi.advanceTimersByTime(400);
    await answers[0](999);
    expect(w.terminate).not.toHaveBeenCalled();
    await answers[1](1001);
    expect(w.terminate).toHaveBeenCalledTimes(1);
    expect(w.emit).toHaveBeenCalledTimes(1);
    const [event, err] = w.emit.mock.calls[0] as unknown as [string, unknown];
    expect(event).toBe("error");
    expect(isOutOfMemory(err)).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(w.getHeapStatistics).toHaveBeenCalledTimes(2);
  });

  it("ignores an answer that arrives after it was stopped, or for an earlier job", async () => {
    const { w, answers } = fake();
    const watch = watchHeap(w, 1000);
    watch.start();
    vi.advanceTimersByTime(400);
    watch.stop();
    await answers[0](5000);
    watch.start();
    await answers[1](5000);
    expect(w.terminate).not.toHaveBeenCalled();
  });

  it("an error listener that throws does not become an unhandled rejection", async () => {
    const { w, answers } = fake();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    w.emit.mockImplementation(() => {
      throw new Error("listener");
    });
    watchHeap(w, 1000).start();
    vi.advanceTimersByTime(200);
    await answers[0](2000);
    await vi.waitFor(() => expect(said).toHaveBeenCalledTimes(1));
    expect(w.terminate).toHaveBeenCalledTimes(1);
    said.mockRestore();
  });

  it("does not poll while stopped, and starting twice polls once", () => {
    const { w } = fake();
    const watch = watchHeap(w, 1000);
    watch.start();
    watch.start();
    vi.advanceTimersByTime(200);
    expect(w.getHeapStatistics).toHaveBeenCalledTimes(1);
    watch.stop();
    vi.advanceTimersByTime(2000);
    expect(w.getHeapStatistics).toHaveBeenCalledTimes(1);
  });

  it("stays below a limit that --max-old-space-size lowered", async () => {
    const { w, answers } = fake();
    watchHeap(w, 2560).start();
    vi.advanceTimersByTime(200);
    await answers[0](1700, 2048);
    expect(w.terminate).toHaveBeenCalledTimes(1);
  });
});

// Node 22.12 to 22.15 has no heap statistics, so nothing refuses before V8 does.
const canWatch = typeof Worker.prototype.getHeapStatistics === "function";
it.runIf(canWatch)(
  "a jump past the line is refused and the process lives on",
  async () => {
    // Its own process, because the bug aborts it. NODE_OPTIONS is dropped: a
    // --max-old-space-size there voids `resourceLimits` and hides the bug.
    const { NODE_OPTIONS: _, ...env } = process.env;
    const child = join(REPO_ROOT, "tests/helpers/bounded-worker-child.ts");
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", child], {
      cwd: REPO_ROOT,
      env,
      timeout: 50_000,
    });
    expect(JSON.parse(stdout)).toEqual({ code: "ERR_WORKER_OUT_OF_MEMORY" });
  },
  60_000,
);

/** Takes something from `node:worker_threads` other than types and `parentPort`. */
function canImportWorker(text: string): boolean {
  const code = text.replace(/^\s*(?:\/?\*|\/\/).*$/gm, "");
  const harmless =
    /import\s+(?:type\s+[^;]*?|\{\s*parentPort\s*\}\s*)from\s*["'](?:node:)?worker_threads["']/g;
  return /["'](?:node:)?worker_threads["']/.test(code.replace(harmless, ""));
}

it("the import check sees a worker under another name", () => {
  for (const line of [
    'import { Worker as W } from "node:worker_threads";',
    'import { parentPort, Worker } from "worker_threads";',
    'import * as wt from "node:worker_threads";',
    'const { Worker } = await import("node:worker_threads");',
  ])
    expect(canImportWorker(line), line).toBe(true);
  for (const line of [
    'import type { Worker } from "node:worker_threads";',
    'import { parentPort } from "node:worker_threads";',
    '// uses "node:worker_threads"',
  ])
    expect(canImportWorker(line), line).toBe(false);
});

it("every worker thread is started with a watched heap", () => {
  const EXEMPT = new Map([
    // Regex search over a document's flat text: a small heap by construction
    // (matches are capped and posted in batches), a time limit, and a pattern
    // the file's author does not choose.
    ["src/server/mcp/search-worker.ts", 1],
  ]);
  const allowed = new Map([...EXEMPT, ["src/server/file-io/bounded-worker.ts", 1]]);
  // The browser's own kind, in the window: no Node heap to set. It has a time limit.
  const IN_THE_WINDOW = new Map([["src/client/editor/diagram/diagrams.ts", 1]]);
  const found = new Map<string, number>();
  const importers = new Set<string>();
  for (const [file, text] of SRC_FILES) {
    const starts = text.match(/new\s+(?:\w+\.)?Worker\s*\(/g)?.length ?? 0;
    if (starts > 0) found.set(file, starts);
    if (canImportWorker(text)) importers.add(file);
  }
  expect(found).toEqual(new Map([...IN_THE_WINDOW, ...allowed]));
  // Under another name `new` would not show it, so the import is counted too.
  expect(importers).toEqual(new Set(allowed.keys()));
});
