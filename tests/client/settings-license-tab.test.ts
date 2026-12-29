// @vitest-environment happy-dom

/**
 * Settings → License, mounted (#1789).
 *
 * **Required — no source-level fallback.** After the fix both branch strings
 * live in one file, so any source read matches `tandem activate` whichever arm
 * actually renders. Likewise for the unavailability line: the testid snapshot
 * (`testid-coverage.test.ts`) extracts ids from **file text**, so an `{#if}`
 * that never fires passes it.
 *
 * Precedent: `settings-push-routes.test.ts` (mutable-cell `vi.mock` of the
 * same `isTauriRuntime` discriminant, then `render(...)` of a settings tab).
 */

import { render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TandemSettings } from "../../src/client/hooks/useTandemSettings.svelte";
import { aiOffSection, type LicenseStatusResponse } from "../../src/client/utils/license-ui";
import {
  TANDEM_PURCHASE_URL,
  TANDEM_SITE_URL,
  TANDEM_SUPPORT_EMAIL,
} from "../../src/shared/constants";

// Set BEFORE mount — the tab captures it once at init, which is the point of
// the fix (the runtime never changes under a live component).
let tauri = false;
vi.mock(import("../../src/client/tauri/runtime"), async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/client/tauri/runtime")>();
  return { ...actual, isTauriRuntime: () => tauri };
});

const fetchLicenseStatus = vi.fn<() => Promise<LicenseStatusResponse>>();
const deactivateLicenseClient =
  vi.fn<() => Promise<{ ok: true; removed: boolean } | { ok: false; error: string }>>();
vi.mock(import("../../src/client/hooks/useLicense"), () => ({
  fetchLicenseStatus: () => fetchLicenseStatus(),
  activateLicenseClient: vi.fn(),
  deactivateLicenseClient: () => deactivateLicenseClient(),
}));

const { licenseStore } = await import("../../src/client/hooks/useLicense.svelte");
const SettingsLicenseTab = (
  await import("../../src/client/components/settings-tabs/SettingsLicenseTab.svelte")
).default;

const TRIAL: LicenseStatusResponse = {
  gateActive: true,
  status: "trial",
  updateWindowCurrent: false,
  trial: { daysRemaining: 5 },
};

function makeProps() {
  return {
    open: true,
    settings: {
      selectionDwellMs: 1000,
      selectionToolbar: true,
      marginView: false,
    } as TandemSettings,
    onUpdate: vi.fn(),
    connected: true,
    reconnectAttempts: 0,
    readOnly: false,
    notify: vi.fn(),
  };
}

