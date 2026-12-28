/**
 * Client-side fetcher for `GET /api/integrations/first-run-needed`.
 *
 * Runs at App.svelte boot — the wizard auto-open decision must complete
 * before the modal mounts, so a component-level `$effect` would be too
 * late. The monotonic `gen` counter guards against late fetch resolves
 * overwriting state after the hook is torn down or re-fetched.
 */

import type { DetectedTarget, FirstRunNeededResponse } from "../../shared/integrations/contract";
import { API_INTEGRATIONS_FIRST_RUN } from "../../shared/integrations/contract";
import { API_BASE } from "../utils/fileUpload";

type EntryClient = DetectedTarget["kind"];
const ENTRY_CLIENTS: readonly EntryClient[] = ["claude-code", "claude-desktop"];

/**
 * When the server says its stale-entry check is still pending (#1610: the boot
 * sweep has not settled), ask again after each of these: backing off to a
 * 40 s interval, about 4.5 minutes in all, because a Windows sweep over
 * several contended configs can run well past a minute. After that the nudge
 * waits for a later fetch or launch.
 */
export const STALE_ENTRY_RECHECK_DELAYS_MS: readonly number[] = [
  5_000,
  10_000,
  20_000,
  ...Array<number>(6).fill(40_000),
];

/** The client literals the server named, each once, in its order. */
function parseStaleEntryClients(raw: unknown): EntryClient[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((c): c is EntryClient => ENTRY_CLIENTS.includes(c)))];
}

export interface FirstRunNeededState {
  /** `true` when the server says the wizard should auto-open. `null` while loading. */
  readonly needed: boolean | null;
  /** The v1.0 walkthrough is owed (#2198): closing does not dismiss it for
   * the version. False on every failure, and from an older server. */
  readonly walkthrough: boolean;
  /** This server process (#2198) — what "closed it this launch" is keyed on.
   * Null on failure and from an older server. */
  readonly launchId: string | null;
  /** Server version (from package.json) — wizard dismissal is keyed on this. */
  readonly serverVersion: string | null;
  /** Per-session nonce — apply endpoint requires this in its body. */
  readonly confirmationNonce: string | null;
  /** Clients holding a valid Tandem entry an older version wrote (#1610), for
   * the one-time "Review setup" nudge. Empty on every failure, and from an
   * older server. */
  readonly staleEntryClients: readonly EntryClient[];
  /** The server's stale-entry check has not settled: `staleEntryClients` is
   * not an answer yet (#1610). */
  readonly staleEntryCheckPending: boolean;
  /** True once the initial fetch has settled (success OR network error). */
  readonly settled: boolean;
  /** Re-fetch — used before transitioning the wizard to visible to catch
   *  concurrent persists from another tab / `tandem setup --apply`, and by
   *  `useConnectRechecks` to re-check once the sidecar becomes reachable (boot race).
   *  Resolves `true` when the fetch settled with a real server answer, `false`
   *  on non-OK / network error / malformed JSON (or a superseded run). Callers
   *  that don't need the outcome may ignore it. */
  refetch(): Promise<boolean>;
  /** Cancel a pending stale-entry re-check (#1610). */
  dispose(): void;
}

/**
 * Build a stateful first-run-needed reader. Caller must ensure the
 * returned object's lifetime matches the wizard's auto-open lifecycle
 * (typically: created in App.svelte at module top, lives as long as the
 * app is mounted).
 */
