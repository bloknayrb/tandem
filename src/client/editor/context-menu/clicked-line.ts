import type { EditorView } from "@tiptap/pm/view";
import type { ClickedLine } from "../../context-menu/menu-position";
import { type DrawnBox, drawnBox, firstRowSpan } from "../drawn-box";
import { SELECTION_TOOLBAR_MIN_TOP } from "../toolbar/selection-toolbar";

/**
 * The row of text under a right-click, and how far the selection reaches in it, for
 * something placed around it. With no click, the row of the selection's moving end. Null
 * when that row isn't on screen, as when the menu key is pressed with the selection
 * scrolled away.
 */
export function clickedLine(
  view: EditorView,
  click?: { x: number; y: number },
): ClickedLine | null {
  const { selection, doc } = view.state;
  const hit = click && view.posAtCoords({ left: click.x, top: click.y })?.pos;
  // A press in the space beside or between the selected lines counts as on them.
  const pos = Math.max(selection.from, Math.min(hit ?? selection.head, selection.to));
  let row: DrawnBox;
  try {
    row = drawnBox(view, pos);
    // Where a line wraps, one position is the end of a row and the start of the next.
    if (click && (click.y < row.top || click.y > row.bottom)) {
      const before = view.coordsAtPos(pos, -1);
      if (click.y >= before.top && click.y <= before.bottom) row = before;
    }
  } catch {
    return null; // not laid out yet
  }
  if (row.bottom < SELECTION_TOOLBAR_MIN_TOP || row.top > window.innerHeight) return null;

  let left = row.left;
  let right = row.left;
  if (!selection.empty) {
    // Within the one block: the rest of a long selection is on other rows.
    const $pos = doc.resolve(pos);
    const [start, end] = $pos.parent.isTextblock ? [$pos.start(), $pos.end()] : [pos, pos];
    for (const { $from, $to } of selection.ranges) {
      const from = Math.max(start, $from.pos);
      const to = Math.min(end, $to.pos);
      const span = from < to ? firstRowSpan(view, from, to, row) : null;
      if (!span) continue;
      left = Math.min(left, span.left);
      right = Math.max(right, span.right);
    }
  }
  return { top: row.top, bottom: row.bottom, left, right };
}
