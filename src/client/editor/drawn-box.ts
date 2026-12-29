import type { EditorView } from "@tiptap/pm/view";

/** The part of a box its users read: `coordsAtPos` and `DOMRect` both have it. */
export type DrawnBox = Pick<DOMRect, "top" | "bottom" | "left">;

const isDrawn = (box: { height: number }): boolean => box.height > 0;

type DomPoint = ReturnType<EditorView["domAtPos"]>;

function drawnRects(start: DomPoint, end: DomPoint): DOMRect[] {
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return Array.from(range.getClientRects()).filter(isDrawn);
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
 * paragraph, else the nearest element (the block a hidden marker opens, or the
 * collapsed heading), else the editor's top. Never "nowhere", because a margin
 * card without a place is unmounted and takes a half-typed reply with it. Throws
 * as `coordsAtPos` does, on a stale position.
 *
 * `seen` holds what the walk back found for each element. Share one map between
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
  const [first] = drawnRects(start, view.domAtPos(to));
  if (first) return first;

  const $from = view.state.doc.resolve(from);
  if ($from.parent.isTextblock) {
    const before = drawnRects(view.domAtPos($from.start()), start).at(-1);
    if (before) return { top: before.top, bottom: before.bottom, left: before.right };
  }

  // Between blocks, `domAtPos` names their parent and a child's index, which at
  // the very end is one past the last.
  const { childNodes } = start.node;
  const node = childNodes[start.offset] ?? childNodes[childNodes.length - 1] ?? start.node;
  let el = node instanceof Element ? node : node.parentElement;
  const walked: Element[] = [];
  const editor = view.dom.getBoundingClientRect();
  let found: DrawnBox = { top: editor.top, bottom: editor.top, left: editor.left };
  while (el && el !== view.dom) {
    const known = seen.get(el);
    if (known !== undefined) {
      found = known;
      break;
    }
    walked.push(el);
    const box = el.getBoundingClientRect();
    if (isDrawn(box)) {
      found = box;
      break;
    }
    el = el.previousElementSibling ?? el.parentElement;
  }
  for (const passed of walked) seen.set(passed, found);
  return found;
}
