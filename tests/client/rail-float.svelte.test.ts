import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRailFloat } from "../../src/client/layout/rail-float.svelte.js";

/**
 * The side rails' hover-float lifecycle, driven with fake timers.
 *
 * Until tech-debt step D3.3 this state machine lived in `App.svelte` and only
 * E2E reached it (`rail-float-reveal`, `chat-reveal`, `themed-context-menu`).
 * Those cover the right rail; the left rail's takeover, the pin snap's one
 * frame, reduced motion and timer teardown had no test at all.
 *
 * Harness rules, as in `rail-content.svelte.test.ts`: every injected source is
 * `$state`-backed, and a record's reactivity is checked by an `$effect` that
 * records what it SEES, never by reading the value back.
 */

const ENTER = 120;
const LEAVE = 180;
const CLOSE = 300;

let dispose: (() => void) | null = null;
let frames: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    frames.push(cb);
    return frames.length;
  });
});

afterEach(() => {
  dispose?.();
  dispose = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(initial: { leftVisible?: boolean; rightVisible?: boolean } = {}) {
  const world = $state({
    leftVisible: initial.leftVisible ?? false,
    rightVisible: initial.rightVisible ?? false,
    hoverReveal: true,
    reduceMotion: false,
    menuOpen: false,
    revealOpen: false,
  });
  let float!: ReturnType<typeof createRailFloat>;
  const seen = { floating: [] as string[], closing: [] as string[], pinSnap: [] as string[] };
  dispose = $effect.root(() => {
    float = createRailFloat({
      visible: (side) => (side === "left" ? world.leftVisible : world.rightVisible),
      hoverReveal: () => world.hoverReveal,
      reduceMotion: () => world.reduceMotion,
      menuOpen: () => world.menuOpen,
      revealOpen: () => world.revealOpen,
    });
    for (const key of ["floating", "closing", "pinSnap"] as const) {
      $effect(() => {
        seen[key].push(`${float[key].left}/${float[key].right}`);
      });
    }
  });
  flushSync();
  return { world, float, seen };
}

/** Hover long enough to float. */
function floatSide(float: ReturnType<typeof createRailFloat>, side: "left" | "right") {
  float.enter(side);
  vi.advanceTimersByTime(ENTER);
}

function focusOutEvent(shell: HTMLElement, relatedTarget: Node | null): FocusEvent {
  return { currentTarget: shell, relatedTarget } as unknown as FocusEvent;
}

describe("rail hover-float: enter and leave", () => {
  it("floats after the enter delay and not before", () => {
    const { float } = setup();
    float.enter("right");
    vi.advanceTimersByTime(ENTER - 1);
    expect(float.floating.right).toBe(false);
    vi.advanceTimersByTime(1);
    expect(float.floating.right).toBe(true);
    expect(float.floating.left).toBe(false);
  });

  it("leaving before the enter delay never floats", () => {
    const { float } = setup();
    float.enter("right");
    vi.advanceTimersByTime(ENTER - 20);
    float.leave("right");
    vi.advanceTimersByTime(1000);
    expect(float.floating.right).toBe(false);
    expect(float.closing.right).toBe(false);
  });

  it("hides after the leave delay, slides out for the close time, then is idle", () => {
    const { float } = setup();
    floatSide(float, "right");
    float.leave("right");
    vi.advanceTimersByTime(LEAVE - 1);
    expect(float.floating.right).toBe(true);
    vi.advanceTimersByTime(1);
    expect(float.floating.right).toBe(false);
    expect(float.closing.right).toBe(true);
    vi.advanceTimersByTime(CLOSE - 1);
    expect(float.closing.right).toBe(true);
    vi.advanceTimersByTime(1);
    expect(float.closing.right).toBe(false);
  });

  it("a click within the enter delay pins the rail and no float follows", () => {
    const { float } = setup();
    float.enter("right");
    vi.advanceTimersByTime(ENTER - 20);
    float.pinFrom("right");
    vi.advanceTimersByTime(1000);
    expect(float.floating.right).toBe(false);
  });

  it("re-entering before the leave delay keeps the float", () => {
    const { float } = setup();
    floatSide(float, "right");
    float.leave("right");
    vi.advanceTimersByTime(LEAVE - 20);
    float.enter("right");
    vi.advanceTimersByTime(1000);
    expect(float.floating.right).toBe(true);
    expect(float.closing.right).toBe(false);
  });

  it("re-entering while it slides out snaps back at once and the old close timer does nothing", () => {
    const { float } = setup();
    floatSide(float, "right");
    float.leave("right");
    vi.advanceTimersByTime(LEAVE + 100);
    expect(float.closing.right).toBe(true);
    float.enter("right");
    // No enter delay: the panel is still on screen.
    expect(float.floating.right).toBe(true);
    expect(float.closing.right).toBe(false);
    vi.advanceTimersByTime(CLOSE);
    expect(float.floating.right).toBe(true);
  });

  it("never floats a pinned rail, or with hover reveal off", () => {
    const { float, world } = setup({ rightVisible: true });
    floatSide(float, "right");
    expect(float.floating.right).toBe(false);
    world.hoverReveal = false;
    floatSide(float, "left");
    expect(float.floating.left).toBe(false);
  });
});

describe("rail hover-float: what skips the slide-out", () => {
  function leaveAndWait(float: ReturnType<typeof createRailFloat>, side: "left" | "right") {
    float.leave(side);
    vi.advanceTimersByTime(LEAVE);
  }

  it("the in-app reduce-motion setting", () => {
    const { float, world } = setup();
    floatSide(float, "right");
    world.reduceMotion = true;
    leaveAndWait(float, "right");
    expect(float.floating.right).toBe(false);
    expect(float.closing.right).toBe(false);
  });

  it("the OS reduce-motion query, with the setting off", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
    }));
    const { float } = setup();
    floatSide(float, "left");
    leaveAndWait(float, "left");
    expect(float.floating.left).toBe(false);
    expect(float.closing.left).toBe(false);
  });

  it("a rail that was pinned while floated", () => {
    const { float, world } = setup();
    floatSide(float, "right");
    world.rightVisible = true;
    flushSync();
    leaveAndWait(float, "right");
    expect(float.closing.right).toBe(false);
  });

  it("an open reveal, on the right rail only", () => {
    const { float, world } = setup();
    floatSide(float, "right");
    floatSide(float, "left");
    world.revealOpen = true;
    leaveAndWait(float, "right");
    leaveAndWait(float, "left");
    expect(float.closing.right).toBe(false);
    // The reveal is drawn in the right shell; the left retreat still animates.
    expect(float.closing.left).toBe(true);
  });
});

