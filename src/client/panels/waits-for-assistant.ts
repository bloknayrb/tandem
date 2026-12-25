import { BYO_MODELS_ENABLED } from "../../shared/constants";
import { isHeldInSoloMarker, isInProgressMarker } from "../../shared/sanitize";
import type { Annotation, AnnotationReply } from "../../shared/types";

/**
 * Whether a comment is waiting for the connected assistant because chat is set
 * to the local model (#2461): the card's "Waiting" pill.
 *
 * Tandem hands comments over again at the switch back, so the pill's life is
 * the local period's. It covers what the user gave the assistant DURING the
 * period, by writing, editing or sending on a note; a comment from before it
 * may already have been read, which the record does not say, so it gets none.
 */
export function waitsForAssistant(
  annotation: Annotation,
  replies: readonly AnnotationReply[],
  /** When chat was set to the local model, or null while it is not. */
  localSince: number | null,
  /** The licence refuses the AI: nothing is waiting for one. */
  aiDisabled: boolean,
): boolean {
  if (!BYO_MODELS_ENABLED || localSince === null || aiDisabled) return false;
  if (annotation.author !== "user" || annotation.type !== "comment") return false;
  if (annotation.status !== "pending" || annotation.audience !== "outbound") return false;
  // The Held pill already says why, and Solo is the nearer reason.
  if (isHeldInSoloMarker(annotation.heldInSolo)) return false;
  const given = Math.max(
    annotation.timestamp,
    annotation.editedAt ?? 0,
    // A sent-on note keeps the timestamp it was written with.
    annotation.promotedAt ?? 0,
  );
  if (given < localSince) return false;
  return !replies.some(
    (reply) =>
      reply.author === "claude" &&
      reply.agentIdentity === undefined &&
      !isInProgressMarker(reply.inProgress) &&
      reply.timestamp >= given,
  );
}
