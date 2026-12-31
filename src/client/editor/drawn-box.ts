import type { EditorView } from "@tiptap/pm/view";

/** The part of a box its users read: `coordsAtPos` and `DOMRect` both have it. */
export type DrawnBox = Pick<DOMRect, "top" | "bottom" | "left">;

const isDrawn = (box: { height: number }): boolean => box.height > 0;

type DomPoint = ReturnType<EditorView["domAtPos"]>;

const drawnRects = (range: Range): DOMRect[] => Array.from(range.getClientRects()).filter(isDrawn);

function between(start: DomPoint, end: DomPoint): Range {
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

/** The last line of a block, which may be a long paragraph or list. */
function lastLine(block: Element): DrawnBox | undefined {
  const range = document.createRange();
  range.selectNodeContents(block);
  return drawnRects(range).at(-1);
}

/**
 * Where a range, or a single position, starts on screen, in viewport
 * coordinates, for something placed beside it. `coordsAtPos` answers an all-zero
 * box, not NaN and not a throw, for text under `display: none`: a Portable
 * Markdown marker, or anything in a collapsed heading section. Read as a
 * position, that is the window's corner.
 *
 * So when the start isn't drawn, this is the first part of the range that is.
 * Failing that, it is what is drawn just before: the end of the text in the same
 * paragraph, else the block a hidden marker opens or the last line of the block
 * before (the collapsed heading, for a section), else the editor's top. Never "nowhere", because a margin
 * card without a place is unmounted and takes a half-typed reply with it. Throws
 * as `coordsAtPos` does, on a stale position.
 *
 * `seen` holds what the walk back found for each hidden element. Share one map between
 * the calls of a single pass, with no layout change in between, so many
 * comments in one long collapsed section walk it once.
 */
export function drawnBox(
  view: Pick<EditorView, "coordsAtPos" | "domAtPos" | "dom" | "state">,
  from: number,
  to = from,
  seen: Map<Element, DrawnBox> = new Map(),
): DrawnBox {
  const at = view.coordsAtPos(from);
  if (at.top !== 0 || at.bottom !== 0 || at.left !== 0 || at.right !== 0) return at;

  const start = view.domAtPos(from);
  const [first] = drawnRects(between(start, view.domAtPos(to)));
  if (first) return first;

  const $from = view.state.doc.resolve(from);
  if ($from.parent.isTextblock) {
    const before = drawnRects(between(view.domAtPos($from.start()), start)).at(-1);
    if (before) return { top: before.top, bottom: before.bottom, left: before.right };
  }

  return walkBack(view.dom, start, seen);
}

/** What is drawn before `start`: an element, the last line of one, or the editor's top. */
function walkBack(root: Element, start: DomPoint, seen: Map<Element, DrawnBox>): DrawnBox {
  // Between blocks, `domAtPos` names their parent and a child's index, which at
  // the very end is one past the last.
  const { childNodes } = start.node;
  const node = childNodes[start.offset] ?? childNodes[childNodes.length - 1] ?? start.node;
  let el = node instanceof Element ? node : node.parentElement;
  const walked: Element[] = [];
  const editor = root.getBoundingClientRect();
  let found: DrawnBox = { top: editor.top, bottom: editor.top, left: editor.left };
  let isBefore = false;
  while (el && el !== root) {
    const known = seen.get(el);
    if (known !== undefined) {
      found = known;
      break;
    }
    const box = el.getBoundingClientRect();
    if (isDrawn(box)) {
      // Not kept: it differs for text after this block and text inside it.
      found = (isBefore && lastLine(el)) || box;
      break;
    }
    walked.push(el);
    const before: Element | null = el.previousElementSibling;
    isBefore = before !== null;
    el = before ?? el.parentElement;
  }
  for (const passed of walked) seen.set(passed, found);
  return found;
}

const isWidget = (node: Node): boolean =>
  node instanceof Element && node.classList.contains("ProseMirror-widget");

function lastWithin(node: Node): Node {
  let last = node;
  while (last.lastChild) last = last.lastChild;
  return last;
}

/** The text of a range, less what ProseMirror draws for itself. */
function* textIn(root: Node, range: Range): Generator<Text> {
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    (node) => (isWidget(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  );
  const { startContainer, startOffset } = range;
  const first =
    startContainer instanceof Text ? startContainer : startContainer.childNodes[startOffset];
  // The filter is not asked about the node a walk starts from. So past a name
  // flag, or the end of an element, begin with the node after it.
  const begins = first !== undefined && !isWidget(first);
  walker.currentNode = begins ? first : lastWithin(first ?? startContainer);
  let node = begins ? first : walker.nextNode();
  while (node && range.intersectsNode(node)) {
    if (node instanceof Text) yield node;
    node = walker.nextNode();
  }
}

/**
 * How far the text of a range reaches sideways on its first row, given the
 * `drawnBox` of its start, or null when none of that is on screen. Only text
 * counts: not a picture, nor what ProseMirror draws for itself (a collaborator's
 * name flag). In a block that scrolls sideways, only the part it is showing.
 *
 * `scratch`: two ranges to share between the calls of a pass. The browser keeps
 * every live Range up to date on each change to the page until it is collected,
 * so new ones for each of hundreds of comments slow down typing.
 */
export function firstRowSpan(
  view: Pick<EditorView, "domAtPos" | "dom">,
  from: number,
  to: number,
  row: Pick<DrawnBox, "top" | "bottom">,
  [range, text]: readonly [Range, Range] = [document.createRange(), document.createRange()],
): Span | null {
  const start = view.domAtPos(from);
  const end = view.domAtPos(to);
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let onRow: Text | undefined;
  for (const node of textIn(view.dom, range)) {
    text.setStart(node, node === start.node ? start.offset : 0);
    text.setEnd(node, node === end.node ? end.offset : node.length);
    const rects = drawnRects(text);
    for (const rect of rects) {
      if (!isOnRow(rect, row)) continue;
      left = Math.min(left, rect.left);
      right = Math.max(right, rect.right);
      onRow ??= node;
    }
    // The rows below can go on for pages.
    if ((rects.at(-1)?.top ?? row.top) >= row.bottom) break;
  }
  if (!onRow) return null;
  const shown = sidewaysScroller(onRow, view.dom);
  return shown ? overlap({ left, right }, shown.getBoundingClientRect()) : { left, right };
}

/** Drawn on a row without being part of it: where an AI or another window is at work
 *  (the caret, and its name over the row above), and a heading's `#id`, which shows
 *  only on hover. */
const PASSING = ".tandem-claude-cursor, .collaboration-cursor__caret, .pmd-id-tag";

/** What `range` draws in `block`, less the `PASSING`. Leaves `range` elsewhere. */
function lastingRects(block: Element, range: Range): DOMRect[] {
  const rects = drawnRects(range);
  const passing = block.querySelectorAll(PASSING);
  if (passing.length === 0) return rects;
  const place = ({ left, top, width }: DOMRect): string => `${left} ${top} ${width}`;
  const skipped = new Set<string>();
  for (const el of passing) {
    range.selectNode(el);
    for (const rect of drawnRects(range)) skipped.add(place(rect));
  }
  return rects.filter((rect) => !skipped.has(place(rect)));
}

/**
 * Where a row stops, to the right: its last text, or whatever else is drawn in the
 * line, such as a formula or the border of inline code, but nothing `PASSING`. `row` is the `drawnBox` of
 * `from`. Null when there is more to the right that is not in `from`'s own block (in
 * a table, the next cell), or nothing of the block on that row. `contentRight` is
 * where the editor's text area ends.
 *
 * A block is read from its start, because right-to-left words after `from` are to
 * its left.
 */
export function rowEnd(
  view: Pick<EditorView, "domAtPos" | "nodeDOM" | "dom" | "state">,
  from: number,
  row: Pick<DrawnBox, "top" | "bottom">,
  contentRight: number,
  { range, seen }: RowPass = rowPass(),
): number | null {
  const $from = view.state.doc.resolve(from);
  if (!$from.parent.isTextblock) return null;
  const block = view.nodeDOM($from.before());
  if (!(block instanceof Element)) return null;
  let drawn = seen.get(block);
  if (!drawn) {
    // To the end of the element: what is drawn after the last letter counts too.
    range.selectNodeContents(block);
    const start = view.domAtPos($from.start());
    range.setStart(start.node, start.offset);
    const shown = sidewaysScroller(block, view.dom);
    drawn = {
      // Copied: each read of a DOMRect's own fields is a call into the browser, and a
      // hundred comments read every rect of a long block.
      rects: lastingRects(block, range).map(({ top, bottom, right, width }) => ({
        top,
        bottom,
        right,
        width,
      })),
      right: block.getBoundingClientRect().right,
      shownRight: shown ? shown.getBoundingClientRect().right : Number.POSITIVE_INFINITY,
    };
    seen.set(block, drawn);
  }
  if (drawn.right < contentRight - ROW_END_SLACK_PX) return null;
  let right = Number.NEGATIVE_INFINITY;
  for (const rect of drawn.rects) {
    if (isBeside(rect, row)) right = Math.max(right, rect.right);
  }
  return right === Number.NEGATIVE_INFINITY ? null : Math.min(right, drawn.shownRight);
}

/**
 * Whether the row under `row` is so close that anything drawn between the two would be in
 * its letters: a long title, whose rows overlap by a few pixels of empty height. Only
 * headings are set that tight.
 */
export function isTightAbove(
  view: Pick<EditorView, "nodeDOM" | "state">,
  from: number,
  row: Pick<DrawnBox, "top" | "bottom">,
): boolean {
  const $from = view.state.doc.resolve(from);
  if ($from.parent.type.name !== "heading") return false;
  const block = view.nodeDOM($from.before());
  if (!(block instanceof Element)) return false;
  const height = row.bottom - row.top;
  const isLast = block.getBoundingClientRect().bottom < row.bottom + height / 2;
  return !isLast && Number.parseFloat(getComputedStyle(block).lineHeight) < height + 2;
}

type RowRect = Pick<DOMRect, "top" | "bottom" | "right" | "width">;

/**
 * To share between the calls of one pass: what each block draws, so that a hundred
 * comments in one long block read it once, and a range (see `firstRowSpan`).
 */
interface RowPass {
  readonly range: Range;
  readonly seen: Map<Element, { rects: RowRect[]; right: number; shownRight: number }>;
}

export const rowPass = (): RowPass => ({ range: document.createRange(), seen: new Map() });

/** More than the padding of a note box or a last table cell. */
const ROW_END_SLACK_PX = 32;

/** A tall formula counts from its row's middle, a small raised mark from its own. */
function isBeside(rect: RowRect, row: Pick<DrawnBox, "top" | "bottom">): boolean {
  const middle = (row.top + row.bottom) / 2;
  return isOnRow(rect, row) || (rect.width > 0 && middle >= rect.top && middle <= rect.bottom);
}

function isOnRow(rect: RowRect, row: Pick<DrawnBox, "top" | "bottom">): boolean {
  const middle = (rect.top + rect.bottom) / 2;
  return rect.width > 0 && middle >= row.top && middle <= row.bottom;
}

type Span = Pick<DOMRect, "left" | "right">;

function overlap(a: Span, b: Span): Span | null {
  const left = Math.max(a.left, b.left);
  const right = Math.min(a.right, b.right);
  return right > left ? { left, right } : null;
}

function sidewaysScroller(node: Node, root: Element): Element | null {
  for (
    let el = node instanceof Element ? node : node.parentElement;
    el && el !== root;
    el = el.parentElement
  ) {
    if (el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX !== "visible") return el;
  }
  return null;
}