describe("rail hover-float: focus and menus hold it open", () => {
  it("focus inside holds the float after the pointer leaves", () => {
    const { float } = setup();
    floatSide(float, "right");
    float.focusIn("right");
    float.leave("right");
    vi.advanceTimersByTime(1000);
    expect(float.floating.right).toBe(true);
  });

  it("focus leaving with the pointer outside hides at once, with no leave delay", () => {
    const { float } = setup();
    const shell = document.createElement("div");
    floatSide(float, "right");
    float.focusIn("right");
    float.leave("right");
    vi.advanceTimersByTime(LEAVE);
    float.focusOut("right", focusOutEvent(shell, null));
    expect(float.floating.right).toBe(false);
    expect(float.closing.right).toBe(true);
  });

  it("focus leaving with the pointer still inside holds", () => {
    const { float } = setup();
    const shell = document.createElement("div");
    floatSide(float, "right");
    float.focusIn("right");
    float.focusOut("right", focusOutEvent(shell, null));
    expect(float.floating.right).toBe(true);
  });

  it("focus moving within the shell is not a focus-out", () => {
    const { float } = setup();
    const shell = document.createElement("div");
    const inner = shell.appendChild(document.createElement("button"));
    floatSide(float, "right");
    float.focusIn("right");
    float.leave("right");
    vi.advanceTimersByTime(LEAVE);
    float.focusOut("right", focusOutEvent(shell, inner));
    vi.advanceTimersByTime(1000);
    expect(float.floating.right).toBe(true);
  });

  it("an open menu holds the float; closing it judges the float as a fresh leave", () => {
    const { float, world } = setup();
    floatSide(float, "right");
    world.menuOpen = true;
    float.leave("right");
    vi.advanceTimersByTime(1000);
    expect(float.floating.right).toBe(true);

    world.menuOpen = false;
    float.menuClosed();
    vi.advanceTimersByTime(LEAVE - 1);
    expect(float.floating.right).toBe(true);
    vi.advanceTimersByTime(1);
    expect(float.floating.right).toBe(false);
  });

  it("a menu closing leaves alone a side the pointer is still inside", () => {
    const { float } = setup();
    floatSide(float, "left");
    float.menuClosed();
    vi.advanceTimersByTime(1000);
    expect(float.floating.left).toBe(true);
  });
});

