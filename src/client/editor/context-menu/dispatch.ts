// Action dispatch for the editor context menu — issue #923.
//
// Maps a closed `ContextMenuActionId` (emitted by Rust, or picked in the themed menu) to a Tiptap/Yjs
// command. Cut/Copy/Paste/Select All never reach here: they are OS
// `PredefinedMenuItem`s, or `edit-commands.ts` in the themed menu. Everything here must hit ProseMirror so it
// syncs through y-prosemirror identically to the keyboard path.
//
// The selection is already set to the click point (by `install.ts` via
// `posAtCoords`) before the menu opens, so position-sensitive commands act on
// the right place. `editor.chain().focus()` restores focus after the popup.

import type { Editor } from "@tiptap/core";
import type { HighlightColor } from "../../../shared/types";
import { pasteAsText } from "../utils/plain-paste";
import { sanitizeHrefForPaste } from "../utils/url-safety";
import type { ContextMenuActionId } from "./types";

// Locally-typed chain for the commands we call, mirroring the slash-menu
// pattern (`slash-menu/commands.ts`). The table/undo/link command type
// augmentations live in their extension packages, which aren't imported by the
// pure-`.ts` tsc program — so we intersect them onto the chain here rather than
// pulling the extensions in at runtime. `.focus()` is applied in the helper.
type CtxChain = ReturnType<Editor["chain"]> &
  Record<EditorCommand, () => CtxChain> & {
    extendMarkRange: (markName: string) => CtxChain;
    unsetLink: () => CtxChain;
  };

/**
 * The items that run one editor command. Undo, redo and select all are the
 * editor's own, as their keys run them, and never the webview's.
 */
const EDITOR_COMMANDS = {
  "ctx:undo": "undo",
  "ctx:redo": "redo",
  "ctx:selectAll": "selectAll", // selection-ok: user command
  "ctx:table:insertRowAbove": "addRowBefore",
  "ctx:table:insertRowBelow": "addRowAfter",
  "ctx:table:insertColLeft": "addColumnBefore",
  "ctx:table:insertColRight": "addColumnAfter",
  "ctx:table:deleteRow": "deleteRow",
  "ctx:table:deleteCol": "deleteColumn",
  "ctx:table:mergeCells": "mergeCells",
  "ctx:table:splitCell": "splitCell",
  "ctx:table:deleteTable": "deleteTable",
} as const satisfies Record<EditorActionId, string>;
type EditorActionId = Extract<
  ContextMenuActionId,
  "ctx:undo" | "ctx:redo" | "ctx:selectAll" | `ctx:table:${string}`
>;
type EditorCommand = (typeof EDITOR_COMMANDS)[EditorActionId];

function isEditorAction(id: ContextMenuActionId): id is EditorActionId {
  return id in EDITOR_COMMANDS;
}

/** The menu can be held open while the document closes or turns read-only. */
function runEditorAction(id: EditorActionId, editor: Editor): void {
  if (editor.isDestroyed || !(editor.isEditable || id === "ctx:selectAll")) return;
  ctxChain(editor)[EDITOR_COMMANDS[id]]().run();
}

function ctxChain(editor: Editor): CtxChain {
  return editor.chain().focus() as CtxChain;
}

export interface DispatchDeps {
  editor: Editor;
  /** Re-validates via `isSafeExternalHref` before navigating (security). */
  openHref: (href: string) => void;
  /** True only while the editor selection still matches the menu target. */
  isTargetCurrent: () => boolean;
  /** Read clipboard text on activation; null if unavailable/denied. */
  readClipboardText: () => Promise<string | null>;
  /** Write text to the clipboard (Copy Link). */
  writeClipboardText: (text: string) => Promise<void>;
  onPasteBlocked?: () => void;
  focusChat?: () => void;
  composeAnnotation?: (kind: "comment" | "note") => void;
  editLink?: () => void;
  /** Toggle a highlight color on the selection; `null` removes the highlight. */
  applyHighlight?: (color: HighlightColor | null) => void;
  /**
   * The licence refuses the AI (#1521). Re-read when the action fires, so a
   * menu event in flight across the flip cannot ask the AI or write a comment.
   */
  isAiDisabled: () => boolean;
}

/**
 * A selection that is still live and still worth acting on. Deliberately does
 * NOT require `editor.isEditable`: it guards only the annotation, highlight and
 * Ask-AI items, and annotating a read-only document is the point of opening one
 * (decision 2, #1798 — `.html` now opens read-only precisely so it can be read
 * and annotated rather than silently edited). `isEditable` stays on the arms
 * that actually mutate the document: undo, redo, `ctx:pastePlain`,
 * `ctx:link:edit` and `ctx:link:remove` each carry their own check.
 */
