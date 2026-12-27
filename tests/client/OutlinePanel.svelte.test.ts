// @vitest-environment happy-dom

import { render } from "@testing-library/svelte";
import type { ComponentProps } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import OutlinePanel from "../../src/client/components/OutlinePanel.svelte";
import PanelSlot from "../../src/client/components/PanelSlot.svelte";
import { headingCollapseKey } from "../../src/client/editor/extensions/heading-collapse";
import type { HeadingEntry } from "../../src/client/utils/headings";

/**
 * #832: `headings` is now a prop (computed once upstream by `createHeadings`
 * in App.svelte) instead of something OutlinePanel walks itself. These tests
 * cover the render side of that change and the local-state clamp effect that
 * had to survive the extraction — see the `untrack()` comment in the
 * component for why dropping it reproduces effect_update_depth_exceeded.
 */
function heading(level: number, text: string, pos: number): HeadingEntry {
  return { level, text, pos };
}

function baseProps(overrides: Partial<ComponentProps<typeof OutlinePanel>> = {}) {
  return {
    editor: null,
    headings: [] as HeadingEntry[],
    ...overrides,
  };
}

describe("OutlinePanel headings prop (#832)", () => {
  it("shows the empty state when there are no headings", () => {
    const { getByText, queryAllByRole } = render(OutlinePanel, { props: baseProps() });

    expect(getByText("No headings")).toBeTruthy();
    expect(queryAllByRole("button")).toHaveLength(0);
  });

  it("renders one button per heading, tagged with its level", () => {
    const headings = [heading(1, "Intro", 0), heading(2, "Details", 10), heading(3, "Notes", 20)];
    const { container } = render(OutlinePanel, { props: baseProps({ headings }) });

    expect(container.querySelector('[data-testid="outline-heading-1-0"]')?.textContent).toContain(
      "Intro",
    );
    expect(container.querySelector('[data-testid="outline-heading-2-1"]')?.textContent).toContain(
      "Details",
    );
    expect(container.querySelector('[data-testid="outline-heading-3-2"]')?.textContent).toContain(
      "Notes",
    );
  });

  it("survives the heading count shrinking across a rerender (untrack clamp)", async () => {
    const headings = [heading(1, "A", 0), heading(1, "B", 10), heading(1, "C", 20)];
    const { rerender, container } = render(OutlinePanel, { props: baseProps({ headings }) });

    // Would throw effect_update_depth_exceeded if the itemEls/focusedIndex
    // clamp effect ever tracked its own write-back instead of using untrack().
    await expect(rerender(baseProps({ headings: [heading(1, "A", 0)] }))).resolves.not.toThrow();

    expect(container.querySelectorAll('[data-testid^="outline-heading-"]')).toHaveLength(1);
  });
});

describe("document positions, asked for through PanelSlot (#832)", () => {
  // PanelSlot forwards the outline's props by hand, once per branch.
  it.each([
    { visible: true, showPositions: true, shown: true },
    { visible: undefined, showPositions: true, shown: true },
    { visible: true, showPositions: false, shown: false },
  ])("visible=$visible, showPositions=$showPositions", ({ visible, showPositions, shown }) => {
    const { container } = render(PanelSlot, {
      props: {
        kind: "outline",
        visible,
        ...baseProps({ headings: [heading(1, "Intro", 42)] }),
        onSectionChange: () => {},
        showPositions,
      },
    });
    expect(container.querySelector('[title="Document position"]') !== null).toBe(shown);
  });
});

describe("OutlinePanel current section while typing", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("measures the headings once after a run of document resizes, not on each", () => {
    vi.useFakeTimers();
    let resize = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const coordsAtPos = vi.fn(() => ({ top: 0 }));
    const scroller = document.createElement("div");
    scroller.className = "editor-scroll";
    const dom = scroller.appendChild(document.createElement("div"));
    const editor = {
      isDestroyed: false,
      state: { doc: { content: { size: 1 } } },
      view: { dom, coordsAtPos },
      on() {},
      off() {},
    } as unknown as ComponentProps<typeof OutlinePanel>["editor"];
    const { unmount } = render(OutlinePanel, {
      props: baseProps({ editor, headings: [heading(1, "A", 0)], onSectionChange: () => {} }),
    });
    coordsAtPos.mockClear();

    for (let i = 0; i < 5; i++) resize();
    expect(coordsAtPos).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(coordsAtPos).toHaveBeenCalledTimes(1);

    resize();
    unmount();
    vi.advanceTimersByTime(200);
    expect(coordsAtPos).toHaveBeenCalledTimes(1);
  });
});

