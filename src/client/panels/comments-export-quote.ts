import type { Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import {
  isSnapshotTruncated,
  snapshotContradicts,
  snapshotSearchPrefix,
} from "../../shared/snapshot";
import type { Annotation, AnnotationReply } from "../../shared/types";
import { sliceCodeUnitsSafe } from "../notifications/notification-text";
import {
  annotationToPmRange,
  flatTextForPmRange,
  pmAnchorLookup,
  pmDocFlatText,
} from "../positions";
import type { ExportItem } from "./comments-export";

/** Longest excerpt of the document one item quotes. */
const QUOTE_CAP = 500;

/** What an exported item may say about the text it is on. Both null: that text is gone. */
export interface ExportQuote {
  /** The document's text under a trusted anchor. */
  live: string | null;
  /** The text stored when the comment was written, given when `live` is absent or has changed since. */
  original: string | null;
}

function capped(text: string): string {
  if (text.length <= QUOTE_CAP) return text;
  return `${sliceCodeUnitsSafe(text, QUOTE_CAP).trimEnd()}…`;
}

function storedOriginal(ann: Annotation): string | null {
  const text = snapshotSearchPrefix(ann);
  if (!text.trim()) return null;
  return isSnapshotTruncated(ann) ? `${text}…` : text;
}

/**
 * Decide which text to quote. `annotationToPmRange` answers for rendering: with
 * a dead anchor it falls back to the stored flat offsets, over which any text
 * may now sit. Quoting that to a colleague would put the comment on words it
 * was never about, so the fallback counts only when a snapshot agrees with it.
 */
export function decideQuote(
  ann: Annotation,
  resolved: { text: string; method: "rel" | "flat" } | null,
): ExportQuote {
  const original = storedOriginal(ann);
  // Accepting put the suggestion under the anchor: the live text is the answer,
  // not what was commented on.
  const applied = ann.status === "accepted" && ann.suggestedText !== undefined;
  if (applied || ann.dismissReason === "text-deleted" || !resolved?.text.trim()) {
    return { live: null, original };
  }
  const contradicted = snapshotContradicts(ann, resolved.text);
  if (resolved.method === "flat" && (contradicted || original === null)) {
    return { live: null, original };
  }
  return { live: capped(resolved.text), original: contradicted ? original : null };
}

/** True while the editor shows `ydoc`; it catches up one mount after a tab switch. */
export function editorShows(editor: Editor | null, ydoc: Y.Doc | null): editor is Editor {
  if (!editor || editor.isDestroyed || !ydoc) return false;
  const sync = ySyncPluginKey.getState(editor.state) as { doc?: Y.Doc } | undefined;
  return sync?.doc === ydoc;
}

const textOr = <T>(value: unknown, fallback: T): string | T =>
  typeof value === "string" ? value : fallback;

/**
 * The text fields as text. Replies are never sanitized and a session restore
 * writes records unchecked, and a throw while the dialog renders would replace
 * the whole editor with the error screen.
 */
function withTextFields(ann: Annotation): Annotation {
  return {
    ...ann,
    content: textOr(ann.content, ""),
    suggestedText: textOr(ann.suggestedText, undefined),
    textSnapshot: textOr(ann.textSnapshot, undefined),
    color: textOr(ann.color, undefined),
    importSource: ann.importSource && {
      ...ann.importSource,
      author: textOr(ann.importSource.author, ""),
    },
  } as Annotation;
}

function withReplyTextFields(reply: AnnotationReply): AnnotationReply {
  return {
    ...reply,
    text: textOr(reply.text, ""),
    suggestedText: textOr(reply.suggestedText, undefined),
    importAuthor: textOr(reply.importAuthor, undefined),
  };
}

/** Every annotation with its replies and quote, in document order. */
export function collectExportItems(
  annotations: readonly Annotation[],
  repliesById: ReadonlyMap<string, readonly AnnotationReply[]>,
  pmDoc: PmNode,
  ydoc: Y.Doc,
): ExportItem[] {
  const flat = pmDocFlatText(pmDoc);
  const lookup = pmAnchorLookup(ydoc, pmDoc);
  const placed = annotations.map((raw) => {
    const ann = withTextFields(raw);
    const range = annotationToPmRange(ann, pmDoc, ydoc, lookup);
    const text = range ? flatTextForPmRange(pmDoc, range.from, range.to, flat) : "";
    return {
      at: range?.from ?? Number.POSITIVE_INFINITY,
      item: {
        annotation: ann,
        replies: (repliesById.get(ann.id) ?? []).map(withReplyTextFields),
        quote: decideQuote(ann, range && { text, method: range.method }),
      },
    };
  });
  // The resolved position, not the stored `range`: stored offsets go stale until
  // the server refreshes them, which with no AI attached may be never.
  placed.sort((a, b) => {
    if (a.at !== b.at) return a.at < b.at ? -1 : 1;
    return a.item.annotation.id < b.item.annotation.id ? -1 : 1;
  });
  return placed.map((p) => p.item);
}
