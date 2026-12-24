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
import { annotationToPmRange, flatTextForPmRange, pmDocFlatText } from "../positions";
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
  // By code point, so the cut never splits a surrogate pair.
  return `${[...text.slice(0, QUOTE_CAP + 1)].slice(0, -1).join("").trimEnd()}…`;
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
 * was never about, so the fallback counts only when the snapshot agrees with it
 * (or, on a record that never had an anchor or a snapshot, when nothing better
 * exists).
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
  if (resolved.method === "flat") {
    const unverified = ann.textSnapshot === undefined && ann.relRange !== undefined;
    if (contradicted || unverified) return { live: null, original };
  }
  return { live: capped(resolved.text), original: contradicted ? original : null };
}

/** True while the editor shows `ydoc`; it catches up one mount after a tab switch. */
export function editorShows(editor: Editor | null, ydoc: Y.Doc | null): editor is Editor {
  if (!editor || editor.isDestroyed || !ydoc) return false;
  const sync = ySyncPluginKey.getState(editor.state) as { doc?: Y.Doc } | undefined;
  return sync?.doc === ydoc;
}

/** Every annotation with its replies and quote, in document order. */
export function collectExportItems(
  annotations: readonly Annotation[],
  repliesById: ReadonlyMap<string, readonly AnnotationReply[]>,
  pmDoc: PmNode,
  ydoc: Y.Doc,
): ExportItem[] {
  const flat = pmDocFlatText(pmDoc);
  const placed = annotations.map((ann) => {
    const range = annotationToPmRange(ann, pmDoc, ydoc);
    const text = range ? flatTextForPmRange(pmDoc, range.from, range.to, flat) : "";
    return {
      at: range?.from ?? Number.POSITIVE_INFINITY,
      item: {
        annotation: ann,
        replies: repliesById.get(ann.id) ?? [],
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
