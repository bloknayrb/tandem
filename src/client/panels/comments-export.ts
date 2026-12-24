import { isInProgressMarker, isPrivateReplyMarker } from "../../shared/sanitize";
import type { Annotation, AnnotationReply } from "../../shared/types";
import { getVisibleReplies } from "../annotations/replies";
import { getAuthorLabel, getDisplayAuthor } from "./annotation-card-helpers";
import type { ExportQuote } from "./comments-export-quote";
import { restoredFromReplyAccept } from "./resolution-provenance";

/**
 * The user's own export of a document's comments, as Markdown for a person who
 * may never have seen Tandem.
 *
 * Built in the browser on purpose: there is no HTTP route that returns it, and
 * it is never opened as a scratchpad (an open document is something the AI can
 * read), so notes and Solo-held comments leave only by the user's own copy or
 * save. `tandem_exportAnnotations` is the AI's separate export and keeps its own
 * filters (ADR-027, Solo).
 */

export interface ExportItem {
  annotation: Annotation;
  /** Every reply on record; the renderer filters. */
  replies: readonly AnnotationReply[];
  quote: ExportQuote;
}

/** Everything the dialog renders from, captured once when it opens. */
export interface CommentsExportSnapshot {
  documentId: string;
  fileName: string;
  /** Items in document order. */
  items: readonly ExportItem[];
  /** The user's display name, or null when they never set one. */
  userName: string | null;
  /** What Claude-side work is called when the record names nobody else. */
  agentFamily: string;
  /** Local calendar date, YYYY-MM-DD. */
  date: string;
}

export interface CommentsExportOptions {
  includeNotes: boolean;
  includeHighlights: boolean;
  includeResolved: boolean;
}

export interface CommentsExportCounts {
  notes: number;
  /** Private replies sitting on comments, which follow the notes choice. */
  repliesOnlyForUser: number;
  highlights: number;
  resolved: number;
  comments: number;
}

/** What the user's own items are signed with when no display name is set. */
export const UNNAMED_REVIEWER = "Reviewer";

type ItemKind = "highlight" | "note" | "comment";

/**
 * A private record that is not a highlight counts as a note, whatever its
 * stored type: a legacy `{comment, audience: "private"}` must not leave under
 * the "comments" heading the user never had to tick.
 */
function kindOf(ann: Annotation): ItemKind {
  if (ann.type === "highlight") return "highlight";
  return ann.type === "note" || ann.audience !== "outbound" ? "note" : "comment";
}

/** Replies that may appear at all: an "I'm on it" acknowledgement says nothing to a reader. */
function finalReplies(item: ExportItem): AnnotationReply[] {
  return getVisibleReplies(item.annotation, [...item.replies]).filter(
    (r) => !isInProgressMarker(r.inProgress),
  );
}

export function countExportItems(items: readonly ExportItem[]): CommentsExportCounts {
  const counts: CommentsExportCounts = {
    notes: 0,
    repliesOnlyForUser: 0,
    highlights: 0,
    resolved: 0,
    comments: 0,
  };
  for (const item of items) {
    const kind = kindOf(item.annotation);
    if (kind === "highlight") counts.highlights++;
    else if (kind === "note") counts.notes++;
    else {
      counts.comments++;
      counts.repliesOnlyForUser += finalReplies(item).filter((r) =>
        isPrivateReplyMarker(r.private),
      ).length;
    }
    if (item.annotation.status !== "pending") counts.resolved++;
  }
  return counts;
}

/**
 * Notes start included when they are the review: without a licence the editor
 * writes only notes, so leaving them out would export nothing for the person
 * who has no other way to get a review out.
 */
export function defaultExportOptions(
  counts: CommentsExportCounts,
  aiOff: boolean,
): CommentsExportOptions {
  return {
    includeNotes: counts.notes > 0 && (aiOff || counts.comments === 0),
    includeHighlights: false,
    includeResolved: true,
  };
}

export function selectExportItems(
  items: readonly ExportItem[],
  options: CommentsExportOptions,
): ExportItem[] {
  return items.filter(({ annotation }) => {
    if (!options.includeResolved && annotation.status !== "pending") return false;
    const kind = kindOf(annotation);
    if (kind === "highlight") return options.includeHighlights;
    return kind === "comment" || options.includeNotes;
  });
}

/** One line, with nothing a Markdown reader would act on. For names. */
function inlineText(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>#|~]/g, "\\$&");
}

