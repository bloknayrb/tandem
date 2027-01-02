/**
 * Stepping through the AI's direct edits: which ones wait, which one is shown,
 * and keeping or putting back.
 *
 * Keep deletes the record. Put back restores the text and deletes the record;
 * Ctrl+Z brings both back, because the records ride on the undo step itself.
 *
 * No runes here, so it runs under plain tests. `onChange` can fire from inside
 * a Yjs observer: the bar bridges it to `$state` with a coalescing tick.
 */

import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import { Y_MAP_AUTHORSHIP, Y_MAP_DIRECT_EDITS } from "../../../shared/constants";
import { anchorsFor, createLocator, surroundings } from "../../../shared/direct-edits/locate";
import {
  type DirectEditRecord,
  directEditsOf,
  readDirectEdit,
  signature,
} from "../../../shared/direct-edits/record";
import { withBrowser } from "../../../shared/origins";
import { SKIP_AUTO_DISMISS_META } from "../extensions/annotation-auto-dismiss";
import { authorshipPluginKey } from "../extensions/authorship";
import { type EditMark, setEditMarks } from "../extensions/direct-edit-marks";
import { catchUp } from "../read-selection-now";
import { type ColorPiece, clearColors, restoreColors } from "./colors";
import { findItems, type PmRange, pmRangeOf, putBackInto, type ReviewItem } from "./put-back";

/** How long typing has to pause before the edits are looked up again: a long document is read whole. */
const TYPING_MS = 400;
/** How soon after the first of several other changes (a remote one drops every mark). */
const CHANGE_MS = 150;

/** The key the put-back edits are kept under on an undo step. */
const UNDO_META = "tandemDirectEdits";

/** One edit on an undo step. */
interface Undoable {
  record: DirectEditRecord;
  /** The AI's colours a put-back took off its text. */
  colors: ColorPiece[];
  /** The ids of those colours while an undo has them back. */
  restored: string[];
}

/** What the last press did, for the message and its Undo. */
export interface ReviewOutcome {
  action: "keep" | "put-back";
  count: number;
  /** Undo it. False when it can no longer be undone from here. */
  undo: () => boolean;
}

export interface DirectEditsReview {
  readonly items: readonly ReviewItem[];
  readonly current: ReviewItem | null;
  /** Show the edit this many places on, wrapping round. */
  step(by: number): void;
  keep(ids: readonly string[]): ReviewOutcome | null;
  /** Null when none of them could be put back. */
  putBack(ids: readonly string[]): ReviewOutcome | null;
  destroy(): void;
}

