import {
  defaultDeleteFilter,
  defaultProtectedNodes,
  type getRelativeSelection,
  type ProsemirrorBinding,
  ySyncPluginKey,
} from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { Y_MAP_CONTENT_REPLACED, Y_MAP_DOCUMENT_META } from "../../shared/constants.js";

/**
 * The editor's undo manager: `Y.UndoManager` with its undo step rewritten, for
 * faults in two libraries. Each has a test in `text-undo-manager.test.ts` that
 * fails once the library no longer has it.
 *
 * Yjs 13.6.33 (and its main branch, 2026-12-30) loses or shuffles text after an
 * undone deletion is edited again. Undoing a deletion does not revive the
 * deleted item. Yjs inserts a COPY and leaves a pointer on the original
 * (`item.redone`, the id of the copy's first character). The user's next edit
 * can split that copy, and its pieces can be deleted and copied again. Yjs
 * follows the pointer to the first piece only (its own `followRedone` carries
 * the note "should return several items"), so:
 *
 *  1. undoing the ORIGINAL insertion removes the first piece and leaves the
 *     rest: "One two three four five." comes back with a paragraph "five.";
 *  2. text put back beside a split copy lands after its first piece instead of
 *     its last, so words change places.
 *
 * Both are fixed by following the pointer for every character of the item.
 * `item.redone` keeps Yjs's meaning, because `annotation-auto-dismiss` and Yjs's
 * own relative positions follow it. Two smaller differences are noted where
 * they are: `placeInMap`, and `copyBack` for a parent that is gone.
 *
 * y-tiptap 3.0.9 puts the cursor in the wrong place: see `aimCursor`.
 *
 * One per document, whichever editor shows it: see `undoHistoryOf`.
 */
export class TextUndoManager extends Y.UndoManager {
  /** The editor showing the document now, where an undo puts the cursor. */
  private shown: ShownEditor | null = null;
  private readonly onForget: (() => void)[] = [];
  private plainText = false;

  /** Set up as `yUndoPlugin` sets up its own. Use `undoHistoryOf`. */
  constructor(fragment: Y.XmlFragment) {
    super(fragment, {
      trackedOrigins: new Set([ySyncPluginKey]),
      deleteFilter: (item) => defaultDeleteFilter(item, defaultProtectedNodes),
      captureTransaction: (tr) => tr.meta.get("addToHistory") !== false,
    });
    this.on("stack-item-added", ({ stackItem }) => {
      stackItem.meta.set(CURSOR, this.shown?.lastSelection() ?? null);
    });
  }

  /** An editor shows the document. Answers what to call when it closes. */
  attach(editor: ShownEditor): () => void {
    this.shown = editor;
    return () => {
      if (this.shown === editor) this.shown = null;
    };
  }

  override undo(): StackItem | null {
    return popStep(this, "undo", this.shown?.binding);
  }

  /** Undoes `step` if it is the newest one, and never an earlier one in its place. */
  undoOnly(step: StackItem): StackItem | null {
    return popStep(this, "undo", this.shown?.binding, step);
  }

  override redo(): StackItem | null {
    return popStep(this, "redo", this.shown?.binding);
  }

  /**
   * Each new edit calls this for the redo steps alone. Not done by listening to
   * Yjs's `stack-cleared`, which says nothing when there was no step to clear.
   */
  override clear(undoSteps = true, redoSteps = true): void {
    super.clear(undoSteps, redoSteps);
    if (undoSteps) for (const forget of this.onForget) forget();
  }

  /** Runs `forget` with every clear: for what is remembered only for an undo. */
  whenCleared(forget: () => void): void {
    this.onForget.push(forget);
  }

  /**
   * A plain text file can't hold a line break inside a paragraph, a heading or a
   * list, and an undo could put one back that Save As took out. So the history
   * ends when the document becomes plain text, and not each time it is shown.
   */
  setPlainText(plainText: boolean): void {
    if (plainText && !this.plainText) this.clear();
    this.plainText = plainText;
  }
}

const histories = new WeakMap<Y.Doc, TextUndoManager>();

/**
 * The document's one undo history, which lasts as long as the Y.Doc. Every tab
 * switch, source view and editor setting makes a new editor for the same Y.Doc,
 * and the user expects Ctrl+Z to reach what they typed in the one before.
 *
 * It is dropped when the server replaces the whole content (a reload, a restore,
 * a source view's apply): its steps would put pieces of the old text into the
 * new one. That is watched here and not by the editor, because the document can
 * be replaced while another tab is open.
 */
