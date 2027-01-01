// @vitest-environment happy-dom

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EDGE_GAP_PX,
  linePosition,
  MIN_LIST_PX,
  menuPosition,
  submenuPosition,
} from "../../src/client/context-menu/menu-position";
import ThemedContextMenu from "../../src/client/context-menu/ThemedContextMenu.svelte";
import {
  closeThemedMenu,
  type MenuEntry,
  openThemedMenu,
  themedMenu,
  usesThemedMenu,
} from "../../src/client/context-menu/themed-menu.svelte";
import fixture from "../fixtures/editor-context-menu.json";

/** #1370. The entries are what Rust returns: `themed_menu_tests` compares the same file. */
const entries = fixture as MenuEntry[];

let surface: HTMLButtonElement;

beforeEach(() => {
  surface = document.createElement("button");
  document.body.append(surface);
  surface.focus();
});

afterEach(() => {
  closeThemedMenu();
  cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function rightClick(over: Partial<Parameters<typeof openThemedMenu>[0]> = {}) {
  const event = new MouseEvent("contextmenu", { clientX: 40, clientY: 50 });
  Object.defineProperty(event, "target", { value: surface });
  return openThemedMenu({
    event,
    load: async () => entries,
    run: vi.fn(),
    edit: { enabled: () => true, run: vi.fn() },
    ...over,
  });
}

async function open(over: Parameters<typeof rightClick>[0] = {}) {
  const view = render(ThemedContextMenu);
  await rightClick(over);
  await tick();
  const row = (name: string) => view.getByRole("menuitem", { name });
  return {
    ...view,
    row,
    press: (key: string) => fireEvent.keyDown(document.activeElement!, { key }),
  };
}

describe("ThemedContextMenu", () => {
  it("draws every entry Rust sent and takes focus without choosing one", async () => {
    const { container, getByTestId } = await open();
    const labels = [...container.querySelectorAll("[role='menuitem'] > span:first-child")];
    expect(labels.map((el) => el.textContent)).toEqual([
      "Undo",
      "Redo",
      "Cut",
      "Copy",
      "Paste",
      "Paste as Raw Text",
      "Select All",
      "Ask AI about selection…",
      "Comment to AI…",
      "Private Note…",
      "Highlight",
    ]);
    expect(container.querySelectorAll("[role='separator']")).toHaveLength(3);
    expect(document.activeElement).toBe(getByTestId("context-menu"));
  });

  it("gives every row a kebab-case test id", async () => {
    const { container } = await open();
    const ids = [...container.querySelectorAll("[role='menuitem'][data-testid]")].map((el) =>
      el.getAttribute("data-testid"),
    );
    expect(ids).toContain("context-menu-edit-select-all");
    expect(ids).toContain("context-menu-item-selection-private-note");
    for (const id of ids) expect(id).toMatch(/^[a-z]+(-[a-z]+)*$/);
  });

  it("returns focus first, then runs the pick", async () => {
    const run = vi.fn(() => expect(document.activeElement).toBe(surface));
    const { row, queryByRole } = await open({ run });
    await fireEvent.click(row("Private Note…"));
    expect(run).toHaveBeenCalledExactlyOnceWith("ctx:selection:privateNote");
    expect(queryByRole("menu")).toBeNull();
  });

  it("routes the clipboard and undo items to the editor", async () => {
    const edit = { enabled: (c: string) => c !== "undo", run: vi.fn() };
    const { row } = await open({ edit });
    expect((row("Undo") as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(row("Paste"));
    expect(edit.run).toHaveBeenCalledExactlyOnceWith("paste");
  });

  it("opens a submenu with the keyboard, and Left then Escape step back out", async () => {
    const run = vi.fn();
    const { row, press, queryByTestId, getByTestId } = await open({ run });
    await press("h");
    expect(document.activeElement).toBe(row("Highlight"));
    await press("ArrowRight");
    await tick();
    expect(document.activeElement).toBe(row("Yellow"));
    // The submenu's own rows only, and never the disabled one.
    await press("ArrowUp");
    expect(document.activeElement).toBe(row("Pink"));
    await press("ArrowLeft");
    expect(queryByTestId("context-submenu")).toBeNull();
    expect(document.activeElement).toBe(row("Highlight"));
    expect(getByTestId("context-menu")).toBeTruthy();
    await press("Escape");
    expect(queryByTestId("context-menu")).toBeNull();
    expect(document.activeElement).toBe(surface);
    expect(run).not.toHaveBeenCalled();
  });

  it("closes on a press outside and leaves focus alone", async () => {
    const other = document.createElement("button");
    document.body.append(other);
    const { queryByTestId } = await open();
    await fireEvent.pointerDown(other);
    await tick();
    expect(queryByTestId("context-menu")).toBeNull();
    expect(document.activeElement).not.toBe(surface);
  });

  it("closes when its own surface scrolls, not when another one does", async () => {
    const { queryByTestId, getByTestId } = await open();
    const elsewhere = document.createElement("div");
    document.body.append(elsewhere);
    await fireEvent.scroll(elsewhere);
    await fireEvent.scroll(getByTestId("context-menu"));
    // Left over from before the menu: nothing has moved since.
    await fireEvent.scroll(surface);
    expect(queryByTestId("context-menu")).not.toBeNull();
    surface.scrollTop = 40;
    await fireEvent.scroll(surface);
    await tick();
    expect(queryByTestId("context-menu")).toBeNull();
  });
});

describe("openThemedMenu", () => {
  it("drops the answer to an earlier right-click that arrives late", async () => {
    let answer: (e: MenuEntry[]) => void = () => {};
    const early = rightClick({ load: () => new Promise((r) => (answer = r)) });
    const run = vi.fn();
    await rightClick({ run });
    answer(entries);
    expect(await early).toBe(true);
    expect(themedMenu.current?.run).toBe(run);
  });

  it("opens nothing once the surface was left while the entries were on their way", async () => {
    let answer: (e: MenuEntry[]) => void = () => {};
    const pending = rightClick({ load: () => new Promise((r) => (answer = r)) });
    closeThemedMenu(); // a tab switch, or the editor's teardown
    answer(entries);
    await pending;
    expect(themedMenu.current).toBeNull();
  });

  it("says while a menu is on its way, also when one right-click overtakes another", async () => {
    let answer = (_: MenuEntry[]) => {};
    const first = rightClick({ load: () => new Promise((r) => (answer = r)) });
    let answerSecond = (_: MenuEntry[]) => {};
    const second = rightClick({ load: () => new Promise((r) => (answerSecond = r)) });
    answer(entries);
    await first;
    expect(themedMenu.current).toBeNull();
    expect(themedMenu.expected).toBe(true);
    answerSecond([]);
    await second;
    expect(themedMenu.expected).toBe(false);
  });

  it("reports a refusal, so the caller can show the native menu", async () => {
    expect(await rightClick({ load: () => Promise.reject(new Error("no command")) })).toBe(false);
    expect(themedMenu.current).toBeNull();
    expect(themedMenu.expected).toBe(false);
  });

  it("comes without the popup when the clicked row can't be read", async () => {
    const line = () => {
      throw new RangeError("Position out of range");
    };
    expect(await rightClick({ line })).toBe(true);
    expect(themedMenu.current?.line).toBeNull();
  });
});

describe("usesThemedMenu", () => {
  it("draws tab and card menus everywhere, the editor's on Windows only", () => {
    expect(usesThemedMenu("tab")).toBe(true);
    expect(usesThemedMenu("annotation")).toBe(true);
    expect(usesThemedMenu("editor", "windows")).toBe(true);
    expect(usesThemedMenu("editor", "macos")).toBe(false);
    expect(usesThemedMenu("editor", "linux")).toBe(false);
  });

  it("leaves every menu to the system in High Contrast", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query === "(forced-colors: active)" }) as MediaQueryList,
    );
    expect(usesThemedMenu("tab")).toBe(false);
    expect(usesThemedMenu("editor", "windows")).toBe(false);
  });
});