export function createDirectEditsReview(
  editor: Editor,
  opts: { onChange: () => void; onReveal?: (item: ReviewItem) => void },
): DirectEditsReview | null {
  const ydoc = (ySyncPluginKey.getState(editor.state) as { doc?: Y.Doc } | undefined)?.doc;
  const undoManager = (
    yUndoPluginKey.getState(editor.state) as { undoManager?: Y.UndoManager } | undefined
  )?.undoManager;
  if (!ydoc || !undoManager) return null;

  const map = ydoc.getMap(Y_MAP_DIRECT_EDITS);
  let items: ReviewItem[] = [];
  let currentId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let changePending = false;
  /** Where the edits with a twin are, kept up to date between refreshes. */
  let twins: { record: DirectEditRecord; range: PmRange }[] = [];
  let destroyed = false;

  const indexOfCurrent = () => items.findIndex((item) => item.record.id === currentId);

  function find(): ReviewItem[] {
    const records = directEditsOf(ydoc!);
    return records.length > 0 ? findItems(editor.state.doc, ydoc!, records) : [];
  }

  function refresh(found = find()) {
    clearTimeout(timer);
    changePending = false;
    if (destroyed || editor.isDestroyed) return;
    const at = Math.max(0, indexOfCurrent());
    const had = items.length;
    items = found;
    twins = items.flatMap(({ record, range }) => (record.twin && range ? [{ record, range }] : []));
    if (indexOfCurrent() === -1) {
      // The one shown is gone: show what took its place.
      currentId = (items[at] ?? items.at(-1))?.record.id ?? null;
    }
    if (had > 0 || items.length > 0) {
      const marks = items.flatMap(({ record, range }): EditMark[] =>
        range ? [{ ...range, current: record.id === currentId }] : [],
      );
      editor.view.dispatch(setEditMarks(editor.state.tr, marks, items.length > 0));
    }
    opts.onChange();
  }

  const refreshLater = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!editor.isDestroyed) catchUp(editor.view);
      refresh();
    }, ms);
  };

  /** Not put off by later changes, so a run of them can't keep the marks away. */
  const refreshSoon = () => {
    if (changePending) return;
    changePending = true;
    refreshLater(CHANGE_MS);
  };

  /**
   * Of two items that read the same, Yjs drops either one when the user deletes
   * one. If that was the AI's, its anchors now sit on the user's: let them go.
   */
  function followTwins({ mapping }: Transaction) {
    const [left, deleted] = [[] as typeof twins, [] as typeof twins];
    for (const { record, range } of twins) {
      const { from, to } = range;
      const [start, end] = [mapping.mapResult(from, 1), mapping.mapResult(to, -1)];
      const went = from < to ? end.pos <= start.pos : start.deletedAcross;
      if (went) deleted.push({ record, range });
      else left.push({ record, range: { from: start.pos, to: Math.max(start.pos, end.pos) } });
    }
    twins = left;
    if (deleted.length === 0) return;
    withBrowser(ydoc!, () => {
      for (const { record } of deleted) {
        const { anchors: _another, ...rest } = record;
        if (map.has(record.id)) map.set(record.id, rest);
      }
    });
  }

  const onUpdate = ({ transaction }: { transaction: Transaction }) => {
    if (transaction.getMeta(ySyncPluginKey)) {
      twins = []; // The whole document was replaced: these positions mean nothing now.
      return refreshSoon();
    }
    followTwins(transaction);
    if (changePending) return;
    refreshLater(TYPING_MS);
  };

  function reveal() {
    const item = items[indexOfCurrent()];
    if (item) opts.onReveal?.(item);
  }

  function write(change: () => void) {
    withBrowser(ydoc!, change);
    refresh();
  }

  /** List edits again whose AI text an undo just brought back, in the colours it had. */
  function relist(undoables: readonly Undoable[]) {
    const locate = createLocator(ydoc!);
    for (const undoable of undoables) {
      const { record, colors } = undoable;
      const place = locate(record);
      if (!place || map.has(record.id)) continue;
      const range = pmRangeOf(editor.state.doc, place);
      // Fresh anchors: the old ones follow the undone text in this window only.
      const fresh = { ...record, ...surroundings(place), anchors: anchorsFor(place) };
      withBrowser(ydoc!, () => map.set(record.id, fresh));
      if (range) undoable.restored = restoreColors(ydoc!, editor.state.doc, range.from, colors);
    }
  }

  /** The other way round: a redo has just put the edits back again. */
  function unlist(undoables: readonly Undoable[]) {
    const authorship = ydoc!.getMap(Y_MAP_AUTHORSHIP);
    withBrowser(ydoc!, () => {
      for (const { record, restored } of undoables) {
        for (const id of restored) authorship.delete(id);
        // A newer edit of the AI's may have taken this one in: that one still waits.
        const now = readDirectEdit(record.id, map.get(record.id));
        if (now && signature(now.after) === signature(record.after)) map.delete(record.id);
      }
    });
  }

  const onPopped = (event: {
    stackItem: { meta: Map<unknown, unknown> };
    type: "undo" | "redo";
  }) => {
    const undoables = event.stackItem.meta.get(UNDO_META) as Undoable[] | undefined;
    if (!undoables) return;
    // Undoing made the matching redo step, and the other way round: it carries them on.
    const other = event.type === "undo" ? undoManager.redoStack : undoManager.undoStack;
    other.at(-1)?.meta.set(UNDO_META, undoables);
    if (event.type === "undo") relist(undoables);
    else unlist(undoables);
    refreshSoon();
  };

  // The first look comes on its own as well, as the document opens.
  catchUp(editor.view);
  map.observe(refreshSoon);
  editor.on("update", onUpdate);
  undoManager.on("stack-item-popped", onPopped);
  refresh();

  return {
    get items() {
      return items;
    },
    get current() {
      return items[indexOfCurrent()] ?? null;
    },

    step(by) {
      items = find();
      if (items.length === 0) return refresh(items);
      const next = (Math.max(0, indexOfCurrent()) + by + items.length) % items.length;
      currentId = items[next].record.id;
      refresh(items);
      reveal();
    },

    keep(ids) {
      const kept = new Map(ids.filter((id) => map.has(id)).map((id) => [id, map.get(id)]));
      if (kept.size === 0) {
        refresh(); // Another window was first.
        return null;
      }
      write(() => {
        for (const id of kept.keys()) map.delete(id);
      });
      reveal();
      return {
        action: "keep",
        count: kept.size,
        undo() {
          if (destroyed) return false;
          currentId = [...kept.keys()][0];
          write(() => {
            for (const [id, value] of kept) if (!map.has(id)) map.set(id, value);
          });
          return true;
        },
      };
    },

    putBack(ids) {
      if (!editor.isEditable) return null;
      // Taking off the colors below draws them again, which must find nothing left to read:
      // text brought in there would be missing from `tr`.
      catchUp(editor.view);
      if (destroyed || editor.isDestroyed) return null;
      // Looked up again on the press, never taken from the last refresh.
      items = find();
      const { state } = editor;
      const tr = state.tr;
      const done = putBackInto(
        tr,
        items.filter((item) => ids.includes(item.record.id)),
      );
      if (done.length === 0) {
        refresh(items);
        return null;
      }
      // Its own undo step, not merged with the typing before or after it.
      undoManager.stopCapturing();
      const depth = undoManager.undoStack.length;
      const colors = clearColors(
        ydoc,
        state.doc,
        done.filter((item) => item.changed === "text").map((item) => item.range),
      );
      // The restored text is nobody's new writing, and not the user deleting some.
      tr.setMeta(authorshipPluginKey, { type: "put-back" }).setMeta(SKIP_AUTO_DISMISS_META, true);
      editor.view.dispatch(tr);
      if (editor.state.doc === state.doc) {
        // Refused by another plugin, such as the one that keeps a document within its size limit.
        for (const { range } of done) {
          restoreColors(ydoc, state.doc, range.from, colors.get(range) ?? []);
        }
        refresh();
        return null;
      }
      const undoables = done.map(
        ({ record, range }): Undoable => ({
          record,
          colors: colors.get(range) ?? [],
          restored: [],
        }),
      );
      const undoStep = undoManager.undoStack.at(-1);
      if (undoManager.undoStack.length > depth) undoStep?.meta.set(UNDO_META, undoables);
      undoManager.stopCapturing();
      write(() => {
        for (const { record } of undoables) map.delete(record.id);
      });
      reveal();
      return {
        action: "put-back",
        count: undoables.length,
        undo() {
          // Only while it is still the last thing done, or this would undo something else.
          if (destroyed || undoStep?.meta.get(UNDO_META) !== undoables) return false;
          if (undoManager.undoStack.at(-1) !== undoStep) return false;
          currentId = undoables[0].record.id;
          undoManager.undo();
          refresh();
          reveal();
          return true;
        },
      };
    },

    destroy() {
      destroyed = true;
      clearTimeout(timer);
      map.unobserve(refreshSoon);
      editor.off("update", onUpdate);
      undoManager.off("stack-item-popped", onPopped);
      if (!editor.isDestroyed) editor.view.dispatch(setEditMarks(editor.state.tr, [], false));
    },
  };
}
