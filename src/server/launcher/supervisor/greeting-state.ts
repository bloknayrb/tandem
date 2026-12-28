/**
 * The first-run greeting's state, and which sessions and replies are this supervisor's own
 * child's.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { ownershipEnabled } from "../../ownership-flag.js";
import { localHeld } from "./holds.js";
import { type SupervisorState } from "./state.js";

/** Spend the greeting: never again in this process, and `done` on disk.
 * Idempotent — a turn's end and its reply can both get here. */
export function spendGreeting(sup: SupervisorState): void {
  if (sup.greetedThisProcess) return;
  sup.greetedThisProcess = true;
  sup.greetingMarker.markDone().catch((err: unknown) => {
    console.error("[Launcher] Could not record that the greeting was sent:", err);
  });
}

/**
 * Whether a reply came from this supervisor's own child, for both greeting
 * checks below. Ownership off: a reply carrying another session's id is that
 * session's, not the greeting; one with no id is counted (the header is
 * optional, and a child that never sends it must not owe its greeting on
 * every spawn). Ownership on (#2358 PR 3b-2c; ownership design §7.3): only a
 * reply on the transport bound to the current spawn counts — `bound`, which
 * `tandem_reply` passes and a `/api/channel-reply` reply passes false — and
 * the session id never does. A missing `bound` is not bound.
 */
export function isOwnChildReply(
  sup: SupervisorState,
  sessionId: string | undefined,
  bound: boolean | undefined,
): boolean {
  if (ownershipEnabled()) return bound === true;
  return sessionId === undefined || isOwnChildSession(sup, sessionId);
}

/** `opts.userChatSnapshot`, with a throw or an absent seam read as null. */
export function readUserChat(
  sup: SupervisorState,
): { ids: ReadonlySet<string>; unread: boolean } | null {
  try {
    return sup.opts.userChatSnapshot?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * Is this reply the one-time hello (#2227)? A pure read, asked by
 * `tandem_reply` synchronously right before it appends, so the answer can
 * tag the chat row. True only when ALL hold:
 *
 * - This process's greeting turn is in flight (`pending`). The first reply
 *   flips it to `answered` (through `subscribeTandemReply`, in the same
 *   synchronous stretch as the append), and the turn's `result` to
 *   `unanswered`, so at most the FIRST reply is ever tagged.
 * - The reply is the supervisor's own child's (`isOwnChildReply`; with
 *   ownership on, the bound transport's, #2358 PR 3b-2c — the rest of this
 *   item is the dark rule). One with no session id counts,
 *   as it does for `answered` above: the direct-HTTP entry `tandem setup`
 *   wrote before #2358 PR 2b sends no `X-Claude-Session-Id`, and an entry
 *   the boot sweep has not switched yet still is one, so requiring an id
 *   would make this do nothing for those users. Through the bridge entry
 *   setup writes now, every reply carries an id and this is exact
 *   (`tests/server/launcher/setup-entry-session-id.test.ts`). A
 *   hand-launched Claude replying with no id during the greeting turn would
 *   read "ready" — wording only.
 * - It answers nothing: no `replyTo`, not an `inProgress` ack.
 * - No user chat was waiting when the turn was written, and none arrived
 *   since. Either way the reply may be an answer, which must still read
 *   "Claude replied".
 */
export function classifyGreetingReply(
  sup: SupervisorState,
  query: {
    sessionId: string | undefined;
    replyTo: string | undefined;
    inProgress: boolean | undefined;
    bound?: boolean;
  },
): boolean {
  if (sup.greeting === null || sup.greeting.phase !== "pending") return false;
  if (!isOwnChildReply(sup, query.sessionId, query.bound)) return false;
  if (query.replyTo !== undefined || query.inProgress === true) return false;
  const atStart = sup.greeting.userChatAtStart;
  if (atStart === null || atStart.unread) return false;
  const now = readUserChat(sup);
  if (now === null) return false;
  for (const id of now.ids) if (!atStart.ids.has(id)) return false;
  return true;
}

/** `opts.walkthroughPending`, read at boot; a throw reads as not owed. */
export function walkthroughOwedAtBoot(sup: SupervisorState): boolean {
  try {
    return sup.opts.walkthroughPending?.() === true;
  } catch {
    return false;
  }
}

/** Case-folded, as the MCP registry compares Claude session ids: a UUID
 * may round-trip through the session file in either case. */
export function isOwnChildSession(sup: SupervisorState, sessionId: string): boolean {
  const key = sessionId.toLowerCase();
  for (const id of sup.ownChildSessionIds) if (id.toLowerCase() === key) return true;
  return false;
}

/** The own-spawn seam's spawn read (#2358 PR 3b-2b3a; see `Supervisor`). */
export function ownSpawn(sup: SupervisorState): { n: number; sessionId: string } | null {
  const rec = sup.latestRecord;
  if (sup.child === null || rec === null || rec.tornDown || sup.currentSessionId === undefined) {
    return null;
  }
  return { n: rec.n, sessionId: sup.currentSessionId };
}

/** Read the marker; any failure reads as not owed (see `greeting.ts`). In
 * Solo, or a mode that cannot be read, the greeting waits (and stays owed). */
export function greetingOwedNow(sup: SupervisorState): boolean {
  if (sup.greetedThisProcess || sup.greetingCrashedThisProcess) return false;
  // No greeting while a local model answers chat (#1123 A2, R4.3): it stays
  // owed, as in Solo, for a later spawn.
  if (localHeld(sup)) return false;
  try {
    if (sup.opts.greetingHeldBySolo?.() === true) return false;
  } catch {
    return false;
  }
  try {
    return sup.greetingMarker.isOwed();
  } catch {
    return false;
  }
}

/** The hello was asked for and has not reached the chat: its turn ended
 * without a message, or the window passed. */
export function greetingLate(sup: SupervisorState): boolean {
  // A standby is the user's choice (or idle): nothing for the note to fix.
  if (sup.greeting === null || sup.standby !== undefined) return false;
  if (sup.greeting.phase === "unanswered") return true;
  return (
    sup.greeting.phase === "pending" && Date.now() - sup.greeting.sentAt >= sup.greetingWindowMs
  );
}
