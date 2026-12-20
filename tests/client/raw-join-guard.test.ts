import { Editor, type JSONContent } from "@tiptap/core";
import { Fragment, Slice } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { ReplaceAroundStep } from "@tiptap/pm/transform";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { deleteDirection } from "../../src/client/editor/extensions/raw-join-guard";
import { RefusedChange, runChange } from "../../src/client/editor/utils/applied-run";
import { applySuggestion } from "../../src/client/panels/useAnnotationReview.svelte";
import type { Annotation } from "../../src/shared/types";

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
      // Shift-Delete off macOS is Cut, so it is left to the cut (and the filter).
      if (mods.shiftKey) continue;
      caret(editor, 13);
      press(editor, "Delete", mods);
      expect(editor.state.doc.childCount).toBe(2);
      expect(editor.state.selection.from).toBe(15);
    }
  });

  it("refuses moving a heading into a list's last raw paragraph", () => {
    const editor = makeEditor([
      { type: "bulletList", content: [{ type: "listItem", content: [raw("<b>x</b>")] }] },
      heading("Totals"),
    ]);
    const before = editor.state.doc;
    const start = before.child(0).nodeSize + 1; // start of "Totals"
    caret(editor, start);
    press(editor, "Backspace"); // the list keymap's own join
    expect(editor.state.doc.eq(before)).toBe(true);
    // ProseMirror's `deleteBarrier` (its last branch, reached where the heading
    // cannot be wrapped into the list) moves the heading's text in one
    // ReplaceAroundStep whose range ends past the heading. Built as it builds it.
    const list = before.child(0);
    const item = list.child(0);
    const end = Fragment.from(
      list.copy(Fragment.from(item.copy(Fragment.from(item.child(0).copy())))),
    );
    const cut = list.nodeSize;
    const size = before.child(1).nodeSize;
    const tr = editor.state.tr.step(
      new ReplaceAroundStep(
        cut - 3,
        cut + size,
        cut + 1,
        cut + size - 1,
        new Slice(end, 3, 0),
        0,
        true,
      ),
    );
    expect(tr.doc.textContent).toBe("<b>x</b>Totals"); // the merge it would make
    editor.view.dispatch(tr);
    expect(editor.state.doc.eq(before)).toBe(true);
  });

  it("refuses a multi-block paste inside a raw block, and allows one at its end", () => {
    const editor = makeEditor([raw("<div>x</div>")]);
    const { schema } = editor.state;
    const two = new Slice(
      Fragment.from([
        schema.node("paragraph", null, schema.text("a")),
        schema.node("paragraph", null, schema.text("b")),
      ]),
      1,
      1,
    );
    const before = editor.state.doc;
    editor.view.dispatch(editor.state.tr.replace(6, 6, two));
    expect(editor.state.doc.eq(before)).toBe(true);
    // One block's text pasted inside stays in the raw block.
    editor.view.dispatch(
      editor.state.tr.replace(
        6,
        6,
        new Slice(Fragment.from(schema.node("paragraph", null, schema.text("a"))), 1, 1),
      ),
    );
    expect(texts(editor)).toEqual([["<div>ax</div>", true]]);
    // At the block's end no raw text follows, so nothing changes kind.
    editor.view.dispatch(editor.state.tr.replace(14, 14, two));
    expect(texts(editor)).toEqual([
      ["<div>ax</div>a", true],
      ["b", false],
    ]);
  });

  it("still lets Enter split a raw block in the middle", () => {
    const editor = makeEditor([raw("<div>x</div>")]);
    caret(editor, 6);
    press(editor, "Enter");
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(1).textContent).toBe("x</div>");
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

  it("takes a block whole on Backspace from its start, and keeps it for typing", () => {
    const sel = (e: Editor) =>
      e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 1, 21)));
    // From the start of the raw block to after "hello ".
    const keyed = makeEditor([raw("<div>x</div>"), para("hello world")]);
    sel(keyed);
    press(keyed, "Backspace");
    expect(texts(keyed)).toEqual([["world", false]]);

    const typed = makeEditor([raw("<div>x</div>"), para("hello world")]);
    sel(typed);
    typed.view.someProp("handleTextInput", (f) => f(typed.view, 1, 21, "#", () => typed.state.tr));
    // The emptied raw block took the text and became ordinary first.
    expect(texts(typed)).toEqual([
      ["#", false],
      ["world", false],
    ]);
  });

  it("keeps text typed from an ordinary block's start out of the raw block", () => {
    const editor = makeEditor([para("hello world"), raw("<div>x</div>")]);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 19)),
    );
    editor.view.someProp("handleTextInput", (f) =>
      f(editor.view, 1, 19, "Hi", () => editor.state.tr),
    );
    expect(texts(editor)).toEqual([
      ["Hi", false],
      ["x</div>", true],
    ]);
  });

  it("types over the seam at the key press, ahead of Tiptap's input rules", () => {
    const editor = makeEditor([para("a **bold*"), raw("<div>x</div>")]);
    // From the end of "a **bold*" into the raw block, after "<div>".
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 10, 17)),
    );
    const event = new KeyboardEvent("keypress", { key: "*", bubbles: true, cancelable: true });
    Object.defineProperty(event, "charCode", { value: 42 }); // jsdom drops it from the init
    const handled = editor.view.someProp("handleKeyPress", (f) => f(editor.view, event));
    expect(handled).toBe(true);
    expect(texts(editor)).toEqual([
      ["a **bold**", false],
      ["x</div>", true],
    ]);
  });

  it("leaves a keypress of Enter to ProseMirror, which never types it", () => {
    const editor = makeEditor([para("hello world"), raw("<div>x</div>")]);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 3, 19)),
    );
    const event = new KeyboardEvent("keypress", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(event, "charCode", { value: 13 });
    expect(editor.view.someProp("handleKeyPress", (f) => f(editor.view, event))).toBeFalsy();
    expect(editor.state.doc.textContent).toBe("hello world<div>x</div>");
  });

  it("judges DOM-observed input by its own range, not the selection", () => {
    const editor = makeEditor([para("hello world"), raw("<div>x</div>")]);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 3, 19)),
    );
    // A change inside "hello" while the selection still crosses the seam.
    const handled = editor.view.someProp("handleTextInput", (f) =>
      f(editor.view, 2, 4, "EL", () => editor.state.tr),
    );
    expect(handled).toBeFalsy();
  });

  it("does nothing on a cut in a read-only view", async () => {
    const editor = makeEditor([para("Prose."), raw("<div>x</div>")]);
    editor.setEditable(false);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4, 14)),
    );
    const event = new Event("cut", { cancelable: true });
    const handled = editor.view.someProp("handleDOMEvents", (h) =>
      h.cut?.(editor.view, event as ClipboardEvent),
    );
    expect(handled).toBeFalsy();
    await Promise.resolve();
    expect(texts(editor)).toEqual([
      ["Prose.", false],
      ["<div>x</div>", true],
    ]);
  });

  it("never steps into raw source inside a collapsed heading section", () => {
    const editor = makeEditor([heading("A"), raw("<div>x</div>"), heading("B")]);
    const raw0 = editor.state.doc.child(0).nodeSize;
    const start = raw0 + editor.state.doc.child(1).nodeSize + 1; // start of "B"
    (editor.view.nodeDOM(raw0) as HTMLElement).classList.add("tandem-heading-collapsed-hidden");
    caret(editor, start);
    press(editor, "Backspace");
    expect(editor.state.selection.from).toBe(start);
    expect(editor.state.doc.childCount).toBe(3);
  });

  it("refuses any other local replace across the seam, and never a remote one", () => {
    const editor = makeEditor([para("Hello world."), raw("<div>abc</div>")]);
    const before = editor.state.doc;
    // Enter over the seam: splitBlock deletes the selection first.
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7, 21)),
    );
    editor.commands.splitBlock();
    expect(editor.state.doc.eq(before)).toBe(true);
    // A paste (or any replace) across it.
    editor.view.dispatch(editor.state.tr.insertText("pasted", 7, 21));
    expect(editor.state.doc.eq(before)).toBe(true);
    // The same step from the shared document goes through.
    editor.view.dispatch(editor.state.tr.insertText("x", 7, 21).setMeta(ySyncPluginKey, {}));
    expect(editor.state.doc.childCount).toBe(1);
  });

  it("lets an empty line beside raw source be removed", () => {
    const editor = makeEditor([raw("<div>x</div>"), { type: "paragraph" }]);
    caret(editor, 15); // in the empty paragraph
    editor.commands.joinBackward();
    expect(texts(editor)).toEqual([["<div>x</div>", true]]);
  });

  it("treats frontmatter beside an HTML block as a seam", () => {
    const editor = makeEditor([
      raw("---\ntitle: x\n---", "markdownFrontmatter"),
      raw("<div>a</div>"),
    ]);
    const start = editor.state.doc.child(0).nodeSize + 1;
    caret(editor, start);
    press(editor, "Backspace");
    expect(editor.state.doc.childCount).toBe(2);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, start)),
    );
    editor.commands.joinBackward();
    expect(editor.state.doc.childCount).toBe(2);
  });

  it("lets a selection between two ordinary paragraphs pass over raw source", () => {
    const editor = makeEditor([para("Hello world."), raw("<div>abc</div>"), para("Tail.")]);
    const tail = editor.state.doc.content.size - "Tail.".length - 1;
    editor.view.dispatch(editor.state.tr.insertText("X", 7, tail + 2));
    expect(texts(editor)).toEqual([["Hello Xil.", false]]);
  });

  it("does not report a suggestion accepted when the join is refused", () => {
    const editor = makeEditor([para("Hello world."), raw("<div>abc</div>")]);
    const before = editor.state.doc;
    const ann = {
      id: "a1",
      type: "comment",
      author: "claude",
      status: "pending",
      content: "why",
      suggestedText: "X",
      timestamp: 0,
      range: { from: 6, to: 19 },
    } as Annotation;
    expect(applySuggestion(ann, editor, new Y.Doc())).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
  });

  it("redraws after refusing a change, since Tiptap skips the redraw", async () => {
    const editor = makeEditor([para("Prose."), raw("<div>x</div>")]);
    const spy = vi.spyOn(editor.view, "updateState");
    editor.view.dispatch(editor.state.tr.delete(3, 13));
    expect(editor.state.doc.childCount).toBe(2);
    await Promise.resolve();
    expect(spy).toHaveBeenCalledWith(editor.view.state);
  });

  it("cuts across the seam as Backspace deletes, after the clipboard is written", async () => {
    const editor = makeEditor([para("Prose."), raw("<div>x</div>")]);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4, 14)),
    );
    const event = new Event("cut", { cancelable: true });
    const handled = editor.view.someProp("handleDOMEvents", (h) =>
      h.cut?.(editor.view, event as ClipboardEvent),
    );
    expect(handled).toBeFalsy(); // ProseMirror's own cut still writes the clipboard
    editor.view.dispatch(editor.state.tr.deleteSelection()); // ...and its delete is refused
    await Promise.resolve();
    expect(texts(editor)).toEqual([
      ["Pro", false],
      ["x</div>", true],
    ]);
  });

  it("keeps a directive's fences when a delete runs out of it or into it", () => {
    const table = "::: table\n| a |\n| - |\n| 1 |\n\nTotals here.\n:::";
    const out = makeEditor([raw(table), para("Every number")]);
    const capEnd = 1 + table.indexOf("here.");
    const tail = 1 + table.length + 2 + 6; // after "Every "
    out.view.dispatch(out.state.tr.setSelection(TextSelection.create(out.state.doc, capEnd, tail)));
    press(out, "Backspace");
    expect(texts(out)).toEqual([
      ["::: table\n| a |\n| - |\n| 1 |\n\nTotals \n:::", true],
      ["number", false],
    ]);

    const into = makeEditor([para("Before text"), raw(table)]);
    const inRow = 1 + 11 + 2 + table.indexOf("| 1"); // at "| 1 |"
    into.view.dispatch(into.state.tr.setSelection(TextSelection.create(into.state.doc, 7, inRow)));
    press(into, "Backspace");
    expect(texts(into)).toEqual([
      ["Before", false],
      ["::: table\n| 1 |\n\nTotals here.\n:::", true],
    ]);
  });

  it("leaves a delete from a block's start across containers to the native path", () => {
    const editor = makeEditor([
      raw("<div>a</div>"),
      { type: "bulletList", content: [{ type: "listItem", content: [para("item text")] }] },
    ]);
    // From the very start of the raw block to after "item ".
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 22)),
    );
    press(editor, "Backspace");
    expect(editor.state.doc.textContent).toBe("text");
    let raws = 0;
    editor.state.doc.descendants((n) => {
      if (n.attrs.markdownHtml) raws++;
    });
    expect(raws).toBe(0);
  });

  it("does nothing on a cut across containers, where Backspace does nothing", () => {
    const editor = makeEditor([
      { type: "blockquote", content: [para("Prose.")] },
      raw("<div>x</div>"),
    ]);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 5, 16)),
    );
    const event = new Event("cut", { cancelable: true });
    const handled = editor.view.someProp("handleDOMEvents", (h) =>
      h.cut?.(editor.view, event as ClipboardEvent),
    );
    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(true);
  });

  it("leaves joins between two ordinary paragraphs alone", () => {
    const editor = makeEditor([para("One."), para("Two.")]);
    caret(editor, 7);
    press(editor, "Backspace");
    expect(texts(editor)).toEqual([["One.Two.", false]]);
  });
});

