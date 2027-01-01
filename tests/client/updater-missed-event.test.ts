// @vitest-environment happy-dom

/**
 * An update announced before the window listened. Tauri drops an event nobody
 * listens to, so without asking for it the bar stayed out until the next start
 * or the 8-hour check (seen once in three tries on Linux, 2026-12-31).
 */

import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (e: { payload: KnownUpdate }) => void;
const shell = vi.hoisted(() => ({
  known: null as unknown,
  listeners: new Set<unknown>(),
  listenFails: false,
  /** What happens while the window waits for its answer. */
  meanwhile: () => {},
  asked: [] as string[],
  /** What "Restart to install" runs into. */
  install: () => {},
  restart: () => {},
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_event: string, cb: Listener) => {
    if (shell.listenFails) throw new Error("no");
    shell.listeners.add(cb);
    return () => shell.listeners.delete(cb);
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string) => {
    if (command === "install_update") return shell.install();
    if (command === "restart_to_finish") return shell.restart();
    shell.asked.push(`${command} listeners=${shell.listeners.size}`);
    const answer = shell.known;
    shell.meanwhile();
    return answer;
  },
}));

import {
  __resetUpdaterChannelForTests,
  type KnownUpdate,
} from "../../src/client/hooks/useUpdaterChannel.svelte";
import UpdaterBannerHarness from "../../src/client/svelte-harness/UpdaterBannerHarness.svelte";

/** As `available_update.rs` does it: kept, then sent to whoever listens. */
function tell(known: KnownUpdate) {
  shell.known = known;
  for (const cb of shell.listeners) (cb as Listener)({ payload: known });
}
const announce = (version: string) => tell({ kind: "install", version });
const settle = async () => {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  await tick();
};
/** What the bar shows, or null without a bar. */
function shown({ container }: { container: Element }): KnownUpdate | null {
  if (!container.querySelector("[data-testid='updater-banner-visible']")) return null;
  const update = container.querySelector("[data-testid='harness-banner-update']");
  return JSON.parse(update?.textContent ?? "null");
}
/** The version the bar shows, or null without a bar. */
function bar(view: { container: Element }): string | null {
  const update = shown(view);
  return update && "version" in update ? update.version : null;
}

describe("an update announced before the window listened", () => {
  beforeEach(() => {
    window.localStorage.clear();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    Object.assign(shell, { known: null, listenFails: false, meanwhile: () => {}, asked: [] });
    shell.install = () => {};
    shell.listeners.clear();
    __resetUpdaterChannelForTests();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("shows the bar, and asks only once it listens", async () => {
    announce("9.9.9");
    const view = render(UpdaterBannerHarness);
    await settle();
    expect(bar(view)).toBe("9.9.9");
    expect(shell.asked).toEqual(["get_available_update listeners=1"]);
  });

  it("shows nothing when there is nothing", async () => {
    const view = render(UpdaterBannerHarness);
    await settle();
    expect(bar(view)).toBeNull();
  });

  it("shows it again after a reload, but not one the user dismissed", async () => {
    announce("9.9.9");
    __resetUpdaterChannelForTests(); // what a reload leaves of this module
    const reloaded = render(UpdaterBannerHarness);
    await settle();
    expect(bar(reloaded)).toBe("9.9.9");
    reloaded.container
      .querySelector<HTMLButtonElement>("[data-testid='harness-banner-dismiss']")
      ?.click();
    cleanup();
    __resetUpdaterChannelForTests();
    const again = render(UpdaterBannerHarness);
    await settle();
    expect(bar(again)).toBeNull();
  });

  it("keeps a newer one announced while it asked", async () => {
    announce("9.9.8");
    shell.meanwhile = () => announce("9.9.9");
    const view = render(UpdaterBannerHarness);
    await settle();
    expect(bar(view)).toBe("9.9.9");
  });

  it("takes a newer one announced while nothing listened", async () => {
    const first = render(UpdaterBannerHarness);
    await settle();
    announce("9.9.8");
    first.unmount(); // the app crashed, and "Try to recover" mounts it again
    announce("9.9.9");
    const second = render(UpdaterBannerHarness);
    await settle();
    expect(bar(second)).toBe("9.9.9");
  });

  const press = async ({ container }: { container: Element }) => {
    container.querySelector<HTMLButtonElement>("[data-testid='harness-banner-install']")?.click();
    await settle();
  };

  it("takes the bar down when the update has been withdrawn", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    announce("9.9.9");
    const view = render(UpdaterBannerHarness);
    await settle();
    shell.install = () => {
      shell.known = null; // `available_update::not_there_any_more`
      throw new Error("No update available");
    };
    await press(view);
    expect(bar(view)).toBeNull();
  });

  it("keeps the bar when the install failed for another reason", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    announce("9.9.9");
    const view = render(UpdaterBannerHarness);
    await settle();
    shell.install = () => {
      throw new Error("UPDATE_WITHHELD:status-unavailable");
    };
    await press(view);
    expect(bar(view)).toBe("9.9.9");
  });

  it("drops an update the shell forgot while nothing listened", async () => {
    announce("9.9.9");
    const first = render(UpdaterBannerHarness);
    await settle();
    first.unmount();
    shell.known = null;
    const second = render(UpdaterBannerHarness);
    await settle();
    expect(bar(second)).toBeNull();
  });

  it("asks even when it can't listen", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    announce("9.9.9");
    shell.listenFails = true;
    const view = render(UpdaterBannerHarness);
    await settle();
    expect(bar(view)).toBe("9.9.9");
  });

  it("says how to update when a package manager does it, and installs again when it no longer does", async () => {
    const byHand = { kind: "byHand", version: "9.9.9", command: "sudo dnf upgrade" } as const;
    tell(byHand);
    const view = render(UpdaterBannerHarness);
    await settle();
    expect(shown(view)).toEqual(byHand);
    announce("9.9.10");
    await settle();
    expect(shown(view)).toEqual({ kind: "install", version: "9.9.10" });
  });

  it("offers only the restart once a package manager has updated Tandem", async () => {
    announce("9.9.9");
    const view = render(UpdaterBannerHarness);
    await settle();
    shell.install = vi.fn();
    shell.restart = vi.fn();
    tell({ kind: "replaced" });
    await settle();
    expect(shown(view)).toEqual({ kind: "replaced" });
    await press(view);
    expect(shell.restart).toHaveBeenCalledOnce();
    expect(shell.install).not.toHaveBeenCalled();
    view.container
      .querySelector<HTMLButtonElement>("[data-testid='harness-banner-dismiss']")
      ?.click();
    await settle();
    expect(shown(view)).toBeNull();
  });
});
