// @vitest-environment happy-dom

/**
 * The side rail's frame, moved out of App.svelte with its styles (tech-debt plan
 * step D3). The move must not change one element or attribute, and the whole-app
 * mount test (`app-mount.svelte.test.ts`) only reaches the states App starts in.
 * This file reaches the rest: both sides pinned and collapsed, floating, closing,
 * the Console theme's missing edge strip, and the drag strip's keys.
 */

import { fireEvent, render } from "@testing-library/svelte";
import { createRawSnippet, flushSync } from "svelte";
import { describe, expect, it, vi } from "vitest";
import type { DragResizeState } from "../../src/client/hooks/useDragResize.svelte";
import RailShell from "../../src/client/layout/RailShell.svelte";
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH } from "../../src/client/panel-layout";

const snippet = (html: string) => createRawSnippet(() => ({ render: () => html }));

function drag(width = 300, dragging = false) {
  return {
    width,
    dragging,
    handleResizeStart: vi.fn(),
    handleResizeStep: vi.fn(),
  } as unknown as DragResizeState & {
    handleResizeStart: ReturnType<typeof vi.fn>;
    handleResizeStep: ReturnType<typeof vi.fn>;
  };
}

function mountRail(side: "left" | "right", over: Record<string, unknown> = {}) {
  const handlers = {
    onToggle: vi.fn(),
    onEnter: vi.fn(),
    onLeave: vi.fn(),
    onFocusIn: vi.fn(),
    onFocusOut: vi.fn(),
    onTransitionEnd: vi.fn(),
  };
  const props = {
    side,
    label: `${side} rail`,
    visible: true,
    animating: false,
    floating: false,
    floatClosing: false,
    pinSnap: false,
    drag: drag(),
    children: snippet('<p class="content">content</p>'),
    peek: snippet('<button class="peek">peek</button>'),
    ...handlers,
    ...over,
  };
  const { container } = render(RailShell, props);
  const shell = container.querySelector(".rail-shell") as HTMLElement;
  return { container, shell, handlers, props };
}

/** The elements the component renders, in document order, by what they are. */
const order = (container: Element): string[] =>
  [...container.querySelectorAll("*")].map(
    (el) =>
      el.getAttribute("data-testid") ??
      [...el.classList].filter((c) => !c.startsWith("svelte-"))[0] ??
      el.tagName.toLowerCase(),
  );

describe("RailShell, pinned open", () => {
  it("left: the shell, then its drag strip; the edge strip is the full layer's last child", () => {
    const { container, shell } = mountRail("left");
    expect(order(container)).toEqual([
      "rail-shell",
      "left-outline-rail",
      "content",
      "panel-edge-collapse-left",
      "peek",
      "left-panel-resize-handle",
    ]);
    expect(shell.className.replace(/\s*svelte-\S+/g, "")).toBe("rail-shell rail-shell-left");
    expect(shell.getAttribute("role")).toBe("complementary");
    expect(shell.getAttribute("aria-label")).toBe("left rail");
    expect(shell.getAttribute("style")).toBe("width: 300px;");
    expect(shell.hasAttribute("data-testid")).toBe(false);
    const full = shell.querySelector(".rail-full") as HTMLElement;
    expect(full.className.replace(/\s*svelte-\S+/g, "")).toBe("rail-full rail-full-left");
    expect(full.getAttribute("style")).toBe("width: 300px;");
    expect(shell.nextElementSibling?.getAttribute("data-testid")).toBe("left-panel-resize-handle");
  });

  it("right: the drag strip, then the shell; the edge strip is the full layer's first child", () => {
    const { container, shell } = mountRail("right");
    expect(order(container)).toEqual([
      "panel-resize-handle",
      "rail-shell",
      "rail-full",
      "panel-edge-collapse-right",
      "content",
      "peek",
    ]);
    // console-keys.css addresses the strip as `.rail-resize-handle:has(+ .rail-shell-right)`.
    expect(shell.previousElementSibling?.classList.contains("rail-resize-handle")).toBe(true);
    expect(shell.querySelector(".rail-full")?.hasAttribute("data-testid")).toBe(false);
  });

  it("the Console theme's left rail has no edge strip", () => {
    const { container } = mountRail("left", { showEdge: false });
    expect(container.querySelector(".panel-edge-collapse")).toBeNull();
  });

  it.each(["left", "right"] as const)(
    "the %s edge strip is a button outside the Tab order that toggles the rail",
    async (side) => {
      const { container, handlers } = mountRail(side);
      const edge = container.querySelector(
        `[data-testid="panel-edge-collapse-${side}"]`,
      ) as HTMLElement;
      expect(edge.className.replace(/\s*svelte-\S+/g, "")).toBe(
        `panel-edge-collapse panel-edge-collapse-${side}`,
      );
      expect(edge.getAttribute("role")).toBe("button");
      expect(edge.getAttribute("tabindex")).toBe("-1");
      expect(edge.getAttribute("aria-label")).toBe(`Hide ${side} panel`);
      await fireEvent.click(edge);
      expect(handlers.onToggle).toHaveBeenCalledOnce();
    },
  );
});

