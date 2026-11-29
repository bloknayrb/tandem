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
 * `push`: show the toast. `mark`: record the version as handled. A wizard the
 * user opens once stale clients are named marks it (review B3): it lists the
 * same entries, so a toast after they closed it would repeat what they just
 * declined. Nothing else spends the version: not the walkthrough's wizard
 * (`suppressed`; Keep rewrites nothing), and not a wizard opened before any
 * client was named (the server names none while its check is pending).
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

export interface StaleEntryNudgeDeps {
  push: (n: TandemNotification, action: ToastAction) => void;
  openWizard: () => void;
  /** Defaults to `localStorage`; every access is guarded, since it can throw. */
  storage?: NudgeStorage;
}

export function createStaleEntryNudge(deps: StaleEntryNudgeDeps) {
  const storage = (): NudgeStorage | undefined =>
    deps.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
  // In memory as well, so a storage-disabled browser is not nudged again at once.
  let nudgedForVersion: string | null = null;
  try {
    nudgedForVersion = storage()?.getItem(STALE_ENTRY_NUDGED_KEY) ?? null;
  } catch {
    // Storage unavailable: the in-memory value is all there is.
  }

  function mark(version: string): void {
    nudgedForVersion = version;
    try {
      storage()?.setItem(STALE_ENTRY_NUDGED_KEY, version);
    } catch {
      // Storage unavailable: nudged once more on the next page load.
    }
  }

  return {
    /** Another tab nudged (or opened the wizard) for a version: not here too. */
    onStorage(ev: Pick<StorageEvent, "key" | "newValue">): void {
      if (ev.key === STALE_ENTRY_NUDGED_KEY) nudgedForVersion = ev.newValue;
    },
    update(input: Omit<StaleEntryNudgeInput, "nudgedForVersion">): void {
      const plan = planStaleEntryNudge({ ...input, nudgedForVersion });
      if (plan.push) {
        const names = input.clients.map((c) => CLIENT_NAMES[c]).join(" and ");
        deps.push(
          {
            id: generateNotificationId(),
            timestamp: Date.now(),
            type: "integration-stale",
            severity: "info",
            message: `Tandem's setup for ${names} was written by an older version. Review setup to bring it up to date; an entry you edited by hand is left alone.`,
            dedupKey: "integration-stale",
          },
          { label: "Review setup", onClick: deps.openWizard, stay: true },
        );
      }
      if (plan.mark && input.serverVersion !== null) mark(input.serverVersion);
    },
  };
}
