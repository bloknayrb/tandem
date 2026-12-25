// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import {
  liveEditorIsComposing,
  mapCaret,
  restoreHeldCaret,
  setLiveEditor,
  startsAtTop,
  withCaretHeld,
} from "../../src/client/editor/swap-caret";

/** The caret and the focus, across the editor a server restart replaces. */

const editors: Editor[] = [];
function open(html: string): Editor {
  const editor = new Editor({ extensions: buildSchemaExtensions(), content: html });
  editors.push(editor);
  return editor;
}
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

/** Where the "|" of `old` lands in `next`, shown as a "|" again. */
function moved(old: string, next: string): string {
  const from = open(old);
  let at = -1;
  from.state.doc.descendants((node, pos) => {
    if (node.isText && node.text?.includes("|")) at = pos + node.text.indexOf("|");
  });
  from.view.dispatch(from.state.tr.delete(at, at + 1));
  const to = open(next);
  to.view.dispatch(to.state.tr.insertText("|", mapCaret(from.state.doc, at, to.state.doc)));
  return to.getText({ blockSeparator: "/" });
}

describe("mapCaret", () => {
  it.each([
    ["the same document", "<p>one</p><p>tw|o</p>", "<p>one</p><p>two</p>", "one/tw|o"],
    ["text the server never got", "<p>one two thr|ee</p>", "<p>one two</p>", "one two|"],
    ["text changed after the caret", "<p>on|e</p>", "<p>one two</p>", "on|e two"],
    ["formatting that differs", "<p>one tw|o</p>", "<p><strong>one</strong> two</p>", "one tw|o"],
    [
      "a block missing above",
      "<p>new</p><p>one</p><p>tw|o</p>",
      "<p>one</p><p>two</p>",
      "one/tw|o",
    ],
    ["the last block missing", "<p>one</p><p>ne|w</p>", "<p>one</p>", "|one"],
    [
      "a list",
      "<ul><li><p>a</p></li><li><p>b|c</p></li></ul>",
      "<ul><li><p>a</p></li><li><p>bc</p></li></ul>",
      "a/b|c",
    ],
  ])("%s", (_name, old, next, expected) => {
    expect(moved(old, next).replace(/^\/+/, "").replaceAll(/\/+/g, "/")).toBe(expected);
  });
});

describe("the swap", () => {
  it("gives the caret and the focus to the same document's new editor only", () => {
    const old = open("<p>one two</p>");
    old.commands.setTextSelection(4);
    vi.spyOn(old.view, "hasFocus").mockReturnValue(true);
    const off = setLiveEditor("a", old.view);
    const next = open("<p>one two</p>");
    const focus = vi.spyOn(next.view, "focus");

    restoreHeldCaret("a", next.view); // outside a swap: nothing is held
    expect(focus).not.toHaveBeenCalled();
    expect(startsAtTop("a")).toBe(true);

    withCaretHeld(() => {
      off();
      expect(startsAtTop("a")).toBe(false);
      expect(startsAtTop("b")).toBe(true);
      restoreHeldCaret("b", next.view);
      expect(focus).not.toHaveBeenCalled();
      restoreHeldCaret("a", next.view);
    });
    expect(next.state.selection.head).toBe(4);
    expect(focus).toHaveBeenCalledOnce();
    expect(startsAtTop("a")).toBe(true);
  });

  it("leaves the focus alone when the user was elsewhere", () => {
    const old = open("<p>one two</p>");
    old.commands.setTextSelection(4);
    vi.spyOn(old.view, "hasFocus").mockReturnValue(false);
    setLiveEditor("a", old.view);
    const next = open("<p>one two</p>");
    const focus = vi.spyOn(next.view, "focus");
    withCaretHeld(() => {
      expect(startsAtTop("a")).toBe(false);
      expect(startsAtTop("b")).toBe(false);
      restoreHeldCaret("a", next.view);
    });
    expect(next.state.selection.head).toBe(4);
    expect(focus).not.toHaveBeenCalled();
  });

  it("knows when an input method is mid-word", () => {
    const { view } = open("<p>one</p>");
    const off = setLiveEditor("a", view);
    expect(liveEditorIsComposing()).toBe(false);
    vi.spyOn(view, "composing", "get").mockReturnValue(true);
    expect(liveEditorIsComposing()).toBe(true);
    off();
    expect(liveEditorIsComposing()).toBe(false);
  });
});
