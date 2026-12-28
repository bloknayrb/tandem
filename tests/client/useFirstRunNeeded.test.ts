// @vitest-environment happy-dom
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createFirstRunNeeded,
  STALE_ENTRY_RECHECK_DELAYS_MS,
} from "../../src/client/hooks/useFirstRunNeeded.svelte.js";
import { API_BASE } from "../../src/client/utils/fileUpload.js";
import { API_INTEGRATIONS_FIRST_RUN } from "../../src/shared/integrations/contract.js";

/**
 * Coverage for `createFirstRunNeeded` — the boot-time first-run-needed
 * fetcher used by App.svelte to decide whether to auto-open the wizard.
 *
 * The hook's safety-critical contract:
 *   1. server says needed → `needed: true`, `settled: true`
 *   2. network error, non-OK response, malformed JSON → `needed: false`,
 *      `settled: true` (the safe default — never auto-open when uncertain)
 *   3. out-of-order resolves are dropped (monotonic `gen` counter)
 */

interface FetchResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function fetchStubReturning(response: FetchResponse | Error): typeof fetch {
  return vi.fn(async () => {
    if (response instanceof Error) throw response;
    return response as unknown as Response;
  }) as unknown as typeof fetch;
}

function mkResponse(body: unknown, ok = true, status = 200): FetchResponse {
  return {
    ok,
    status,
    json: async () => body,
  };
}

