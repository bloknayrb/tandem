/**
 * Auto-dismiss an annotation when the user's own edit deletes its whole text.
 *
 * Bryan's decisions this implements: every type and author is covered (a
 * highlight, a note, a comment, Claude's or the user's); only an edit the user
 * made in THIS tab counts, never a reload, a file sync, Claude's `tandem_edit`
 * or another tab (each of those reaches ProseMirror as a y-sync change); the
 * dismissal is silent, and the card reads "text deleted"; the identical text
 * put back at the same place counts as still there ("exact retype counts");
 * Ctrl+Z brings the record back to pending and re-anchors it; a record whose
 * anchor already failed to resolve is left alone; there is no setting.
 *
 * **Deletion is decided from the ProseMirror steps, not from the Yjs anchors.**
 * y-prosemirror diffs rather than replaying intent, so a block split (Enter)
 * moves the tail text into new items and collapses the anchors of an
 * annotation whose text is still there (#1764's spurious-collapse shape). The
 * steps say what the user did: a range mapped through them to nothing was
 * deleted. A collapse the Yjs diff ALSO agrees with is then required at write
 * time, so the two must agree before anything is dismissed.
 *
 * **The decision runs in `appendTransaction`, where the Y.Doc still holds the
 * PRE-edit state** (y-sync writes it in the plugin view update, after the state
 * is applied), so each pending record's relRange resolves against the old
 * ProseMirror doc. Only records live BEFORE this transaction are candidates:
 * one collapsed earlier by Claude, a reload or another tab is never turned into
 * the user's dismissal by a later keystroke nearby.
 *
 * **Writes are deferred to a microtask**, out of the ProseMirror dispatch: a
 * Y.Map write fires observers that write Svelte `$state`, which must not happen
 * synchronously inside a Tiptap transaction (src/client/CLAUDE.md). Each write
 * re-reads its record and returns when it is gone or no longer in the state the
 * plan assumed (the write arbiter's client contract, #1920).
 *
 * **Undo needs this tab's memory.** Yjs resolves a relRange into restored text
 * by following `item.redone`, a pointer the UndoManager sets locally and never
 * syncs; the server and other tabs still see the old anchor collapsed. So the
 * tab that dismissed keeps each record's pre-deletion relRange and text, and on
 * its own undo re-mints a fresh relRange over the restored span, which every
 * replica can resolve. A reload forgets the memory, so an undo after a reload
 * restores the text but leaves the record dismissed.
 */

import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Mapping, type StepMap } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";

/** Yjs exports no name for a transaction's delete set. */
type DeleteSet = Y.Transaction["deleteSet"];

import { Y_MAP_ANNOTATIONS } from "../../../shared/constants";
import { withBrowser } from "../../../shared/origins";
import type { DocumentRange, RelativeRange } from "../../../shared/positions/types";
import { toFlatOffset, toPmPos } from "../../../shared/positions/types";
import { anchorFlatRange } from "../../../shared/positions/ydoc";
import { findRetypedSpan } from "../../../shared/retype";
import { sanitizeAnnotation } from "../../../shared/sanitize";
import type { Annotation } from "../../../shared/types";
import { withoutResolutionProvenance } from "../../panels/resolution-provenance";
import { pmDocFlatText, pmPosToFlatOffset, relRangeToPmPositions } from "../../positions";

export const autoDismissPluginKey = new PluginKey("tandemAnnotationAutoDismiss");

/** What one transaction batch is, for this feature. */
export type ChangeKind = "local" | "undo" | "other";

/**
 * Set on a programmatic rewrite that is not the user deleting text: accepting
 * a suggestion and undoing that accept replace the span on the user's behalf,
 * and must not dismiss the other annotations on it.
 */
export const SKIP_AUTO_DISMISS_META = "tandemSkipAutoDismiss";

/**
 * `local`: every doc-changing transaction is the user's own edit (no y-sync
 * meta). `undo`: every one is this tab's undo/redo, which y-sync marks
 * `isUndoRedoOperation`. Anything else, including a batch mixing the two or
 * one carrying {@link SKIP_AUTO_DISMISS_META}, is `other` and does nothing.
 */
