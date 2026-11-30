/**
 * #1610's one-time "Review setup" nudge. When the server names clients holding
 * a valid Tandem entry an older version wrote (`staleEntryClients` on
 * first-run-needed), one info toast per server version offers the setup wizard,
 * whose ordinary merge and Apply then rewrite those entries. Nothing here
 * writes a config, and a hand-edited entry is never named (the server counts
 * only entries the wizard would re-apply). Client-only: nothing reaches Claude.
 *
 * The decision is the pure {@link planStaleEntryNudge}, because App — which
 * runs it from an `$effect` — is never mounted in tests.
 */

import type { DetectedTarget } from "../../shared/integrations/contract";
import type { TandemNotification } from "../../shared/types";
import { generateNotificationId } from "../../shared/utils";
import type { ToastAction } from "../hooks/useNotifications.svelte";

/** localStorage: the server version the nudge was last shown (or made moot) for. */
export const STALE_ENTRY_NUDGED_KEY = "tandem:stale-entry-nudged";

type EntryClient = DetectedTarget["kind"];

export interface StaleEntryNudgeInput {
  clients: readonly EntryClient[];
  serverVersion: string | null;
  nudgedForVersion: string | null;
  /** The setup wizard is open, auto or manual. */
  wizardShowing: boolean;
  /** Something else holds the screen or the user's say (review M1): the
   * walkthrough, a wizard closed this launch, the first-run model window. */
  suppressed: boolean;
}

/**
 * `push`: show the toast. `mark`: record the version as handled. Once the user
 * has had the wizard open with clients named, the version is handled (fourth
 * review): the wizard lists those entries, and Apply may already have updated
 * them, so a toast after it closes would name apps that are now current. That
 * includes a list arriving while the wizard is open. Nothing else spends it:
 * not the walkthrough's wizard (`suppressed`; Keep rewrites nothing), and not a
 * wizard open while nothing is named.
 */
export function planStaleEntryNudge(i: StaleEntryNudgeInput): { push: boolean; mark: boolean } {
  const none = { push: false, mark: false };
  if (i.serverVersion === null || i.nudgedForVersion === i.serverVersion) return none;
  if (i.suppressed || i.clients.length === 0) return none;
  return i.wizardShowing ? { push: false, mark: true } : { push: true, mark: true };
}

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

/**
 * @param storageOverride Defaults to `localStorage`; every access is guarded, since it can throw.
 */
export function createStaleEntryNudge(
  notifications: NudgeNotifications,
  openWizard: () => void,
  storageOverride?: NudgeStorage,
) {
  /** The toast this page is showing (it stays until acted on), to take down
   * once the wizard opens or another tab has handled the version. */
  let shownId: string | null = null;
  let shownFor: string | null = null;
  const takeDown = (): void => {
    if (shownId !== null) notifications.dismiss(shownId);
    shownId = null;
  };
  /** Every version this tab knows was handled — loaded, read, written by
   * another tab, or marked here (so a storage-disabled browser is not nudged
   * again at once). A write for another version only adds. */
  const handled = new Set<string>();
  const storage = (): NudgeStorage | undefined =>
    storageOverride ?? (typeof localStorage === "undefined" ? undefined : localStorage);

  /** Re-read before deciding: another tab may have marked it, its storage
   * event not yet delivered. */
  function readStored(): void {
    try {
      const stored = storage()?.getItem(STALE_ENTRY_NUDGED_KEY);
      if (stored) handled.add(stored);
    } catch {
      // Storage unavailable: what this tab already knows stands.
    }
  }

  readStored(); // what this tab loaded

  function mark(version: string): void {
    handled.add(version);
    try {
      storage()?.setItem(STALE_ENTRY_NUDGED_KEY, version);
    } catch {
      // Storage unavailable: nudged once more on the next page load.
    }
  }

  return {
    /** Another tab nudged (or opened the wizard) for a version: not here too. */
    onStorage(ev: Pick<StorageEvent, "key" | "newValue">): void {
      if (ev.key !== STALE_ENTRY_NUDGED_KEY) return;
      if (ev.newValue) handled.add(ev.newValue);
      if (ev.newValue === shownFor) takeDown();
    },
    update(input: Omit<StaleEntryNudgeInput, "nudgedForVersion">): void {
      if (input.wizardShowing) takeDown();
      readStored();
      const v = input.serverVersion;
      const nudgedForVersion = v !== null && handled.has(v) ? v : null;
      const plan = planStaleEntryNudge({ ...input, nudgedForVersion });
      if (plan.push) {
        const names = input.clients.map((c) => CLIENT_NAMES[c]).join(" and ");
        shownId = generateNotificationId();
        shownFor = input.serverVersion;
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
      }
      if (plan.mark && input.serverVersion !== null) mark(input.serverVersion);
    },
  };
}
