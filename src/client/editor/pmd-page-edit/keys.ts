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

import type { Node as PmNode, ResolvedPos } from "@tiptap/pm/model";
import { type EditorState, Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { charEnd, type ModelBlock } from "../../../shared/pmd/page-model.js";
import { isRaw } from "../extensions/markdown-html.js";
import { paragraphSoftOffsets } from "../extensions/soft-offsets.js";
import { slashCommandPluginKey } from "../slash-menu/extension.js";
import { type AppliedLayout, pairedBlocks } from "./layout-decorations.js";
import { docLeaves, lastLeafFrom, leafAt, leafDepth } from "./leaves.js";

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
  // Collapsed blocks are leaves: the one `pos` is inside, if any, is the
  // leaf around it (one resolve, not a lookup per collapsed block).
  if (pos < 0 || pos > doc.content.size) return null;
  const leaf = leafAt(doc.resolve(pos));
  return leaf && collapsed.includes(leaf.pos) ? { at: leaf.pos, end: leaf.end } : null;
}

/** The first text position past every collapsed block in a row from `hit`, one way. */
function outOf(
  doc: PmNode,
  collapsed: readonly (number | null)[],
  hit: { at: number; end: number },
  forward: boolean,
): Selection | null {
  for (let edge = forward ? hit.end : hit.at, k = 0; k < collapsed.length + 1; k++) {
    if (edge < 0 || edge > doc.content.size) return null;
    const target = Selection.findFrom(doc.resolve(edge), forward ? 1 : -1, true);
    const again = target && inside(doc, collapsed, target.head);
    if (!again) return target;
    edge = forward ? again.end : again.at;
  }
  return null;
}

/**
 * Whether the block just before (`back`) or after the caret's leaf, in the
 * same parent, is a collapsed one the key would join or select.
 *
 * Only a sibling: past a list, item or quote's edge the editor's key moves
 * blocks into or out of it (measured 2027-01-01: a code block or table next
 * door is wrapped in whole, a paragraph moves into the item or quote before
 * it, Backspace at an item's first leaf lifts it), and where it would instead
 * run a collapsed leaf's text into another (Delete at an item's end before an
 * item starting with a code block), `keepsHidden` refuses the change, so
 * nothing happens either way (PR 3027 review 13, finding 2; reviews 2, 4 and
 * 11 guarded those edges here and swallowed the moves too).
 */
export function joinsHidden(
  state: EditorState,
  collapsed: readonly (number | null)[],
  back: boolean,
): boolean {
  const { $head, empty } = state.selection;
  const leaf = leafDepth($head);
  if (!empty || !joinsAtEdge($head, leaf, back)) return false;
  const boundary = back ? $head.before(leaf) : $head.after(leaf);
  const neighbour = back
    ? state.doc.resolve(boundary).nodeBefore
    : state.doc.resolve(boundary).nodeAfter;
  if (!neighbour) return false;
  return collapsed.includes(back ? boundary - neighbour.nodeSize : boundary);
}

/** Whether Backspace (`back`) or Delete at `$head` is at the edge of its leaf (at `leaf`). */
function joinsAtEdge($head: ResolvedPos, leaf: number, back: boolean): boolean {
  if (leaf === 0) return false;
  // An empty leaf is only removed, which leaves its neighbour as it is.
  if ($head.depth === leaf && $head.parent.content.size === 0) return false;
  // At the edge of the leaf, not only of a block nested in it.
  const atEdge = back ? $head.parentOffset === 0 : $head.parentOffset === $head.parent.content.size;
  if (!atEdge) return false;
  for (let d = leaf; d < $head.depth; d++) {
    const last = $head.node(d).childCount - 1;
    if ($head.index(d) !== (back ? 0 : last)) return false;
  }
  return true;
}

/**
 * A transaction moving this window's selection out of a collapsed block, or
 * null. `remote` is true for a sync or remote change, which is never guarded.
 */
