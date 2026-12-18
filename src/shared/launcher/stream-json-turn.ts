/**
 * The `stream-json` user-turn envelope the launcher supervisor writes to the
 * Claude CLI's stdin. Split out of `contract.ts` (#2627) so that file stays
 * under its size ceiling; the prompts the envelope carries stay there.
 */

/** One `stream-json` user turn as the Claude CLI accepts it on stdin.
 *
 * `isSynthetic: true` (#2627) marks the text as Tandem's, not the user's. Every
 * turn the supervisor writes is Tandem-authored: the bootstrap, the greeting and
 * each wake, including the latch-expiry flush written while a turn is still open.
 * Claude Code 2.1.332 counts a `-p` mid-turn message as the user's where feature
 * flags are not fetched (Bedrock, Vertex, Foundry, telemetry off) unless it is
 * marked. The field sits at the TOP level, beside `message`, as on the Agent
 * SDK's `SDKUserMessage` (where it has been declared since SDK 0.1.0). Measured
 * on 2.1.352 (`docs/spikes/channel-push-stream-json.md`): a marked line is
 * accepted, starts a turn, gets its own `result` mid-turn exactly as an unmarked
 * one does, and its text reaches the model prefixed with
 * `[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]`. */
export interface StreamJsonUserTurn {
  type: "user";
  message: {
    role: "user";
    content: Array<{ type: "text"; text: string }>;
  };
  isSynthetic: true;
}

/** Build a `stream-json` user-turn envelope. Single definition so the writer
 * (`supervisor.ts`) and the harness that asserts on the received bytes can
 * never drift apart. */
export function buildUserTurn(text: string): StreamJsonUserTurn {
  return {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    isSynthetic: true,
  };
}

/** Serialized form written to the CLI's stdin — one JSON object, newline
 * terminated. The newline is the frame delimiter, not cosmetic. */
export function serializeUserTurn(text: string): string {
  return `${JSON.stringify(buildUserTurn(text))}\n`;
}
