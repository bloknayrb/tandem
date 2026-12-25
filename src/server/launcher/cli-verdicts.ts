/**
 * What a `result` envelope, or a stderr line, from the launched Claude Code
 * says about the session itself: a refused start (#2339), a sign-in that is
 * not the one the conversation began with (#2727), and tool calls its safety
 * check never judged (#2387, #2678).
 *
 * Pure, and total over the child's untyped JSON: every field is type-checked,
 * because a throw from the supervisor's stdout handler reaches the process's
 * fatal-error handler. Measurements: `docs/spikes/launcher-cli-refusals.md`.
 */

import type { ActionsUnchecked, StartRefusal } from "../../shared/launcher/contract.js";
import type { StreamEnvelope } from "../../shared/launcher/stream-envelope.js";
import { sanitizeForLog } from "../log-sanitize.js";

/** The marker Claude Code puts in the error text of an unchecked turn. */
const UNCHECKED_ERROR_MARKER = "[auto_mode_unchecked]";

/** How many refused tool names one log line lists. */
const MAX_LOGGED_DENIALS = 5;

/** `auto_mode_unchecked` of one denial, or null. */
function uncheckedCauseOf(denial: unknown): string | null {
  if (denial === null || typeof denial !== "object") return null;
  const cause = (denial as { auto_mode_unchecked?: unknown }).auto_mode_unchecked;
  return typeof cause === "string" && cause !== "" ? cause : null;
}

/**
 * Did Claude Code refuse a tool call because its automatic safety check never
 * judged it? `no-check`: this session has no check at all (telemetry or
 * feature flags off, or a gateway that drops the check), so it holds until
 * Claude Code starts again. `no-verdict`: the check gave no answer this time.
 * A cause this build does not know reads as `no-verdict`, the one that clears
 * by itself.
 */
export function uncheckedActionsOf(denials: unknown): ActionsUnchecked | null {
  if (!Array.isArray(denials)) return null;
  let found: ActionsUnchecked | null = null;
  for (const denial of denials) {
    const cause = uncheckedCauseOf(denial);
    if (cause === "no_check_in_session") return "no-check";
    if (cause !== null) found = "no-verdict";
  }
  return found;
}

/**
 * Did this turn fail? Either signal counts, `is_error` or an `error*` subtype,
 * except for a turn that ran to its end with some actions unchecked: Claude
 * Code marks that `is_error: true` although Claude spoke and the session is
 * healthy, so reading it as a failure would greet again on every start and
 * search Claude's own reply for error texts.
 */
export function turnErrored(parsed: StreamEnvelope): boolean {
  if (typeof parsed.subtype === "string" && parsed.subtype.startsWith("error")) return true;
  if (parsed.is_error !== true) return false;
  const finishedUnchecked =
    parsed.subtype === "success" &&
    parsed.terminal_reason === "completed" &&
    (parsed.api_error_status === undefined || parsed.api_error_status === null) &&
    uncheckedActionsOf(parsed.permission_denials) !== null;
  return !finishedUnchecked;
}

/** The reason Claude Code gives when a `--resume` names no conversation it can
 * load. The one refusal that says the saved conversation is of no use. */
export const RESUME_TARGET_NOT_FOUND = "resume_target_not_found";

/**
 * The reason a result says Claude Code refused to START, or null. Present only
 * because `launchedClaudeEnv` sets `CLAUDE_CODE_STARTUP_FAILURE_RESULTS=1`, and only
 * from Claude Code 2.1.274. A reason that is not a plain identifier is still a
 * refusal, but its text is not repeated.
 */
export function startRefusalReasonOf(parsed: StreamEnvelope): string | null {
  const reason = parsed.startup_failure_reason;
  if (typeof reason !== "string" || reason === "" || !turnErrored(parsed)) return null;
  return /^[a-z0-9_]{1,64}$/.test(reason) ? reason : "unrecognized";
}

/** Claude Code's documented reasons, grouped by what the user can do. A reason
 * missing here reads as `other`, whose advice is to run `claude` and look. */
const START_REFUSAL_GROUPS: Readonly<Record<string, StartRefusal>> = {
  cli_version_too_old: "update",
  gateway_signin_required: "sign-in",
  org_config_refused: "sign-in",
  org_signin_ended: "sign-in",
  consumer_terms_review_in_terminal: "sign-in",
  consumer_terms_accept_on_web: "sign-in",
  config_file_invalid: "config",
  proxy_invalid: "config",
  org_pin_api_key_conflict: "organization",
  provider_not_allowed: "organization",
  org_verify_failed: "organization",
  org_pin_mismatch: "organization",
  managed_settings_invalid: "organization",
  remote_settings_required_unavailable: "organization",
  gateway_access_denied: "organization",
  org_config_required_unavailable: "organization",
  sideload_flags_disabled: "organization",
  sandbox_required_unavailable: "organization",
  session_held_by_background: "held",
  worktree_resume_refused: "held",
  worktree_unverified: "held",
};

export function startRefusalGroup(reason: string): StartRefusal {
  return Object.hasOwn(START_REFUSAL_GROUPS, reason) ? START_REFUSAL_GROUPS[reason] : "other";
}

