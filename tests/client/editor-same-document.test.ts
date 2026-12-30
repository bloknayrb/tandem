/**
 * A rename, Save As and "Make editable" replace the tab object and keep the
 * document. The editor must survive that: a rebuilt one starts with the caret at
 * the top and no Undo.
 */
import fs from "node:fs";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { render } from "@testing-library/svelte";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { handFocusToEditor, takeHandedFocus } from "../../src/client/editor/focus-handover";
import type { OpenTab } from "../../src/client/types";
import EditorTabHarness from "./fixtures/EditorTabHarness.svelte";

const docs: Y.Doc[] = [];
afterEach(() => {
  for (const doc of docs.splice(0)) doc.destroy();
});

function makeTab(over: Partial<OpenTab> = {}): OpenTab {
  const ydoc = new Y.Doc();
  docs.push(ydoc);
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText("Some text")]);
  ydoc.getXmlFragment("default").insert(0, [p]);
  const provider = {
    synced: true,
    document: ydoc,
    awareness: new Awareness(ydoc),
    configuration: { name: "doc-1" },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
  return {
    id: "doc-1",
    filePath: "/notes/old.md",
    fileName: "old.md",
    format: "md",
    readOnly: false,
    source: "file",
    ydoc,
    provider,
    ...over,
  };
}

function open(tab: OpenTab) {
  const onEditorReady = vi.fn<(ed: TiptapEditor | null) => void>();
  const view = render(EditorTabHarness, { tab, onEditorReady });
  const editor = onEditorReady.mock.lastCall?.[0];
  if (!editor) throw new Error("no editor");
  onEditorReady.mockClear();
  return { editor, onEditorReady, show: (next: OpenTab) => view.rerender({ tab: next }) };
}

describe("the same document under a replaced tab", () => {
  it.each<[string, Partial<OpenTab>]>([
    ["file name", { fileName: "new.md" }],
    ["path", { filePath: "/notes/new.md" }],
    ["format", { format: "txt" }],
    ["read-only state", { readOnly: true }],
    ["source", { source: "upload" }],
  ])("a new %s keeps the editor", async (_, change) => {
    const tab = makeTab();
    const { editor, onEditorReady, show } = open(tab);
    editor.commands.setTextSelection(5);
    await show({ ...tab, ...change });
    expect(onEditorReady).not.toHaveBeenCalled();
    expect(editor.isDestroyed).toBe(false);
    expect(editor.state.selection.from).toBe(5);
  });

  it("another document gets another editor", async () => {
    const { editor, onEditorReady, show } = open(makeTab());
    await show(makeTab());
    expect(onEditorReady).toHaveBeenCalled();
    expect(editor.isDestroyed).toBe(true);
  });

  it("Undo survives a rename, but not becoming plain text", async () => {
    const tab = makeTab();
    const { editor, show } = open(tab);
    editor.commands.insertContentAt(10, "!");
    const looked = vi.fn(() => editor.can().undo());
    editor.on("transaction", looked); // As the toolbar does, for its Undo button.
    const renamed = { ...tab, filePath: "/notes/new.md" };
    await show(renamed);
    expect(editor.can().undo()).toBe(true);
    await show({ ...renamed, filePath: "/notes/new.txt", format: "txt" });
    expect(editor.can().undo()).toBe(false);
    expect(looked).toHaveLastReturnedWith(false);
    expect(editor.getText()).toBe("Some text!");
  });

  describe("the focus", () => {
    const at = (tab: OpenTab, name: string) => ({ ...tab, filePath: `/notes/${name}.md` });

    it("goes to the editor from the control that is gone, once", async () => {
      const tab = makeTab();
      const { editor, show } = open(tab);
      const focus = vi.spyOn(editor.view, "focus");
      handFocusToEditor(tab.id);
      await show(at(tab, "new"));
      expect(focus).toHaveBeenCalledOnce();
      // Claude renamed it, say, while nothing had the focus.
      await show(at(tab, "newer"));
      expect(focus).toHaveBeenCalledOnce();
    });

    it("stays on another control", async () => {
      const tab = makeTab();
      const { editor, show } = open(tab);
      const field = document.createElement("input");
      document.body.append(field);
      field.focus();
      const focus = vi.spyOn(editor.view, "focus");
      handFocusToEditor(tab.id);
      await show(at(tab, "new"));
      field.remove();
      expect(focus).not.toHaveBeenCalled();
    });

    it("waits for a read-only document to become editable", async () => {
      const tab = makeTab({ readOnly: true });
      const { editor, show } = open(tab);
      const focus = vi.spyOn(editor.view, "focus");
      handFocusToEditor(tab.id);
      await show({ ...tab, fileName: "x.md" });
      expect(focus).not.toHaveBeenCalled();
      await show({ ...tab, readOnly: false });
      expect(focus).toHaveBeenCalledOnce();
    });

    it("is not kept for an editor opened later", async () => {
      const tab = makeTab();
      const { show } = open(makeTab({ id: "doc-0" }));
      handFocusToEditor(tab.id);
      await show(tab);
      expect(takeHandedFocus(tab.id)).toBe(false);
    });
  });
});

it("App.svelte hands out the document itself, never read through the tab", () => {
  // Read through the tab, a rename also restarts the pages of a `.pmd` and every subscription.
  const app = fs.readFileSync("src/client/App.svelte", "utf8");
  expect(app.match(/activeTab[?!]?\.ydoc/g)).toHaveLength(1); // `activeYdoc` itself.
});
