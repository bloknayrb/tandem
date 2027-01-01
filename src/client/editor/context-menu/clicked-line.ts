import type { EditorView } from "@tiptap/pm/view";
import type { ClickedLine } from "../../context-menu/menu-position";
import { type DrawnBox, drawnBox, firstRowSpan } from "../drawn-box";
import { SELECTION_TOOLBAR_MIN_TOP } from "../toolbar/selection-toolbar";

interface Click {
  x: number;
  y: number;
}

/** The row `pos` is drawn in: where a line wraps there are two, and `y` says which. */
function rowOf(view: EditorView, pos: number, y?: number): DrawnBox | null {
  try {
    const row = drawnBox(view, pos);
    if (y === undefined || (y >= row.top && y <= row.bottom)) return row;
    const before = view.coordsAtPos(pos, -1);
    return y >= before.top && y <= before.bottom ? before : row;
  } catch {
    return null; // not laid out yet
  }
}

/**
 * The row of text under a right-click, and how far the selection reaches in it, for
 * something placed around it. With no click, the row of the selection's moving end. Null
 * when that row isn't on screen, as when the menu key is pressed with the selection
 * scrolled away, or can't be read because the text is being redrawn.
 */
export function clickedLine(view: EditorView, click?: Click): ClickedLine | null {
  try {
    return readLine(view, click);
  } catch {
    return null;
  }
}

function readLine(view: EditorView, click?: Click): ClickedLine | null {
  const { selection, doc } = view.state;
  const hit = click && view.posAtCoords({ left: click.x, top: click.y })?.pos;
  // A press in the space beside or between the selected lines counts as on them.
  const pos = Math.max(selection.from, Math.min(hit ?? selection.head, selection.to));
  const row = rowOf(view, pos, click?.y);
  if (!row || row.bottom < SELECTION_TOOLBAR_MIN_TOP || row.top > window.innerHeight) return null;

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
