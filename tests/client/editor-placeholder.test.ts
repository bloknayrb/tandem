import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";

/** "Start typing…" belongs on the first line of a blank document and nowhere else. */

const PROMPT = "Start typing…";
let editor: Editor;

function mount(content: string): void {
  editor = new Editor({
    element: document.body.appendChild(document.createElement("div")),
    extensions: buildSchemaExtensions(),
    editorProps: {},
    content,
  });
}

/** The prompt on the line the caret is put on, which must be one that could carry it. */
function promptAt(block: number): string | null {
  let pos = 1;
  for (let i = 0; i < block; i++) pos += editor.state.doc.child(i).nodeSize;
  editor.commands.setTextSelection(pos);
  const line = editor.view.dom.children[block];
  expect(line.classList.contains("is-empty")).toBe(true);
  return line.getAttribute("data-placeholder");
}

afterEach(() => {
  const holder = editor.view.dom.parentElement;
  editor.destroy();
  holder?.remove();
});

describe("the start-typing prompt", () => {
  it("shows on the first line of a blank document, and only there", () => {
    mount("<p></p><p></p>");
    expect(promptAt(0)).toBe(PROMPT);
    expect(promptAt(1)).toBe("");
  });

  it.each([
    ["below text", "<p>Text</p><p></p>", 1],
    ["above text", "<p></p><p>Text</p>", 0],
    ["between headings", "<h1>One</h1><p></p><h2>Two</h2>", 1],
    ["above a rule", "<p></p><hr>", 0],
    ["above an empty table", "<p></p><table><tr><td><p></p></td></tr></table>", 0],
  ])("does not show on an empty line %s", (_where, content, block) => {
    mount(content);
    expect(promptAt(block)).toBe("");
  });

  it("goes when text is typed and returns when it is all deleted", () => {
    mount("<p></p>");
    expect(promptAt(0)).toBe(PROMPT);
    editor.commands.insertContent("Hi");
    expect(editor.view.dom.querySelector("[data-placeholder]")).toBeNull();
    editor.commands.splitBlock();
    expect(promptAt(1)).toBe("");
    editor.commands.clearContent();
    expect(promptAt(0)).toBe(PROMPT);
  });
});
