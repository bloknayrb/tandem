import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/**
 * Marks the AI's direct edits that wait for the user (Settings, "Review the
 * AI's direct edits"), the one the review bar shows more strongly.
 *
 * It only draws what `direct-edits/review.ts` hands it. That module finds the
 * edits again shortly after every change, which also brings back marks a remote
 * update dropped: such an update replaces the whole ProseMirror document.
 */

export interface EditMark {
  from: number;
  to: number;
  current: boolean;
}

export const directEditMarksKey = new PluginKey<DecorationSet>("tandemDirectEditMarks");

export const setEditMarks = (tr: Transaction, marks: readonly EditMark[]): Transaction =>
  tr.setMeta(directEditMarksKey, marks);

function draw(doc: PmNode, marks: readonly EditMark[]): DecorationSet {
  return DecorationSet.create(
    doc,
    marks.map(({ from, to, current }) => {
      const name = `tandem-direct-edit${current ? " tandem-direct-edit-current" : ""}`;
      if (from < to) return Decoration.inline(from, to, { class: name });
      // Something was removed here: a mark with no width, since there is no text to tint.
      return Decoration.widget(
        from,
        () => {
          const gap = document.createElement("span");
          gap.className = `${name} tandem-direct-edit-gap`;
          gap.setAttribute("aria-hidden", "true");
          return gap;
        },
        { key: `${name}-${from}`, ignoreSelection: true, side: -1 },
      );
    }),
  );
}

export const DirectEditMarksExtension = Extension.create({
  name: "tandemDirectEditMarks",

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: directEditMarksKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            const marks = tr.getMeta(directEditMarksKey) as readonly EditMark[] | undefined;
            return marks ? draw(tr.doc, marks) : set.map(tr.mapping, tr.doc);
          },
        },
        props: { decorations: (state) => directEditMarksKey.getState(state) },
      }),
    ];
  },
});