export function undoHistoryOf(ydoc: Y.Doc): TextUndoManager {
  const known = histories.get(ydoc);
  if (known) return known;
  const history = new TextUndoManager(ydoc.getXmlFragment("default"));
  histories.set(ydoc, history);
  ydoc.getMap(Y_MAP_DOCUMENT_META).observe((event) => {
    if (event.keysChanged.has(Y_MAP_CONTENT_REPLACED)) history.clear();
  });
  return history;
}

/** The key on an undo step of the selection there was before it. */
const CURSOR = Symbol("cursor");

type ShownEditor = {
  binding: ProsemirrorBinding;
  /** The selection before the newest transaction. */
  lastSelection: () => RelativeSelection | null;
};
type StackItem = Y.UndoManager["undoStack"][number];
/** What a `stack-item-popped` listener gets. */
export type PoppedStep = {
  stackItem: StackItem;
  type: "undo" | "redo";
  /** The step this one made for the way back. None when nothing visible changed. */
  opposite?: StackItem | null; // Optional only because Yjs types its event without it.
};
type Struct = Y.Item | Y.GC;
type Place = { left: Y.Item | null; right: Y.Item | null };
type RelativeSelection = ReturnType<typeof getRelativeSelection>;

/** The structs now holding `length` characters from `id` on, split at both ends. */
function structsIn(tr: Y.Transaction, id: Y.ID, length: number): Struct[] {
  const end = id.clock + length;
  Y.getItemCleanEnd(tr, tr.doc.store, Y.createID(id.client, end - 1));
  const out: Struct[] = [];
  for (let clock = id.clock; clock < end; ) {
    const struct: Struct = Y.getItemCleanStart(tr, Y.createID(id.client, clock));
    out.push(struct);
    clock = struct.id.clock + struct.length;
  }
  return out;
}

/** The pieces of the copy an undo made of `item`, in text order. */
function copiesOf(tr: Y.Transaction, item: Y.Item): Y.Item[] {
  if (item.redone === null) return [];
  return structsIn(tr, item.redone, item.length).filter((s) => s instanceof Y.Item);
}

/** Every piece that now stands for `item`, following copies of copies. */
function latestOf(tr: Y.Transaction, item: Y.Item): Y.Item[] {
  const out: Y.Item[] = [];
  // A list, not recursion: each undo and redo of the same step adds a level.
  const todo = [item];
  for (let next = todo.pop(); next; next = todo.pop()) {
    if (next.redone === null) out.push(next);
    else todo.push(...copiesOf(tr, next).reverse());
  }
  return out;
}

const parentItemOf = (item: Y.Item): Y.Item | null =>
  (item.parent as Y.AbstractType<unknown>)._item;

/**
 * The first or last piece standing for `item` inside `parent`, the newest copy
 * there, or null. A copy made in the item's own list does not count: it is a
 * neighbour in its own right, and text typed since can stand between the two.
 */
function copyIn(
  tr: Y.Transaction,
  item: Y.Item,
  parent: Y.Item | null,
  end: "first" | "last",
): Y.Item | null {
  const todo = [item];
  for (let next = todo.pop(); next; next = todo.pop()) {
    const copies = copiesOf(tr, next).filter((copy) => copy.parent !== item.parent);
    if (copies.length === 0 && parentItemOf(next) === parent) return next;
    todo.push(...(end === "first" ? copies.reverse() : copies));
  }
  return null;
}

/** Where a copy of `item` goes among the children of `parent` (a list, not an attribute). */
function placeInList(tr: Y.Transaction, item: Y.Item, parent: Y.Item | null): Place {
  if (parentItemOf(item) === parent) return { left: item.left, right: item };
  // Its parent was copied too. Go beside the nearest neighbour that has a copy there.
  for (let near = item.left; near !== null; near = near.left) {
    if (near.redone === null) continue;
    const left = copyIn(tr, near, parent, "last");
    if (left) return { left, right: left.right };
  }
  for (let near = item.right; near !== null; near = near.right) {
    if (near.redone === null) continue;
    const right = copyIn(tr, near, parent, "first");
    if (right) return { left: right.left, right };
  }
  return { left: null, right: null };
}

const deletedInStack = (stack: StackItem[], id: Y.ID) =>
  stack.some((s) => Y.isDeleted(s.deletions, id));

