// @vitest-environment happy-dom
/**
 * Which text a toolbar button's tooltip shows. The only earlier test was a
 * hand-copied mirror of the expression, so changing the component changed
 * nothing there (#2631).
 */
import { cleanup, render } from "@testing-library/svelte";
import { afterEach, expect, it } from "vitest";
import ToolbarButton from "../../src/client/editor/toolbar/ToolbarButton.svelte";

afterEach(cleanup);

it.each([
  ["the name and its shortcut", { ariaLabel: "Bold", shortcut: "Ctrl+B" }, "Bold (Ctrl+B)"],
  ["the name alone without a shortcut", { ariaLabel: "Bold" }, "Bold"],
  ["the visible label when there is no other name", { label: "Link" }, "Link"],
  [
    "the reason while disabled, over the shortcut",
    { ariaLabel: "Bold", shortcut: "Ctrl+B", disabled: true, disabledTitle: "Read-only" },
    "Read-only",
  ],
  [
    "the name and shortcut while disabled for no stated reason",
    { ariaLabel: "Bold", shortcut: "Ctrl+B", disabled: true },
    "Bold (Ctrl+B)",
  ],
  [
    "the name and shortcut while enabled, never the disabled reason",
    { ariaLabel: "Bold", shortcut: "Ctrl+B", disabledTitle: "Read-only" },
    "Bold (Ctrl+B)",
  ],
])("shows %s", (_name, props, title) => {
  const view = render(ToolbarButton, { props });
  expect(view.getByRole("button").getAttribute("title")).toBe(title);
});
