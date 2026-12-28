/**
 * The setup wizard's lifecycle in the app window: when it opens by itself
 * (first run, the v1.0 walkthrough), what closing it remembers, the chat
 * panel's offer to set up Tandem's own Claude, the one "Review setup" nudge,
 * and the first-run local-model window that closing the wizard may offer.
 *
 * Moved out of `App.svelte` unchanged (tech-debt plan step D3, step 6). The
 * wizard modal's own state is `useIntegrationWizard.svelte.ts`; this file only
 * decides whether the modal is mounted and what its close does.
 *
 * Call it during component init. Read the returned object's getters where the
 * value is used; never destructure it, or the reads stop being live.
 */
import { untrack } from "svelte";
import { claudeCodeOfferEligible } from "../panels/chat-claude-code-offer";
import { createLaunchLatch } from "../utils/launch-latch.svelte";
import { shouldOfferModelPicker, type WizardCloseReason } from "../utils/model-first-run";
import { createStaleEntryNudge, type NudgeNotifications } from "../utils/stale-entry-nudge";
import { resolveWizardAutoOpen } from "../utils/wizard-auto-open";
import {
  readWizardDismissed,
  WIZARD_CLOSED_LAUNCH_KEY,
  WIZARD_DISMISSED_KEY,
} from "../utils/wizard-dismissal";
import type { AiReadiness } from "./useAiReadiness.svelte";
import type { FirstRunNeededState } from "./useFirstRunNeeded.svelte";
import type { ModelsState } from "./useModels.svelte";
import { modelsPageAccess } from "./useModelsWriteAccess.svelte";

export interface WizardLifecycleDeps {
  /** Passed whole, so every read stays live. */
  firstRun: Pick<
    FirstRunNeededState,
    | "needed"
    | "walkthrough"
    | "serverVersion"
    | "launchId"
    | "staleEntryClients"
    | "staleEntryCheckPending"
    | "refetch"
  >;
  notifications: NudgeNotifications;
  /** The "Review setup" toast's action. */
  connectAi: () => void;
  models: Pick<ModelsState, "loaded" | "models">;
  aiReadiness: Pick<AiReadiness, "launcherNotConfigured" | "pushDelivery">;
  /** The licence has the AI off. */
  aiOff: () => boolean;
  isSolo: () => boolean;
  settingsOpen: () => boolean;
  /** Must be a plain assignment: it runs inside an effect that tracks only
   * whether the wizard shows (#1713). */
  closeSettings: () => void;
  helpOpen: () => boolean;
  paletteOpen: () => boolean;
  fileOpenDialogOpen: () => boolean;
}

export interface WizardLifecycle {
  /** The wizard modal is mounted. */
  readonly show: boolean;
  /** The version the walkthrough is owed on, for the wizard's Keep. */
  readonly walkthroughVersion: string | null;
  /** The wizard was opened from the chat panel's offer. */
  readonly focusClaudeCodeOffer: boolean;
  /** The first-run local-model window is mounted. */
  readonly modelPickerOpen: boolean;
  /** The chat panel may show its offer to set up Tandem's own Claude. */
  readonly claudeCodeOfferOk: boolean;
  close: (reason?: WizardCloseReason) => void;
  onWalkthroughKept: () => void;
  openAtClaudeCodeOffer: () => void;
  dismissClaudeCodeOffer: () => void;
  dismissModelPicker: () => void;
}

