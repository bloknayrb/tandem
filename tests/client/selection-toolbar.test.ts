import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachSelectionToolbarListener,
  computeSelectionToolbarPosition,
  computeTouchToolbarPosition,
  SELECTION_POPUP_TOUCH_FORMAT_HEIGHT as KEYS,
  scrollMovesSelection,
} from "../../src/client/editor/toolbar/selection-toolbar";

describe("selection toolbar position", () => {
  // Cursor-anchored model (#798, Bryan 2026-06-03): the popup appears AT the
  // cursor point (anchorX/anchorY) and unrolls away from it — a 6px gap BELOW the
  // cursor by default, flipping ABOVE only when below would run off the viewport
  // bottom. Constants: MIN_TOP=48, EDGE_GAP=8, SELECTION_GAP=6, FLIP_HYSTERESIS=4.

  it("places the popup just below the cursor by default", () => {
    // Cursor mid-viewport → below fits, so the popup's top sits a gap under the
    // cursor and it unrolls downward. belowTop = anchorY + 6 = 206.
    const position = computeSelectionToolbarPosition({
      anchorX: 80,
      anchorY: 200,
      toolbarHeight: 40,
      toolbarWidth: 160,
      viewportHeight: 600,
      viewportWidth: 800,
    });

    expect(position.placement).toBe("below");
    expect(position.top).toBe(206);
    // Left edge pinned at the cursor X (fits, so no clamp).
    expect(position.left).toBe(80);
  });

  it("flips above the cursor when below would run off the viewport bottom", () => {
    // Cursor near the bottom: belowBottom = 560 + 6 + 40 = 606 > fitLimit
    // (600 - 8 - 4 = 588), so flip above. above-anchor pins the popup's BOTTOM a
    // gap above the cursor: bottom = 600 - (560 - 6) = 46.
    const position = computeSelectionToolbarPosition({
      anchorX: 80,
      anchorY: 560,
      toolbarHeight: 40,
      toolbarWidth: 160,
      viewportHeight: 600,
      viewportWidth: 800,
    });

    expect(position.placement).toBe("above");
    expect(position.bottom).toBe(46);
  });

  it("pins to the viewport bottom when neither below nor above fits", () => {
    // Tall popup, tiny viewport: below overflows (306 > 168) and above can't clear
    // MIN_TOP (aboveTop = 100 - 6 - 200 = -106 < 48). Pin to the bottom rather than
    // overlapping the chrome. maxTop = max(48, 180 - 200 - 8) = 48.
    const position = computeSelectionToolbarPosition({
      anchorX: 80,
      anchorY: 100,
      toolbarHeight: 200,
      toolbarWidth: 160,
      viewportHeight: 180,
      viewportWidth: 800,
    });

    expect(position.top).toBe(48);
    expect(position.placement).toBe("below");
  });

  it("applies flip hysteresis at the below/above boundary", () => {
    // anchorY = 546 → belowBottom = 546 + 6 + 40 = 592. Entry into below needs
    // belowBottom <= fitLimit - H = 592 - 4 = 588; 592 > 588, so a FRESH compute
    // (no prior placement) flips above (aboveTop = 546 - 6 - 40 = 500 >= 48).
    const args = {
      anchorX: 80,
      anchorY: 546,
      toolbarHeight: 40,
      toolbarWidth: 160,
      viewportHeight: 600,
      viewportWidth: 800,
    } as const;
    const fresh = computeSelectionToolbarPosition(args);
    expect(fresh.placement).toBe("above");

    // Once placed below, the exit threshold is sticky: belowBottom <= fitLimit + H
    // = 592 + 4 = 596; 592 <= 596, so it STAYS below. This is the load-bearing
    // assertion preventing per-frame flicker when a keyboard extend nudges the
    // anchor across the boundary.
    const stickyBelow = computeSelectionToolbarPosition({ ...args, previousPlacement: "below" });
    expect(stickyBelow.placement).toBe("below");
    // belowTop = 546 + 6 = 552.
    expect(stickyBelow.top).toBe(552);
  });

  it("returns a height-independent `bottom` anchor for above placement (#798 A26 morph)", () => {
    // The A26 morph grows an above-placed popup UPWARD by rendering CSS `bottom`
    // (pinned a gap above the cursor) instead of a height-dependent `top`. `bottom`
    // must NOT vary with toolbarHeight — that's what lets the popup animate its
    // height without repositioning.
    const base = {
      anchorX: 80,
      anchorY: 560,
      toolbarWidth: 160,
      viewportHeight: 600,
      viewportWidth: 800,
    } as const;
    const shortPopup = computeSelectionToolbarPosition({ ...base, toolbarHeight: 80 });
    const tallPopup = computeSelectionToolbarPosition({ ...base, toolbarHeight: 200 });

    // bottom = viewportHeight - (anchorY - SELECTION_GAP) = 600 - (560 - 6) = 46.
    expect(shortPopup.placement).toBe("above");
    expect(shortPopup.bottom).toBe(46);
    // Identical regardless of popup height — the load-bearing invariant.
    expect(tallPopup.bottom).toBe(shortPopup.bottom);
  });

  it("stays on screen when the cursor is far below the window", () => {
    const { placement, bottom } = computeSelectionToolbarPosition({
      anchorX: 100,
      anchorY: 5000,
      toolbarHeight: 240,
      toolbarWidth: 300,
      viewportHeight: 900,
      viewportWidth: 1200,
    });
    expect(placement).toBe("above");
    expect(bottom).toBe(8);
  });

  it("left-anchors the popup at the cursor X so the pills unroll rightward (#798)", () => {
    // Cursor-origin unroll: the popup's LEFT edge sits at `anchorX` (the user's
    // cursor), not centered. A cursor well to the right of the viewport's middle
    // still anchors at the cursor (it fits: 420 + 160 = 580 < 800 - 8).
    const position = computeSelectionToolbarPosition({
      anchorX: 420,
      anchorY: 300,
      toolbarHeight: 40,
      toolbarWidth: 160,
      viewportHeight: 600,
      viewportWidth: 800,
    });

    expect(position.left).toBe(420);
  });

  it("clamps the toolbar to the viewport left edge", () => {
    // Cursor off the left edge → left edge pinned at EDGE_GAP=8.
    const position = computeSelectionToolbarPosition({
      anchorX: -40,
      anchorY: 180,
      toolbarHeight: 40,
      toolbarWidth: 200,
      viewportHeight: 500,
      viewportWidth: 800,
    });

    expect(position.left).toBe(8);
  });

  it("clamps the toolbar to the viewport right edge", () => {
    // Cursor near the right edge → popup pushed left so its full width stays on
    // screen: maxLeft = viewportWidth - EDGE_GAP - toolbarWidth = 300 - 8 - 200 = 92.
    const position = computeSelectionToolbarPosition({
      anchorX: 290,
      anchorY: 180,
      toolbarHeight: 40,
      toolbarWidth: 200,
      viewportHeight: 500,
      viewportWidth: 300,
    });

    expect(position.left).toBe(92);
  });
});

