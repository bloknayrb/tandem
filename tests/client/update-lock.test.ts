// @vitest-environment happy-dom
/** #2868: while an update installs, nothing is typed that the server would never get. */

import { globSync, readFileSync } from "node:fs";
import { render } from "@testing-library/svelte";
import { Editor } from "@tiptap/core";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { UpdateFreezeExtension } from "../../src/client/editor/extensions/update-freeze";
import { trackUnsentChanges } from "../../src/client/hooks/unsent-changes.svelte.js";
import UpdateLock from "../../src/client/updates/UpdateLock.svelte";
import {
  installUpdateLock,
  isEditingFrozen,
  isUpdateInstalling,
} from "../../src/client/updates/update-lock.svelte.js";
import { withBrowser } from "../../src/shared/origins.js";

type Handler = (event?: { payload?: unknown }) => void;
const handlers = new Map<string, Handler>();
const reported = vi.hoisted(() => ({ risk: Promise.resolve() }));
vi.mock("../../src/client/hooks/quit-risk.svelte.js", () => ({
  quitRiskReported: () => reported.risk,
}));
const ready = vi.fn(async (_answer: { attempt: number; synced: boolean }) => {});
let uninstall = () => {};
let ydoc: Y.Doc;
let acknowledge = () => {};

const stopping = (attempt: number, restartOnly = false) =>
  handlers.get("tandem://update-stopping")?.({ payload: { attempt, restartOnly } });
/** The same, with nobody typing: the grace is over and the keys are stopped. */
async function stopped(attempt: number) {
  stopping(attempt);
  await vi.advanceTimersByTimeAsync(400);
}
const failed = () => handlers.get("tandem://update-failed")?.();
const type = () =>
  withBrowser(ydoc, () =>
    ydoc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]),
  );

/** Whether the page got the event, i.e. it was not swallowed. */
function reaches(event: Event): boolean {
  const seen = vi.fn();
  window.addEventListener(event.type, seen, { capture: true });
  document.body.dispatchEvent(event);
  window.removeEventListener(event.type, seen, { capture: true });
  return seen.mock.calls.length > 0 && !event.defaultPrevented;
}
const input = (name: string) => new Event(name, { bubbles: true, cancelable: true });

beforeEach(async () => {
  vi.useFakeTimers();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  ydoc = new Y.Doc();
  trackUnsentChanges(ydoc, {
    on: (event: string, fn: (e: never) => void) => {
      if (event === "unsyncedChanges") acknowledge = () => fn({ number: 0 } as never);
    },
  });
  uninstall = installUpdateLock({
    loadEvent: async () => ({
      listen: async (event, handler) => {
        handlers.set(event, handler);
        return () => handlers.delete(event);
      },
    }),
    ready,
  });
  await vi.advanceTimersByTimeAsync(0);
});

afterEach(() => {
  uninstall();
  ydoc.destroy();
  handlers.clear();
  ready.mockReset();
  ready.mockResolvedValue(undefined);
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.useRealTimers();
});

