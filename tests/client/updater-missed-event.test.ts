// @vitest-environment happy-dom

/**
 * An update announced before the window listened. Tauri drops an event nobody
 * listens to, so without asking for it the bar stayed out until the next start
 * or the 8-hour check (seen once in three tries on Linux, 2026-12-31).
 */

import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (e: { payload: { version: string } }) => void;
const shell = vi.hoisted(() => ({
  known: null as string | null,
  listeners: new Set<unknown>(),
  listenFails: false,
  /** What happens while the window waits for its answer. */
  meanwhile: () => {},
  asked: [] as string[],
  /** What "Restart to install" runs into. */
  install: () => {},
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
    shell.asked.push(`${command} listeners=${shell.listeners.size}`);
    const answer = shell.known;
    shell.meanwhile();
    return answer;
  },
}));

import { __resetUpdaterChannelForTests } from "../../src/client/hooks/useUpdaterChannel.svelte";
import UpdaterBannerHarness from "../../src/client/svelte-harness/UpdaterBannerHarness.svelte";

/** As `available_update.rs` does it: kept, then sent to whoever listens. */
function announce(version: string) {
  shell.known = version;
  for (const cb of shell.listeners) (cb as Listener)({ payload: { version } });
}
const settle = async () => {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  await tick();
};
/** The version the bar shows, or null without a bar. */
const bar = ({ container }: { container: Element }) =>
  container.querySelector("[data-testid='updater-banner-visible']") &&
  container.querySelector("[data-testid='harness-banner-version']")?.textContent;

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
});
