/**
 * A soft line end (`\n`) left at a paragraph's edge by this window's own edit,
 * taken out in the same dispatch. Enter where the page draws a soft line end
 * as a space puts it first (or last) in a block, where the browser collapses
 * it to nothing: the caret then sits in an empty text node, typed letters go
 * in out of order ("Always" became "lwaysA", the Windows hand test of PR 3027,
 * 2027-01-02), and the block can't pair (`EDGE_CHAR`, page-model.ts), so the
 * mode ends. A Markdown paragraph's edge line end means nothing: the saved
 * text is the same without it.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";

/** The transaction that takes every `\n` off the edges of the textblocks `trs` changed, or null. */
export function trimSoftEdges(trs: readonly Transaction[], state: EditorState): Transaction | null {
  // This window's own typing only: never a sync or an undo (the Y.Doc has it
  // already, and an undo must give back what was there).
  const own = trs.filter((t) => t.docChanged && t.getMeta(ySyncPluginKey) === undefined);
  if (own.length === 0 || own.length !== trs.filter((t) => t.docChanged).length) return null;
  // By start: two changed ranges in one block find its edges twice.
  const cuts = new Map<number, number>();
  for (const [from, to] of changedRanges(own, state)) {
    state.doc.nodesBetween(from, to, (node, pos) => {
      // Paragraphs only: in a code block a line end is a real line (PR 3027
      // review 20, finding 2), and no other textblock holds a soft one.
      if (!node.isTextblock) return true;
      if (node.type.name !== "paragraph") return false;
      for (const [a, b] of edgeCuts(node, pos)) cuts.set(a, b);
      return false;
    });
  }
  if (cuts.size === 0) return null;
  const tr = state.tr;
  // Last first, so earlier positions stand.
  for (const [a, b] of [...cuts].sort((x, y) => y[0] - x[0])) tr.delete(a, b);
  return tr;
}

/**
 * The trim, with `guard` (the selection guards) judged on the state after it
 * in the same round, from the caret's place before the edit mapped through it
 * (PR 3027 review 20, finding 4); `guard` alone when nothing is trimmed.
 */
export function withSoftEdges(
  trs: readonly Transaction[],
  state: EditorState,
  oldHead: number,
  guard: (state: EditorState, oldHead: number) => Transaction | null,
): Transaction | null {
  const trim = trimSoftEdges(trs, state);
  if (!trim) return guard(state, oldHead);
  const moved = guard(state.apply(trim), trim.mapping.map(oldHead));
  if (moved?.selectionSet) trim.setSelection(moved.selection); // selection-ok: the guards' own move of the user's caret, on the trimmed document
  return trim;
}

/** The ranges of `state.doc` the steps of `trs` wrote, mapped to the end. */
function changedRanges(trs: readonly Transaction[], state: EditorState): [number, number][] {
  const out: [number, number][] = [];
  trs.forEach((tr, i) => {
    const later = trs.slice(i + 1);
    tr.mapping.maps.forEach((map, j) => {
      map.forEach((_a, _b, from, to) => {
        let f = from;
        let t = to;
        for (const m of tr.mapping.maps.slice(j + 1)) [f, t] = [m.map(f, -1), m.map(t, 1)];
        for (const l of later) [f, t] = [l.mapping.map(f, -1), l.mapping.map(t, 1)];
        out.push([Math.max(0, f), Math.min(state.doc.content.size, t)]);
      });
    });
  });
  return out;
}

/** The ranges of soft line ends at the textblock's edges (at `pos`), in its own text. */
function edgeCuts(node: PmNode, pos: number): [number, number][] {
  const first = node.firstChild;
  const last = node.lastChild;
  const lead = first?.isText ? (/^\n+/.exec(first.text ?? "")?.[0].length ?? 0) : 0;
  // A block of nothing but line ends is cut once, from its start.
  const whole = lead > 0 && lead === node.content.size;
  const tail = !whole && last?.isText ? (/\n+$/.exec(last.text ?? "")?.[0].length ?? 0) : 0;
  const end = pos + 1 + node.content.size;
  const out: [number, number][] = [];
  if (lead) out.push([pos + 1, pos + 1 + lead]);
  if (tail) out.push([end - tail, end]);
  return out;
}