describe("createFirstRunNeeded", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("populates state from a successful response", async () => {
    globalThis.fetch = fetchStubReturning(
      mkResponse({
        needed: true,
        serverVersion: "0.12.0-test",
        confirmationNonce: "nonce-1",
      }),
    );
    const state = createFirstRunNeeded();
    // Settle the microtask queue so the in-flight fetch resolves.
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(state.needed).toBe(true);
    expect(state.serverVersion).toBe("0.12.0-test");
    expect(state.confirmationNonce).toBe("nonce-1");
    expect(state.settled).toBe(true);
  });

  it("reads the v1.0 walkthrough flag (#2198), and a failed refetch clears it", async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) {
        return mkResponse({
          needed: true,
          walkthrough: true,
          serverVersion: "1.0.0",
          launchId: "launch-1",
          confirmationNonce: "n",
        }) as unknown as Response;
      }
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const state = createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(state.walkthrough).toBe(true);
    expect(state.launchId).toBe("launch-1");
    await state.refetch();
    flushSync();
    expect(state.walkthrough).toBe(false);
    expect(state.launchId).toBeNull();
  });

  it("an older server (no walkthrough field) reads as no walkthrough", async () => {
    globalThis.fetch = fetchStubReturning(
      mkResponse({ needed: true, serverVersion: "0.28.0", confirmationNonce: "n" }),
    );
    const state = createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(state.walkthrough).toBe(false);
  });

  it("fetches the sidecar via the absolute API base, not a relative URL", async () => {
    // Regression guard for the Tauri-desktop bug: a relative `/api/...` URL
    // resolves against the `tauri.localhost` WebView origin and never reaches
    // the sidecar, so the first-run wizard silently never opens. The URL must
    // carry the absolute `API_BASE` (http://127.0.0.1:<port>) like every sibling
    // hook — and the call must pass no options (no `credentials`), matching the
    // sibling convention.
    globalThis.fetch = fetchStubReturning(
      mkResponse({ needed: true, serverVersion: "v", confirmationNonce: "n" }),
    );
    createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(globalThis.fetch).toHaveBeenCalledWith(`${API_BASE}${API_INTEGRATIONS_FIRST_RUN}`);
    expect(API_BASE.startsWith("http://127.0.0.1:")).toBe(true);
  });

  it("refetch() resolves true on success and false on failure", async () => {
    // The boot-race guard (`useConnectRechecks`) latches only on a successful refetch, so
    // the resolved boolean is load-bearing.
    let shouldThrow = false;
    globalThis.fetch = (async () => {
      if (shouldThrow) throw new Error("network down");
      return mkResponse({
        needed: true,
        serverVersion: "v",
        confirmationNonce: "n",
      }) as unknown as Response;
    }) as unknown as typeof fetch;
    const state = createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    // Server answers → true.
    await expect(state.refetch()).resolves.toBe(true);
    // Network throws → false (the recheck's latch would stay unset, allowing a retry).
    shouldThrow = true;
    await expect(state.refetch()).resolves.toBe(false);
  });

  it("refetch() resolves false on a non-OK response", async () => {
    globalThis.fetch = fetchStubReturning(mkResponse({}, false, 500));
    const state = createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    await expect(state.refetch()).resolves.toBe(false);
  });

  it("defaults to needed=false when the network throws", async () => {
    globalThis.fetch = fetchStubReturning(new Error("network down"));
    const state = createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(state.needed).toBe(false);
    expect(state.settled).toBe(true);
  });

  it("defaults to needed=false on a non-OK HTTP response", async () => {
    globalThis.fetch = fetchStubReturning(mkResponse({}, false, 500));
    const state = createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(state.needed).toBe(false);
    expect(state.settled).toBe(true);
  });

  it("defaults to needed=false when JSON parsing throws", async () => {
    globalThis.fetch = (async () => {
      return {
        ok: true,
        status: 200,
        json: async () => {
          throw new Error("malformed JSON");
        },
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const state = createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(state.needed).toBe(false);
    expect(state.settled).toBe(true);
  });

  it("resets serverVersion and confirmationNonce when a refetch fails after a success", async () => {
    // Invariant: serverVersion/confirmationNonce are set only when the
    // latest fetch succeeded. A failed refetch must clear them so the
    // App.svelte close-handler doesn't read a stale serverVersion when
    // computing whether the just-closed wizard came from auto-open.
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) {
        return mkResponse({
          needed: true,
          serverVersion: "v-1",
          confirmationNonce: "nonce-1",
        }) as unknown as Response;
      }
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const state = createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(state.serverVersion).toBe("v-1");
    await state.refetch();
    flushSync();
    expect(state.needed).toBe(false);
    expect(state.serverVersion).toBeNull();
    expect(state.confirmationNonce).toBeNull();
  });

  it("refetch() updates values", async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      return mkResponse({
        needed: call === 1, // first true, then false
        serverVersion: `v-${call}`,
        confirmationNonce: `nonce-${call}`,
      }) as unknown as Response;
    }) as unknown as typeof fetch;
    const state = createFirstRunNeeded();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(state.needed).toBe(true);
    expect(state.confirmationNonce).toBe("nonce-1");
    await state.refetch();
    flushSync();
    expect(state.needed).toBe(false);
    expect(state.confirmationNonce).toBe("nonce-2");
  });

  it("out-of-order resolves don't clobber newer state (gen counter)", async () => {
    // Two fetches issued in order A then B; A resolves AFTER B. The state
    // must reflect B (newest), not A.
    let callIndex = 0;
    const pendingA = { resolve: undefined as ((v: unknown) => void) | undefined };
    const pendingB = { resolve: undefined as ((v: unknown) => void) | undefined };

    globalThis.fetch = (async () => {
      callIndex += 1;
      const slot = callIndex === 1 ? pendingA : pendingB;
      return new Promise<Response>((res) => {
        slot.resolve = res as (v: unknown) => void;
      });
    }) as unknown as typeof fetch;

    const state = createFirstRunNeeded();
    // Kick off the second fetch before the first resolves.
    const refetchPromise = state.refetch();

    // Resolve B (the second fetch) first.
    pendingB.resolve?.(
      mkResponse({ needed: false, serverVersion: "v-B", confirmationNonce: "nonce-B" }),
    );
    await refetchPromise;
    flushSync();
    expect(state.confirmationNonce).toBe("nonce-B");

    // Now resolve A (the first fetch) — the late resolve must NOT overwrite
    // the newer values written by B.
    pendingA.resolve?.(
      mkResponse({ needed: true, serverVersion: "v-A", confirmationNonce: "nonce-A" }),
    );
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(state.confirmationNonce).toBe("nonce-B");
    expect(state.needed).toBe(false);
  });

  // #1610 PR 2: the "Review setup" nudge's input.
  describe("staleEntryClients (#1610)", () => {
    const settle = async () => {
      await new Promise((r) => setTimeout(r, 0));
      flushSync();
    };

    it("keeps only the two client literals, each once", async () => {
      globalThis.fetch = fetchStubReturning(
        mkResponse({
          needed: false,
          serverVersion: "1.0.0",
          staleEntryClients: ["claude-desktop", "/home/alice", 7, "claude-code", "claude-desktop"],
        }),
      );
      const state = createFirstRunNeeded();
      await settle();
      expect(state.staleEntryClients).toEqual(["claude-desktop", "claude-code"]);
    });

    it("is empty from an older server and after a failed refetch", async () => {
      let call = 0;
      globalThis.fetch = (async () => {
        call += 1;
        if (call === 1) {
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            staleEntryClients: ["claude-code"],
          });
        }
        return mkResponse({}, false, 500);
      }) as unknown as typeof fetch;
      const state = createFirstRunNeeded();
      await settle();
      expect(state.staleEntryClients).toEqual(["claude-code"]);
      await state.refetch();
      flushSync();
      expect(state.staleEntryClients).toEqual([]);

      globalThis.fetch = fetchStubReturning(mkResponse({ needed: false, serverVersion: "1.0.0" }));
      const older = createFirstRunNeeded();
      await settle();
      expect(older.staleEntryClients).toEqual([]);
    });

    it("re-asks while the server's check is pending, so a fetch before the sweep still nudges (B2)", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          return mkResponse(
            call === 1
              ? {
                  needed: false,
                  serverVersion: "1.0.0",
                  staleEntryClients: [],
                  staleEntryCheckPending: true,
                }
              : {
                  needed: false,
                  serverVersion: "1.0.0",
                  staleEntryClients: ["claude-desktop"],
                  staleEntryCheckPending: false,
                },
          );
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        expect(state.staleEntryClients).toEqual([]);
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]);
        flushSync();
        expect(call).toBe(2);
        expect(state.staleEntryClients).toEqual(["claude-desktop"]);
        // Settled: no further re-asks.
        await vi.runAllTimersAsync();
        expect(call).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops re-asking after a bounded number of tries", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            staleEntryCheckPending: true,
          });
        }) as unknown as typeof fetch;
        createFirstRunNeeded();
        await vi.runAllTimersAsync();
        expect(call).toBe(1 + STALE_ENTRY_RECHECK_DELAYS_MS.length);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps ONE re-check schedule however many fetches report pending (review)", async () => {
      vi.useFakeTimers();
      try {
        const at: number[] = [];
        globalThis.fetch = (async () => {
          at.push(Date.now());
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            staleEntryCheckPending: true,
          });
        }) as unknown as typeof fetch;
        const start = Date.now();
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        // A second fetch (the connect re-check) also answers pending.
        await state.refetch();
        await vi.runAllTimersAsync();
        const total = STALE_ENTRY_RECHECK_DELAYS_MS.reduce((a, b) => a + b, 0);
        // Mount + connect + one schedule of re-checks, the last at the full span.
        expect(at.length).toBe(2 + STALE_ENTRY_RECHECK_DELAYS_MS.length);
        expect(at[at.length - 1] - start).toBe(total);
      } finally {
        vi.useRealTimers();
      }
    });

    it("skips a scheduled re-check if the wizard became needed meanwhile", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        let neededNow = false;
        globalThis.fetch = (async () => {
          call += 1;
          return mkResponse({
            needed: neededNow,
            serverVersion: "1.0.0",
            staleEntryCheckPending: true,
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        // A refetch (e.g. a wizard reopen) now says needed; its own pending
        // answer schedules nothing, and the timer already armed must not fire a fetch.
        neededNow = true;
        await state.refetch();
        expect(call).toBe(2);
        await vi.runAllTimersAsync();
        expect(call).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("dispose clears a scheduled re-check", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            staleEntryCheckPending: true,
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        state.dispose();
        await vi.runAllTimersAsync();
        expect(call).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    // Cloud review of 73a82e23, item 1: a background re-check is not a refetch.
    // Eleventh review item 2: a failed re-check reschedules only a check still
    // owed. Here a full fetch settled the check before the armed re-check ran.
    // Twelfth review item 1: a re-check from the same server restores the
    // version a failed full fetch nulled, so the nudge can act on its list.
    it("restores the version when a re-check follows a failed full fetch", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 1) {
            return mkResponse({
              needed: false,
              serverVersion: "1.0.0",
              staleEntryCheckPending: true,
            });
          }
          if (call === 2) return mkResponse({}, false, 500);
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            staleEntryClients: ["claude-desktop"],
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        await state.refetch(); // fails: version nulled
        expect(state.serverVersion).toBeNull();
        await vi.runAllTimersAsync();
        flushSync();
        expect(state.staleEntryClients).toEqual(["claude-desktop"]);
        expect(state.serverVersion).toBe("1.0.0");
      } finally {
        vi.useRealTimers();
      }
    });

    // Twelfth review item 2: an older full-fetch answer dropped by applyList
    // schedules nothing.
    it("does not schedule from an older full-fetch answer that was dropped", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        let releaseRefetch: ((r: unknown) => void) | undefined;
        const pending = { needed: false, serverVersion: "1.0.0", staleEntryCheckPending: true };
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 1) return mkResponse(pending);
          if (call === 2) return new Promise((r) => (releaseRefetch = r));
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            staleEntryClients: ["claude-desktop"],
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        const refetch = state.refetch(); // call 2, held
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]); // re-check: call 3
        releaseRefetch?.(mkResponse(pending)); // older, still pending: dropped
        await refetch;
        await vi.runAllTimersAsync();
        expect(call).toBe(3);
        expect(state.staleEntryClients).toEqual(["claude-desktop"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not reschedule a failed re-check once the check has settled", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 1) {
            return mkResponse({
              needed: false,
              serverVersion: "1.0.0",
              staleEntryCheckPending: true,
            });
          }
          if (call === 2) return mkResponse({ needed: false, serverVersion: "1.0.0" });
          return mkResponse({}, false, 500);
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0); // mount: pending, a re-check armed
        await state.refetch(); // settles: nothing pending
        await vi.runAllTimersAsync(); // the armed re-check runs and fails
        expect(call).toBe(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a failed background re-check leaves the launch, version and nonce alone", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 1) {
            return mkResponse({
              needed: false,
              serverVersion: "1.0.0",
              launchId: "launch-1",
              confirmationNonce: "nonce-1",
              staleEntryCheckPending: true,
            });
          }
          return mkResponse({}, false, 500);
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]);
        flushSync();
        expect(call).toBe(2);
        expect(state.launchId).toBe("launch-1");
        expect(state.serverVersion).toBe("1.0.0");
        expect(state.confirmationNonce).toBe("nonce-1");
        expect(state.needed).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a background re-check updates only the stale list, never the launch or nonce", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          return mkResponse(
            call === 1
              ? {
                  needed: false,
                  serverVersion: "1.0.0",
                  launchId: "launch-1",
                  confirmationNonce: "nonce-1",
                  staleEntryCheckPending: true,
                }
              : {
                  needed: false,
                  serverVersion: "1.0.0",
                  launchId: "launch-1", // same server: a new launch is a restart, read in full
                  confirmationNonce: "nonce-2",
                  staleEntryClients: ["claude-desktop"],
                },
          );
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]);
        flushSync();
        expect(state.staleEntryClients).toEqual(["claude-desktop"]);
        expect(state.launchId).toBe("launch-1");
        expect(state.confirmationNonce).toBe("nonce-1");
      } finally {
        vi.useRealTimers();
      }
    });

    it("a background re-check does not supersede a user refetch in flight", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        let releaseRefetch: ((r: unknown) => void) | undefined;
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 1) {
            return mkResponse({
              needed: false,
              serverVersion: "1.0.0",
              staleEntryCheckPending: true,
            });
          }
          if (call === 2) {
            return new Promise((r) => {
              releaseRefetch = r;
            });
          }
          return mkResponse({ needed: false, serverVersion: "1.0.0", staleEntryClients: [] });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        const refetch = state.refetch();
        // The re-check fires and settles while the refetch is still out.
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]);
        expect(call).toBe(3);
        releaseRefetch?.(mkResponse({ needed: false, serverVersion: "1.0.0" }));
        expect(await refetch).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    // Item 3: a contended Windows sweep can outlast 75 s; keep asking at a
    // capped interval, up to about five minutes in all.
    it("keeps re-asking at a capped interval for up to about five minutes", () => {
      const total = STALE_ENTRY_RECHECK_DELAYS_MS.reduce((a, b) => a + b, 0);
      expect(total).toBeGreaterThanOrEqual(240_000);
      expect(total).toBeLessThanOrEqual(300_000);
      expect(Math.max(...STALE_ENTRY_RECHECK_DELAYS_MS)).toBe(40_000);
    });

    // Second cloud review, item 2.
    it("drops a re-check answer that lands after a newer fetch has finished", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        let releaseRecheck: ((r: unknown) => void) | undefined;
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 1) {
            return mkResponse({
              needed: false,
              serverVersion: "1.0.0",
              staleEntryCheckPending: true,
            });
          }
          if (call === 2) {
            return new Promise((r) => {
              releaseRecheck = r;
            });
          }
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            staleEntryClients: ["claude-desktop"],
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]);
        expect(call).toBe(2); // the re-check is out
        await state.refetch(); // a newer fetch finishes with the real list
        expect(state.staleEntryClients).toEqual(["claude-desktop"]);
        releaseRecheck?.(
          mkResponse({ needed: false, serverVersion: "1.0.0", staleEntryCheckPending: true }),
        );
        await vi.advanceTimersByTimeAsync(0);
        flushSync();
        expect(state.staleEntryClients).toEqual(["claude-desktop"]);
      } finally {
        vi.useRealTimers();
      }
    });

    // Item 3.
    it("schedules nothing after dispose, even from a fetch still in flight", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        let release: ((r: unknown) => void) | undefined;
        globalThis.fetch = (async () => {
          call += 1;
          return new Promise((r) => {
            release = r;
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        state.dispose();
        release?.(
          mkResponse({ needed: false, serverVersion: "1.0.0", staleEntryCheckPending: true }),
        );
        await vi.runAllTimersAsync();
        expect(call).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    // Item 4.
    it("starts a fresh re-check budget when the server restarts", async () => {
      vi.useFakeTimers();
      try {
        let launch = "launch-1";
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            launchId: launch,
            staleEntryCheckPending: true,
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.runAllTimersAsync(); // the first server uses up the budget
        const afterFirst = call;
        expect(afterFirst).toBe(1 + STALE_ENTRY_RECHECK_DELAYS_MS.length);
        launch = "launch-2"; // the sidecar restarted
        await state.refetch();
        await vi.runAllTimersAsync();
        expect(call).toBe(afterFirst + 1 + STALE_ENTRY_RECHECK_DELAYS_MS.length);
      } finally {
        vi.useRealTimers();
      }
    });

    // Ninth cloud review, item 6: a re-check that meets a restarted server
    // stops. A full fetch from here would take the new launchId and could
    // auto-open a wizard mid-session; launch-scoped state stays with mount,
    // connect and wizard open.
    it("stops, and leaves launch-scoped state alone, when a re-check meets a restarted server", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          return mkResponse({
            needed: false,
            walkthrough: call > 1,
            serverVersion: "1.0.0",
            launchId: call === 1 ? "launch-1" : "launch-2",
            confirmationNonce: `nonce-${call}`,
            staleEntryCheckPending: true,
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        await vi.runAllTimersAsync();
        flushSync();
        expect(call).toBe(2); // mount, then the one re-check that met launch-2
        expect(state.launchId).toBe("launch-1");
        expect(state.confirmationNonce).toBe("nonce-1");
        expect(state.walkthrough).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    // Fourth review item 3: the hand-over must not supersede a fetch in flight
    // (that fetch reads the new server itself).
    it("does not supersede a refetch in flight when a re-check meets a new server", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        let releaseRefetch: ((r: unknown) => void) | undefined;
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 2) {
            return new Promise((r) => {
              releaseRefetch = r;
            });
          }
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            launchId: call === 1 ? "launch-1" : "launch-2",
            staleEntryCheckPending: true,
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        const refetch = state.refetch(); // call 2, held
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]); // re-check: call 3
        expect(call).toBe(3); // no hand-over fetch while the refetch is out
        releaseRefetch?.(
          mkResponse({ needed: false, serverVersion: "1.0.0", launchId: "launch-2" }),
        );
        expect(await refetch).toBe(true);
        expect(state.launchId).toBe("launch-2");
      } finally {
        vi.useRealTimers();
      }
    });

    // Eighth review item 3: a failed full fetch that wins over the re-check in
    // flight (which is then dropped) must not strand the poll.
    it("keeps polling when a failed full fetch drops the re-check in flight", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        let releaseRecheck: ((r: unknown) => void) | undefined;
        let releaseRefetch: ((r: unknown) => void) | undefined;
        const pending = { needed: false, serverVersion: "1.0.0", staleEntryCheckPending: true };
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 1) return mkResponse(pending);
          if (call === 2) return new Promise((r) => (releaseRecheck = r));
          if (call === 3) return new Promise((r) => (releaseRefetch = r));
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            staleEntryClients: ["claude-desktop"],
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]); // re-check out
        const refetch = state.refetch(); // the connect refetch
        releaseRefetch?.(mkResponse({}, false, 502)); // fails, newer than the re-check
        await refetch;
        releaseRecheck?.(mkResponse(pending)); // dropped: older than the failure
        await vi.runAllTimersAsync();
        flushSync();
        expect(call).toBeGreaterThanOrEqual(4);
        expect(state.staleEntryClients).toEqual(["claude-desktop"]);
      } finally {
        vi.useRealTimers();
      }
    });

    // Item 7: a failed fetch then a success from the SAME server is not a restart.
    it("does not reset the budget when a fetch recovers from a failure", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        let fail = false;
        globalThis.fetch = (async () => {
          call += 1;
          if (fail) return mkResponse({}, false, 500);
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            launchId: "launch-1",
            staleEntryCheckPending: true,
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.runAllTimersAsync(); // the budget is used up
        const used = call;
        fail = true;
        await state.refetch();
        fail = false;
        await state.refetch();
        await vi.runAllTimersAsync();
        expect(call).toBe(used + 2); // the two refetches, no new schedule
      } finally {
        vi.useRealTimers();
      }
    });

    // Seventh review item 1: the list and its pending flag are applied by
    // request START across both paths, so an older full-fetch answer (here,
    // pending and empty) never overwrites a newer re-check's list.
    it("never lets an older full-fetch answer overwrite a newer re-check's list", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        let releaseOld: ((r: unknown) => void) | undefined;
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 1) {
            return mkResponse({
              needed: false,
              serverVersion: "1.0.0",
              staleEntryCheckPending: true,
            });
          }
          if (call === 2) {
            return new Promise((r) => {
              releaseOld = r; // the connect refetch, slow on the server
            });
          }
          return mkResponse({
            needed: false,
            serverVersion: "1.0.0",
            staleEntryClients: ["claude-desktop"],
          });
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        const refetch = state.refetch(); // call 2 starts first
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]); // re-check: call 3
        flushSync();
        expect(state.staleEntryClients).toEqual(["claude-desktop"]);
        expect(state.staleEntryCheckPending).toBe(false);
        releaseOld?.(
          mkResponse({ needed: false, serverVersion: "1.0.0", staleEntryCheckPending: true }),
        );
        await refetch;
        flushSync();
        expect(state.staleEntryClients).toEqual(["claude-desktop"]);
        expect(state.staleEntryCheckPending).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("carries the server's pending flag", async () => {
      globalThis.fetch = fetchStubReturning(
        mkResponse({ needed: false, serverVersion: "1.0.0", staleEntryCheckPending: true }),
      );
      const state = createFirstRunNeeded();
      await new Promise((r) => setTimeout(r, 0));
      flushSync();
      expect(state.staleEntryCheckPending).toBe(true);
      state.dispose();
    });

    // Item 2: nothing lands after dispose, from either path.
    it("writes nothing after dispose from a fetch or a re-check in flight", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        const held: ((r: unknown) => void)[] = [];
        globalThis.fetch = (async () => {
          call += 1;
          if (call === 1) {
            return mkResponse({
              needed: false,
              serverVersion: "1.0.0",
              launchId: "launch-1",
              staleEntryCheckPending: true,
            });
          }
          return new Promise((r) => held.push(r));
        }) as unknown as typeof fetch;
        const state = createFirstRunNeeded();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(STALE_ENTRY_RECHECK_DELAYS_MS[0]); // re-check out (call 2)
        void state.refetch(); // a fetch out (call 3)
        state.dispose();
        const newServer = {
          needed: true,
          serverVersion: "2.0.0",
          launchId: "launch-2",
          staleEntryClients: ["claude-desktop"],
        };
        for (const release of held) release(mkResponse(newServer));
        await vi.runAllTimersAsync();
        flushSync();
        expect(call).toBe(3); // the re-check started no hand-over fetch
        expect(state.needed).toBe(false);
        expect(state.launchId).toBe("launch-1");
        expect(state.staleEntryClients).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not re-ask while the wizard is needed (it would be shown instead)", async () => {
      vi.useFakeTimers();
      try {
        let call = 0;
        globalThis.fetch = (async () => {
          call += 1;
          return mkResponse({ needed: true, serverVersion: "1.0.0", staleEntryCheckPending: true });
        }) as unknown as typeof fetch;
        createFirstRunNeeded();
        await vi.runAllTimersAsync();
        expect(call).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
