/**
 * The mode's named commands and selection guard (ADR-063 rule 2, plan §2).
 *
 * - Home and End go to the engine line's first word and its last word's end,
 *   not the browser's line box (which a forced break or a zero-width gap
 *   character can split differently). Shift extends.
 * - Backspace at the start of a block right after a collapsed one, and Delete
 *   at the end of a block right before one, do nothing: they would join text
 *   the reader cannot see.
 * - A selection that lands inside a collapsed block is moved out of it, so
 *   typing never goes where nothing is drawn; one that lands in a paired
 *   heading's hidden `{#id}` is moved to where its drawn text ends, and a
 *   forward delete into that id does nothing. Remote and sync remaps are left
 *   alone: the guard moves only this window's own selection.
 *
 * Pure over the editor state: the plugin hands in the paired blocks and the
 * collapsed starts.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { ModelBlock } from "../../../shared/pmd/page-model.js";

export interface KeyBlock {
  pos: number;
  model: ModelBlock;
}

/** The engine line holding text offset `off`: from its first word to the next line's. */
function lineAt(model: ModelBlock, off: number): number {
  let li = 0;
  for (let k = 1; k < model.lines.length; k++) if (model.lines[k].words[0].from <= off) li = k;
  return li;
}

/** The position Home or End goes to from `head`, or null outside a paired block. */
export function lineEdge(blocks: readonly KeyBlock[], head: number, end: boolean): number | null {
  for (const b of blocks) {
    const start = b.pos + 1;
    if (head < start || head > start + b.model.length) continue;
    const line = b.model.lines[lineAt(b.model, head - start)];
    const words = line.words;
    return start + (end ? words[words.length - 1].to : words[0].from);
  }
  return null;
}

/** The collapsed block (start and end) that `pos` lies inside, if any. */
function inside(doc: PmNode, collapsed: readonly (number | null)[], pos: number) {
  for (const at of collapsed) {
    if (at === null) continue;
    const node = doc.nodeAt(at);
    if (node && pos > at && pos < at + node.nodeSize) return { at, end: at + node.nodeSize };
  }
  return null;
}

/** Whether the block boundary just before (`back`) or after `head` is a collapsed block's. */
export function joinsHidden(
  state: EditorState,
  collapsed: readonly (number | null)[],
  back: boolean,
): boolean {
  const { $head, empty } = state.selection;
  if (!empty || $head.depth < 1) return false;
  const atEdge = back ? $head.parentOffset === 0 : $head.parentOffset === $head.parent.content.size;
  if (!atEdge) return false;
  const boundary = back ? $head.before(1) : $head.after(1);
  const neighbour = back
    ? state.doc.resolve(boundary).nodeBefore
    : state.doc.resolve(boundary).nodeAfter;
  if (!neighbour) return false;
  const at = back ? boundary - neighbour.nodeSize : boundary;
  return collapsed.includes(at);
}

/**
 * A transaction moving this window's selection out of a collapsed block, or
 * null. `remote` is true for a sync or remote change, which is never guarded.
 */
export function guardSelection(
  state: EditorState,
  collapsed: readonly (number | null)[],
  remote: boolean,
): Transaction | null {
  if (remote) return null;
  const { head, anchor } = state.selection;
  const hit = inside(state.doc, collapsed, head);
  if (!hit) return null;
  const forward = head >= anchor;
  // Past every collapsed block in a row: the next one may follow at once.
  let target: Selection | null = null;
  for (let edge = forward ? hit.end : hit.at, k = 0; k < collapsed.length + 1; k++) {
    target = Selection.findFrom(state.doc.resolve(edge), forward ? 1 : -1, true);
    const again = target && inside(state.doc, collapsed, target.head);
    if (!again) break;
    edge = forward ? again.end : again.at;
    target = null;
  }
  if (!target) return null;
  const sel = state.selection.empty
    ? target
    : TextSelection.between(state.doc.resolve(anchor), target.$head);
  return state.tr.setSelection(sel).setMeta("addToHistory", false);
}