export function guardSelection(
  state: EditorState,
  collapsed: readonly (number | null)[],
  remote: boolean,
  /** The head before the transaction: a caret leaves the way it was moving. */
  oldHead: number = state.selection.head,
): Transaction | null {
  if (remote) return null;
  const { head, anchor, empty } = state.selection;
  const hit = inside(state.doc, collapsed, head);
  if (!hit) return null;
  const forward = empty ? head >= oldHead : head >= anchor;
  // The way the selection went, else (at the document's edge) the other.
  const target =
    outOf(state.doc, collapsed, hit, forward) ?? outOf(state.doc, collapsed, hit, !forward);
  if (!target) return null;
  const sel = state.selection.empty
    ? target
    : TextSelection.between(state.doc.resolve(anchor), target.$head); // selection-ok: the user's own selection, its head moved out of a collapsed block
  return state.tr.setSelection(sel).setMeta("addToHistory", false); // selection-ok: the user's own selection, its head moved out of a collapsed block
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
  const sel = TextSelection.create(state.doc, state.selection.empty ? h : a, h); // selection-ok: the user's own selection, its ends moved out of a hidden id
  return state.tr.setSelection(sel).setMeta("addToHistory", false); // selection-ok: the user's own selection, its ends moved out of a hidden id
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
  // By whole characters (a code point and its marks): a position inside a
  // surrogate pair or before a combining mark is no place for the caret.
  const text = tb.model.text;
  const last = start + words[words.length - 1].to;
  for (
    let p = start + words[0].from;
    p <= last;
    p = p < last ? Math.min(start + charEnd(text, p - start), last) : p + 1
  ) {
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
  // Every leaf between the two is collapsed, whole: only containers' own
  // edges lie between them (lists-and-quotes plan, C5). None at all counts:
  // two neighbours, or two items with only their containers' edges between
  // (`verticalTarget` reads that as adjacent; PR 3027 review 2, finding 1).
  const leaves = docLeaves(doc);
  for (let i = Math.max(0, lastLeafFrom(leaves, from)); i < leaves.length; i++) {
    const { pos, node } = leaves[i];
    const end = pos + node.nodeSize;
    if (end <= from) continue;
    if (pos >= to) break;
    if (pos < from || end > to || !collapsed.includes(pos)) return false;
  }
  return true;
}

/** A paired block with a hidden tail, read before a transaction. */
export interface TailedBlock {
  pos: number;
  node: PmNode;
  /** The hidden text the block ends with. */
  tail: string;
}

/** The paired blocks with a hidden tail, with their nodes and tail text. */
export function tailedBlocks(doc: PmNode, blocks: readonly KeyBlock[]): TailedBlock[] {
  const out: TailedBlock[] = [];
  const starts = blockStarts(doc);
  for (const b of blocks) {
    if (b.model.drawn === b.model.length) continue;
    const node = starts.get(b.pos);
    if (node) out.push({ pos: b.pos, node, tail: b.model.text.slice(b.model.drawn) });
  }
  return out;
}

/** Whether `tr` deleted the whole of the node at `at` (size `size`) in its start document. */
function goneWhole(tr: Transaction, at: number, size: number): boolean {
  return (
    tr.mapping.mapResult(at, 1).deletedAfter && tr.mapping.mapResult(at + size, -1).deletedBefore
  );
}

/**
 * Whether a local transaction leaves alone what the reader cannot see: every
 * collapsed block either unchanged or deleted whole, and every paired
 * heading's hidden `{#id}` still ending the same heading (or the heading
 * deleted whole). The key guards cover the plain keys; this covers every
 * other way in (a word delete, a selection across a block typed over, a
 * paste, a drop, Enter at a heading's drawn end), which would otherwise
 * change text nothing on the page shows.
 */
export function keepsHidden(
  tr: Transaction,
  collapsed: readonly (number | null)[],
  tailed: readonly TailedBlock[],
): boolean {
  const before = blockStarts(tr.before);
  for (const at of collapsed) {
    if (at === null) continue;
    const node = before.get(at);
    if (!node || untouched(tr, at, at + node.nodeSize) || goneWhole(tr, at, node.nodeSize))
      continue;
    const now = tr.mapping.mapResult(at, 1);
    if (now.deleted || !tr.doc.nodeAt(now.pos)?.eq(node)) return false;
  }
  return tailed.every(
    (t) =>
      untouched(tr, t.pos, t.pos + t.node.nodeSize) ||
      goneWhole(tr, t.pos, t.node.nodeSize) ||
      tailKept(tr, t),
  );
}

/** The leaves by start (one walk; `nodeAt` scans the children for each). */
function blockStarts(doc: PmNode): Map<number, PmNode> {
  return new Map(docLeaves(doc).map((l) => [l.pos, l.node]));
}

/**
 * Whether no step of `tr` reaches `from`..`to` (inclusive at both ends): no
 * map range there, and no mark or attribute step (whose map is empty) on it.
 * Such a range comes through `tr` as it was, only moved.
 */
export function untouched(tr: Transaction, from: number, to: number): boolean {
  let a = from;
  let b = to;
  for (let i = 0; i < tr.mapping.maps.length; i++) {
    const map = tr.mapping.maps[i];
    let hit = false;
    let ranges = 0;
    map.forEach((start, end) => {
      ranges++;
      if (start <= b && end >= a) hit = true;
    });
    if (hit) return false;
    if (ranges === 0) {
      const step = tr.steps[i] as unknown as { from?: number; to?: number; pos?: number };
      const sf = step.from ?? step.pos;
      if (sf !== undefined && sf <= b && (step.to ?? sf + 1) >= a) return false;
    }
    a = map.map(a, 1);
    b = map.map(b, -1);
  }
  return true;
}

/**
 * Whether a local transaction deletes, even whole, a collapsed block with a
 * line on a page in `undrawn` (in view or in the load window, its drawing not
 * shown): the reader cannot see what would go (plan 4.4 §3). `pages[i]` is
 * collapsed block i's pages; null fails closed while any such page exists.
 */
export function deletesUndrawn(
  tr: Transaction,
  collapsed: readonly (number | null)[],
  pages: readonly (readonly number[] | null)[],
  undrawn: ReadonlySet<number>,
): boolean {
  if (undrawn.size === 0) return false;
  const before = blockStarts(tr.before);
  return collapsed.some((at, i) => {
    if (at === null) return false;
    const node = before.get(at);
    if (!node || untouched(tr, at, at + node.nodeSize) || !goneWhole(tr, at, node.nodeSize))
      return false;
    const on = pages[i];
    return !on || on.some((p) => undrawn.has(p));
  });
}

/** Whether a paired heading's hidden `{#id}` still ends that heading after `tr`. */
function tailKept(tr: Transaction, t: TailedBlock): boolean {
  // Unchanged where it starts (an empty block after it joined into it, which
  // maps its end as deleted, changes nothing of it).
  const start = tr.mapping.mapResult(t.pos, -1);
  if (!start.deleted && tr.doc.nodeAt(start.pos)?.eq(t.node)) return true;
  // Found by its end, where the id is: Enter at its start puts a new block
  // before it, and a split keeps the id in whichever part ends there.
  const end = tr.mapping.mapResult(t.pos + t.node.nodeSize, -1);
  const node = end.deleted ? null : tr.doc.resolve(end.pos).nodeBefore;
  if (!node || !node.hasMarkup(t.node.type, t.node.attrs) || !node.textContent.endsWith(t.tail))
    return false;
  // The id alone in a new block, or behind nothing but spaces (a split just
  // before it, or at the last word's end), has left its text.
  const before = (n: { textContent: string }) => n.textContent.slice(0, -t.tail.length).trim();
  return before(node) !== "" || before(t.node) === "";
}

/**
 * Enter at a paired heading's drawn end (where the caret stops before its
 * hidden `{#id}`): a new empty paragraph after the heading, the caret in it.
 * Splitting there would move the id into the new block. Null elsewhere.
 */
export function enterAtTail(state: EditorState, blocks: readonly KeyBlock[]): Transaction | null {
  const { empty, head } = state.selection;
  if (!empty) return null;
  // Anywhere from the last drawn word's end (where End stops) to the drawn end.
  const b = blocks.find((k) => {
    if (k.model.drawn >= k.model.length) return false;
    const off = head - k.pos - 1;
    return off >= lastWordEnd(k.model) && off <= k.model.drawn;
  });
  const node = b && state.doc.nodeAt(b.pos);
  const para = state.schema.nodes.paragraph;
  if (!b || !node || !para) return null;
  const after = b.pos + node.nodeSize;
  const tr = state.tr.insert(after, para.create());
  // In a list item, a new item holding the paragraph and what followed the
  // heading, as the editor's own Enter there splits it (PR 3027 review 17,
  // finding 1).
  const $b = state.doc.resolve(b.pos);
  const item = $b.depth > 0 ? $b.parent : null;
  if (item?.type.name === "listItem") {
    // A checkbox item's new item is an unticked one (`ListItemCheckbox`'s
    // Enter; PR 3027 review 18, finding 1).
    // Its other attributes kept, as the editor's own split keeps `spread`
    // (PR 3027 review 20, finding 1).
    const attrs =
      item.attrs.checked == null ? { ...item.attrs } : { ...item.attrs, checked: false };
    tr.split(after, 1, [{ type: item.type, attrs }]);
    return tr.setSelection(TextSelection.near(tr.doc.resolve(after + 3))).scrollIntoView(); // selection-ok: a collapsed caret, after the user's Enter
  }
  return tr.setSelection(TextSelection.create(tr.doc, after + 1)).scrollIntoView(); // selection-ok: a collapsed caret, after the user's Enter
}

/**
 * Enter beside a soft line end (a paragraph's `\n` the page draws as a
 * space): the line end goes, and the paragraph splits where it was, as a
 * line end becomes a paragraph end. Left in, it would stand at a block's
 * edge, where the browser collapses it: typed letters then came out of order
 * ("Always" as "lwaysA", Windows hand test of PR 3027, 2027-01-02) and the
 * block could not pair. One transaction, the user's own (PR 3027 review 21).
 * Null anywhere else.
 */
export function enterBesideSoft(state: EditorState): Transaction | null {
  const { empty, $head } = state.selection;
  const para = $head.parent;
  if (!empty || para.type.name !== "paragraph" || isRaw(para)) return null;
  const softs = paragraphSoftOffsets(para);
  const at = $head.parentOffset;
  // Every line end touching the caret, so none is left at either new edge
  // (review 23, finding 4: `a\n\nb` with the caret between them).
  let cut = at;
  let end = at;
  while (softs.includes(cut - 1)) cut--;
  while (softs.includes(end)) end++;
  if (cut === end) return null;
  const from = $head.start() + cut;
  const tr = state.tr.delete(from, $head.start() + end);
  const item = $head.depth > 1 ? $head.node(-1) : null;
  if (item?.type.name === "listItem") {
    // As the editor's own Enter in an item (`splitListItem`): a new item, its
    // attributes kept, a checkbox one unticked; at the item's start the new
    // empty item is the one above, so the text keeps its tick (merge review
    // of PR 3027). A paragraph's attributes are all raw-source ones, which
    // the editor's Enter never carries over either.
    const checkbox = item.attrs.checked != null;
    const unticked = checkbox ? { ...item.attrs, checked: false } : { ...item.attrs };
    // The item's start, not only its paragraph's (a later paragraph's split
    // leaves the item above holding its text: merge review of PR 3027).
    const atStart = cut === 0 && $head.index(-1) === 0;
    const itemPos = $head.before($head.depth - 1);
    tr.split(from, 2, [
      { type: item.type, attrs: atStart ? { ...item.attrs } : unticked },
      { type: para.type },
    ]);
    if (atStart && checkbox) tr.setNodeMarkup(tr.mapping.map(itemPos), undefined, unticked);
    return tr.setSelection(TextSelection.create(tr.doc, from + 4)).scrollIntoView(); // selection-ok: a collapsed caret, after the user's Enter
  }
  tr.split(from);
  return tr.setSelection(TextSelection.create(tr.doc, from + 2)).scrollIntoView(); // selection-ok: a collapsed caret, after the user's Enter
}

/** The mode's own Enter: at a heading's hidden id, or beside a soft line end; null for the editor's. */
export function pageEnter(state: EditorState, blocks: readonly KeyBlock[]): Transaction | null {
  // An open slash menu's Enter runs its command (PR 3027 review 22): the mode
  // comes first among the plugins, so it would never see the key.
  if (slashCommandPluginKey.getState(state)?.active) return null;
  return enterAtTail(state, blocks) ?? enterBesideSoft(state);
}

/** The end of a model's last drawn word (its drawn end when it has none). */
function lastWordEnd(model: ModelBlock): number {
  const words = model.lines.at(-1)?.words;
  return words?.length ? words[words.length - 1].to : model.drawn;
}

/** Whether any block of the layout has a hidden tail (most have none, so the guards skip the walk). */
export function hasTail(applied: AppliedLayout): boolean {
  for (const m of applied.models.values()) if (m && m.drawn < m.length) return true;
  return false;
}

/** `guardTail` over the layout's paired blocks, when any has a hidden tail. */
export function guardTailOf(
  state: EditorState,
  applied: AppliedLayout,
  remote: boolean,
  oldHead: number,
): Transaction | null {
  return hasTail(applied)
    ? guardTail(state, pairedBlocks(state.doc, applied), remote, oldHead)
    : null;
}

/** Whether a forward delete from the caret would take a character of a hidden `{#id}`. */
export function forwardIntoTail(state: EditorState, applied: AppliedLayout): boolean {
  return hasTail(applied) && deletesTail(state, pairedBlocks(state.doc, applied));
}
