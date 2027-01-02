import { InputRule } from "@tiptap/core";
import { inputRegex } from "@tiptap/extension-image";
import type { NodeType } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { canSplit } from "@tiptap/pm/transform";

/**
 * Makes a picture of `![words](address)` when its last bracket is typed, as Tiptap's
 * own rule does, and puts the caret in text after it. That rule selects the picture
 * when nothing follows, so that the next letter takes its place.
 */
export const pictureInputRule = (type: NodeType): InputRule =>
  new InputRule({
    find: inputRegex,
    handler: ({ state, range, match }) => {
      const [all, typed, alt, src, title] = match;
      const from = range.from + all.length - typed.length;
      const after = putPicture(state.tr, type, { alt, src, title }, from, range.to);
      // Where no picture may stand, the text stays as it was typed.
      if (after === null) return null;
      const caret = TextSelection.create(state.tr.doc, after); // selection-ok: a collapsed caret, as the user types
      state.tr.setSelection(caret).scrollIntoView(); // selection-ok: the same
    },
  });

/** Puts it in place of the text from `from` to `to`. Returns the start of the text after it. */
function putPicture(
  tr: Transaction,
  type: NodeType,
  attrs: Record<string, unknown>,
  from: number,
  to: number,
): number | null {
  const $from = tr.doc.resolve(from);
  const block = $from.parent;
  const isInside = to < $from.end();
  const index = $from.indexAfter(-1);
  if (!$from.node(-1).canReplaceWith(index, index, type)) return null;
  if (isInside && !canSplit(tr.doc, from)) return null;
  const isAlone = from === $from.start() && block.type.name === "paragraph";
  const start = $from.before();

  tr.delete(from, to);
  if (isInside) tr.split(from).insert(from + 1, type.create(attrs));
  else tr.insert(from + 1, [type.create(attrs), type.schema.nodes.paragraph.create()]);
  // The picture, and the opening of the block after it.
  let after = from + 3;
  const left = tr.doc.resolve(start);
  if (isAlone && left.parent.canReplace(left.index(), left.index() + 1)) {
    tr.delete(start, start + 2);
    after -= 2;
  }
  return after;
}
