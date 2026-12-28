// @vitest-environment happy-dom

/**
 * The setup wizard's lifecycle (`hooks/useWizardLifecycle.svelte.ts`), run
 * against stand-in state, real `storage` and `tandem:open-integration-wizard`
 * events and the real rules (`resolveWizardAutoOpen`, `shouldOfferModelPicker`,
 * `claudeCodeOfferEligible`, the launch latch). Those rules have their own
 * tables; this file is about the state around them: what a close remembers,
 * what it reads before and after its own writes, and what the listeners do.
 *
 * What this cannot see is whether `App.svelte` hands in the right state; that
 * is pinned as text in `model-first-run.test.ts`, `app-launcher-wiring.test.ts`
 * and `app-action-mount-contract.test.ts`.
 */
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nudge = vi.hoisted(() => ({
  update: vi.fn<(input: Record<string, unknown>) => void>(),
  args: [] as unknown[][],
}));
vi.mock("../../src/client/utils/stale-entry-nudge", async (orig) => ({
  ...(await orig<typeof import("../../src/client/utils/stale-entry-nudge")>()),
  createStaleEntryNudge: (...args: unknown[]) => {
    nudge.args.push(args);
    return { update: nudge.update };
  },
}));

import {
  _resetModelsWriteAccessForTests,
  _setPageOriginForTests,
} from "../../src/client/hooks/useModelsWriteAccess.svelte";
import {
  createWizardLifecycle,
  type WizardLifecycle,
  type WizardLifecycleDeps,
} from "../../src/client/hooks/useWizardLifecycle.svelte";
import {
  WIZARD_CLOSED_LAUNCH_KEY,
  WIZARD_DISMISSED_KEY,
} from "../../src/client/utils/wizard-dismissal";

const MODEL_PICKER_DISMISSED_KEY = "tandem:modelPickerDismissed";
const OFFER_DISMISSED_KEY = "tandem:claude-code-offer-dismissed";

function setup(over: Partial<ReturnType<typeof initial>> = {}) {
  const s = $state({ ...initial(), ...over });
  const refetch = vi.fn(async () => true);
  const connectAi = vi.fn();
  const notifications = { push: vi.fn(), dismiss: vi.fn() };
  const closeSettings = vi.fn(() => {
    s.settingsOpen = false;
  });
  const deps: WizardLifecycleDeps = {
    firstRun: {
      get needed() {
        return s.needed;
      },
      get walkthrough() {
        return s.walkthrough;
      },
      get serverVersion() {
        return s.serverVersion;
      },
      get launchId() {
        return s.launchId;
      },
      get staleEntryClients() {
        return s.staleEntryClients;
      },
      get staleEntryCheckPending() {
        return s.staleEntryCheckPending;
      },
      refetch,
    },
    notifications,
    connectAi,
    models: {
      get loaded() {
        return s.modelsLoaded;
      },
      get models() {
        return s.models;
      },
    } as WizardLifecycleDeps["models"],
    aiReadiness: {
      get launcherNotConfigured() {
        return s.launcherNotConfigured;
      },
      get pushDelivery() {
        return s.pushDelivery;
      },
    },
    aiOff: () => s.aiOff,
    isSolo: () => s.solo,
    settingsOpen: () => s.settingsOpen,
    closeSettings,
    helpOpen: () => s.helpOpen,
    paletteOpen: () => s.paletteOpen,
    fileOpenDialogOpen: () => s.fileOpenDialogOpen,
  };
  let wizard!: WizardLifecycle;
  const destroy = $effect.root(() => {
    wizard = createWizardLifecycle(deps);
  });
  // An effect made in `$effect.root` has no listener until the first flush.
  flushSync();
  cleanups.push(destroy);
  return { s, wizard, refetch, connectAi, notifications, closeSettings, destroy };
}

