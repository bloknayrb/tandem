// @vitest-environment happy-dom

/**
 * The destinations table against the pages themselves. Every page is mounted in
 * each environment that changes what it shows, and the headings found there must
 * be exactly the rows the table gives that page: a row with no heading is a link
 * to nowhere, and a heading with no row is a section nothing can point at.
 */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSettings, type TandemSettings } from "../../src/client/hooks/useTandemSettings";
import {
  SETTINGS_SECTIONS,
  type SettingsSectionId,
  sectionExists,
  sectionHeadingId,
} from "../../src/client/settings/destinations";
import { SETTINGS_TAB_IDS, type SettingsTabId } from "../../src/client/settings/ids";
import { ACP_ENABLED, CODEX_AGENT_ENABLED } from "../../src/shared/acp/contract";
import { API_CODEX_WAKE } from "../../src/shared/codex/contract";
import { readDialogsSource } from "../helpers/app-source";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

const env = vi.hoisted(() => ({ desktop: false, startup: "ok" as "ok" | "fails" | "pending" }));

vi.mock(import("../../src/client/tauri/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  isTauriRuntime: () => env.desktop,
}));
vi.mock(import("../../src/client/tauri/invoke"), async (importOriginal) => ({
  ...(await importOriginal()),
  loadInvoke: (async () => async (cmd: string) => {
    if (cmd === "autostart_get_status") {
      if (env.startup === "pending") return new Promise(() => {});
      if (env.startup === "ok") return { enabled: false, trayAvailable: true, error: null };
    }
    throw new Error("not stubbed");
  }) as never,
}));

const { default: SettingsModal } = await import("../../src/client/components/SettingsModal.svelte");
const { licenseStore } = await import("../../src/client/hooks/useLicense.svelte");
const { DEFAULT_SETTINGS_TABS } = await import("../../src/client/settings/tabs");

let claudeCode = false;

