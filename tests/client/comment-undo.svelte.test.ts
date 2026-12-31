// @vitest-environment happy-dom

import { cleanup, render } from "@testing-library/svelte";
import { Editor } from "@tiptap/core";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { editorCollaboration } from "../../src/client/editor/extensions/collaboration";
import FormattingToolbar from "../../src/client/editor/toolbar/FormattingToolbar.svelte";
import Toolbar from "../../src/client/editor/toolbar/Toolbar.svelte";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { extractText } from "../../src/server/mcp/document-model";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants";
import { posOfWord } from "../helpers/pos-of-word";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

/**
 * The toolbar's Undo button leaves the focus where it is, so it can be pressed
 * with a comment half written. The comment is on what is selected, and an undo
 * puts the cursor back where the undone edit was made: it must not do so here,
 * or the comment closes, or is saved on the words of the other edit.
 */
it("an undo from the toolbar leaves a half-written comment on its words", async () => {
  const ydoc = new Y.Doc();
  loadMarkdown(ydoc, "Alpha secret words here.\n\nSecond paragraph target end.");
  const element = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({
    element,
    extensions: [...buildSchemaExtensions(), editorCollaboration(ydoc)],
  });
  editor.view.coordsAtPos = () => ({ left: 100, right: 101, top: 300, bottom: 310 });
  const select = (word: string) => {
    const from = posOfWord(editor.state.doc, word);
    editor.commands.setTextSelection({ from, to: from + word.length });
  };
  const field = () =>
    document.querySelector<HTMLTextAreaElement>('[data-testid="popup-annotation-input"]');

  editor.view.focus();
  select("secret");
  editor.commands.toggleBold();
  yUndoPluginKey.getState(editor.state).undoManager.stopCapturing();

  const toolbar = render(Toolbar, { props: { editor, ydoc, reduceMotion: true } });
  const bar = render(FormattingToolbar, { props: { editor } });
  select("target");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="selection-popup"]')).not.toBeNull(),
  );
  await toolbar.rerender({ requestCommentFocus: 1 });
  await vi.waitFor(() => expect(field()).not.toBeNull());
  const input = field() as HTMLTextAreaElement;
  input.focus();
  input.value = "Please check this";
  input.dispatchEvent(new Event("input", { bubbles: true }));

  const undo = [...bar.container.querySelectorAll("button")].find((b) =>
    /^undo/i.test(b.getAttribute("aria-label") ?? b.title),
  );
  undo?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  expect(editor.getHTML()).not.toContain("<strong>");
  await vi.waitFor(() => expect(field()?.value).toBe("Please check this"));

  field()?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
  );
  await vi.waitFor(() => expect(ydoc.getMap(Y_MAP_ANNOTATIONS).size).toBe(1));
  const [saved] = ydoc.getMap(Y_MAP_ANNOTATIONS).values();
  const { content, range } = saved as { content: string; range: { from: number; to: number } };
  expect(content).toBe("Please check this");
  expect(extractText(ydoc).slice(range.from, range.to)).toBe("target");
  toolbar.unmount();
  bar.unmount();
  editor.destroy();
});