export function classifyTransactions(trs: readonly Transaction[]): ChangeKind {
  let local = false;
  let undo = false;
  for (const tr of trs) {
    if (!tr.docChanged) continue;
    if (tr.getMeta(SKIP_AUTO_DISMISS_META)) return "other";
    const meta = tr.getMeta(ySyncPluginKey) as
      | { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean }
      | undefined;
    if (!meta?.isChangeOrigin) local = true;
    else if (meta.isUndoRedoOperation) undo = true;
    else return "other";
  }
  if (local && undo) return "other";
  return local ? "local" : undo ? "undo" : "other";
}

/** A record this tab dismissed or moved, kept so its own Ctrl+Z or a retype can bring it back. */
export interface Remembered {
  /**
   * Every anchor the record has had here, newest first: an undo may restore
   * the text of any of them (delete, retype, Ctrl+Z, Ctrl+Z walks back two).
   */
  rels: RelativeRange[];
  /** The annotated text (flat projection). */
  text: string;
}

/** How many past anchors a memo keeps; a longer undo walk loses the oldest. */
const MAX_RELS = 8;

/** How many records a tab remembers at once. */
const MAX_MEMOS = 16;

/** `memo` with `rel` added in front (a new text starts a new memo). */
export function remembered(
  memo: Remembered | undefined,
  rel: RelativeRange,
  text: string,
): Remembered {
  const older = memo && memo.text === text ? memo.rels.filter((r) => r !== rel) : [];
  return { rels: [rel, ...older].slice(0, MAX_RELS), text };
}

/**
 * Whether `[from, to)` holds any content, not just block boundaries: a range
 * that spanned two paragraphs still spans their boundary tokens once all its
 * text is gone. A leaf (an image, a break) counts as content.
 */
function hasContent(doc: PmNode, from: number, to: number): boolean {
  return from < to && doc.textBetween(from, to, "", "\ufffc").length > 0;
}

export type AutoDismissStep =
  /** The edit deleted the record's whole text: dismiss it (`at`: where it was, flat, in the new doc). */
  | { kind: "dismiss"; id: string; rel: RelativeRange; text: string; at: number }
  /** The edit replaced the text with itself: keep it, anchored to the new copy. */
  | { kind: "keep"; id: string; range: DocumentRange; text: string };

function deletesSomething(trs: readonly Transaction[]): boolean {
  for (const tr of trs) {
    for (const map of tr.mapping.maps) {
      let deleted = false;
      map.forEach((oldStart, oldEnd) => {
        if (oldEnd > oldStart) deleted = true;
      });
      if (deleted) return true;
    }
  }
  return false;
}

/**
 * Whether any character of `[from, to)` survives the batch. Decided by
 * coverage rather than by mapping the two ends: a step's map ignores `assoc`
 * at its own boundaries, so typing over exactly the selected text maps the
 * ends apart (to either side of the new text) although every old character
 * is gone.
 */
export function survives(
  maps: readonly StepMap[],
  newDoc: PmNode,
  from: number,
  to: number,
): boolean {
  let pieces: Array<[number, number]> = [[from, to]];
  for (const map of maps) {
    const deleted: Array<[number, number]> = [];
    map.forEach((oldStart, oldEnd) => {
      if (oldEnd > oldStart) deleted.push([oldStart, oldEnd]);
    });
    const next: Array<[number, number]> = [];
    for (const [a, b] of pieces) {
      let start = a;
      for (const [ds, de] of deleted) {
        if (de <= start || ds >= b) continue;
        if (ds > start) next.push([start, ds]);
        start = Math.max(start, de);
      }
      if (start < b) next.push([start, b]);
    }
    pieces = next.map(([a, b]) => [map.map(a, 1), map.map(b, -1)]);
    if (pieces.length === 0) return false;
  }
  return pieces.some(([a, b]) => hasContent(newDoc, a, b));
}

/**
 * Plan for a `local` batch, read while the Y.Doc still holds the pre-edit
 * state. Pure apart from reading `ydoc` and `annotations`.
 */