/** The hidden tail (a heading's `{#id}`) that `pos` lies inside or at the end of, as positions. */
function inTail(blocks: readonly KeyBlock[], pos: number): { from: number; to: number } | null {
  for (const b of blocks) {
    if (b.model.drawn === b.model.length) continue;
    const from = b.pos + 1 + b.model.drawn;
    const to = b.pos + 1 + b.model.length;
    if (pos > from && pos <= to) return { from, to };
  }
  return null;
}

/**
 * A transaction moving this window's selection ends out of a paired
 * heading's hidden `{#id}`, or null: text typed there would no longer be the
 * id, and nothing there is drawn. An end is put where the drawn text ends,
 * except a head stepped one place forward from there (ArrowRight at the
 * heading's end), which goes on past the heading, so the caret is never held
 * there. Remote and sync changes are left alone, as `guardSelection` leaves them.
 */
export function guardTail(
  state: EditorState,
  blocks: readonly KeyBlock[],
  remote: boolean,
  oldHead: number,
): Transaction | null {
  if (remote) return null;
  const { anchor, head } = state.selection;
  const a = inTail(blocks, anchor)?.from ?? anchor;
  const tail = inTail(blocks, head);
  let h = head;
  if (tail) {
    const past =
      oldHead === tail.from && head === tail.from + 1 && tail.to + 1 < state.doc.content.size
        ? Selection.findFrom(state.doc.resolve(tail.to + 1), 1, true)
        : null;
    h = past ? past.head : tail.from;
  }
  if (a === anchor && h === head) return null;
  const sel = TextSelection.create(state.doc, state.selection.empty ? h : a, h);
  return state.tr.setSelection(sel).setMeta("addToHistory", false);
}

/** Whether a forward delete from the caret would take a character of a hidden `{#id}`. */
export function deletesTail(state: EditorState, blocks: readonly KeyBlock[]): boolean {
  const { empty, head } = state.selection;
  return empty && inTail(blocks, head + 1) !== null;
}

/**
 * Where ArrowUp (`dir` -1) or ArrowDown (+1) goes from `head`: the point on
 * the engine line above or below whose x (`xAt`) is nearest `goalX`. The
 * browser's own motion crosses the line's spacer widget and lands at the
 * line's end. Null when there is no such line in this block or the
 * adjacent paired one (the browser's motion then applies).
 */
export function verticalTarget(
  blocks: readonly (KeyBlock & { nodeSize: number })[],
  head: number,
  dir: -1 | 1,
  goalX: number,
  xAt: (pos: number) => number,
  /** Whether everything between two positions is collapsed (nothing drawn there). */
  hiddenBetween: (from: number, to: number) => boolean = (from, to) => from === to,
): number | null {
  const i = blocks.findIndex((b) => head >= b.pos + 1 && head <= b.pos + 1 + b.model.length);
  if (i < 0) return null;
  const b = blocks[i];
  const li = lineAt(b.model, head - b.pos - 1);
  let tb = b;
  let tl = li + dir;
  if (tl < 0 || tl >= b.model.lines.length) {
    const nb = blocks[i + dir];
    const adjacent =
      nb &&
      (dir > 0
        ? hiddenBetween(b.pos + b.nodeSize, nb.pos)
        : hiddenBetween(nb.pos + nb.nodeSize, b.pos));
    if (!adjacent) return null;
    tb = nb;
    tl = dir > 0 ? 0 : nb.model.lines.length - 1;
  }
  const words = tb.model.lines[tl].words;
  const start = tb.pos + 1;
  let best = start + words[0].from;
  let bestD = Number.POSITIVE_INFINITY;
  for (let p = start + words[0].from; p <= start + words[words.length - 1].to; p++) {
    const d = Math.abs(xAt(p) - goalX);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}

/** Whether every top-level block between `from` and `to` is one of the collapsed ones. */
export function onlyCollapsed(
  doc: PmNode,
  collapsed: readonly (number | null)[],
  from: number,
  to: number,
): boolean {
  for (let pos = from; pos < to; ) {
    const node = doc.nodeAt(pos);
    if (!node || !collapsed.includes(pos)) return false;
    pos += node.nodeSize;
  }
  return true;
}