describe("menu positions", () => {
  const win = { width: 800, height: 600 };
  const size = { width: 200, height: 300 };

  it("opens at the pointer, pulled inside the window's edges", () => {
    expect(menuPosition({ x: 100, y: 100 }, size, win)).toEqual({ left: 100, top: 100 });
    expect(menuPosition({ x: 790, y: 590 }, size, win)).toEqual({ left: 592, top: 292 });
    expect(menuPosition({ x: 100, y: 100 }, { width: 200, height: 900 }, win).top).toBe(
      EDGE_GAP_PX,
    );
  });

  it("puts a submenu to the right, or to the left where there is no room", () => {
    expect(submenuPosition({ left: 100, right: 300, top: 50 }, size, win).left).toBe(300);
    expect(submenuPosition({ left: 550, right: 750, top: 50 }, size, win).left).toBe(350);
  });

  it("puts a list above its line at the foot of the window, and caps one that fits nowhere", () => {
    const line = (top: number) => ({ left: 100, top, bottom: top + 20 });
    const list = { width: 200, height: 300 };
    const win = { width: 800, height: 600, top: 0 };
    expect(linePosition(line(100), list, win)).toMatchObject({ left: 100, top: 128 });
    expect(linePosition(line(500), list, win).top).toBe(192);
    // A row short of fitting either way: the larger side, at that side's height.
    const tall = { width: 200, height: 580 };
    expect(linePosition(line(400), tall, win)).toEqual({
      side: "above",
      left: 100,
      top: 8,
      maxHeight: 384,
    });
    expect(linePosition(line(100), tall, win)).toMatchObject({
      top: 128,
      maxHeight: 464,
    });
    expect(linePosition(line(400), tall, { ...win, top: 40 })).toMatchObject({ top: 48 });
    // Filtered down to a few rows it keeps its side, touching the line.
    const few = { width: 200, height: 100 };
    expect(linePosition(line(400), few, win).side).toBe("below");
    expect(linePosition(line(400), few, win, "above")).toMatchObject({ side: "above", top: 292 });
    expect(linePosition(line(60), few, win, "above").side).toBe("below");
    // No room on either side still leaves a height the browser accepts.
    expect(linePosition(line(10), tall, { ...win, height: 40 }).maxHeight).toBe(MIN_LIST_PX);
  });
});