export function planLocalDeletion(
  ydoc: Y.Doc,
  annotations: Y.Map<unknown>,
  trs: readonly Transaction[],
  oldDoc: PmNode,
  newDoc: PmNode,
): AutoDismissStep[] {
  if (annotations.size === 0 || !deletesSomething(trs)) return [];
  const maps = trs.flatMap((tr) => tr.mapping.maps);
  const mapping = new Mapping(maps);
  let oldFlat: string | undefined;
  let newFlat: string | undefined;
  let inserted: DocumentRange[] | undefined;
  const steps: AutoDismissStep[] = [];
  annotations.forEach((value, key) => {
    // Cheap raw pre-filter before the sanitize allocation: this runs on every
    // deleting keystroke.
    const raw = value as Partial<Annotation> | undefined;
    if (!raw || raw.status !== "pending" || !raw.relRange) return;
    const ann = sanitizeAnnotation(raw as Annotation, () => {});
    const rel = ann.relRange;
    if (ann.status !== "pending" || !rel) return;
    const live = relRangeToPmPositions(ydoc, oldDoc, rel);
    // Unresolvable or already collapsed before this edit: not ours to judge
    // (decision 7, and the reviewer's "earlier remote deletion" case).
    if (!live || !hasContent(oldDoc, live.from, live.to)) return;
    if (survives(maps, newDoc, live.from, live.to)) return; // some of the text survived
    oldFlat ??= pmDocFlatText(oldDoc);
    const text = oldFlat.slice(
      pmPosToFlatOffset(oldDoc, live.from),
      pmPosToFlatOffset(oldDoc, live.to),
    );
    if (text.length === 0) return;
    // Whatever this batch inserted where the text was lies between the two
    // ends mapped outward. Failing that, the identical text inserted anywhere
    // else by the same batch is the text moved (a drag), not deleted.
    // Where the text recurs in the replacement, the copy nearest where it sat
    // keeps it (positions before the edit are unchanged by it).
    newFlat ??= pmDocFlatText(newDoc);
    const kept =
      findIn(
        newFlat,
        text,
        {
          from: pmPosToFlatOffset(newDoc, toPmPos(mapping.map(live.from, -1))),
          to: pmPosToFlatOffset(newDoc, toPmPos(mapping.map(live.to, 1))),
        },
        pmPosToFlatOffset(oldDoc, live.from),
      ) ?? movedTo(newFlat, text, (inserted ??= insertedFlatRanges(trs, newDoc)));
    if (kept) {
      steps.push({ kind: "keep", id: key, range: kept, text });
      return;
    }
    const at = pmPosToFlatOffset(newDoc, toPmPos(mapping.map(live.from, -1)));
    steps.push({ kind: "dismiss", id: key, rel, text, at });
  });
  return steps;
}

/** Where `text` sits inside `region` of `flat` (nearest `near`, if given), as a flat range. */
function findIn(
  flat: string,
  text: string,
  region: DocumentRange,
  near?: number,
): DocumentRange | null {
  const at = findRetypedSpan(
    text,
    flat.slice(region.from, region.to),
    near === undefined ? undefined : near - region.from,
  );
  return at === null
    ? null
    : { from: toFlatOffset(region.from + at), to: toFlatOffset(region.from + at + text.length) };
}

/** How far (flat characters) past the text's own length `findNear` looks. */
const NEAR_SLACK = 16;

/**
 * `text` close to flat offset `near` (a block split or a heading prefix
 * shifts it by a few characters), nearest first.
 */
export function findNear(doc: PmNode, text: string, near: number): DocumentRange | null {
  const flat = pmDocFlatText(doc);
  const from = Math.max(0, near - text.length - NEAR_SLACK);
  const to = Math.min(flat.length, near + 2 * text.length + NEAR_SLACK);
  return findIn(flat, text, { from: toFlatOffset(from), to: toFlatOffset(to) }, near);
}

