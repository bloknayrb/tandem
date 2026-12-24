import { BYO_MODELS_ENABLED } from "../../shared/constants";
import { effectiveLocalRun } from "../../shared/local-run";
import { type ChatMessage, isChatNoticeRow } from "../../shared/types";
import { LOCAL_RUN_UNJUDGED_MAX_MS } from "../panels/chat-pickup";

/**
 * How far a Claude-side chat row is, for the reply notification and the unread
 * count (#2499). The local model's row is in the chat from its first words, so
 * its arrival is not the reply's arrival: the run's state on the user's message
 * (`localRun`, written after the final text) says when the reply is complete.
 *
 * - `running`: still being written. Neither announced, seen nor unread yet.
 * - `silent`: it will never be finished (Tandem restarted mid-run, or the user
 *   sent a newer message over it), so there is no reply to announce.
 * - `done`: everything else, and every row the local model did not write.
 */
export type ReplyPhase = "running" | "silent" | "done";

/** Rows not in the map are `done`. */
export function unfinishedReplies(
  messages: readonly ChatMessage[],
  runGeneration: string | null,
  now: number,
): ReadonlyMap<string, Exclude<ReplyPhase, "done">> {
  const phases = new Map<string, Exclude<ReplyPhase, "done">>();
  if (!BYO_MODELS_ENABLED) return phases;
  const asked = new Map<string, ChatMessage>();
  let newestAsked = Number.NEGATIVE_INFINITY;
  for (const message of messages) {
    if (message.author !== "user") continue;
    newestAsked = Math.max(newestAsked, message.timestamp);
    if (message.localRun !== undefined) asked.set(message.id, message);
  }
  for (const message of messages) {
    if (message.author !== "claude" || message.agentIdentity === undefined) continue;
    if (isChatNoticeRow(message)) continue;
    const question = message.replyTo === undefined ? undefined : asked.get(message.replyTo);
    if (question === undefined) continue;
    const run = effectiveLocalRun(question.localRun, runGeneration);
    if (run?.status === "running") {
      // Without the server's run id a `running` left by a dead server cannot be
      // told from a live one; past the pickup row's own bound it is not live.
      const unjudgedTooLong =
        runGeneration === null && now - question.timestamp > LOCAL_RUN_UNJUDGED_MAX_MS;
      phases.set(message.id, unjudgedTooLong ? "silent" : "running");
    } else if (
      run?.reason === "interrupted" ||
      (run?.reason === "aborted" && newestAsked > question.timestamp)
    ) {
      phases.set(message.id, "silent");
    }
  }
  return phases;
}