describe("OutlinePanel current section at the top of the document", () => {
  it.each([
    { opens: "with a heading", pos: 0, expected: 0 },
    { opens: "with text above the first heading", pos: 12, expected: -1 },
  ])("a document that opens $opens", ({ pos, expected }) => {
    const editor = {
      isDestroyed: false,
      state: { doc: { content: { size: 20 } } },
      // Below the threshold: the page's own top margin.
      view: { dom: document.createElement("div"), coordsAtPos: () => ({ top: 90 }) },
      on() {},
      off() {},
    } as unknown as ComponentProps<typeof OutlinePanel>["editor"];
    const onSectionChange = vi.fn();
    render(OutlinePanel, {
      props: baseProps({ editor, headings: [heading(1, "A", pos)], onSectionChange }),
    });
    expect(onSectionChange).toHaveBeenLastCalledWith(expected);
  });
});

describe("OutlinePanel current section with collapsed and undrawn headings", () => {
  const zero = { top: 0, bottom: 0, left: 0, right: 0 };
  /** Heading positions the panel measured, in order. */
  const measured: number[] = [];

  function spyEditor(opts: {
    coords: Record<number, { top: number; bottom: number; left: number; right: number }>;
    boxes?: Record<number, { top: number; width: number; height: number }>;
    collapse?: unknown;
  }) {
    const dom = document.createElement("div");
    measured.length = 0;
    return {
      isDestroyed: false,
      state: {
        doc: { content: { size: 100 } },
        ...(opts.collapse
          ? { [(headingCollapseKey as unknown as { key: string }).key]: opts.collapse }
          : {}),
      },
      view: {
        dom,
        coordsAtPos: (pos: number) => {
          measured.push(pos - 1);
          return opts.coords[pos - 1] ?? zero;
        },
        nodeDOM: (pos: number) =>
          opts.boxes?.[pos] ? { getBoundingClientRect: () => opts.boxes?.[pos] } : null,
      },
      on() {},
      off() {},
    } as unknown as ComponentProps<typeof OutlinePanel>["editor"];
  }

  it("a heading hidden inside a collapsed section is never the current one", () => {
    // B sits inside collapsed A, so it is not drawn and measures as a zero box
    // at the top of the screen. The old sweep took it for the current section.
    const editor = spyEditor({
      coords: {
        0: { top: 10, bottom: 30, left: 5, right: 50 },
        20: { top: 500, bottom: 520, left: 5, right: 50 },
      },
      collapse: {
        collapsed: new Set(["a"]),
        headings: [
          { pos: 0, level: 1, hash: "a" },
          { pos: 10, level: 2, hash: "b" },
          { pos: 20, level: 1, hash: "c" },
        ],
      },
    });
    const onSectionChange = vi.fn();
    render(OutlinePanel, {
      props: baseProps({
        editor,
        headings: [heading(1, "A", 0), heading(2, "B", 10), heading(1, "C", 20)],
        onSectionChange,
      }),
    });
    expect(onSectionChange).toHaveBeenLastCalledWith(0);
    // Known hidden from the plugin's state, so not measured at all: a long run
    // of hidden headings must not cost a measurement each.
    expect(measured).not.toContain(10);
    expect(measured.length).toBeGreaterThan(0);
  });

  it("works the current section out again when the headings change, with no scroll", async () => {
    // Typing a new heading above the line changes the answer while the scroll
    // position stays put. Nothing but the new `headings` array says so.
    const editor = spyEditor({
      coords: {
        0: { top: -200, bottom: -180, left: 5, right: 50 },
        10: { top: 20, bottom: 40, left: 5, right: 50 },
        20: { top: 500, bottom: 520, left: 5, right: 50 },
      },
    });
    const onSectionChange = vi.fn();
    const props = { editor, onSectionChange };
    const { rerender } = render(OutlinePanel, {
      props: baseProps({ ...props, headings: [heading(1, "A", 0), heading(1, "C", 20)] }),
    });
    expect(onSectionChange).toHaveBeenLastCalledWith(0);
    await rerender(
      baseProps({
        ...props,
        headings: [heading(1, "A", 0), heading(2, "B", 10), heading(1, "C", 20)],
      }),
    );
    expect(onSectionChange).toHaveBeenLastCalledWith(1);
  });

  it("a drawn heading whose first character has no box is placed by its block", () => {
    // B opens with undrawn text: its position measures all zeros, but the block
    // is on screen above the line. Without the fallback, A would be reported.
    const editor = spyEditor({
      coords: { 5: { top: -300, bottom: -280, left: 5, right: 50 } },
      boxes: { 10: { top: 20, width: 400, height: 30 } },
    });
    const onSectionChange = vi.fn();
    render(OutlinePanel, {
      props: baseProps({
        editor,
        headings: [heading(1, "A", 5), heading(2, "B", 10)],
        onSectionChange,
      }),
    });
    expect(onSectionChange).toHaveBeenLastCalledWith(1);
  });
});