describe("rail hover-float: called from outside", () => {
  it("dropRight ends the right float, cancels a pending enter, and leaves the left alone", () => {
    const { float } = setup();
    floatSide(float, "left");
    floatSide(float, "right");
    float.dropRight();
    expect(float.floating.right).toBe(false);
    expect(float.floating.left).toBe(true);

    float.leave("right");
    vi.advanceTimersByTime(LEAVE);
    float.enter("right");
    float.dropRight();
    vi.advanceTimersByTime(1000);
    expect(float.floating.right).toBe(false);
  });

  it("cancelClose ends a retreat and clears its timer", () => {
    const { float } = setup();
    floatSide(float, "right");
    float.leave("right");
    vi.advanceTimersByTime(LEAVE + 250);
    expect(float.closing.right).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    float.cancelClose("right");
    expect(float.closing.right).toBe(false);
    // Left alive, the timer would end a LATER retreat 50 ms from now.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a retreat that starts while an older one's timer is live is not cut short by it", () => {
    const { float } = setup();
    floatSide(float, "right");
    float.leave("right");
    vi.advanceTimersByTime(LEAVE + 200);
    // Back in (the float returns at once), and out again 100 ms before the
    // first retreat's timer was due.
    float.enter("right");
    expect(vi.getTimerCount()).toBe(0);
    float.leave("right");
    vi.advanceTimersByTime(LEAVE);
    expect(float.closing.right).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(CLOSE - 1);
    expect(float.closing.right).toBe(true);
    vi.advanceTimersByTime(1);
    expect(float.closing.right).toBe(false);
  });

  it("a second leave restarts the leave delay instead of stacking a timer", () => {
    const { float } = setup();
    floatSide(float, "right");
    float.leave("right");
    vi.advanceTimersByTime(LEAVE - 10);
    float.leave("right");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(LEAVE - 1);
    expect(float.floating.right).toBe(true);
    vi.advanceTimersByTime(1);
    expect(float.floating.right).toBe(false);
  });

  it("pinFrom snaps a floated rail for one frame and ends the float", () => {
    const { float } = setup();
    floatSide(float, "left");
    float.pinFrom("left");
    expect(float.floating.left).toBe(false);
    expect(float.pinSnap.left).toBe(true);
    expect(frames).toHaveLength(1);
    frames[0]();
    expect(float.pinSnap.left).toBe(false);
  });

  it("pinFrom on a rail that is not floated sets no snap", () => {
    const { float } = setup();
    float.pinFrom("right");
    expect(float.pinSnap.right).toBe(false);
    expect(frames).toHaveLength(0);
  });
});

