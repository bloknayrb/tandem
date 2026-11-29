import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_DEADLINE_MS,
  DEFAULT_HARD_TIMEOUT_MS,
  searchRegexInWorker,
  shutdownSearchWorker,
  WORKER_SOURCE,
} from "../../src/server/mcp/search-worker.js";
import { observeMainThread } from "../helpers/main-thread-witness.js";

/**
 * #1795 — `tandem_search` with `regex: true` used to run the user's pattern on
 * the main thread, where one catastrophic `exec` froze the entire server.
 *
 * Teardown is hygiene, not a gate: under vitest's forks pool a leaked worker
 * does not hang the run (the pool kills the forked child), but it DOES hang a
 * bare `node` process — which is what the production server is. Every file that
 * calls `searchRegexInWorker` carries this hook for that reason.
 */
afterAll(() => shutdownSearchWorker());

describe("searchRegexInWorker — the event loop stays free", () => {
  it("keeps ticking through an alternation blowup and reports a timeout", async () => {
    // `^(a|a)+$` is outside the `(x+)+` family, so nothing can short-circuit it
    // with a pattern sniff. `^` is load-bearing: exactly one blowup, at index 0.
    const haystack = "a".repeat(30) + "!";
    const t0 = Date.now();
    const { value, ticks, maxGapMs, execs } = await observeMainThread(haystack, "^(a|a)+$", () =>
      searchRegexInWorker(haystack, "^(a|a)+$"),
    );
    const elapsed = Date.now() - t0;

    expect(value.truncated).toBe("timeout");
    // No upper bound on `elapsed`: 2,033-2,304 ms has been measured on a loaded
    // box, so any ceiling near 2 s is noise, not a regression signal. The lower
    // bound proves the deadline fired; load can only lengthen it.
    expect(elapsed).toBeGreaterThan(1500);
    expect(execs, "the pattern ran on the main thread").toBe(0);
    expect(ticks, "the search settled without the event loop turning").toBeGreaterThanOrEqual(1);
    // A bound on the longest stall, not a rate: a 10 ms interval held off for a
    // second means this thread was blocked, while load alone stalls it for tens
    // of ms. Catches a synchronous wait on the worker that settles later.
    expect(maxGapMs, "the event loop was blocked mid-search").toBeLessThan(1000);
  }, 15_000);

  it("negative control: the bug's own shape ON the main thread trips both witnesses", async () => {
    // A synchronous main-thread `exec` of the alternation pattern, reproduced
    // deliberately and only in the test. Both witnesses hold for ANY duration
    // of the exec, so the input is short: no catastrophic sizing, no CPU-speed
    // floor. (The old rate instrument needed a long blowup here because a fast
    // literal call also scored few ticks; an order witness does not.)
    const haystack = "a".repeat(8) + "!";
    const { ticks, execs } = await observeMainThread(haystack, "^(a|a)+$", async () =>
      new RegExp("^(a|a)+$", "gi").exec(haystack),
    );

    expect(execs).toBeGreaterThanOrEqual(1);
    expect(ticks).toBe(0);
  });

  it("negative control: a synchronous block that settles on a later macrotask trips the gap witness", async () => {
    // The shape `ticks >= 1` cannot see: block this thread (as an `Atomics.wait`
    // on the worker would), then settle after the overdue interval has fired.
    // The block is a busy-wait on the wall clock, so load can only lengthen it.
    const { ticks, maxGapMs } = await observeMainThread("unused haystack", "unused", async () => {
      const until = Date.now() + 1100;
      while (Date.now() < until) {
        // spin
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(ticks).toBeGreaterThanOrEqual(1);
    expect(maxGapMs).toBeGreaterThanOrEqual(1000);
  });

  it("times out on the #1795 probe's pattern", async () => {
    // The probe used an a-run of 28, which RETURNS ON ITS OWN (~3.1 s measured
    // on Node 24) and so races the 2000 ms default hard timer: a fast enough
    // machine finishes the exec first and reports no timeout at all. At 40 the
    // exec cannot finish inside any test budget (the cost doubles per `a`).
    const t0 = Date.now();
    const result = await searchRegexInWorker("a".repeat(40) + "b", "(a+)+$");
    expect(result.truncated).toBe("timeout");
    expect(Date.now() - t0).toBeGreaterThan(1500);
  }, 15_000);
});

describe("searchRegexInWorker — partial results", () => {
  it("keeps the batches that arrived before a terminate, and loses the tail", async () => {
    // 300 cheap `x` matches, then one `exec` that never finishes inside the
    // budget — the deadline check only runs BETWEEN matches, so this is the
    // hard timer + terminate path, and with batchSize 256 exactly one batch was
    // flushed: the 44 matches still in the worker's accumulator are gone. That
    // loss is the honest contract, and this pins it.
    //
    // Made deterministic in #1911. The blowup used to be an a-run of 28-30,
    // which RETURNS ON ITS OWN (28 → ~3.1 s, 30 → ~22.9 s, measured on Node 24)
    // and so raced the hard timer: either side closing flipped WHICH path ran,
    // the thing under test (#1933 flaked at 28). At 40 the exec cannot finish
    // inside any test budget on any machine (the cost doubles per `a`), so the
    // terminate is the only way out. `deadlineMs` sits far past the hard timer
    // so the cooperative path cannot pre-empt it either: the worker's deadline
    // check runs between matches, and the last cheap `x` match comes well before.
    //
    // The remaining margin is the LOWER one: `pump()` arms the hard timer at
    // DISPATCH, before the worker has evaluated WORKER_SOURCE, and the preceding
    // spec terminated the worker, so 3000 ms must cover a COLD boot plus the 300
    // cheap matches plus the round trip (measured 26-28 ms idle, ~100x). **A red
    // with `matches` length 0 is that margin: raise hardTimeoutMs.**
    const text = "x".repeat(300) + "a".repeat(40) + "!";
    const result = await searchRegexInWorker(text, "x|(a+)+$", {
      batchSize: 256,
      deadlineMs: 60_000,
      hardTimeoutMs: 3000,
    });

    expect(result.truncated).toBe("timeout");
    expect(result.matches).toHaveLength(256);
  }, 15_000);

  it("flushes the true partial set when matches are slow but interruptible", async () => {
    // Every `exec` pays a catastrophic failure over the a-run before the cheap
    // `Q` match, so the worker's loop DOES get between-match control and the
    // in-worker deadline fires cooperatively. `batchSize` above any achievable
    // count, so every returned match provably came from the deadline flush.
    //
    // The hard timer sits 50x past the deadline, so the cooperative path wins
    // unless a cold worker boot takes ~9.8 s. With the defaults (1800 vs 2000,
    // one measured from worker start, the other from dispatch) a boot over
    // ~200 ms let the terminate win with nothing flushed (#1911, 8x CPU load).
    // `> 0` then holds by construction: the worker checks its deadline only
    // AFTER pushing a match.
    const text = ("a".repeat(18) + "Q").repeat(20_000);
    const result = await searchRegexInWorker(text, "(a+)+z|Q", {
      batchSize: 1e9,
      deadlineMs: 200,
      hardTimeoutMs: 10_000,
    });

    expect(result.truncated).toBe("timeout");
    expect(result.matches.length).toBeGreaterThan(0);
  }, 15_000);

  it("caps at maxMatches and keeps every match it collected", async () => {
    const result = await searchRegexInWorker("a".repeat(10_001), "a");
    expect(result.truncated).toBe("cap");
    expect(result.matches).toHaveLength(10_000);
    expect(result.error).toBeUndefined();
  }, 15_000);
});

describe("searchRegexInWorker — correctness", () => {
  it("advances past zero-length matches instead of hitting the cap", async () => {
    // Without the `lastIndex++` guard this spins to 10,000 matches in
    // milliseconds and reports a cap — a silent failure, since it looks fast.
    const result = await searchRegexInWorker("bbb", "a*");
    expect(result.matches).toBeDefined();
    expect(result.truncated).toBeUndefined();
  });

  it("returns matches for an ordinary regex", async () => {
    const result = await searchRegexInWorker("Hello 123 World 456", "\\d+");
    expect(result.matches.map((m) => m.text)).toEqual(["123", "456"]);
    expect(result.matches[0].from).toBe(6);
    expect(result.matches[0].to).toBe(9);
  });

  it("reports an invalid regex as an error string", async () => {
    const result = await searchRegexInWorker("Hello", "[invalid");
    expect(result.error).toMatch(/Invalid regex/);
    expect(result.matches).toHaveLength(0);
  });

  it("reports an OVERSIZED pattern as an error and keeps the worker alive", async () => {
    // The malformed-pattern case above throws EAGERLY from `new RegExp`; this
    // one is well formed but merely too large, and V8 compiles lazily, so it
    // raises from the first `exec`. With the worker's try/catch stopping at
    // construction it caught the first and missed the second entirely: the
    // throw was uncaught in the thread, killed it, and reached the caller as
    // INTERNAL_ERROR. The follow-up search is the half that pins that — any MCP
    // client could otherwise kill a worker per request with one long query.
    //
    // A sweep, not a boundary: the compile budget is engine-internal and moves.
    const lengths = [33_000, 40_000];
    const results = [];
    for (const n of lengths) {
      results.push(await searchRegexInWorker("hello world", "a".repeat(n)));
    }
    for (const result of results) {
      expect(result.error).toBeDefined();
      expect(result.matches).toHaveLength(0);
    }
    // Fails loudly rather than passing vacuously if the engine grows its budget.
    expect(
      results.filter((r) => r.error !== undefined).length,
      "no length in the sweep exceeded the compile budget — widen it",
    ).toBe(lengths.length);

    const followUp = await searchRegexInWorker("cat and cat", "c.t");
    expect(followUp.matches).toHaveLength(2);
    expect(followUp.error).toBeUndefined();
  }, 15_000);
});

describe("searchRegexInWorker — queueing", () => {
  it("respawns after a terminate and the NEXT request still runs off-thread", async () => {
    // An implementation that falls back to a synchronous main-thread search
    // after a terminate ("respawning lazily" later) passes every other
    // assertion here while reintroducing the bug on exactly the request that
    // follows each pathological one. Hence the tick assertion on the respawn.
    // a-run 40, not 28: 28 can return on its own before the hard timer (see
    // "times out on the #1795 probe's pattern"), and then nothing is terminated.
    const spinning = searchRegexInWorker("a".repeat(40) + "b", "(a+)+$");
    const queued = searchRegexInWorker("cat and cat", "c.t");
    const [first, second] = await Promise.all([spinning, queued]);

    expect(first.truncated).toBe("timeout");
    expect(second.truncated).toBeUndefined();
    expect(second.matches.map((m) => m.text)).toEqual(["cat", "cat"]);

    const haystack = "a".repeat(30) + "!";
    const t0 = Date.now();
    const { value, ticks, maxGapMs, execs } = await observeMainThread(haystack, "^(a|a)+$", () =>
      searchRegexInWorker(haystack, "^(a|a)+$"),
    );
    expect(value.truncated).toBe("timeout");
    expect(Date.now() - t0).toBeGreaterThan(1500);
    expect(execs, "the respawn's search ran on the main thread").toBe(0);
    expect(ticks).toBeGreaterThanOrEqual(1);
    expect(maxGapMs, "the event loop was blocked during the respawn's search").toBeLessThan(1000);
  }, 15_000);

  it("arms each hard timer at dispatch: a request queued behind slower ones still completes", async () => {
    // Requests 1-3 each hold the worker for AT LEAST 1500 ms: the in-worker
    // deadline is a lower bound on a run, and load only lengthens it. Each ends
    // cooperatively (hard timer 4000 ms, 2500 ms past the deadline, which covers
    // request 1's cold worker boot), so it returns `"timeout"` with matches.
    // Request 4 is therefore dispatched >= 4500 ms after it was enqueued, past
    // its own 4000 ms budget: a timer armed at ENQUEUE has expired whatever the
    // machine speed. Armed at dispatch it has 4000 ms for a literal search on a
    // warm worker. (The old form raced four ~300-500 ms CPU-bound runs against
    // their own 1800 ms deadline, and lost under load — #1911.) Were the
    // in-worker deadline lost, requests 1-3 would each end at their hard timer
    // with nothing flushed (`batchSize` 1e9): ~12 s in all, inside the 30 s test
    // budget, so that regression fails an assertion rather than the timeout.
    const slow = ("a".repeat(18) + "Q").repeat(20_000);
    const slowOpts = { deadlineMs: 1500, hardTimeoutMs: 4000, batchSize: 1e9 };
    const [r1, r2, r3, r4] = await Promise.all([
      searchRegexInWorker(slow, "(a+)+z|Q", slowOpts),
      searchRegexInWorker(slow, "(a+)+z|Q", slowOpts),
      searchRegexInWorker(slow, "(a+)+z|Q", slowOpts),
      searchRegexInWorker("cat and cat", "c.t", { hardTimeoutMs: 4000 }),
    ]);
    for (const result of [r1, r2, r3]) {
      expect(result.truncated).toBe("timeout");
      expect(result.matches.length).toBeGreaterThan(0);
    }
    expect(r4.truncated).toBeUndefined();
    expect(r4.matches.map((m) => m.text)).toEqual(["cat", "cat"]);
  }, 30_000);

  it("rejects a fifth concurrent request with a SEARCH_BUSY-tagged error", async () => {
    // All five calls run synchronously in one tick, so `queue + inFlight` is 4
    // when the fifth arrives at any machine speed; the searches are cheap so the
    // settled half carries no CPU-bound deadline.
    const inFlight = [
      searchRegexInWorker("cat and cat", "c.t"),
      searchRegexInWorker("cat and cat", "c.t"),
      searchRegexInWorker("cat and cat", "c.t"),
      searchRegexInWorker("cat and cat", "c.t"),
    ];
    const fifth = searchRegexInWorker("cat and cat", "c.t");

    await expect(fifth).rejects.toMatchObject({ code: "SEARCH_BUSY" });
    const settled = await Promise.all(inFlight);
    for (const result of settled) expect(result.matches.map((m) => m.text)).toEqual(["cat", "cat"]);
  }, 15_000);
});

describe("shutdownSearchWorker", () => {
  it("fails outstanding work with a shutdown message, not the queue-full one", async () => {
    // Same `code`, because the handler's mapping and the documented error set
    // are per-code — but "Too many concurrent regex searches are queued. Retry."
    // during a SIGTERM tells the client to retry against a server that is going
    // away. The two producers must not collapse back into one.
    const rejection = searchRegexInWorker(`${"a".repeat(40)}b`, "(a+)+$").then(
      () => null,
      (err: Error) => err,
    );
    await shutdownSearchWorker();
    const err = await rejection;

    expect(err).not.toBeNull();
    expect((err as { code?: string } | null)?.code).toBe("SEARCH_BUSY");
    expect(err?.message).toMatch(/shutting down/i);
    expect(err?.message).not.toMatch(/queued/i);
  }, 15_000);
});

describe("WORKER_SOURCE", () => {
  it("is syntactically valid JavaScript", () => {
    expect(() => new Function(WORKER_SOURCE)).not.toThrow();
  });

  it("is CommonJS-safe and free of template-literal syntax", () => {
    // An eval worker evaluates as CommonJS, so ESM syntax is a runtime syntax
    // error rather than a build error; the source is assembled from quoted
    // pieces, so a backtick or `${` would mean someone reached for a template.
    expect(WORKER_SOURCE).not.toContain("import ");
    expect(WORKER_SOURCE).not.toContain("`");
    expect(WORKER_SOURCE).not.toContain("${");
    expect(WORKER_SOURCE).toContain("require('node:worker_threads')");
  });

  it("carries no MCP tool-registration text", () => {
    // tests/docs/tool-count-drift.test.ts and the tool-name derivations in
    // tests/helpers/mcp-source.ts regex the concatenation of every .ts file
    // under src/server/mcp/, so a registration-shaped string in this module's
    // source would be counted as a real tool.
    for (const shape of [
      'server.tool("tandem_',
      'registerTool("tandem_',
      'withErrorBoundary("tandem_',
    ]) {
      expect(WORKER_SOURCE).not.toContain(shape);
    }
  });
});

describe("timeout defaults", () => {
  it("pins the two magnitudes the timing tests cannot see", () => {
    expect(DEFAULT_DEADLINE_MS).toBe(1800);
    expect(DEFAULT_HARD_TIMEOUT_MS).toBe(2000);
  });
});