/** The first inserted range holding `text` whole. */
function movedTo(
  flat: string,
  text: string,
  inserted: readonly DocumentRange[],
): DocumentRange | null {
  for (const r of inserted) {
    const found = findIn(flat, text, r);
    if (found) return found;
  }
  return null;
}

/** Flat ranges, in `newDoc`, that a `local` batch inserted. */
export function insertedFlatRanges(trs: readonly Transaction[], newDoc: PmNode): DocumentRange[] {
  const maps = trs.flatMap((tr) => tr.mapping.maps);
  const out: DocumentRange[] = [];
  maps.forEach((map, i) => {
    const rest = new Mapping(maps.slice(i + 1));
    map.forEach((_os, _oe, newStart, newEnd) => {
      if (newEnd <= newStart) return;
      out.push({
        from: pmPosToFlatOffset(newDoc, toPmPos(rest.map(newStart, -1))),
        to: pmPosToFlatOffset(newDoc, toPmPos(rest.map(newEnd, 1))),
      });
    });
  });
  return out;
}

/**
 * Where a remembered record's text has been typed back, at its collapse point,
 * overlapping text this batch inserted. Read AFTER the Y.Doc caught up.
 */
export function findRetype(
  ydoc: Y.Doc,
  doc: PmNode,
  flat: string,
  memo: Remembered,
  inserted: readonly DocumentRange[],
): DocumentRange | null {
  if (inserted.length === 0) return null;
  const n = memo.text.length;
  for (const rel of memo.rels) {
    const at = relRangeToPmPositions(ydoc, doc, rel);
    if (!at || hasContent(doc, at.from, at.to)) continue;
    const p = pmPosToFlatOffset(doc, at.from);
    for (const start of [p, p - n]) {
      if (start < 0) continue;
      const span = { from: toFlatOffset(start), to: toFlatOffset(start + n) };
      if (flat.slice(span.from, span.to) !== memo.text) continue;
      if (inserted.some((r) => r.from < span.to && r.to > span.from)) return span;
    }
  }
  return null;
}

/** For an `undo` batch: the restored span of a remembered record, if its exact text is back. */
export function findUndone(ydoc: Y.Doc, doc: PmNode, memo: Remembered): DocumentRange | null {
  let flat: string | undefined;
  for (const rel of memo.rels) {
    const at = relRangeToPmPositions(ydoc, doc, rel);
    if (!at || at.from >= at.to) continue;
    const span = { from: pmPosToFlatOffset(doc, at.from), to: pmPosToFlatOffset(doc, at.to) };
    flat ??= pmDocFlatText(doc);
    if (flat.slice(span.from, span.to) === memo.text) return span;
  }
  return null;
}

/**
 * Whether the character a record's start anchor points at was deleted by the
 * Yjs transaction whose delete set is `ds`. An undo or redo applies exact Yjs
 * operations (no diff), and y-sync renders it into ProseMirror as one
 * whole-document replace, so the steps say nothing; this does. A record whose
 * text went earlier points at a character deleted then, not in `ds`, so it is
 * not judged again.
 */
export function startDeletedIn(ds: DeleteSet, rel: RelativeRange): boolean {
  try {
    const item = Y.createRelativePositionFromJSON(rel.fromRel).item;
    return item !== null && Y.isDeleted(ds, item);
  } catch {
    return false;
  }
}

export interface UndoCandidate {
  id: string;
  rel: RelativeRange;
  /** No text is left inside its anchor. */
  collapsed: boolean;
  /** Its stored flat `range.from`: where to look for text an undo rebuilt. */
  near: number;
  /** Its `textSnapshot`, when whole. */
  snapshot?: string;
}

/**
 * For an `undo` batch: the pending records whose text this undo or redo
 * began removing (their start character went), read AFTER the Y.Doc and the
 * view caught up (both already hold the post-undo state when
 * `appendTransaction` runs).
 */
