/**
 * Run by `bounded-worker.test.ts` in a Node process of its own, since the bug it
 * looks for ends the process (#2870). A worker fills its heap to just under the
 * point where it is refused, jumps past it in one allocation, then makes garbage
 * so that a collection runs while all of it is still reachable. Prints how the
 * worker ended.
 */
import { HEAP_HEADROOM_MB, startBoundedWorker } from "../../src/server/file-io/bounded-worker.js";

const HEAP_LIMIT_MB = 64;
const FILL_MB = HEAP_LIMIT_MB + HEAP_HEADROOM_MB - 20;
const JUMP_MB = 150;

const source = `
  import v8 from "node:v8";
  const array = (mb) => new Array(mb * 131072).fill(1.5);
  const keep = [];
  while (v8.getHeapStatistics().used_heap_size < ${FILL_MB} * 1048576) keep.push(array(2));
  keep.push(array(${JUMP_MB}));
  globalThis.keep = keep;
  // Large garbage, so a collection comes at once. Through a called function: V8
  // answers no interrupt, the watchdog's included, in an optimized loop whose
  // only call is a built-in such as Array.fill.
  const churn = (n) => { let sum = 0; for (const x of array(1)) sum += x * n; return sum; };
  for (let n = 0; ; n++) globalThis.last = churn(n);
`;

const { worker } = startBoundedWorker(
  new URL(`data:text/javascript,${encodeURIComponent(source)}`),
  { heapLimitMb: HEAP_LIMIT_MB },
);
let code: unknown;
worker.once("error", (err) => {
  code = (err as { code?: unknown }).code;
});
worker.once("exit", () => console.log(JSON.stringify({ code })));
