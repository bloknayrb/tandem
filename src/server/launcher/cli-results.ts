/** Reading what the Claude CLI said or how it exited. Pure functions. */
import { cliPhraseAtStart } from "./cli-verdicts.js";
import { samePath } from "./safe-cwd.js";

/**
 * The `result` text a Claude Code that has never signed in answers EVERY turn
 * with (#1780). Measured 2026-09-15 against claude 2.1.272 on Windows 11, with
 * HOME, USERPROFILE, APPDATA, LOCALAPPDATA and CLAUDE_CONFIG_DIR pointed at an
 * empty temp dir, the stream-json flags, and stdin held open (fields elided):
 *
 *   {"type":"system","subtype":"init",...}
 *   {"type":"assistant",...}
 *   {"type":"result","subtype":"success","is_error":true,
 *    "result":"Not logged in · Please run /login","terminal_reason":"api_error",...}
 *
 * A second turn got the identical three envelopes. stderr stayed empty, and the
 * process exited (code 1) only once stdin was closed. So this is not a crash:
 * under the supervisor the CLI stays running and each wake earns another
 * refusal, which is why it is classified here and not in the exit handler.
 *
 * Anchored and case-sensitive, so a tool's own "you are not logged in" inside a
 * normal answer cannot match. An EXPIRED login was not measured; if it answers
 * differently this does not match, which fails soft to the old behaviour.
 */
const NOT_SIGNED_IN_RESULT = /^Not logged in\b/;

/** The one HTTP status an `api_error_status` reports for a credential that
 * is not valid: 401 (Bryan, 2026-11-27, "401 only signs out (Recommended)"). */
const AUTH_FAILURE_STATUS = 401;
/** The status of a valid credential refused access (Bryan, 2026-11-27): an
 * access error, surfaced, never a sign-out (`accessErrorOf`). */
const ACCESS_DENIED_STATUS = 403;

/**
 * Which sign-in failure, if any, a `result` envelope reports (#1780; smoke S3
 * on #2358, Bryan's "Treat it like signed out (Recommended)", 2026-11-26,
 * narrowed by his "401 only signs out (Recommended)", 2026-11-27). Both end
 * presence the same way; only the log line differs.
 *
 * - `not-signed-in`: the never-signed-in refusal, `NOT_SIGNED_IN_RESULT`.
 * - `auth-refused`: any other `is_error` result whose `api_error_status` is
 *   401 (S3 measured an invalid API key on Windows, Claude Code 2.1.332:
 *   `{"type":"result","subtype":"success","is_error":true,"result":
 *   "Invalid API key · Fix external API key","terminal_reason":"api_error",
 *   "api_error_status":401}`). Keyed on the status, not the text, so an expired
 *   or revoked credential worded differently still matches. A 403 is NOT a
 *   sign-in failure: the credential was accepted and the request refused
 *   (an organization or permission rule), so signing in again cannot fix it;
 *   `accessErrorOf` reports it instead. Any other API error, a 529 overload
 *   or a 500 among them, does not match either: the next turn may succeed.
 *
 * `is_error` must be exactly `true`: a successful answer that quotes either
 * never matches. The envelope is the child's untyped JSON, so every field is
 * type-checked before use.
 */
export function signInFailureOf(parsed: {
  is_error?: unknown;
  result?: unknown;
  api_error_status?: unknown;
}): "not-signed-in" | "auth-refused" | null {
  if (parsed.is_error !== true) return null;
  if (typeof parsed.result === "string" && NOT_SIGNED_IN_RESULT.test(parsed.result)) {
    return "not-signed-in";
  }
  if (parsed.api_error_status === AUTH_FAILURE_STATUS) return "auth-refused";
  return null;
}

/** The longest result text an access error's log line carries. */
export const ACCESS_ERROR_TEXT_MAX = 200;

/**
 * An access error (Bryan, 2026-11-27, "401 only signs out (Recommended)"):
 * an `is_error` result whose `api_error_status` is 403, answered with its
 * result text made safe to log, or `null` for any other envelope. Tandem's
 * Claude keeps running — no trip, no breaker, no sign-in remedy — and the
 * status shows `accessDenied` until a turn succeeds or the next spawn.
 *
 * The text is Claude Code's, so it is treated as untrusted: control and
 * bidi-formatting characters become spaces, anything shaped like a key (`sk-…`, or 24 or more
 * key characters in a row) becomes `[redacted]` BEFORE the cut, so a key
 * never survives partly, and it is cut to {@link ACCESS_ERROR_TEXT_MAX}.
 */