beforeEach(() => {
  installLocalStorageStub();
  env.desktop = false;
  env.startup = "ok";
  claudeCode = false;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      String(url).endsWith("/api/integrations")
        ? Promise.resolve(
            new Response(
              JSON.stringify({ integrations: claudeCode ? [{ kind: "claude-code" }] : [] }),
            ),
          )
        : String(url).endsWith(API_CODEX_WAKE)
          ? Promise.resolve(new Response(JSON.stringify({ enabled: true, sessions: 0 })))
          : new Promise(() => {}),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountPage(
  page: string,
  section?: SettingsSectionId,
  settings: Partial<TandemSettings> = {},
) {
  const onUpdate = vi.fn();
  const { container } = render(SettingsModal, {
    props: {
      open: true,
      onClose: vi.fn(),
      settings: { ...loadSettings(), ...settings },
      onUpdate,
      initialTabId: page,
      initialSectionId: section,
    },
  });
  const sections = () =>
    [...container.querySelectorAll<HTMLElement>("[data-settings-section]")].map((el) => ({
      id: el.dataset.settingsSection as SettingsSectionId,
      heading: el.querySelector<HTMLElement>("[data-settings-heading]"),
    }));
  const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid='${id}']`);
  return { container, sections, find, onUpdate };
}

const rowsFor = (page: string) =>
  (Object.keys(SETTINGS_SECTIONS) as SettingsSectionId[]).filter(
    (id) => SETTINGS_SECTIONS[id].page === page,
  );

/** Rows an ordinary visit leaves out, and what has to be true to show them. */
const NEEDS_CLAUDE_CODE: SettingsSectionId[] = [
  "claude-folder",
  "tandem-claude",
  "real-time-updates",
];
/** Shown only with a license to remove, checked on its own below, or once
 * OpenCode or Codex is the assistant Tandem runs. */
const CONDITIONAL: SettingsSectionId[] = ["remove-license", "opencode-startup", "codex-startup"];

describe("settings destinations", () => {
  const environments = [
    { name: "browser, no Claude Code", desktop: false, withClaude: false, consoleTheme: false },
    { name: "browser, Claude Code", desktop: false, withClaude: true, consoleTheme: false },
    { name: "desktop, Claude Code", desktop: true, withClaude: true, consoleTheme: false },
    { name: "browser, Console theme", desktop: false, withClaude: false, consoleTheme: true },
  ];

  for (const { name, desktop, withClaude, consoleTheme } of environments) {
    it.each(DEFAULT_SETTINGS_TABS.map((t) => t.id))(
      `%s has exactly its rows (${name})`,
      async (page) => {
        env.desktop = desktop;
        claudeCode = withClaude;
        const absent = new Set<SettingsSectionId>([
          ...CONDITIONAL,
          ...rowsFor(page).filter(
            (id) =>
              !sectionExists(id, {
                desktop,
                consoleTheme,
                managedAgents: ACP_ENABLED,
                codexAgent: CODEX_AGENT_ENABLED,
              }),
          ),
          ...(withClaude ? [] : NEEDS_CLAUDE_CODE),
        ]);
        const expected = rowsFor(page).filter((id) => !absent.has(id));
        expect(expected.length).toBeGreaterThan(0);

        const { sections } = mountPage(page, undefined, consoleTheme ? { theme: "console" } : {});
        // Let every read that can add a section land first: a wrong extra row
        // would otherwise arrive after the comparison had already passed.
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
        await waitFor(() =>
          expect(
            sections()
              .map((s) => s.id)
              .sort(),
          ).toEqual([...expected].sort()),
        );
        for (const { id, heading } of sections()) {
          expect(heading?.tagName, id).toBe(id === "font-by-file-type" ? "H4" : "H3");
          expect(heading?.id, id).toBe(sectionHeadingId(id));
          expect(heading?.tabIndex, id).toBe(-1);
          expect(heading?.textContent?.trim(), id).toBe(SETTINGS_SECTIONS[id].label);
        }
      },
    );
  }

  it("gives the license-removal section its row's heading", () => {
    licenseStore.set({
      gateActive: true,
      status: "licensed",
      updateWindowCurrent: true,
      license: { email: "paying@example.com", type: "personal" },
    });
    const { sections } = mountPage("license");
    const removal = sections().find((s) => s.id === "remove-license");
    expect(removal?.heading?.textContent?.trim()).toBe(SETTINGS_SECTIONS["remove-license"].label);
    licenseStore.set({ gateActive: false, status: "trial", updateWindowCurrent: false });
  });

  it("covers every page, and names only pages that exist", () => {
    const pages = new Set(Object.values(SETTINGS_SECTIONS).map((s) => s.page));
    expect([...pages].sort()).toEqual(Object.values(SETTINGS_TAB_IDS).sort());
  });

  describe("the login setting, when a visit asks for it", () => {
    it("says it is still being read, or could not be, under the same heading", async () => {
      env.desktop = true;
      env.startup = "pending";
      const pending = mountPage("general", "startup");
      await waitFor(() => expect(document.activeElement?.id).toBe(sectionHeadingId("startup")));
      expect(pending.find("network-autostart-unread")?.textContent).toContain("Checking");
      cleanup();

      env.startup = "fails";
      const failed = mountPage("general", "startup");
      await waitFor(() =>
        expect(failed.find("network-autostart-unread")?.textContent).toContain("couldn't read"),
      );
      expect(document.activeElement?.id).toBe(sectionHeadingId("startup"));
      expect(failed.find("network-autostart-toggle")).toBeNull();
    });

    it("is replaced in place by the control, and focus stays on the heading", async () => {
      env.desktop = true;
      const { find } = mountPage("general", "startup");
      await waitFor(() => expect(find("network-autostart-toggle")).not.toBeNull());
      expect(find("network-autostart-unread")).toBeNull();
      expect(document.activeElement?.id).toBe(sectionHeadingId("startup"));
    });

    it("stays out of an ordinary visit when it could not be read", async () => {
      env.desktop = true;
      env.startup = "fails";
      const { sections, find } = mountPage("general");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sections().map((s) => s.id)).toContain("display-name");
      expect(sections().map((s) => s.id)).not.toContain("startup");
      expect(find("network-autostart-unread")).toBeNull();
    });
  });
});

/**
 * Where each stored preference is changed, or why it has no control. Typed over
 * every field, so a new preference has to say, and a control dropped or moved
 * without its row fails below.
 */
const CONTROLS: Record<keyof TandemSettings, [SettingsTabId, string] | "none"> = {
  leftPanelVisible: "none", // the panel's own toggle
  rightPanelVisible: "none", // the panel's own toggle
  schemaVersion: "none",
  _readOnly: "none",
  panelOrder: "none", // no control since the layout was fixed
  decorationsMuted: "none", // the Decorations eye button; "the eye button" below
  models: "none", // the model list, which has its own tests
  defaultModelId: "none", // the model list
  theme: ["appearance", "theme-dark-btn"],
  systemLightVariant: ["appearance", "appearance-system-light-warm"],
  accentHue: ["appearance", "accent-hue-slider"],
  density: ["appearance", "density-compact-btn"],
  uniformTabWidth: ["appearance", "appearance-uniform-tab-width"],
  textSize: ["editor", "text-size-l-btn"],
  textSizePx: ["editor", "text-size-larger-btn"],
  editorFont: ["editor", "editor-font-serif-btn"],
  editorMeasure: ["editor", "editor-measure-wide"],
  fontByExtension: ["editor", "font-by-extension-row-md"],
  formattingBarVisible: ["editor", "appearance-formatting-bar"],
  selectionToolbar: ["editor", "settings-modal-selection-toolbar-toggle"],
  spellcheck: ["editor", "editor-spellcheck-toggle"],
  smartTypography: ["editor", "editor-smart-typography"],
  showRawMarkdown: ["editor", "appearance-show-raw-markdown"],
  showSoftBreaks: ["editor", "editor-show-soft-breaks"],
  sourceViewLineWrap: ["editor", "editor-source-line-wrap"],
  scrollPill: ["editor", "appearance-scroll-pill"],
  primaryTab: ["collaboration", "default-tab-chat-btn"],
  railHoverReveal: ["collaboration", "appearance-rail-hover-reveal"],
  soloRailHidden: ["collaboration", "settings-modal-solo-rail-hidden-toggle"],
  marginView: ["collaboration", "settings-modal-margin-view-toggle"],
  hideMarginWithRightPanel: ["collaboration", "settings-modal-margin-hide-with-panel-toggle"],
  marginLineReach: ["collaboration", "margin-line-reach-always-btn"],
  showAuthorship: ["collaboration", "appearance-show-authorship"],
  showComments: ["collaboration", "appearance-show-comments"],
  showHighlights: ["collaboration", "appearance-show-highlights"],
  showNotes: ["collaboration", "appearance-show-notes"],
  highContrast: ["accessibility", "high-contrast-toggle"],
  reduceMotion: ["accessibility", "reduce-motion-toggle"],
  annotationPatterns: ["accessibility", "annotation-patterns-toggle"],
  chatNotifications: ["notifications", "notifications-enable-toggle"],
  chatNotificationContent: ["notifications", "notifications-content-select"],
  chatAttentionFlash: ["notifications", "notifications-flash-toggle"],
  chatSeenWhenVisible: ["notifications", "notifications-visible-toggle"],
  chatSound: ["notifications", "notifications-sound-select"],
  chatSoundVolume: ["notifications", "notifications-volume-slider"],
  customShortcuts: ["shortcuts", "shortcuts-reset-all"],
  defaultSaveDirectory: ["general", "settings-default-save-folder-input"],
  selectionDwellMs: ["claude-code", "settings-modal-dwell-time-slider"],
  degradedBannerDelayMs: ["network", "network-degraded-delay-slider"],
  sidecarRetryStrategy: ["network", "network-retry-strategy"],
};

/** Controls that store what they set somewhere else. */
const OTHER_CONTROLS: [SettingsTabId, string][] = [
  ["general", "settings-modal-display-name"],
  ["notifications", "notifications-test-button"],
  ["claude-code", "settings-modal-open-integration-wizard"],
  ["models", "chat-answerer-section"],
  ["models", "local-model-editing-toggle"],
  ["network", "network-restart-sidecar"],
  ["about", "settings-modal-view-changelog-btn"],
  ["about", "settings-modal-view-documentation-btn"],
  ["about", "settings-modal-copy-diagnostics-btn"],
  ["about", "settings-modal-report-bug-link"],
];

describe("the Claude folder, when a visit asks for it", () => {
  const land = () => mountPage("claude-code", "claude-folder");
  const heading = sectionHeadingId("claude-folder");

  it("points to setup when Claude Code isn't there, and only then", async () => {
    const { find } = land();
    await waitFor(() =>
      expect(find("settings-modal-working-directory-unready")?.textContent).toContain(
        "isn't set up",
      ),
    );
    expect(document.activeElement?.id).toBe(heading);
    expect(find("settings-modal-working-directory")).toBeNull();
    await fireEvent.click(find("settings-link-connect-app") as HTMLElement);
    await waitFor(() => expect(document.activeElement?.id).toBe(sectionHeadingId("connect-app")));
    // It was drawn for that visit alone.
    expect(find("settings-modal-working-directory-unready")).toBeNull();
  });

  it("becomes the real control under the same focused heading", async () => {
    claudeCode = true;
    const { find } = land();
    await waitFor(() => expect(document.activeElement?.id).toBe(heading));
    const reached = document.activeElement;
    await waitFor(() => expect(find("settings-modal-working-directory-input")).not.toBeNull());
    expect(document.activeElement).toBe(reached);
    expect(find("settings-modal-working-directory-unready")).toBeNull();
  });
});

describe("where each control is", () => {
  it.each(DEFAULT_SETTINGS_TABS.map((t) => t.id))("%s holds its own, and only its own", (page) => {
    const placed = [...Object.values(CONTROLS).filter((row) => row !== "none"), ...OTHER_CONTROLS];
    env.desktop = true;
    const { find } = mountPage(page, undefined, { theme: "system" });
    for (const [home, testid] of placed) {
      expect(find(testid) !== null, `${testid} on ${page}`).toBe(home === page);
    }
  });

  // The rows above name one control per preference. This is all of them, each
  // option and copy included, so none can be dropped, doubled or moved unseen.
  it.each(DEFAULT_SETTINGS_TABS.map((t) => t.id))("every control on %s, in order", async (page) => {
    env.desktop = true;
    claudeCode = true;
    const { container } = mountPage(page, undefined, { theme: "console" });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    const body = container.querySelector(".settings-modal-content") as HTMLElement;
    const controls = [
      ...body.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href]"),
    ].map(
      (el) =>
        el.closest<HTMLElement>("[data-testid]:is(button, input, select, textarea, a, label)")
          ?.dataset.testid ??
        el.getAttribute("aria-label") ??
        el.textContent?.trim().replace(/\s+/g, " "),
    );
    expect(controls).toMatchSnapshot();
  });
});

describe("the eye button's mute, seen from Settings", () => {
  const mark = (view: ReturnType<typeof mountPage>) =>
    view.find("appearance-show-comments")?.querySelector("input") as HTMLInputElement;

  it("says every mark is hidden, and changing a type shows them again", async () => {
    const view = mountPage("collaboration", undefined, { decorationsMuted: true });
    expect(view.find("settings-marks-muted")?.textContent).toContain("hidden right now");
    await fireEvent.click(mark(view));
    expect(view.onUpdate).toHaveBeenCalledWith({ showComments: false, decorationsMuted: false });
  });

  it("says nothing, and writes only the type, while marks show", async () => {
    const view = mountPage("collaboration", undefined, { decorationsMuted: false });
    expect(view.find("settings-marks-muted")).toBeNull();
    await fireEvent.click(mark(view));
    expect(view.onUpdate).toHaveBeenCalledWith({ showComments: false });
  });
});

// Where App's buttons lead is read from source (the mount test drives few of them).
describe("buttons outside Settings that open it", () => {
  const app = readFileSync("src/client/App.svelte", "utf8");

  it.each([
    ["the licence banner", /openSection\(aiOffSection\(licenseStore\.ui\.aiNotice\)\)/g, 1],
    [
      "the model chip and chat's model line",
      /onOpenModelsSettings=\{\(e\) => openSection\("chat-answerer", e\)\}/g,
      2,
    ],
    ["the decorations menus", /onOpenSettings=\{\(\) => openSection\("text-marks"\)\}/g, 2],
    [
      "the chat box's setup pointer",
      /openSection\(remedySection\(aiReadiness\.launcherRemedy\)\)\s*: openSection\(REMEDY_SECTION\[remedy\]\)/g,
      1,
    ],
    ["the empty state", /onOpenSettings=\{\(\) => openSection\("document-sync"\)\}/g, 1],
  ])("%s", (_name, call, times) => {
    expect(app.match(call) ?? []).toHaveLength(times);
  });

  // The wizard is mounted by AppDialogs.svelte (tech-debt step D3.9), which
  // App hands its own `openSection`.
  it("the wizard's models row", () => {
    const dialogs = readDialogsSource();
    expect(
      dialogs.match(/onSetupModels=\{\(\) => openSection\("local-models"\)\}/g) ?? [],
    ).toHaveLength(1);
    const mount = app.slice(app.indexOf("<AppDialogs"));
    expect(mount.slice(0, mount.indexOf("/>"))).toContain("\n      {openSection}\n");
  });
});

describe("links from one section to another", () => {
  it.each(DEFAULT_SETTINGS_TABS.map((t) => t.id))("every link on %s lands", async (page) => {
    env.desktop = true;
    claudeCode = true;
    const linksOn = (view: ReturnType<typeof mountPage>) =>
      [...view.container.querySelectorAll<HTMLElement>("[data-testid^='settings-link-']")].map(
        (el) => el.dataset.testid as string,
      );
    const ids = linksOn(mountPage(page, undefined, { theme: "console" }));
    cleanup();
    for (const id of ids) {
      const view = mountPage(page, undefined, { theme: "console" });
      await fireEvent.click(view.find(id) as HTMLElement);
      const target = sectionHeadingId(id.replace("settings-link-", "") as SettingsSectionId);
      await waitFor(() => expect(document.activeElement?.id, `${page}: ${id}`).toBe(target));
      cleanup();
    }
  });

  it("offers nothing that this window does not have", () => {
    const inBrowser = mountPage("network");
    expect(inBrowser.find("settings-link-startup")).toBeNull();
    expect(inBrowser.find("settings-link-connect-app")).not.toBeNull();
    cleanup();
    const plainTheme = mountPage("appearance", undefined, { theme: "light" });
    expect(plainTheme.find("settings-link-console-sounds")).toBeNull();
    cleanup();
    const consoleTheme = mountPage("appearance", undefined, { theme: "console" });
    expect(consoleTheme.find("settings-link-console-sounds")).not.toBeNull();
  });
});