/**
 * One of `phrases` (regex source) at the start of a CLI message: leading
 * whitespace and SGR colour codes, then at most one label — a single word and a
 * colon (`Error:`) or a short bracketed tag (`[error]`) — then the phrase. A
 * single word, so a quoting sentence ("The log says: No conversation…") is not
 * a label.
 */
export function cliPhraseAtStart(...phrases: string[]): RegExp {
  const gap = "(?:\\s|\\u001b\\[[0-9;]*m)*";
  const label = `(?:(?:[\\w-]{1,16}:|\\[[^\\]\\n]{1,16}\\])${gap})?`;
  return new RegExp(`^${gap}${label}(?:${phrases.join("|")})`, "i");
}

const ACCOUNT_CHANGED_AT_START = cliPhraseAtStart(
  "this session was started with\\b",
  "this session belongs to another account\\b",
  "nothing was sent: this session can.t continue on your current sign-in\\b",
);

/**
 * Does this text say the conversation belongs to another sign-in than the one
 * Claude Code uses now, so it sent nothing (#2727)?
 *
 * NOT SEEN PRINTED: the stop was still rolling out on 2026-12-24 and could not
 * be produced, so these texts are Claude Code's documentation and its program
 * file. Hence the second arm: any mention of the flag that carries on, unless
 * it is an older Claude Code rejecting that flag, or this start was passed it
 * (`carryingOn`) and may be talking about that. Callers ask only about a
 * resuming spawn that has not finished a turn, and only an errored result or a
 * stderr line followed by a failed exit. A false match costs the user one question, never a
 * conversation; a miss leaves the old behaviour.
 */
export function saysAccountChanged(text: string, carryingOn = false): boolean {
  if (ACCOUNT_CHANGED_AT_START.test(text)) return true;
  return !carryingOn && text.includes(ALLOW_ACCOUNT_SWITCH_FLAG) && !/unknown option/i.test(text);
}

/** Lets a resume go on under another sign-in (Claude Code 2.1.341). */
export const ALLOW_ACCOUNT_SWITCH_FLAG = "--allow-account-switch";

/** `saysAccountChanged` over an errored result's texts. */
export function resultSaysAccountChanged(parsed: StreamEnvelope, carryingOn = false): boolean {
  if (!turnErrored(parsed)) return false;
  return errorTexts(parsed).some((text) => saysAccountChanged(text, carryingOn));
}

/** An envelope's `errors` entries and `result`, strings only. */
export function errorTexts(parsed: StreamEnvelope): string[] {
  const errors: unknown[] = Array.isArray(parsed.errors) ? parsed.errors : [];
  return [...errors, parsed.result].filter((t): t is string => typeof t === "string");
}

/** The `Output error` text for an errored envelope, or null when there is none
 * left to log: the unchecked-actions entry is left out, because
 * `describePermissionDenials` has already said it in full. */
export function describeOutputErrors(parsed: StreamEnvelope): string | null {
  if (!parsed.is_error || !Array.isArray(parsed.errors)) return null;
  const texts = (parsed.errors as unknown[])
    .filter((e): e is string => typeof e === "string" && !e.includes(UNCHECKED_ERROR_MARKER))
    .map((e) => sanitizeForLog(e));
  return texts.length > 0 ? texts.join("; ") : null;
}

function toolNames(denials: readonly unknown[]): string {
  const names = denials.slice(0, MAX_LOGGED_DENIALS).map((entry) => {
    const name =
      entry !== null && typeof entry === "object"
        ? (entry as { tool_name?: unknown }).tool_name
        : undefined;
    return typeof name === "string" ? sanitizeForLog(name) : "(unnamed)";
  });
  const more = denials.length > names.length ? ` and ${denials.length - names.length} more` : "";
  return `${names.join(", ")}${more}`;
}

/**
 * One stderr line for a `result` envelope's `permission_denials` (#2286), or
 * null when there is nothing to say.
 *
 * Only each denial's `tool_name` and `auto_mode_unchecked` are read. NEVER
 * `tool_input`: it can hold document text, a path, or a chat message, and
 * stderr lands in `tandem.log`.
 */
export function describePermissionDenials(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const unchecked = value.filter((d) => uncheckedCauseOf(d) !== null);
  const refused = value.filter((d) => uncheckedCauseOf(d) === null);
  const lines: string[] = [];
  if (refused.length > 0) {
    lines.push(
      `Claude Code refused ${refused.length} tool call(s) in this turn for want of permission: ${toolNames(refused)}. A launched session has no one to approve a prompt (ADR-047 §4).`,
    );
  }
  if (unchecked.length > 0) {
    const why =
      uncheckedActionsOf(unchecked) === "no-check"
        ? "this session has no safety check, because telemetry or feature flags are off or a gateway does not pass the check on"
        : "the check gave no answer";
    lines.push(
      `Claude Code could not safety-check ${unchecked.length} tool call(s) in this turn, so they did not run: ${toolNames(unchecked)}. Cause: ${why}. See "Claude can comment but not edit" in docs/troubleshooting.md.`,
    );
  }
  return lines.join(" ");
}