export function createFirstRunNeeded(): FirstRunNeededState {
  let needed = $state<boolean | null>(null);
  let walkthrough = $state(false);
  let launchId = $state<string | null>(null);
  let serverVersion = $state<string | null>(null);
  let confirmationNonce = $state<string | null>(null);
  let settled = $state(false);
  let staleEntryClients = $state<readonly EntryClient[]>([]);
  let gen = 0;
  let rechecks = 0;
  let recheckTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let staleEntryCheckPending = $state(false);
  /** Request sequence, by START, across full fetches and re-checks: the stale
   * list (and its pending flag) is applied only from an answer newer than the
   * last one applied, so an older answer never overwrites a newer one. */
  let requestSeq = 0;
  let listSeq = 0;
  /** The server (`launchId|serverVersion`) the re-check budget belongs to. */
  let budgetServer: string | null = null;

  /** Apply an answer's stale list, if it is the newest by request start. */
  function applyList(seq: number, body: Partial<FirstRunNeededResponse> | null): void {
    if (seq <= listSeq) return;
    listSeq = seq;
    staleEntryClients = body ? parseStaleEntryClients(body.staleEntryClients) : [];
    staleEntryCheckPending = body?.staleEntryCheckPending === true;
  }

  /** After an applied full-fetch answer, schedule a re-check if one is owed.
   * Never while `needed`: the wizard opens instead, and a failed re-ask would
   * reset `needed` under it (see the connect re-check, `useConnectRechecks`). An older answer that
   * `applyList` dropped schedules nothing (twelfth review). */
  function scheduleIfOwed(seq: number): void {
    if (seq === listSeq && staleEntryCheckPending && !needed) scheduleRecheck();
  }

  /** A failed full fetch clears the list; if a re-check was owed, it is
   * rescheduled, as the re-check in flight is now older and will be dropped. */
  function clearListAfterFailure(seq: number): void {
    const owed = staleEntryCheckPending;
    applyList(seq, null);
    if (owed) scheduleRecheck();
  }

  async function fetchOnce(): Promise<boolean> {
    return fetchOnceInner(++gen, ++requestSeq);
  }

  async function fetchOnceInner(captured: number, seq: number): Promise<boolean> {
    try {
      // Absolute base (like every sibling hook — API_BASE points at the sidecar
      // on :3479). A relative `/api/...` URL only works in the npm browser
      // distribution, where the client is served BY the sidecar. In the Tauri
      // desktop app the WebView origin is `tauri.localhost`, so a relative fetch
      // hits Tauri's asset protocol, never the sidecar — silently failing and
      // suppressing the first-run wizard forever. See IntegrationWizardModal's
      // `baseUrl` for the same reasoning.
      const res = await fetch(`${API_BASE}${API_INTEGRATIONS_FIRST_RUN}`);
      if (!res.ok) {
        // Treat network/server failure as "wizard not needed" — the safer
        // default is to NOT auto-open when we can't reach the server. The
        // user can still manually open via Settings → Reopen wizard.
        if (captured !== gen || disposed) return false;
        needed = false;
        walkthrough = false;
        launchId = null;
        clearListAfterFailure(seq);
        // Reset serverVersion + nonce: "set only by a successful answer"
        // is a clearer invariant than "kept from prior success" —
        // downstream consumers (`closeIntegrationWizard` in `useWizardLifecycle`) gate
        // on `serverVersion !== null`. A later list-only re-check from the
        // SAME server restores the version (never the nonce or launch id);
        // that is the answering server's own version, not a stale one.
        serverVersion = null;
        confirmationNonce = null;
        settled = true;
        return false;
      }
      const body = (await res.json()) as Partial<FirstRunNeededResponse>;
      if (captured !== gen || disposed) return false;
      needed = body.needed === true;
      walkthrough = body.walkthrough === true;
      launchId = typeof body.launchId === "string" ? body.launchId : null;
      serverVersion = typeof body.serverVersion === "string" ? body.serverVersion : null;
      // A new server (restart or update) runs its own sweep: a fresh budget.
      // Keyed on the last ANSWERED server, which the failure branch never
      // clears, so a recovery from a failed fetch is not a new server.
      const server = `${launchId}|${serverVersion}`;
      if (server !== budgetServer) rechecks = 0;
      budgetServer = server;
      confirmationNonce =
        typeof body.confirmationNonce === "string" ? body.confirmationNonce : null;
      applyList(seq, body);
      settled = true;
      scheduleIfOwed(seq);
      return true;
    } catch {
      // Intentional: server-unreachable / malformed-JSON → wizard does
      // NOT auto-open. The safer default — auto-opening a wizard over an
      // app the user is already working in is worse than a missing
      // first-run on a one-off server hiccup. Manual reopen via
      // Settings → Reopen wizard is always available. Don't "fix" this
      // by flipping the default.
      if (captured !== gen || disposed) return false;
      needed = false;
      walkthrough = false;
      launchId = null;
      clearListAfterFailure(seq);
      serverVersion = null;
      confirmationNonce = null;
      settled = true;
      return false;
    }
  }

  /** One schedule however many fetches answer pending (mount, connect, a
   * wizard reopen), so the re-checks span the full delay list. */
  function scheduleRecheck(): void {
    const delay = STALE_ENTRY_RECHECK_DELAYS_MS[rechecks];
    if (disposed || recheckTimer !== null || delay === undefined) return;
    rechecks += 1;
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      // Checked again here: the wizard may have become needed meanwhile.
      if (!disposed && needed !== true) void recheckStale();
    }, delay);
  }

  /**
   * A background re-ask for the stale list alone. Not `fetchOnce`: it must not
   * bump `gen` (an in-flight `refetch()` would then answer false), and a failure
   * must not take the failure branch, which nulls `launchId` (un-dismissing the
   * launch latches) and the version and nonce. It changes only the stale list,
   * plus the same server's version when a failed fetch had nulled it.
   */
  async function recheckStale(): Promise<void> {
    const seq = ++requestSeq;
    try {
      const res = await fetch(`${API_BASE}${API_INTEGRATIONS_FIRST_RUN}`);
      // A failure reschedules only a check still owed (eleventh review).
      if (!res.ok) return void (staleEntryCheckPending && scheduleRecheck());
      const body = (await res.json()) as Partial<FirstRunNeededResponse>;
      // A newer answer was applied meanwhile: it stands (and its own pending
      // answer, if any, scheduled what comes next). Or disposed.
      if (disposed || seq <= listSeq) return;
      if (needed === true) return;
      // Another server (a restart, same version or not): stop. A full fetch
      // here would take the new launchId and could auto-open a wizard over the
      // editor mid-session; the launch-scoped fields stay with mount, connect
      // and wizard open, and the next launch reads the new server's list.
      // Keyed on the last ANSWERED server, so a recovery after a failed fetch
      // (which nulls the fields) is not mistaken for a restart.
      const server = `${typeof body.launchId === "string" ? body.launchId : null}|${typeof body.serverVersion === "string" ? body.serverVersion : null}`;
      if (server !== budgetServer) return;
      // The same server: restore its version, which a failed full fetch nulls,
      // so the nudge can act on this list (twelfth review).
      serverVersion = typeof body.serverVersion === "string" ? body.serverVersion : null;
      applyList(seq, body);
      if (body.staleEntryCheckPending === true) scheduleRecheck();
    } catch {
      if (staleEntryCheckPending) scheduleRecheck();
    }
  }

  void fetchOnce();

  return {
    get needed() {
      return needed;
    },
    get walkthrough() {
      return walkthrough;
    },
    get launchId() {
      return launchId;
    },
    get serverVersion() {
      return serverVersion;
    },
    get confirmationNonce() {
      return confirmationNonce;
    },
    get settled() {
      return settled;
    },
    get staleEntryClients() {
      return staleEntryClients;
    },
    get staleEntryCheckPending() {
      return staleEntryCheckPending;
    },
    refetch: fetchOnce,
    dispose() {
      disposed = true;
      if (recheckTimer !== null) clearTimeout(recheckTimer);
      recheckTimer = null;
    },
  };
}
