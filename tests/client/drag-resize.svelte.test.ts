import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDragResize } from "../../src/client/hooks/useDragResize.svelte.js";
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH } from "../../src/client/panel-layout.js";
import { PANEL_WIDTH_KEYS } from "../../src/shared/constants.js";

/** A side panel's width, dragged by a mouse, a pen or a finger. */

const START = 300;
let dispose: (() => void) | null = null;
let handle: HTMLElement;

beforeEach(() => {
  localStorage.clear();
  handle = document.createElement("div");
  document.body.append(handle);
});

afterEach(() => {
  dispose?.();
  dispose = null;
  handle.remove();
});

function setup(side: "left" | "right" = "left") {
  const world = $state({ visible: true });
  let drag!: ReturnType<typeof createDragResize>;
  dispose = $effect.root(() => {
    drag = createDragResize({ side, initialWidth: START, getVisible: () => world.visible });
  });
  flushSync();
  handle.onpointerdown = (e) => drag.handleResizeStart(e);
  return { world, drag, saved: () => localStorage.getItem(PANEL_WIDTH_KEYS[side]) };
}

function send(type: string, init: PointerEventInit = {}) {
  handle.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      pointerId: 1,
      isPrimary: true,
      pointerType: "touch",
      buttons: 1,
      ...init,
    }),
  );
}

describe("createDragResize", () => {
  it.each([
    ["left", 340],
    ["right", 260],
  ] as const)("the %s panel follows the pointer and saves on release", (side, width) => {
    const { drag, saved } = setup(side);
    send("pointerdown", { clientX: 100 });
    send("pointermove", { clientX: 140 });
    expect(drag.width).toBe(width);
    expect(drag.dragging).toBe(true);
    expect(saved()).toBeNull();
    send("pointerup", { clientX: 140, buttons: 0 });
    expect(drag.dragging).toBe(false);
    expect(saved()).toBe(String(width));
    send("pointermove", { clientX: 200 });
    expect(drag.width).toBe(width);
  });

  it("stays within the panel's limits", () => {
    const { drag } = setup();
    send("pointerdown", { clientX: 0 });
    send("pointermove", { clientX: 5000 });
    expect(drag.width).toBe(PANEL_MAX_WIDTH);
    send("pointermove", { clientX: -5000 });
    expect(drag.width).toBe(PANEL_MIN_WIDTH);
  });

  // The system takes a finger away without lifting it, and capture can be lost the same way.
  it.each(["pointercancel", "lostpointercapture"])(
    "%s ends the drag and keeps its width",
    (type) => {
      const { drag, saved } = setup();
      send("pointerdown", { clientX: 100 });
      send("pointermove", { clientX: 140 });
      send(type);
      expect(drag.dragging).toBe(false);
      expect(document.body.style.cursor).toBe("");
      expect(saved()).toBe("340");
    },
  );

  it("a second finger neither moves, ends nor restarts the drag", () => {
    const { drag } = setup();
    send("pointerdown", { clientX: 100 });
    send("pointerdown", { clientX: 500, pointerId: 2, isPrimary: false });
    send("pointermove", { clientX: 900, pointerId: 2, isPrimary: false });
    send("pointerup", { pointerId: 2, isPrimary: false, buttons: 0 });
    expect(drag.width).toBe(START);
    send("pointermove", { clientX: 110 });
    expect(drag.width).toBe(310);
  });

  it("another pointer's press ends a drag whose release was missed (#1426)", () => {
    const { drag } = setup();
    send("pointerdown", { clientX: 100 });
    send("pointerdown", { clientX: 100, pointerId: 2, pointerType: "mouse" });
    send("pointermove", { clientX: 400 });
    expect(drag.width).toBe(START);
    send("pointerup", { pointerId: 2, buttons: 0 });
    expect(drag.dragging).toBe(false);
  });

  it("captures the pointer that pressed", () => {
    setup();
    handle.setPointerCapture = vi.fn();
    send("pointerdown", { pointerId: 7 });
    expect(handle.setPointerCapture).toHaveBeenCalledExactlyOnceWith(7);
  });

  it("a right press is not a resize", () => {
    const { drag } = setup();
    send("pointerdown", { pointerType: "mouse", button: 2, buttons: 2 });
    expect(drag.dragging).toBe(false);
  });

  it("a move with no button down means the release was missed (#1426)", () => {
    const { drag } = setup();
    send("pointerdown", { clientX: 100 });
    send("pointermove", { clientX: 400, buttons: 0 });
    expect(drag.dragging).toBe(false);
    expect(drag.width).toBe(START);
  });

  it("hiding the panel abandons the drag without saving", () => {
    const { drag, world, saved } = setup();
    send("pointerdown", { clientX: 100 });
    send("pointermove", { clientX: 140 });
    world.visible = false;
    flushSync();
    expect(drag.dragging).toBe(false);
    send("pointerup", { buttons: 0 });
    expect(saved()).toBeNull();
    expect(document.body.style.userSelect).toBe("");
  });

  it("unmounting mid-drag gives the page its cursor back", () => {
    setup();
    send("pointerdown");
    dispose?.();
    dispose = null;
    expect(document.body.style.cursor).toBe("");
  });

  it("works when the pointer can't be captured", () => {
    const { drag } = setup();
    handle.setPointerCapture = vi.fn(() => {
      throw new DOMException("gone", "NotFoundError");
    });
    send("pointerdown", { clientX: 100 });
    send("pointermove", { clientX: 120 });
    expect(drag.width).toBe(320);
  });
});
