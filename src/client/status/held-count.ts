import { isHeldInSoloMarker } from "../../shared/sanitize";
import type { Annotation, AnnotationReply } from "../../shared/types";

/**
 * WS-A2: umbrella held-count for the StatusBar signal. Counts every item the
 * AI hasn't seen yet because the user is in Solo — held comments plus held
 * replies ON comments (note/highlight replies never reach the AI, so a held
 * marker there is not "held from the AI" and must not inflate the count).
 * Derived from the persisted `heldInSolo` field, NEVER from live mode, so it
 * matches the per-card "Held" pill and survives a server restart.
 */
export function countHeldInSolo(
  annotations: readonly Annotation[],
  repliesById: ReadonlyMap<string, readonly AnnotationReply[]>,
): number {
  let n = 0;
  for (const a of annotations) {
    if (isHeldInSoloMarker(a.heldInSolo)) n++;
    if (a.type !== "comment") continue;
    for (const r of repliesById.get(a.id) ?? []) if (isHeldInSoloMarker(r.heldInSolo)) n++;
  }
  return n;
}
