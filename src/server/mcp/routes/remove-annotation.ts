import type { Request, Response } from "express";
import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../../shared/constants.js";
import { sanitizeAnnotation } from "../../../shared/sanitize.js";
import type { Annotation } from "../../../shared/types.js";
import { generateNotificationId } from "../../../shared/utils.js";
import { removeAnnotationRecord } from "../../annotations/lifecycle.js";
import { pushNotification } from "../../notifications.js";
import { getOrCreateDocument } from "../../yjs/provider.js";
import { getCurrentDoc } from "../document.js";

/**
 * Report a failed Archive on BOTH surfaces, from every exit.
 *
 * The client half is one-way: `panels/annotation-actions.ts#removeAnnotation`
 * returns `Promise<void>`, `SidePanel.svelte` calls it un-awaited, and a
 * `!resp.ok` produces a `console.error` nobody reads. So this notification is
 * the *only* thing that tells the user their Archive did nothing — and review
 * found that two of the three exits below had neither it nor a log line, with
 * `No document open` reachable through an ordinary tab swap between render and
 * click. The failure was a card that stays put and no trace anywhere.
 *
 * `dedupKey` is per-reason rather than per-annotation for the two exits that
 * have no usable id, so a jammed panel cannot stack toasts.
 */
function failRemove(res: Response, status: number, message: string, dedupKey: string): void {
  console.warn(`[Tandem] API error (${status}): remove annotation failed: ${message}`);
  pushNotification({
    id: generateNotificationId(),
    type: "annotation-error",
    severity: "error",
    message: `Remove failed: ${message}`,
    dedupKey,
    timestamp: Date.now(),
  });
  res.status(status).json({ error: status === 400 ? "BAD_REQUEST" : "NOT_FOUND", message });
}

/** The `never` anchor both exits share: a new `RemoveRecordResult` arm fails to compile at each call. */
function unhandledRemove(res: Response, unhandled: never): void {
  res.status(500).json({
    error: "INTERNAL",
    message: `unhandled remove outcome: ${(unhandled as { kind: string }).kind}`,
  });
}

/** A malformed highlight-toggle request: the shipped client never sends one, so no toast. */
function badToggle(res: Response, message: string): void {
  console.warn(`[Tandem] API error (400): highlight toggle-off refused: ${message}`);
  res.status(400).json({ error: "BAD_REQUEST", message });
}

/** A toggle-off that removed nothing, answered 200: the highlight stays, which the user sees. */
function quietKeep(res: Response, annotationId: string, reason: string): void {
  console.warn(`[Tandem] highlight toggle-off of ${annotationId} removed nothing: ${reason}`);
  res.json({ data: { removed: false, annotationId, reason } });
}

/**
 * Does the server's copy still match what the toolbar matched on? The toggle's
 * guards (`highlight-toggle.ts`) minus the range, which a concurrent re-anchor
 * moves. Read after `sanitizeAnnotation`, so a legacy record is judged by its
 * normalized type. A note never passes (`type === "highlight"`): the flag only
 * narrows what this route deletes, and never routes through the ADR-027
 * guarded member.
 */
function stillToggleMatch(raw: unknown, expectColor: string | undefined): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const ann = sanitizeAnnotation(raw as Annotation, () => {});
  return (
    ann.type === "highlight" &&
    ann.author === "user" &&
    ann.status === "pending" &&
    ann.content === "" &&
    (expectColor === undefined || ann.color === expectColor)
  );
}

/**
 * #2553: the browser's highlight toggle-off and eraser. The browser no longer
 * deletes from `Y_MAP_ANNOTATIONS` itself — a browser delete that loses to a
 * concurrent server write leaves no trace the write arbiter can see — so it
 * asks here, and the delete is a server write the arbiter orders.
 *
 * An absent record (a double click, or a concurrent delete) or one that no
 * longer matches (edited in another window) is a quiet 200, not a failure.
 * The client waits for its own pending updates to reach the server before it
 * asks, and retries once on `absent` while it still holds the record, so
 * `absent` here does not hide an add that had not arrived yet.
 */
