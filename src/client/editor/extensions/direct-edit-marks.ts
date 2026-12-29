import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { wholeCharacters } from "../../positions";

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

/** Room for the review bar at the foot of the editor, and ProseMirror's own margin without it. */
const BAR_MARGIN = 260;
const PLAIN_MARGIN = 5;

interface MarksMeta {
  marks: readonly EditMark[];
  /** Whether edits wait, so the bar covers the foot of the editor. */
  waiting: boolean;
}

export const setEditMarks = (
  tr: Transaction,
  marks: readonly EditMark[],
  waiting: boolean,
): Transaction => tr.setMeta(directEditMarksKey, { marks, waiting } satisfies MarksMeta);

function draw(doc: PmNode, marks: readonly EditMark[]): DecorationSet {
  const whole = wholeCharacters(doc);
  return DecorationSet.create(
    doc,
    marks.map(({ current, ...range }) => {
      const { from, to } = whole(range);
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
    // One object for the view's life, changed in place: ProseMirror reads it at
    // each scroll, so the caret is kept clear of the bar while it shows.
    const margin = {
      top: PLAIN_MARGIN,
      right: PLAIN_MARGIN,
      bottom: PLAIN_MARGIN,
      left: PLAIN_MARGIN,
    };
    const threshold = { top: 0, right: 0, bottom: 0, left: 0 };
    return [
      new Plugin<DecorationSet>({
        key: directEditMarksKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            const meta = tr.getMeta(directEditMarksKey) as MarksMeta | undefined;
            if (!meta) return set.map(tr.mapping, tr.doc);
            margin.bottom = meta.waiting ? BAR_MARGIN : PLAIN_MARGIN;
            threshold.bottom = meta.waiting ? BAR_MARGIN : 0;
            return draw(tr.doc, meta.marks);
          },
        },
        props: {
          decorations: (state) => directEditMarksKey.getState(state),
          scrollMargin: margin,
          scrollThreshold: threshold,
        },
      }),
    ];
  },
});
