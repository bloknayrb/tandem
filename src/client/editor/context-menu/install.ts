// Wiring for the editor context menu — issue #923.
//
// Attaches a `contextmenu` listener to the Tiptap content DOM and a Tauri
// `context-menu-action` event listener, translating right-clicks into a
// context menu (`showContextMenu`) and routing emitted action ids back to Tiptap.
//
// Lifecycle (per the Svelte review): this is called from inside the editor's
// creation `$effect` with the *local* editor instance, and the returned
// teardown is invoked before `editor.destroy()`. It must NOT capture the
// reactive `editor` $state. The Tauri `listen()` promise is stored and awaited
// in teardown so a fast doc-switch can't leak a global listener.

import type { Editor } from "@tiptap/core";
import type { Selection } from "@tiptap/pm/state";
import type { HighlightColor } from "../../../shared/types";
import { menuPopup } from "../../context-menu/menu-popup-pair.svelte";
import { showContextMenu } from "../../context-menu/show-menu";
import { closeThemedMenuIn, themedMenu } from "../../context-menu/themed-menu.svelte";
import { isTauriRuntime } from "../../tauri/runtime";
import { isEditingFrozen } from "../../updates/update-lock.svelte";
import { clickedLine } from "./clicked-line";
import { readWithPermission } from "./clipboard";
import { detectContext, normalizePlatform, type Platform } from "./detect";
import { dispatchContextAction } from "./dispatch";
import { canRunEditCommand, runEditCommand } from "./edit-commands";
import { isContextMenuActionId } from "./types";

export interface ContextMenuHostDeps {
  /** Navigate a link href; MUST re-validate via `isSafeExternalHref`. */
  openHref: (href: string) => void;
  /** Request App's transient chat-focus flow. Never receives selection data. */
  focusChat?: () => void;
  /** Open the existing annotation composer for the current PM selection. */
  composeAnnotation?: (kind: "comment" | "note") => void;
  /** Open the shared link editor at the current link caret/range. */
  editLink?: () => void;
  /** Toggle a highlight color on the current selection; `null` removes it (#1361). */
  applyHighlight?: (color: HighlightColor | null) => void;
  /** Would removing a highlight do anything on the current selection? Read at gesture time. */
  canRemoveHighlight?: () => boolean;
  /**
   * The licence refuses the AI (#1521). A LIVE getter, read at gesture time and
   * again when the action fires — never a value captured at install. Required,
   * with no fallback, so a missed wiring is a compile error rather than a menu
   * that fails open.
   */
  isAiDisabled: () => boolean;
  /** Tandem was refused the clipboard: say how to paste instead. */
  onPasteBlocked?: () => void;
  /** Optional platform override (tests); defaults to runtime detection. */
  platform?: Platform;
}

async function readClipboardText(): Promise<string | null> {
  try {
    return await readWithPermission(() => navigator.clipboard.readText());
  } catch {
    return null; // permission denied / unavailable — no-op paste
  }
}

async function writeClipboardText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    /* ignore — copy is best-effort */
  }
}

/**
 * Install the context menu on `editor`. Returns a teardown that removes both
 * listeners. No-op (returns a noop teardown) outside the Tauri runtime so the
 * npm-install browser distribution keeps its native WebView menu.
 */