export function planUndoDeletion(
  ydoc: Y.Doc,
  annotations: Y.Map<unknown>,
  doc: PmNode,
  ds: DeleteSet,
): UndoCandidate[] {
  const out: UndoCandidate[] = [];
  annotations.forEach((value, key) => {
    const raw = value as Partial<Annotation> | undefined;
    if (!raw || raw.status !== "pending" || !raw.relRange) return;
    const ann = sanitizeAnnotation(raw as Annotation, () => {});
    const rel = ann.relRange;
    if (ann.status !== "pending" || !rel || !startDeletedIn(ds, rel)) return;
    const live = relRangeToPmPositions(ydoc, doc, rel);
    // Its start went in this undo; whether the rest did is the caller's call
    // (a move's anchor need not collapse cleanly when its copy is removed).
    const collapsed = !live || !hasContent(doc, live.from, live.to);
    const whole = ann.textSnapshot !== undefined && !ann.textSnapshotTruncated;
    out.push({
      id: key,
      rel,
      collapsed,
      near: ann.range.from,
      ...(whole ? { snapshot: ann.textSnapshot } : {}),
    });
  });
  return out;
}

/** A record this feature dismissed (raw read: no sanitize on the hot path). */
function isTextDeleted(value: unknown): boolean {
  const raw = value as Partial<Annotation> | undefined;
  return raw?.status === "dismissed" && raw.dismissReason === "text-deleted";
}

// ---------------------------------------------------------------------------
// Writes. Each is its own named function that reads the record by key and
// returns when it is absent, so the #1920 client-writer scan can see it.
// ---------------------------------------------------------------------------

const quiet = () => {};

function liveSpan(ydoc: Y.Doc, doc: PmNode, rel: RelativeRange | undefined) {
  return rel ? relRangeToPmPositions(ydoc, doc, rel) : null;
}

/**
 * Dismiss. `text` is the deleted text, which the local path passes because
 * its steps already decided: the Yjs anchors can still cover a character the
 * diff kept (typing "b" over "beta" keeps the "b" item), so only an anchor
 * still reading the whole `text` means it is there. Without `text` (the undo
 * path) an anchor holding any content means it is there. `at`: where the
 * text was, flat, when the caller knows it.
 */
function writeDismiss(
  ydoc: Y.Doc,
  doc: PmNode,
  id: string,
  opts: { at?: number; text?: string } = {},
): boolean {
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const raw = map.get(id) as Annotation | undefined;
  if (!raw) return false;
  const ann = sanitizeAnnotation(raw, quiet);
  if (ann.status !== "pending") return false;
  const live = liveSpan(ydoc, doc, ann.relRange);
  const covers = live !== null && hasContent(doc, live.from, live.to);
  if (covers && (opts.text === undefined || spanText(doc, live) === opts.text)) return false;
  // Park the flat range at a point where the text was, so no reader slices
  // whatever text now sits at the old offsets. Keep the anchor only while it
  // resolves to a bare point; a dead one is stripped, never kept (it blocks
  // lazy re-attachment), and so is one left covering other text. This tab's
  // memo has its own copy of the anchor.
  const { relRange: _rel, ...rest } = withoutResolutionProvenance(ann);
  const point = toFlatOffset(
    opts.at ??
      (live
        ? pmPosToFlatOffset(doc, live.from)
        : Math.min(ann.range.from, pmDocFlatText(doc).length)),
  );
  const next: Annotation = {
    ...rest,
    ...(live && !covers ? { relRange: ann.relRange } : {}),
    range: { from: point, to: point },
    status: "dismissed",
    dismissReason: "text-deleted",
  };
  withBrowser(ydoc, () => map.set(id, next));
  return true;
}

/** The flat text of a PM span. */
function spanText(doc: PmNode, span: { from: number; to: number }): string {
  return pmDocFlatText(doc).slice(
    pmPosToFlatOffset(doc, toPmPos(span.from)),
    pmPosToFlatOffset(doc, toPmPos(span.to)),
  );
}

/** Back to pending over `range`, with an anchor every replica can resolve. */
function writeRestore(ydoc: Y.Doc, id: string, range: DocumentRange): void {
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const raw = map.get(id) as Annotation | undefined;
  if (!raw) return;
  const ann = sanitizeAnnotation(raw, quiet);
  if (ann.status !== "dismissed" || ann.dismissReason !== "text-deleted") return;
  const { relRange: _old, ...rest } = withoutResolutionProvenance(ann);
  const relRange = anchorFlatRange(ydoc, range.from, range.to);
  const next: Annotation = { ...rest, status: "pending", range, ...(relRange ? { relRange } : {}) };
  withBrowser(ydoc, () => map.set(id, next));
}

