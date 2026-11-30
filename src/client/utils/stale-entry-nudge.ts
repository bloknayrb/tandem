/**
 * #1610's one-time "Review setup" nudge. When the server names clients holding
 * a valid Tandem entry an older version wrote (`staleEntryClients` on
 * first-run-needed), one info toast per server version offers the setup wizard,
 * whose ordinary merge and Apply then rewrite those entries. Nothing here
 * writes a config, and a hand-edited entry is never named (the server counts
 * only entries the wizard would re-apply). Client-only: nothing reaches Claude.
 *
 * The rule is deliberately small (seventh cloud review): the toast is pushed
 * at most once per version, and only on a settled, non-empty list, in a page
 * where the wizard has not been opened at all. Opening the wizard marks
 * nothing and refetches nothing; it only means no toast in this page. The next
 * launch reads fresh data: empty after an Apply, still stale (and unmarked) if
 * the user closed the wizard without one. So whether the wizard showed the
 * stale state, or changed it, never has to be inferred.
 *
 * The decision is the pure {@link planStaleEntryNudge}, because App — which
 * runs it from an `$effect` — is never mounted in tests.
 */

import type { DetectedTarget } from "../../shared/integrations/contract";
import type { TandemNotification } from "../../shared/types";
import { generateNotificationId } from "../../shared/utils";
import type { ToastAction } from "../hooks/useNotifications.svelte";

/** localStorage: the server version the toast was last pushed for. */
export const STALE_ENTRY_NUDGED_KEY = "tandem:stale-entry-nudged";

type EntryClient = DetectedTarget["kind"];

export interface StaleEntryNudgeInput {
  clients: readonly EntryClient[];
  /** The server's check has not settled: the list is not an answer yet. */
  pending: boolean;
  serverVersion: string | null;
  /** This version was already pushed for (stored, or in this page's memory). */
  marked: boolean;
  /** The setup wizard has been open at some point in this page. */
  wizardOpened: boolean;
  /** The page is visible: the one push per version is not spent in a tab
   * nobody is looking at (eighth review). */
  visible: boolean;
  /** The walkthrough is owed, or the first-run model window is open. */
  suppressed: boolean;
}

/** Push (and mark) iff every condition holds; otherwise nothing at all. */
export function planStaleEntryNudge(i: StaleEntryNudgeInput): boolean {
  return (
    i.serverVersion !== null &&
    i.clients.length > 0 &&
    !i.pending &&
    !i.marked &&
    !i.suppressed &&
    !i.wizardOpened &&
    i.visible
  );
}

/** What App passes on each run. */
export type NudgeUpdateInput = Omit<StaleEntryNudgeInput, "marked" | "wizardOpened" | "visible"> & {
  wizardShowing: boolean;
};

const CLIENT_NAMES: Record<EntryClient, string> = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
};

interface NudgeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The slice of App's notifications store the nudge uses. */
export interface NudgeNotifications {
  push: (n: TandemNotification, action: ToastAction) => void;
  dismiss: (id: string) => void;
}

/** The `localStorage` global, or undefined where reading it throws (a
 * storage-blocked browser) or it does not exist. */
function safeLocalStorage(): NudgeStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/**
 * @param refresh Re-reads the stale list (the hook's list-only re-check). Run
 *   when a hidden page becomes visible, so a tab acts on a fresh list rather
 *   than one it held while hidden (tenth review).
 * @param storage Defaults to `localStorage`; every access is guarded, since it
 *   can throw, with an in-memory fallback.
 */
export function createStaleEntryNudge(
  notifications: NudgeNotifications,
  openWizard: () => void,
  refresh: () => void = () => {},
  storage: NudgeStorage | undefined = safeLocalStorage(),
) {
  let wizardOpened = false;
  let shownId: string | null = null;
  let markedInMemory: string | null = null;

  /** Marked if either the stored or this page's mark is this version: a
   * failed write leaves an older stored mark behind (eighth review). */
  const isMarked = (version: string | null): boolean => {
    if (version === null) return false;
    if (markedInMemory === version) return true;
    try {
      return storage?.getItem(STALE_ENTRY_NUDGED_KEY) === version;
    } catch {
      return false;
    }
  };

  // Becoming visible is no change App's effect tracks. Re-read the list rather
  // than replay the one held while hidden (the entries may have been brought up
  // to date meanwhile); the fresh answer re-runs App's effect.
  const onVisible = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") refresh();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);

  const nudge = {
    dispose(): void {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisible);
      }
    },
    update(input: NudgeUpdateInput): void {
      if (input.wizardShowing) {
        wizardOpened = true;
        // Review setup was clicked, or the wizard opened another way: the
        // toast has done its job in this tab. (Its tray row stays until its TTL.)
        if (shownId !== null) notifications.dismiss(shownId);
        shownId = null;
      }
      const marked = isMarked(input.serverVersion);
      const visible = typeof document === "undefined" || document.visibilityState === "visible";
      if (!planStaleEntryNudge({ ...input, marked, wizardOpened, visible })) return;
      const version = input.serverVersion as string;
      const names = input.clients.map((c) => CLIENT_NAMES[c]).join(" and ");
      shownId = generateNotificationId();
      notifications.push(
        {
          id: shownId,
          timestamp: Date.now(),
          type: "integration-stale",
          severity: "info",
          message: `Tandem's setup for ${names} was written by an older version. Review setup to bring it up to date. Apps whose entries you edited by hand aren't named here.`,
          dedupKey: "integration-stale",
        },
        { label: "Review setup", onClick: openWizard, stay: true },
      );
      markedInMemory = version;
      try {
        storage?.setItem(STALE_ENTRY_NUDGED_KEY, version);
      } catch {
        // Storage unavailable: the in-memory mark holds for this page.
      }
    },
  };
  return nudge;
}
