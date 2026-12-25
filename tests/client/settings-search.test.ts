// @vitest-environment happy-dom

/**
 * "Find a setting": what a query finds, against fixed text, and what using it in
 * the real dialog does and does not do.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadSettings, type TandemSettings } from "../../src/client/hooks/useTandemSettings";
import { createTandemSettings } from "../../src/client/hooks/useTandemSettings.svelte";
import {
  SETTINGS_PAGES,
  SETTINGS_SECTIONS,
  type SettingsSectionId,
  sectionExists,
  sectionHeadingId,
} from "../../src/client/settings/destinations";
import {
  normalizeSearch,
  SETTINGS_SEARCH,
  type SettingsSearchFacts,
  searchSettings,
} from "../../src/client/settings/search";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

const env = vi.hoisted(() => ({ desktop: false }));

vi.mock(import("../../src/client/tauri/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  isTauriRuntime: () => env.desktop,
}));
const invoked = vi.hoisted(() => vi.fn());
vi.mock(import("../../src/client/tauri/invoke"), async (importOriginal) => ({
  ...(await importOriginal()),
  loadInvoke: (async () => async (cmd: string) => {
    invoked(cmd);
    if (cmd === "autostart_get_status") return { enabled: false, trayAvailable: true, error: null };
    throw new Error("not stubbed");
  }) as never,
}));

const { default: SettingsModal } = await import("../../src/client/components/SettingsModal.svelte");
const { licenseStore } = await import("../../src/client/hooks/useLicense.svelte");
const { DEFAULT_SETTINGS_TABS } = await import("../../src/client/settings/tabs");

const DESKTOP: SettingsSearchFacts = {
  desktop: true,
  consoleTheme: false,
  managedAgents: true,
  codexAgent: true,
  readOnly: false,
  marginCardsOff: false,
  replySoundOff: false,
};
const SECTION_IDS = Object.keys(SETTINGS_SECTIONS) as SettingsSectionId[];

function find(query: string, facts: Partial<SettingsSearchFacts> = {}) {
  const all = { ...DESKTOP, ...facts };
  return searchSettings(query, all, (section) => sectionExists(section, all));
}
const shown = (query: string, facts?: Partial<SettingsSearchFacts>) =>
  find(query, facts).map((r) => `${r.label} · ${r.page}`);

describe("what a search finds first", () => {
  // The task list in the design note's "Verification and acceptance".
  it.each<[task: string, query: string, section: SettingsSectionId]>([
    ["Change the name other people see", "profile", "display-name"],
    ["Pick where new files start on desktop", "save as", "default-folder"],
    ["Change where the file picker opens", "open folder", "default-folder"],
    ["Start the app with the computer", "boot", "startup"],
    ["Read larger type with shorter lines", "reading measure", "document-text"],
    ["Hide the popup after selecting text", "floating toolbar", "toolbars"],
    ["Keep comments beside the paragraph", "margin", "margin-cards"],
    ["Start with Chat selected", "default tab", "side-panels"],
    ["Stop animations", "reduce motion", "motion"],
    ["Silence replies without hiding the count", "mute", "reply-sound"],
    ["Change the key for commenting", "remap", "customize-shortcuts"],
    ["Run OpenCode in the background", "managed agent", "managed-agent"],
    ["Stop Claude after inactivity", "idle", "tandem-claude"],
    ["Use Ollama for chat", "ollama", "local-models"],
    ["Stop local suggestions while keeping chat", "local suggestions", "local-suggestions"],
    ["Recover a lost document connection", "offline", "document-sync"],
    ["Enter an activation key", "license key", "activate-license"],
    ["Find the legal terms", "legal", "license-terms"],
    ["Collect a support report", "diagnostics", "troubleshooting"],
  ])("%s: %s", (_task, query, section) => {
    expect(find(query)[0]?.section).toBe(section);
  });

  it.each<[query: string, section: SettingsSectionId]>([
    ["bigger text", "document-text"],
    ["turn off popup", "toolbars"],
    ["stop sounds", "reply-sound"],
    ["login", "startup"],
    ["log in", "startup"],
    ["side bar", "side-panels"],
    ["dark", "theme"],
    ["font size", "document-text"],
    ["spelling", "typing"],
    ["word wrap", "markdown"],
    ["colour blind", "annotation-patterns"],
    ["lock screen", "replies"],
    ["unread", "away"],
    ["who replies", "chat-answerer"],
    ["model id", "local-models"],
    ["endpoint", "local-models"],
    ["api key", "local-models"],
    ["line breaks", "markdown"],
    ["token rotation", "server-advanced"],
    ["buy", "activate-license"],
    ["what's new", "version-changes"],
    ["tutorial", "learn-tandem"],
    ["crash", "app-details"],
    ["dark mode", "theme"],
    ["help", "learn-tandem"],
    ["check for updates", "version-changes"],
    ["start with windows", "startup"],
    ["change my name", "display-name"],
    ["change editor font", "document-text"],
    ["make text bigger", "document-text"],
    ["increase font size", "document-text"],
    ["disable notifications", "replies"],
    ["disable animations", "motion"],
    ["turn off spellcheck", "typing"],
    ["how do i change shortcuts", "customize-shortcuts"],
  ])("the everyday word %s", (query, section) => {
    expect(find(query)[0]?.section).toBe(section);
  });

  it.each<[old: string, section: SettingsSectionId]>([
    ["Managed CLI agent", "managed-agent"],
    ["Selection sensitivity", "selection-delay"],
    ["Working directory", "claude-folder"],
    ["Default save folder", "default-folder"],
    ["Scroll pill", "scrolling"],
    ["Margin annotation view", "margin-cards"],
    ["Uniform tab width", "document-tabs"],
    ["Decorations", "text-marks"],
    ["Selection toolbar", "toolbars"],
    ["Degraded banner", "server-advanced"],
    ["View license", "license-terms"],
  ])("the old name %s", (old, section) => {
    expect(find(old).map((r) => r.section)).toContain(section);
  });

  it.each([
    ["Collaboration", "collaboration"],
    ["Network", "network"],
    ["About", "about"],
  ])("the old page name %s finds that page's sections", (old, page) => {
    const found = new Set(find(old).map((r) => r.section));
    const rows = SECTION_IDS.filter((id) => SETTINGS_SECTIONS[id].page === page);
    expect(rows.length).toBeGreaterThan(0);
    for (const id of rows) if (sectionExists(id, DESKTOP)) expect(found).toContain(id);
  });
});

describe("words several settings share", () => {
  it("folder", () => {
    expect(shown("folder")).toEqual(
      expect.arrayContaining([
        "Default folder for Open and Save As · General",
        "Claude working folder · AI Assistant",
        "Open log folder · Help & about",
      ]),
    );
    expect(shown("folder", { desktop: false })).not.toContain("Open log folder · Help & about");
  });

  it("startup, selection and sound", () => {
    const sections = (query: string, facts?: Partial<SettingsSearchFacts>) =>
      find(query, facts).map((r) => r.section);
    expect(sections("startup")).toEqual(
      expect.arrayContaining(["startup", "side-panels", "opencode-startup", "tandem-claude"]),
    );
    expect(sections("selection")).toEqual(
      expect.arrayContaining(["toolbars", "customize-shortcuts", "selection-delay"]),
    );
    expect(sections("sound", { consoleTheme: true })).toEqual(
      expect.arrayContaining(["reply-sound", "console-sounds"]),
    );
  });
});

describe("matching", () => {
  it("ignores case, punctuation, accents and spacing", () => {
    expect(normalizeSearch("  Pop-UP,  Café & Tandem’s ")).toBe("pop up cafe and tandems");
    for (const query of ["high contrast", "HIGH   Contrast", "high-contrast!", "  high contrast "])
      expect(shown(query), query).toEqual(shown("High contrast"));
    expect(find("tandems claude")[0].section).toBe("tandem-claude");
    expect(find("local comments and suggestions")[0].section).toBe("local-suggestions");
  });

  it("needs every word, each from the start of one", () => {
    expect(find("sound zebra")).toEqual([]);
    expect(find("turn off zebra")).toEqual([]);
    expect(find("turn off")).not.toEqual([]);
    expect(find("how do i")).toEqual([]);
    expect(find("ontrast")).toEqual([]);
    expect(find("contr hi").map((r) => r.label)).toContain("High contrast");
  });

  it("finds nothing for nothing", () => {
    for (const query of ["", "   ", "?!", "&nbsp;zzz"]) expect(find(query), query).toEqual([]);
  });

  it("puts an exact name first, then the start of one, then other words, then the page", () => {
    // "Motion" is exact, although "Reduce motion" comes later on the same page.
    expect(find("motion")[0].label).toBe("Motion");
    expect(find("text size")[0].label).toBe("Text size");
    const editor = shown("editor");
    expect(editor[0]).toBe("Editor font · Editor");
    expect(editor.at(-1)).toMatch(/ · Editor$/);
    expect(editor.length).toBeGreaterThan(5);
  });

  it("keeps the order of the pages for equal matches", () => {
    const order = Object.values(SETTINGS_PAGES).map((p) => p.label);
    const pages = find("a").map((r) => order.indexOf(r.page));
    expect(pages.length).toBeGreaterThan(20);
    // One run per kind of match (name, own words, page), each in page order.
    const runs = pages.filter((p, n) => n > 0 && p < pages[n - 1]).length + 1;
    expect(runs).toBeLessThanOrEqual(3);
  });
});

describe("what is not offered, and what says why", () => {
  it.each<[string, SettingsSectionId, Partial<SettingsSearchFacts>]>([
    ["autostart", "startup", { desktop: false }],
    ["console sounds", "console-sounds", {}],
    ["console colors", "console-colors", {}],
    ["managed agent", "managed-agent", { managedAgents: false }],
    ["opencode startup", "opencode-startup", { managedAgents: false }],
    ["codex startup", "codex-startup", { codexAgent: false }],
  ])("%s, only while it exists", (query, section, without) => {
    const having = { desktop: true, consoleTheme: true, managedAgents: true, codexAgent: true };
    expect(find(query, having).map((r) => r.section)).toContain(section);
    expect(find(query, { ...DESKTOP, ...without }).map((r) => r.section)).not.toContain(section);
  });

  it("offers the attention setting under the name this app gives it", () => {
    const desktop = "Flash the taskbar icon until you switch to Tandem · Notifications";
    const browser = "Show the unread count in the tab title · Notifications";
    expect(shown("badge")).toContain(desktop);
    expect(shown("badge")).not.toContain(browser);
    expect(shown("badge", { desktop: false })).toContain(browser);
    expect(shown("badge", { desktop: false })).not.toContain(desktop);
  });

  it("has nothing for features this version leaves out", () => {
    for (const query of ["cowork", "docx", "cloud", "openai key"]) expect(find(query)).toEqual([]);
  });

  it("says what a setting needs, or why it is off", () => {
    const note = (query: string, facts?: Partial<SettingsSearchFacts>) =>
      find(query, facts)[0].note;
    expect(note("claude working folder")).toBe("Requires Claude Code");
    expect(note("tandem's claude")).toBe("Requires Claude Code");
    expect(note("real-time updates")).toBe("Requires Claude Code");
    expect(note("opencode startup")).toBe("Requires OpenCode as the assistant Tandem runs");
    expect(note("remove license")).toBe("Requires a license on this device");
    expect(note("endpoint")).toBe("Under Add model or Edit");
    expect(note("accent")).toBeUndefined();
    expect(note("accent", { consoleTheme: true })).toContain("Console");
    expect(note("volume")).toBeUndefined();
    expect(note("volume", { replySoundOff: true })).toBe("Choose a reply sound first");
    expect(note("hide margin cards", { marginCardsOff: true })).toContain("Needs");
    expect(note("theme", { readOnly: true })).toBe("Read-only here");
    expect(note("display name", { readOnly: true })).toBeUndefined();
  });
});

const REAL_TEXT = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ");
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const ANSWERS: Record<string, unknown> = {
  "/api/integrations": { integrations: [{ kind: "claude-code" }] },
  "/api/codex/wake": { enabled: true, sessions: 0 },
  "/api/info": { version: "0.0.0", welcomePath: "/welcome.md" },
};
const fetched = vi.fn((url: string, _init?: RequestInit) => {
  const answer = ANSWERS[new URL(url, "http://127.0.0.1").pathname];
  return answer
    ? Promise.resolve(new Response(JSON.stringify(answer)))
    : new Promise<Response>(() => {});
});

beforeEach(() => {
  installLocalStorageStub();
  env.desktop = false;
  fetched.mockClear();
  invoked.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", fetched);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(page = "general", settings: Partial<TandemSettings> = {}) {
  const onUpdate = vi.fn();
  const onClose = vi.fn();
  const view = render(SettingsModal, {
    props: {
      open: true,
      onClose,
      settings: { ...loadSettings(), ...settings },
      onUpdate,
      initialTabId: page,
      onReplayTutorial: vi.fn(),
    },
  });
  const get = (id: string) =>
    view.container.querySelector<HTMLElement>(`[data-testid='${id}']`) as HTMLElement;
  const input = () => get("settings-search-input") as HTMLInputElement;
  const type = (value: string) => fireEvent.input(input(), { target: { value } });
  const results = () => [
    ...view.container.querySelectorAll<HTMLElement>("[data-testid='settings-search-result']"),
  ];
  return { ...view, get, input, type, results, onUpdate, onClose };
}

describe("the index against the pages", () => {
  it.each([true, false])(
    "every control is on its page under its name (desktop: %s)",
    async (desktop) => {
      env.desktop = desktop;
      let checked = 0;
      for (const { id: page } of DEFAULT_SETTINGS_TABS) {
        const { container } = mount(page);
        await settle();
        for (const id of SECTION_IDS.filter((s) => SETTINGS_SECTIONS[s].page === page)) {
          const section = container.querySelector(`[data-settings-section='${id}']`);
          for (const { label, needs } of SETTINGS_SEARCH[id].controls ?? []) {
            if ((needs === "desktop" && !desktop) || (needs === "!desktop" && desktop)) continue;
            const name = label.match(/^Shortcut for “(.*)”$/)?.[1] ?? label;
            expect(section && REAL_TEXT(section), `${label} in ${id}`).toContain(name);
            checked++;
          }
        }
        cleanup();
      }
      expect(checked).toBeGreaterThan(50);
    },
  );

  // The other way round: a control added to a page and not here fails this.
  it("every labelled control on every page is found by its own label", async () => {
    env.desktop = true;
    const facts = { ...DESKTOP, consoleTheme: true };
    const found = (label: string, section: string) =>
      searchSettings(label, facts, (id) => sectionExists(id, facts)).some(
        (r) => r.section === section,
      );
    let checked = 0;
    const missing: string[] = [];
    for (const { id: page } of DEFAULT_SETTINGS_TABS) {
      const { container } = mount(page, { theme: "console" });
      await settle();
      for (const el of container.querySelectorAll<HTMLInputElement>(
        "[data-settings-section] :is(input:not([type='radio']), select, [role='radiogroup'])",
      )) {
        const section = el.closest<HTMLElement>("[data-settings-section]")?.dataset
          .settingsSection as string;
        const by = el.getAttribute("aria-labelledby");
        const label =
          el.getAttribute("aria-label") ??
          (by && container.querySelector(`#${CSS.escape(by)}`)?.textContent) ??
          el.labels?.[0]?.textContent ??
          "";
        if (!found(label, section)) missing.push(`${section}: ${label.trim() || el.outerHTML}`);
        checked++;
      }
      cleanup();
    }
    expect(missing).toEqual([]);
    expect(checked).toBeGreaterThan(30);
  });

  it("marks as preferences exactly the sections a newer Tandem locks", async () => {
    env.desktop = true;
    const locked = async (readOnly: boolean) => {
      const found = new Set<string>();
      for (const { id: page } of DEFAULT_SETTINGS_TABS) {
        const { container } = mount(page, {
          customShortcuts: { save: { code: "KeyK", ctrl: true } } as never,
          chatSound: "marimba" as never,
          defaultSaveDirectory: "/somewhere",
          _readOnly: readOnly,
        });
        await settle();
        for (const el of container.querySelectorAll(":disabled, [aria-disabled='true']")) {
          const section = el.closest<HTMLElement>("[data-settings-section]");
          if (section) found.add(section.dataset.settingsSection as string);
        }
        cleanup();
      }
      return found;
    };
    const before = await locked(false);
    const after = await locked(true);
    const marked = SECTION_IDS.filter((id) => SETTINGS_SEARCH[id].preference);
    for (const id of marked) expect(after, id).toContain(id);
    for (const id of after)
      if (!before.has(id)) expect(marked, id).toContain(id as SettingsSectionId);
  });

  it("lists the sections in the order the pages show them", async () => {
    env.desktop = true;
    const listed = SECTION_IDS.map((id) => SETTINGS_SECTIONS[id].page);
    expect([...new Set(listed)]).toEqual(DEFAULT_SETTINGS_TABS.map((t) => t.id));
    for (const { id: page } of DEFAULT_SETTINGS_TABS) {
      const { container } = mount(page, { theme: "console" });
      await settle();
      const drawn = [...container.querySelectorAll<HTMLElement>("[data-settings-section]")].map(
        (el) => el.dataset.settingsSection,
      );
      expect(drawn, page).toEqual(
        SECTION_IDS.filter((id) => SETTINGS_SECTIONS[id].page === page && drawn.includes(id)),
      );
      cleanup();
    }
  });
});

describe("the search field", () => {
  it("comes before both columns, then Clear, the results and Close", async () => {
    const { container, type, get, input, results } = mount();
    expect(get("settings-search-clear")).toBeNull();
    await type("folder");
    const order = [...container.querySelectorAll("button, input")];
    const at = (el: Element) => order.indexOf(el);
    const sequence = [
      get("settings-modal-narrow-hamburger"),
      input(),
      get("settings-search-clear"),
      ...results(),
      get("settings-modal-close-btn"),
      get("settings-modal-tab-general"),
    ].map(at);
    expect(sequence).toEqual([...sequence].sort((a, b) => a - b));
    expect(input().closest("[inert]")).toBeNull();
    expect(container.querySelector(`label[for='${input().id}']`)?.textContent).toBe(
      "Find a setting",
    );
    expect(document.activeElement).toBe(get("settings-modal"));
  });

  it("Enter goes to the first result and clears the search", async () => {
    const { type, input, get, results } = mount();
    input().focus();
    await type("mute");
    expect(await fireEvent.keyDown(input(), { key: "Enter" })).toBe(false);
    await waitFor(() => expect(document.activeElement?.id).toBe(sectionHeadingId("reply-sound")));
    expect(get("settings-modal-tab-notifications").getAttribute("aria-current")).toBe("page");
    expect(input().value).toBe("");
    expect(results()).toEqual([]);
  });

  it("Enter does nothing while composing, with nothing typed, or with no match", async () => {
    const { type, input, get } = mount();
    input().focus();
    await type("mute");
    await fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    await fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
    await type("zzzz");
    await fireEvent.keyDown(input(), { key: "Enter" });
    expect(get("settings-search-none").textContent).toBe(
      "No matching settings. Try a shorter word or browse the sections.",
    );
    await type("");
    await fireEvent.keyDown(input(), { key: "Enter" });
    await tick();
    expect(document.activeElement).toBe(input());
    expect(get("settings-modal-tab-general").getAttribute("aria-current")).toBe("page");
  });

  it("a result goes to its section, on this page too", async () => {
    const { type, results } = mount();
    await type("open folder");
    await fireEvent.click(results()[0]);
    await waitFor(() =>
      expect(document.activeElement?.id).toBe(sectionHeadingId("default-folder")),
    );
  });

  it("Clear empties it and gives focus back", async () => {
    const { type, input, get, results } = mount();
    await type("folder");
    expect(results().length).toBeGreaterThan(1);
    await fireEvent.click(get("settings-search-clear"));
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
    expect(get("settings-search-results")).toBeNull();
  });

  it("Escape closes Settings with a search in progress", async () => {
    const { type, input, onClose } = mount();
    input().focus();
    await type("folder");
    await fireEvent.keyDown(input(), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("starts empty the next time Settings opens", async () => {
    const { type, input, rerender } = mount();
    await type("folder");
    await rerender({ open: false });
    await rerender({ open: true });
    expect(input().value).toBe("");
  });

  it("opening the list of pages closes the results, and typing closes the list", async () => {
    const { type, get, results } = mount();
    const drawer = () => get("settings-modal").dataset.narrowSidebarOpen;
    await type("folder");
    await fireEvent.click(get("settings-modal-narrow-hamburger"));
    expect(drawer()).toBe("true");
    expect(results()).toEqual([]);
    await type("folder");
    expect(drawer()).toBe("false");
    expect(results().length).toBeGreaterThan(1);
  });

  it("goes to a section that isn't there right now, and says so", async () => {
    const { type, input, get } = mount();
    input().focus();
    await type("remove license");
    await fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() =>
      expect(document.activeElement?.id).toBe(sectionHeadingId("remove-license")),
    );
    const says = () => get("license-remove-section").textContent;
    expect(says()).toContain("Checking for a license");
    const heading = document.activeElement;
    onTestFinished(() =>
      licenseStore.set({ gateActive: false, status: "licensed", updateWindowCurrent: false }),
    );
    licenseStore.set({ gateActive: true, status: "trial", updateWindowCurrent: false });
    await waitFor(() => expect(says()).toContain("There is no license on this device to remove."));
    expect(document.activeElement).toBe(heading);
    expect(get("license-remove-button")).toBeNull();
  });

  it("offers nothing on a page the caller replaced", async () => {
    const General = DEFAULT_SETTINGS_TABS[0];
    const { rerender, type, results } = mount();
    await rerender({ tabs: [General] });
    await type("mute");
    expect(results()).toEqual([]);
    await type("folder");
    expect(results().map((el) => el.dataset.section)).toEqual(["default-folder"]);
    // Their own page under a stock id has none of these sections either.
    await rerender({ tabs: [{ ...General, component: DEFAULT_SETTINGS_TABS[1].component }] });
    expect(results()).toEqual([]);
  });
});

describe("an unsaved Claude folder", () => {
  it("is asked about before a result on another page is opened", async () => {
    const { type, get, input, results } = mount("claude-code");
    await waitFor(() => expect(get("settings-modal-working-directory-input")).not.toBeNull());
    await fireEvent.input(get("settings-modal-working-directory-input"), {
      target: { value: "/elsewhere" },
    });
    input().focus();
    await type("mute");
    await fireEvent.keyDown(input(), { key: "Enter" });
    const keep = "settings-modal-working-directory-keep";
    await waitFor(() => expect(document.activeElement).toBe(get(keep)));
    expect(results()).toEqual([]);
    await fireEvent.click(get("settings-modal-working-directory-discard"));
    await waitFor(() => expect(document.activeElement?.id).toBe(sectionHeadingId("reply-sound")));
  });
});

describe("what is read out", () => {
  it("one sentence once typing pauses, and nothing on leaving", async () => {
    vi.useFakeTimers();
    const { type, get, results } = mount();
    const said = () => get("settings-search-announcer").textContent?.trim();
    await type("ollam");
    await type("ollama");
    vi.advanceTimersByTime(400);
    await tick();
    expect(said()).toBe("");
    vi.advanceTimersByTime(200);
    await tick();
    expect(said()).toBe("1 setting found. First: Local models, Models & chat");
    await type("zzzz");
    vi.advanceTimersByTime(600);
    await tick();
    expect(said()).toMatch(/^No matching settings/);
    await type("folder");
    vi.advanceTimersByTime(600);
    await tick();
    expect(said()).toMatch(/^\d+ settings found\. First: Default folder for Open and Save As/);
    await fireEvent.click(results()[0]);
    vi.advanceTimersByTime(600);
    await tick();
    expect(said()).toBe("");
  });
});

describe("searching has no side effects", () => {
  it("asks nothing, saves nothing and keeps the page", async () => {
    env.desktop = true;
    const permission = vi.fn();
    vi.stubGlobal("Notification", { permission: "default", requestPermission: permission });
    const stored = vi.spyOn(window.localStorage, "setItem");
    const { type, input, get, onUpdate, container } = mount("editor");
    await settle();

    // The counters work: a real change is seen by them.
    await fireEvent.click(get("text-size-l-btn"));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    createTandemSettings().updateSettings({ textSize: "l" });
    expect(stored).toHaveBeenCalled();
    expect(fetched.mock.calls.length + invoked.mock.calls.length).toBeGreaterThan(0);

    input().focus();
    await settle();
    const page = container.querySelector(".settings-modal-content-inner")?.firstElementChild;
    for (const spy of [onUpdate, stored, fetched, invoked, permission]) spy.mockClear();
    for (const query of ["f", "folder", "notifications", "diagnostics", "model", "login", "zz", ""])
      await type(query);
    await settle();
    for (const spy of [onUpdate, stored, fetched, invoked, permission])
      expect(spy).not.toHaveBeenCalled();
    expect(container.querySelector(".settings-modal-content-inner")?.firstElementChild).toBe(page);
    expect(container.querySelectorAll("[data-settings-page-name]")).toHaveLength(1);
  });
});

describe("a shortcut being recorded", () => {
  it("keeps recording when a press on a blank spot focuses the dialog itself", async () => {
    const { get } = mount("shortcuts");
    await fireEvent.click(get("shortcut-edit-save"));
    expect(get("shortcut-recording-save")).not.toBeNull();
    const dialog = get("shortcut-recording-save").closest<HTMLElement>("[role=dialog]")!;
    dialog.focus();
    await tick();
    expect(document.activeElement).toBe(dialog);
    expect(get("shortcut-recording-save")).not.toBeNull();
  });

  it("is dropped when focus moves to search, before the first key", async () => {
    const { get, input, onUpdate } = mount("shortcuts");
    await fireEvent.click(get("shortcut-edit-save"));
    expect(get("shortcut-recording-save")).not.toBeNull();
    input().focus();
    await tick();
    expect(get("shortcut-recording-save")).toBeNull();
    expect(await fireEvent.keyDown(input(), { key: "k", code: "KeyK", ctrlKey: true })).toBe(true);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("goes on while focus stays in the list, conflict and all", async () => {
    const { get, onUpdate } = mount("shortcuts");
    get("shortcut-edit-save").focus();
    await fireEvent.click(get("shortcut-edit-save"));
    get("shortcut-edit-save-as").focus();
    await tick();
    expect(get("shortcut-recording-save")).not.toBeNull();
    await fireEvent.keyDown(window, { key: "w", code: "KeyW", ctrlKey: true });
    expect(get("shortcut-conflict-save")).not.toBeNull();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(get("shortcut-recording-save")).toBeNull();
    expect(onUpdate).not.toHaveBeenCalled();
  });
});
