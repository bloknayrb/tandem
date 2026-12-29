import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LicenseBanner from "../../src/client/components/LicenseBanner.svelte";
import { licenseStore } from "../../src/client/hooks/useLicense.svelte";
import {
  type LicenseStatusResponse,
  TRIAL_REMINDER_KEY,
  trialReminderOffNotice,
  trialReminderQuiet,
  trialSnoozeDays,
  trialSnoozeUntil,
} from "../../src/client/utils/license-ui";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 5 in the afternoon, local time. */
const NOW = new Date(2026, 11, 29, 17).getTime();

describe("trialSnoozeDays", () => {
  it.each([
    [14, 3],
    [5, 3],
    [4, 1],
    [2, 1],
    [1, null],
    [0, null],
    [null, null],
  ])("%s days left -> %s", (left, days) => {
    expect(trialSnoozeDays(left)).toBe(days);
  });

  // The count is rounded up, so try each trial end a "D days left" can mean,
  // pressed at every half hour of a day.
  it("always comes back before the trial ends", () => {
    for (let at = NOW; at < NOW + DAY; at += HOUR / 2) {
      for (let left = 24 * HOUR + 1; left <= 14 * DAY; left += HOUR / 2) {
        const days = trialSnoozeDays(Math.ceil(left / DAY));
        if (days === null || trialSnoozeUntil(days, at) >= at + left) {
          expect.fail(`pressed ${new Date(at)}, ${left / HOUR} hours left`);
        }
      }
    }
  });

  it("pressed just before midnight, tomorrow is at least 6 hours away", () => {
    const late = new Date(2026, 11, 29, 23, 58).getTime();
    expect(trialSnoozeUntil(1, late)).toBe(late + 6 * HOUR);
  });

  it("is never longer than its days times 24 hours, on the 25-hour day too", () => {
    vi.stubEnv("TZ", "America/New_York");
    try {
      const fallBack = new Date(2026, 10, 1, 0, 30).getTime();
      // Holds only if the zone took: the next midnight is 24.5 hours away.
      expect(new Date(2026, 10, 2).getTime() - fallBack).toBe(24.5 * HOUR);
      expect(trialSnoozeUntil(1, fallBack)).toBe(fallBack + DAY);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("trialReminderQuiet", () => {
  it("a snooze ends at the start of the local day, not at the hour it was pressed", () => {
    const saved = String(trialSnoozeUntil(1, NOW));
    expect(trialReminderQuiet(saved, NOW)).toBe(true);
    expect(trialReminderQuiet(saved, new Date(2026, 11, 29, 23, 59).getTime())).toBe(true);
    expect(trialReminderQuiet(saved, new Date(2026, 11, 30, 0, 0).getTime())).toBe(false);
  });

  it("holds through a small clock correction, but not a clock moved well back", () => {
    const midnight = new Date(2026, 11, 29).getTime();
    const saved = String(trialSnoozeUntil(3, midnight));
    expect(trialReminderQuiet(saved, midnight - 60_000)).toBe(true);
    expect(trialReminderQuiet(saved, midnight - DAY)).toBe(false);
  });

  it("never is for good; nothing saved or an unreadable value shows the banner", () => {
    expect(trialReminderQuiet("never", NOW + 1000 * DAY)).toBe(true);
    for (const bad of [null, "", "soon", "NaN", "Infinity"]) {
      expect(trialReminderQuiet(bad, NOW), String(bad)).toBe(false);
    }
  });
});

describe("LicenseBanner: putting the trial reminder away", () => {
  const trial = (daysRemaining: number): LicenseStatusResponse => ({
    gateActive: true,
    status: "trial",
    trial: { daysRemaining },
    updateWindowCurrent: true,
  });
  const onRemindersOff = vi.fn();
  const mount = () => render(LicenseBanner, { props: { onRemindersOff } });
  const poll = async (status: LicenseStatusResponse) => {
    licenseStore.set(status);
    await tick();
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    localStorage.clear();
    onRemindersOff.mockClear();
    licenseStore.set(trial(9));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
    licenseStore.set({ gateActive: false, status: "licensed", updateWindowCurrent: true });
  });

  it("snooze hides it, a later poll brings it back, and the region host stays", async () => {
    const { getByTestId, queryByTestId } = mount();
    const host = getByTestId("license-banner-live");
    expect(getByTestId("license-trial-snooze").textContent?.trim()).toBe("Remind me in 3 days");
    await fireEvent.click(getByTestId("license-trial-snooze"));
    expect(queryByTestId("license-trial-banner")).toBeNull();
    expect(onRemindersOff).not.toHaveBeenCalled();

    vi.setSystemTime(NOW + 2 * DAY);
    await poll(trial(7));
    expect(queryByTestId("license-trial-banner")).toBeNull();

    vi.setSystemTime(NOW + 3 * DAY);
    await poll(trial(6));
    expect(getByTestId("license-trial-banner")).not.toBeNull();
    expect(getByTestId("license-banner-live")).toBe(host);
  });

  it.each(["license-trial-snooze", "license-trial-never"])(
    "%s keeps the keyboard's place: focus moves to the banner's host, not the page's start",
    async (id) => {
      const { getByTestId } = mount();
      const button = getByTestId(id);
      button.focus();
      await fireEvent.click(button);
      expect(button.isConnected).toBe(false);
      expect(document.activeElement).toBe(getByTestId("license-banner-live"));
    },
  );

  it("the label says how long it waits, and the last day offers no reminder", async () => {
    const { getByTestId, queryByTestId } = mount();
    await poll(trial(2));
    expect(getByTestId("license-trial-snooze").textContent?.trim()).toBe("Remind me tomorrow");
    await poll(trial(1));
    expect(queryByTestId("license-trial-snooze")).toBeNull();
    expect(getByTestId("license-trial-never")).not.toBeNull();
  });

  it("don't show again survives a restart and the rest of the trial", async () => {
    const first = mount();
    await fireEvent.click(first.getByTestId("license-trial-never"));
    expect(first.queryByTestId("license-trial-banner")).toBeNull();
    expect(onRemindersOff).toHaveBeenCalledExactlyOnceWith(true);
    first.unmount();

    const { queryByTestId } = mount();
    vi.setSystemTime(NOW + 8 * DAY);
    await poll(trial(1));
    expect(queryByTestId("license-trial-banner")).toBeNull();
  });

  it("a choice made in another tab hides it here too", async () => {
    const { queryByTestId } = mount();
    localStorage.setItem(TRIAL_REMINDER_KEY, "never");
    window.dispatchEvent(new StorageEvent("storage", { key: TRIAL_REMINDER_KEY }));
    await tick();
    expect(queryByTestId("license-trial-banner")).toBeNull();
  });

  // Not a sales reminder: this reader most likely paid and has something to fix.
  it("a license that fails its check shows whatever was chosen, with no buttons", async () => {
    localStorage.setItem(TRIAL_REMINDER_KEY, "never");
    const { getByTestId, queryByTestId } = mount();
    expect(queryByTestId("license-trial-banner")).toBeNull();
    await poll({ ...trial(9), licenseUnverifiable: "BAD_SIGNATURE" });
    expect(getByTestId("license-trial-banner").textContent).toContain("couldn't be verified");
    expect(queryByTestId("license-trial-snooze")).toBeNull();
    expect(queryByTestId("license-trial-never")).toBeNull();
  });

  it("with storage refused it still hides, and says the choice wasn't saved", async () => {
    const denied = () => {
      throw new Error("SecurityError");
    };
    vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
    const { getByTestId, queryByTestId } = mount();
    await fireEvent.click(getByTestId("license-trial-never"));
    expect(queryByTestId("license-trial-banner")).toBeNull();
    expect(onRemindersOff).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("the notice says where to buy later, and is honest about an unsaved choice", () => {
    for (const saved of [true, false]) {
      expect(trialReminderOffNotice(saved).message).toContain("Settings → License");
    }
    expect(trialReminderOffNotice(true).message).toContain("is off");
    expect(trialReminderOffNotice(false).message).toContain("couldn't be saved");
  });
});
