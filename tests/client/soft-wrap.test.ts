/** A Markdown file's hand-wrapped lines draw joined; its text keeps them. */

import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { softBreakOffsets } from "../../src/client/editor/extensions/soft-offsets";
import {
  keepLineEnd,
  overLineEnd,
  SoftWrapExtension,
} from "../../src/client/editor/extensions/soft-wrap";
import {
  SlashCommandExtension,
  slashCommandPluginKey,
} from "../../src/client/editor/slash-menu/extension";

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
      // In the editor's order: it is asked about a key after the one below it.
      SlashCommandExtension.configure({ getFormat: () => format }),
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

  describe("Shift+Enter beside a line end", () => {
    const press = (e: Editor, mods: KeyboardEventInit = { shiftKey: true }) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", ...mods });
      expect(e.view.someProp("handleKeyDown", (handle) => handle(e.view, event))).toBe(true);
    };
    /** The first block's text, with `/` for a break and `|` at the caret. */
    const shown = (e: Editor) => {
      const { doc, selection } = e.state;
      const end = doc.firstChild?.nodeSize ?? 0;
      const part = (from: number, to: number) => doc.textBetween(from, to, "", "/");
      return `${part(1, selection.from)}|${part(selection.from, end - 1)}`;
    };

    it.each([
      ["before it", 4, 4, "One/|two."],
      ["after it", 5, 5, "One/|two."],
      ["over the word before it", 1, 4, "/|two."],
      ["over the word after it", 5, 9, "One/|"],
      ["elsewhere", 2, 2, "O/|ne\ntwo."],
    ])("puts the break in its place: %s", (_, from, to, expected) => {
      for (const [as, key] of [
        ["md", { shiftKey: true }],
        ["pmd", { ctrlKey: true }],
      ] as const) {
        const e = open([para("One\ntwo.")]);
        format = as;
        e.commands.setTextSelection({ from, to });
        press(e, key);
        expect(shown(e), as).toBe(expected);
        e.destroy();
      }
    });

    it("a second press adds a line", () => {
      const e = open([para("One\ntwo.")]);
      e.commands.setTextSelection(4);
      press(e);
      press(e);
      expect(shown(e)).toBe("One//|two.");
    });

    it("leaves the keys to an open slash menu", () => {
      const e = open([para("One\ntwo.")]);
      e.commands.insertContentAt(4, " /");
      e.commands.setTextSelection(6);
      e.view.dispatch(e.state.tr.insertText("quote"));
      expect(slashCommandPluginKey.getState(e.state)?.active).toBeTruthy();
      press(e);
      expect(shown(e)).not.toContain("/");
      expect(e.state.doc.firstChild?.textContent).toContain("\n");
    });

    it("leaves a line of a .pmd heading alone, which shows as one", () => {
      const heading = { type: "heading", content: [{ type: "text", text: "One\ntwo" }] };
      const e = open([heading]);
      format = "pmd";
      e.commands.setTextSelection(4);
      press(e);
      expect(shown(e)).toBe("One/|\ntwo");
    });

    it("leaves a line end alone that shows as one", () => {
      const e = open([para("One\ntwo."), para("<i>\n</i>", { markdownHtml: true })]);
      const box = document.createElement("div");
      box.className = "show-soft-breaks";
      e.commands.setTextSelection(14);
      expect(overLineEnd(e.state, softBreakOffsets)).toBeNull();
      box.append(e.view.dom);
      e.commands.setTextSelection(4);
      press(e);
      expect(shown(e)).toBe("One/|\ntwo.");
    });
  });

  it("draws nothing in any other format, and follows a Save As that changes it", () => {
    const e = open([para("a\nb")]);
    format = "txt";
    e.view.dispatch(e.state.tr);
    expect(joined(e)).toEqual([0]);
  });
});
