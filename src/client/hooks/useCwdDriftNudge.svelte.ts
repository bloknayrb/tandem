/**
 * The working-folder drift nudge (#1282), moved out of `App.svelte` (tech-debt
 * plan step D3, step 5): the probe, what the status bar may show of it, the
 * one-time explainer, and the pill's three actions. `App.svelte` calls
 * `createCwdDriftNudge` once and hands `view` and the actions to `StatusBar`.
 *
 * `aiReadiness` is the app's own getter-backed object, passed by reference:
 * never spread or destructure it.
 */
import { generateNotificationId } from "../../shared/utils";
import { deriveCwdFromDocPath } from "../actions/launcher-requests.js";
import {
  dismissDrift,
  driftDismissed,
  noteDriftSeen,
  optOutOfDriftNudge,
} from "../status/cwdDriftDismiss.svelte";
import { type CwdDriftPill, cwdDriftPill } from "../status/status-ai-view";
import type { AiReadiness } from "./useAiReadiness.svelte";
import { createCwdDrift } from "./useCwdDrift.svelte";
import type { NotificationsState } from "./useNotifications.svelte";

export interface CwdDriftNudgeDeps {
  /** The active document's path, or null. Read inside a `$derived` STRING (see
   *  `driftCwd`), so a caller may recompute it from the tabs array freely. */
  activeDocPath: () => string | null;
  aiReadiness: Pick<
    AiReadiness,
    "chip" | "launcherFailure" | "launcherRestarting" | "launcherStandby"
  >;
  notifications: Pick<NotificationsState, "push">;
  /** Relaunch Tandem's Claude in the active document's folder. It re-probes on
   *  its own (via the injected `afterLauncherAction`), so both the pill and the
   *  palette command recover the same way. */
  relaunchHere: () => void;
}

export interface CwdDriftNudge {
  /** What the status bar's folder pill renders from, or null. */
  readonly view: CwdDriftPill | null;
  /** Re-probe now — call after any launcher mutation. */
  refresh: () => void;
  /** The pill's action row. */
  relaunch: () => void;
  dismiss: () => void;
  optOut: () => void;
}

