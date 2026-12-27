/** The supervisor's timings, limits and other constants. */
import type { LauncherErrorCode } from "../../shared/launcher/contract.js";

/** How long a spawn may go from its first turn to its first bind (#2358 PR
 *  3b-1, R1.2; kept at 60 s by the reviewing session, 2026-11-17). Measured
 *  2026-11-17 (Windows 11, Claude Code 2.1.325, one sample): a fresh launcher
 *  child bound 25,974 ms after spawn. */
export const BIND_WINDOW_MS = 60_000;
/** How long a settle-class loss of presence must hold before it is announced
 *  (#2358 PR 3b-1, R2.3, R2.4). */
export const PRESENCE_SETTLE_MS = 5_000;

/** How long `stop()` waits for the run files' deletion (#2358 PR 3a). */
export const RUN_FILE_DELETE_WAIT_MS = 1_000;

/**
 * Latch-breaker for wake coalescing: if a turn's `result` line never arrives,
 * treat the session as idle again after this long.
 *
 * `turnInFlight` is cleared by the CLI's `result` envelope. If that envelope
 * were ever missed — a shape change, a wedged turn, a dropped line — the latch
 * would stay set and the session would never be woken again, silently and
 * permanently. Deliberately generous: a real turn may legitimately run for
 * minutes, and the cost of breaking the latch early is only a redundant
 * `checkInbox` nudge (the CLI reads stdin as a stream and queues turns), while
 * the cost of never breaking it is a dead feature.
 *
 * Two known limitations, recorded rather than papered over:
 *
 * 1. Breaking the latch on a turn that is merely SLOW leaves two turns
 *    outstanding, and `result` envelopes carry no correlation id — so the
 *    first result to arrive clears the tracking for whichever turn is current.
 *    The consequence is bounded (an extra content-free nudge; never a lost
 *    one), and fixing it properly needs a turn id the wire protocol does not
 *    have. Widening the window is what keeps it rare.
 * 2. This cannot detect a reaper that is alive but has stopped forwarding to
 *    Claude: `write()` succeeds into the reaper's pipe, no `result` ever
 *    returns, and the latch simply expires every window. `result` is the only
 *    liveness signal available, so that state is indistinguishable from a very
 *    long turn. It is why the expiry logs at all. For a write to an IDLE
 *    child, `TURN_RECEIPT_MS` now catches that case sooner (#1867); a write
 *    made while a turn may still be running is left to this latch.
 */
export const WAKE_LATCH_MAX_MS = 10 * 60_000;

/**
 * How long a write to an IDLE child may go without a receipt envelope before the child is ended
 * as alive-but-not-reading (#1867). A receipt check, not a completion timeout: any parsed envelope
 * but a liveness-only one clears it, so a started turn — however long it runs — is never ended.
 * What the protocol offers, measured rather than assumed:
 *   - The CLI emits `system/init` once per turn, promptly after reading a turn
 *     written to an idle session: 0.87 s after a held-back write, and 12.7 s for
 *     the slowest first turn (docs/spikes/channel-push-stream-json.md,
 *     2026-08-04). Re-probed 2026-09-15 on claude 2.1.272 (Windows, isolated
 *     empty config dir): +0.43 s for turn 1, +0.02 s for turn 2.
 *   - A child that has not read a turn emits no turn envelope on stdout; 2.1.333+ `keep_alive`
 *     lines (changelog only, unmeasured) prove only liveness (`isLivenessOnlyEnvelope`, #2679).
 * Not measured: `init` latency for a large `--resume` conversation, and
 * whether `init` is emitted for a turn written while another is still running.
 * The second is why such a write is never receipt-checked: `sendTurn` checks a
 * write only when every earlier turn on the spawn has had its `result`. It
 * counts turns rather than flagging one, because the latch-expiry flush can
 * leave two outstanding, and the first `result` must not re-arm the check while
 * the flushed turn may still be running a silent tool call.
 *
 * The value is policy, not measurement: about 14x the slowest first turn seen.
 */