function initial() {
  return {
    needed: true as boolean | null,
    walkthrough: false,
    serverVersion: "1.4.0" as string | null,
    launchId: "launch-1" as string | null,
    staleEntryClients: [] as WizardLifecycleDeps["firstRun"]["staleEntryClients"],
    staleEntryCheckPending: false,
    modelsLoaded: true,
    models: [] as unknown[],
    launcherNotConfigured: true,
    pushDelivery: "none" as "none" | "attached" | "unknown",
    aiOff: false,
    solo: false,
    settingsOpen: false,
    helpOpen: false,
    paletteOpen: false,
    fileOpenDialogOpen: false,
  };
}

const cleanups: (() => void)[] = [];

function storageEvent(key: string, newValue: string | null): void {
  window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
  flushSync();
}

function openEvent(detail?: { focus?: string }): void {
  window.dispatchEvent(new CustomEvent("tandem:open-integration-wizard", { detail }));
  flushSync();
}

beforeEach(() => {
  localStorage.clear();
  nudge.update.mockClear();
  nudge.args.length = 0;
  // `http://localhost:*` counts as a foreign page, which would refuse the
  // local-model window for a reason these tests are not about.
  _setPageOriginForTests(null);
});

afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  _resetModelsWriteAccessForTests();
  vi.restoreAllMocks();
});

describe("when the wizard shows", () => {
  it("opens by itself on a first run, and not once this version was dismissed", () => {
    expect(setup().wizard.show).toBe(true);
    localStorage.setItem(WIZARD_DISMISSED_KEY, "1.4.0");
    expect(setup().wizard.show).toBe(false);
    // A newer server version asks again.
    expect(setup({ serverVersion: "1.5.0" }).wizard.show).toBe(true);
  });

  it("stays shut while the server has not said first run is needed", () => {
    const { s, wizard } = setup({ needed: null });
    expect(wizard.show).toBe(false);
    s.needed = true;
    expect(wizard.show).toBe(true);
  });

  it("the walkthrough ignores the per-version dismissal", () => {
    localStorage.setItem(WIZARD_DISMISSED_KEY, "1.4.0");
    const { wizard } = setup({ walkthrough: true });
    expect(wizard.show).toBe(true);
    expect(wizard.walkthroughVersion).toBe("1.4.0");
  });

  it("gives no walkthrough version outside the walkthrough", () => {
    expect(setup().wizard.walkthroughVersion).toBeNull();
  });

  it("closes Settings when it comes to show, and only then (#1713)", () => {
    const { s, wizard, closeSettings } = setup({ needed: null, settingsOpen: true });
    expect(closeSettings).not.toHaveBeenCalled();
    s.needed = true;
    flushSync();
    expect(wizard.show).toBe(true);
    expect(closeSettings).toHaveBeenCalledTimes(1);
    // Settings opening later does not re-run the effect: it tracks the wizard alone.
    s.settingsOpen = true;
    flushSync();
    expect(closeSettings).toHaveBeenCalledTimes(1);
  });
});

