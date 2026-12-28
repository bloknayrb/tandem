/**
 * Reading a spawn's output: each stdout line, a refused session, and the account-change
 * question.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import {
  parseReceiptEnvelope,
  type StreamEnvelope,
} from "../../../shared/launcher/stream-envelope.js";
import { ownershipEnabled } from "../../ownership-flag.js";
import { accessErrorOf, signInFailureOf } from "../cli-results.js";
import {
  describeOutputErrors,
  describePermissionDenials,
  errorTexts,
  RESUME_TARGET_NOT_FOUND,
  resultSaysAccountChanged,
  startRefusalGroup,
  startRefusalReasonOf,
  turnErrored,
  uncheckedActionsOf,
} from "../cli-verdicts.js";
import { setCause } from "./events.js";
import {
  cancelRestartTimer,
  noteUncheckedActions,
  setBreakerTripped,
  setLastError,
  settleStartRefusal,
} from "./flags.js";
import { spendGreeting } from "./greeting-state.js";
import { commandKill } from "./holds.js";
import { persistLoginRecheck } from "./saved.js";
import { type SpawnState } from "./spawn-state.js";
import { type SupervisorState } from "./state.js";
import { armIdle, clearLatch, flushPendingWake, takeBackUnreadTurn } from "./turns.js";

/** Is this still the spawn whose fate decides what the launcher does next?
 * After the exit: no other spawn, stop or relaunch since. */
function stillDecides(sup: SupervisorState, sp: SpawnState): boolean {
  if (sp.exited === null) return sup.child === sp.spawned && !sup.stopRequested;
  return (
    sp.exited.current &&
    sup.latestSpawned === sp.spawned &&
    sup.child === null &&
    !sp.exited.stopping &&
    sp.exited.epoch === sup.stopEpoch
  );
}

/**
 * The saved conversation belongs to another sign-in, so Claude Code sent
 * nothing (#2727). Bryan, 2026-12-24, "Ask each time": stay stopped until
 * the user carries on or starts fresh. The breaker is what keeps a message,
 * a crash restart or a boot from starting it meanwhile. Idempotent: the
 * text can be on stdout, on stderr, or both, before or after the exit.
 */
function tripAccountChanged(sup: SupervisorState, sp: SpawnState): void {
  if (!sp.accountChanged) return;
  takeBackUnreadTurn(sup, sp);
  if (!stillDecides(sup, sp) || sup.lastError === "account-changed") return;
  setCause(sp.record, "account");
  if (ownershipEnabled()) sup.tripAtOnce = true;
  cancelRestartTimer(sup);
  sup.startRefusal = null;
  setLastError(sup, "account-changed");
  setBreakerTripped(sup, true);
  console.error(
    "[Launcher] Claude Code now uses a different account or API key than the saved conversation, and sent nothing — staying stopped until you carry on or start a fresh conversation (Settings, AI Assistant).",
  );
  sp.run?.discard();
  if (sp.exited !== null) return;
  try {
    commandKill(sup, sp.spawned, "SIGTERM");
  } catch {
    // best-effort, same as stopInternal
  }
}

function noteTurnFinished(sp: SpawnState, errored: boolean): void {
  if (errored) return;
  sp.turnFinished = true;
  sp.withholdStderr = false;
}

/** Claude Code asks only about a resume, before it has done anything. */
export function accountQuestionPossible(sp: SpawnState): boolean {
  return sp.plan.resuming && !sp.turnFinished;
}

/**
 * A `result` that says Claude Code will not run this session at all: the
 * account question, or a refused start (#2339). Neither is a finished turn.
 * A refused Claude Code exits by itself, and the exit's restart ladder
 * retries it, keeping the conversation.
 */
function handleRefusedSession(
  sup: SupervisorState,
  sp: SpawnState,
  parsed: StreamEnvelope,
): boolean {
  if (accountQuestionPossible(sp) && resultSaysAccountChanged(parsed, sp.plan.allowAccountSwitch)) {
    sp.accountChanged = true;
    tripAccountChanged(sup, sp);
    return true;
  }
  const reason = startRefusalReasonOf(parsed);
  if (reason === null) return false;
  if (reason === RESUME_TARGET_NOT_FOUND) {
    sp.noConversationFound = true;
    return false;
  }
  sp.startRefused = true;
  setCause(sp.record, "start-refused");
  takeBackUnreadTurn(sup, sp);
  sup.deliveryKillStreak = 0;
  console.error(
    `[Launcher] Claude Code refused to start (${reason}) — keeping the saved conversation. Run \`claude\` in a terminal to see why.`,
  );
  if (stillDecides(sup, sp)) settleStartRefusal(sup, startRefusalGroup(reason));
  return true;
}