export const TURN_RECEIPT_MS = 180_000;
/** Handed to the stdin-gone handler by a receipt timeout, which ignores it. */
export const RECEIPT_TIMEOUT: NodeJS.ErrnoException = Object.assign(new Error("no turn receipt"), {
  code: "ETURNRECEIPT",
});

export const SESSION_FILE_NAME = "launcher-session.json";
/** How long a resumed spawn must run before its session is considered
 * confirmed successful. If it exits non-zero before this threshold, the saved
 * session is cleared so the next spawn starts fresh. Must be strictly greater
 * than the longest observed `claude --resume <id>` probe time (~6 s on a slow
 * machine) — the old 5 s grace window was shorter than that probe, causing
 * the stale session to never be cleared (issue #1169). */
export const RESUME_CONFIRM_MS = 30_000;
/**
 * The longest a resumed, unconfirmed exit's verdict waits for the child's
 * stdout and stderr to end (#2358 S2). Node may emit `exit` before the last
 * stream data is read, and a doomed `--resume` writes its "No conversation
 * found" message and exits at once, so judging on `exit` alone would miss it.
 * Bounded because a pipe can stay open past the exit (a grandchild holding
 * it), and the restart must not wait on that. In practice both streams end
 * within milliseconds of the exit.
 */
export const EXIT_STREAM_DRAIN_MS = 1_000;
export const RESTART_BACKOFFS_MS: readonly number[] = [1_000, 5_000, 30_000];

/** How long after a delivery kill (#1867/#1868) the status keeps reading
 * "restarting" while it waits for the exit that schedules the restart. Matches
 * `stopInternal`'s SIGTERM grace. Bounded so a stuck or SIGKILLed reaper, or
 * a failed wait on its exit, cannot hold the pill on "Restarting Claude…"
 * forever with no button (#2180). */
export const DELIVERY_KILL_EXIT_GRACE_MS = 6_000;
/** Circuit breaker: if Claude crashes this many times within
 * CIRCUIT_BREAKER_WINDOW_MS, the supervisor gives up and surfaces via status.
 * Avoids unbounded restart-loop spam from a permanently-broken Claude binary. */
export const CIRCUIT_BREAKER_MAX_ATTEMPTS = 10;
export const CIRCUIT_BREAKER_WINDOW_MS = 5 * 60_000;
/** Errno codes a crash restart's `integrations.json` read retries on (#2125):
 * the ones a scanner, a sync client or a briefly exhausted descriptor table
 * produce and then release. On Windows a file another process holds open
 * shows up as EBUSY or EPERM; EACCES is kept for access-denied cases that
 * clear once the other process lets go. On POSIX, EPERM and EACCES are
 * usually permanent, so they loop, usually until the breaker trips; each
 * retry's log line carries the error. Anything else stays down for the
 * user's Restart, which shows the error. */
export const TRANSIENT_READ_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "EACCES",
  "EBUSY",
  "EAGAIN",
  "EMFILE",
  "ENFILE",
]);
/** The stops a plain Start would only repeat (`launcherFacts`). */
export const START_CANNOT_HELP: ReadonlySet<LauncherErrorCode> = new Set([
  "needs-login",
  "unlicensed",
  "cli-unusable",
  "binary-not-found",
  "account-changed",
  "start-refused",
]);
/** The only text `reportDeliveryTrip` is ever handed: no path, id, count or
 * content, so the opt-in report carries nothing about the user (#1868). */
export const DELIVERY_TRIP_REPORT = "launcher: wake delivery failed on consecutive sessions";
/** RFC-4122 v4-shape UUID, accepted for `--session-id` / `--resume`.
 * Defense-in-depth: even though `launcher-session.json` is mode 0o600,
 * an attacker-controlled value flowing into `--resume` could hijack
 * Claude's loaded conversation state. Reject anything not UUID-shaped. */
export const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