const byTestId = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`[data-testid='${id}']`);
const flat = (el: HTMLElement | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

/** Flush the microtask queue so an in-flight poll's awaited fetch settles. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  fetchLicenseStatus.mockReset();
  deactivateLicenseClient.mockReset();
  licenseStore.stop();
});

afterEach(() => {
  licenseStore.stop();
  tauri = false;
  vi.restoreAllMocks();
});

describe("Settings → License — a failed status poll is visible (#1789)", () => {
  /**
   * The `status === null` seam: `stop()` never clears `status` and `set()`
   * always assigns a non-null one, so this row is reachable ONLY by letting the
   * very first poll of a fresh module instance reject. Asserted in the same
   * test rather than assumed.
   *
   * **This describe must stay FIRST in the file.** The CLI-hint block below
   * seeds a status through `licenseStore.set()` to exercise the server-side
   * `cliActivateEffective` flag, and the singleton keeps it — so running that
   * one first makes `status` non-null here and this row unreachable. The
   * `expect(...).toBeNull()` above is what turns that mistake into a failure
   * rather than a silently weaker test.
   */
  it("no status at all ⇒ unknown pill, no last-known-state wording", async () => {
    fetchLicenseStatus.mockRejectedValue(new Error("ECONNREFUSED"));
    await licenseStore.refresh();
    await flush();
    expect(licenseStore.status).toBeNull();
    expect(licenseStore.statusUnavailable).toBe(true);

    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    const warning = byTestId(container, "license-status-unavailable");
    expect(warning).toBeTruthy();
    expect(flat(warning)).not.toContain("last known state");
    expect(flat(warning)).toContain("hasn't reached");
    // The pill is the discriminating surface: this is where the unconditional
    // fallback used to assert the gate was off with no evidence at all.
    expect(flat(byTestId(container, "license-status-pill"))).not.toBe(
      "Not enforced in this version",
    );
    // #2204 finding 1: with no status the reason code is unknown too, so the
    // purchase link (and the beta offer inside it) waits; an unverifiable
    // holder must never see it, not even for the seconds after launch.
    expect(byTestId(container, "license-buy-link")).toBeNull();
    expect(byTestId(container, "license-beta-link")).toBeNull();
    expect(byTestId(container, "license-support-link")).toBeTruthy();
  });

  it("a stale status ⇒ the warning carries the last-known-state wording", async () => {
    fetchLicenseStatus.mockResolvedValueOnce(TRIAL);
    await licenseStore.refresh();
    await flush();
    fetchLicenseStatus.mockRejectedValue(new Error("down"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await licenseStore.refresh();
    await flush();

    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    const warning = byTestId(container, "license-status-unavailable");
    expect(warning).toBeTruthy();
    expect(flat(warning)).toContain("last known state");
  });

  /**
   * Review round 1. The block is inserted and removed under a live Settings
   * tab, so without a live-region role a screen-reader user keeps reading a
   * pill and countdown the page has just stopped vouching for — the exact
   * silent staleness it exists to end. `status`, not `alert`: it is transient
   * and self-clearing on the next successful poll.
   */
  it("the live region is present and polite BEFORE the warning appears", async () => {
    // Review round 2: the container is what must already be in the
    // accessibility tree. NVDA/JAWS announce CHANGES to a live region they
    // were already tracking; a node inserted with its text already present is
    // routinely missed — and that insertion is the only case this block has.
    fetchLicenseStatus.mockResolvedValue(TRIAL);
    await licenseStore.refresh();
    await flush();

    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    const region = byTestId(container, "license-status-live-region");
    expect(region).toBeTruthy();
    // Polite, not `alert`: transient and self-clearing on the next good poll.
    expect(region?.getAttribute("role")).toBe("status");
    // Empty while healthy — it must occupy no space and say nothing.
    expect(byTestId(container, "license-status-unavailable")).toBeNull();
    expect(flat(region)).toBe("");
  });

  it("the warning renders INSIDE that same live region", async () => {
    fetchLicenseStatus.mockRejectedValue(new Error("down"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await licenseStore.refresh();
    await flush();

    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    const warning = byTestId(container, "license-status-unavailable");
    expect(warning).toBeTruthy();
    // A warning rendered as a SIBLING of the region announces nothing, which is
    // the pre-fix behaviour under a different shape.
    expect(byTestId(container, "license-status-live-region")?.contains(warning)).toBe(true);
  });

  it("a healthy poll renders no warning", async () => {
    fetchLicenseStatus.mockResolvedValue(TRIAL);
    await licenseStore.refresh();
    await flush();

    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    expect(byTestId(container, "license-status-unavailable")).toBeNull();
  });
});

describe("Settings → License — the CLI hint is browser/npm only (#1789)", () => {
  /**
   * The NEGATIVE is the point of (a): the desktop bundle ships no `tandem`
   * binary (`bundle.resources` carries no `dist/cli`; `externalBin` is the two
   * sidecars), and a separately installed npm CLI writes `license.json` under
   * its own app-data root, which the desktop never reads. A fix that adds paste
   * copy without removing the CLI offer passes any "mentions paste" assertion.
   */
  it("desktop offers no command to run", () => {
    tauri = true;
    // Review round 2: seed the SERVER half true, so `isDesktop` is the only
    // thing that can hide the clause. Without this the singleton still held the
    // first describe's status, which carries no `cliActivateEffective` at all
    // — the hint was already hidden by the other half of the `&&`, and
    // dropping `!isDesktop &&` from the template left every test in this file
    // green (verified by mutation).
    licenseStore.set({ ...TRIAL, cliActivateEffective: true });
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    const section = byTestId(container, "license-settings-section");
    expect(flat(section)).not.toContain("tandem activate");
    expect(flat(section)).toContain("Paste a license key");
  });

  it("browser/npm keeps it", () => {
    tauri = false;
    // The server's half of the discriminant: this process reads the npm
    // env-paths root, so the command it names would land where it reads.
    licenseStore.set({ ...TRIAL, cliActivateEffective: true });
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    expect(flat(byTestId(container, "license-settings-section"))).toContain("tandem activate");
  });

  /**
   * Review round 1. `isTauriRuntime()` is a WebView test, not a test of which
   * app-data root the server uses — and a desktop install serves this very
   * client on `http://127.0.0.1:3479` (`bundle.resources` ships `dist/client/`).
   * Opened there in a browser the runtime check reads FALSE, so the withdrawn
   * hint came back on the one install where following it writes `license.json`
   * into a directory the desktop never reads. Only the server can tell the
   * roots apart, so `cliActivateEffective` decides.
   */
  it("the desktop's own client in a browser offers no command either", () => {
    tauri = false;
    licenseStore.set({ ...TRIAL, cliActivateEffective: false });
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    const section = byTestId(container, "license-settings-section");
    expect(flat(section)).not.toContain("tandem activate");
    expect(flat(section)).toContain("Paste a license key");
  });

  /** Absence is not permission: an older server, or the LAN-scrubbed payload,
   *  sends no flag at all, and the hint must stay withdrawn. */
  it("a payload with no flag at all hides it", () => {
    tauri = false;
    licenseStore.set({ ...TRIAL });
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    expect(flat(byTestId(container, "license-settings-section"))).not.toContain("tandem activate");
  });
});

/**
 * Review round 2 (#1819), revised 2026-10-09. `window_ended_copy`
 * (src-tauri/src/update_dialogs.rs) points a licensed user whose window has lapsed at
 * Settings -> License, and its docblock justifies naming that surface with the
 * claim that the tab holds the clickable way out a native message box cannot.
 * That way out used to be a "Renew" link to the purchase page. Since ADR-040's
 * decisions A5 and B6 (2026-10-09) every key includes all future updates and
 * there is no renewal product, so the way out is support: a lapsed window on a
 * sold key means something went wrong. This is the test that keeps the Rust
 * docblock honest, and keeps a renewal link from coming back unnoticed.
 */
describe("Settings → License — the ended update window offers a way out (#1819)", () => {
  const LAPSED: LicenseStatusResponse = {
    gateActive: true,
    status: "licensed",
    updateWindowCurrent: false,
    license: { email: "paying@example.com", type: "paid" },
  };

  it("the ended-window warning carries a support link, and no renewal link", () => {
    licenseStore.set(LAPSED);
    const { container } = render(SettingsLicenseTab, { props: makeProps() });

    const warning = byTestId(container, "license-update-window-ended");
    expect(warning).toBeTruthy();
    const support = byTestId(container, "license-window-support-link") as HTMLAnchorElement | null;
    expect(support).toBeTruthy();
    // Inside the warning, not somewhere else on the tab: the "Buy a license"
    // link further down is not an answer for someone who already holds a key.
    expect(warning?.contains(support)).toBe(true);
    expect(support?.getAttribute("href")).toBe(`mailto:${TANDEM_SUPPORT_EMAIL}`);
    expect(byTestId(container, "license-renew-link")).toBeNull();
    expect(flat(warning).toLowerCase()).not.toContain("renew");
  });

  it("a current window shows neither the warning nor its support link", () => {
    licenseStore.set({ ...LAPSED, updateWindowCurrent: true });
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    expect(byTestId(container, "license-update-window-ended")).toBeNull();
    expect(byTestId(container, "license-window-support-link")).toBeNull();
  });
});

/**
 * The purchase link hides from anyone holding an unverifiable licence file, a
 * trial included (#1521, ADR-040 decision 8). `aiNotice` is null during a
 * trial, so the link keys on the reason code directly. The support line stays
 * in every case.
 */
describe("Settings → License — no purchase link for an unverifiable licence (#1521)", () => {
  const RESTRICTED: LicenseStatusResponse = {
    gateActive: true,
    status: "restricted",
    updateWindowCurrent: false,
  };

  it.each([
    ["restricted + unverifiable", { ...RESTRICTED, licenseUnverifiable: "BAD_SIGNATURE" }, false],
    ["trial + unverifiable", { ...TRIAL, licenseUnverifiable: "MALFORMED" }, false],
    ["restricted + unlicensed", RESTRICTED, true],
    ["a plain trial", TRIAL, true],
    // #1943: a dark build carries no reason code, only `licenseFileUnverifiable`,
    // and the Remove section says the file fails its check — so no buy link.
    [
      "a dark build with a licence file that would not verify",
      {
        gateActive: false,
        updateWindowCurrent: false,
        licenseInstalled: false,
        licenseFileUnverifiable: true,
      },
      false,
    ],
    [
      "a dark build with nothing installed",
      { gateActive: false, updateWindowCurrent: false, licenseInstalled: false },
      true,
    ],
  ] as const)("%s ⇒ buy link shown: %s", (_label, state, buy) => {
    licenseStore.set(state as LicenseStatusResponse);
    const { container, unmount } = render(SettingsLicenseTab, { props: makeProps() });
    expect(byTestId(container, "license-buy-link") !== null).toBe(buy);
    // The beta-tester offer travels with the buy link: whoever is offered a
    // purchase is also told a qualifying tester gets the key free.
    expect(byTestId(container, "license-beta-link") !== null).toBe(buy);
    if (buy) expect(flat(container)).toContain("Beta tester who sent feedback?");
    // The support mailto renders in every case.
    expect(byTestId(container, "license-support-link")?.getAttribute("href")).toBe(
      `mailto:${TANDEM_SUPPORT_EMAIL}`,
    );
    expect(flat(container)).toContain("Trouble activating?");
    unmount();
  });
});

/**
 * Bryan, 2026-12-29: the way to buy was "a little hard to find" here. Without a
 * license it is the section's main button, above the key form, in the section
 * the trial banner's notice and every "AI is off" link jump to.
 */
describe("Settings → License — Buy is the main button without a license", () => {
  const RESTRICTED: LicenseStatusResponse = {
    gateActive: true,
    status: "restricted",
    updateWindowCurrent: false,
  };
  const quiet = (container: HTMLElement) =>
    byTestId(container, "license-activate-submit")?.classList.contains("quiet");

  it.each([
    ["trial", TRIAL],
    ["restricted", RESTRICTED],
  ] as const)(
    "%s ⇒ one buy button, before the key box, in the section links land on",
    (_l, state) => {
      licenseStore.set(state);
      const { container, unmount } = render(SettingsLicenseTab, { props: makeProps() });
      const section = container.querySelector<HTMLElement>(
        `[data-settings-section='${aiOffSection("unlicensed")}']`,
      );
      const buys = container.querySelectorAll<HTMLAnchorElement>(
        "[data-testid='license-buy-link']",
      );
      expect(buys).toHaveLength(1);
      expect(buys[0].classList.contains("license-buy")).toBe(true);
      expect(buys[0].getAttribute("href")).toBe(TANDEM_PURCHASE_URL);
      expect(section?.contains(buys[0])).toBe(true);
      const input = byTestId(container, "license-activate-input");
      expect(input).toBeTruthy();
      expect(
        buys[0].compareDocumentPosition(input as HTMLElement) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(quiet(container)).toBe(true);
      const described = input?.getAttribute("aria-describedby");
      expect(container.querySelector(`#${described}`)?.textContent).toBe("Already have a key?");
      expect(container.querySelectorAll("[data-testid='license-beta-link']")).toHaveLength(1);
      expect(flat(container).match(/runs forever/g)).toHaveLength(1);
      unmount();
    },
  );

  it.each([
    ["licensed", { gateActive: true, status: "licensed", updateWindowCurrent: true }],
    ["trial + unverifiable", { ...TRIAL, licenseUnverifiable: "MALFORMED" }],
    ["restricted + unverifiable", { ...RESTRICTED, licenseUnverifiable: "BAD_SIGNATURE" }],
    ["grace", { gateActive: true, status: "grace", updateWindowCurrent: false }],
    ["dark build", { gateActive: false, updateWindowCurrent: false, licenseInstalled: false }],
  ] as const)("%s ⇒ no buy button, and Activate stays the main one", (_l, state) => {
    licenseStore.set(state as LicenseStatusResponse);
    const { container, unmount } = render(SettingsLicenseTab, { props: makeProps() });
    expect(container.querySelector(".license-buy")).toBeNull();
    expect(flat(container)).not.toContain("Already have a key?");
    expect(quiet(container)).toBe(false);
    expect(flat(container).match(/runs forever/g)).toHaveLength(1);
    unmount();
  });
});

describe("SettingsLicenseTab — beta offer beside a working licence", () => {
  it.each([
    [
      "licensed",
      {
        gateActive: true,
        status: "licensed",
        updateWindowCurrent: true,
        license: { email: "a@b.c", type: "personal" },
      },
    ],
    [
      "a dark build with a licence installed",
      { gateActive: false, updateWindowCurrent: true, licenseInstalled: true },
    ],
  ] as const)("%s ⇒ no beta offer", (_label, state) => {
    licenseStore.set(state as LicenseStatusResponse);
    const { container, unmount } = render(SettingsLicenseTab, { props: makeProps() });
    expect(byTestId(container, "license-beta-link")).toBeNull();
    expect(flat(container)).not.toContain("Beta tester who sent feedback?");
    unmount();
  });
});

/**
 * The grace period (#2231): the notice replaces the plain unverifiable warning
 * (one remedy, not two), and there is still no purchase link.
 */
describe("Settings → License — the grace period (#2231)", () => {
  const GRACE: LicenseStatusResponse = {
    gateActive: true,
    status: "grace",
    updateWindowCurrent: false,
    licenseUnverifiable: "BAD_SIGNATURE",
    grace: {
      firstFailedAt: new Date(2026, 9, 29, 12).toISOString(),
      endsAt: new Date(2026, 10, 12, 12).toISOString(),
      daysRemaining: 6,
    },
  };

  it("shows the grace notice with its date, no plain warning, and no buy link", () => {
    licenseStore.set(GRACE);
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    const notice = byTestId(container, "license-grace-notice");
    expect(notice).toBeTruthy();
    expect(notice?.getAttribute("role")).toBe("alert");
    expect(flat(notice)).toContain("until 2026-11-12");
    expect(flat(notice)).toContain(TANDEM_SUPPORT_EMAIL);
    expect(byTestId(container, "license-unverifiable-warning")).toBeNull();
    expect(byTestId(container, "license-buy-link")).toBeNull();
    expect(flat(byTestId(container, "license-status-pill"))).toBe(
      "License not verified — AI on for 6 more days",
    );
  });

  it("outside grace, an unverifiable licence keeps the plain warning (positive twin)", () => {
    licenseStore.set({
      gateActive: true,
      status: "restricted",
      updateWindowCurrent: false,
      licenseUnverifiable: "BAD_SIGNATURE",
    });
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    expect(byTestId(container, "license-grace-notice")).toBeNull();
    expect(byTestId(container, "license-unverifiable-warning")).toBeTruthy();
  });
});

/** "Remove license" (#1943): local only, behind an inline confirm. */
describe("Settings → License — Remove license (#1943)", () => {
  const LICENSED: LicenseStatusResponse = {
    gateActive: true,
    status: "licensed",
    updateWindowCurrent: true,
    license: { email: "paying@example.com", type: "personal" },
  };

  it.each([
    ["licensed (armed)", LICENSED, true],
    [
      "a dark build with a licence installed",
      { ...LICENSED, gateActive: false, licenseInstalled: true },
      true,
    ],
    [
      "grace",
      {
        gateActive: true,
        status: "grace",
        updateWindowCurrent: false,
        licenseUnverifiable: "MALFORMED",
        grace: { firstFailedAt: "x", endsAt: "y", daysRemaining: 2 },
      },
      true,
    ],
    [
      "restricted + unverifiable",
      {
        gateActive: true,
        status: "restricted",
        updateWindowCurrent: false,
        licenseUnverifiable: "UNKNOWN",
      },
      true,
    ],
    ["a plain trial (no licence file)", TRIAL, false],
    [
      "a dark build with nothing installed",
      { ...LICENSED, gateActive: false, licenseInstalled: false },
      false,
    ],
    [
      "a dark build with a licence file that would not verify",
      { ...LICENSED, gateActive: false, licenseInstalled: false, licenseFileUnverifiable: true },
      true,
    ],
  ] as const)("%s ⇒ section shown: %s", (_label, state, shown) => {
    licenseStore.set(state as LicenseStatusResponse);
    const { container, unmount } = render(SettingsLicenseTab, { props: makeProps() });
    expect(byTestId(container, "license-remove-section") !== null).toBe(shown);
    unmount();
  });

  it("asks first; Cancel deletes nothing", async () => {
    licenseStore.set(LICENSED);
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    expect(byTestId(container, "license-remove-confirm")).toBeNull();
    byTestId(container, "license-remove-button")?.click();
    await flush();
    const confirm = byTestId(container, "license-remove-confirm");
    expect(confirm).toBeTruthy();
    expect(flat(confirm)).toContain("activate the same key again any time");
    byTestId(container, "license-remove-cancel")?.click();
    await flush();
    expect(byTestId(container, "license-remove-confirm")).toBeNull();
    expect(deactivateLicenseClient).not.toHaveBeenCalled();
  });

  it("a key that fails its check is NOT promised a reactivation", async () => {
    licenseStore.set({
      gateActive: true,
      status: "grace",
      updateWindowCurrent: false,
      licenseUnverifiable: "BAD_SIGNATURE",
      grace: { firstFailedAt: "x", endsAt: "y", daysRemaining: 2 },
    });
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    byTestId(container, "license-remove-button")?.click();
    await flush();
    const text = flat(byTestId(container, "license-remove-confirm"));
    expect(text).toContain("can't be activated again");
    expect(text).not.toContain("activate the same key again any time");
  });

  it("on a dark build, says nothing changes now and the key is needed at v1.0", async () => {
    licenseStore.set({ ...LICENSED, gateActive: false, licenseInstalled: true });
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    byTestId(container, "license-remove-button")?.click();
    await flush();
    const text = flat(byTestId(container, "license-remove-confirm"));
    expect(text).toContain("nothing changes now");
    expect(text).not.toContain("AI features will turn off");
  });

  it("on a dark build with a failing file, promises neither v1.0 use nor a purchase", async () => {
    licenseStore.set({
      ...LICENSED,
      gateActive: false,
      licenseInstalled: false,
      licenseFileUnverifiable: true,
    });
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    byTestId(container, "license-remove-button")?.click();
    await flush();
    const text = flat(byTestId(container, "license-remove-confirm"));
    expect(text).toContain("nothing changes now");
    expect(text).toContain("wouldn't work at v1.0");
    expect(text).not.toContain("will be needed at v1.0");
    expect(text).not.toContain(TANDEM_SITE_URL);
  });

  it("confirming removes, notifies and re-polls", async () => {
    licenseStore.set(LICENSED);
    deactivateLicenseClient.mockResolvedValue({ ok: true, removed: true });
    fetchLicenseStatus.mockResolvedValue({ ...TRIAL });
    const props = makeProps();
    const { container } = render(SettingsLicenseTab, { props });
    byTestId(container, "license-remove-button")?.click();
    await flush();
    byTestId(container, "license-remove-confirm-btn")?.click();
    await flush();
    await flush();
    expect(deactivateLicenseClient).toHaveBeenCalledTimes(1);
    expect(props.notify).toHaveBeenCalledWith("info", "License removed.");
    expect(fetchLicenseStatus).toHaveBeenCalled();
    expect(byTestId(container, "license-remove-error")).toBeNull();
  });

  it("a removal whose re-poll fails says the status could not be refreshed", async () => {
    licenseStore.set(LICENSED);
    deactivateLicenseClient.mockResolvedValue({ ok: true, removed: true });
    fetchLicenseStatus.mockRejectedValue(new Error("offline"));
    const props = makeProps();
    const { container } = render(SettingsLicenseTab, { props });
    byTestId(container, "license-remove-button")?.click();
    await flush();
    byTestId(container, "license-remove-confirm-btn")?.click();
    await flush();
    await flush();
    expect(props.notify).toHaveBeenCalledTimes(1);
    const [, message] = props.notify.mock.calls[0] as [string, string];
    expect(message).toContain("License removed.");
    expect(message).toContain("Couldn't refresh the license status");
  });

  it("a poll that hides the section disarms an open confirm step", async () => {
    licenseStore.set(LICENSED);
    const { container } = render(SettingsLicenseTab, { props: makeProps() });
    byTestId(container, "license-remove-button")?.click();
    await flush();
    expect(byTestId(container, "license-remove-confirm")).toBeTruthy();
    licenseStore.set(TRIAL);
    await flush();
    expect(byTestId(container, "license-remove-section")).toBeNull();
    licenseStore.set(LICENSED);
    await flush();
    expect(byTestId(container, "license-remove-section")).toBeTruthy();
    expect(byTestId(container, "license-remove-confirm")).toBeNull();
  });

  it("a failure is shown inline and the confirm stays open", async () => {
    licenseStore.set(LICENSED);
    deactivateLicenseClient.mockResolvedValue({ ok: false, error: "Tandem couldn't remove it." });
    const props = makeProps();
    const { container } = render(SettingsLicenseTab, { props });
    byTestId(container, "license-remove-button")?.click();
    await flush();
    byTestId(container, "license-remove-confirm-btn")?.click();
    await flush();
    await flush();
    const err = byTestId(container, "license-remove-error");
    expect(err?.getAttribute("role")).toBe("alert");
    expect(flat(err)).toBe("Tandem couldn't remove it.");
    expect(byTestId(container, "license-remove-confirm")).toBeTruthy();
    expect(props.notify).not.toHaveBeenCalled();
  });
});