export function installContextMenu(editor: Editor, deps: ContextMenuHostDeps): () => void {
  if (!isTauriRuntime()) {
    return () => {};
  }

  const dom = editor.view.dom as HTMLElement;
  const platform =
    deps.platform ??
    normalizePlatform(
      typeof navigator !== "undefined" ? navigator.platform || navigator.userAgent : "",
    );

  // The clicked ProseMirror selection is non-sensitive and lets delayed native
  // events reject a target that moved or changed. Link hrefs are never retained.
  let contextSelection: Selection | null = null;

  const runAction = (id: unknown, target: Selection | null) => {
    if (!isContextMenuActionId(id)) return; // drop unknown/forged ids
    void dispatchContextAction(id, {
      editor,
      openHref: deps.openHref,
      isTargetCurrent: () => target !== null && editor.state.selection.eq(target),
      readClipboardText,
      writeClipboardText,
      onPasteBlocked: deps.onPasteBlocked,
      focusChat: deps.focusChat,
      composeAnnotation: deps.composeAnnotation,
      editLink: deps.editLink,
      applyHighlight: deps.applyHighlight,
      isAiDisabled: deps.isAiDisabled,
    });
  };

  const onContextMenu = async (e: MouseEvent) => {
    const targetEl = e.target as HTMLElement | null;
    if (!targetEl) return;

    // Decide whether we own this menu BEFORE touching the selection. On the
    // native-menu path (macOS plain text) we must NOT move the caret — doing so
    // would clear the user's selection and break the native Copy/Look Up the
    // WebView menu is about to show. `hasSelection` here is provisional; it's
    // recomputed below after the selection move for the custom-menu path.
    const req = detectContext({
      targetEl,
      platform,
      hasSelection: false,
      isEditable: editor.isEditable,
      aiDisabled: deps.isAiDisabled(),
    });
    const onNative = () => menuPopup.besideSystemMenu?.(e.clientX, e.clientY);
    if (!req) return onNative(); // native WebView menu — selection untouched

    e.preventDefault();

    // Now that we own the menu: move the PM selection to the click point unless
    // the right-click landed inside an existing selection — right-click doesn't
    // move the caret, so acting on the stale selection would target the wrong
    // place (CRDT review).
    const coords = editor.view.posAtCoords({ left: e.clientX, top: e.clientY });
    if (coords) {
      const { from, to } = editor.state.selection;
      if (coords.pos < from || coords.pos > to) {
        editor.commands.setTextSelection(coords.pos); // selection-ok: collapsed caret
      }
    }
    req.hasSelection = !editor.state.selection.empty;
    req.canRemoveHighlight = req.hasSelection && (deps.canRemoveHighlight?.() ?? false);
    contextSelection = editor.state.selection;

    if (req.kind === "tableCell") {
      // Table command-capability augmentations live in @tiptap/extension-table,
      // not imported by the pure-.ts program — narrow locally (slash-menu
      // pattern) rather than pulling the extension in at runtime.
      const can = editor.can() as ReturnType<Editor["can"]> & {
        mergeCells: () => boolean;
        splitCell: () => boolean;
      };
      req.canMergeCells = can.mergeCells();
      req.canSplitCell = can.splitCell();
    }

    // Native Cut/Copy/Paste/Select All act on the focused webview selection.
    editor.view.focus();

    const target = editor.state.selection;
    await showContextMenu("editor", req, {
      platform,
      event: e,
      run: (id) => runAction(id, target),
      onNative,
      line: () =>
        editor.isDestroyed ? null : clickedLine(editor.view, { x: e.clientX, y: e.clientY }),
      edit: {
        enabled: (command) => canRunEditCommand(command, editor),
        run: (command) => void runEditCommand(command, editor, () => deps.onPasteBlocked?.()),
      },
      restoreFocus: () => {
        if (!editor.isDestroyed) editor.view.focus();
      },
    });
    if (!themedMenu.expected) menuPopup.unhold?.();
  };

  dom.addEventListener("contextmenu", onContextMenu);

  // Store the PROMISE (not the resolved fn) so teardown can await it even if
  // the editor is destroyed before listen() resolves (async-ordering race).
  const unlistenP = import("@tauri-apps/api/event").then(({ listen }) =>
    listen<{ id?: string }>("context-menu-action", (event) => {
      if (!isEditingFrozen()) runAction(event.payload?.id, contextSelection);
    }),
  );
  unlistenP.catch(() => {});

  return () => {
    dom.removeEventListener("contextmenu", onContextMenu);
    closeThemedMenuIn(dom);
    unlistenP.then((un) => un()).catch(() => {});
  };
}
