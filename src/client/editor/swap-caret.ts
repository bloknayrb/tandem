import type { Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

/**
 * The caret and the focus, carried from the editor a server restart replaces to
 * the one that takes its place (`yjsSync.svelte.ts`'s rebuild).
 */

interface HeldCaret {
  documentId: string;
  doc: PmNode;
  selection: Selection;
  focused: boolean;
}

let live: { documentId: string; view: EditorView } | null = null;
let held: HeldCaret | null = null;

/** The one editor on screen. Returns the way to take it off again. */
export function setLiveEditor(documentId: string, view: EditorView): () => void {
  const entry = { documentId, view };
  live = entry;
  return () => {
    if (live === entry) live = null;
  };
}

export function liveEditorIsComposing(): boolean {
  return live !== null && !live.view.isDestroyed && live.view.composing;
}

/**
 * Run `swap`, during which the editor on screen is replaced. Held only for that
 * long, so that a tab opened later is not given an old caret or the focus.
 */
export function withCaretHeld(swap: () => void): void {
  if (live && !live.view.isDestroyed) {
    const { documentId, view } = live;
    const { doc, selection } = view.state;
    held = { documentId, doc, selection, focused: view.hasFocus() };
  }
  try {
    swap();
  } finally {
    held = null;
  }
}

/** Whether a new editor for `documentId` should take the focus and start at the top. */
export function startsAtTop(documentId: string): boolean {
  return held === null || (held.focused && held.documentId !== documentId);
}

/** Where the caret is in a new editor: at the first text there is. */
export const startOf = (doc: PmNode): Selection =>
  Selection.findFrom(doc.resolve(0), 1, true) ?? Selection.atStart(doc);

/**
 * The caret and the focus to where a new editor starts. Not Tiptap's `autofocus`,
 * which selects the picture a document starts with, as a click on it does, and
 * scrolls down to its end.
 */
export function focusStart(editor: Editor): void {
  const { doc, tr } = editor.state;
  editor.view.dispatch(tr.setSelection(startOf(doc))); // selection-ok: where a new editor starts
  editor.commands.focus(null, { scrollIntoView: false });
}

/** Put the caret, and the focus if the old editor had it, into its replacement. */
export function restoreHeldCaret(documentId: string, view: EditorView): void {
  if (held?.documentId !== documentId) return;
  const selection = sameSelection(held, view.state.doc);
  // Not scrolled into view: App.svelte restores the scroll position.
  view.dispatch(view.state.tr.setSelection(selection).setMeta("addToHistory", false)); // selection-ok: the user's own, carried over
  if (held.focused) view.focus();
}

function sameSelection({ doc: old, selection }: HeldCaret, doc: PmNode): Selection {
  if (old.eq(doc)) {
    const { anchor, head } = selection;
    return TextSelection.between(doc.resolve(anchor), doc.resolve(head)); // selection-ok: the user's own
  }
  return TextSelection.near(doc.resolve(mapCaret(old, selection.head, doc)));
}

/**
 * Where `pos` in `old` is in `doc`, which may lack what was typed while the
 * server was away: in the top-level block nearest by position that has the same
 * text, else the one at the same place, no further in than the two agree.
 */
export function mapCaret(old: PmNode, pos: number, doc: PmNode): number {
  if (doc.childCount === 0) return 0;
  const index = Math.min(old.resolve(pos).index(0), old.childCount - 1);
  const block = old.child(index);
  const target = nearestSame(block, index, doc) ?? Math.min(index, doc.childCount - 1);
  const start = doc.resolve(0).posAtIndex(target, 0);
  const within = pos - old.resolve(0).posAtIndex(index, 0) - 1;
  const agree = agreeUpTo(flatten(block), flatten(doc.child(target)), within);
  return start + 1 + Math.min(within, agree);
}

/**
 * How far `kept` has the text `typed` has. When it only lacks one stretch of it,
 * several places can be where that stretch began (its first letters may be those
 * of the word after it). It is the one that puts its end at `caret`, or the
 * nearest to that: the user was typing there.
 */
function agreeUpTo(typed: string, kept: string, caret: number): number {
  let before = 0;
  while (before < kept.length && typed[before] === kept[before]) before++;
  let after = 0;
  while (after < kept.length && typed.at(-1 - after) === kept.at(-1 - after)) after++;
  if (before + after < kept.length) return before;
  const began = caret - (typed.length - kept.length);
  return Math.max(kept.length - after, Math.min(before, began));
}

/**
 * The content of `node` with one character for each position in it. Not
 * `findDiffStart`, which stops where a mark does, or where one text was typed
 * by somebody else.
 */
function flatten(node: PmNode): string {
  let text = "";
  node.forEach((child) => {
    if (child.isText) text += child.text;
    else if (child.isLeaf) text += "\ufffc";
    else text += `\u0001${flatten(child)}\u0002`;
  });
  return text;
}

function nearestSame(block: PmNode, index: number, doc: PmNode): number | null {
  if (block.textContent === "") return null;
  for (let away = 0; away < Math.max(doc.childCount, index + 1); away++) {
    for (const at of [index - away, index + away]) {
      const node = doc.maybeChild(at);
      if (node && node.type === block.type && node.textContent === block.textContent) return at;
    }
  }
  return null;
}
