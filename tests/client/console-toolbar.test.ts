// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/svelte";
import { afterEach, expect, it } from "vitest";
import ToolbarButton from "../../src/client/editor/toolbar/ToolbarButton.svelte";

afterEach(cleanup);

it("keeps the descriptive name when the Console word replaces an icon", async () => {
  const view = render(ToolbarButton, { props: { ariaLabel: "Bullet list", word: "LIST" } });
  const button = view.getByRole("button", { name: "Bullet list" });
  expect(button.getAttribute("data-console-word")).toBe("LIST");
  await view.rerender({ ariaLabel: "Bullet list", word: undefined });
  expect(button.hasAttribute("data-console-word")).toBe(false);
});

// A wrapper here reaches every theme, not only Console, and turned the axe
// contrast check of the Bold, Italic and Strike keys inconclusive in all of them.
it("renders a text glyph as the button's own text", () => {
  const view = render(ToolbarButton, { props: { ariaLabel: "Bold", label: "B", word: "BOLD" } });
  const button = view.getByRole("button", { name: "Bold" });
  expect(button.childElementCount).toBe(0);
  expect(button.textContent?.trim()).toBe("B");
});
