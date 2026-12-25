// @vitest-environment happy-dom

import { render } from "@testing-library/svelte";
import type { ComponentProps } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import OutlinePanel from "../../src/client/components/OutlinePanel.svelte";
import PanelSlot from "../../src/client/components/PanelSlot.svelte";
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
