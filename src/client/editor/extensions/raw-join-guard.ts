import { Extension, isMacOS } from "@tiptap/core";
import type { Node as PmNode, ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { isRaw } from "./markdown-html";

/**
 * Backspace and Delete never join raw source (a paragraph carrying
 * `markdownHtml`, `markdownRaw` or `markdownFrontmatter`) with an ordinary
 * textblock. The joined block keeps one side's attributes, so the other side's
 * text would save escaped (raw source turned prose) or unescaped (prose turned
 * source). Every variant of the two keys is caught here, before the core keymap
 * (Shift, Mod and Alt with either key, and macOS's Ctrl-H and Ctrl-D), so none
 * reaches `joinBackward`, `joinForward` or `deleteSelection` across the seam.
 *
 * - With the caret at the seam, the key steps the caret into the neighbour
 *   (in a `.pmd` that also shows a drawn table's source). A neighbour hidden by
 *   "Show raw markdown" being off is never entered: the key does nothing.
 * - With a selection across the seam, between sibling textblocks, the key
 *   deletes the selected text inside each block and the blocks wholly inside,
 *   keeping the two end blocks apart. Across containers (a list into a quote)
 *   the key does nothing rather than merge.
 *
 * Typing over such a selection does the same, then inserts the text where the
 * selection began. Pasting or cutting over one still goes through ProseMirror's
 * own clipboard path, the remaining way to merge across the seam.
 */
export const RawJoinGuardExtension = Extension.create({
  name: "rawJoinGuard",
  // Ahead of the core keymap, whose Backspace and Delete would join first.
  priority: 1000,

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("rawJoinGuard"),
        props: {
          handleKeyDown(view, event) {
            const dir = deleteDirection(event);
            return dir !== 0 && guardRawJoin(view, dir);
          },
          handleTextInput(view, _from, _to, text) {
            const { $from, $to } = view.state.selection;
            if ($from.pos === $to.pos) return false;
            const tr = rawJoinStep($from, $to, -1, view);
            if (tr === undefined) return false;
            if (tr) view.dispatch(tr.insertText(text, $from.pos).scrollIntoView());
            return true;
          },
        },
      }),
    ];
  },
});

/** -1 for a Backspace variant, 1 for a Delete variant, 0 for any other key. */
export function deleteDirection(e: KeyboardEvent): -1 | 0 | 1 {
  if (e.key === "Backspace") return -1;
  if (e.key === "Delete") return 1;
  // macOS's Emacs-style deletes, which the core keymap binds there only.
  if (isMacOS() && e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === "h") return -1;
    if (e.key === "d") return 1;
  }
  return 0;
}

/** True when the key was handled here (a step, a split delete, or nothing done). */
export function guardRawJoin(view: EditorView, dir: -1 | 1): boolean {
  const tr = rawJoinStep(view.state.selection.$from, view.state.selection.$to, dir, view);
  if (tr === undefined) return false;
  if (tr) view.dispatch(tr.scrollIntoView());
  return true;
}

/**
 * What the key does at a raw seam: a transaction, null to do nothing, or
 * undefined when there is no seam and the key may do its usual work.
 */
function rawJoinStep(
  $from: ResolvedPos,
  $to: ResolvedPos,
  dir: -1 | 1,
  view: EditorView,
): Transaction | null | undefined {
  const { state } = view;
  if ($from.pos === $to.pos) {
    const other = seamNeighbour($from, dir);
    if (!other) return undefined;
    if (hiddenRaw(other.node, view)) return null;
    const at = dir < 0 ? $from.before() - 1 : $from.after() + 1;
    return state.tr.setSelection(TextSelection.create(state.doc, at)); // selection-ok: a caret step into the neighbour, on the user's key
  }
  if ($from.parent === $to.parent || !$from.parent.isTextblock || !$to.parent.isTextblock) {
    return undefined;
  }
  if (!mixed(state.doc, $from.pos, $to.pos)) return undefined;
  if ($from.depth !== $to.depth || $from.node(-1) !== $to.node(-1)) return null;
  // Back to front, so each position is still good when its turn comes.
  const tr = state.tr.delete($to.start(), $to.pos);
  if ($to.before() > $from.after()) tr.delete($from.after(), $to.before());
  tr.delete($from.pos, $from.end());
  return tr.setSelection(TextSelection.create(tr.doc, $from.pos)); // selection-ok: a caret where the deleted text began, on the user's key
}

/**
 * The sibling textblock the key would join the caret's block with, when one of
 * the two is raw and the other is not and both hold text; else null.
 */
function seamNeighbour($pos: ResolvedPos, dir: -1 | 1): { node: PmNode } | null {
  const block = $pos.parent;
  if ($pos.depth === 0 || !block.isTextblock || block.content.size === 0) return null;
  if ($pos.parentOffset !== (dir < 0 ? 0 : block.content.size)) return null;
  const parent = $pos.node(-1);
  const k = $pos.index(-1) + dir;
  if (k < 0 || k >= parent.childCount) return null;
  const node = parent.child(k);
  if (!node.isTextblock || node.content.size === 0) return null;
  return isRaw(node) === isRaw(block) ? null : { node };
}

/** A raw-markdown block the "Show raw markdown" switch is hiding (editor.css). */
function hiddenRaw(node: PmNode, view: EditorView): boolean {
  const rawMd = !!node.attrs.markdownRaw || !!node.attrs.markdownFrontmatter;
  return rawMd && view.dom.closest(".hide-raw-md") !== null;
}

/** Whether the textblocks the range touches are raw and ordinary both. */
function mixed(doc: PmNode, from: number, to: number): boolean {
  let raw = false;
  let plain = false;
  doc.nodesBetween(from, to, (node) => {
    if (!node.isTextblock) return true;
    if (isRaw(node)) raw = true;
    else plain = true;
    return false;
  });
  return raw && plain;
}