export function handleStdoutLine(sup: SupervisorState, sp: SpawnState, line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  // Deliberate discard: in stream-json mode stdout carries ONLY the JSON
  // envelope. Anything else is a non-Claude process, a pre-protocol banner,
  // or a wrapper's own chatter — none of it is ours to interpret, and none
  // of it is lost, because a real diagnostic goes to stderr, which the
  // handler below already logs verbatim. Re-logging it here would double
  // every message.
  //
  // This parser speaks Claude's stream-json envelope specifically. The
  // supervisor only spawns Claude today, so no provider guard is needed
  // here -- but one MUST be added back the moment a second provider can
  // reach this handler, or we would write a Claude-shaped user turn into
  // a foreign process's stdin.
  // `parseReceiptEnvelope` drops non-`{` lines, logs `{`-prefixed non-JSON, and drops
  // liveness-only `keep_alive` (2.1.333+, #2679), which is not receipt.
  const parsed = parseReceiptEnvelope(trimmed);
  if (!parsed) return;
  // Any other parsed envelope proves the child read what it was sent (#1867) — not only
  // `init`, so a CLI that stops re-emitting it fails soft to the latch, not a kill loop. A
  // banner or a `{`-prefixed non-JSON line above never reaches here, so it does not count.
  if (sp.receiptTimer) {
    clearTimeout(sp.receiptTimer);
    sp.receiptTimer = null;
  }

  // A `result` envelope ends a turn, whatever its subtype — that is the
  // idleness signal wake coalescing runs on. Confirmed against a real
  // binary (spike, 2026-08-04): `result` follows every turn, and `init` is
  // re-emitted per turn rather than per session.
  if (parsed.type === "result") {
    if (handleRefusedSession(sup, sp, parsed)) return;
    // A doomed `--resume` reports itself here under stream-json, as an
    // `errors` entry (#2358 S2). `result` too, in case a build moves it.
    // Each checked for type: the envelope is the child's untyped JSON.
    // Errored envelopes only: a successful turn's `result` is Claude's
    // own reply, which can quote the message (a pasted launcher log), and
    // a false match clears a live conversation.
    const errored = turnErrored(parsed);
    if (errored) for (const text of errorTexts(parsed)) sp.noteNoConversation(text);
    noteTurnFinished(sp, errored);
    clearLatch(sp);
    // A completed turn is the proof of healthy delivery that ends a
    // wake-delivery kill streak (#1868). Deliberately `result` only: `init`
    // proves the turn was read, not that the session can finish one.
    sup.deliveryKillStreak = 0;
    sp.unresolvedTurns = Math.max(0, sp.unresolvedTurns - 1);
    // The greeting is this spawn's first turn, so the first `result` is its
    // end (#2197). A message it wrote has already flipped it to answered.
    // A turn that ran spends the greeting whether or not a chat reply was
    // seen: "once" must not hang on spotting the reply (a hello posted in
    // a comment thread, a client sending no session id that we could
    // match), because a miss would re-send it on every later spawn. Only
    // an errored turn — Claude never got to speak, the sign-in refusal
    // among them — leaves it owed, so the start after the fix greets.
    // "Errored" is either signal: `is_error` (the least-verified field —
    // #1267 saw none during the spike) or an `error_*` subtype.
    if (sp.awaitingGreetingResult) {
      sp.awaitingGreetingResult = false;
      if (sup.greeting?.phase === "pending") sup.greeting.phase = "unanswered";
      // `error*` only: a subtype this build does not know must not leave
      // the greeting owed, or every later spawn would greet again.
      if (!errored) spendGreeting(sup);
    }

    // A launched session has no approval surface (ADR-047 §4), so a tool
    // call that would have prompted is refused silently. Say so on stderr
    // (#2286) — the one place a user debugging "Claude did nothing" looks.
    const denials = describePermissionDenials(parsed.permission_denials);
    if (denials !== null) console.error(`[Launcher] ${denials}`);

    // A Claude Code that is not signed in answers every turn with this
    // refusal and never exits (#1780; see `NOT_SIGNED_IN_RESULT`). Stop:
    // retrying cannot help, and the pending wake's write would only earn
    // another refusal, so return before `flushPendingWake`. The kill does
    // not go through `onStdinGone`, so it never counts toward the
    // wake-delivery streak. A credential that is not valid (a 401, smoke
    // S3) is treated the same way (`signInFailureOf`): same code, same
    // trip, same not-present; only its one log line differs. A 403 is not
    // (`accessErrorOf`, below).
    const signInFailure = errored ? signInFailureOf(parsed) : null;
    if (signInFailure !== null) {
      if (sup.child === sp.spawned) {
        // The sign-in trip (#2358 PR 3b-1, amendment 2): its cause first,
        // and its not-present at once, identified by this site.
        setCause(sp.record, "sign-in");
        if (ownershipEnabled()) sup.tripAtOnce = true;
        setLastError(sup, "needs-login");
        setBreakerTripped(sup, true);
        sup.loginRecheckOwed = true;
        persistLoginRecheck(sup, sp.plan.sessionId, true);
        console.error(
          signInFailure === "not-signed-in"
            ? "[Launcher] Claude Code is not signed in — not retrying. Run `claude` in a terminal to sign in, then use Check again."
            : "[Launcher] Claude Code's sign-in or API key is not valid (HTTP 401) — not retrying. Fix the sign-in or API key Claude Code uses (run `claude` in a terminal), then use Check again.",
        );
        // Its handle stops binding now, not when the exit arrives (R4.4).
        sp.run?.discard();
        try {
          // Intentional: a not-signed-in Claude is no evidence about the
          // conversation, so its exit must keep the session.
          commandKill(sup, sp.spawned, "SIGTERM");
        } catch {
          // best-effort, same as stopInternal
        }
      }
      return;
    }
    if (sup.child === sp.spawned && sup.loginRecheckOwed) {
      sup.loginRecheckOwed = false;
      persistLoginRecheck(sup, sp.plan.sessionId, false);
    }

    // An access error, a 403 (Bryan, 2026-11-27, "401 only signs out
    // (Recommended)"): the credential was accepted and the request
    // refused, so signing in again cannot help. Tandem's Claude keeps
    // running — no trip, no breaker, no sign-in chip — and the turn ends
    // as any other. Logged once until a turn succeeds (each wake would
    // otherwise repeat it), and shown in Settings through the status's
    // `accessDenied`.
    if (sup.child === sp.spawned) {
      settleStartRefusal(sup, null);
      noteUncheckedActions(sup, uncheckedActionsOf(parsed.permission_denials));
      const accessError = errored ? accessErrorOf(parsed) : null;
      if (accessError !== null) {
        if (!sup.accessDenied) {
          console.error(
            `[Launcher] Claude Code's API access was refused (HTTP 403): "${accessError}" — Tandem's Claude keeps running. Check the account, organization or API key permissions Claude Code uses.`,
          );
        }
        sup.accessDenied = true;
      } else if (!errored) {
        sup.accessDenied = false;
      }
    }

    // NOTE (#1267): `errors` was not seen during the spike; the #2358 S2
    // smoke (Windows, 2.1.332) logged a doomed resume's message through
    // this line, so the field exists at least on that failure. Note this is
    // logging only — it must not gate `clearLatch()` above, or an
    // unrecognised result shape would wedge wakes permanently.
    const outputErrors = describeOutputErrors(parsed);
    if (outputErrors !== null) console.error(`[Claude] Output error: ${outputErrors}`);

    flushPendingWake(sup, sp);
    // After the flush: a wake it wrote is a new turn, and the clock starts
    // at THAT turn's end instead.
    armIdle(sup, sp);
  }
}

/** Has Claude Code already said why this start came to nothing? */
export function explained(sp: SpawnState): boolean {
  return sp.noConversationFound || sp.startRefused || sp.accountChanged;
}

/** An exit code that says so; null is a signal. */
export function failed(code: number | null): boolean {
  return code !== null && code !== 0;
}

/** The account text on stderr counts only with a failed exit. */
export function judgeAccountText(sup: SupervisorState, sp: SpawnState): void {
  if (sp.withholdStderr && sp.exited !== null && failed(sp.exited.code)) sp.accountChanged = true;
  tripAccountChanged(sup, sp);
}
