import type { Transaction } from "@tiptap/pm/state";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSelectionProximityFade } from "../../src/client/editor/toolbar/selection-proximity.svelte";

/**
 * The selection popup's proximity fade, driven with synthetic events. Geometry
 * is stubbed (happy-dom has no layout) and rAF is a manual queue, so every
 * recompute happens exactly where a test flushes it.
 *
 * Pins the two cases the cloud review of PR 2740 found, each a way a popup
 * fades or stays solid with nobody asking for it:
 *  - the first pointermove after an appearance is only a baseline, because the
 *    last known point is null or stale then and an engine's no-motion
 *    pointermove after a layout change would otherwise fade a keyboard user's
 *    popup;
 *  - keyboard focus inside holds the popup solid, focus arriving after a
 *    pointer press does not (a mouse pick in the Display menu hands focus back
 *    to its trigger).
 */

let frames: FrameRequestCallback[] = [];
/** `noteSelection` resets on a microtask (it runs inside Tiptap's handler). */
async function flushMicrotasks() {
  await Promise.resolve();
  flushSync();
}
function flushFrames() {
  const run = frames;
  frames = [];
  for (const cb of run) cb(0);
  flushSync();
}

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function mount() {
  const el = document.createElement("div");
  const button = document.createElement("button");
  el.append(button);
  document.body.append(el);
  el.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, x: 0, y: 0 }) as DOMRect;
  let fade!: ReturnType<typeof createSelectionProximityFade>;
  cleanups.push(
    $effect.root(() => {
      fade = createSelectionProximityFade({
        el: () => el,
        pinned: () => false,
        position: () => 0,
      });
    }),
  );
  flushSync();
  return { el, button, fade };
}

function move(x: number, y: number) {
  document.dispatchEvent(
    new PointerEvent("pointermove", { clientX: x, clientY: y, pointerType: "mouse" }),
  );
  flushFrames();
}

describe("selection popup proximity fade", () => {
  it("takes the first pointermove after an appearance as a baseline, not as motion", () => {
    const { fade } = mount();
    move(500, 500);
    expect(fade.opacity).toBe(1);
    // The same point again is no motion.
    move(500, 500);
    expect(fade.opacity).toBe(1);
    // Real movement fades it.
    move(520, 500);
    expect(fade.opacity).toBe(0);
    expect(fade.ghost).toBe(true);
  });

  it("holds the popup solid while keyboard focus is inside it", () => {
    const { button, fade } = mount();
    move(500, 500);
    move(520, 500);
    expect(fade.opacity).toBe(0);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    button.focus();
    flushSync();
    expect(fade.opacity).toBe(1);
    expect(fade.ghost).toBe(false);
    // Moving the mouse while keyboard focus stays inside does not fade it.
    move(540, 500);
    expect(fade.opacity).toBe(1);
  });

  it("does not hold the popup for focus that followed a pointer press", () => {
    const { button, fade } = mount();
    move(500, 500);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    document.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    button.focus();
    move(520, 500);
    expect(fade.opacity).toBe(0);
  });

  it("does not count a shortcut pressed while mouse-placed focus sits inside", () => {
    const { button, fade } = mount();
    move(500, 500);
    document.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    button.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true }));
    move(520, 500);
    expect(fade.opacity).toBe(0);
  });

  it("holds the popup while a menu it owns is open, wherever the mouse is", () => {
    const { button, fade } = mount();
    move(500, 500);
    button.setAttribute("aria-expanded", "true");
    move(520, 500);
    expect(fade.opacity).toBe(1);
    expect(fade.ghost).toBe(false);
    button.setAttribute("aria-expanded", "false");
    move(540, 500);
    expect(fade.opacity).toBe(0);
  });

  it("ignores a collaborator's selection remap but not this tab's own undo", async () => {
    const { fade } = mount();
    move(500, 500);
    move(520, 500);
    expect(fade.opacity).toBe(0);
    const tr = (meta: object) => ({ getMeta: () => meta }) as unknown as Transaction;

    fade.noteSelection(3, 9, tr({ isChangeOrigin: true }));
    await flushMicrotasks();
    expect(fade.opacity).toBe(0);

    fade.noteSelection(4, 9, tr({ isChangeOrigin: true, isUndoRedoOperation: true }));
    await flushMicrotasks();
    expect(fade.opacity).toBe(1);
  });
});