function handleHighlightToggle(
  res: Response,
  annotationId: string,
  documentId: unknown,
  expectColor: unknown,
): void {
  if (typeof documentId !== "string") {
    badToggle(res, "documentId is required with highlightToggle");
    return;
  }
  if (expectColor !== undefined && typeof expectColor !== "string") {
    badToggle(res, "expectColor must be a string");
    return;
  }
  const doc = getCurrentDoc(documentId);
  if (!doc) {
    quietKeep(res, annotationId, "no-document");
    return;
  }
  const ydoc: Y.Doc = getOrCreateDocument(doc.docName);
  const raw = ydoc.getMap(Y_MAP_ANNOTATIONS).get(annotationId);
  if (raw === undefined) {
    quietKeep(res, annotationId, "absent");
    return;
  }
  if (!stillToggleMatch(raw, expectColor)) {
    quietKeep(res, annotationId, "changed");
    return;
  }
  // The same unguarded mechanism as Archive, under its default `withBrowser`.
  const result = removeAnnotationRecord(ydoc, annotationId);
  if (result.kind === "not-found") {
    quietKeep(res, annotationId, "absent");
    return;
  }
  if (result.kind !== "ok") {
    unhandledRemove(res, result);
    return;
  }
  res.json({ data: { removed: true, annotationId } });
}

export function handleRemoveAnnotation(req: Request, res: Response): void {
  const { annotationId, documentId, highlightToggle, expectColor } = (req.body ?? {}) as Record<
    string,
    unknown
  >;
  if (!annotationId || typeof annotationId !== "string") {
    failRemove(res, 400, "annotationId is required", "remove-error:no-id");
    return;
  }
  if (highlightToggle !== undefined && typeof highlightToggle !== "boolean") {
    badToggle(res, "highlightToggle must be a boolean");
    return;
  }
  if (highlightToggle === true) {
    handleHighlightToggle(res, annotationId, documentId, expectColor);
    return;
  }

  const doc = getCurrentDoc(typeof documentId === "string" ? documentId : undefined);
  if (!doc) {
    failRemove(res, 404, "No document open", "remove-error:no-document");
    return;
  }
  const ydoc = getOrCreateDocument(doc.docName);

  // **`removeAnnotationRecord`, NOT `AnnotationLifecycle.remove`** — the
  // difference is the ADR-027 note guard, and this route must not have it.
  // Archive is how the user deletes their own private note; routing this call
  // through the guarded member is #1680 verbatim, and it is pinned by a spec
  // that drives THIS handler rather than the mechanism (a spec on the mechanism
  // stays green through exactly that rewiring). The wrapper is left to the
  // default `withBrowser`, matching `annotation-reply.ts`.
  const result = removeAnnotationRecord(ydoc, annotationId);
  // One arm today, and the type says so: the mechanism returns
  // `RemoveRecordResult`, which does not carry `invalid-note` — the arm only
  // the guarded member produces.
  //
  // **The `never` anchor is what makes that a guarantee rather than a
  // coincidence.** An earlier draft wrote a ternary plus a comment claiming a
  // new arm would be a compile error; a ternary's `else` absorbs one silently,
  // and two reviewers demonstrated it. The replacement narrowed the type — but
  // only in the direction with no reachable producer. An arm added to
  // `RemoveRecordResult` is one the mechanism CAN produce, and it landed here
  // as a hardcoded 404 with the wrong code and the wrong message, still with no
  // compile error. A third reviewer found that by compiling it.
  if (result.kind === "not-found") {
    failRemove(res, 404, `Annotation ${annotationId} not found`, `remove-error:${annotationId}`);
    return;
  }
  if (result.kind !== "ok") {
    // Unreachable today. It errors HERE, naming the arm, rather than as a
    // return-type mismatch somewhere up the call stack — which is the failure
    // mode the MCP handler had, and whose obvious "fix" is a generic `default`
    // that reinstates the silent absorption.
    unhandledRemove(res, result);
    return;
  }
  res.json({ data: { removed: true, annotationId } });
}
