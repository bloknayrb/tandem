import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import type { FlatOffset } from "../../shared/positions/types";
import { flatOffsetToPmPos } from "../positions";
import { setRevealFlash } from "./extensions/reveal-flash";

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
  const domAtPos = editor.view.domAtPos(from);
  const el = domAtPos.node instanceof HTMLElement ? domAtPos.node : domAtPos.node.parentElement;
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