function hasLiveSelection(editor: Editor): boolean {
  return !editor.isDestroyed && !editor.state.selection.empty;
}

/** The items that act on the selected text without changing the document. */
type SelectionActionId = Extract<
  ContextMenuActionId,
  `ctx:selection:${string}` | `ctx:highlight:${string}`
>;

function isSelectionAction(id: ContextMenuActionId): id is SelectionActionId {
  return id.startsWith("ctx:selection:") || id.startsWith("ctx:highlight:");
}

/** The caller has checked that the selection is live. */
function dispatchSelectionAction(id: SelectionActionId, deps: DispatchDeps): void {
  // A highlight is stored at once, so it must not land on text selected since.
  if (id.startsWith("ctx:highlight:") && !deps.isTargetCurrent()) return;
  switch (id) {
    case "ctx:selection:askAi":
      if (!deps.isAiDisabled()) deps.focusChat?.();
      return;
    case "ctx:selection:comment":
      if (!deps.isAiDisabled()) deps.composeAnnotation?.("comment");
      return;
    case "ctx:selection:privateNote":
      deps.composeAnnotation?.("note");
      return;
    case "ctx:highlight:none":
      deps.applyHighlight?.(null);
      return;
    default:
      // The rest are the colors: a new `ctx:selection:*` id fails to compile here.
      deps.applyHighlight?.(HIGHLIGHT_ITEM_COLORS[id]);
  }
}

const HIGHLIGHT_ITEM_COLORS = {
  "ctx:highlight:yellow": "yellow",
  "ctx:highlight:green": "green",
  "ctx:highlight:blue": "blue",
  "ctx:highlight:pink": "pink",
} as const satisfies Partial<Record<SelectionActionId, HighlightColor>>;

/** Resolve link state only when the native action fires. No href is retained. */
function resolveLiveLinkHref(editor: Editor, deps: DispatchDeps): string | null {
  if (editor.isDestroyed || !deps.isTargetCurrent() || !editor.isActive("link")) return null;
  const href = editor.getAttributes("link").href;
  return typeof href === "string" ? sanitizeHrefForPaste(href) : null;
}

async function pastePlain(deps: DispatchDeps): Promise<void> {
  const { editor } = deps;
  if (editor.isDestroyed || !editor.isEditable) return;
  const { selection } = editor.state;
  const text = await deps.readClipboardText();
  if (text === null) deps.onPasteBlocked?.();
  if (!text) return;
  // The permission prompt can stay open while the document moves on.
  if (editor.isDestroyed || !editor.isEditable) return;
  if (!editor.state.selection.eq(selection)) return;
  // The same way as Ctrl+Shift+V, so the two entry points never diverge. View dispatch syncs through y-prosemirror.
  const { view } = editor;
  pasteAsText(view, text);
  view.focus();
}

/**
 * Run the editor command for an emitted action id. Unknown ids are dropped by
 * the caller (`isContextMenuActionId`) before reaching here, but the `default`
 * arm stays exhaustive-safe.
 */
export async function dispatchContextAction(
  id: ContextMenuActionId,
  deps: DispatchDeps,
): Promise<void> {
  const { editor } = deps;
  if (isSelectionAction(id)) {
    if (hasLiveSelection(editor)) dispatchSelectionAction(id, deps);
    return;
  }

  if (isEditorAction(id)) return runEditorAction(id, editor);

  switch (id) {
    case "ctx:pastePlain":
      return pastePlain(deps);

    case "ctx:link:open": {
      const href = resolveLiveLinkHref(editor, deps);
      if (href) deps.openHref(href); // openHref re-runs isSafeExternalHref
      return;
    }
    case "ctx:link:copy": {
      const href = resolveLiveLinkHref(editor, deps);
      if (!href) return;
      await deps.writeClipboardText(href);
      return;
    }
    case "ctx:link:edit":
      if (editor.isEditable && resolveLiveLinkHref(editor, deps)) deps.editLink?.();
      return;
    case "ctx:link:remove": {
      if (!editor.isEditable || !resolveLiveLinkHref(editor, deps)) return;
      // Caret-inside-link: extend to the whole mark range before unsetting.
      ctxChain(editor).extendMarkRange("link").unsetLink().run();
      return;
    }

    default: {
      // Exhaustiveness guard — a new id added to the union without a case here
      // is a compile error.
      const _never: never = id;
      void _never;
      return;
    }
  }
}