describe("RailShell, collapsed and floating", () => {
  it("collapsed: no inline width on the shell, no drag strip, the full layer keeps its width", () => {
    for (const side of ["left", "right"] as const) {
      const { container, shell } = mountRail(side, { visible: false });
      expect(shell.classList.contains("collapsed")).toBe(true);
      expect(shell.getAttribute("style") ?? "").toBe("");
      expect(container.querySelector(".rail-resize-handle")).toBeNull();
      expect(container.querySelector(".rail-float-shadow")).toBeNull();
      expect((shell.querySelector(".rail-full") as HTMLElement).getAttribute("style")).toBe(
        "width: 300px;",
      );
    }
  });

  it("floating: the test id, both classes, and the shadow before the full layer", () => {
    for (const side of ["left", "right"] as const) {
      const { shell } = mountRail(side, { visible: false, floating: true });
      expect(shell.getAttribute("data-testid")).toBe(`rail-float-${side}`);
      for (const c of ["collapsed", "floating", "rail-floating-chrome"]) {
        expect(shell.classList.contains(c), c).toBe(true);
      }
      expect(shell.classList.contains("float-closing")).toBe(false);
      const shadow = shell.firstElementChild as HTMLElement;
      expect(shadow.className.replace(/\s*svelte-\S+/g, "")).toBe(
        `rail-float-shadow rail-float-shadow-${side}`,
      );
      expect(shadow.getAttribute("aria-hidden")).toBe("true");
      expect(shadow.getAttribute("style")).toBe("width: 300px;");
      expect(shadow.nextElementSibling?.classList.contains("rail-full")).toBe(true);
    }
  });

  it("closing: the chrome and the shadow stay, the test id and `floating` go", () => {
    const { shell } = mountRail("left", { visible: false, floatClosing: true });
    expect(shell.hasAttribute("data-testid")).toBe(false);
    expect(shell.classList.contains("floating")).toBe(false);
    expect(shell.classList.contains("float-closing")).toBe(true);
    expect(shell.classList.contains("rail-floating-chrome")).toBe(true);
    expect(shell.querySelector(".rail-float-shadow")).not.toBeNull();
  });

  it("carries the one-frame and drag flags onto the shell", () => {
    const { shell } = mountRail("right", { animating: true, pinSnap: true, drag: drag(320, true) });
    for (const c of ["animating", "pin-snap", "dragging"]) {
      expect(shell.classList.contains(c), c).toBe(true);
    }
    expect(shell.getAttribute("style")).toBe("width: 320px;");
  });
});

describe("RailShell, live props", () => {
  it("follows the drag object's width and flag as they change, without a remount", () => {
    // A getter-backed object, as the real hook's is: a component that copied
    // `drag.width` once at mount would pass every test above and freeze here.
    const live = $state({ width: 300, dragging: false });
    const d = {
      get width() {
        return live.width;
      },
      get dragging() {
        return live.dragging;
      },
      handleResizeStart: vi.fn(),
      handleResizeStep: vi.fn(),
    } as unknown as DragResizeState;
    const { container, shell } = mountRail("left", { drag: d, floating: true });
    const handle = container.querySelector(".rail-resize-handle") as HTMLElement;
    const before = handle.getAttribute("aria-valuenow");

    live.width = 420;
    live.dragging = true;
    flushSync();

    expect(shell.getAttribute("style")).toBe("width: 420px;");
    for (const layer of [".rail-full", ".rail-float-shadow"]) {
      expect((shell.querySelector(layer) as HTMLElement).getAttribute("style"), layer).toBe(
        "width: 420px;",
      );
    }
    expect(shell.classList.contains("dragging")).toBe(true);
    // Same element: a width change must not re-create the strip under the pointer.
    expect(container.querySelector(".rail-resize-handle")).toBe(handle);
    expect(handle.getAttribute("aria-valuenow")).not.toBe(before);
  });

  it.each(["left", "right"] as const)(
    "%s: the drag strip comes and goes with `visible`, on the editor's side",
    async (side) => {
      const { props } = mountRail(side);
      const view = render(RailShell, { ...props, visible: false });
      const shell = view.container.querySelector(".rail-shell") as HTMLElement;
      expect(view.container.querySelector(".rail-resize-handle")).toBeNull();
      expect(shell.classList.contains("collapsed")).toBe(true);

      await view.rerender({ visible: true });
      const strip = view.container.querySelector(".rail-resize-handle");
      expect(strip).not.toBeNull();
      expect(side === "left" ? shell.nextElementSibling : shell.previousElementSibling).toBe(strip);
      expect(shell.classList.contains("collapsed")).toBe(false);

      await view.rerender({ visible: false });
      expect(view.container.querySelector(".rail-resize-handle")).toBeNull();
      expect(shell.classList.contains("collapsed")).toBe(true);
    },
  );
});