describe("rail hover-float: a rail that opens takes over from its float", () => {
  it("the left rail becoming visible ends its float, its retreat and a pending enter", () => {
    const { float, world } = setup();
    floatSide(float, "left");
    world.leftVisible = true;
    flushSync();
    expect(float.floating.left).toBe(false);

    world.leftVisible = false;
    flushSync();
    floatSide(float, "left");
    float.leave("left");
    vi.advanceTimersByTime(LEAVE);
    expect(float.closing.left).toBe(true);
    world.leftVisible = true;
    flushSync();
    expect(float.closing.left).toBe(false);

    world.leftVisible = false;
    flushSync();
    float.enter("left");
    world.leftVisible = true;
    flushSync();
    world.leftVisible = false;
    flushSync();
    vi.advanceTimersByTime(1000);
    expect(float.floating.left).toBe(false);
  });

  // The LEFT rail closing has no case of its own: while it is open nothing can
  // float, retreat or wait to float on the left (`enter` returns at once, and
  // the takeover ended whatever there was), so there is no state a
  // wrongly-firing takeover could end.
  it("only the rail's own visibility takes over: other changes leave a float alone", () => {
    const { float, world } = setup();
    floatSide(float, "left");
    // Dependencies the effect could wrongly track.
    world.hoverReveal = false;
    world.menuOpen = true;
    world.revealOpen = true;
    world.rightVisible = true;
    flushSync();
    expect(float.floating.left).toBe(true);
  });

  it("a rail that stays open does not keep ending things", () => {
    const { float, world } = setup({ leftVisible: true });
    // Pinned, so no float can start; a retreat can still be in flight from a
    // pin made mid-slide. The effect must not re-run and cancel on every flush.
    world.leftVisible = false;
    flushSync();
    floatSide(float, "left");
    float.leave("left");
    vi.advanceTimersByTime(LEAVE);
    expect(float.closing.left).toBe(true);
    world.reduceMotion = true;
    flushSync();
    expect(float.closing.left).toBe(true);
  });

  it("a left rail already visible at creation takes nothing over", () => {
    const { float, world } = setup({ leftVisible: true });
    world.leftVisible = false;
    flushSync();
    floatSide(float, "left");
    expect(float.floating.left).toBe(true);
  });

  it("the RIGHT rail becoming visible does not end its float (the toggle does that)", () => {
    // Kept as it was in App.svelte: only the left side has the takeover effect.
    // Making the two sides alike is a behaviour change, not a tidy-up.
    const { float, world } = setup();
    floatSide(float, "right");
    world.rightVisible = true;
    flushSync();
    expect(float.floating.right).toBe(true);
  });
});

describe("rail hover-float: reactivity and teardown", () => {
  it("an effect subscribed to each record sees its changes", () => {
    const { float, seen } = setup();
    floatSide(float, "right");
    flushSync();
    float.pinFrom("right");
    flushSync();
    frames[0]();
    flushSync();
    floatSide(float, "right");
    flushSync();
    float.leave("right");
    vi.advanceTimersByTime(LEAVE);
    flushSync();
    vi.advanceTimersByTime(CLOSE);
    flushSync();
    expect(seen.floating).toEqual([
      "false/false",
      "false/true",
      "false/false",
      "false/true",
      "false/false",
    ]);
    expect(seen.pinSnap).toEqual(["false/false", "false/true", "false/false"]);
    expect(seen.closing).toEqual(["false/false", "false/true", "false/false"]);
  });

  it("teardown clears every pending timer, both kinds on both sides", () => {
    for (const [closing, hovering] of [
      ["left", "right"],
      ["right", "left"],
    ] as const) {
      const { float } = setup();
      floatSide(float, closing);
      float.leave(closing);
      vi.advanceTimersByTime(LEAVE);
      float.enter(hovering);
      expect(vi.getTimerCount()).toBe(2);
      dispose?.();
      dispose = null;
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
