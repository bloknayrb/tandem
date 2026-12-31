/** Keeps the text at the top of the editor where it is while something above it changes height. */

export interface Anchor {
  scroller: Element;
  block: Element;
  top: number;
}

/** Where the scroller's visible area starts. The document's own scroller starts at the viewport's top. */
const topEdge = (scroller: Element): number =>
  scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;

/**
 * The first top-level block whose box reaches below the scroller's top, and
 * where it is. The document's own scrolling element has its top at the
 * viewport's. Blocks stand in document order down the page, so a binary
 * search finds it in a few rects (one forced layout, then cached geometry).
 */
export function anchorOf(content: Element, scroller: Element | null): Anchor | null {
  if (!scroller) return null;
  const edge = topEdge(scroller);
  const blocks = content.children;
  // A hidden block (a collapsed marker line) has an empty box: the next shown
  // one stands in for it, so the order holds.
  const shown = (i: number): { i: number; r: DOMRect } | null => {
    for (let j = i; j < blocks.length; j++) {
      const r = blocks[j].getBoundingClientRect();
      if (r.bottom !== r.top || r.right !== r.left) return { i: j, r };
    }
    return null;
  };
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const at = shown((lo + hi) >> 1);
    if (!at || at.i >= hi) hi = (lo + hi) >> 1;
    else if (at.r.bottom > edge) hi = at.i;
    else lo = at.i + 1;
  }
  const at = shown(lo);
  return at && at.r.bottom > edge ? { scroller, block: blocks[at.i], top: at.r.top } : null;
}

export function restore(a: Anchor): void {
  if (!a.block.isConnected) return;
  const moved = a.block.getBoundingClientRect().top - a.top;
  if (moved) a.scroller.scrollTop += moved;
}

/** The blocks that hold lines of text, inside lists, quotes and tables too. */
const TEXT_BLOCKS = "p, h1, h2, h3, h4, h5, h6, pre";

/**
 * Runs `change`, which rewraps the whole document, and scrolls so that the
 * same text is still at the top. At the very top of the document it stays there.
 * A text block cut by the edge keeps the same share of itself above it, because
 * its height changes too.
 */
export function holdReadingPlace(scroller: Element | null, change: () => void): void {
  const putBack = takeReadingPlace(scroller);
  change();
  putBack?.();
}

/** The first half of `holdReadingPlace`: answers the second, or null with nothing to hold. */
function takeReadingPlace(scroller: Element | null): (() => void) | null {
  const content = scroller?.querySelector(".ProseMirror");
  const outer = scroller?.scrollTop && content ? anchorOf(content, scroller) : null;
  if (!scroller || !outer) return null;
  const edge = topEdge(scroller);
  const inner = [...outer.block.querySelectorAll(TEXT_BLOCKS)].find((el) => {
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.bottom > edge;
  });
  const block = inner ?? outer.block;
  const before = block.getBoundingClientRect();
  const share = before.height ? Math.max(0, edge - before.top) / before.height : 0;
  const gap = Math.max(0, before.top - edge);

  return () => {
    // Gone, its box is all zeros.
    if (!block.isConnected) return;
    const after = block.getBoundingClientRect();
    const moved = after.top + share * after.height - (edge + gap);
    if (moved) scroller.scrollTop += moved;
  };
}

/** Where the caret is, while the user is in the text. */
function caretTop(content: Element): number | null {
  const at = document.getSelection();
  if (!at?.focusNode || !content.contains(document.activeElement)) return null;
  if (!content.contains(at.focusNode)) return null;
  const { focusNode: node, focusOffset: offset } = at;
  const range = document.createRange();
  range.setStart(node, offset);
  const [caret] = range.getClientRects();
  if (caret) return caret.top;
  // Beside a formula, a picture or a line break the caret is between two nodes and has
  // no box of its own; the one after it is on its row, or else the one before. A block
  // with nothing drawn in it is one empty line.
  const drawnIn = (child: Node | undefined): DOMRect[] => {
    if (!child) return [];
    range.selectNode(child);
    return Array.from(range.getClientRects()).filter((r) => r.height > 0);
  };
  const beside = drawnIn(node.childNodes[offset])[0] ?? drawnIn(node.childNodes[offset - 1]).at(-1);
  const line = node instanceof Element ? node : node.parentElement;
  return (beside ?? line?.getBoundingClientRect())?.top ?? null;
}

/**
 * For a rewrap that can come while the user types: the line they are typing in stays
 * where it is, if it is on screen. Otherwise as `holdReadingPlace`.
 */
export function takeTypingPlace(scroller: Element | null): (() => void) | null {
  const content = scroller?.querySelector(".ProseMirror");
  if (!scroller || !content) return null;
  const before = caretTop(content);
  const edge = topEdge(scroller);
  if (before === null || before < edge || before >= edge + scroller.clientHeight) {
    return takeReadingPlace(scroller);
  }
  return () => {
    // Asked again, not kept: a new annotation splits the text node the caret is in.
    const after = caretTop(content);
    if (after !== null && after !== before) scroller.scrollTop += after - before;
  };
}
