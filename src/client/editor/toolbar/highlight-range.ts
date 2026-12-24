import type { Editor } from "@tiptap/core";
import type * as Y from "yjs";
import { toPmPos } from "../../../shared/positions/types";
import type { HighlightColor } from "../../../shared/types";
import { pmPosToFlatOffset } from "../../positions";
import {
  clearHighlight,
  hasClearableHighlight,
  type RemoveHighlights,
  toggleHighlight,
} from "./highlight-toggle";

/** ProseMirror positions, as a selection carries them. */
interface PmSpan {
  from: number;
  to: number;
}

/** Stored highlights are matched on *flat* offsets, never on PM positions. */
function flatSpan(editor: Editor, { from, to }: PmSpan): { from: number; to: number } {
  const { doc } = editor.state;
  return {
    from: pmPosToFlatOffset(doc, toPmPos(from)),
    to: pmPosToFlatOffset(doc, toPmPos(to)),
  };
}

/**
 * Highlight a span, or clear its highlight with `null`. The one path behind the
 * selection popup, the formatting bar and the desktop right-click menu (#1361),
 * so they match and store the same offsets. The caller owns the selection.
 */
export function highlightRange(
  editor: Editor,
  ydoc: Y.Doc,
  span: PmSpan,
  color: HighlightColor | null,
  remove: RemoveHighlights,
): void {
  if (span.from === span.to) return;
  const range = flatSpan(editor, span);
  if (color === null) clearHighlight(ydoc, range, remove);
  else toggleHighlight(ydoc, range, color, remove);
}

/** Would clearing this span's highlight do anything? */
export function canClearRange(editor: Editor, ydoc: Y.Doc, span: PmSpan): boolean {
  return span.from !== span.to && hasClearableHighlight(ydoc, flatSpan(editor, span));
}
