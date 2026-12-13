/**
 * True for a stream-json envelope that proves only that the child process is
 * alive, not that it has read a turn (#2679).
 *
 * Claude Code 2.1.333's changelog says "stream-json adds `keep_alive` lines".
 * Neither their shape nor when they are printed (idle, mid-turn, only while
 * background work runs) has been measured, so both plausible shapes are
 * matched: a top-level `{"type":"keep_alive"}` and a
 * `{"type":"system","subtype":"keep_alive"}`. If such a line counted as
 * receipt, a child that is alive but not reading its stdin would keep clearing
 * the supervisor's #1867 receipt timer and never be ended.
 *
 * A denylist on purpose: every envelope this does not name still counts as
 * receipt, so an envelope type a future CLI adds fails soft to the wake latch
 * rather than into a kill loop. `system/init` is a receipt and must never
 * match here.
 *
 * The flags that produce these envelopes are `CLAUDE_STREAM_JSON_FLAGS` in
 * `./contract.ts`.
 */
export function isLivenessOnlyEnvelope(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null) return false;
  const { type, subtype } = parsed as { type?: unknown; subtype?: unknown };
  return type === "keep_alive" || (type === "system" && subtype === "keep_alive");
}