export function accessErrorOf(parsed: {
  is_error?: unknown;
  result?: unknown;
  api_error_status?: unknown;
}): string | null {
  if (parsed.is_error !== true || parsed.api_error_status !== ACCESS_DENIED_STATUS) return null;
  if (typeof parsed.result !== "string") return "(no message)";
  const text = parsed.result
    // Bidi marks, overrides and isolates too (U+200E/F, U+202A-E,
    // U+2066-9): they would let the untrusted text reorder how the rest of
    // the log line reads.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/\bsk-[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return "(no message)";
  if (text.length <= ACCESS_ERROR_TEXT_MAX) return text;
  // Never end on half a surrogate pair: a lone high surrogate is not text.
  const cut = text.slice(0, ACCESS_ERROR_TEXT_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  return `${last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut}…`;
}

/**
 * Did Claude say it has no conversation under `sessionId`? This is the CLI's
 * own verdict that a `--resume` is doomed, and the only exit evidence that
 * tells a doomed resume from a kill on Windows, where both exit 1 (a
 * `taskkill`'d Claude relays as 1; measured on Windows 11, Claude Code
 * 2.1.332, #2358 smoke row S2). No exit code is such evidence, which is why
 * `shouldClearSession` keeps every other unexplained exit once.
 *
 * The text, as measured: `No conversation found with session ID: <id>` — on
 * stderr in text mode (2.1.143, docs/spikes/cli-session-resume-spike.md) and,
 * under the launcher's stream-json flags, as an entry of the `result`
 * envelope's `errors` (2.1.332, logged as `[Claude] Output error: …`). The
 * spawn checks both streams.
 *
 * The match is loose where wording drift is cheap and strict where a false
 * match is not:
 *   - case-insensitive, so a change of capitals does not defeat it;
 *   - anchored at the start of the text, after leading colour codes and at
 *     most one one-word label (`Error: `, `[error] `); both measured forms
 *     start with the phrase itself. Not anywhere in it: an errored envelope's `result` can carry a
 *     quoted log line ("I saw: [Claude] Output error: No conversation…"), and
 *     that is not Claude's verdict on this spawn;
 *   - THIS spawn's session id must follow the phrase directly (after an
 *     optional colon, whitespace and opening quote), so only a verdict about
 *     the conversation being resumed can clear it. Not merely somewhere in the
 *     line: stderr also carries what Claude's MCP children print, and a line
 *     naming another id with ours later in it is not about ours.
 * A false match loses a live conversation; a miss costs one retry. If Claude
 * Code rewords or re-prefixes the message, this stops matching and a doomed
 * resume's exit reads as unexplained: kept once, then cleared on the second
 * consecutive one (`shouldClearSession`). That fails safe, at the price of one
 * doomed retry and its backoff.
 */
export function saysNoConversation(text: string, sessionId: string): boolean {
  const phrase = NO_CONVERSATION_AT_START.exec(text);
  if (phrase === null) return false;
  const named = text.slice(phrase[0].length).replace(/^\s*:?\s*["'`]?/, "");
  return named.toLowerCase().startsWith(sessionId.toLowerCase());
}
const NO_CONVERSATION_AT_START = cliPhraseAtStart("no conversation found with session id");

/**
 * Pure decision: should the saved session be cleared after a spawn exits?
 * Exported for unit testing. Never, unless the spawn was a resume (`resuming`)
 * that exited non-zero before running long enough to count as resumed
 * (`resumeConfirmed`). Then, by exit shape:
 *   - `code === null` (the reaper itself died by a signal: `stopInternal`'s
 *     SIGKILL escalation, every `kill()` on Windows, where Node's
 *     `TerminateProcess` reports `code = null`): keep.
 *   - Claude said it has no such conversation (`noConversationFound`, see
 *     `saysNoConversation`): clear at once, whatever the code. That is the
 *     doomed `--resume` this gate exists for, and the message is the CLI's
 *     own word on it, so even an exit we caused cannot make it wrong.
 *   - an intentional kill of ours that ended the way our kill ends
 *     (`isOurKillExit`: `commandedKill` AND the code is our SIGTERM's 143 or
 *     its escalation's 137): keep, every time, without spending the retry
 *     below. Our own kill says nothing about whether the conversation
 *     exists, and it is never an automatic loop: each one is a Restart,
 *     relaunch, stop, Off, idle stop or the sign-in kill. Any other code under
 *     a kill of ours is Claude's own exit, which the kill merely raced (a
 *     doomed exit 1 landing as the user clicks Restart), and falls through.
 *   - any other non-zero exit: keep ONCE, so a one-off death resumes the same
 *     conversation; clear when an earlier resume of the same session id already
 *     died that way (`priorUncommandedDeaths >= 1`). No exit code says the
 *     conversation is missing, so none clears on its own: Linux and macOS relay
 *     Claude's signal death as `128 + signum` (143, 137, 134…;
 *     `reaper/src/linux.rs`, `macos.rs`), and a fault kill follows such a death
 *     rather than causing one; Windows relays a kill as 1 and a native crash as
 *     its NTSTATUS truncated to a byte (0xC0000005 → 5, 0xC0000409 → 9,
 *     0xC00000FD → 253, 0xC0000094 → 148); 1 is also a JS crash and the
 *     reaper's own setup failures, 125 its Linux fork child's
 *     (`CHILD_SETUP_FAILED`: no parent-death signal, or the reaper gone before
 *     exec), and 127 its failed exec of a command resolved moments earlier (a
 *     missing CLI, not a missing conversation). A doomed resume whose message
 *     this build no longer matches, or whose output did not end within
 *     `EXIT_STREAM_DRAIN_MS` of its exit, lands here too. Keeping it
 *     unconditionally loops forever on a session that kills Claude every time
 *     it loads (a V8 abort on a huge transcript, 134) or fails to load for a
 *     reason the message does not name: each death lands inside the confirm
 *     window, so the backoff never resets and the breaker's window never fills.
 */
export function shouldClearSession(opts: {
  /**
   * Claude Code said why it would not start, and it was not a missing
   * conversation (#2339, #2727): a broken config file, a version too old, an
   * organization's rule, another account. That is no evidence against the
   * conversation however often it repeats, so it is always kept.
   */
  startRefused: boolean;
  resuming: boolean;
  code: number | null;
  resumeConfirmed: boolean;
  /**
   * The supervisor ended this reaper ON PURPOSE (`commandKill`: `stopInternal`
   * — Restart, relaunch, stop, Off, idle stop — and the sign-in kill), recorded
   * before the signal is sent and only while the reaper had not yet exited.
   * Deliberately NOT `ChildProcess.killed`: the stdin-gone, delivery-fault and
   * receipt kills also set `killed`, and they fire BECAUSE Claude died — the
   * OOM killer or an outside SIGTERM ends Claude mid-turn, the write fails with
   * EPIPE, the fault kill lands on a reaper already relaying 137 or 143.
   * Counting those as ours would keep a doomed session every time, the loop
   * `priorUncommandedDeaths` bounds.
   */
  commandedKill: boolean;
  /** This spawn's Claude printed the no-conversation message naming its own
   * session id (`saysNoConversation`). */
  noConversationFound: boolean;
  /** Consecutive earlier resumes of this session id that died unconfirmed in a
   * shape kept on the one-retry allowance (`isUncommandedResumeDeath`). */
  priorUncommandedDeaths: number;
}): boolean {
  if (!opts.resuming || opts.resumeConfirmed || opts.code === null || opts.code === 0) {
    return false;
  }
  if (opts.startRefused) return false;
  if (opts.noConversationFound) return true;
  if (isOurKillExit(opts.code, opts.commandedKill)) return false;
  return opts.priorUncommandedDeaths >= 1;
}

/**
 * Did this exit come from an intentional kill of ours? The supervisor sends
 * the reaper SIGTERM only, which it forwards and escalates to SIGKILL after
 * its grace (`reaper/src/relay.rs`, used by `linux.rs` and `macos.rs`, #1994),
 * so our kill relays as 143 or 137 and nothing else on Linux and macOS. (A
 * `null` code — the reaper itself killed, as every kill on Windows is — never
 * reaches here: it is kept outright.)
 * `commandKill` records the kill whenever the reaper has not yet exited, even
 * if Claude already had, so the code is what proves our kill ended it.
 */
function isOurKillExit(code: number | null, commandedKill: boolean): boolean {
  return commandedKill && (code === 128 + 15 || code === 128 + 9);
}

/** The one-retry half of `shouldClearSession`: true when this exit is kept
 * only on that allowance, so the caller counts it — a resumed, unconfirmed,
 * non-zero exit that neither carried the no-conversation message nor came
 * from an intentional kill of ours (`isOurKillExit`). Our own kill never
 * spends the retry. */
export function isUncommandedResumeDeath(opts: {
  startRefused: boolean;
  resuming: boolean;
  code: number | null;
  resumeConfirmed: boolean;
  commandedKill: boolean;
  noConversationFound: boolean;
}): boolean {
  return (
    opts.resuming &&
    !opts.startRefused &&
    !opts.resumeConfirmed &&
    opts.code !== null &&
    opts.code !== 0 &&
    !opts.noConversationFound &&
    !isOurKillExit(opts.code, opts.commandedKill)
  );
}

/**
 * May the saved session be resumed by a spawn planned for `plannedCwd`?
 *
 * **The load-bearing fact: Claude Code scopes conversations to the working
 * directory they were created in.** A session minted in folder A cannot be
 * resumed from folder B — measured against the real CLI (2.1.223, 2026-08-05),
 * where `claude --resume <id>` from another directory printed
 * `No conversation found with session ID` and exited 1.
 *
 * That behavioural contract is what this gate depends on. The mechanism behind
 * it — a per-directory store under `~/.claude/projects/<encoded-cwd>/` —
 * is recorded only to explain WHY, and is deliberately not relied on: nothing
 * in Tandem reads that path, no test pins it, and Claude Code may restructure
 * it in any release without this file noticing.
 *
 * Without the gate, that exit is indistinguishable from a crash, so the
 * launcher would attempt the doomed resume, trip `shouldClearSession` (losing
 * the conversation anyway), and schedule a restart — one wasted spawn and a
 * backoff cycle to reach the fresh session it could have started with. Worse,
 * the whole sequence is invisible: the relaunch route already answered
 * `{ ok: true }`. (That chain holds because `RESUME_CONFIRM_MS` exceeds the
 * CLI's ~6s detection; drop it below and a doomed resume would instead be
 * marked confirmed and the dead session KEPT. See the exit handler.)
 *
 * This is the single place that decides it, so every source of a cwd change —
 * `/relaunch` with a cwd, a Settings working-directory edit, a hand-edited
 * `integrations.json` — is covered by construction rather than one at a time.
 *
 * **An unknown origin is treated as a match.** Files written before `cwd` was
 * recorded carry no origin, and the overwhelmingly common case is that nothing
 * moved. Assuming a mismatch would discard a live conversation on upgrade for
 * everyone; assuming a match preserves it, and costs at most the one doomed
 * resume that is today's unconditional behaviour.
 *
 * The cost is real but bounded, and the bound is worth stating precisely: a
 * legacy file that keeps resuming in the same folder is NEVER upgraded, because
 * `writeSavedSession` only fires when `resuming` is false. So such a user stays
 * on the permissive branch indefinitely — and pays exactly once, on their FIRST
 * relocation, which takes the doomed resume, clears the session, and writes a
 * cwd-carrying record. Every later move is gated properly.
 *
 * `platform` is injectable so both comparison branches run on every CI host —
 * vitest runs on `ubuntu-latest` only, which would otherwise leave the win32
 * branch verified nowhere but a maintainer's laptop. Mirrors `resolveRouteCwd`'s
 * `homeOverride` seam.
 */
export function sessionCwdMatches(
  savedCwd: string | undefined,
  plannedCwd: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (savedCwd === undefined) return true;
  return samePath(savedCwd, plannedCwd, platform);
}
