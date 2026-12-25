// The Markdown review report behind `tandem_exportAnnotations`, for every format.

import type * as Y from "yjs";
import { clientAttributionLabel } from "../../shared/client-attribution.js";
import type { AnchorVerdict } from "../../shared/positions/index.js";
import type {
  Annotation,
  AnnotationReply,
  AnnotationStatus,
  ReplyAuthor,
} from "../../shared/types.js";
import { replyPrivacyAllows } from "../annotations/projection.js";
import { extractText } from "../mcp/document-model.js";

/**
 * The local-model mark the export's caller derives (#1123 item 31, R1.3):
 * present only on a `claude`-authored record or reply the user's local model
 * wrote, and only once local models are on. The `agentIdentity` stamp is read
 * only to keep an unmarked record from being credited to Claude ({@link aiLabel}).
 */
type LocalModelMark = { byLocalModel?: true };

/**
 * Human-readable author label for the exported Markdown review summary (#438).
 *
 * The durable `author` enum (`"claude"`) is an internal role discriminator, not
 * a display label. An unstamped record reads "Claude", a stamped one by its
 * client's label ("Assistant" for a client Tandem doesn't know, #2455 L1), and
 * one the caller marked `byLocalModel` "Local model" ({@link aiLabel}).
 * Imported comments surface their real reviewer.
 */
function exportAuthorLabel(ann: Annotation & LocalModelMark): string {
  if (ann.author === "user") return "You";
  if (ann.author === "import") return ann.importSource?.author?.trim() || "Imported";
  return aiLabel(ann);
}

/**
 * The byline of an AI-written record. A record stamped `agentIdentity` that the
 * caller did not mark (local models off) was still not written by Claude, so it
 * reads "Assistant"; the stamp's free-text display name is never printed.
 */
function aiLabel(rec: (Annotation | AnnotationReply) & LocalModelMark): string {
  if (rec.byLocalModel === true) return LOCAL_MODEL_LABEL;
  if (rec.agentIdentity !== undefined) return UNNAMED_AI_LABEL;
  return clientAttributionLabel(rec.clientAttribution) ?? REPLY_AUTHOR_LABEL.claude;
}

/** The fixed byline for a record or reply marked `byLocalModel`. */
const LOCAL_MODEL_LABEL = "Local model";

/** The byline for an AI that is known not to be Claude, and nothing more. */
const UNNAMED_AI_LABEL = "Assistant";

/**
 * An annotation as the markdown export receives it: the record plus, when the
 * caller attached them, the replies it may show (#2113), each with the
 * caller's local-model mark when it set one.
 */
export type ExportAnnotation = Annotation &
  LocalModelMark & {
    replies?: readonly (AnnotationReply & LocalModelMark)[];
    anchor?: AnchorVerdict;
  };

/** The `Anchor:` line for an untrustworthy anchor (#1823); "may" because degraded is not always wrong. */
const ANCHOR_LABEL: Record<AnchorVerdict, string> = {
  degraded:
    "Degraded — the quoted text is from the last position the server trusted and may no longer be what this was written about",
  failed:
    "Failed — the anchor came out inverted, so its position can't be trusted; the quoted text is from the last stored range and may be wrong",
};

const STATUS_LABEL: Record<AnnotationStatus, string> = {
  pending: "Pending",
  accepted: "Accepted",
  dismissed: "Dismissed",
};

/**
 * Reply byline. Never `importAuthor` (types.ts: never serialized to a
 * Claude-facing surface) and never the `agentIdentity` name; an AI's reply is named as
 * {@link exportAuthorLabel} names its comment.
 */
const REPLY_AUTHOR_LABEL: Record<ReplyAuthor, string> = {
  user: "You",
  claude: "Claude",
  import: "Imported",
};

function replyAuthorLabel(r: AnnotationReply & LocalModelMark): string {
  return r.author === "claude" ? aiLabel(r) : REPLY_AUTHOR_LABEL[r.author];
}

/**
 * Indent every continuation line of `text` so a multi-line value stays nested
 * under its list item instead of landing at column 0 as top-level text.
 */
function indentContinuation(text: string, indent: string): string {
  return text.replace(/\r\n|[\n\r\u2028\u2029]/g, `\n${indent}`);
}

/**
 * Fold every line break in a quoted excerpt, with the whitespace around it,
 * into one space. The excerpt comes from `extractText`, so a span crossing a
 * block carries the `\n\n` separator and any heading prefix after it: kept
 * raw, the blank line ends the list item and `## \u2026` renders as a stray
 * heading in the middle of the export.
 */
function foldLineBreaks(text: string): string {
  return text.replace(/\s*[\n\r\u2028\u2029]\s*/g, " ");
}

