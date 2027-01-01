import { Extension, isMacOS } from "@tiptap/core";
import type { Node as PmNode, ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { ReplaceAroundStep, ReplaceStep } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { directiveLine, isCloserLine } from "../../../shared/pmd/block-starts.js";
import { COLLAPSED_CLASS, SOURCE_CLASS } from "./frontmatter-view";
import { RAW_ATTRS } from "./markdown-html";

/**
 * No edit joins text of one kind into a textblock of another: ordinary text,
 * an HTML block (`markdownHtml`), raw markdown (`markdownRaw`) and frontmatter
 * (`markdownFrontmatter`). The joined block keeps the first block's attributes,
 * so the second block's surviving text would save as the wrong kind: raw
 * source escaped as prose, prose unescaped as source, an HTML line glued into
 * the frontmatter. A join that carries no text across (an empty block, or a
 * deletion that takes the rest of the second block) is fine and goes ahead.
 *
 * Every variant of the two keys is caught here, before the core keymap
 * (Shift, Mod and Alt with either key, and macOS's Ctrl-H and Ctrl-D), so none
 * reaches `joinBackward`, `joinForward` or `deleteSelection` across the seam.
 *
 * - With the caret at the seam, the key steps the caret into the neighbour
 *   (in a `.pmd` that also shows a drawn table's source). A neighbour hidden by
 *   "Show raw markdown" being off is never entered: the key does nothing.
 * - With a selection across the seam, between sibling textblocks, the key
 *   deletes the selected text inside each block and the blocks wholly inside,
 *   keeping the two end blocks apart, and a directive's fence lines with them
 *   (`tailStart`). Across containers (a list into a quote)
 *   the key does nothing rather than merge.
 *
 * Typing over such a selection does the same, then inserts the text where the
 * selection began (caught at the key press, ahead of Tiptap's input rules). With
 * the key, a selection from a block's very start takes that block whole, as an
 * ordinary delete would; typing keeps it, emptied, to take the text, and an
 * emptied raw block becomes ordinary first, so the text is never saved as source.
 *
 * Every other way to replace across the seam (Enter, an input rule, IME or
 * Android input, paste, cut, drop, a suggestion's Accept), and a paste of more
 * than one block inside a raw block with text after the caret, is refused outright by
 * `filterTransaction` (`joinsRaw`), and a caller that must know checks that the
 * document changed. Cut is the exception: it copies, then deletes as Backspace
 * would. A refused DOM-born change is redrawn: the DOM observer marked the
 * touched views dirty, and `updateState` with the unchanged state (called
 * here, since Tiptap skips it for a refused transaction) rebuilds every view
 * that no longer matches. A remote step
 * (`ySync`) is never refused: it is already in the shared document.
 */
export const RawJoinGuardExtension = Extension.create({
  name: "rawJoinGuard",
  // Ahead of the core keymap, whose Backspace and Delete would join first.
  priority: 1000,

  addProseMirrorPlugins() {
    let current: EditorView | null = null;
    return [
      new Plugin({
        key: new PluginKey("rawJoinGuard"),
        view(view) {
          current = view;
          return { destroy: () => void (current = null) };
        },
        filterTransaction: (tr) => {
          if (!joinsRaw(tr)) return true;
          // Tiptap returns before `updateState` when its root transaction is
          // filtered out, so a change the browser already made would stay on
          // screen. Redraw once the dispatch is over.
          const view = current;
          if (view) queueMicrotask(() => redraw(view));
          return false;
        },
        props: {
          handleKeyDown(view, event) {
            const dir = deleteDirection(event);
            return dir !== 0 && guardRawJoin(view, dir);
          },
          // Typing goes here first: Tiptap's input rules sit ahead of every
          // extension's `handleTextInput`, and one that matched across the seam
          // would have its change refused and the keystroke lost.
          handleKeyPress(view, event) {
            if (!event.charCode || (event.ctrlKey && !event.altKey) || event.metaKey) return false;
            const text = String.fromCharCode(event.charCode);
            if (/[\r\n]/.test(text)) return false; // as ProseMirror's own keypress skips it
            const { from, to } = view.state.selection;
            return typeOver(view, from, to, text, false);
          },
          // DOM-observed input (IME, Android, autocorrect), by the changed range.
          handleTextInput: (view, from, to, text) => typeOver(view, from, to, text, true),
          handleDOMEvents: {
            // ProseMirror's cut writes the clipboard, then deletes the selection,
            // which the filter refuses at a seam. The split delete follows it, so
            // Cut moves text the way Backspace removes it; across containers,
            // where Backspace does nothing, Cut does nothing either.
            cut(view, event) {
              // ProseMirror's own cut runs only in an editable view.
              if (!view.editable) return false;
              const { state } = view;
              const { $from, $to } = state.selection;
              if ($from.pos === $to.pos) return false;
              const tr = rawJoinStep($from, $to, -1, view);
              if (tr === undefined) return false;
              if (!tr) {
                event.preventDefault();
                return true;
              }
              queueMicrotask(() => {
                if (view.state === state) view.dispatch(tr.setMeta("uiEvent", "cut"));
              });
              return false;
            },
          },
        },
      }),
    ];
  },
});

/**
 * -1 for a key the core keymap deletes backward with, 1 for one it deletes
 * forward with, 0 for any other. On macOS that adds Ctrl-H (back), Ctrl-D,
 * Option-D and Ctrl-Option-Backspace (forward), as Tiptap's mac keymap binds them.
 */
export function deleteDirection(e: KeyboardEvent): -1 | 0 | 1 {
  const mac = isMacOS();
  if (e.key === "Backspace") return mac && e.ctrlKey && e.altKey ? 1 : -1;
  // Shift-Delete off macOS is Cut: the cut runs, and the filter judges it.
  if (e.key === "Delete") return !mac && e.shiftKey ? 0 : 1;
  return mac && !e.metaKey ? macDeleteDirection(e) : 0;
}

/** macOS's own delete keys besides Backspace and Delete. */
function macDeleteDirection(e: KeyboardEvent): -1 | 0 | 1 {
  // Tiptap's mac keymap binds none of these with Shift (Shift-Option-D types Î).
  if (e.shiftKey) return 0;
  // Option-D types a character, so it is known by its key code.
  if (e.altKey && !e.ctrlKey && e.code === "KeyD") return 1;
  if (!e.ctrlKey || e.altKey) return 0;
  // By key code, as Tiptap's keymap matches them, so Caps Lock and Shift agree.
  if (e.code === "KeyH") return -1;
  return e.code === "KeyD" ? 1 : 0;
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
  typing = false,
): Transaction | null | undefined {
  const { state } = view;
  if ($from.pos === $to.pos) {
    const other = seamNeighbour($from, dir);
    if (!other) return undefined;
    if (hiddenRaw(other.node, view) || collapsedAway(view, other.pos)) return null;
    const at = dir < 0 ? $from.before() - 1 : $from.after() + 1;
    return state.tr.setSelection(TextSelection.create(state.doc, at)); // selection-ok: a caret step into the neighbour, on the user's key
  }
  if (!crossesSeam($from, $to)) return undefined;
  if ($from.depth !== $to.depth || $from.node(-1) !== $to.node(-1)) {
    // From a block's very start the native delete takes that block whole, so
    // it merges nothing (and the filter still judges it).
    return $from.pos === $from.start() ? undefined : null;
  }
  return splitDelete(state.tr, $from, $to, typing);
}

/**
 * Types `text` over `from`..`to` when that range crosses a seam: the split
 * delete, then the text in the block where the range began. True when handled
 * (typed, or nothing done across containers).
 */
function typeOver(
  view: EditorView,
  from: number,
  to: number,
  text: string,
  typed: boolean,
): boolean {
  if (from === to) return false;
  const { doc } = view.state;
  const tr = rawJoinStep(doc.resolve(from), doc.resolve(to), -1, view, true);
  if (tr === undefined) return false;
  if (tr) view.dispatch(tr.insertText(text, from).scrollIntoView());
  else if (typed) redraw(view); // the browser may already have typed it
  return true;
}

/**
 * Deletes a selection between sibling textblocks inside each block (and the
 * blocks wholly between), keeping the two end blocks apart. For typing
 * (`keepFirst`) the first block stays, emptied if need be, to take the text;
 * an emptied raw one becomes ordinary, so what is typed is not saved as source.
 */
function splitDelete(
  tr: Transaction,
  $from: ResolvedPos,
  $to: ResolvedPos,
  keepFirst: boolean,
): Transaction {
  // Back to front, so each position is still good when its turn comes.
  tr.delete(headEnd($to), $to.pos);
  if ($from.pos === $from.start() && !keepFirst) {
    // The first block goes whole, as an ordinary delete would take it; the last
    // keeps its text and kind.
    tr.delete($from.before(), $to.before());
    return tr.setSelection(TextSelection.create(tr.doc, $from.pos)); // selection-ok: a caret where the deleted text began, on the user's key
  }
  if ($to.before() > $from.after()) tr.delete($from.after(), $to.before());
  const end = tailStart($from);
  tr.delete($from.pos, end);
  if ($from.pos === $from.start() && end === $from.end() && kindOf($from.parent) !== "") {
    tr.setNodeMarkup($from.before(), undefined, { ...$from.parent.attrs, ...ORDINARY });
  }
  return tr.setSelection(TextSelection.create(tr.doc, $from.pos)); // selection-ok: a caret where the deleted text began, on the user's key
}

/**
 * A directive's fence lines (`::: table` … `:::`) are its structure, not text
 * the user picked: a delete that runs out of a raw block keeps its closing fence,
 * and one that runs into a raw block keeps its opening fence, so a drawn table
 * still draws. Where the end of `$from`'s block's deletion falls.
 */
function tailStart($from: ResolvedPos): number {
  const text = rawText($from.parent);
  const nl = text?.lastIndexOf("\n") ?? -1;
  if (!text || nl < 0 || !isCloserLine(text.slice(nl + 1))) return $from.end();
  return Math.max($from.pos, $from.start() + nl);
}

/** Where the deletion in `$to`'s block starts (see `tailStart`). */
function headEnd($to: ResolvedPos): number {
  const text = rawText($to.parent);
  const nl = text?.indexOf("\n") ?? -1;
  // One whose attributes are wrong just now is a fence too.
  const kind = text && nl >= 0 ? directiveLine(text.slice(0, nl))?.kind : undefined;
  if (kind !== "open" && kind !== "bad") return $to.start();
  return Math.min($to.pos, $to.start() + nl + 1);
}

/** A raw block's text, when it is plain text throughout (offsets match). */
function rawText(block: PmNode): string | null {
  if (kindOf(block) === "") return null;
  const text = block.textContent;
  return text.length === block.content.size ? text : null;
}

/**
 * Whether a local step of `tr` would leave a block's surviving text in a
 * textblock of another kind (see the module header). Three shapes reach it: a
 * replace whose range ends in another block (a join), a replace at or inside a
 * raw block whose slice ends in a new block (a multi-block paste: the raw
 * block's tail would land in the slice's last, ordinary block), and a
 * `ReplaceAroundStep` that moves a block's content into another textblock
 * (`deleteBarrier`'s join of a heading into a list's last paragraph).
 */
export function joinsRaw(tr: Transaction): boolean {
  if (!tr.docChanged || tr.getMeta(ySyncPluginKey)) return false;
  return tr.steps.some((step, i) => {
    const doc = tr.docs[i];
    if (step instanceof ReplaceAroundStep) {
      const { from, to, gapFrom } = step as unknown as Record<string, number>;
      const $from = doc.resolve(from);
      return crossesSeam($from, doc.resolve(to)) || crossesSeam($from, doc.resolve(gapFrom));
    }
    if (!(step instanceof ReplaceStep)) return false;
    const { to } = step as unknown as { to: number };
    const $to = doc.resolve(to);
    if (!$to.parent.isTextblock || $to.pos === $to.end()) return false;
    // Where the text after `to` sits once the step is made.
    const after = tr.docs[i + 1] ?? tr.doc;
    const $tail = after.resolve(step.getMap().map(to, 1));
    return $tail.parent.isTextblock && kindOf($tail.parent) !== kindOf($to.parent);
  });
}

/**
 * Whether replacing `$a`..`$b` would carry text of one kind into a textblock of
 * another: the range ends in a different textblock, of another kind, and some
 * of that block's text is left after it to be joined.
 */
export function crossesSeam($a: ResolvedPos, $b: ResolvedPos): boolean {
  if ($a.parent === $b.parent || !$a.parent.isTextblock || !$b.parent.isTextblock) return false;
  return kindOf($a.parent) !== kindOf($b.parent) && $b.pos < $b.end();
}

/** The raw attributes, all cleared. */
const ORDINARY = Object.fromEntries(RAW_ATTRS.map((k) => [k, null]));

/** Which kind of text a textblock holds, as its raw attributes say. */
function kindOf(node: PmNode): string {
  if (node.attrs.markdownFrontmatter) return "frontmatter";
  return RAW_ATTRS.find((k) => node.attrs[k]) ?? "";
}

/**
 * The sibling textblock the key would join the caret's block with, when the two
 * are of different kinds and both hold text; else null.
 */
function seamNeighbour($pos: ResolvedPos, dir: -1 | 1): { node: PmNode; pos: number } | null {
  const block = $pos.parent;
  if ($pos.depth === 0 || !block.isTextblock || block.content.size === 0) return null;
  if ($pos.parentOffset !== (dir < 0 ? 0 : block.content.size)) return null;
  const parent = $pos.node(-1);
  const k = $pos.index(-1) + dir;
  if (k < 0 || k >= parent.childCount) return null;
  const node = parent.child(k);
  if (!node.isTextblock || node.content.size === 0) return null;
  if (kindOf(node) === kindOf(block)) return null;
  return { node, pos: dir < 0 ? $pos.before() - node.nodeSize : $pos.after() };
}

/** A block inside a heading section the user has collapsed (heading-collapse.ts). */
function collapsedAway(view: EditorView, pos: number): boolean {
  const dom = view.nodeDOM(pos);
  return dom instanceof HTMLElement && dom.closest(".tandem-heading-collapsed-hidden") !== null;
}

/** Rebuilds every view whose DOM no longer matches the (unchanged) state. */
export function redraw(view: EditorView): void {
  if (!view.isDestroyed) view.updateState(view.state);
}

/** A raw-markdown block that "Show raw markdown" or the properties list hides (editor.css). */
function hiddenRaw(node: PmNode, view: EditorView): boolean {
  if (node.attrs.markdownFrontmatter) {
    if (view.dom.querySelector(`.${COLLAPSED_CLASS}`)) return true;
    // "Edit as text" shows it whatever "Show raw markdown" says.
    if (view.dom.querySelector(`.${SOURCE_CLASS}`)) return false;
  }
  const rawMd = !!node.attrs.markdownRaw || !!node.attrs.markdownFrontmatter;
  return rawMd && view.dom.closest(".hide-raw-md") !== null;
}
