// @vitest-environment happy-dom

/**
 * The two on-connect rechecks (`hooks/useConnectRechecks.svelte.ts`), against
 * stand-in state: the first-run answer is asked again once the server is
 * reachable (to recover a cold-start false negative), and a model list whose
 * boot load failed is loaded once more per connection.
 */
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConnectRechecks } from "../../src/client/hooks/useConnectRechecks.svelte";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
});

const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
};

function setup(over: Partial<ReturnType<typeof initial>> = {}) {
  const s = $state({ ...initial(), ...over });
  const refetch = vi.fn(async () => s.refetchOk);
  const reload = vi.fn(async () => {
    s.loading = true;
  });
  const stop = $effect.root(() => {
    createConnectRechecks({
      connected: () => s.connected,
      firstRun: {
        get needed() {
          return s.needed;
        },
        refetch,
      },
      models: {
        get loaded() {
          return s.loaded;
        },
        get loadFailed() {
          return s.loadFailed;
        },
        get loading() {
          return s.loading;
        },
        reload,
      },
    });
  });
  flushSync();
  cleanups.push(stop);
  return { s, refetch, reload };
}

function initial() {
  return {
    connected: false,
    needed: false as boolean | null,
    refetchOk: true,
    loaded: true,
    loadFailed: false,
    loading: false,
  };
}

describe("the first-run recheck", () => {
  it("does nothing until the server is reachable", () => {
    const { refetch } = setup();
    expect(refetch).not.toHaveBeenCalled();
  });

  it("asks once on connect, and not again after a successful answer", async () => {
    const { s, refetch } = setup();
    s.connected = true;
    flushSync();
    expect(refetch).toHaveBeenCalledTimes(1);
    await tick();
    s.connected = false;
    flushSync();
    s.connected = true;
    flushSync();
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("asks again on a later reconnect when the first answer failed", async () => {
    const { s, refetch } = setup({ refetchOk: false });
    s.connected = true;
    flushSync();
    await tick();
    expect(refetch).toHaveBeenCalledTimes(1);
    s.connected = false;
    flushSync();
    s.connected = true;
    flushSync();
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("never asks while the wizard is already needed", () => {
    // A failed second fetch would reset `needed` and pull an open wizard away.
    const { s, refetch } = setup({ needed: true });
    s.connected = true;
    flushSync();
    expect(refetch).not.toHaveBeenCalled();
  });

  it("asks while the first answer is still unknown", () => {
    const { s, refetch } = setup({ needed: null });
    s.connected = true;
    flushSync();
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

describe("the model list's retry", () => {
  const failed = { loaded: false, loadFailed: true, needed: true as const };

  it("reloads a failed list once the server is reachable, in a promise continuation", async () => {
    const { s, reload } = setup(failed);
    s.connected = true;
    flushSync();
    // Never from the effect body: `reload()` writes state synchronously.
    expect(reload).not.toHaveBeenCalled();
    await tick();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload a loaded list, one still loading, or one that has not failed", async () => {
    for (const over of [
      { loaded: true, loadFailed: true },
      { loaded: false, loadFailed: true, loading: true },
      { loaded: false, loadFailed: false },
    ]) {
      const { s, reload } = setup({ ...over, needed: true });
      s.connected = true;
      flushSync();
      await tick();
      expect(reload, JSON.stringify(over)).not.toHaveBeenCalled();
    }
  });

  it("retries once per connection: a second failure does not loop", async () => {
    const { s, reload } = setup(failed);
    s.connected = true;
    flushSync();
    await tick();
    expect(reload).toHaveBeenCalledTimes(1);
    // The retry failed too.
    s.loading = false;
    flushSync();
    await tick();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a disconnect re-arms the retry for the next connection", async () => {
    const { s, reload } = setup(failed);
    s.connected = true;
    flushSync();
    await tick();
    s.loading = false;
    s.connected = false;
    flushSync();
    s.connected = true;
    flushSync();
    await tick();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("skips the reload when the list loaded before the continuation ran", async () => {
    const { s, reload } = setup(failed);
    s.connected = true;
    flushSync();
    s.loaded = true;
    await tick();
    expect(reload).not.toHaveBeenCalled();
  });

  it("runs even while the first-run recheck is skipped", async () => {
    // Its own continuation, not inside the first-run recheck's `.then`.
    const { s, reload, refetch } = setup(failed);
    s.connected = true;
    flushSync();
    await tick();
    expect(refetch).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