/** Escape what would turn a line of quoted document text into structure. */
function escapeQuoteLine(line: string): string {
  return line
    .replace(/<(?=[a-z/!?])/gi, "\\<")
    .replace(/^(\s*)([#>+*|=~`-])/, "$1\\$2")
    .replace(/^(\s*\d+)([.)])/, "$1\\$2");
}

function splitLines(text: string): string[] {
  return text.split(/\r\n|[\n\r\u2028\u2029]/);
}

function blockquote(text: string): string {
  return splitLines(text)
    .map((line) => (line.trim() ? `> ${escapeQuoteLine(line)}` : ">"))
    .join("\n");
}

/** Keep every line inside its list item, so an unclosed fence or a heading ends with it. */
function indent(text: string): string {
  return splitLines(text)
    .map((line) => (line ? `  ${line}` : ""))
    .join("\n");
}

function entry(label: string, body: string): string {
  const text = body.trim();
  // Plain one-line text sits beside its label; anything that could open a
  // block (a list, a fence, a heading, a second line) starts its own paragraph.
  const inline = !/[\n\r\u2028\u2029]/.test(text) && !/^([#>+*|~`=-]|\d+[.)])/.test(text);
  return inline ? `- **${label}:** ${text}` : `- **${label}:**\n\n${indent(text)}`;
}

function suggestionEntry(label: string, text: string): string {
  if (text === "") return `- **${label}:** (delete this text)`;
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `- **${label}:**\n\n${indent(`${fence}text\n${text}\n${fence}`)}`;
}

function statusWord(ann: Annotation): string {
  if (ann.status === "pending") return "open";
  if (ann.status === "accepted") return "accepted";
  if (ann.dismissReason === "text-deleted") return "its text was deleted";
  // A user's own comment is closed with Resolve, stored as `dismissed` (#2360).
  return ann.author === "user" && ann.resolvedBy !== "claude" ? "resolved" : "declined";
}

function quoteLines({ annotation, quote }: ExportItem): string[] {
  const lines: string[] = [];
  if (quote.live !== null) lines.push(blockquote(quote.live));
  if (quote.original !== null) {
    if (quote.live !== null) lines.push("", "The text when this was written:", "");
    else lines.push("Original text:", "");
    lines.push(blockquote(quote.original));
  }
  if (lines.length === 0) {
    lines.push(
      annotation.status === "accepted" && annotation.suggestedText !== undefined
        ? "*(The original text was replaced by the accepted change.)*"
        : "*(The text this was about can't be found in the document.)*",
    );
  }
  return lines;
}

function annotationAuthor(ann: Annotation, snapshot: CommentsExportSnapshot): string {
  const role = getDisplayAuthor(ann);
  if (role === "user") return inlineText(snapshot.userName ?? UNNAMED_REVIEWER);
  if (role === "import") return inlineText(ann.importSource?.author ?? "") || "Imported";
  return inlineText(
    getAuthorLabel(role, snapshot.agentFamily, ann.agentIdentity, ann.clientAttribution),
  );
}

function replyAuthor(reply: AnnotationReply, snapshot: CommentsExportSnapshot): string {
  if (reply.author === "user") return inlineText(snapshot.userName ?? UNNAMED_REVIEWER);
  if (reply.author === "import") return inlineText(reply.importAuthor ?? "") || "Imported";
  return inlineText(
    getAuthorLabel("claude", snapshot.agentFamily, reply.agentIdentity, reply.clientAttribution),
  );
}

function headingLabel(ann: Annotation): string {
  const kind = kindOf(ann);
  if (kind === "highlight") return ann.color ? `Highlight, ${inlineText(ann.color)}` : "Highlight";
  if (kind === "note") return "Note";
  return ann.suggestedText !== undefined && ann.author !== "user" ? "Suggestion" : "Comment";
}

function replyEntries(
  reply: AnnotationReply,
  accepted: boolean,
  snapshot: CommentsExportSnapshot,
): string[] {
  const who = replyAuthor(reply, snapshot);
  const lines: string[] = [];
  if (reply.text.trim()) lines.push(entry(who, reply.text));
  if (reply.suggestedText !== undefined) {
    const label = `${who} suggests${accepted ? " (accepted)" : ""}`;
    lines.push(suggestionEntry(label, reply.suggestedText));
  }
  return lines;
}

function threadEntries(
  item: ExportItem,
  options: CommentsExportOptions,
  snapshot: CommentsExportSnapshot,
): string[] {
  const replies = finalReplies(item).filter(
    (r) => options.includeNotes || !isPrivateReplyMarker(r.private),
  );
  // A rewrite accepted from a reply is stored on the parent. Credit it to the
  // reply that carries it, and show the parent with its own proposal, if any.
  const acceptedReply =
    item.annotation.status === "accepted"
      ? replies.find(
          (r) => r.id === item.annotation.acceptedReplyId && r.suggestedText !== undefined,
        )
      : undefined;
  const ann = acceptedReply ? restoredFromReplyAccept(item.annotation) : item.annotation;
  const who = annotationAuthor(ann, snapshot);
  const lines: string[] = [];
  if (ann.content?.trim()) lines.push(entry(who, ann.content));
  if (ann.suggestedText !== undefined) {
    // The accepted reply is gone or withheld: say what was applied, not by whom.
    const borrowed = !acceptedReply && ann.acceptedReplyId !== undefined;
    lines.push(suggestionEntry(borrowed ? "Changed to" : `${who} suggests`, ann.suggestedText));
  }
  for (const reply of replies)
    lines.push(...replyEntries(reply, reply === acceptedReply, snapshot));
  if (lines.length === 0) lines.push(`- **${who}**`);
  return lines;
}

export function renderCommentsExport(
  snapshot: CommentsExportSnapshot,
  options: CommentsExportOptions,
): string {
  const items = selectExportItems(snapshot.items, options);
  const count = `${items.length} ${items.length === 1 ? "item" : "items"}`;
  const sections = items.map((item, i) =>
    [
      `## ${i + 1}. ${headingLabel(item.annotation)} (${statusWord(item.annotation)})`,
      "",
      ...quoteLines(item),
      "",
      threadEntries(item, options, snapshot).join("\n"),
    ].join("\n"),
  );
  return `${[
    `# Comments on ${inlineText(snapshot.fileName)}`,
    `${snapshot.date}, ${count}.`,
    ...sections,
  ].join("\n\n")}\n`;
}

/** `Report v2.md` → `Report v2-comments.md`. */
export function commentsExportStem(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.[^.]+$/, "") || "document";
}
