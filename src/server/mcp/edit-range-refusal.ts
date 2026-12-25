import type { RangeValidation } from "../../shared/positions/index.js";
import { type McpToolResult, mcpError } from "./response.js";

/** `tandem_edit`'s answer for a range `validateRange` refused. */
export function editRangeRefusal(v: Extract<RangeValidation, { ok: false }>): McpToolResult {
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
    // `tandem_edit`'s OWN message, not `rangeFailureToError`'s: that one serves `tandem_comment`,
    // whose plain arm keeps the endpoint-only rule. Since #1766 this range may overlap a heading
    // in its INTERIOR, where "target the text content only" is unfollowable: no sub-range both
    // clears the prefix and covers what they asked to replace. The split is the only remedy.
    return mcpError(
      "INVALID_RANGE",
      'Edit range overlaps with heading markup (e.g., "## "). Target the text content only, ' +
        "or split the edit at the heading boundary and issue one call per block. " +
        "Use tandem_resolveRange to find the text position.",
    );
  }
  return mcpError("INVALID_RANGE", v.message, { reason: v.reason });
}

/**
 * `tandem_edit` over two blocks where either end is nested. The top-level
 * algorithm is keyed on `fragment.delete` indices and cannot express "delete the
 * middle items of this list", so refuse rather than corrupt, and name both retry
 * ranges so the caller's next call is mechanical.
 *
 * NB: the caller tests `isTopLevel` on BOTH ends plus `sameTextblock`, never
 * top-level-index equality. Two different list items share a top-level index, so
 * an index test reads a cross-item range as same-block and edits with offsets
 * measured against two different elements.
 */
export function nestedRangeRefusal(
  from: number,
  to: number,
  startEnd: number,
  endStart: number,
): McpToolResult {
  return mcpError(
    "INVALID_RANGE",
    `Range [${from}, ${to}] spans two blocks and at least one is nested (inside a list, ` +
      `blockquote or table). tandem_edit replaces text within a single block. Edit them ` +
      `separately — the first ends at ${startEnd}, the second starts at ${endStart} — or ` +
      `use tandem_appendContent for new block structure.`,
  );
}