/**
 * Generate a Markdown summary of all annotations, grouped by type.
 *
 * - Each item quotes its text sliced from `extractText(doc)`: the same flat
 *   coordinate system as `ann.range` (heading prefixes included), and the same
 *   text the JSON `textSnippet` uses (#2112, Critical Rule 5), with its line
 *   breaks folded to spaces ({@link foldLineBreaks}).
 * - Each item lists its status (#2113), and an `Anchor:` line when the caller
 *   marked its anchor degraded or failed (#1823).
 * - Replies render only when the caller attached them (#2113). They must
 *   already have passed `channelVisibleReplies` and `hideFromAI`. The exporter
 *   re-checks the ADR-027 halves visible on the records it receives (the parent
 *   is an outbound comment, the reply is not `private`), but it has no mode
 *   state and CANNOT re-check the Solo hold.
 */
export function exportAnnotations(doc: Y.Doc, annotations: readonly ExportAnnotation[]): string {
  // Defense-in-depth (ADR-027): notes are user-private and must never appear in
  // an export, regardless of what the caller passes. The MCP tool already
  // filters them out, but this function is privacy-safe on its own.
  const visible = annotations.filter((a) => a.type !== "note");
  if (visible.length === 0) {
    // Deliberately NOT "No annotations found" — the caller may have filtered
    // Solo-held items out of `annotations` before calling, and asserting that
    // none EXIST would be a false statement rather than an incomplete one. The
    // caller discloses the withheld count separately (`heldFromExport`).
    return "# Document Review\n\nNo annotations available for export.";
  }

  // Must be `extractText`, the text `ann.range` is measured in. A prefix-free
  // join of block text shifts every excerpt below a heading (#2112).
  const fullText = extractText(doc);

  // Group by derived category using field presence, not raw type.
  // Notes are already filtered out above (ADR-027), so there is no notes group.
  type GroupKey = "highlights" | "comments" | "suggestions";
  const groups: Partial<Record<GroupKey, ExportAnnotation[]>> = {};
  for (const ann of visible) {
    let key: GroupKey;
    if (ann.type === "highlight") key = "highlights";
    else if (ann.suggestedText !== undefined) key = "suggestions";
    else key = "comments";
    if (!groups[key]) groups[key] = [];
    groups[key]?.push(ann);
  }

  const lines: string[] = ["# Document Review", ""];

  const groupLabels: Record<GroupKey, string> = {
    highlights: "Highlights",
    comments: "Comments",
    suggestions: "Suggestions",
  };

  const groupOrder: GroupKey[] = ["highlights", "comments", "suggestions"];

  for (const key of groupOrder) {
    const anns = groups[key];
    if (!anns) continue;
    lines.push(`## ${groupLabels[key]}`, "");

    for (const ann of anns) {
      const snippet = foldLineBreaks(clampRange(fullText, ann.range.from, ann.range.to));
      const truncated = snippet.length > 80 ? snippet.slice(0, 77) + "..." : snippet;

      lines.push(`- **"${truncated}"** (${exportAuthorLabel(ann)})`);
      lines.push(`  - Status: ${STATUS_LABEL[ann.status]}`);
      if (ann.anchor !== undefined) lines.push(`  - Anchor: ${ANCHOR_LABEL[ann.anchor]}`);

      // Continuation lines indented like the replies below, so a multi-line
      // value stays nested under its item.
      if (ann.suggestedText !== undefined) {
        lines.push(`  - Replace with: "${indentContinuation(ann.suggestedText, "    ")}"`);
        if (ann.content) lines.push(`  - Reason: ${indentContinuation(ann.content, "    ")}`);
      } else if (ann.content) {
        lines.push(`  - ${indentContinuation(ann.content, "    ")}`);
      }

      if (ann.color) {
        lines.push(`  - Color: ${ann.color}`);
      }

      // Defence in depth (ADR-027), mirroring `channelVisibleReplies`: only an
      // outbound comment carries a visible thread (fails closed on a missing
      // `audience`), and a reply renders only when its `private` is literally
      // `false` or absent (`replyPrivacyAllows`, #2460). The author rule is
      // deliberately NOT restated: this input has already passed
      // `channelVisibleReplies`, which holds the pull side's only copy of it.
      // The Solo half is the caller's, since this function has no mode state.
      const replies =
        ann.type === "comment" && ann.audience === "outbound"
          ? (ann.replies ?? []).filter(replyPrivacyAllows)
          : [];
      if (replies.length > 0) {
        lines.push("  - Replies:");
        for (const r of replies) {
          lines.push(`    - ${replyAuthorLabel(r)}: ${indentContinuation(r.text, "      ")}`);
          if (r.suggestedText !== undefined) {
            lines.push(`      - Proposes: "${indentContinuation(r.suggestedText, "        ")}"`);
          }
        }
      }

      lines.push("");
    }
  }

  return lines.join("\n").trimEnd();
}

/** Safe string slice that handles out-of-bounds gracefully */
function clampRange(text: string, from: number, to: number): string {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(start, Math.min(to, text.length));
  return text.slice(start, end);
}