describe("closing the wizard", () => {
  it("an auto-opened close remembers the version and the launch, and stays shut", () => {
    const { wizard } = setup();
    wizard.close();
    expect(wizard.show).toBe(false);
    expect(localStorage.getItem(WIZARD_DISMISSED_KEY)).toBe("1.4.0");
    expect(localStorage.getItem(WIZARD_CLOSED_LAUNCH_KEY)).toBe("launch-1");
  });

  it("stays shut in this page even when localStorage refuses the write", () => {
    const { wizard } = setup({ launchId: null });
    // Restored by hand: `vi.restoreAllMocks()` does not undo a spy on
    // happy-dom's `localStorage`.
    const set = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    wizard.close();
    set.mockRestore();
    expect(wizard.show).toBe(false);
  });

  it("the version's dismissal is held in memory, apart from the launch latch", () => {
    const { s, wizard } = setup();
    const set = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    wizard.close();
    set.mockRestore();
    // A new launch of the same version: the launch latch no longer holds it
    // shut, so only the in-memory dismissal does.
    s.launchId = "launch-2";
    expect(wizard.show).toBe(false);
  });

  it("closing the walkthrough ends it for the launch, never for the version, and re-reads", () => {
    const { wizard, refetch } = setup({ walkthrough: true });
    wizard.close();
    expect(wizard.show).toBe(false);
    expect(localStorage.getItem(WIZARD_DISMISSED_KEY)).toBeNull();
    expect(localStorage.getItem(WIZARD_CLOSED_LAUNCH_KEY)).toBe("launch-1");
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("a close outside the walkthrough does not re-read", () => {
    const { wizard, refetch } = setup();
    wizard.close();
    expect(refetch).not.toHaveBeenCalled();
  });

  it("a manual reopen then close does not spend the version's dismissal", () => {
    const { wizard } = setup({ needed: false });
    openEvent();
    expect(wizard.show).toBe(true);
    wizard.close();
    expect(wizard.show).toBe(false);
    expect(localStorage.getItem(WIZARD_DISMISSED_KEY)).toBeNull();
    expect(localStorage.getItem(WIZARD_CLOSED_LAUNCH_KEY)).toBeNull();
  });

  it("Keep dismisses the first-run rule for the version", () => {
    const { wizard } = setup({ walkthrough: true });
    wizard.onWalkthroughKept();
    expect(localStorage.getItem(WIZARD_DISMISSED_KEY)).toBe("1.4.0");
  });
});

describe("the first-run local-model window", () => {
  it("is offered when an auto-opened wizard closes after setting Claude up", () => {
    const { wizard } = setup();
    expect(wizard.modelPickerOpen).toBe(false);
    // The decision reads the wizard as already closed: were `wizardShowing`
    // captured before the close's own writes, the window would never open.
    wizard.close("claude-set-up");
    expect(wizard.show).toBe(false);
    expect(wizard.modelPickerOpen).toBe(true);
  });

  it("is not offered for any other close reason", () => {
    const { wizard } = setup();
    wizard.close();
    expect(wizard.modelPickerOpen).toBe(false);
  });

  it("is not offered after a manual reopen, the list unloaded, or a saved model", () => {
    const manual = setup({ needed: false });
    openEvent();
    manual.wizard.close("claude-set-up");
    expect(manual.wizard.modelPickerOpen).toBe(false);
    manual.destroy();

    const unloaded = setup({ modelsLoaded: false });
    unloaded.wizard.close("claude-set-up");
    expect(unloaded.wizard.modelPickerOpen).toBe(false);
    unloaded.destroy();

    const saved = setup({ models: [{}] });
    saved.wizard.close("claude-set-up");
    expect(saved.wizard.modelPickerOpen).toBe(false);
  });

  it.each(["settingsOpen", "helpOpen", "paletteOpen", "fileOpenDialogOpen"] as const)(
    "is not offered over an open dialog (%s), read when the wizard closes",
    (flag) => {
      const { s, wizard } = setup();
      s[flag] = true;
      wizard.close("claude-set-up");
      expect(wizard.modelPickerOpen).toBe(false);
    },
  );

  it("is not offered on a page that cannot change models", () => {
    _setPageOriginForTests("http://localhost:5173");
    const { wizard } = setup();
    wizard.close("claude-set-up");
    expect(wizard.modelPickerOpen).toBe(false);
  });

  it("goes only by its own close, which is remembered for the profile", () => {
    const first = setup();
    first.wizard.close("claude-set-up");
    expect(first.wizard.modelPickerOpen).toBe(true);
    // A wizard opened beside it and closed again does not unmount it.
    openEvent();
    first.wizard.close();
    expect(first.wizard.modelPickerOpen).toBe(true);
    first.wizard.dismissModelPicker();
    expect(first.wizard.modelPickerOpen).toBe(false);
    expect(localStorage.getItem(MODEL_PICKER_DISMISSED_KEY)).toBe("1");
    first.destroy();

    // The next page load: the wizard's own dismissal is cleared so it opens
    // again, and the window still is not offered.
    localStorage.removeItem(WIZARD_DISMISSED_KEY);
    localStorage.removeItem(WIZARD_CLOSED_LAUNCH_KEY);
    const second = setup();
    expect(second.wizard.show).toBe(true);
    second.wizard.close("claude-set-up");
    expect(second.wizard.modelPickerOpen).toBe(false);
  });

  it("a dismissal that cannot be saved still holds for this page", () => {
    const { s, wizard } = setup();
    wizard.close("claude-set-up");
    const set = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    wizard.dismissModelPicker();
    set.mockRestore();
    expect(wizard.modelPickerOpen).toBe(false);
    // The wizard opens by itself again (a newer server), and is closed the
    // same way: the window is not offered a second time in this page.
    s.serverVersion = "1.5.0";
    s.launchId = "launch-2";
    expect(wizard.show).toBe(true);
    wizard.close("claude-set-up");
    expect(wizard.modelPickerOpen).toBe(false);
  });
});

describe("another tab", () => {
  it("its dismissal latches a wizard this tab is showing, and stops later auto-opens", () => {
    const { wizard } = setup();
    expect(wizard.show).toBe(true);
    storageEvent(WIZARD_DISMISSED_KEY, "1.4.0");
    // Still mounted: this tab's own close cleans up after itself.
    expect(wizard.show).toBe(true);
    wizard.close();
    expect(wizard.show).toBe(false);
  });

  it("its close for the launch latches this tab's wizard the same way", () => {
    const { wizard } = setup();
    storageEvent(WIZARD_CLOSED_LAUNCH_KEY, "launch-1");
    expect(wizard.show).toBe(true);
    wizard.close();
    expect(wizard.show).toBe(false);
  });

  it("its dismissal reaches a tab that is not showing the wizard", () => {
    const { s, wizard } = setup({ needed: null });
    storageEvent(WIZARD_DISMISSED_KEY, "1.4.0");
    s.needed = true;
    expect(wizard.show).toBe(false);
  });

  it("its close for the launch stops a later auto-open in this tab", () => {
    const { s, wizard } = setup({ needed: null });
    storageEvent(WIZARD_CLOSED_LAUNCH_KEY, "launch-1");
    s.needed = true;
    expect(wizard.show).toBe(false);
  });

  it("takes the dismissed version from the event, not from this tab's server", () => {
    const { s, wizard } = setup({ needed: null });
    storageEvent(WIZARD_DISMISSED_KEY, "1.3.0");
    s.needed = true;
    // Another version was dismissed there; this one still asks.
    expect(wizard.show).toBe(true);
  });

  it("an unrelated key changes nothing", () => {
    const { wizard } = setup({ needed: false });
    storageEvent("tandem:something-else", "x");
    expect(wizard.show).toBe(false);
  });

  it("its 'Not now' on the chat offer reaches this tab", () => {
    const { wizard } = setup();
    expect(wizard.claudeCodeOfferOk).toBe(true);
    storageEvent(OFFER_DISMISSED_KEY, "launch-1");
    expect(wizard.claudeCodeOfferOk).toBe(false);
  });
});

describe("the reopen event", () => {
  it("opens the wizard, closes Settings and re-reads first-run state", () => {
    const { wizard, closeSettings, refetch } = setup({ needed: false, settingsOpen: true });
    openEvent();
    expect(wizard.show).toBe(true);
    expect(closeSettings).toHaveBeenCalled();
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(wizard.focusClaudeCodeOffer).toBe(false);
  });

  it("closes Settings again when asked while the wizard already shows", () => {
    const { s, wizard, closeSettings } = setup();
    expect(wizard.show).toBe(true);
    closeSettings.mockClear();
    s.settingsOpen = true;
    openEvent();
    expect(closeSettings).toHaveBeenCalledTimes(1);
    expect(s.settingsOpen).toBe(false);
  });

  it("brings the Claude Code offer into view only when the chat offer asked", () => {
    const { wizard } = setup({ needed: false });
    wizard.openAtClaudeCodeOffer();
    flushSync();
    expect(wizard.show).toBe(true);
    expect(wizard.focusClaudeCodeOffer).toBe(true);
    // Any other reopen clears it, and so does a close.
    openEvent({ focus: "something-else" });
    expect(wizard.focusClaudeCodeOffer).toBe(false);
    wizard.openAtClaudeCodeOffer();
    flushSync();
    wizard.close();
    expect(wizard.focusClaudeCodeOffer).toBe(false);
  });

  it("stops listening once destroyed", () => {
    const { wizard, destroy, refetch } = setup({ needed: false });
    destroy();
    openEvent();
    storageEvent(WIZARD_DISMISSED_KEY, "1.4.0");
    expect(wizard.show).toBe(false);
    expect(refetch).not.toHaveBeenCalled();
  });
});

describe("the chat panel's offer to set up Tandem's own Claude", () => {
  it("follows the launcher, push, licence and mode", () => {
    const { s, wizard } = setup();
    expect(wizard.claudeCodeOfferOk).toBe(true);
    s.pushDelivery = "attached";
    expect(wizard.claudeCodeOfferOk).toBe(false);
    s.pushDelivery = "none";
    s.aiOff = true;
    expect(wizard.claudeCodeOfferOk).toBe(false);
    s.aiOff = false;
    s.solo = true;
    expect(wizard.claudeCodeOfferOk).toBe(false);
    s.solo = false;
    s.launcherNotConfigured = false;
    expect(wizard.claudeCodeOfferOk).toBe(false);
  });

  it("'Not now' holds for this launch and comes back on the next", () => {
    const { s, wizard } = setup();
    wizard.dismissClaudeCodeOffer();
    expect(wizard.claudeCodeOfferOk).toBe(false);
    expect(localStorage.getItem(OFFER_DISMISSED_KEY)).toBe("launch-1");
    s.launchId = "launch-2";
    expect(wizard.claudeCodeOfferOk).toBe(true);
  });
});

describe("the 'Review setup' nudge", () => {
  it("is built on the notifications and the Connect action it was given", () => {
    const { notifications, connectAi } = setup();
    expect(nudge.args).toEqual([[notifications, connectAi]]);
  });

  it("is told what the server found, whether the wizard shows, and when to hold back", () => {
    const { s, wizard } = setup({ needed: false });
    expect(nudge.update).toHaveBeenLastCalledWith({
      clients: [],
      pending: false,
      serverVersion: "1.4.0",
      wizardShowing: false,
      suppressed: false,
    });
    s.staleEntryCheckPending = true;
    flushSync();
    expect(nudge.update).toHaveBeenLastCalledWith(expect.objectContaining({ pending: true }));
    openEvent();
    expect(nudge.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ wizardShowing: true, suppressed: false }),
    );
    wizard.close();
    s.walkthrough = true;
    flushSync();
    expect(nudge.update).toHaveBeenLastCalledWith(expect.objectContaining({ suppressed: true }));
  });

  it("is updated untracked: state the nudge reads does not re-run the effect", () => {
    const { s } = setup({ needed: false });
    const extra = $state({ n: 0 });
    nudge.update.mockImplementation(() => {
      void extra.n;
    });
    s.staleEntryCheckPending = true;
    flushSync();
    const calls = nudge.update.mock.calls.length;
    extra.n++;
    flushSync();
    expect(nudge.update.mock.calls.length).toBe(calls);
    nudge.update.mockReset();
  });

  it("holds back while the local-model window is open", () => {
    const { wizard } = setup();
    wizard.close("claude-set-up");
    flushSync();
    expect(wizard.modelPickerOpen).toBe(true);
    expect(nudge.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ wizardShowing: false, suppressed: true }),
    );
  });
});