describe("which keys delete which way", () => {
  const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);
  const onMac = (mac: boolean) =>
    Object.defineProperty(navigator, "platform", {
      value: mac ? "MacIntel" : "Win32",
      configurable: true,
    });

  afterEach(() => onMac(false));

  it("reads Backspace back and Delete forward with any modifier", () => {
    onMac(false);
    expect(deleteDirection(key({ key: "Backspace", shiftKey: true }))).toBe(-1);
    expect(deleteDirection(key({ key: "Delete", ctrlKey: true }))).toBe(1);
    expect(deleteDirection(key({ key: "d", ctrlKey: true }))).toBe(0);
    // Shift-Delete is Cut off macOS.
    expect(deleteDirection(key({ key: "Delete", shiftKey: true }))).toBe(0);
  });

  it("reads macOS's own delete keys as its keymap binds them", () => {
    onMac(true);
    expect(deleteDirection(key({ key: "h", code: "KeyH", ctrlKey: true }))).toBe(-1);
    expect(deleteDirection(key({ key: "H", code: "KeyH", ctrlKey: true }))).toBe(-1); // Caps Lock
    expect(deleteDirection(key({ key: "H", code: "KeyH", ctrlKey: true, shiftKey: true }))).toBe(0);
    expect(deleteDirection(key({ key: "d", code: "KeyD", ctrlKey: true }))).toBe(1);
    expect(deleteDirection(key({ key: "∂", code: "KeyD", altKey: true }))).toBe(1);
    expect(deleteDirection(key({ key: "Î", code: "KeyD", altKey: true, shiftKey: true }))).toBe(0);
    expect(deleteDirection(key({ key: "Backspace", ctrlKey: true, altKey: true }))).toBe(1);
  });
});

describe("runChange", () => {
  it("tells a refused change from a chain that failed partway", () => {
    const editor = { state: { doc: {} as unknown } };
    expect(() => runChange(editor, () => true)).toThrow(RefusedChange);
    const partial = () => {
      editor.state.doc = {};
      return false;
    };
    expect(() => runChange(editor, partial)).toThrow("part of the edit failed");
    expect(() => runChange(editor, partial)).not.toThrow(RefusedChange);
  });
});
