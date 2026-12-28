// @vitest-environment happy-dom

/**
 * The stale-chat clock (`hooks/useChatStaleClock.svelte.ts`): the wait of the
 * oldest published chat message that reads stale, kept current by a 30 s tick
 * that runs only while there is one. `chatStaleWaitMs` has its own table in
 * `ownership-chat-clock.svelte.test.ts`; this file is about the timer.
 */
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatStaleClock } from "../../src/client/hooks/useChatStaleClock.svelte";
import type { PublishedChatMessageOwner } from "../../src/shared/ownership-published";

const T0 = Date.UTC(2026, 11, 28, 12, 0, 0);

function fact(since: number, over: Partial<PublishedChatMessageOwner> = {}) {
  return {
    owner: null,
    heldBy: "message",
    stale: true,
    since,
    ...over,
  } as unknown as PublishedChatMessageOwner;
}

function setup(initial: Array<[string, PublishedChatMessageOwner]> = []) {
  const s = $state({ owners: new Map(initial) as ReadonlyMap<string, PublishedChatMessageOwner> });
  let clock!: ReturnType<typeof createChatStaleClock>;
  const stop = $effect.root(() => {
    clock = createChatStaleClock(() => s.owners);
  });
  flushSync();
  cleanups.push(stop);
  return { s, clock };
}

const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.useRealTimers();
});

describe("createChatStaleClock", () => {
  it("is null and arms no timer while no message is stale", () => {
    const { clock } = setup([["m1", fact(T0 - 60_000, { stale: false })]]);
    expect(clock.ms).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves out a message that follows its open document", () => {
    const { clock } = setup([["m1", fact(T0 - 60_000, { heldBy: "document" } as never)]]);
    expect(clock.ms).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("measures the oldest stale message from now", () => {
    const { clock } = setup([
      ["m1", fact(T0 - 60_000)],
      ["m2", fact(T0 - 200_000)],
    ]);
    expect(clock.ms).toBe(200_000);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("ticks every 30 seconds while a message is stale", () => {
    const { clock } = setup([["m1", fact(T0 - 60_000)]]);
    vi.advanceTimersByTime(29_999);
    flushSync();
    // The first read uses the real clock; later reads move only on a tick.
    expect(clock.ms).toBe(60_000 + 29_999);
    vi.advanceTimersByTime(1);
    flushSync();
    expect(clock.ms).toBe(90_000);
    vi.advanceTimersByTime(30_000);
    flushSync();
    expect(clock.ms).toBe(120_000);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("starts the tick when a message becomes stale, and stops it when none is", () => {
    const { s, clock } = setup();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(45_000);
    s.owners = new Map([["m1", fact(T0)]]);
    flushSync();
    // A change of the facts recomputes the wait against the real clock.
    expect(clock.ms).toBe(45_000);
    expect(vi.getTimerCount()).toBe(1);
    s.owners = new Map();
    flushSync();
    expect(clock.ms).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its timer when the window goes away", () => {
    setup([["m1", fact(T0 - 60_000)]]);
    expect(vi.getTimerCount()).toBe(1);
    for (const stop of cleanups.splice(0)) stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
