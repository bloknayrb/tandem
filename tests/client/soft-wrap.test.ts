/** A Markdown file's hand-wrapped lines draw joined; its text keeps them. */

import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { keepLineEnd, SoftWrapExtension } from "../../src/client/editor/extensions/soft-wrap";

const para = (text: string, attrs = {}): JSONContent => ({
  type: "paragraph",
  attrs,
  content: [{ type: "text", text }],
});

let editor: Editor | undefined;
let format = "md";
afterEach(() => editor?.destroy());

function open(content: JSONContent[]): Editor {
  format = "md";
  editor = new Editor({
    element: document.createElement("div"),
    content: { type: "doc", content },
    extensions: [
      ...buildSchemaExtensions(),
      SoftWrapExtension.configure({ getFormat: () => format }),
    ],
  });
  return editor;
}

/** Per top-level block: how many line ends draw as a space. */
const joined = (e: Editor) =>
  [...e.view.dom.children].map((block) => {
    const spans = [...block.querySelectorAll(".tandem-soft-wrap")];
    expect(spans.every((span) => span.textContent === "\n")).toBe(true);
    return spans.length;
  });

describe("soft line ends in Markdown", () => {
  it("draws them as spaces, and leaves code and raw blocks alone", () => {
    const e = open([
      para("a\nb\nc"),
      { type: "codeBlock", content: [{ type: "text", text: "x\ny" }] },
      para("<div>\n</div>", { markdownHtml: true }),
    ]);
    expect(joined(e)).toEqual([2, 0, 0]);
    expect(e.state.doc.firstChild?.textContent).toBe("a\nb\nc");
  });

  it("follows edits: typed text, a split, a paste, a removed line end, a block turned into code", () => {
    const e = open([para("a\nb"), para("c\nd")]);
    e.commands.insertContentAt(2, "zz");
    expect(joined(e)).toEqual([1, 1]);
    e.commands.insertContentAt(e.state.doc.content.size, [para("p\nq\nr")]);
    expect(joined(e)).toEqual([1, 1, 2]);
    e.view.dispatch(e.state.tr.split(2));
    expect(joined(e)).toEqual([0, 1, 1, 2]);
    e.view.dispatch(e.state.tr.delete(4, 5)); // the first paragraph's line end
    const text = e.state.doc.textBetween(0, e.state.doc.content.size, "|");
    const expected = e.state.doc.content.content.map((n) => n.textContent.split("\n").length - 1);
    expect(joined(e), text).toEqual(expected);
    e.commands.setTextSelection(e.state.doc.content.size - 2);
    e.commands.setCodeBlock();
    expect(joined(e).at(-1)).toBe(0);
  });

  it("keeps the line end the browser swaps for a space when typing beside it", () => {
    const e = open([para("ab\ncd")]);
    // The text after the keystroke, with `|` at the caret.
    const type = (from: number, to: number, text: string) => {
      const tr = keepLineEnd(e.state, from, to, text);
      if (!tr) return undefined;
      const [text0, at] = [tr.doc.textContent, tr.selection.from - 1];
      return `${text0.slice(0, at)}|${text0.slice(at)}`;
    };
    e.commands.setTextSelection(4);
    expect(type(3, 4, " X")).toBe("ab\nX|cd");
    expect(type(3, 4, "X ")).toBe("abX|\ncd");
    expect(type(4, 4, " ")).toBeUndefined();
    // The user's own replacement of a selected line end stands.
    e.commands.setTextSelection({ from: 3, to: 4 });
    expect(type(3, 4, " ")).toBeUndefined();
  });

  it("draws nothing in any other format, and follows a Save As that changes it", () => {
    const e = open([para("a\nb")]);
    format = "txt";
    e.view.dispatch(e.state.tr);
    expect(joined(e)).toEqual([0]);
  });
});
