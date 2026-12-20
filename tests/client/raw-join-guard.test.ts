import { Editor, type JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";

/**
 * Backspace and Delete never join raw source with ordinary text (raw-join-guard.ts):
 * the joined block would keep one side's attributes, and the save would then write
 * source as escaped prose or prose as raw source.
 */

const editors: Editor[] = [];

afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

const raw = (text: string, attr = "markdownHtml"): JSONContent => ({
  type: "paragraph",
  attrs: { [attr]: true },
  content: [{ type: "text", text }],
});
const para = (text: string): JSONContent => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});
const heading = (text: string): JSONContent => ({
  type: "heading",
  attrs: { level: 2 },
  content: [{ type: "text", text }],
});

function makeEditor(content: JSONContent[], wrapClass?: string) {
  const host = document.createElement("div");
  if (wrapClass) host.className = wrapClass;
  const element = document.createElement("div");
  host.append(element);
  document.body.append(host);
  const editor = new Editor({
    element,
    content: { type: "doc", content },
    extensions: buildSchemaExtensions(),
  });
  editors.push(editor);
  return editor;
}

/** A real key press through every handleKeyDown, in plugin order. */
function press(editor: Editor, key: string, mods: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods });
  editor.view.someProp("handleKeyDown", (f) => f(editor.view, event));
}

function caret(editor: Editor, at: number) {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
}

const texts = (editor: Editor) => {
  const out: [string, boolean][] = [];
  editor.state.doc.forEach((n) => {
    out.push([n.textContent, !!(n.attrs.markdownHtml || n.attrs.markdownRaw)]);
  });
  return out;
};

describe("raw join guard", () => {
  it("steps into the neighbour on every Backspace and Delete variant", () => {
    for (const mods of [
      {},
      { shiftKey: true },
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
    ]) {
      const editor = makeEditor([raw("<div>x</div>"), para("Prose.")]);
      caret(editor, 15); // start of "Prose."
      press(editor, "Backspace", mods);
      expect(texts(editor)).toEqual([
        ["<div>x</div>", true],
        ["Prose.", false],
      ]);
      expect(editor.state.selection.from).toBe(13);
      caret(editor, 13);
      press(editor, "Delete", mods);
      expect(editor.state.doc.childCount).toBe(2);
      expect(editor.state.selection.from).toBe(15);
    }
  });

  it("guards a heading beside raw source too", () => {
    const editor = makeEditor([raw(":::"), heading("Totals")]);
    caret(editor, 6);
    press(editor, "Backspace");
    expect(texts(editor)).toEqual([
      [":::", true],
      ["Totals", false],
    ]);
    expect(editor.state.selection.from).toBe(4);
  });

  it("never steps into raw markdown that Show raw markdown is hiding", () => {
    const editor = makeEditor([raw("[^1]: note", "markdownRaw"), para("Prose.")], "hide-raw-md");
    caret(editor, 13);
    press(editor, "Backspace");
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.selection.from).toBe(13);
  });

  it("deletes a selection across the seam inside each block, keeping them apart", () => {
    const editor = makeEditor([para("Hello world."), raw("<div>abc</div>"), para("Tail.")]);
    // From "world." to the middle of the raw block.
    const from = 7;
    const to = 15 + "<div>".length + 1;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
    );
    press(editor, "Backspace");
    expect(texts(editor)).toEqual([
      ["Hello ", false],
      ["bc</div>", true],
      ["Tail.", false],
    ]);
    expect(editor.state.selection.from).toBe(7);
  });

  it("types over a selection across the seam without joining the blocks", () => {
    const editor = makeEditor([para("Hello world."), raw("<div>abc</div>")]);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7, 21)),
    );
    const handled = editor.view.someProp("handleTextInput", (f) =>
      f(editor.view, 7, 21, "X", () => editor.state.tr),
    );
    expect(handled).toBe(true);
    expect(texts(editor)).toEqual([
      ["Hello X", false],
      ["bc</div>", true],
    ]);
  });

  it("leaves joins between two ordinary paragraphs alone", () => {
    const editor = makeEditor([para("One."), para("Two.")]);
    caret(editor, 7);
    press(editor, "Backspace");
    expect(texts(editor)).toEqual([["One.Two.", false]]);
  });
});
