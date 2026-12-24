// @vitest-environment happy-dom

/**
 * Getting to a section of Settings: from outside (an opening that names one)
 * and from inside (`goTo`), and what must not move the user afterwards.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { type Component, flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsModal from "../../src/client/components/SettingsModal.svelte";
import { _resetAppInfoCache } from "../../src/client/hooks/useAppInfo";
import { loadSettings } from "../../src/client/hooks/useTandemSettings";
import {
  type SettingsTarget,
  sectionHeadingId,
  settingsSection,
} from "../../src/client/settings/destinations";
import type { SettingsTab, SettingsTabContext } from "../../src/client/settings/ids";
import { type SettingsNav, settingsNav } from "../../src/client/settings/nav";
import { DEFAULT_SETTINGS_TABS } from "../../src/client/settings/tabs";
import { createSettingsTarget } from "../../src/client/settings/target.svelte";
import { API_INFO, API_OPEN } from "../../src/shared/api-paths";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

/** A page that hands the test the context every page gets, and the dialog's mover. */
let ctx: SettingsTabContext;
let nav: SettingsNav | undefined;
const probe: SettingsTab = {
  id: "probe",
  label: "Probe",
  icon: "",
  component: ((_anchor: unknown, props: SettingsTabContext) => {
    ctx = props;
    nav = settingsNav();
  }) as unknown as Component<SettingsTabContext>,
};

const base = () => ({
  open: true,
  onClose: vi.fn(),
  settings: loadSettings(),
  onUpdate: vi.fn(),
  connected: true,
  reconnectAttempts: 0,
});

function mount(props: Record<string, unknown> = {}) {
  const view = render(SettingsModal, {
    props: { ...base(), tabs: [...DEFAULT_SETTINGS_TABS, probe], ...props },
  });
  const find = (id: string) => view.container.querySelector<HTMLElement>(`[data-testid='${id}']`);
  const heading = (id: Parameters<typeof sectionHeadingId>[0]) =>
    view.container.querySelector<HTMLElement>(`#${sectionHeadingId(id)}`);
  const page = () =>
    view.container.querySelector<HTMLElement>(".settings-modal-nav-btn[aria-current='page']")
      ?.dataset.testid;
  return { ...view, find, heading, page };
}

function mountWithGoTo() {
  const view = mount({ initialTabId: "probe" });
  const goTo = (target: SettingsTarget) => nav?.goTo(target);
  return { ...view, goTo };
}

function afterNextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  installLocalStorageStub();
  _resetAppInfoCache();
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  _resetAppInfoCache();
});

describe("opening Settings at a section", () => {
  it("shows the page and gives focus to the section's heading alone", async () => {
    const focused: EventTarget[] = [];
    const onFocus = (e: FocusEvent) => focused.push(e.target as EventTarget);
    document.addEventListener("focusin", onFocus);
    const { heading, page } = mount({
      initialTabId: "license",
      initialSectionId: "activate-license",
    });
    await tick();
    document.removeEventListener("focusin", onFocus);

    expect(page()).toBe("settings-modal-tab-license");
    expect(document.activeElement).toBe(heading("activate-license"));
    // The dialog itself never took focus first, which would be read out twice.
    expect(focused).toEqual([heading("activate-license")]);
    expect(heading("activate-license")?.hasAttribute("data-reached")).toBe(true);
  });

  it("falls back to the dialog for a page with no section, and for an unknown page", async () => {
    const first = mount({ initialTabId: "license" });
    await tick();
    expect(first.page()).toBe("settings-modal-tab-license");
    expect(document.activeElement).toBe(first.find("settings-modal"));
    first.unmount();

    const second = mount({ initialTabId: "nowhere" });
    await tick();
    expect(second.page()).toBe("settings-modal-tab-general");
    expect(document.activeElement).toBe(second.find("settings-modal"));
  });

  it("does not look for a stock section inside a caller's own page", async () => {
    const own = { ...probe, id: "license" };
    const { find, page } = mount({
      tabs: [own],
      initialTabId: "license",
      initialSectionId: "activate-license",
    });
    await tick();
    expect(page()).toBe("settings-modal-tab-license");
    expect(document.activeElement).toBe(find("settings-modal"));
    expect(ctx.requestedSection).toBeNull();
  });

  it("applies on closed → open only, and each opening on its own", async () => {
    const view = mount({ open: false });
    await view.rerender({ open: true, ...settingsTargetProps("activate-license") });
    await tick();
    expect(document.activeElement).toBe(view.heading("activate-license"));

    // Mid-open: a new request leaves the user where they are.
    await view.rerender(settingsTargetProps("display-name"));
    await tick();
    expect(view.page()).toBe("settings-modal-tab-license");

    // A generic reopen keeps the last page and lands on the dialog.
    await view.rerender({ open: false, initialTabId: null, initialSectionId: null });
    await view.rerender({ open: true });
    await tick();
    expect(view.page()).toBe("settings-modal-tab-license");
    expect(document.activeElement).toBe(view.find("settings-modal"));
  });
});

