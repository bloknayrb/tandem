/**
 * The wake advisory — a trailing note telling a session nothing can reach it.
 *
 * ## What it fires on, and why that is the only sound trigger
 *
 * `getSubscriberCount() === 0`. Nothing outside this process is attached, so no
 * wake path exists for ANY session — which makes the advice correct for every
 * session simultaneously, with no per-session claim involved. That matters
 * because no per-session claim is available: `claudeSessionId` is absent for the
 * direct-HTTP entry (the hand-launched population this exists for) and
 * `mcpSessionId` is absent for any client on MCP `2026-07-28`.
 *
 * A zero subscriber count is the one sound negative in the whole
 * connection-honesty surface. Every positive value is not its converse: an
 * attached channel shim whose host never negotiated `claude/channel` accepts
 * every event and discards it, and the server cannot tell that apart from a live
 * consumer.
 *
 * **Known gap, stated rather than hidden.** Because a positive count silences
 * this, a session that is genuinely uncovered while some OTHER consumer is
 * attached gets no advisory. Silence-because-we-think-you're-covered has the
 * same user-visible outcome as asserting delivery, so this is a real cost. It is
 * accepted because the alternative — firing whenever we cannot prove coverage —
 * fires forever on the default desktop install, where the supervisor is attached
 * and the launched session is genuinely being woken.
 *
 * ## Why it is rate-limited the way it is
 *
 * At most once per "nothing attached" period. A draft that fired on every call
 * would have produced 30–120 advisories per session: the shipped skill instructs
 * `tandem_checkInbox` every 2–3 tool calls, and `/loop 30s` is a documented
 * workflow. Beyond the annoyance, a model reading "arm one if you haven't" on
 * the 40th call — 90k tokens after arming — will arm a second one. And it
 * teaches that Tandem's trailing text is skimmable noise, which is paid for by
 * `RANGE_MOVED` and every other load-bearing message sharing that channel.
 *
 * A consumer attaching re-arms it, so the advice returns if the wake path is
 * later lost. That is a real transition, not a timer. The re-arm is observed
 * unconditionally — including during Solo, where the advisory itself is silent.
 * Solo suppresses *speaking*, not *observing*; conflating the two would let a
 * consumer that attached and detached entirely inside a Solo period go unseen,
 * stranding the latch and leaving the session permanently uncovered and
 * permanently silent about it.
 *
 * ## What it must never contain
 *
 * The arm command itself. Emitting an executable shell command into the same
 * `content` array as document text teaches Claude that Tandem tool output
 * legitimately carries commands to run — which a malicious document or an
 * imported comment can then imitate. The command lives in `SKILL.md`, one
 * place, and this points at it.
 *
 * No counts and no content either. A pending count would need a read-only,
 * ledger-non-mutating, `hideFromAI`-exact replica of the `checkInbox` filter
 * chain; approximating it leaks in Solo.
 */

import { readModeState } from "../mode.js";
import { inLocalPeriod } from "../models/local-period.js";

/**
 * Has the advisory already fired during the current "nothing attached" period?
 * Reset when a consumer is observed, so the next loss of the wake path speaks
 * again.
 *
 * **Process-global, not per-session (#1953).** This is module scope, so one
 * session consuming the advisory silences every later session in the same
 * server run until an external consumer attaches and resets it. No per-session
 * key is available at this layer (see the module header), so this is a stated
 * bound rather than a per-session guarantee. A later session's silence is not
 * evidence that a consumer is attached.
 */
let advisedWhileEmpty = false;

export const WAKE_ADVISORY_TEXT =
  "[Tandem] Nothing is currently subscribed to Tandem's event stream, so no " +
  "user activity can reach you on its own — you will only see it when you call " +
  "tandem_checkInbox. If you want to be woken while idle, the `tandem` skill " +
  "describes how to arm a watch.";

/**
 * Decide whether to append the advisory, and record that we did.
 *
 * Impure by design: the rate limit is the feature, so the decision and the
 * bookkeeping cannot be separated without letting a caller ask twice and get
 * two advisories. `externalConsumerCount` leaves out OpenCode's wake plugin,
 * which wakes no Claude. `wokenAlready`: the caller is the agent Tandem runs, or
 * an OpenCode whose plugin is attached.
 */
export function takeWakeAdvisory(
  externalConsumerCount: number,
  wokenAlready = false,
): string | null {
  // The RE-ARM runs above the Solo gate, deliberately. A consumer being
  // attached is a transport fact, not an AI-surfacing one, so it is not Solo's
  // business to suppress. With the reset below the gate, a consumer whose
  // entire attached lifetime fell inside a Solo period would never be observed:
  // advisory fires while uncovered in Tandem → user switches to Solo → a shim
  // attaches and later detaches → user returns to Tandem with nothing attached,
  // and the latch is still set. The session is then permanently uncovered AND
  // permanently silent about it, which is the precise failure this module
  // exists to prevent, reintroduced by its own rate limit.
  if (externalConsumerCount > 0) advisedWhileEmpty = false;

  // Solo gates before any string is built. During Solo the user has opted out
  // of AI surfacing entirely, and nagging a session into arming a watch is the
  // opposite of the mode's promise.
  //
  // Only a KNOWN Solo is silent. `indeterminate` speaks (#1953), unlike the push
  // gates, which fail closed on it: the text is a constant that says nothing
  // about the user, their documents or how much is waiting, and tandem_status
  // already reports Tandem mode then. The mode key is saved with the control
  // session, so it is absent on a first run, after a crash before that
  // session's first save, or when its file is unreadable. In the crash case
  // someone in Solo can have this one line said to their Claude before the
  // editor reconnects. The one shot is spent then, like any other time.
  if (readModeState() === "solo") return null;

  // #1123 A2 (R1.1a): while a local model answers Tandem chat, no tool result
  // carries the advisory, and the once-per-period latch is neither consulted
  // nor spent, so an uncovered Claude still hears it after the switch back.
  // (Arming a watch meanwhile is harmless: nothing is delivered.)
  if (inLocalPeriod()) return null;

  // The agent Tandem runs is woken by Tandem itself. The managed agent's waker
  // (ADR-060) is no external subscriber, so the count alone would tell it that
  // nothing can reach it; OpenCode's plugin is not in it either. The latch is left for a session this is true of.
  if (wokenAlready) return null;

  if (externalConsumerCount > 0 || advisedWhileEmpty) return null;
  advisedWhileEmpty = true;
  return WAKE_ADVISORY_TEXT;
}

/** Testing-only. */
export function resetWakeAdvisoryForTests(): void {
  advisedWhileEmpty = false;
}