export function createCwdDriftNudge(deps: CwdDriftNudgeDeps): CwdDriftNudge {
  // #1282 working-folder drift. Fed the SAME derivation the relaunch action uses, so the question
  // asked and the action offered can never be about different folders. `deriveCwdFromDocPath` is the
  // ONLY screen here on purpose — it rejects `upload://` (and anything else matching `scheme://`),
  // and this is the one feature whose whole thesis is that the query side owns no predicate of its
  // own. An `isUploadPath` check alongside it would be exactly that: a second copy, free to answer
  // differently after either one is edited. Memoized to a STRING, not recomputed from `yjsSync.tabs`
  // inside the hook's effect. `handleDocumentList` reassigns the whole tabs array on every
  // `openDocuments` broadcast, most of which change nothing about the active tab; subscribing the
  // effect to the array would abort the in-flight probe and restart the 1.5s settle timer on each
  // one. `$derived`'s value equality absorbs the no-ops.
  const driftCwd = $derived(deriveCwdFromDocPath(deps.activeDocPath()));
  const cwdDrift = createCwdDrift(() => driftCwd);

  /**
   * The drift the status bar may actually show: the server's verdict, minus the
   * suppression the user asked for, minus the states where the pill is suppressed
   * anyway.
   *
   * `cwdDriftPill` is called HERE and the result passed down, rather than computed
   * inside `StatusBar`, because two things need the same answer: the pill, and the
   * one-time explainer below whose copy points at that pill. Deriving the
   * explainer from `visibleCwdDrift` instead left its precondition strictly weaker
   * than the pill's render condition — during the window where `aiChip` is a stale
   * "restart", the explainer fired, spent the once-per-install token, and directed
   * the user to an amber chip that `cwdDriftPill` had suppressed. That is
   * lesson 90's shape exactly, and the irony was that both files' comments argue
   * the suppression logic must live in one place.
   *
   * User-facing suppression (per-pair dismissal, session backstop, opt-out) stays
   * in `cwdDriftDismiss`; the stale-CTA gate stays in `cwdDriftPill`. Each answers
   * in one place; this composes them once.
   */
  const visibleCwdDrift = $derived.by(() => {
    const d = cwdDrift.drift;
    if (d === null) return null;
    return driftDismissed(d.claudeCwd, d.suggestedCwd) ? null : d;
  });
  // The RAW failure, not the dismissed-filtered one: the drift gate is a
  // staleness check (the launcher is not running), which a dismissal doesn't change.
  const cwdDriftView = $derived(
    cwdDriftPill(
      visibleCwdDrift,
      deps.aiReadiness.chip,
      deps.aiReadiness.launcherFailure,
      deps.aiReadiness.launcherRestarting,
      deps.aiReadiness.launcherStandby,
    ),
  );

  /** All three drift notices share the launcher channel and envelope; only the
   * severity and the words differ. */
  function pushDriftNotice(severity: "info" | "warning", message: string): void {
    deps.notifications.push({
      id: generateNotificationId(),
      type: "launcher",
      severity,
      message,
      timestamp: Date.now(),
    });
  }

  // One-time explainer, on the first drift this install ever SHOWS. An amber chip
  // in the status bar cannot introduce a concept ("Claude Code scopes what it can
  // read to one folder") that the user has never encountered; after the first row
  // it is a reminder and the chip is enough on its own.
  //
  // Gated on `cwdDriftView`, the same value the pill renders from — the copy ends
  // by pointing at that chip, so firing when the chip is suppressed would spend
  // the once-per-install token on a notice about something not on screen.
  $effect(() => {
    if (cwdDriftView === null || visibleCwdDrift === null || !noteDriftSeen()) return;
    pushDriftNotice(
      "info",
      `Claude is running in ${visibleCwdDrift.claudeCwd}. Claude Code reads a project's ` +
        "CLAUDE.md, .claude/ settings and git history from the folder it was started " +
        "in, so it can edit this document without seeing anything around it. The amber " +
        "folder chip in the status bar offers to move it.",
    );
  });

  /** The pill's action row. `deps.relaunchHere` must re-probe drift on its own
   * (App.svelte's `relaunchClaudeHere` does, via its injected
   * `afterLauncherAction`), so both this and the palette command recover the
   * same way. */
  function relaunchInDriftFolder(): void {
    deps.relaunchHere();
  }

  function dismissDriftNudge(): void {
    const d = cwdDrift.drift;
    if (d === null) return;
    if (!dismissDrift(d.claudeCwd, d.suggestedCwd)) return;
    // The session backstop just tripped. Going quiet without saying so would
    // leave "Claude is in the right folder now" and "Tandem stopped mentioning
    // it" looking identical, which are opposite facts.
    pushDriftNotice(
      "info",
      "I'll stop mentioning Claude's working folder for the rest of this session. " +
        "“Relaunch Claude in this folder” is still in the command palette.",
    );
  }

  function optOutOfDriftNudgePermanently(): void {
    // A failed write degrades the promise to what it can actually keep — this
    // session — and says so, rather than claiming a durable opt-out it hasn't got.
    if (optOutOfDriftNudge()) {
      pushDriftNotice(
        "info",
        "Working-folder reminders are off. “Relaunch Claude in this folder” is still in the command palette.",
      );
      return;
    }
    pushDriftNotice(
      "warning",
      "Working-folder reminders are off for this session — this browser wouldn't let Tandem save the preference, so they'll be back next launch.",
    );
  }

  return {
    get view() {
      return cwdDriftView;
    },
    refresh: () => cwdDrift.refresh(),
    relaunch: relaunchInDriftFolder,
    dismiss: dismissDriftNudge,
    optOut: optOutOfDriftNudgePermanently,
  };
}
