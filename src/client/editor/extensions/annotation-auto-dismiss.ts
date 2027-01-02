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
 * The same edits move an annotation whose text is still there: Enter anywhere
 * before it in its paragraph used to leave it with no text at all. So a record in
 * a block whose structure the edit changed is re-anchored to where the steps
 * put its text (`rebuilt`), as `authorship.ts` does for its colors (#1512).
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
 * replica can resolve. The memory lasts as long as the undo history it serves
 * (`undoMemoryOf`), which a reload of the page ends.
 */

import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";

import { Y_MAP_ANNOTATIONS } from "../../../shared/constants";
import { withBrowser } from "../../../shared/origins";
import type { DocumentRange, RelativeRange } from "../../../shared/positions/types";
import { toFlatOffset, toPmPos } from "../../../shared/positions/types";
import { anchorFlatRange, mintAgain } from "../../../shared/positions/ydoc";
import { sanitizeAnnotation } from "../../../shared/sanitize";
import type { Annotation } from "../../../shared/types";
import { withoutResolutionProvenance } from "../../panels/resolution-provenance";
import {
  flatOffsetToPmPos,
  type PmAnchorLookup,
  pmAnchorLookup,
  pmDocFlatText,
  pmPosToFlatOffset,
  relRangeToPmPositions,
} from "../../positions";
import { undoHistoryOf } from "../text-undo-manager";
import {
  type AutoDismissStep,
  bounded,
  type DeleteSet,
  findRebuilt,
  findRetype,
  findUndone,
  hasContent,
  insertedFlatRanges,
  isTextDeleted,
  MAX_REMEMBERED,
  MAX_RETYPED,
  planLocalDeletion,
  planUndoDeletion,
  type Remembered,
  remembered,
  touchesSpan,
  type UndoCandidate,
  undoneRegion,
} from "./annotation-auto-dismiss-plan";
import { findPast, MAX_REBUILT, onlyCopy, type Rebuilds, rebuiltFrom } from "./annotation-rebuilds";

/**
 * How many of the user's edits after a dismissal may still type (or paste) its
 * text back. Ctrl+Z is not limited: it works from the memo for as long as it
 * is kept.
 */
const RETYPE_WINDOW = 50;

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

// ---------------------------------------------------------------------------
// Writes. Each is its own named function that reads the record by key and
// returns when it is absent, so the #1920 client-writer scan can see it.
// ---------------------------------------------------------------------------

const quiet = () => {};

const flats = new WeakMap<PmNode, string>();
/** `pmDocFlatText`, built once per document: one Enter can move many records. */
function flatOf(doc: PmNode): string {
  const known = flats.get(doc) ?? pmDocFlatText(doc);
  flats.set(doc, known);
  return known;
}

function liveSpan(
  ydoc: Y.Doc,
  doc: PmNode,
  rel: RelativeRange | undefined,
  lookup?: PmAnchorLookup,
) {
  return rel ? relRangeToPmPositions(ydoc, doc, rel, lookup) : null;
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
  lookup: PmAnchorLookup,
  opts: { at?: number; text?: string } = {},
): boolean {
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const raw = map.get(id) as Annotation | undefined;
  if (!raw) return false;
  const ann = sanitizeAnnotation(raw, quiet);
  if (ann.status !== "pending") return false;
  const live = liveSpan(ydoc, doc, ann.relRange, lookup);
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
      (live ? pmPosToFlatOffset(doc, live.from) : Math.min(ann.range.from, flatOf(doc).length)),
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
  return flatOf(doc).slice(
    pmPosToFlatOffset(doc, toPmPos(span.from)),
    pmPosToFlatOffset(doc, toPmPos(span.to)),
  );
}

/**
 * Back to pending over `range`, with an anchor every replica can resolve. `held`:
 * a past anchor known to cover exactly `range`.
 */
function writeRestore(ydoc: Y.Doc, id: string, range: DocumentRange, held?: RelativeRange): void {
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const raw = map.get(id) as Annotation | undefined;
  if (!raw) return;
  const ann = sanitizeAnnotation(raw, quiet);
  if (ann.status !== "dismissed" || ann.dismissReason !== "text-deleted") return;
  const { relRange: _old, ...rest } = withoutResolutionProvenance(ann);
  const relRange = (held && mintAgain(ydoc, held)) ?? anchorFlatRange(ydoc, range.from, range.to);
  const next: Annotation = { ...rest, status: "pending", range, ...(relRange ? { relRange } : {}) };
  withBrowser(ydoc, () => map.set(id, next));
}

/**
 * Re-anchor a pending record onto the identical text at `range` (a copy that
 * replaced it, the moved text, or the text an undo brought back). Returns the
 * anchor it replaced, for this tab's memo, or null when it wrote nothing.
 * `anchored`: write only with an anchor, where the old one may yet come back.
 */
function writeKeep(
  ydoc: Y.Doc,
  doc: PmNode,
  step: { id: string; range: DocumentRange; text: string; anchored?: boolean },
  lookup?: PmAnchorLookup,
): RelativeRange | null {
  const { id, range } = step;
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const raw = map.get(id) as Annotation | undefined;
  if (!raw) return null;
  const ann = sanitizeAnnotation(raw, quiet);
  if (ann.status !== "pending") return null;
  const live = liveSpan(ydoc, doc, ann.relRange, lookup);
  if (live && live.from < live.to) {
    const from = pmPosToFlatOffset(doc, live.from);
    // The Yjs diff left the anchors on a copy of the text: that copy is right.
    if (flatOf(doc).slice(from, pmPosToFlatOffset(doc, live.to)) === step.text) return null;
  }
  const relRange = anchorFlatRange(ydoc, range.from, range.to);
  if (step.anchored && !relRange) return null;
  const { relRange: old, ...rest } = ann;
  const next: Annotation = { ...rest, range, ...(relRange ? { relRange } : {}) };
  withBrowser(ydoc, () => map.set(id, next));
  return old ?? null;
}

interface UndoMemory {
  /** What each record whose text was deleted or moved here held. Most recent last. */
  memory: Map<string, Remembered>;
  /** Records this tab re-anchored because their block was rebuilt. */
  rebuilds: Map<string, Rebuilds>;
  /**
   * The text a record held when part of it last started changing here: the
   * start of a Backspace run, so its end can be undone or retyped whole.
   */
  seen: Map<string, string>;
}

const undoMemories = new WeakMap<Y.Doc, UndoMemory>();

/** Per document, like the history: an undo can reach an edit made in an editor since closed. */
function undoMemoryOf(ydoc: Y.Doc): UndoMemory {
  const known = undoMemories.get(ydoc);
  if (known) return known;
  const made: UndoMemory = { memory: new Map(), rebuilds: new Map(), seen: new Map() };
  undoMemories.set(ydoc, made);
  undoHistoryOf(ydoc).whenCleared(() => {
    for (const part of Object.values(made)) part.clear();
  });
  return made;
}

/**
 * A copy to keep. The browser makes a piece of a string by pointing into the
 * whole, so a few remembered words would hold on to that version of the
 * document's text: 24 MB after 60 edits in a commented 390 KB file.
 */
const own = (text: string) => JSON.parse(JSON.stringify(text)) as string;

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
    const { memory, rebuilds, seen } = undoMemoryOf(ydoc);
    // The oldest is forgotten past MAX_REMEMBERED.
    const remember = (id: string, rel: RelativeRange, text: string, alts: string[] = []) => {
      const next = remembered(memory.get(id), rel, own(text), alts.map(own));
      bounded(memory, id, next, MAX_REMEMBERED);
    };
    /** What a rebuilt record's present anchor holds. */
    const nowHolds = (id: string, text: string | undefined) => {
      const known = rebuilds.get(id);
      if (known && text) rebuilds.set(id, { ...known, now: own(text) });
    };
    /** The record's anchor `prev` was replaced by one on `text`, a copy of its words. */
    const moved = (id: string, prev: RelativeRange, text: string) => {
      remember(id, prev, text);
      nowHolds(id, text);
    };
    const noteSeen = (id: string, text: string) => {
      const prev = seen.get(id);
      // Still inside the same run (each step a piece of where it began).
      if (prev?.includes(text)) return;
      bounded(seen, id, own(text), MAX_RETYPED);
    };
    // Any other edit at or inside a record ends its Backspace run (typing
    // into it, or beside it), so an older text never becomes an alternate.
    const endRuns = (trs: readonly Transaction[], oldDoc: PmNode, steps: AutoDismissStep[]) => {
      const maps = trs.flatMap((tr) => tr.mapping.maps);
      const lookup = pmAnchorLookup(ydoc, oldDoc);
      for (const id of [...seen.keys()]) {
        if (steps.some((st) => st.id === id && st.kind !== "rebuilt")) continue;
        const raw = annotations.get(id) as Partial<Annotation> | undefined;
        const live = liveSpan(ydoc, oldDoc, raw?.relRange, lookup);
        if (!live || touchesSpan(maps, live.from, live.to)) seen.delete(id);
      }
    };
    // Local batches left in which a dismissed record's retype is looked for.
    const retypeLeft = new Map<string, number>();
    // Records a cut (not a plain delete) dismissed: a paste may bring them back.
    const cutIds = new Set<string>();
    let view: EditorView | null = null;
    let lastUndo: { ds: DeleteSet; since: number } | null = null;
    const onYTransaction = (tr: Y.Transaction) => {
      lastUndo = { ds: tr.deleteSet, since: tr.beforeState.get(ydoc.clientID) ?? 0 };
    };
    /**
     * What each rebuilt record holds as an undo or redo starts, the last moment
     * its anchor can say: the user may have typed inside the words since.
     */
    const beforeUndo = (tr: Y.Transaction) => {
      if (!view || rebuilds.size === 0 || !(tr.origin instanceof Y.UndoManager)) return;
      const { doc } = view.state;
      const lookup = pmAnchorLookup(ydoc, doc);
      for (const id of rebuilds.keys()) {
        const raw = annotations.get(id) as Partial<Annotation> | undefined;
        const live = liveSpan(ydoc, doc, raw?.relRange, lookup);
        if (live && hasContent(doc, live.from, live.to)) nowHolds(id, spanText(doc, live));
      }
    };

    /**
     * Runs `fn` after the dispatch with the editor's CURRENT doc, which the
     * Y.Doc matches by then. `unchanged` says whether that is still the doc this
     * batch produced: two dispatches in one tick (a command chain, replace-all)
     * run both batches' microtasks after the second, and a dismissal must not be
     * lost to that, while a planned flat range (keep, retype) is only valid
     * against the doc it was computed on.
     */
    // Planned keep ranges (PM positions), mapped through every transaction
    // that follows until their microtask runs, so a second dispatch in the
    // same tick moves them instead of dropping the keep.
    const tracked = new Set<{ from: number; to: number }>();
    const track = (doc: PmNode, range: DocumentRange) => {
      const t = { from: flatOffsetToPmPos(doc, range.from), to: flatOffsetToPmPos(doc, range.to) };
      tracked.add(t);
      return t;
    };
    /** The tracked range in `doc`, flat, with the text now in it. */
    const settled = (doc: PmNode, t: { from: number; to: number }) => {
      tracked.delete(t);
      if (!hasContent(doc, t.from, t.to)) return null;
      const range = {
        from: pmPosToFlatOffset(doc, toPmPos(t.from)),
        to: pmPosToFlatOffset(doc, toPmPos(t.to)),
      };
      return { range, text: flatOf(doc).slice(range.from, range.to) };
    };
    const later = (
      planned: PmNode,
      fn: (doc: PmNode, unchanged: boolean, lookup: PmAnchorLookup) => void,
    ) => {
      queueMicrotask(() => {
        if (!view) return;
        const { doc } = view.state;
        // Good for the whole run: it writes annotations, never the document.
        fn(doc, doc === planned, pmAnchorLookup(ydoc, doc));
      });
    };

    /**
     * Forget records that can no longer come back: removed, accepted, or
     * dismissed by hand. A restored (pending) one stays, for a redo.
     */
    const prune = (known: Map<string, unknown>) => {
      for (const id of known.keys()) {
        const raw = annotations.get(id) as Partial<Annotation> | undefined;
        if (!raw || (raw.status !== "pending" && !isTextDeleted(raw))) known.delete(id);
      }
    };

    /** Put a rebuilt record's anchor over `text` at `range`; its old one may come back. */
    const follow = (
      doc: PmNode,
      step: { id: string; range: DocumentRange; text: string },
      was: string,
      lookup: PmAnchorLookup,
    ) => {
      const prev = writeKeep(ydoc, doc, { ...step, anchored: true }, lookup);
      if (!prev) return false;
      const known = rebuiltFrom(rebuilds.get(step.id), prev, own(was), own(step.text));
      bounded(rebuilds, step.id, known, MAX_REBUILT);
      return true;
    };

    const applyRebuilt = (
      doc: PmNode,
      { id, was, exact }: Extract<AutoDismissStep, { kind: "rebuilt" }>,
      at: { range: DocumentRange; text: string } | null,
      lookup: PmAnchorLookup,
    ) => {
      // A second dispatch in the same tick may have split the words since.
      if (at && (!exact || at.text === was)) follow(doc, { id, ...at }, was, lookup);
    };

    /** One planned step of a `local` batch, written once the dispatch is done. */
    const applyStep = (
      doc: PmNode,
      batch: { unchanged: boolean; cut: boolean; lookup: PmAnchorLookup },
      step: AutoDismissStep,
      t: { from: number; to: number } | undefined,
    ) => {
      const { unchanged } = batch;
      if (step.kind === "seen") {
        // Typing into the text ends a Backspace run: its start is no longer
        // what the record held.
        if (step.shrink) noteSeen(step.id, step.text);
        else seen.delete(step.id);
      } else if (step.kind === "keep") {
        // A moved record remembers where it was, so undoing the move
        // re-anchors it to the text that comes back instead of dismissing.
        const at = t ? settled(doc, t) : null;
        const prev =
          at?.text === step.text ? writeKeep(ydoc, doc, { ...step, ...at }, batch.lookup) : null;
        if (prev) moved(step.id, prev, step.text);
      } else if (step.kind === "rebuilt") {
        if (t) applyRebuilt(doc, step, settled(doc, t), batch.lookup);
      } else if (
        writeDismiss(ydoc, doc, step.id, batch.lookup, {
          text: step.text,
          ...(unchanged ? { at: step.at } : {}),
        })
      ) {
        const run = seen.get(step.id);
        seen.delete(step.id);
        const alts = [run, step.snapshot].filter((x): x is string => x !== undefined);
        remember(step.id, step.rel, step.text, alts);
        bounded(retypeLeft, step.id, RETYPE_WINDOW, MAX_RETYPED);
        if (batch.cut) cutIds.add(step.id);
        else cutIds.delete(step.id);
      }
    };

    const onLocal = (trs: readonly Transaction[], oldState: EditorState, newState: EditorState) => {
      const steps = planLocalDeletion(ydoc, annotations, trs, oldState.doc, newState.doc);
      if (seen.size > 0) endRuns(trs, oldState.doc, steps);
      if (memory.size > 0) prune(memory);
      // A retype is looked for only for a while after the dismissal, so a
      // session's later keystrokes stop paying a whole-document read for it.
      for (const [id, left] of retypeLeft) {
        if (left > 1 && memory.has(id)) retypeLeft.set(id, left - 1);
        else {
          retypeLeft.delete(id);
        }
      }
      for (const id of cutIds) if (!retypeLeft.has(id)) cutIds.delete(id);
      const cut = trs.some((tr) => tr.getMeta("uiEvent") === "cut");
      const paste = trs.some((tr) => tr.getMeta("uiEvent") === "paste");
      const inserted = retypeLeft.size > 0 ? insertedFlatRanges(trs, newState.doc) : [];
      if (steps.length === 0 && inserted.length === 0) return;
      const keeps = new Map<AutoDismissStep, { from: number; to: number }>();
      for (const st of steps) {
        if (st.kind === "keep" || st.kind === "rebuilt") {
          keeps.set(st, track(newState.doc, st.range));
        }
      }
      later(newState.doc, (doc, unchanged, lookup) => {
        // One update for the lot: Enter in a long list moves every comment after it.
        withBrowser(ydoc, () => {
          for (const step of steps)
            applyStep(doc, { unchanged, cut, lookup }, step, keeps.get(step));
        });
        if (!unchanged || inserted.length === 0) return;
        const flat = flatOf(doc);
        withBrowser(ydoc, () => {
          for (const id of retypeLeft.keys()) {
            const memo = memory.get(id);
            if (!memo || steps.some((s) => s.id === id) || !isTextDeleted(annotations.get(id))) {
              continue;
            }
            const cutPaste = paste && cutIds.has(id);
            const span = findRetype(ydoc, doc, flat, memo, inserted, cutPaste, lookup);
            if (span) writeRestore(ydoc, id, span);
          }
        });
      });
    };

    /**
     * Put a rebuilt record back on one of its own past anchors, which this undo or
     * redo may have given their words again. `around`: only onto more than it covers.
     */
    const followPast = (
      doc: PmNode,
      id: string,
      lookup: PmAnchorLookup,
      around: { from: number; to: number } | null,
    ): boolean => {
      const known = rebuilds.get(id);
      const past = known && findPast(ydoc, doc, flatOf(doc), known, lookup, around);
      return !!past && follow(doc, { id, ...past }, known.now, lookup);
    };

    /**
     * Undoing a move takes the copy away and brings the original back:
     * follow the text, don't dismiss it.
     */
    const undoMove = (doc: PmNode, id: string, rel: RelativeRange, lookup: PmAnchorLookup) => {
      const memo = memory.get(id);
      const back = memo ? findUndone(ydoc, doc, flatOf(doc), memo, lookup) : null;
      if (!memo || !back) return false;
      if (writeKeep(ydoc, doc, { id, range: back.range, text: back.text }, lookup)) {
        remember(id, rel, memo.text, memo.alts);
        nowHolds(id, back.text);
      }
      return true;
    };

    /** A rebuilt record's words may be in the document with none of its anchors on them. */
    const followOnly = (doc: PmNode, oldDoc: PmNode, id: string, lookup: PmAnchorLookup) => {
      const known = rebuilds.get(id);
      const only = known && onlyCopy(known, flatOf(oldDoc), flatOf(doc));
      if (only) follow(doc, { id, ...only }, known.now, lookup);
      return !!only;
    };

    /** One record whose start or end an undo or redo deleted. */
    const onUndoCandidate = (
      doc: PmNode,
      oldDoc: PmNode,
      since: number,
      region: DocumentRange | null,
      lookup: PmAnchorLookup,
      { id, rel, collapsed, left, near, snapshot }: UndoCandidate,
    ) => {
      // With only its end gone, it goes back only onto more than it still covers.
      if (undoMove(doc, id, rel, lookup) || followPast(doc, id, lookup, left)) return;
      // Only a record whose text this tab knows (its memo, or a whole
      // snapshot) is dismissed: a redo must be able to bring it back.
      const text = rebuilds.get(id)?.now ?? memory.get(id)?.text ?? snapshot;
      if (!collapsed || !text) return;
      // y-prosemirror rebuilds the items of a block an Enter, a join or a
      // heading change touched (#1764), so undoing one deletes the items an
      // anchor sat on while the text itself stays: find it where it was. Only
      // text this undo rebuilt counts; an older copy nearby is not it.
      const kept = region && findRebuilt(ydoc, flatOf(doc), text, region, near, since);
      if (kept) {
        const prev = writeKeep(ydoc, doc, { id, range: kept, text }, lookup);
        if (prev) moved(id, prev, text);
        return;
      }
      if (followOnly(doc, oldDoc, id, lookup)) return;
      if (writeDismiss(ydoc, doc, id, lookup)) remember(id, rel, text);
    };

    const onUndo = (oldState: EditorState, newState: EditorState) => {
      // The undo's own Yjs transaction is the latest one: y-sync renders it into
      // ProseMirror synchronously from the Y observer, which Yjs calls after
      // `beforeObserverCalls` (delete set already sorted) and before
      // `afterTransaction`, so only the former has seen it by now.
      const undo = lastUndo;
      const region = undoneRegion(oldState.doc, newState.doc);
      later(newState.doc, (doc, unchanged, lookup) => {
        prune(memory);
        prune(rebuilds);
        // One update for all of them: a deletion can have dismissed hundreds.
        withBrowser(ydoc, () => {
          for (const [id, memo] of memory) {
            // Read against the current doc, so a later batch in the same tick
            // cannot make the span stale. The memo stays: a redo deletes the
            // text again and dismisses it again, and a further undo restores it.
            if (!isTextDeleted(annotations.get(id))) continue;
            const back = findUndone(ydoc, doc, flatOf(doc), memo, lookup);
            if (back) writeRestore(ydoc, id, back.range, back.held);
          }
        });
        if (!undo) return;
        // A later batch in the same tick moved things: look at the whole doc
        // (only text this undo rebuilt counts either way).
        const where = unchanged
          ? region
          : { from: toFlatOffset(0), to: toFlatOffset(flatOf(doc).length) };
        // Words deleted from the text before its block was rebuilt are back, beside
        // the present anchor and inside an older one.
        // Elsewhere this undo changed nothing, and a session can have many to try.
        const start = where ? flatOffsetToPmPos(doc, where.from) : 0;
        const end = where ? flatOffsetToPmPos(doc, where.to) : 0;
        for (const id of where ? [...rebuilds.keys()] : []) {
          const live = liveSpan(ydoc, doc, (annotations.get(id) as Annotation).relRange, lookup);
          if (!live || live.to < start || live.from > end) continue;
          if (hasContent(doc, live.from, live.to)) followPast(doc, id, lookup, live);
        }
        const gone = planUndoDeletion(ydoc, annotations, doc, undo.ds, lookup);
        withBrowser(ydoc, () => {
          for (const c of gone) onUndoCandidate(doc, oldState.doc, undo.since, where, lookup, c);
        });
      });
    };

    return [
      new Plugin({
        key: autoDismissPluginKey,
        view(v) {
          view = v;
          ydoc.on("beforeTransaction", beforeUndo);
          ydoc.on("beforeObserverCalls", onYTransaction);
          return {
            destroy() {
              ydoc.off("beforeTransaction", beforeUndo);
              ydoc.off("beforeObserverCalls", onYTransaction);
              view = null;
              tracked.clear();
              retypeLeft.clear();
              cutIds.clear();
            },
          };
        },
        appendTransaction(trs, oldState, newState) {
          for (const tr of trs) {
            if (!tr.docChanged) continue;
            for (const t of tracked) {
              t.from = tr.mapping.map(t.from, 1);
              t.to = tr.mapping.map(t.to, -1);
            }
          }
          // A later round sees only what another plugin appended, against an
          // intermediate state the Y.Doc never held; the first round (the root
          // plus whatever earlier plugins appended in it, e.g. a paste rule)
          // already judged the user's edit against the state Y does hold.
          if (trs.every((tr) => tr.getMeta("appendedTransaction"))) return null;
          const kind = classifyTransactions(trs);
          if (kind === "local") onLocal(trs, oldState, newState);
          else if (kind === "undo") onUndo(oldState, newState);
          return null;
        },
      }),
    ];
  },
});
