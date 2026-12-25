// @vitest-environment happy-dom

/**
 * The rail switch, moved out of App.svelte so the left rail's Outline/Pages
 * switch on a `.pmd` is the same control as the right rail's
 * Annotations/Chat one (pmd-render pages-tab plan, item 1).
 */

import { fireEvent, render } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { describe, expect, it, vi } from "vitest";
import RailTab from "../../src/client/components/RailTab.svelte";

const text = (s: string) => createRawSnippet(() => ({ render: () => `<span>${s}</span>` }));

describe("RailTab", () => {
  it("marks the tab that is on, and passes its selector and handlers to the button", async () => {
    const onclick = vi.fn();
    const { getByTestId } = render(RailTab, {
      on: true,
      children: text("Chat"),
      "data-testid": "chat-tab",
      onclick,
    });
    const button = getByTestId("chat-tab");
    expect(button.getAttribute("aria-current")).toBe("page");
    expect(button.classList.contains("on")).toBe(true);
    await fireEvent.click(button);
    expect(onclick).toHaveBeenCalledOnce();
  });

  it("shows a count only while another tab is on, capped at 9+", () => {
    const off = render(RailTab, { on: false, badge: 12, children: text("A"), "data-testid": "t1" });
    expect(off.getByTestId("t1").textContent).toContain("9+");
    expect(off.getByTestId("t1").hasAttribute("aria-current")).toBe(false);
    const on = render(RailTab, { on: true, badge: 3, children: text("B"), "data-testid": "t2" });
    expect(on.getByTestId("t2").querySelector(".rail-tab-badge")).toBeNull();
    const none = render(RailTab, { on: false, badge: 0, children: text("C"), "data-testid": "t3" });
    expect(none.getByTestId("t3").querySelector(".rail-tab-badge")).toBeNull();
  });
});