/**
 * Re-anchor a pending record onto the identical text at `range` (a copy that
 * replaced it, the moved text, or the text an undo brought back). Returns the
 * anchor it replaced, for this tab's memo, or null when it wrote nothing.
 */
function writeKeep(
  ydoc: Y.Doc,
  doc: PmNode,
  step: { id: string; range: DocumentRange; text: string },
): RelativeRange | null {
  const { id, range } = step;
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const raw = map.get(id) as Annotation | undefined;
  if (!raw) return null;
  const ann = sanitizeAnnotation(raw, quiet);
  if (ann.status !== "pending") return null;
  const live = liveSpan(ydoc, doc, ann.relRange);
  if (live && live.from < live.to) {
    const from = pmPosToFlatOffset(doc, live.from);
    // The Yjs diff left the anchors on a copy of the text: that copy is right.
    if (pmDocFlatText(doc).slice(from, pmPosToFlatOffset(doc, live.to)) === step.text) return null;
  }
  const relRange = anchorFlatRange(ydoc, range.from, range.to);
  const { relRange: old, ...rest } = ann;
  const next: Annotation = { ...rest, range, ...(relRange ? { relRange } : {}) };
  withBrowser(ydoc, () => map.set(id, next));
  return old ?? null;
}

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

export const AnnotationAutoDismiss = Extension.create<{ ydoc: Y.Doc | null }>({
  name: "tandemAnnotationAutoDismiss",

  addOptions() {
    return { ydoc: null };
  },

  addProseMirrorPlugins() {
    const ydoc = this.options.ydoc;
    if (!ydoc) return [];
    const annotations = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const memory = new Map<string, Remembered>();
    // Most recent last; the oldest is forgotten past MAX_MEMOS, which bounds
    // the per-keystroke retype scan.
    const remember = (id: string, rel: RelativeRange, text: string) => {
      const next = remembered(memory.get(id), rel, text);
      memory.delete(id);
      memory.set(id, next);
      for (const oldest of memory.keys()) {
        if (memory.size <= MAX_MEMOS) break;
        memory.delete(oldest);
      }
    };
    let view: EditorView | null = null;
    let lastDeleteSet: DeleteSet | null = null;
    const onYTransaction = (tr: Y.Transaction) => {
      lastDeleteSet = tr.deleteSet;
    };

    /**
     * Runs `fn` after the dispatch with the editor's CURRENT doc, which the
     * Y.Doc matches by then. `unchanged` says whether that is still the doc this
     * batch produced: two dispatches in one tick (a command chain, replace-all)
     * run both batches' microtasks after the second, and a dismissal must not be
     * lost to that, while a planned flat range (keep, retype) is only valid
     * against the doc it was computed on.
     */
    const later = (planned: PmNode, fn: (doc: PmNode, unchanged: boolean) => void) => {
      queueMicrotask(() => {
        if (view) fn(view.state.doc, view.state.doc === planned);
      });
    };

    /**
     * Forget records that can no longer come back: removed, accepted, or
     * dismissed by hand. A restored (pending) one stays, for a redo.
     */
    const prune = () => {
      for (const id of memory.keys()) {
        const raw = annotations.get(id) as Partial<Annotation> | undefined;
        if (!raw || (raw.status !== "pending" && !isTextDeleted(raw))) memory.delete(id);
      }
    };

    const onLocal = (trs: readonly Transaction[], oldState: EditorState, newState: EditorState) => {
      const steps = planLocalDeletion(ydoc, annotations, trs, oldState.doc, newState.doc);
      if (memory.size > 0) prune();
      const inserted = memory.size > 0 ? insertedFlatRanges(trs, newState.doc) : [];
      if (steps.length === 0 && inserted.length === 0) return;
      later(newState.doc, (doc, unchanged) => {
        for (const step of steps) {
          if (step.kind === "keep") {
            // A moved record remembers where it was, so undoing the move
            // re-anchors it to the text that comes back instead of dismissing.
            const prev = unchanged ? writeKeep(ydoc, doc, step) : null;
            if (prev) remember(step.id, prev, step.text);
          } else if (
            writeDismiss(ydoc, doc, step.id, {
              text: step.text,
              ...(unchanged ? { at: step.at } : {}),
            })
          ) {
            remember(step.id, step.rel, step.text);
          }
        }
        if (!unchanged || inserted.length === 0) return;
        let flat: string | undefined;
        for (const [id, memo] of memory) {
          if (steps.some((s) => s.id === id) || !isTextDeleted(annotations.get(id))) continue;
          flat ??= pmDocFlatText(doc);
          const span = findRetype(ydoc, doc, flat, memo, inserted);
          if (span) writeRestore(ydoc, id, span);
        }
      });
    };

    /** One record whose start an undo or redo deleted. */
    const onUndoCandidate = (
      doc: PmNode,
      { id, rel, collapsed, near, snapshot }: UndoCandidate,
    ) => {
      const memo = memory.get(id);
      // Undoing a move takes the copy away and brings the original back:
      // follow the text, don't dismiss it.
      const back = memo ? findUndone(ydoc, doc, memo) : null;
      if (memo && back) {
        if (writeKeep(ydoc, doc, { id, range: back, text: memo.text })) {
          remember(id, rel, memo.text);
        }
        return;
      }
      // Only a record whose text this tab knows (its memo, or a whole
      // snapshot) is dismissed: a redo must be able to bring it back.
      const text = memo?.text ?? snapshot;
      if (!collapsed || text === undefined) return;
      // y-prosemirror rebuilds the items of a block an Enter, a join or a
      // heading change touched (#1764), so undoing one deletes the items an
      // anchor sat on while the text itself stays: find it where it was.
      const kept = findNear(doc, text, near);
      if (kept) {
        const prev = writeKeep(ydoc, doc, { id, range: kept, text });
        if (prev) remember(id, prev, text);
        return;
      }
      if (writeDismiss(ydoc, doc, id)) remember(id, rel, text);
    };

    const onUndo = (newState: EditorState) => {
      // The undo's own Yjs transaction is the latest one: y-sync renders it into
      // ProseMirror synchronously from the Y observer, which Yjs calls after
      // `beforeObserverCalls` (delete set already sorted) and before
      // `afterTransaction`, so only the former has seen it by now.
      const ds = lastDeleteSet;
      later(newState.doc, (doc) => {
        prune();
        for (const [id, memo] of memory) {
          // Read against the current doc, so a later batch in the same tick
          // cannot make the span stale. The memo stays: a redo deletes the
          // text again and dismisses it again, and a further undo restores it.
          if (!isTextDeleted(annotations.get(id))) continue;
          const span = findUndone(ydoc, doc, memo);
          if (span) writeRestore(ydoc, id, span);
        }
        if (!ds) return;
        for (const c of planUndoDeletion(ydoc, annotations, doc, ds)) onUndoCandidate(doc, c);
      });
    };

    return [
      new Plugin({
        key: autoDismissPluginKey,
        view(v) {
          view = v;
          ydoc.on("beforeObserverCalls", onYTransaction);
          return {
            destroy() {
              ydoc.off("beforeObserverCalls", onYTransaction);
              view = null;
              memory.clear();
            },
          };
        },
        appendTransaction(trs, oldState, newState) {
          // A later round sees only what another plugin appended, against an
          // intermediate state the Y.Doc never held; the first round (the root
          // plus whatever earlier plugins appended in it, e.g. a paste rule)
          // already judged the user's edit against the state Y does hold.
          if (trs.every((tr) => tr.getMeta("appendedTransaction"))) return null;
          const kind = classifyTransactions(trs);
          if (kind === "local") onLocal(trs, oldState, newState);
          else if (kind === "undo") onUndo(newState);
          return null;
        },
      }),
    ];
  },
});
