import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { type FlatOffset, toFlatOffset } from "../../shared/positions/types";
import { flatOffsetToPmPos } from "../positions";
import { expandSectionsAround } from "./extensions/heading-collapse";
import { REVEAL_FLASH_CLASS, setRevealFlash } from "./extensions/reveal-flash";
import { catchUp } from "./read-selection-now";

/**
 * Show the user a RANGE (annotation card click, annotation next/prev, chat
 * anchor-quote click) without selecting it.
 *
 * A non-empty selection made by code is indistinguishable from the user's own:
 *  - the selection toolbar pops up over the text being reviewed;
 *  - the awareness plugin publishes it, text and all, to Claude, through
 *    `tandem_checkInbox`'s `selectedText`, the selection buffer attached to the
 *    next chat message, and the Chat tab's captured anchor.
 * `tests/client/no-programmatic-range-selection.test.ts` fails on a new
 * selection-setting call in `src/client` that is not marked as safe.
 *
 * So: focus without Tiptap's own scroll (it would cut the centred scroll below
 * short), park a collapsed caret at the start — which clears any earlier
 * selection and its popup, as a click would — tint the range briefly in the
 * same transaction, and centre it.
 *
 * `focusEditor: false` leaves the keyboard where it is, for a caller that is
 * about to focus something else (a comment's card).
 */
export function revealRange(
  editor: Editor,
  range: { from: number; to: number },
  behavior: ScrollBehavior,
  { focusEditor = true }: { focusEditor?: boolean } = {},
): void {
  const { from, to } = range;
  expandForRange(editor, from, to);
  const chain = editor.chain();
  if (focusEditor) chain.focus(undefined, { scrollIntoView: false });
  chain
    .command(({ tr }) => {
      // `from` can sit at a block boundary or beside an atom, where a raw
      // TextSelection is invalid. Not `Selection.near` either: with no text
      // position in its first direction it returns a NodeSelection (an image,
      // a rule) or select-all, a non-empty selection. Text positions only, and
      // when there is none, leave the selection alone.
      const $from = tr.doc.resolve(from);
      const caret =
        TextSelection.findFrom($from, 1, true) ?? TextSelection.findFrom($from, -1, true);
      if (caret) tr.setSelection(caret); // selection-ok: collapsed caret
      setRevealFlash(tr, from, to);
      return true;
    })
    .run();
  centre(editor, from, to, behavior);
}

/**
 * Text inside a collapsed section is not drawn, so there is nothing to tint or
 * centre until the sections that hide it are open. Every text block the range
 * actually covers text of: a range can start in drawn text (the collapsed
 * heading itself) and run into what it hides, or cross a whole collapsed
 * section. A block the range only touches at its edge (a selection that ends
 * just past a collapsed heading's line break) is not a reason to open anything,
 * because opening is saved.
 */
function expandForRange(editor: Editor, from: number, to: number): void {
  const covered: number[] = [];
  if (to > from) {
    editor.state.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isTextblock) return true;
      const start = Math.max(from, pos + 1);
      const end = Math.min(to, pos + node.nodeSize - 1);
      if (start < end) covered.push(start);
      return false;
    });
  }
  // A point, or a range over no text at all: the place itself.
  if (covered.length === 0) covered.push(from);
  // Opening a section moves no position, so the list stays good across dispatches.
  for (const pos of covered) expandSectionsAround(editor.view, pos);
}

/**
 * Centre the tinted text: its paragraph can be taller than the window. A point
 * range adds no flash, so an earlier reveal's flash may still be on the page:
 * only a range that made one may scroll to it.
 */
function centre(editor: Editor, from: number, to: number, behavior: ScrollBehavior): void {
  const { node } = editor.view.domAtPos(from);
  const block = node instanceof HTMLElement ? node : node.parentElement;
  const flash = from < to ? editor.view.dom.querySelector(`.${REVEAL_FLASH_CLASS}`) : null;
  const el = flash ?? block;
  el?.scrollIntoView({ behavior, block: "center" });
}

/** `revealRange` for a range held in flat text offsets (a chat anchor). */
export function revealFlatRange(
  editor: Editor,
  range: { from: FlatOffset; to: FlatOffset },
  behavior: ScrollBehavior,
): void {
  const { doc } = editor.state;
  revealRange(
    editor,
    { from: flatOffsetToPmPos(doc, range.from), to: flatOffsetToPmPos(doc, range.to) },
    behavior,
  );
}

/**
 * Scroll to a flat range and tint it, leaving focus and the caret alone: for a
 * reveal the user did not click for (a save that failed, #2799), who may still
 * be typing somewhere else. Never throws: the message that came with it stands
 * on its own.
 */
export function revealSpot(editor: Editor | null, range: { from: number; to: number }): void {
  if (!editor || editor.isDestroyed) return;
  try {
    catchUp(editor.view);
    if (editor.isDestroyed) return;
    const { doc } = editor.state;
    const from = flatOffsetToPmPos(doc, toFlatOffset(range.from));
    const to = flatOffsetToPmPos(doc, toFlatOffset(range.to));
    // Opening a section is a dispatch of its own, so take the transaction after.
    expandForRange(editor, from, to);
    editor.view.dispatch(setRevealFlash(editor.state.tr, from, to));
    centre(editor, from, to, "auto");
  } catch (err) {
    console.warn("[reveal] could not show the range:", err instanceof Error ? err.message : err);
  }
}
