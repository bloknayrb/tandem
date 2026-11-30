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
  /** That open began with clients already named, so its detection carried the
   * currency and its cards said which entries are old (fifth review). */
  openedAfterNamed: boolean;
  /** A wizard closed that had not opened so: a fresh full fetch is awaited, as
   * an Apply may have updated the entries the list still names. */
  waitingForFresh: boolean;
  /** Something else holds the screen or the user's say (review M1): the
   * walkthrough, a wizard closed this launch, the first-run model window. */
  suppressed: boolean;
}

/**
 * `push`: show the toast. `mark`: record the version as handled. A wizard marks
 * it only if it opened with clients already named: its cards then said which
 * entries are old, and Apply may have updated them. Any other wizard cannot be
 * trusted either to have shown the stale state or to have left it, so its close
 * waits for a fresh fetch and decides on that list (empty after an Apply; still
 * named, and unmarked, if the user closed without one). Nothing else spends
 * the version: not the walkthrough's wizard (`suppressed`; Keep rewrites
 * nothing), and not a wizard open while nothing is named.
 */
export function planStaleEntryNudge(i: StaleEntryNudgeInput): { push: boolean; mark: boolean } {
  const none = { push: false, mark: false };
  if (i.serverVersion === null || i.nudgedForVersion === i.serverVersion) return none;
  if (i.suppressed || i.clients.length === 0) return none;
  if (i.wizardShowing) return { push: false, mark: i.openedAfterNamed };
  return i.waitingForFresh ? none : { push: true, mark: true };
}

/** What App passes on each run: the planner's input, less what the nudge
 * tracks itself, plus the hook's count of finished full fetches. */
export type NudgeUpdateInput = Omit<
  StaleEntryNudgeInput,
  "nudgedForVersion" | "openedAfterNamed" | "waitingForFresh"
> & { /** The hook's `fetchGeneration`. */ gen: number };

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
  dismissActivity: (id: string) => void;
}

/**
 * @param opts.refetch The hook's full re-read, run when a wizard closes that
 *   had not opened with clients named.
 * @param opts.storage Defaults to `localStorage`; every access is guarded, since it can throw.
 */
export function createStaleEntryNudge(
  notifications: NudgeNotifications,
  openWizard: () => void,
  opts: { refetch?: () => unknown; storage?: NudgeStorage } = {},
) {
  let wasShowing = false;
  let openedAfterNamed = false;
  /** The fetch generation at such a close: decide only on a later one. */
  let freshAfter: number | null = null;
  /** The toast this page is showing (it stays until acted on), to take down
   * once the wizard opens or another tab has handled the version. */
  let shownId: string | null = null;
  let shownFor: string | null = null;
  /** The fetch generation it was pushed at: a later fetch naming nothing for
   * its version takes its tray row down too (sixth review). */
  let shownAtGen = 0;
  /** The tray row's id: it outlives the toast (taken down at a wizard open). */
  let rowId: string | null = null;
  const takeDown = (): void => {
    if (shownId !== null) notifications.dismiss(shownId);
    shownId = null;
  };
  /** Every version this tab knows was handled — loaded, read, written by
   * another tab, or marked here (so a storage-disabled browser is not nudged
   * again at once). A write for another version only adds. */
  const handled = new Set<string>();
  const storage = (): NudgeStorage | undefined =>
    opts.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);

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

  /** The wizard's open and close edges. Every close re-reads first-run state,
   * so the list (and the tray row) follows what an Apply did; a wizard that did
   * not open with clients named also waits for that read before deciding. */
  function trackWizard(input: NudgeUpdateInput): void {
    if (input.wizardShowing && !wasShowing) openedAfterNamed = input.clients.length > 0;
    if (!input.wizardShowing && wasShowing) {
      if (!openedAfterNamed) freshAfter = input.gen;
      void opts.refetch?.();
    }
    wasShowing = input.wizardShowing;
    if (freshAfter !== null && input.gen > freshAfter) freshAfter = null;
    if (input.wizardShowing) takeDown();
  }

  /** A later full fetch naming nothing for the pushed version: the tray row
   * (and the toast, if still up) go. */
  function retireRow(input: NudgeUpdateInput): void {
    const fresh = input.gen > shownAtGen && shownFor === input.serverVersion;
    if (rowId === null || !fresh || input.clients.length > 0) return;
    notifications.dismissActivity(rowId);
    rowId = null;
    takeDown();
  }

  return {
    /** Another tab nudged (or opened the wizard) for a version: not here too. */
    onStorage(ev: Pick<StorageEvent, "key" | "newValue">): void {
      if (ev.key !== STALE_ENTRY_NUDGED_KEY) return;
      if (ev.newValue) handled.add(ev.newValue);
      if (ev.newValue === shownFor) takeDown();
    },
    update(input: NudgeUpdateInput): void {
      trackWizard(input);
      retireRow(input);
      readStored();
      const v = input.serverVersion;
      const nudgedForVersion = v !== null && handled.has(v) ? v : null;
      const plan = planStaleEntryNudge({
        ...input,
        nudgedForVersion,
        openedAfterNamed,
        waitingForFresh: freshAfter !== null,
      });
      if (plan.push) {
        const names = input.clients.map((c) => CLIENT_NAMES[c]).join(" and ");
        shownId = generateNotificationId();
        shownFor = input.serverVersion;
        shownAtGen = input.gen;
        rowId = shownId;
        notifications.push(
          {
            id: shownId,
            timestamp: Date.now(),
            type: "integration-stale",
            severity: "info",
            message: `Tandem's setup for ${names} was written by an older version. Review setup to bring it up to date. Apps whose entries you edited by hand aren't named here.`,
            // Per version, so the tray row's id is this push's (not a
            // coalesced older row's) and can be taken down by it.
            dedupKey: `integration-stale:${input.serverVersion}`,
          },
          { label: "Review setup", onClick: openWizard, stay: true },
        );
      }
      if (plan.mark && input.serverVersion !== null) mark(input.serverVersion);
    },
  };
}
