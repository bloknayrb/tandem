import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorProps } from "@tiptap/pm/view";
import { annotationPluginKey } from "./annotation";
import { blockDecorations } from "./changed-blocks";
import { findReplaceKey } from "./find-replace";
import { pmdViewKey } from "./pmd-view";

/**
 * Text that is drawn without the signs around it: `[[links]]`, `==marked==` words, a
 * callout's `[!kind]`. Decorations only, as `math-view.ts`: the document keeps the source
 * as text, so the save, comment offsets and what Claude reads do not change. The
 * signs have no size until the caret is in or beside what they belong to. The reveal
 * is `pmd-view.ts`'s state, which exists for every document.
 */
export interface EndsSpan {
  /** All of it, the signs included. */
  from: number;
  to: number;
  /** What stays when they are hidden. */
  shownFrom: number;
  shownTo: number;
}

export interface HiddenEnds<S extends EndsSpan> {
  name: string;
  active: () => boolean;
  /** A document that can't be edited has no use for the source. */
  editable: () => boolean;
  /** In order. The same objects for as long as the document is the same. */
  spans: (doc: PmNode) => readonly S[];
  /**
   * What is drawn with the signs hidden, and what in place of that with them in view. Of
   * the first, what reaches outside the span stays, such as the box around it.
   */
  drawn: (span: S) => Decoration[];
  source: (span: S) => Decoration[];
  props?: EditorProps;
}

const HIDDEN = { class: "ends-hide", "aria-hidden": "true" };

export function hiddenEnds<S extends EndsSpan>(what: HiddenEnds<S>): Plugin<DecorationSet | null> {
  const key = new PluginKey<DecorationSet | null>(what.name);
  const { active, spans } = what;

  const collect = (doc: PmNode, from: number, to: number): Decoration[] =>
    spans(doc)
      .filter((s) => s.from >= from && s.to <= to)
      .flatMap((s) => [
        ...(s.shownFrom > s.from ? [Decoration.inline(s.from, s.shownFrom, HIDDEN)] : []),
        ...what.drawn(s),
        ...(s.to > s.shownTo ? [Decoration.inline(s.shownTo, s.to, HIDDEN)] : []),
      ]);

  /** The ones the caret is in, and any that would hide what the user was sent to. */
  function shownAsSource(state: EditorState): S[] {
    const all = spans(state.doc);
    if (all.length === 0) return [];
    const spots = sentTo(state);
    const reveal = pmdViewKey.getState(state)?.reveal ?? state.selection;
    const holds = (s: S) => what.editable() && reveal.from >= s.from && reveal.to <= s.to;
    return all.filter((s) => holds(s) || spots.some((spot) => hides(s, spot)));
  }

  /** `drawn` with these as their source. */
  function withSource(doc: PmNode, drawn: DecorationSet, shown: S[]): DecorationSet {
    let set = drawn;
    for (const s of shown) {
      // `find` also gives the edges of one right beside it.
      const own = set.find(s.from, s.to).filter((d) => d.from >= s.from && d.to <= s.to);
      set = set.remove(own).add(doc, what.source(s));
    }
    return set;
  }

  let last: { drawn: DecorationSet; shown: S[]; set: DecorationSet } | null = null;
  return new Plugin<DecorationSet | null>({
    key,
    drawsSource: (state: EditorState) => active() && spans(state.doc).length > 0,
    state: blockDecorations(active, collect),
    props: {
      ...what.props,
      // All drawn; which of them show their source is settled at each paint.
      decorations(state) {
        const drawn = key.getState(state);
        if (!drawn || !active()) return null;
        const shown = shownAsSource(state);
        const isSame =
          last?.drawn === drawn &&
          last.shown.length === shown.length &&
          shown.every((s, i) => s === last?.shown[i]);
        if (!last || !isSame) last = { drawn, shown, set: withSource(state.doc, drawn, shown) };
        return last.set;
      },
    },
  });
}

interface Spot {
  from: number;
  to: number;
}

/** Where the user is being taken: the match of a search, the comment that is open. */
function sentTo(state: EditorState): Spot[] {
  const found = findReplaceKey.getState(state);
  const match = found?.matches[found.activeIndex];
  const comments = annotationPluginKey.getState(state);
  const open =
    comments instanceof DecorationSet
      ? comments.find(undefined, undefined, (spec) => spec.active)
      : [];
  return match ? [match, ...open] : open;
}

const hides = (s: EndsSpan, { from, to }: Spot) =>
  from < s.to && to > s.from && (to <= s.shownFrom || from >= s.shownTo);
