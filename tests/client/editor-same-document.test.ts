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
    const renamed = { ...tab, filePath: "/notes/new.md" };
    await show(renamed);
    expect(editor.can().undo()).toBe(true);
    await show({ ...renamed, filePath: "/notes/new.txt", format: "txt" });
    expect(editor.can().undo()).toBe(false);
    expect(editor.getText()).toBe("Some text!");
  });

  it("takes the focus the rename field had, and none that is elsewhere", async () => {
    const tab = makeTab();
    const { editor, show } = open(tab);
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    const focus = vi.spyOn(editor.view, "focus");
    await show({ ...tab, filePath: "/notes/new.md" });
    expect(focus).not.toHaveBeenCalled();
    field.remove();
    await show({ ...tab, filePath: "/notes/newer.md" });
    expect(focus).toHaveBeenCalledOnce();
    await show({ ...tab, filePath: "/notes/newer.md", readOnly: true });
    expect(focus).toHaveBeenCalledOnce();
  });
});

it("App.svelte hands out the document itself, never read through the tab", () => {
  // Read through the tab, a rename also restarts the pages of a `.pmd` and every subscription.
  const app = fs.readFileSync("src/client/App.svelte", "utf8");
  expect(app.match(/activeTab[?!]?\.ydoc/g)).toHaveLength(1); // `activeYdoc` itself.
});
