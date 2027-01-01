import type { Editor } from "@tiptap/core";
import type { EditCommand } from "../../context-menu/themed-menu.svelte";
import { readWithPermission } from "./clipboard";

/**
 * The themed editor menu's Cut, Copy and Paste (#1370). The native
 * items have the webview do it; a menu drawn by the page does the same work here.
 */

/** Read-only leaves what doesn't change the text: the keys do nothing else there either. */
export function canRunEditCommand(command: EditCommand, editor: Editor): boolean {
  if (editor.isDestroyed) return false;
  const { empty } = editor.state.selection;
  if (command === "copy") return !empty;
  return editor.isEditable && (command !== "cut" || !empty);
}

export async function runEditCommand(
  command: EditCommand,
  editor: Editor,
  onPasteBlocked: () => void,
): Promise<void> {
  if (!canRunEditCommand(command, editor)) return;
  switch (command) {
    case "cut":
    case "copy":
      // Raises the real cut/copy event, which ProseMirror and Tandem's own
      // serializers handle. It needs the click's activation, so no await first.
      document.execCommand(command);
      return;
    case "paste":
      return paste(editor, onPasteBlocked);
  }
}

/**
 * Hand the clipboard to the editor as the paste event Ctrl+V would raise, so
 * every paste rule (links, `.pmd` source, Markdown) applies unchanged.
 */
async function paste(editor: Editor, onPasteBlocked: () => void): Promise<void> {
  const { selection } = editor.state;
  let data: DataTransfer;
  try {
    data = await readWithPermission(readClipboard);
  } catch {
    onPasteBlocked();
    return;
  }
  // The permission prompt can stay open for a while.
  if (!canRunEditCommand("paste", editor) || !editor.state.selection.eq(selection)) return;
  editor.view.dom.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
  );
  editor.view.focus();
}

async function readClipboard(): Promise<DataTransfer> {
  const data = new DataTransfer();
  // Unsanitized is what Ctrl+V delivers; ProseMirror parses it inertly.
  // Engines without the option ignore it.
  const read = navigator.clipboard.read as (options?: {
    unsanitized: string[];
  }) => Promise<ClipboardItem[]>;
  for (const item of await read.call(navigator.clipboard, { unsanitized: ["text/html"] })) {
    await Promise.all(
      ["text/plain", "text/html"]
        .filter((type) => item.types.includes(type))
        .map(async (type) => data.setData(type, await (await item.getType(type)).text())),
    );
  }
  return data;
}
