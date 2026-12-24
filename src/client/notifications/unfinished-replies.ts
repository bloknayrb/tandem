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
 *   sent a newer message over it), so there is no reply to announce or count.
 * - `done`: everything else, and every row the local model did not write.
 */
export type ReplyPhase = "running" | "silent" | "done";

type Unfinished = Exclude<ReplyPhase, "done">;

/** Rows not in the map are `done`. */
export function unfinishedReplies(
  messages: readonly ChatMessage[],
  runGeneration: string | null,
  now: number,
): ReadonlyMap<string, Unfinished> {
  const phases = new Map<string, Unfinished>();
  if (!BYO_MODELS_ENABLED) return phases;
  const asked = new Map<string, ChatMessage>();
  let newestAsked = Number.NEGATIVE_INFINITY;
  for (const message of messages) {
    if (message.author !== "user") continue;
    newestAsked = Math.max(newestAsked, message.timestamp);
    asked.set(message.id, message);
  }
  for (const message of messages) {
    if (!isLocalModelReply(message)) continue;
    const question = asked.get(message.replyTo ?? "");
    if (question === undefined) continue;
    const phase = runPhase(question, runGeneration, now, newestAsked);
    if (phase !== "done") phases.set(message.id, phase);
  }
  return phases;
}

const isLocalModelReply = (message: ChatMessage): boolean =>
  message.author === "claude" && message.agentIdentity !== undefined && !isChatNoticeRow(message);

function runPhase(
  question: ChatMessage,
  runGeneration: string | null,
  now: number,
  newestAsked: number,
): ReplyPhase {
  const run = effectiveLocalRun(question.localRun, runGeneration);
  if (run?.status === "running") {
    // Without the server's run id a `running` left by a dead server cannot be
    // told from a live one; past the pickup row's own bound it is not live.
    const unjudgedTooLong =
      runGeneration === null && now - question.timestamp > LOCAL_RUN_UNJUDGED_MAX_MS;
    return unjudgedTooLong ? "silent" : "running";
  }
  if (run?.reason === "interrupted") return "silent";
  return run?.reason === "aborted" && newestAsked > question.timestamp ? "silent" : "done";
}
