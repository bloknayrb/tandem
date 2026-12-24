import type { RangeValidation } from "../../shared/positions/index.js";
import type { FlatOffset } from "../../shared/types.js";
import { noClaim, rangeDecidedByArguments } from "./owned-op.js";
import { type McpToolResult, mcpError } from "./response.js";

/** `tandem_edit`'s answer to a range `validateRange` refused. */
export function editRangeRefusal(
  v: Extract<RangeValidation, { ok: false }>,
  from: FlatOffset,
): McpToolResult {
  if (v.code === "RANGE_GONE") {
    return mcpError("RANGE_GONE", "Target text no longer exists in the document.");
  }
  if (v.code === "RANGE_MOVED") {
    return mcpError("RANGE_MOVED", "Target text has moved. Use resolvedFrom/resolvedTo to retry.", {
      resolvedFrom: v.resolvedFrom,
      resolvedTo: v.resolvedTo,
    });
  }
  if (v.code === "HEADING_OVERLAP") {
    // `tandem_edit`'s OWN message, not `rangeFailureToError`'s — that one serves
    // `tandem_comment`, whose plain arm keeps the endpoint-only rule, and must stay
    // as it is. Since #1766 this range may overlap a heading in its INTERIOR, where
    // "target the text content only" is unfollowable: there is no sub-range of the
    // caller's span that both clears the prefix and covers what they asked to
    // replace. The split is the only real remedy, so the message names it.
    return mcpError(
      "INVALID_RANGE",
      'Edit range overlaps with heading markup (e.g., "## "). Target the text content only, ' +
        "or split the edit at the heading boundary and issue one call per block. " +
        "Use tandem_resolveRange to find the text position.",
    );
  }
  const refused = mcpError("INVALID_RANGE", v.message, { reason: v.reason });
  return rangeDecidedByArguments(v.reason, from) ? noClaim(refused) : refused;
}