export function createWizardLifecycle(deps: WizardLifecycleDeps): WizardLifecycle {
  let dismissedForVersion = $state<string | null>(readWizardDismissed());
  const wizardClosedLatch = createLaunchLatch(
    WIZARD_CLOSED_LAUNCH_KEY,
    () => deps.firstRun.launchId,
  );
  let manuallyReopened = $state(false);
  /** #1123: the first-run local-model window is shown in this page. Written in
   * exactly two places: true in `closeIntegrationWizard`, false in
   * `dismissModelPicker` (see the "First-run local-model window" block). */
  let modelPickerShown = $state(false);
  /** The window's one mount condition, also read by the tutorial gate and by
   * every entry point that refuses to open over it (RW-2). */
  const modelPickerOpen = $derived(modelPickerShown);

  /** Dismiss the first-run rule for this server version — in memory even when
   * localStorage throws, so a storage-disabled browser is not re-prompted at
   * once (#2198 review). */
  function dismissForVersion(version: string): void {
    dismissedForVersion = version;
    try {
      localStorage.setItem(WIZARD_DISMISSED_KEY, version);
    } catch {
      // localStorage unavailable — the server-side check re-prompts on next launch.
    }
  }

  // Server says first-run is needed AND the user hasn't dismissed this
  // server version yet. `&&` (not `||`) so a stomped/absent localStorage
  // value still triggers when the server says it's needed.
  // `firstRun.needed` is intentionally MCP-anchored: the Node server can only
  // see MCP-client config (it has no visibility into model state, which lives
  // in client localStorage). The unified wizard surfaces models client-side
  // under "More integrations" — do NOT try to make `needed` "smart" about them.
  //
  // The v1.0 walkthrough (#2198) ignores the per-version dismissal — closing it
  // brings it back next launch — see `resolveWizardAutoOpen`.
  const isAutoOpenFirstRun = $derived(
    resolveWizardAutoOpen({
      needed: deps.firstRun.needed,
      walkthrough: deps.firstRun.walkthrough,
      serverVersion: deps.firstRun.serverVersion,
      dismissedForVersion,
      closedThisSession: wizardClosedLatch.active,
    }),
  );
  /** The version the walkthrough is owed on, for the wizard's Keep. */
  const walkthroughVersion = $derived(
    deps.firstRun.walkthrough ? deps.firstRun.serverVersion : null,
  );
  const shouldShowWizard = $derived(manuallyReopened || isAutoOpenFirstRun);

  // #1713: `manuallyReopened`'s own trigger already closes App's Settings in
  // its own handler (the open listener below), but `isAutoOpenFirstRun` is derived off an async
  // first-run fetch and can flip true at any moment — including while Settings
  // is open — with nothing to close it. Reading only `shouldShowWizard` (never
  // App's Settings flag) keeps this one-directional: no self-dependency risk, and
  // it is a no-op on the already-safe manuallyReopened path.
  $effect(() => {
    if (shouldShowWizard) deps.closeSettings();
  });

  // #1610: one "Review setup" toast per server version (`planStaleEntryNudge`), pushed untracked.
  const staleEntryNudge = createStaleEntryNudge(deps.notifications, deps.connectAi);
  $effect(() => {
    const {
      staleEntryClients: clients,
      staleEntryCheckPending: pending,
      serverVersion,
    } = deps.firstRun;
    const suppressed = deps.firstRun.walkthrough || modelPickerOpen;
    const input = { clients, pending, serverVersion, wizardShowing: shouldShowWizard, suppressed };
    untrack(() => staleEntryNudge.update(input));
  });

  function closeIntegrationWizard(reason: WizardCloseReason = "other"): void {
    // #1123: what the wizard was, read before the writes below change it.
    const closeWasAutoOpen = isAutoOpenFirstRun;
    const closeWasManual = manuallyReopened;
    const closeWasWalkthrough = deps.firstRun.walkthrough;
    // Only persist dismissal when this close ends an auto-open session.
    // A manual reopen → close where the server says `needed === false`
    // would otherwise burn the dismissal slot for `serverVersion`.
    //
    // The walkthrough (#2198) is NOT dismissed for the version: only Keep or a
    // successful Apply ends it, on the server. Closing it ends it for this
    // session alone.
    if (closeWasAutoOpen && deps.firstRun.serverVersion !== null) {
      if (!deps.firstRun.walkthrough) dismissForVersion(deps.firstRun.serverVersion);
      wizardClosedLatch.mark();
    }
    manuallyReopened = false;
    // #1123 (W1): offer the first-run local-model window once, decided here and
    // only here — after the writes above, so the closing wizard no longer reads
    // as an open dialog. Never writes false: a wizard opened from the tray beside
    // an open window must not unmount it.
    if (
      shouldOfferModelPicker({
        reason,
        autoOpened: closeWasAutoOpen,
        manuallyReopened: closeWasManual,
        walkthrough: closeWasWalkthrough,
        loaded: deps.models.loaded,
        savedModelCount: deps.models.models.length,
        wizardShowing: shouldShowWizard,
        settingsOpen: deps.settingsOpen(),
        helpOpen: deps.helpOpen(),
        paletteOpen: deps.paletteOpen(),
        fileOpenDialogOpen: deps.fileOpenDialogOpen(),
        dismissed: modelPickerDismissed,
        pageCannotChangeModels: modelsPageAccess() === "foreign",
      })
    )
      modelPickerShown = true;
    wizardFocusClaudeCodeOffer = false;
    // Re-read: a successful Apply or Keep may have just ended the walkthrough on
    // the server, and a later Settings → Reopen must not show its copy again.
    // Only a walkthrough can change the answer this way.
    if (deps.firstRun.walkthrough) void deps.firstRun.refetch();
  }

  // --- The chat panel's offer to set up Tandem's own Claude (#2199) -------------
  /** "Not now" holds until the next server launch, like the wizard's
   * closed-for-launch. */
  const claudeCodeOfferDismissed = createLaunchLatch(
    "tandem:claude-code-offer-dismissed",
    () => deps.firstRun.launchId,
  );
  /** The wizard was opened from the offer: it brings its own offer into view. */
  let wizardFocusClaudeCodeOffer = $state(false);

  function openWizardAtClaudeCodeOffer(): void {
    window.dispatchEvent(
      new CustomEvent("tandem:open-integration-wizard", { detail: { focus: "claude-code-offer" } }),
    );
  }

  const claudeCodeOfferOk = $derived(
    claudeCodeOfferEligible({
      launcherNotConfigured: deps.aiReadiness.launcherNotConfigured,
      pushAttached: deps.aiReadiness.pushDelivery === "attached",
      aiOff: deps.aiOff(),
      solo: deps.isSolo(),
      dismissed: claudeCodeOfferDismissed.active,
    }),
  );

  /** Keep this setup succeeded (#2198). Also dismiss the first-run rule, or a
   * user with nothing set up would match it on the next launch. */
  function onWalkthroughKept(): void {
    if (deps.firstRun.serverVersion !== null) dismissForVersion(deps.firstRun.serverVersion);
  }

  // Sync dismissal state across tabs: if one tab dismisses (writes to
  // localStorage), other open tabs see the `storage` event and update
  // their reactive view. The event only fires in OTHER tabs — the writing
  // tab updates `dismissedForVersion` synchronously above.
  $effect(() => {
    const onStorage = (ev: StorageEvent) => {
      // Another tab's close stops FUTURE auto-opens here; it must not unmount a
      // wizard this tab is showing mid-flow (its own close cleans up after
      // itself — an unmount from here would skip that). Latch it open first.
      if (
        (ev.key === WIZARD_DISMISSED_KEY || ev.key === WIZARD_CLOSED_LAUNCH_KEY) &&
        isAutoOpenFirstRun
      ) {
        manuallyReopened = true;
      }
      if (ev.key === WIZARD_DISMISSED_KEY) {
        dismissedForVersion = ev.newValue;
      }
      wizardClosedLatch.onStorage(ev);
      claudeCodeOfferDismissed.onStorage(ev);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  });

  // SettingsClaudeCodeTab dispatches this when the user clicks "Reopen wizard".
  // Listening here avoids threading another callback through every Settings tab.
  $effect(() => {
    const onOpen = (ev: Event) => {
      manuallyReopened = true;
      // Only the chat panel's offer asks for this (#2199); any other reopen
      // clears it.
      wizardFocusClaudeCodeOffer =
        (ev as CustomEvent<{ focus?: string } | null>).detail?.focus === "claude-code-offer";
      deps.closeSettings();
      // Re-fetch first-run state so a reopen reflects any concurrent
      // persist from another tab / CLI.
      void deps.firstRun.refetch();
    };
    window.addEventListener("tandem:open-integration-wizard", onOpen);
    return () => window.removeEventListener("tandem:open-integration-wizard", onOpen);
  });

  // First-run local-model window (#1123, ADR-039 item 21 as amended by W1):
  // "Add a local model (optional)". Offered at most once per page, decided once
  // when the integration wizard closes (`closeIntegrationWizard`, the only place
  // `modelPickerShown` is written true), and gone only by its own close
  // (`dismissModelPicker`, the only place it is written false). Once shown, the
  // model list, a saved model and the default never unmount or remount it.
  // Dismissal is PERSISTED (localStorage), so it is offered once per profile.
  const MODEL_PICKER_DISMISSED_KEY = "tandem:modelPickerDismissed";
  function loadModelPickerDismissed(): boolean {
    try {
      return localStorage.getItem(MODEL_PICKER_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  }
  let modelPickerDismissed = $state(loadModelPickerDismissed());
  function dismissModelPicker() {
    modelPickerShown = false;
    modelPickerDismissed = true;
    try {
      localStorage.setItem(MODEL_PICKER_DISMISSED_KEY, "1");
    } catch {
      // Storage-disabled (incognito) — a session-scoped dismissal is an acceptable
      // fallback; the window still won't re-open within this session.
    }
  }

  return {
    get show() {
      return shouldShowWizard;
    },
    get walkthroughVersion() {
      return walkthroughVersion;
    },
    get focusClaudeCodeOffer() {
      return wizardFocusClaudeCodeOffer;
    },
    get modelPickerOpen() {
      return modelPickerOpen;
    },
    get claudeCodeOfferOk() {
      return claudeCodeOfferOk;
    },
    close: closeIntegrationWizard,
    onWalkthroughKept,
    openAtClaudeCodeOffer: openWizardAtClaudeCodeOffer,
    dismissClaudeCodeOffer: claudeCodeOfferDismissed.mark,
    dismissModelPicker,
  };
}
