// @vitest-environment happy-dom

/**
 * `installContextMenu` carries the licence (#1521) from a LIVE getter to both
 * ends of the native editor menu: the `show_context_menu` request built at the
 * right-click, and the action dispatch when the menu item fires. A value
 * captured at install would leave a menu reflecting the licence of the moment
 * the document opened, so each assertion flips the getter and looks again.
 *
 * `detect.ts` and `dispatch.ts` are covered on their own in
 * `context-menu.test.ts`; this pins the wiring between them. The editor is a
 * stub with only what `install.ts` touches; the Tauri runtime is faked as in
 * `annotation-context-menu-host.test.ts`.
 */

import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// No entries: the themed menu (#1370) asks for its items and draws nothing.
const invoke = vi.fn(async (_cmd: string): Promise<unknown> => []);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

let actionHandler: ((e: { payload?: { id?: string } }) => void) | null = null;
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((_event: string, handler: (e: { payload?: { id?: string } }) => void) => {
    actionHandler = handler;
    return Promise.resolve(() => {});
  }),
}));

const { closeThemedMenu, themedMenu } = await import(
  "../../src/client/context-menu/themed-menu.svelte"
);
const { menuPopup } = await import("../../src/client/context-menu/menu-popup-pair.svelte");
const { installContextMenu } = await import("../../src/client/editor/context-menu/install");

function stubEditor(): { editor: Editor; target: HTMLElement } {
  const dom = document.createElement("div");
  const target = document.createElement("p");
  target.textContent = "some text";
  dom.appendChild(target);
  document.body.appendChild(dom);
  // A live, non-empty selection, so the Ask-AI and comment arms are reachable.
  const selection = { from: 1, to: 5, empty: false, eq: (o: unknown) => o === selection };
  const editor = {
    view: { dom, posAtCoords: () => null, focus: vi.fn(), state: { selection } },
    state: { selection },
    isEditable: true,
    isDestroyed: false,
    commands: { setTextSelection: vi.fn() },
    can: () => ({}),
  } as unknown as Editor;
  return { editor, target };
}

async function rightClick(target: HTMLElement): Promise<Record<string, unknown>> {
  invoke.mockClear();
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
  const [cmd, args] = invoke.mock.calls[0] as unknown as [string, { req: Record<string, unknown> }];
  expect(cmd).toBe("context_menu_items");
  return args.req;
}

async function fireAction(id: string): Promise<void> {
  await vi.waitFor(() => expect(actionHandler).not.toBeNull());
  actionHandler?.({ payload: { id } });
  await Promise.resolve();
}

let teardown: (() => void) | null = null;

beforeEach(() => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  actionHandler = null;
  invoke.mockClear();
});

afterEach(() => {
  teardown?.();
  teardown = null;
  document.body.replaceChildren();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

describe("installContextMenu — highlights (#1361)", () => {
  it("reads canRemoveHighlight at each right-click and passes the color through", async () => {
    let removable = false;
    const applyHighlight = vi.fn();
    const { editor, target } = stubEditor();
    teardown = installContextMenu(editor, {
      openHref: vi.fn(),
      applyHighlight,
      canRemoveHighlight: () => removable,
      isAiDisabled: () => true,
      platform: "windows",
    });
    expect((await rightClick(target)).canRemoveHighlight).toBe(false);
    removable = true;
    expect((await rightClick(target)).canRemoveHighlight).toBe(true);

    // The user's own mark, so it works with the AI off.
    await fireAction("ctx:highlight:green");
    await fireAction("ctx:highlight:none");
    expect(applyHighlight.mock.calls).toEqual([["green"], [null]]);
  });
});

describe("installContextMenu — the licence getter", () => {
  it("is read at each right-click: the request's aiDisabled follows a flip", async () => {
    let aiDisabled = true;
    const { editor, target } = stubEditor();
    teardown = installContextMenu(editor, {
      openHref: vi.fn(),
      isAiDisabled: () => aiDisabled,
      platform: "windows",
    });

    expect((await rightClick(target)).aiDisabled).toBe(true);
    aiDisabled = false;
    expect((await rightClick(target)).aiDisabled).toBe(false);
  });

  it("reaches the dispatch: Ask AI and Comment refuse while off and run once on", async () => {
    let aiDisabled = true;
    const focusChat = vi.fn();
    const composeAnnotation = vi.fn();
    const { editor, target } = stubEditor();
    teardown = installContextMenu(editor, {
      openHref: vi.fn(),
      focusChat,
      composeAnnotation,
      isAiDisabled: () => aiDisabled,
      platform: "windows",
    });
    await rightClick(target);

    await fireAction("ctx:selection:askAi");
    await fireAction("ctx:selection:comment");
    expect(focusChat).not.toHaveBeenCalled();
    expect(composeAnnotation).not.toHaveBeenCalled();

    // A private note is not an AI action: it runs while off (positive control).
    await fireAction("ctx:selection:privateNote");
    expect(composeAnnotation).toHaveBeenCalledWith("note");

    aiDisabled = false;
    await fireAction("ctx:selection:askAi");
    await fireAction("ctx:selection:comment");
    expect(focusChat).toHaveBeenCalledTimes(1);
    expect(composeAnnotation).toHaveBeenCalledWith("comment");
  });
});

describe("installContextMenu — who draws the menu (#1370)", () => {
  const items = [{ type: "item", id: "ctx:selection:askAi", label: "Ask AI", enabled: true }];

  afterEach(() => {
    closeThemedMenu();
    menuPopup.besideSystemMenu = null;
    invoke.mockImplementation(async () => []);
  });

  function install(platform: "windows" | "linux", deps: { focusChat?: () => void } = {}) {
    const stub = stubEditor();
    let aiDisabled = false;
    teardown = installContextMenu(stub.editor, {
      openHref: vi.fn(),
      isAiDisabled: () => aiDisabled,
      platform,
      ...deps,
    });
    const press = () =>
      stub.target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    return { press, turnAiOff: () => (aiDisabled = true) };
  }

  it("a themed pick re-reads the licence, like a native one", async () => {
    invoke.mockImplementation(async () => items);
    const focusChat = vi.fn();
    const { press, turnAiOff } = install("windows", { focusChat });
    press();
    await vi.waitFor(() => expect(themedMenu.current).not.toBeNull());
    themedMenu.current?.run("ctx:selection:askAi");
    expect(focusChat).toHaveBeenCalledOnce();
    turnAiOff();
    themedMenu.current?.run("ctx:selection:askAi");
    themedMenu.current?.run("ctx:evil");
    expect(focusChat).toHaveBeenCalledOnce();
  });

  it("closing the document closes its menu", async () => {
    invoke.mockImplementation(async () => items);
    install("windows").press();
    await vi.waitFor(() => expect(themedMenu.current).not.toBeNull());
    teardown?.();
    expect(themedMenu.current).toBeNull();
  });

  it("falls back to the native menu when the items cannot be had", async () => {
    invoke.mockImplementation(async (cmd) => {
      if (cmd === "context_menu_items") throw new Error("unknown command");
    });
    const besideSystemMenu = vi.fn();
    menuPopup.besideSystemMenu = besideSystemMenu;
    install("windows").press();
    await vi.waitFor(() =>
      expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
        "context_menu_items",
        "show_context_menu",
      ]),
    );
    expect(themedMenu.current).toBeNull();
    expect(besideSystemMenu).toHaveBeenCalledOnce();
  });

  it("goes straight to the native menu off Windows, where Paste needs it", async () => {
    install("linux").press();
    await vi.waitFor(() =>
      expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["show_context_menu"]),
    );
  });
});