describe("RailShell, the shell's handlers", () => {
  it("a finger never starts the hover reveal", async () => {
    const { shell, handlers } = mountRail("right", {});
    await fireEvent(shell, new PointerEvent("pointerenter", { pointerType: "touch" }));
    expect(handlers.onEnter).not.toHaveBeenCalled();
  });

  it("passes pointer, focus and transition events to the owner, with the shell as currentTarget", async () => {
    let current: EventTarget | null = null;
    const onTransitionEnd = vi.fn((e: TransitionEvent) => {
      current = e.currentTarget;
    });
    // App's focus-out handler reads both targets to tell "left the rail" from
    // "moved inside it", so the event itself has to arrive.
    let focusOut: { current: EventTarget | null; type: string } | null = null;
    const onFocusOut = vi.fn((e: FocusEvent) => {
      focusOut = { current: e.currentTarget, type: e.type };
    });
    const { shell, handlers } = mountRail("left", { onTransitionEnd, onFocusOut });
    await fireEvent(shell, new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await fireEvent.mouseLeave(shell);
    await fireEvent.focusIn(shell.querySelector(".peek") as HTMLElement);
    await fireEvent.focusOut(shell.querySelector(".peek") as HTMLElement);
    await fireEvent(shell, new Event("transitionend"));
    expect(handlers.onEnter).toHaveBeenCalledOnce();
    expect(handlers.onLeave).toHaveBeenCalledOnce();
    expect(handlers.onFocusIn).toHaveBeenCalledOnce();
    expect(onFocusOut).toHaveBeenCalledOnce();
    expect(focusOut).toEqual({ current: shell, type: "focusout" });
    expect(onTransitionEnd).toHaveBeenCalledOnce();
    expect(current).toBe(shell);
  });
});

describe("RailShell, the drag strip", () => {
  it("is a slider that reports the width as a share of the allowed range", () => {
    const mid = Math.round((PANEL_MIN_WIDTH + PANEL_MAX_WIDTH) / 2);
    for (const side of ["left", "right"] as const) {
      const { container } = mountRail(side, { drag: drag(mid) });
      const handle = container.querySelector(".rail-resize-handle") as HTMLElement;
      expect(handle.getAttribute("role")).toBe("slider");
      expect(handle.getAttribute("aria-orientation")).toBe("horizontal");
      expect(handle.getAttribute("aria-label")).toBe(`Resize ${side} panel`);
      expect(handle.getAttribute("aria-valuemin")).toBe("0");
      expect(handle.getAttribute("aria-valuemax")).toBe("100");
      expect(handle.getAttribute("aria-valuenow")).toBe(
        String(Math.round(((mid - PANEL_MIN_WIDTH) / (PANEL_MAX_WIDTH - PANEL_MIN_WIDTH)) * 100)),
      );
      expect(handle.getAttribute("tabindex")).toBe("0");
      // #1396: geometry comes from the stylesheet, never an inline style.
      expect(handle.hasAttribute("style")).toBe(false);
    }
  });

  it("starts a drag on a press and keeps the focus where it was", async () => {
    const d = drag();
    const { container } = mountRail("left", { drag: d });
    const handle = container.querySelector(".rail-resize-handle") as HTMLElement;
    const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    await fireEvent(handle, down);
    expect(d.handleResizeStart).toHaveBeenCalledExactlyOnceWith(down);
    // Cancelling the pointerdown would drop the mousedown that closes an open menu.
    expect(down.defaultPrevented).toBe(false);
    expect(await fireEvent.mouseDown(handle)).toBe(false);
  });

  it.each([
    ["ArrowRight", 16],
    ["ArrowUp", 16],
    ["ArrowLeft", -16],
    ["ArrowDown", -16],
    ["PageUp", 80],
    ["PageDown", -80],
    ["Home", PANEL_MIN_WIDTH - 300],
    ["End", PANEL_MAX_WIDTH - 300],
  ])("%s steps the width by %i and keeps the key from the app's shortcuts", async (key, delta) => {
    const d = drag(300);
    const { container } = mountRail("right", { drag: d });
    const handle = container.querySelector(".rail-resize-handle") as HTMLElement;
    // Svelte delegates `keydown`, so a listener on an ancestor element cannot
    // show the stop; the event's own method can.
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    const stop = vi.spyOn(event, "stopPropagation");
    await fireEvent(handle, event);
    expect(d.handleResizeStep).toHaveBeenCalledExactlyOnceWith(delta);
    expect(event.defaultPrevented).toBe(true);
    expect(stop).toHaveBeenCalled();
  });

  it("leaves every other key alone", async () => {
    const d = drag();
    const { container } = mountRail("left", { drag: d });
    const delivered = await fireEvent.keyDown(
      container.querySelector(".rail-resize-handle") as HTMLElement,
      { key: "a" },
    );
    expect(d.handleResizeStep).not.toHaveBeenCalled();
    expect(delivered).toBe(true);
  });
});