function settingsTargetProps(section: Parameters<typeof settingsSection>[0]) {
  const target = settingsSection(section);
  return { initialTabId: target.page, initialSectionId: target.section };
}

it("reads the app's details once per opening, not on every settings write", async () => {
  const view = mount();
  const reads = () =>
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith(API_INFO)).length;
  expect(reads()).toBe(1);
  await view.rerender({ settings: { ...loadSettings(), reduceMotion: true } });
  expect(reads()).toBe(1);
});

describe("moving inside Settings", () => {
  it("jumps across pages, and again within the same page", async () => {
    const { goTo, heading, page } = mountWithGoTo();
    goTo(settingsSection("contrast"));
    await tick();
    expect(page()).toBe("settings-modal-tab-accessibility");
    expect(document.activeElement).toBe(heading("contrast"));

    goTo(settingsSection("annotation-patterns"));
    await tick();
    expect(document.activeElement).toBe(heading("annotation-patterns"));
    expect(heading("contrast")?.hasAttribute("data-reached")).toBe(false);
  });

  it("lands on the last of two quick choices", async () => {
    const { goTo, heading } = mountWithGoTo();
    const focused: EventTarget[] = [];
    const onFocus = (e: FocusEvent) => focused.push(e.target as EventTarget);
    document.addEventListener("focusin", onFocus);
    goTo(settingsSection("contrast"));
    goTo(settingsSection("annotation-patterns"));
    await tick();
    await tick();
    document.removeEventListener("focusin", onFocus);
    // The first was dropped, not reached and then left.
    expect(focused).toEqual([heading("annotation-patterns")]);
  });

  it("drops a jump when Settings closes before it lands", async () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    const view = mount({ initialTabId: "probe", returnFocusEl: outside });
    nav?.goTo(settingsSection("contrast"));
    await view.rerender({ open: false });
    await tick();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("opens the disclosure a section consists of, with its heading always outside it", async () => {
    const { goTo, heading, find } = mountWithGoTo();
    goTo({ page: "network" });
    await tick();
    const details = () => find("network-advanced") as HTMLDetailsElement;
    expect(details().open).toBe(false);
    expect(details().contains(heading("server-advanced"))).toBe(false);

    goTo(settingsSection("server-advanced"));
    await tick();
    expect(details().open).toBe(true);
    expect(document.activeElement).toBe(heading("server-advanced"));

    // It starts closed again on the next visit.
    goTo({ page: "editor" });
    await tick();
    goTo({ page: "network" });
    await tick();
    expect(details().open).toBe(false);
  });

  it("scrolls to the top on a page change, not on a click on the current page", async () => {
    const { container, find } = mount();
    const pane = container.querySelector(".settings-modal-content-body") as HTMLElement;
    pane.scrollTop = 200;
    await fireEvent.click(find("settings-modal-tab-general") as HTMLElement);
    expect(pane.scrollTop).toBe(200);
    await fireEvent.click(find("settings-modal-tab-editor") as HTMLElement);
    expect(pane.scrollTop).toBe(0);
  });

  it("opens the drawer on the current page's button, with the page behind it out of reach", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }));
    const { container, find } = mount({ initialTabId: "network" });
    const drawer = () => container.querySelector(".settings-modal-sidebar") as HTMLElement;
    expect(drawer().inert).toBe(true);
    expect(find("settings-modal-content")?.inert).toBe(false);

    await fireEvent.click(find("settings-modal-narrow-hamburger") as HTMLElement);
    await tick();
    expect(document.activeElement).toBe(find("settings-modal-tab-network"));
    expect(drawer().inert).toBe(false);
    expect(find("settings-modal-content")?.inert).toBe(true);
    // Close stays outside both, and so in reach.
    expect(find("settings-modal-close-btn")?.closest("[inert]")).toBeNull();

    await fireEvent.pointerDown(find("settings-modal-tab-network") as HTMLElement);
    expect(drawer().inert).toBe(false);
    // What a browser targets when the press is on the inert page.
    await fireEvent.pointerDown(container.querySelector(".settings-modal-panes") as HTMLElement);
    expect(drawer().inert).toBe(true);
  });

  it("puts focus on the page's name when the drawer it was picked from closes", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }));
    const { container, find } = mount();
    await fireEvent.click(find("settings-modal-narrow-hamburger") as HTMLElement);
    await fireEvent.click(find("settings-modal-tab-editor") as HTMLElement);
    await tick();
    // A browser blurs the hidden button to nowhere, which starts the recovery.
    document.dispatchEvent(new FocusEvent("focusout", { relatedTarget: null }));
    await afterNextFrame();
    const name = container.querySelector<HTMLElement>("[data-settings-page-name]");
    expect(name?.textContent?.trim()).toBe("Editor");
    expect(document.activeElement).toBe(name);
  });
});

