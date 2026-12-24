// @vitest-environment happy-dom

/**
 * The destinations table against the pages themselves. Every page is mounted in
 * each environment that changes what it shows, and the headings found there must
 * be exactly the rows the table gives that page: a row with no heading is a link
 * to nowhere, and a heading with no row is a section nothing can point at.
 */

import { cleanup, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSettings } from "../../src/client/hooks/useTandemSettings";
import {
  SETTINGS_SECTIONS,
  type SettingsSectionId,
  sectionHeadingId,
} from "../../src/client/settings/destinations";
import { SETTINGS_TAB_IDS } from "../../src/client/settings/ids";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

const env = vi.hoisted(() => ({ desktop: false, startup: "ok" as "ok" | "fails" | "pending" }));

vi.mock(import("../../src/client/cowork/cowork-helpers"), async (importOriginal) => ({
  ...(await importOriginal()),
  isTauriRuntime: () => env.desktop,
}));
vi.mock(import("../../src/client/cowork/cowork-invoke"), async (importOriginal) => ({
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
        : new Promise(() => {}),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountPage(page: string, section?: SettingsSectionId) {
  const { container } = render(SettingsModal, {
    props: {
      open: true,
      onClose: vi.fn(),
      settings: loadSettings(),
      onUpdate: vi.fn(),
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
  return { container, sections, find };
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
/** Shown only with a license to remove; checked on its own below. */
const NEEDS_LICENSE: SettingsSectionId[] = ["remove-license"];

describe("settings destinations", () => {
  const environments = [
    { name: "browser, no Claude Code", desktop: false, withClaude: false },
    { name: "browser, Claude Code", desktop: false, withClaude: true },
    { name: "desktop, Claude Code", desktop: true, withClaude: true },
  ];

  for (const { name, desktop, withClaude } of environments) {
    it.each(DEFAULT_SETTINGS_TABS.map((t) => t.id))(
      `%s has exactly its rows (${name})`,
      async (page) => {
        env.desktop = desktop;
        claudeCode = withClaude;
        const absent = new Set<SettingsSectionId>([
          ...NEEDS_LICENSE,
          ...(desktop ? [] : (["startup"] as const)),
          ...(withClaude ? [] : NEEDS_CLAUDE_CODE),
        ]);
        const expected = rowsFor(page).filter((id) => !absent.has(id));
        expect(expected.length).toBeGreaterThan(0);

        const { sections } = mountPage(page);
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
          expect(heading?.tagName, id).toBe("H3");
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
      const pending = mountPage("network", "startup");
      await waitFor(() => expect(document.activeElement?.id).toBe(sectionHeadingId("startup")));
      expect(pending.find("network-autostart-unread")?.textContent).toContain("Checking");
      cleanup();

      env.startup = "fails";
      const failed = mountPage("network", "startup");
      await waitFor(() =>
        expect(failed.find("network-autostart-unread")?.textContent).toContain("couldn't read"),
      );
      expect(document.activeElement?.id).toBe(sectionHeadingId("startup"));
      expect(failed.find("network-autostart-toggle")).toBeNull();
    });

    it("is replaced in place by the control, and focus stays on the heading", async () => {
      env.desktop = true;
      const { find } = mountPage("network", "startup");
      await waitFor(() => expect(find("network-autostart-toggle")).not.toBeNull());
      expect(find("network-autostart-unread")).toBeNull();
      expect(document.activeElement?.id).toBe(sectionHeadingId("startup"));
    });

    it("stays out of an ordinary visit when it could not be read", async () => {
      env.desktop = true;
      env.startup = "fails";
      const { sections, find } = mountPage("network");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sections().map((s) => s.id)).toContain("document-sync");
      expect(sections().map((s) => s.id)).not.toContain("startup");
      expect(find("network-autostart-unread")).toBeNull();
    });
  });
});
