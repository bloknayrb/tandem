// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";

vi.mock(import("@client/cowork/cowork-helpers.js"), () => ({
  isTauriRuntime: () => true,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => undefined }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => desktop }));

let resized: (() => Promise<void>) | undefined;
let maximized = false;
const desktop = {
  minimize: vi.fn(),
  close: vi.fn(),
  isMaximized: async () => maximized,
  toggleMaximize: vi.fn(),
  onResized: async (listener: () => Promise<void>) => {
    resized = listener;
    return () => {};
  },
  onMoved: async () => () => {},
};

const { default: TitleBar } = await import("../../src/client/shell/TitleBar.svelte");
afterEach(() => cleanup());

it("keeps the desktop controls in order and follows native maximize changes in Console", async () => {
  const view = render(TitleBar, { props: { theme: "console" } });
  await waitFor(() => expect(resized).toBeDefined());
  const controls = within(view.container.querySelector<HTMLElement>(".title-bar-controls")!);
  const labels = () => controls.getAllByRole("button").map((b) => b.textContent?.trim());
  expect(labels()).toEqual(["Minimize", "Maximize", "Close"]);
  await fireEvent.click(controls.getByRole("button", { name: "Minimize" }));
  expect(desktop.minimize).toHaveBeenCalledOnce();
  await fireEvent.click(controls.getByRole("button", { name: "Maximize" }));
  expect(desktop.toggleMaximize).toHaveBeenCalledOnce();
  maximized = true;
  await resized?.();
  expect(labels()).toEqual(["Minimize", "Restore", "Close"]);
  await fireEvent.click(controls.getByRole("button", { name: "Restore" }));
  expect(desktop.toggleMaximize).toHaveBeenCalledTimes(2);
  await fireEvent.click(controls.getByRole("button", { name: "Close" }));
  expect(desktop.close).toHaveBeenCalledOnce();
  await view.rerender({ theme: "dark" });
  expect(controls.getAllByRole("button").every((button) => button.querySelector("svg"))).toBe(true);
});
