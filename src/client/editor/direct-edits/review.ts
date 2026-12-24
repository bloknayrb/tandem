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
import { ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import { Y_MAP_DIRECT_EDITS } from "../../../shared/constants";
import { anchorsFor, createLocator, surroundings } from "../../../shared/direct-edits/locate";
import { type DirectEditRecord, readDirectEdit } from "../../../shared/direct-edits/record";
import { withBrowser } from "../../../shared/origins";
import { SKIP_AUTO_DISMISS_META } from "../extensions/annotation-auto-dismiss";
import { authorshipPluginKey } from "../extensions/authorship";
import { type EditMark, setEditMarks } from "../extensions/direct-edit-marks";
import { clearColors, colorAsAi } from "./colors";
import { findItems, pmRangeOf, putBackInto, type ReviewItem } from "./put-back";

/** How long typing has to pause before the edits are looked up again. */
const REFRESH_MS = 150;

/** The key the put-back records are kept under on an undo step. */
const UNDO_META = "tandemDirectEdits";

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
  let destroyed = false;

  const indexOfCurrent = () => items.findIndex((item) => item.record.id === currentId);

  function find(): ReviewItem[] {
    const records: DirectEditRecord[] = [];
    map.forEach((value, key) => {
      const record = readDirectEdit(key, value);
      if (record) records.push(record);
    });
    return records.length > 0 ? findItems(editor.state.doc, ydoc!, records) : [];
  }

  function refresh() {
    clearTimeout(timer);
    timer = undefined;
    if (destroyed || editor.isDestroyed) return;
    const at = Math.max(0, indexOfCurrent());
    const had = items.length;
    items = find();
    if (indexOfCurrent() === -1) {
      // The one shown is gone: show what took its place.
      currentId = (items[at] ?? items.at(-1))?.record.id ?? null;
    }
    if (had > 0 || items.length > 0) {
      const marks = items.flatMap(({ record, range }): EditMark[] =>
        range ? [{ ...range, current: record.id === currentId }] : [],
      );
      editor.view.dispatch(setEditMarks(editor.state.tr, marks));
    }
    opts.onChange();
  }

  const refreshSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, REFRESH_MS);
  };

  function reveal() {
    const item = items[indexOfCurrent()];
    if (item) opts.onReveal?.(item);
  }

  function write(change: () => void) {
    withBrowser(ydoc!, change);
    refresh();
  }

  /** List edits again whose AI text an undo just brought back, and colour it as the AI's. */
  function relist(records: readonly DirectEditRecord[]) {
    const locate = createLocator(ydoc!);
    for (const record of records) {
      const place = locate(record);
      if (!place || map.has(record.id)) continue;
      const range = pmRangeOf(editor.state.doc, place);
      // Fresh anchors: the old ones follow the undone text in this window only.
      const fresh = { ...record, ...surroundings(place), anchors: anchorsFor(place) };
      withBrowser(ydoc!, () => map.set(record.id, fresh));
      if (range) colorAsAi(ydoc!, editor.state.doc, range);
    }
  }

  const onPopped = (event: {
    stackItem: { meta: Map<unknown, unknown> };
    type: "undo" | "redo";
  }) => {
    const records = event.stackItem.meta.get(UNDO_META) as DirectEditRecord[] | undefined;
    if (!records) return;
    // Undoing made the matching redo step, and the other way round: it carries them on.
    const other = event.type === "undo" ? undoManager.redoStack : undoManager.undoStack;
    other.at(-1)?.meta.set(UNDO_META, records);
    if (event.type === "undo") relist(records);
    else {
      withBrowser(ydoc, () => {
        for (const { id } of records) map.delete(id);
      });
    }
    refreshSoon();
  };

  map.observe(refreshSoon);
  editor.on("update", refreshSoon);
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
      if (items.length === 0) return refresh();
      const next = (Math.max(0, indexOfCurrent()) + by + items.length) % items.length;
      currentId = items[next].record.id;
      refresh();
      reveal();
    },

    keep(ids) {
      const kept = new Map(ids.filter((id) => map.has(id)).map((id) => [id, map.get(id)]));
      if (kept.size === 0) return null;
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
      // Looked up again on the press, never taken from the last refresh.
      items = find();
      const { state } = editor;
      const tr = state.tr;
      const done = putBackInto(
        tr,
        items.filter((item) => ids.includes(item.record.id)),
      );
      if (done.length === 0) {
        refresh();
        return null;
      }
      // Its own undo step, not merged with the typing before or after it.
      undoManager.stopCapturing();
      const depth = undoManager.undoStack.length;
      clearColors(
        ydoc,
        state.doc,
        done.map((item) => item.range!),
      );
      // The restored text is nobody's new writing, and not the user deleting some.
      tr.setMeta(authorshipPluginKey, { type: "put-back" }).setMeta(SKIP_AUTO_DISMISS_META, true);
      editor.view.dispatch(tr);
      const records = done.map((item) => item.record);
      const undoStep = undoManager.undoStack.at(-1);
      if (undoManager.undoStack.length > depth) undoStep?.meta.set(UNDO_META, records);
      undoManager.stopCapturing();
      write(() => {
        for (const { id } of records) map.delete(id);
      });
      reveal();
      return {
        action: "put-back",
        count: records.length,
        undo() {
          // Only while it is still the last thing done, or this would undo something else.
          if (destroyed || undoStep?.meta.get(UNDO_META) !== records) return false;
          if (undoManager.undoStack.at(-1) !== undoStep) return false;
          currentId = records[0].id;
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
      editor.off("update", refreshSoon);
      undoManager.off("stack-item-popped", onPopped);
      if (!editor.isDestroyed) editor.view.dispatch(setEditMarks(editor.state.tr, []));
    },
  };
}