describe("the popup brought up by a finger", () => {
  const args = {
    anchorX: 80,
    toolbarHeight: KEYS,
    toolbarWidth: 160,
    viewportHeight: 900,
    viewportWidth: 800,
  };
  const rows = (top: number, bottom = top + 20) => ({ top, bottom });
  const TOP = 48;

  it("stands above the selected rows, by its bottom edge", () => {
    const at = computeTouchToolbarPosition(args, rows(400), TOP);
    expect(at).toMatchObject({ placement: "above", left: 80, bottom: 900 - 392 });
  });

  it("stands under the rows and the handles where it can't reach above", () => {
    const at = computeTouchToolbarPosition(args, rows(100, 160), TOP);
    expect(at).toMatchObject({ placement: "below", top: 196 });
  });

  it("stays on screen when the rows are below the window", () => {
    const at = computeTouchToolbarPosition(args, rows(1200), TOP);
    expect(at).toMatchObject({ placement: "above", bottom: 8 });
  });

  it("stays above while it fits exactly, and doesn't start there", () => {
    const exact = rows(TOP + KEYS + 8);
    const above = { ...args, previousPlacement: "above" as const };
    expect(computeTouchToolbarPosition(above, exact, TOP).placement).toBe("above");
    expect(computeTouchToolbarPosition(args, exact, TOP).placement).toBe("below");
  });
});

describe("selection toolbar listener", () => {
  it("subscribes only to selectionUpdate", () => {
    const on = vi.fn();
    const off = vi.fn();
    const editor = { on, off } as const;
    const handler = vi.fn();

    const cleanup = attachSelectionToolbarListener(editor, handler);

    expect(on).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledWith("selectionUpdate", handler);
    expect(off).not.toHaveBeenCalled();

    cleanup();

    expect(off).toHaveBeenCalledTimes(1);
    expect(off).toHaveBeenCalledWith("selectionUpdate", handler);
  });
});

describe("scrollMovesSelection", () => {
  // Attached to the body so `document.contains(editor)` holds; removed after
  // each case so the shells do not accumulate across the file.
  afterEach(() => {
    document.body.replaceChildren();
  });

  // Layout under test: shell > (scroller > editor > codeBlock) + (rail > chat).
  function layout() {
    const shell = document.createElement("div");
    const scroller = document.createElement("div");
    const editor = document.createElement("div");
    const codeBlock = document.createElement("pre");
    const rail = document.createElement("div");
    const chat = document.createElement("div");
    editor.append(codeBlock);
    scroller.append(editor);
    rail.append(chat);
    shell.append(scroller, rail);
    document.body.append(shell);
    return { shell, scroller, editor, codeBlock, rail, chat };
  }

  it("dismisses for the document, an ancestor scroller, and a scroller inside the editor", () => {
    const { shell, scroller, editor, codeBlock } = layout();
    expect(scrollMovesSelection(document, editor)).toBe(true);
    expect(scrollMovesSelection(shell, editor)).toBe(true);
    expect(scrollMovesSelection(scroller, editor)).toBe(true);
    expect(scrollMovesSelection(editor, editor)).toBe(true);
    expect(scrollMovesSelection(codeBlock, editor)).toBe(true);
  });

  it("ignores a sibling panel scrolling (the chat panel and the rail around it)", () => {
    const { editor, rail, chat } = layout();
    expect(scrollMovesSelection(rail, editor)).toBe(false);
    expect(scrollMovesSelection(chat, editor)).toBe(false);
  });

  it("falls back to dismissing for a target it cannot place", () => {
    const { editor } = layout();
    expect(scrollMovesSelection(null, editor)).toBe(true);
    expect(scrollMovesSelection(window, editor)).toBe(true);
  });
});
