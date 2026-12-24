import { Editor } from "@tiptap/core";
import { AllSelection, TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { FindReplaceExtension } from "../../../src/client/editor/extensions/find-replace";
import { FrontmatterGuardExtension } from "../../../src/client/editor/extensions/frontmatter-guard";
import {
  COLLAPSED_CLASS,
  FrontmatterViewExtension,
  SOURCE_CLASS,
} from "../../../src/client/editor/extensions/frontmatter-view";
import {
  RevealFlashExtension,
  setRevealFlash,
} from "../../../src/client/editor/extensions/reveal-flash";
import {
  readFrontmatter,
  showFrontmatterAsText,
  writeFrontmatter,
} from "../../../src/client/editor/properties/properties-commands";

const FM = "---\ntitle: A\n---";
const END = FM.length + 2;

let editor: Editor;
afterEach(() => editor.destroy());

function make(body: string[], format = "md", front: string | null = FM): Editor {
  const paragraph = (text: string, attrs?: Record<string, unknown>) => ({
    type: "paragraph",
    attrs,
    content: text ? [{ type: "text", text }] : [],
  });
  const raw = { markdownRaw: true, markdownFrontmatter: true };
  editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      ...buildSchemaExtensions(),
      RevealFlashExtension,
      FindReplaceExtension,
      FrontmatterGuardExtension.configure({ getFormat: () => format }),
      FrontmatterViewExtension.configure({ getFormat: () => format }),
    ],
    content: {
      type: "doc",
      content: [...(front ? [paragraph(front, raw)] : []), ...body.map((t) => paragraph(t))],
    },
  });
  return editor;
}

const collapsed = () => editor.view.dom.querySelector(`.${COLLAPSED_CLASS}`) !== null;

function select(anchor: number, head = anchor): [number, number] {
  const { state, view } = editor;
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, anchor, head)));
  return [editor.state.selection.anchor, editor.state.selection.head];
}

describe("the hidden front matter", () => {
  it("is collapsed in a Markdown note only, and comes back as text on request", () => {
    make(["Body"], "pmd");
    expect(collapsed()).toBe(false);
    editor.destroy();
    make(["Body"]);
    expect(collapsed()).toBe(true);
    showFrontmatterAsText(editor, true);
    expect(collapsed()).toBe(false);
    expect(editor.view.dom.querySelector(`.${SOURCE_CLASS}`)).not.toBeNull();
    expect(select(3)).toEqual([3, 3]);
  });

  it("shown as text, is stepped into from the body whatever Show raw markdown says", () => {
    make(["Body"]);
    // What App.svelte puts around the editor while the setting is off.
    const wrap = document.createElement("div");
    wrap.className = "hide-raw-md";
    wrap.append(editor.view.dom.parentElement as HTMLElement);
    const press = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      editor.view.someProp("handleKeyDown", (f) => f(editor.view, event));
      return editor.state.selection.from;
    };
    select(END + 1);
    expect(press("Backspace")).toBe(END + 1);
    showFrontmatterAsText(editor, true);
    select(END + 1);
    expect(press("Backspace")).toBe(END - 1);
    expect(press("Delete")).toBe(END + 1);
    expect(editor.state.doc.childCount).toBe(2);
  });

  it("never holds an end of the selection, but goes with the whole note", () => {
    make(["Body", "More"]);
    const body = END + 1;
    expect(select(1)).toEqual([body, body]);
    expect(select(FM.length)).toEqual([body, body]);
    expect(select(3, 6)).toEqual([body, body]);
    expect(select(body + 2, 3)).toEqual([body + 2, body]);
    expect(select(3, body + 2)).toEqual([body, body + 2]);
    const last = editor.state.doc.content.size - 1;
    expect(select(1, last)).toEqual([1, last]);
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    expect(editor.state.selection.from).toBe(0);
  });

  it("with nothing below it, takes the caret at its end, and typing goes below it", () => {
    make([]);
    expect(select(2)).toEqual([1 + FM.length, 1 + FM.length]);
    editor.view.dispatch(editor.state.tr.insertText("Hi"));
    expect(readFrontmatter(editor)).toBe(FM);
    expect(editor.state.doc.child(1).textContent).toBe("Hi");
  });

  it("with nothing below it, a delete key does nothing and a typed key goes below it", () => {
    make([]);
    select(2);
    const press = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", init);
      return editor.view.someProp("handleKeyDown", (f) => f(editor.view, event)) ?? false;
    };
    for (const mods of [{}, { ctrlKey: true }, { altKey: true }]) {
      expect(press({ key: "Backspace", ...mods })).toBe(true);
    }
    expect(readFrontmatter(editor)).toBe(FM);
    expect(press({ key: "b", ctrlKey: true })).toBe(true); // Bold, not text
    expect(editor.state.doc.childCount).toBe(1);
    expect(press({ key: "b" })).toBe(false);
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.selection.$from.parent).toBe(editor.state.doc.child(1));
  });

  it("shows its source when Replace all would change it", () => {
    make(["title title"]);
    select(END + 8);
    editor.commands.find({
      query: "title",
      caseSensitive: false,
      wholeWord: false,
      regexMode: false,
    });
    expect(collapsed()).toBe(false);
  });

  it("shows its source for a find match or a reveal inside it, not for one below", () => {
    make(["Body"]);
    const find = (query: string) =>
      editor.commands.find({ query, caseSensitive: false, wholeWord: false, regexMode: false });
    find("Body");
    expect(collapsed()).toBe(true);
    find("title");
    expect(collapsed()).toBe(false);
    showFrontmatterAsText(editor, false);
    editor.commands.findClose();
    editor.view.dispatch(setRevealFlash(editor.state.tr, END + 1, END + 3));
    expect(collapsed()).toBe(true);
    editor.view.dispatch(setRevealFlash(editor.state.tr, 5, 8));
    expect(collapsed()).toBe(false);
  });
});

describe("writing it from the list", () => {
  it("changes the block in place, puts it on top, and removes it when nothing is left", () => {
    make(["Body"]);
    writeFrontmatter(editor, "---\ntitle: B\n---");
    expect(readFrontmatter(editor)).toBe("---\ntitle: B\n---");
    writeFrontmatter(editor, "---\n---");
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.textContent).toBe("Body");
    writeFrontmatter(editor, FM);
    expect(readFrontmatter(editor)).toBe(FM);
    expect(editor.state.doc.childCount).toBe(2);
  });
});