/**
 * Where a copy of an attribute's old value goes, or null when someone else has
 * set the attribute since. Yjs's rule with one clause added: a deleted value of
 * the user's own never counts as someone else's. Yjs took it for that once it
 * was gone from every undo step, and undid an earlier, unrelated step instead.
 */
function placeInMap(
  tr: Y.Transaction,
  item: Y.Item,
  parent: Y.Item | null,
  map: Map<string, Y.Item>,
  um: Y.UndoManager,
  insertions: StackItem["insertions"],
): Place | null {
  let left = item;
  while (
    left.right !== null &&
    (left.right.redone ||
      (left.right.deleted && left.right.id.client === tr.doc.clientID) ||
      Y.isDeleted(insertions, left.right.id) ||
      deletedInStack(um.undoStack, left.right.id) ||
      deletedInStack(um.redoStack, left.right.id))
  ) {
    left = left.right;
    while (left.redone) left = Y.getItemCleanStart(tr, left.redone);
  }
  if (left.right !== null) return null;
  if (parentItemOf(left) === parent) return { left, right: null };
  return { left: map.get(item.parentSub as string) ?? null, right: null };
}

/**
 * Yjs's `redoItem`: insert a copy of a deleted item, its deleted parents first.
 * False when it cannot come back.
 */
function copyBack(
  tr: Y.Transaction,
  item: Y.Item,
  toCopy: Set<Y.Item>,
  insertions: StackItem["insertions"],
  um: Y.UndoManager,
): boolean {
  if (item.redone !== null) return true;
  let parent = parentItemOf(item);
  if (parent?.deleted) {
    if (parent.redone === null && !toCopy.has(parent)) return false;
    if (!copyBack(tr, parent, toCopy, insertions, um)) return false;
    [parent] = latestOf(tr, parent);
    // Another client deleted the copy, and Yjs has let go of its content.
    if (!parent) return false;
  }
  const type =
    parent === null
      ? (item.parent as Y.AbstractType<unknown>)
      : (parent.content as Y.ContentType).type;

  const place =
    item.parentSub === null
      ? placeInList(tr, item, parent)
      : placeInMap(tr, item, parent, type._map, um, insertions);
  if (!place) return false;
  insertCopy(tr, item, type, place);
  return true;
}

function insertCopy(
  tr: Y.Transaction,
  item: Y.Item,
  type: Y.AbstractType<unknown>,
  { left, right }: Place,
) {
  const { clientID, store } = tr.doc;
  const id = Y.createID(clientID, Y.getState(store, clientID));
  const copy = new Y.Item(
    id,
    left,
    left?.lastId ?? null,
    right,
    right?.id ?? null,
    type,
    item.parentSub,
    item.content.copy(),
  );
  item.redone = id;
  // Never garbage collected while an undo step can reach it (Yjs's `keepItem`).
  for (let it: Y.Item | null = copy; it !== null && !it.keep; it = parentItemOf(it)) it.keep = true;
  copy.integrate(tr, 0);
}

/**
 * Yjs's `popStackItem` for one step: what it deleted is copied back, what it
 * inserted is deleted. False when nothing was left to change.
 *
 * Following a copy can split any item, so neither list may hold on to items
 * across the copying: the half split off would be missed.
 */
function applyStep(tr: Y.Transaction, um: Y.UndoManager, step: StackItem): boolean {
  const inScope = (item: Y.Item) =>
    um.scope.some((s) => Y.isParentOf(s as Y.AbstractType<unknown>, item));
  const itemsIn = (set: StackItem["insertions"]) => {
    const items: Y.Item[] = [];
    Y.iterateDeletedStructs(tr, set, (s) => {
      if (s instanceof Y.Item) items.push(s);
    });
    return items;
  };

  let changed = false;
  // Not what this same step inserted: it came and went within the step.
  const toCopy = new Set(
    itemsIn(step.deletions).filter((s) => inScope(s) && !Y.isDeleted(step.insertions, s.id)),
  );
  const ranges = [...toCopy].map(({ id, length }) => ({ id, end: id.clock + length }));
  for (const { id, end } of ranges) {
    for (let clock = id.clock; clock < end; ) {
      const item = Y.getItemCleanStart(tr, Y.createID(id.client, clock));
      if (copyBack(tr, item, toCopy, step.insertions, um)) changed = true;
      clock = item.id.clock + item.length;
    }
  }
  const toDelete = itemsIn(step.insertions)
    .flatMap((item) => latestOf(tr, item))
    .filter((item) => !item.deleted && inScope(item));
  // Children before parents, so the filter sees what is left in a parent.
  for (const item of toDelete.reverse()) {
    if (!um.deleteFilter(item)) continue;
    item.delete(tr);
    changed = true;
  }
  return changed;
}