describe("staying where a jump landed", () => {
  it("keeps the marker when the window loses focus, and drops it when the heading does", async () => {
    const { goTo, heading, find } = mountWithGoTo();
    goTo(settingsSection("contrast"));
    await tick();
    const reached = heading("contrast") as HTMLElement;
    // Switching windows: a blur with the heading still the active element.
    reached.dispatchEvent(new FocusEvent("blur"));
    expect(reached.hasAttribute("data-reached")).toBe(true);
    find("settings-modal-tab-editor")?.focus();
    expect(reached.hasAttribute("data-reached")).toBe(false);
  });

  it("does not treat a focused heading as lost focus, but recovers from a removed one", async () => {
    const { goTo, heading, find } = mountWithGoTo();
    goTo(settingsSection("contrast"));
    await tick();
    const reached = heading("contrast") as HTMLElement;

    // A click on dead space blurs it to nowhere.
    document.dispatchEvent(new FocusEvent("focusout", { relatedTarget: null }));
    await afterNextFrame();
    expect(document.activeElement).toBe(reached);

    // Positive control: the same event with the heading gone does recover.
    reached.remove();
    document.dispatchEvent(new FocusEvent("focusout", { relatedTarget: null }));
    await afterNextFrame();
    expect(document.activeElement).toBe(find("settings-modal-tab-accessibility"));
  });

  describe("when content arrives late above the heading", () => {
    let resized: () => void;
    let disconnected: number;
    let top: number;
    let scrolls: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      disconnected = 0;
      top = 40;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: () => void) {
            resized = callback;
          }
          observe() {}
          unobserve() {}
          disconnect() {
            disconnected += 1;
          }
        },
      );
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        () => ({ top }) as DOMRect,
      );
      scrolls = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function land() {
      const view = mountWithGoTo();
      view.goTo(settingsSection("contrast"));
      await tick();
      scrolls.mockClear();
      disconnected = 0;
      return view;
    }

    it("puts the heading back once, without moving focus", async () => {
      const { heading } = await land();
      resized(); // the first report, with nothing moved
      expect(scrolls).not.toHaveBeenCalled();
      top = 300;
      resized();
      expect(scrolls).toHaveBeenCalledTimes(1);
      expect(disconnected).toBeGreaterThan(0);
      expect(document.activeElement).toBe(heading("contrast"));
    });

    it.each(["wheel", "touchmove", "keydown", "pointerdown"])(
      "leaves the pane alone after a %s",
      async (type) => {
        const { find } = await land();
        find("settings-modal")?.dispatchEvent(new Event(type, { bubbles: true }));
        expect(disconnected).toBeGreaterThan(0);
        expect(scrolls).not.toHaveBeenCalled();
      },
    );

    it("stops following when Settings closes, and after a few seconds", async () => {
      const view = await land();
      await view.rerender({ open: false });
      expect(disconnected).toBeGreaterThan(0);
      view.unmount();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await land();
        vi.advanceTimersByTime(4000);
        expect(disconnected).toBe(0);
        vi.advanceTimersByTime(2000);
        expect(disconnected).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves the pane alone once focus has moved on", async () => {
      const { find } = await land();
      find("settings-modal-tab-editor")?.focus();
      top = 300;
      resized();
      expect(scrolls).not.toHaveBeenCalled();
    });
  });
});

