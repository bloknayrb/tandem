import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  onSynced,
  PREPARE_TIMEOUT_MS,
  prepareRooms,
  type Room,
} from "../../src/client/hooks/prepared-rooms.js";

/** What is made ready before a window lets go of its documents after a server restart. */

class FakeProvider {
  synced = false;
  destroyed = false;
  private readonly fns = new Map<string, Set<(e: { state: boolean }) => void>>();
  on(event: string, fn: (e: { state: boolean }) => void) {
    this.fns.set(event, (this.fns.get(event) ?? new Set()).add(fn));
  }
  off(event: string, fn: (e: { state: boolean }) => void) {
    this.fns.get(event)?.delete(fn);
  }
  destroy() {
    this.destroyed = true;
  }
  sync() {
    this.synced = true;
    this.emit("synced");
  }
  emit(event: string) {
    for (const fn of [...(this.fns.get(event) ?? [])]) fn({ state: true });
  }
  listeners() {
    return [...this.fns.values()].reduce((n, set) => n + set.size, 0);
  }
}
type FakeRoom = Room<FakeProvider>;

let rooms: Map<string, FakeRoom>;
let shown: string | null;
let composing: boolean;
let destroyed: boolean;

const open = (name: string) => {
  const room = { ydoc: new Y.Doc(), provider: new FakeProvider() };
  rooms.set(name, room);
  return room;
};
const start = () =>
  prepareRooms({
    openControl: () => open("control"),
    openDocument: open,
    shownDocument: () => shown,
    isComposing: () => composing,
    isDestroyed: () => destroyed,
  });
const provider = (name: string) => rooms.get(name)!.provider;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  rooms = new Map();
  shown = "a";
  composing = false;
  destroyed = false;
});
afterEach(() => vi.useRealTimers());

describe("prepareRooms", () => {
  it("waits for the control room, then for the document on screen", async () => {
    let done = false;
    const result = start().finally(() => {
      done = true;
    });
    expect([...rooms.keys()]).toEqual(["control"]);
    provider("control").sync();
    await tick(50);
    expect([...rooms.keys()]).toEqual(["control", "a"]);
    expect(done).toBe(false);
    provider("a").sync();
    await tick(50);
    const ready = await result;
    expect([...(ready?.documents.keys() ?? [])]).toEqual(["a"]);
    // Whoever takes the rooms over adds listeners of their own.
    expect(provider("control").listeners() + provider("a").listeners()).toBe(0);
  });

  it("needs no document when none is open", async () => {
    shown = null;
    const result = start();
    provider("control").sync();
    await tick(50);
    expect((await result)?.documents.size).toBe(0);
  });

  it("follows a change of document meanwhile", async () => {
    const result = start();
    provider("control").sync();
    await tick(50);
    shown = "b";
    provider("a").sync();
    await tick(50);
    provider("b").sync();
    await tick(50);
    expect([...((await result)?.documents.keys() ?? [])]).toEqual(["a", "b"]);
  });

  it("does not wait for a document that is no longer the one on screen", async () => {
    const result = start();
    provider("control").sync();
    await tick(50);
    shown = "b";
    await tick(50);
    provider("b").sync();
    await tick(50);
    // "a" never arrived. It goes along, for its tab.
    expect([...((await result)?.documents.keys() ?? [])]).toEqual(["a", "b"]);
  });

  it.each(["control", "a"])(
    "gives up when the server refuses %s, and leaves nothing open",
    async (name) => {
      const result = start();
      if (name === "a") {
        provider("control").sync();
        await tick(50);
      }
      provider(name).emit("authenticationFailed");
      await tick(50);
      expect(await result).toBeNull();
      for (const room of rooms.values()) expect(room.provider.destroyed).toBe(true);
    },
  );

  it("gives up when the control room dropped while the document was awaited", async () => {
    const result = start();
    provider("control").sync();
    await tick(50);
    provider("control").synced = false;
    provider("a").sync();
    await tick(50);
    expect(await result).toBeNull();
  });

  it("gives up when the window closes", async () => {
    const result = start();
    destroyed = true;
    await tick(100);
    expect(await result).toBeNull();
    expect(provider("control").destroyed).toBe(true);
  });

  it("gives up on a server that never answers", async () => {
    const result = start();
    await tick(PREPARE_TIMEOUT_MS);
    expect(await result).toBeNull();
  });

  it("hands over a document that takes too long, as it is", async () => {
    const result = start();
    provider("control").sync();
    await tick(PREPARE_TIMEOUT_MS);
    expect((await result)?.documents.get("a")?.provider.synced).toBe(false);
  });

  it("waits for a word an input method is in the middle of", async () => {
    composing = true;
    let done = false;
    const result = start().finally(() => {
      done = true;
    });
    provider("control").sync();
    await tick(50);
    provider("a").sync();
    await tick(500);
    expect(done).toBe(false);
    composing = false;
    await tick(50);
    expect(await result).not.toBeNull();
  });
});

describe("onSynced", () => {
  it("answers at once for a provider that is in sync already, and again later", () => {
    const fake = new FakeProvider();
    const fn = vi.fn();
    onSynced(fake, fn);
    expect(fn).not.toHaveBeenCalled();
    fake.sync();
    expect(fn).toHaveBeenCalledOnce();
    const late = vi.fn();
    onSynced(fake, late);
    expect(late).toHaveBeenCalledExactlyOnceWith({ state: true });
  });
});
