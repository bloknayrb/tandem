/**
 * The app window's controls for Tandem's Claude: the dismissal of the
 * "Tandem's Claude isn't running" button, the click handlers that start, stop,
 * restart and retry it, the re-reads every launcher action takes afterwards,
 * the chat panel's resume row and Start / Turn off control, the palette's
 * take-back sentence, the "hasn't said hello" note's action, and the one
 * dispatcher every AI call-to-action goes through.
 *
 * Moved out of `App.svelte` unchanged (tech-debt plan step D3, step 8). Call
 * `createClaudeControls` once, during component init: `createChatResume` owns
 * two effects. Read the returned getters where the value is used; never
 * destructure the result.
 */
import type { ChatMessage } from "../../shared/types";
import {
  carryOnAfterAccountSwitch,
  relaunchClaudeCode,
  retryTandemClaude,
  startFreshClaudeCode,
  startTandemClaude,
  turnOffTandemClaude,
} from "../actions/builtin.svelte.js";
import { type GreetingAction, greetingNoteAction } from "../panels/chat-greeting";
import { type ChatResumeReadiness, createChatResume } from "../panels/useChatResume.svelte";
import type { SettingsSectionId } from "../settings/destinations";
import { AI_CTA, type AiCtaAction, type AiRemedy, ctaHandler } from "../status/ai-cta";
import { type LauncherFailureDismissal, visibleLauncherFailure } from "../status/status-ai-view";
import type { AcpAppBridge } from "./useAcpAppBridge.svelte";
import type { AiReadiness } from "./useAiReadiness.svelte";
import type { CwdDriftNudge } from "./useCwdDriftNudge.svelte";

export interface ClaudeControlsDeps {
  /** Passed whole and never destructured: its members are getters over state. */
  aiReadiness: ChatResumeReadiness &
    Pick<
      AiReadiness,
      | "launcherFailure"
      | "launcherRunEpoch"
      | "aiNotice"
      | "greetingLate"
      | "launcherBusy"
      | "refresh"
    >;
  cwdDriftNudge: Pick<CwdDriftNudge, "refresh">;
  acp: Pick<AcpAppBridge, "running">;
  /** The chat panel's messages (`chatState.messages`). */
  chatMessages: () => readonly ChatMessage[];
  /** Chat is set to the local model (`chatAnswererView.localPeriodNow`). */
  localPeriodNow: () => boolean;
  /** What a Start takes back, as a sentence, or null (ownership, #2358 PR 5b). */
  ownerTakeBackText: () => string | null;
  openSection: (section: SettingsSectionId) => void;
  openLicenseSettings: () => void;
}

const NO_PALETTE_DETAILS: ReadonlyMap<string, string> = new Map();