describe("a request from outside", () => {
  function setup() {
    let open = $state(false);
    let target!: ReturnType<typeof createSettingsTarget>;
    const dispose = $effect.root(() => {
      target = createSettingsTarget(() => open);
    });
    flushSync();
    return {
      target,
      dispose,
      set: (next: boolean) => {
        open = next;
        flushSync();
      },
    };
  }

  it("lasts for one opening, however that opening ends", () => {
    const { target, set, dispose } = setup();
    target.request(settingsSection("chat-answerer"));
    set(true);
    expect(target.current?.section).toBe("chat-answerer");
    // The wizard taking over closes Settings without its `onClose`.
    set(false);
    expect(target.current).toBeNull();
    dispose();
  });

  it("is ignored while Settings is open, and a generic open clears nothing it needs", () => {
    const { target, set, dispose } = setup();
    target.request(null);
    set(true);
    target.request(settingsSection("chat-answerer"));
    expect(target.current).toBeNull();
    dispose();
  });
});

describe("the buttons that open Tandem's own files", () => {
  const INFO = { version: "0.0.0-test", toolCount: 1, mcpSdkVersion: "0", transport: "http" };

  /** A changelog request the test answers when it wants to. */
  async function startChangelog(view: ReturnType<typeof mount>) {
    const btn = view.find("settings-modal-view-changelog-btn") as HTMLButtonElement;
    await waitFor(() => expect(btn.disabled).toBe(false));
    await fireEvent.click(btn);
  }

  let answer: (status: number) => void;
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (String(url).endsWith(API_INFO)) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                ...INFO,
                changelogPath: "/opt/CHANGELOG.md",
                workflowsPath: "/opt/workflows.md",
              }),
            ),
          );
        }
        if (String(url).endsWith(API_OPEN)) {
          return new Promise<Response>((resolve) => {
            answer = (status) => resolve(new Response("{}", { status }));
          });
        }
        return new Promise(() => {});
      }),
    );
  });

  it("shows a failure by the button while the user is still there", async () => {
    const notify = vi.fn();
    const view = mount({ notify, initialTabId: "about" });
    await startChangelog(view);
    answer(404);
    await waitFor(() =>
      expect(view.find("settings-modal-changelog-error")?.textContent).toContain("not found"),
    );
    expect(notify).not.toHaveBeenCalled();
  });

  it("shows it as a notice once they have gone to another page, or closed Settings", async () => {
    const notify = vi.fn();
    const view = mount({ notify, initialTabId: "about" });
    await startChangelog(view);
    await fireEvent.click(view.find("settings-modal-tab-editor") as HTMLElement);
    answer(404);
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "Changelog file not found."));
    expect(view.find("settings-modal-changelog-error")).toBeNull();

    notify.mockClear();
    await fireEvent.click(view.find("settings-modal-tab-about") as HTMLElement);
    await startChangelog(view);
    await view.rerender({ open: false });
    answer(404);
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  });

  it("closes Settings on success, but not one opened again since", async () => {
    const onClose = vi.fn();
    const view = mount({ onClose, initialTabId: "about" });
    await startChangelog(view);
    answer(200);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    await startChangelog(view);
    await view.rerender({ open: false });
    await view.rerender({ open: true });
    const btn = () => view.find("settings-modal-view-changelog-btn") as HTMLButtonElement;
    expect(btn().textContent).toContain("Opening");
    answer(200);
    await waitFor(() => expect(btn().textContent).not.toContain("Opening"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("forgets a failure when Settings closes", async () => {
    const view = mount({ initialTabId: "about" });
    await startChangelog(view);
    answer(404);
    await waitFor(() => expect(view.find("settings-modal-changelog-error")).not.toBeNull());
    await view.rerender({ open: false });
    // From the menu: no page asked for, so it opens where it was.
    await view.rerender({ open: true, initialTabId: null });
    expect(view.page()).toBe("settings-modal-tab-about");
    expect(view.find("settings-modal-changelog-error")).toBeNull();
  });

  it.each([
    ["changelog", true],
    ["documentation", false],
  ])("once it has opened the %s, closes Settings: %s", async (file, closes) => {
    const onClose = vi.fn();
    const view = mount({ onClose, initialTabId: "about" });
    const btn = () => view.find(`settings-modal-view-${file}-btn`) as HTMLButtonElement;
    await waitFor(() => expect(btn().disabled).toBe(false));
    await fireEvent.click(btn());
    expect(btn().disabled).toBe(true);
    answer(200);
    await waitFor(() => expect(btn().disabled).toBe(false));
    expect(onClose).toHaveBeenCalledTimes(closes ? 1 : 0);
  });
});

describe("the list of pages", () => {
  const groups = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLElement>("nav [role='group']")].map((group) => ({
      name: document
        .getElementById(group.getAttribute("aria-labelledby") ?? "")
        ?.textContent?.trim(),
      pages: [...group.querySelectorAll("button")].map((b) => b.textContent?.trim()),
    }));

  it("opens on General, with every page under one of three headings", () => {
    const { container, page } = mount({ tabs: DEFAULT_SETTINGS_TABS });
    expect(page()).toBe("settings-modal-tab-general");
    expect(groups(container)).toEqual([
      {
        name: "Preferences",
        pages: [
          "General",
          "Appearance",
          "Editor",
          "Panels & annotations",
          "Accessibility",
          "Notifications",
          "Shortcuts",
        ],
      },
      { name: "AI", pages: ["AI Assistant", "Models & chat"] },
      { name: "System & help", pages: ["Server", "License", "Help & about"] },
    ]);
    expect(container.querySelectorAll("nav [aria-current='page']")).toHaveLength(1);
  });

  it("lists a caller's own pages without a heading, in the order given", () => {
    const { container } = mount({ tabs: [probe, { ...probe, id: "second", label: "Second" }] });
    expect(groups(container)).toEqual([]);
    expect([...container.querySelectorAll("nav button")].map((b) => b.textContent?.trim())).toEqual(
      ["Probe", "Second"],
    );
  });

  it("names the dialog Settings, and the sync status once for a screen reader", async () => {
    const view = mount({ connected: false, reconnectAttempts: 2 });
    const dialog = view.find("settings-modal") as HTMLElement;
    const name = document.getElementById(dialog.getAttribute("aria-labelledby") ?? "");
    expect(name?.textContent?.trim()).toBe("Settings");
    expect(view.find("settings-modal-mcp-status")?.textContent?.trim()).toBe("Sync reconnecting…");
    // The visible copy sits in a drawer that can be inert, so it is not live.
    expect(view.find("settings-modal-mcp-status")?.closest("[aria-live]")).toBeNull();
    const announcer = view.find("settings-modal-sync-announcer");
    expect(announcer?.closest(".settings-modal-sidebar")).toBeNull();
    await view.rerender({ connected: true });
    expect(announcer?.textContent?.trim()).toBe("Sync connected");
  });
});
