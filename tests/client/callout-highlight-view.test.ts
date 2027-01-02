import type { Editor, JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import { CalloutViewExtension } from "../../src/client/editor/extensions/callout-view";
import {
  FindReplaceExtension,
  findReplaceKey,
} from "../../src/client/editor/extensions/find-replace";
import { HighlightViewExtension } from "../../src/client/editor/extensions/highlight-view";
import { SoftWrapExtension } from "../../src/client/editor/extensions/soft-wrap";
import { SLASH_COMMANDS } from "../../src/client/editor/slash-menu/commands";
import { copiedText } from "../../src/client/editor/utils/copy-text";
import { RAW_MARKDOWN_MARK } from "../../src/shared/constants";
import { closeNotes, type NoteOptions, openNote, para } from "../helpers/drawn-note";

/**
 * Callouts and `==marked==` words drawn over their text. What is where on screen, the
 * keys, and the file are `tests/e2e/callouts-highlights.spec.ts`'s.
 */

afterEach(closeNotes);

const quote = (...content: JSONContent[]): JSONContent => ({ type: "blockquote", content });
const end = para("end");

function open(content: JSONContent[], options?: NoteOptions) {
  const note = openNote(
    content,
    (getFormat) => [
      CalloutViewExtension.configure({ getFormat }),
      HighlightViewExtension.configure({ getFormat }),
      SoftWrapExtension.configure({ getFormat }),
      FindReplaceExtension,
    ],
    options,
  );
  const { editor } = note;
  const type = (text: string) => editor.view.dispatch(editor.state.tr.insertText(text));
  const text = () => editor.state.doc.textBetween(0, editor.state.doc.content.size, "¶", "\n");
  return { ...note, type, text };
}

const find = (editor: Editor, query: string) =>
  editor.commands.find({ query } as Parameters<typeof editor.commands.find>[0]);

describe("callouts", () => {
  it("draws the box, the icon on one character, and the title, with the marker hidden", () => {
    const { all, texts } = open([quote(para("[!warning] The title\nbody")), end]);
    const [box] = all("blockquote.callout");
    expect(box.dataset.callout).toBe("warning");
    expect(box.getAttribute("role")).toBe("note");
    expect(box.getAttribute("aria-label")).toBe("Warning");
    expect(texts(".callout-icon")).toEqual(["["]);
    expect(texts(".ends-hide").join("")).toBe("[!warning] ");
    expect(texts(".callout-title")).toEqual(["The title"]);
    // The line end after it is not one of those drawn as a space.
    expect(texts(".tandem-soft-wrap")).toEqual([]);
    expect(texts(".callout-name")).toEqual([]);
  });

  it("names the kind where there is no title, until the marker shows", () => {
    const { all, texts, caret } = open([quote(para("[!my-kind]\nbody")), end]);
    expect(all(".callout-name").map((e) => [e.textContent, e.dataset.calloutName])).toEqual([
      ["]", "My kind"],
    ]);
    expect(all(".callout")[0].dataset.callout).toBe("note");
    caret(4);
    expect(texts(".callout-name")).toEqual([]);
    expect(texts(".ends-hide")).toEqual([]);
    expect(texts(".callout-source").join("")).toBe("[!my-kind]");
    expect(texts(".callout-icon")).toEqual(["["]);
  });

  it("keeps one icon and one name where a match splits the marker", () => {
    const { editor, texts } = open([quote(para("[!note]\nnote")), end]);
    find(editor, "note");
    expect(findReplaceKey.getState(editor.state)?.matches).toHaveLength(2);
    expect(texts(".callout-icon")).toEqual(["["]);
    // The first match is in the marker, so the marker shows.
    expect(texts(".ends-hide")).toEqual([]);
    editor.commands.findNext();
    expect(texts(".ends-hide").join("")).toBe("[!note]");
    expect(texts(".callout-icon")).toEqual(["["]);
    expect(texts(".callout-name")).toEqual(["]"]);
  });

  it("draws one in another, and one in a list", () => {
    const inner = quote(para("[!tip] In"));
    const list: JSONContent = {
      type: "bulletList",
      content: [{ type: "listItem", content: [para("item"), quote(para("[!bug] Deep"))] }],
    };
    const { all } = open([quote(para("[!note] Out"), inner), list, end]);
    expect(all(".callout").map((e) => e.dataset.callout)).toEqual(["note", "tip", "bug"]);
  });

  it.each([
    ["a quote", quote(para("words"))],
    ["a paragraph", para("[!note] no quote")],
    ["a kind in a link", quote(para(["[!note]", "link"], " x"))],
    ["a kind in code", quote(para(["[!note]", "code"]))],
    ["a kind kept as written", quote(para(["[!note]", RAW_MARKDOWN_MARK]))],
    ["a kind partly in bold", quote(para("[!no", ["te", "bold"], "]"))],
    ["a second paragraph", quote(para("one"), para("[!note]"))],
    ["words right after it", quote(para("[!note]words"))],
  ])("leaves %s alone", (_name, block) => {
    const { all } = open([block, end]);
    expect(all(".callout, .callout-icon, .ends-hide")).toEqual([]);
  });

  it("is Markdown only, and shows no marker where nothing can be edited", () => {
    expect(open([quote(para("[!note] a")), end], { format: "txt" }).all(".callout")).toEqual([]);
    const { texts, caret } = open([quote(para("[!note] a")), end], { editable: false });
    caret(4);
    expect(texts(".ends-hide").join("")).toBe("[!note] ");
  });

  it("follows what is typed", () => {
    const { all, type, caret, editor } = open([quote(para("[!warning")), end]);
    caret(11);
    expect(all(".callout")).toHaveLength(0);
    type("]");
    expect(all(".callout")[0].dataset.callout).toBe("warning");
    editor.view.dispatch(editor.state.tr.delete(4, 11));
    expect(all(".callout")).toHaveLength(0);
  });
});

it("gives a break at a title's end a line of its own, above the line end that is there", () => {
  const { editor, text, caret } = open([quote(para("[!note] Title\nbody")), end]);
  caret(15);
  editor.commands.keyboardShortcut("Shift-Enter");
  expect(text()).toBe("[!note] Title\n\nbody¶end");
  // In the body the break takes the place of the line end, which draws as a space.
  const other = open([quote(para("[!note] Title\nbody\nmore")), end]);
  other.caret(20);
  other.editor.commands.keyboardShortcut("Shift-Enter");
  expect(other.text()).toBe("[!note] Title\nbody\nmore¶end");
});

describe("what is left after a bare marker", () => {
  const typed = (added: string) => {
    const o = open([quote(para("[!note]"), para("body")), end]);
    o.caret(9);
    o.type(added);
    return o;
  };

  it("goes when the caret leaves", () => {
    const o = typed(" ");
    expect(o.text()).toBe("[!note] ¶body¶end");
    o.caret(14);
    expect(o.text()).toBe("[!note]¶body¶end");
  });

  it("goes with a line break nothing follows", () => {
    const o = typed(" ");
    o.editor.commands.setHardBreak();
    // The caret is on the new line, which is in use.
    expect(o.text()).toBe("[!note]\n¶body¶end");
    o.caret(15);
    expect(o.text()).toBe("[!note]¶body¶end");
  });

  it("stays when it is a title, or its first line has one below", () => {
    const title = typed(" T ");
    title.caret(16);
    expect(title.text()).toBe("[!note] T ¶body¶end");
    const below = typed(" ");
    below.editor.commands.setHardBreak();
    below.type("x");
    below.caret(16);
    expect(below.text()).toBe("[!note]\nx¶body¶end");
  });

  it("stays when the user typed nothing there, and after a change that arrived", () => {
    const o = open([quote(para("[!note] "), para("body")), end]);
    o.caret(9);
    o.caret(15);
    expect(o.text()).toBe("[!note] ¶body¶end");
    const arrived = typed(" ");
    const { tr } = arrived.editor.state;
    arrived.editor.view.dispatch(
      tr
        .insertText("x", tr.doc.content.size - 1)
        .setSelection(TextSelection.create(tr.doc, 14))
        .setMeta(ySyncPluginKey, { isChangeOrigin: true }),
    );
    expect(arrived.text()).toBe("[!note] ¶body¶endx");
  });
});

describe("marked words", () => {
  it("draws the words without their signs, and the source at the caret", () => {
    const { all, texts, caret } = open([para("a ==b c== d ==🔴e=="), end]);
    expect(all(".md-mark").map((e) => [e.textContent, e.dataset.mark])).toEqual([
      ["b c", "yellow"],
      ["e", "red"],
    ]);
    expect(texts(".ends-hide")).toEqual(["==", "==", "==🔴", "=="]);
    caret(4);
    expect(texts(".md-mark")).toEqual(["==b c==", "e"]);
  });

  it("goes through bold words, a link, and a line end", () => {
    const { texts } = open([para("==a ", ["b", "bold"], " ", ["l", "link"], "\nc=="), end]);
    expect(texts(".md-mark").join("")).toBe("a b l\nc");
  });

  it("takes no sign from code, a formula, or Markdown kept as written", () => {
    const { texts } = open([
      para(["a==b", "code"], " ==c=="),
      para("$a==b$ and $c==d$"),
      para(["==x==", RAW_MARKDOWN_MARK]),
      para("==it is ", ["a==b", "code"], " here=="),
      { type: "codeBlock", content: [{ type: "text", text: "==no==" }] },
      end,
    ]);
    expect(texts(".md-mark").join("|")).toBe("c|it is |a==b| here");
  });

  it("sets no role, title, or test id, which a link's or a comment's would lose to", () => {
    const { all } = open([para("==a=="), end]);
    expect(all(".md-mark")[0].getAttributeNames().sort()).toEqual(["class", "data-mark"]);
  });

  it("shows the source under the match of a search", () => {
    const { editor, texts } = open([para("==a== =b="), end]);
    find(editor, "==");
    expect(texts(".ends-hide")).toEqual([]);
  });

  it("is put on and taken off by Ctrl+Shift+H, as text a file can hold", () => {
    const o = open([para("one two three"), end]);
    const press = (from: number, to = from) => {
      o.editor.commands.setTextSelection({ from, to });
      o.editor.commands.keyboardShortcut("Mod-Shift-h");
      return o.text();
    };
    expect(press(4, 9)).toBe("one ==two== three¶end");
    expect(press(8)).toBe("one two three¶end");
    // Nothing selected, and more than one block.
    expect(press(3)).toBe("one two three¶end");
    expect(press(3, 17)).toBe("one two three¶end");
  });

  it("is Markdown only", () => {
    expect(open([para("==a=="), end], { format: "pmd" }).all(".md-mark")).toEqual([]);
  });
});

it("redraws only the block that changed, in a long note", () => {
  const blocks = Array.from({ length: 200 }, (_, i) => [
    quote(para(`[!note] Title ${i}\nbody`)),
    para(`some ==marked ${i}== words`),
  ]).flat();
  const { all, type, caret } = open([...blocks, end]);
  expect(all(".callout")).toHaveLength(200);
  const last = all(".callout").at(-1);
  caret(24);
  type("x");
  expect(all(".callout").at(-1)).toBe(last);
});

describe("the slash menu's callout", () => {
  const row = SLASH_COMMANDS.find((c) => c.id === "callout");

  it("is there in Markdown only", () => {
    const given = ["md", "pmd", "txt"].map((f) => row?.inFormat?.(f));
    expect(given).toEqual([true, false, false]);
  });

  it("makes a box with the caret in the line for its words", () => {
    const { editor, all, text, type } = open([para()]);
    row?.run(editor);
    type("words");
    expect(text()).toContain("[!note]¶words");
    expect(all(".callout-name")).toHaveLength(1);
  });

  it("goes below a line that has words", () => {
    const { editor, text } = open([para("first"), end]);
    editor.commands.setTextSelection(3);
    row?.run(editor);
    expect(text()).toBe("first¶[!note]¶¶end");
  });
});

describe("a copy as plain text", () => {
  const copied = (o: ReturnType<typeof open>, from: number, to: number, drawsCallouts = true) => {
    o.editor.commands.setTextSelection({ from, to });
    const { selection } = o.editor.state;
    return copiedText(selection.content(), {
      joinLines: true,
      drawsCallouts,
      plaintext: false,
      from: selection.$from,
    });
  };

  it("keeps the title's line, and joins the ones under it", () => {
    const o = open([quote(para("[!tip] A ", ["title", "bold"], "\none\ntwo")), end]);
    const size = o.editor.state.doc.content.size;
    expect(copied(o, 1, size)).toBe("[!tip] A title\none two\nend");
    // From inside the title, where the copy has no marker.
    expect(copied(o, 11, 26)).toBe("title\none two");
    expect(copied(o, 17, 26)).toBe("one two");
    expect(copied(o, 1, size, false)).toBe("[!tip] A title one two\nend");
    const plain = open([para("[!tip] no quote\none"), end]);
    expect(copied(plain, 1, 26)).toBe("[!tip] no quote one\nend");
  });
});