export function createClaudeControls(deps: ClaudeControlsDeps) {
  const { aiReadiness } = deps;

  /**
   * In-memory dismissal of the "Tandem's Claude isn't running" button (rule in
   * `visibleLauncherFailure`). `lastError` persists until the next spawn, so
   * without it the button would sit beside a working terminal session all day.
   */
  let dismissedLauncherFailure = $state<LauncherFailureDismissal | null>(null);
  const launcherFailureShown = $derived(
    visibleLauncherFailure(
      aiReadiness.launcherFailure,
      dismissedLauncherFailure,
      aiReadiness.launcherRunEpoch,
    ),
  );
  function dismissLauncherFailure(): void {
    const failure = aiReadiness.launcherFailure;
    dismissedLauncherFailure =
      failure === null ? null : { failure, epoch: aiReadiness.launcherRunEpoch };
  }

  /** Opens the Claude Code integration wizard (the "Connect AI" CTA). Reuses the
   *  existing manual-reopen event path so dismissal isn't burned (see the
   *  `tandem:open-integration-wizard` listener in `useWizardLifecycle`). */
  function connectAi(): void {
    window.dispatchEvent(new CustomEvent("tandem:open-integration-wizard"));
  }

  /** Re-polls launcher status twice after kicking off a launcher mutation, so
   *  the chip clears once Claude is back up instead of looking stuck until the
   *  next 8s background poll. The two staggered refreshes cover a slow cold
   *  start (MCP init / skill refresh). */
  function refreshAiReadinessAfterLauncherAction(): void {
    setTimeout(() => aiReadiness.refresh(), 2_000);
    setTimeout(() => aiReadiness.refresh(), 5_000);
    // #1282: the launcher's cwd is not reactive state on this side — it lives
    // behind a loopback-only status field the drift route reads server-side. So a
    // relaunch that MOVES Claude changes nothing the drift effect is watching (the
    // document path is the same document), and the pill would keep naming the
    // folder Claude just left. Re-probe on the same staggered schedule.
    setTimeout(() => deps.cwdDriftNudge.refresh(), 2_000);
    setTimeout(() => deps.cwdDriftNudge.refresh(), 5_000);
  }

  /** The "Restart Claude Code" CTA. The action re-probes itself (`afterLauncherAction`). */
  function restartClaude(): void {
    relaunchClaudeCode();
  }

  /** Drops Claude's saved conversation and restarts fresh (the EmptyState
   *  "Start a fresh conversation" secondary CTA) — irreversible, so it must
   *  never be an ambient CTA's default handler. See the `onStartFreshClaude`
   *  doc comment on `EmptyState`'s Props. */
  function startFreshClaude(): void {
    startFreshClaudeCode();
  }

  /** "Try again" after Claude Code refused to start (#2339), and "Carry on" after
   *  an account switch (#2727). Wrapped, so a click's event is not taken for the
   *  actions' `onDone`. */
  function retryClaude(): void {
    retryTandemClaude();
  }
  function carryOnClaude(): void {
    carryOnAfterAccountSwitch();
  }

  function openClaudeSettings(): void {
    deps.openSection("tandem-claude");
  }

  /** The Start control (#2195): start Tandem's Claude from standby. */
  function startClaude(): void {
    startTandemClaude();
  }

  /** The off switch (#2195), from the chat panel. */
  function turnOffClaude(): void {
    turnOffTandemClaude();
  }

  /** The chat panel's resume row (#2196): a chat sent while Tandem's Claude was
   *  stopped by choice, which the server is starting it to answer. */
  const chatResumeState = createChatResume(
    aiReadiness,
    refreshAiReadinessAfterLauncherAction,
    () => {
      let latest: number | null = null;
      for (const m of deps.chatMessages()) {
        if (m.author === "claude" && (latest === null || m.timestamp > latest))
          latest = m.timestamp;
      }
      return latest;
    },
    // R5.6: no resume request, and no resume row, in the local period.
    () => deps.localPeriodNow(),
  );

  /** The chat panel's Start / Turn off control (#2195): Turn off while Tandem's
   *  Claude runs, Start while it is in standby, hidden otherwise (no launcher,
   *  a failure — whose own CTA is elsewhere — or a restart in progress). */
  const tandemClaudeControl = $derived<"start" | "turn-off" | null>(
    aiReadiness.launcherRunning
      ? "turn-off"
      : // Not while the licence refuses the AI (#1521): Start would be refused;
        // and hidden beside the resume row (#2196), which carries its own remedy.
        aiReadiness.aiNotice === null &&
          aiReadiness.launcherStandby !== null &&
          !aiReadiness.launcherRestarting &&
          chatResumeState.view === null
        ? "start"
        : null,
  );

  // #2358 PR 5b: the palette's "Start Tandem's Claude" says what it takes back
  // (design §10.2; Bryan, 2026-11-24, "Yes, all Starts (Recommended)"). The
  // palette's commands are static, so the entry stays listed while Tandem's
  // Claude runs; the sentence shows only while a Start would start it. Empty
  // while ownership is off (no sentence), so the palette renders as before.
  const paletteDetails = $derived.by<ReadonlyMap<string, string>>(() => {
    // Read once: a null check does not narrow a second call of the getter.
    const takeBack = deps.ownerTakeBackText();
    return takeBack !== null && !deps.acp.running && !aiReadiness.launcherRunning
      ? new Map([["launcher-start", takeBack]])
      : NO_PALETTE_DETAILS;
  });

  /** The "hasn't said hello" note's action (#2197): restart a Claude that is
   *  still running, otherwise the stopped launcher's own remedy. */
  const greetingAction = $derived<GreetingAction | null>(
    greetingNoteAction({
      greetingLate: aiReadiness.greetingLate,
      serverUnreachable: aiReadiness.serverUnreachable,
      aiOff: aiReadiness.aiNotice !== null,
      stoppedByChoice: aiReadiness.launcherStandby !== null,
      busy: aiReadiness.launcherBusy,
      running: aiReadiness.launcherRunning,
      remedy: aiReadiness.launcherRemedy,
    }),
  );

  function onGreetingAction(action: GreetingAction): void {
    if (action === "relaunch") restartClaude();
    else aiCtaHandler(AI_CTA[action].action)();
  }

  function onResumeRemedy(remedy: AiRemedy): void {
    aiCtaHandler(AI_CTA[remedy].action)();
  }

  /** Every `AiCtaAction` → its handler, through the one dispatcher
   *  (`ctaHandler`, #1268, #1521, #2195). A binary `action === "restart" ? … : …`
   *  would send the `start` CTA to the integration wizard. */
  function aiCtaHandler(action: AiCtaAction): () => void {
    return ctaHandler(action, {
      connect: connectAi,
      restart: restartClaude,
      retry: retryClaude,
      start: startClaude,
      openClaudeSettings,
      openLicenseSettings: deps.openLicenseSettings,
    });
  }

  return {
    /** The launcher failure to show, or null once dismissed (or none). */
    get launcherFailureShown() {
      return launcherFailureShown;
    },
    dismissLauncherFailure,
    connectAi,
    refreshAiReadinessAfterLauncherAction,
    restartClaude,
    startFreshClaude,
    retryClaude,
    carryOnClaude,
    openClaudeSettings,
    startClaude,
    turnOffClaude,
    /** The resume row's state (`createChatResume`), whole: read its getters live. */
    resume: chatResumeState,
    /** The chat panel's Start / Turn off control, or null when hidden. */
    get startStopControl() {
      return tandemClaudeControl;
    },
    get paletteDetails() {
      return paletteDetails;
    },
    get greetingAction() {
      return greetingAction;
    },
    onGreetingAction,
    onResumeRemedy,
    aiCtaHandler,
  };
}