describe("update lock", () => {
  it("answers only once the server has what was typed", async () => {
    type();
    await stopped(7);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ready).not.toHaveBeenCalled();
    acknowledge();
    await vi.advanceTimersByTimeAsync(50);
    expect(ready.mock.calls).toEqual([[{ attempt: 7, synced: true }]]);
  });

  it("answers after the report on raw Markdown edits, but not later than the limit (#2873)", async () => {
    let arrived = () => {};
    reported.risk = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    await stopped(8);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ready).not.toHaveBeenCalled();
    arrived();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toHaveBeenCalledWith({ attempt: 8, synced: true });

    reported.risk = new Promise(() => {});
    stopping(9);
    await vi.advanceTimersByTimeAsync(4600);
    expect(ready).toHaveBeenCalledWith({ attempt: 9, synced: true });
    reported.risk = Promise.resolve();
  });

  it("waits for what the editor reads just after the keys stop", async () => {
    await stopped(1);
    setTimeout(type, 25); // ProseMirror's last read of an input-method composition
    await vi.advanceTimersByTimeAsync(500);
    expect(ready).not.toHaveBeenCalled();
    acknowledge();
    await vi.advanceTimersByTimeAsync(50);
    expect(ready).toHaveBeenCalledWith({ attempt: 1, synced: true });
  });

  it("says so after three seconds without the server", async () => {
    type();
    await stopped(2);
    await vi.advanceTimersByTimeAsync(2900);
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(ready.mock.calls).toEqual([[{ attempt: 2, synced: false }]]);
  });

  it("answers on time when the window hung during the pause", async () => {
    type();
    stopping(15);
    await vi.advanceTimersByTimeAsync(100);
    vi.setSystemTime(Date.now() + 2000);
    await vi.advanceTimersByTimeAsync(2300); // 4.4 s since the desktop side asked
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(ready.mock.calls).toEqual([[{ attempt: 15, synced: false }]]);
  });

  it("stops keys and, after the settle, other input, until a failed install", async () => {
    expect(reaches(input("keydown"))).toBe(true);
    await stopped(3);
    expect(reaches(input("keydown"))).toBe(false);
    expect(reaches(input("beforeinput"))).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    for (const name of ["keydown", "beforeinput", "paste", "cut", "drop"])
      expect(reaches(input(name)), name).toBe(false);
    // No timer of its own: a long install must not unlock.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(isUpdateInstalling()).toBe(true);
    failed();
    expect(isUpdateInstalling()).toBe(false);
    for (const name of ["keydown", "beforeinput", "paste", "cut", "drop"])
      expect(reaches(input(name)), name).toBe(true);
  });

  /** Types a key every `every` ms for `ms`; returns how many the page got. */
  async function typing(ms: number, every = 100): Promise<number> {
    let got = 0;
    for (let t = 0; t < ms; t += every) {
      if (reaches(input("keydown"))) got++;
      await vi.advanceTimersByTimeAsync(every);
    }
    return got;
  }

  it("lets the word being typed be finished, then locks at the first pause", async () => {
    stopping(10);
    expect(await typing(900)).toBe(9);
    expect(isUpdateInstalling()).toBe(false);
    await vi.advanceTimersByTimeAsync(350);
    expect(isUpdateInstalling()).toBe(true);
    expect(reaches(input("keydown"))).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(ready.mock.calls).toEqual([[{ attempt: 10, synced: true }]]);
  });

  it("locks after a second and a half of typing without a pause", async () => {
    stopping(11);
    expect(await typing(3000)).toBe(15);
    expect(ready.mock.calls).toEqual([[{ attempt: 11, synced: true }]]);
  });

  it("takes no pause from a window too busy to read its keys", async () => {
    stopping(12);
    await vi.advanceTimersByTimeAsync(50);
    // One turn of the event loop that took 600 ms, with a key waiting behind it.
    const late = performance.now() + 600;
    vi.spyOn(performance, "now").mockReturnValue(late);
    await vi.advanceTimersByTimeAsync(25);
    expect(isUpdateInstalling()).toBe(false);
    expect(reaches(input("keydown"))).toBe(true);
    vi.restoreAllMocks();
  });

  it("does not wait for a hidden window", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    stopping(13);
    await vi.advanceTimersByTimeAsync(0);
    expect(isUpdateInstalling()).toBe(true);
    hidden.mockRestore();
  });

  it("says nothing of installing when the update is in place already", async () => {
    const { container, unmount } = render(UpdateLock);
    for (const [attempt, restartOnly, title] of [
      [17, true, "Restarting Tandem"],
      [18, false, "Installing the update"],
    ] as const) {
      stopping(attempt, restartOnly);
      await vi.advanceTimersByTimeAsync(600);
      expect(container.querySelector("h2")?.textContent?.trim()).toBe(title);
      failed();
    }
    unmount();
  });

  it("does not lock when the install failed before the pause", async () => {
    stopping(14);
    await vi.advanceTimersByTimeAsync(100);
    failed();
    await vi.advanceTimersByTimeAsync(5000);
    expect(isUpdateInstalling()).toBe(false);
    expect(ready).not.toHaveBeenCalled();
  });

  // The desktop side installs when no answer has come, whatever it would have been.
  it("answers two seconds before the desktop side stops waiting", () => {
    const limit = (file: string, pattern: RegExp) =>
      Number(pattern.exec(readFileSync(file, "utf8"))?.[1].replace("_", ""));
    const client = "src/client/updates/update-lock.svelte.ts";
    const window =
      limit(client, /SEND_LIMIT_MS = (\d+);/) + limit(client, /GRACE_LIMIT_MS = (\d+);/);
    const desktop = limit(
      "src-tauri/src/update_window.rs",
      /READY_LIMIT: Duration = Duration::from_millis\(([\d_]+)\)/,
    );
    expect(desktop - window).toBeGreaterThanOrEqual(2000);
  });

  it("does not lock again or answer when the install failed while it settled", async () => {
    await stopped(4);
    failed();
    await vi.advanceTimersByTimeAsync(5000);
    expect(isEditingFrozen()).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    await stopped(5);
    await vi.advanceTimersByTimeAsync(100);
    expect(ready.mock.calls).toEqual([[{ attempt: 5, synced: true }]]);
  });

  it("stays locked when the answer cannot be sent", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    ready.mockRejectedValueOnce(new Error("no"));
    await stopped(6);
    await vi.advanceTimersByTimeAsync(100);
    expect(isEditingFrozen()).toBe(true);
  });

  it("refuses a change the editor was still going to make", async () => {
    const editor = new Editor({
      extensions: [...buildSchemaExtensions(), UpdateFreezeExtension],
      content: "<p>kept</p>",
    });
    editor.commands.insertContentAt(1, "a");
    await stopped(8);
    await vi.advanceTimersByTimeAsync(100);
    editor.commands.insertContentAt(1, "b");
    expect(editor.getText()).toBe("akept");
    editor.commands.setTextSelection(2);
    expect(editor.state.selection.from).toBe(2);
    failed();
    editor.commands.insertContentAt(1, "c");
    expect(editor.getText()).toBe("cakept");
    editor.destroy();
  });

  it("covers the window with a dialog that stays until the install fails", async () => {
    const { queryByTestId } = render(UpdateLock);
    const text = document.body.appendChild(document.createElement("textarea"));
    text.focus();
    expect(queryByTestId("update-lock")).toBeNull();
    await stopped(9);
    flushSync();
    const dialog = queryByTestId("update-lock") as HTMLDialogElement;
    expect(dialog.open).toBe(true);
    const cancel = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    dialog.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(dialog.open).toBe(true);
    dialog.querySelector("h2")?.focus();
    expect(document.activeElement).not.toBe(text);
    failed();
    flushSync();
    expect(queryByTestId("update-lock")).toBeNull();
    expect(document.activeElement).toBe(text);
    text.remove();
  });

  // A native menu can still be open when the window locks, and its choice
  // arrives as this event, which no key or pointer listener sees.
  it("stops what is chosen from a right-click menu, whoever listens", () => {
    const listeners = globSync("src/client/**/*.{ts,svelte}")
      .map((file) => readFileSync(file, "utf8"))
      .flatMap((source) =>
        source.split(/(?:listen<[^(]*\(\s*|event: )"context-menu-action"/).slice(1),
      );
    expect(listeners.length).toBeGreaterThanOrEqual(3);
    for (const body of listeners) {
      expect(body.slice(0, 400)).toContain("isEditingFrozen()");
    }
  });
});
