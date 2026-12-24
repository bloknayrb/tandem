// @vitest-environment happy-dom

import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditCommand } from "../../src/client/context-menu/themed-menu.svelte";
import {
  canRunEditCommand,
  runEditCommand,
} from "../../src/client/editor/context-menu/edit-commands";

/** The themed editor menu's clipboard and undo items (#1370). */

const ALL: EditCommand[] = ["undo", "redo", "cut", "copy", "paste", "selectAll"];

function stubEditor(over: { isEditable?: boolean; isDestroyed?: boolean; empty?: boolean } = {}) {
  const selection = { empty: over.empty ?? false, eq: (o: unknown) => o === selection };
  const commands = { undo: vi.fn(), redo: vi.fn(), selectAll: vi.fn() };
  const editor = {
    isEditable: over.isEditable ?? true,
    isDestroyed: over.isDestroyed ?? false,
    state: { selection },
    view: { dom: document.createElement("div"), focus: vi.fn() },
    commands,
  };
  return { editor: editor as unknown as Editor, raw: editor, commands };
}

const allowed = (editor: Editor) => ALL.filter((c) => canRunEditCommand(c, editor));

afterEach(() => vi.unstubAllGlobals());

describe("canRunEditCommand", () => {
  it("offers everything with a selection in an editable document", () => {
    expect(allowed(stubEditor().editor)).toEqual(ALL);
  });
  it("needs a selection to cut or copy", () => {
    expect(allowed(stubEditor({ empty: true }).editor)).toEqual([
      "undo",
      "redo",
      "paste",
      "selectAll",
    ]);
  });
  it("changes nothing in a read-only document", () => {
    expect(allowed(stubEditor({ isEditable: false }).editor)).toEqual(["copy", "selectAll"]);
  });
});

describe("runEditCommand", () => {
  it("re-checks when picked: a document that turned read-only is not undone", async () => {
    const { editor, raw, commands } = stubEditor();
    raw.isEditable = false;
    await runEditCommand("undo", editor, vi.fn());
    expect(commands.undo).not.toHaveBeenCalled();
    raw.isEditable = true;
    await runEditCommand("undo", editor, vi.fn());
    expect(commands.undo).toHaveBeenCalledOnce();
  });

  it("says so when the clipboard is refused", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { read: () => Promise.reject(new DOMException("denied", "NotAllowedError")) },
    });
    const blocked = vi.fn();
    await runEditCommand("paste", stubEditor().editor, blocked);
    expect(blocked).toHaveBeenCalledOnce();
  });

  it("does not paste into a document that turned read-only behind the prompt", async () => {
    const { editor, raw } = stubEditor();
    vi.stubGlobal("navigator", {
      clipboard: {
        read: async () => {
          raw.isEditable = false;
          return [];
        },
      },
    });
    const pasted = vi.fn();
    raw.view.dom.addEventListener("paste", pasted);
    await runEditCommand("paste", editor, vi.fn());
    expect(pasted).not.toHaveBeenCalled();
  });
});