/** Where a step's own cursor is now, or null when the text it was in is gone. */
function cursorBefore(doc: Y.Doc, { head }: RelativeSelection): Y.RelativePosition | null {
  const place = head && Y.createAbsolutePositionFromRelativePosition(head, doc);
  if (!place) return null;
  for (let it = place.type._item; it !== null; it = parentItemOf(it)) if (it.deleted) return null;
  return head;
}

const sameSelection = (a: RelativeSelection, b: RelativeSelection) =>
  a.type === b.type &&
  Y.compareRelativePositions(a.anchor, b.anchor) &&
  Y.compareRelativePositions(a.head, b.head);

/**
 * Has the editor put the cursor back where it was before `step`, and returns
 * the selection there is now, for the opposite step to put back.
 *
 * `yUndoPlugin` 3.0.9 hands a step's selection over after the text has changed,
 * so it took effect on the NEXT change: the cursor landed near the step undone
 * before this one, and a position past the end of a shortened document threw
 * with the text half undone. y-tiptap 3.3 does as here by itself, for one editor.
 *
 * A cursor, not the range that was selected: once the user has left a selection,
 * it must not be reported to the AI again, or be replaced by the next key they
 * type. (One they have not left stays: bold, then undo.) And only while they are
 * in the text: the Undo button can be pressed with a comment half written, and
 * that comment follows the selection.
 */
function aimCursor(
  doc: Y.Doc,
  step: StackItem,
  binding: ProsemirrorBinding | undefined,
): RelativeSelection | null {
  const before = step.meta.get(CURSOR) as RelativeSelection | null | undefined;
  const now: RelativeSelection | null = binding?.beforeTransactionSelection ?? null;
  if (!binding || !before || !now || !binding.prosemirrorView?.hasFocus()) return now;
  const head = cursorBefore(doc, before);
  if (!head) return now;
  const target = sameSelection(before, now) ? now : { ...now, type: "text", anchor: head, head };
  // The plain offsets are the binding's fallback, and were read in another
  // state of the document than the one it would check them against.
  const place: unknown = { ...target, absAnchor: null, absHead: null };
  binding.beforeTransactionSelection = place as RelativeSelection;
  return now;
}

/** Undo or redo the newest step that still changes anything, or `only` that one. */
function popStep(
  um: Y.UndoManager,
  type: "undo" | "redo",
  binding: ProsemirrorBinding | undefined,
  only?: StackItem,
): StackItem | null {
  const [from, to] =
    type === "undo" ? (["undoStack", "redoStack"] as const) : (["redoStack", "undoStack"] as const);
  let selection: RelativeSelection | null = null;
  let changedParentTypes: Y.Transaction["changedParentTypes"] = new Map();
  const flag = type === "undo" ? "undoing" : "redoing";
  um[flag] = true;
  const newest = um[to].at(-1);
  try {
    // The manager is the origin, as in Yjs: that is how y-tiptap knows an undo.
    um.doc.transact((tr) => {
      ({ changedParentTypes } = tr);
      while (um[from].length > 0 && um.currStackItem === null) {
        if (only && um[from].at(-1) !== only) break;
        const step = um[from].pop() as StackItem;
        if (applyStep(tr, um, step)) um.currStackItem = step;
      }
      for (const [parent, keys] of tr.changed) {
        if (keys.has(null) && parent._searchMarker) parent._searchMarker.length = 0;
      }
      if (um.currStackItem) selection = aimCursor(um.doc, um.currStackItem, binding);
    }, um);
    const step = um.currStackItem;
    if (step === null) return null;
    // None is added when nothing visible changed: the newest is an earlier step's.
    const top = um[to].at(-1) ?? null;
    const opposite = top === newest ? null : top;
    opposite?.meta.set(CURSOR, selection);
    const event = { stackItem: step, type, changedParentTypes, origin: um, opposite };
    um.emit("stack-item-popped", [event satisfies PoppedStep, um]);
    return step;
  } finally {
    // Left set by a listener that throws, no later undo would run.
    um.currStackItem = null;
    um[flag] = false;
  }
}
