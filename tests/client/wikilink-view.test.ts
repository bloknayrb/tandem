import type { Editor, JSONContent } from "@tiptap/core";
import { AllSelection, TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FindReplaceExtension,
  findReplaceKey,
} from "../../src/client/editor/extensions/find-replace";
import { pmdViewKey } from "../../src/client/editor/extensions/pmd-view";
import { wikilinks } from "../../src/client/editor/extensions/wikilink-items";
import {
  WikilinkViewExtension,
  wikilinkClicked,
} from "../../src/client/editor/extensions/wikilink-view";
import { RAW_MARKDOWN_MARK } from "../../src/shared/constants";
import { scanWikilinks } from "../../src/shared/wikilink";
import { closeNotes, type NoteOptions, openNote, para, type Run } from "../helpers/drawn-note";
import { expectWithinMs } from "../helpers/timing";

/** `[[links]]` drawn over their text. Real clicks and layout are `tests/e2e/wikilinks.spec.ts`'s. */

afterEach(closeNotes);

function open(content: JSONContent[], options?: NoteOptions) {
  const onFollow = vi.fn();
  const openHref = vi.fn();
  const note = openNote(
    content,
    (getFormat) => [
      WikilinkViewExtension.configure({ getFormat, onFollow, openHref }),
      FindReplaceExtension,
    ],
    options,
  );
  return { ...note, onFollow, openHref };
}
const end = para("end");

describe("scanWikilinks", () => {
  const targets = (s: string) =>
    scanWikilinks(s).map((l) => [l.target, s.slice(l.shownFrom, l.shownTo)]);

  it("reads the note and the words shown", () => {
    expect(targets("a [[Note]] b [[ My Note#Top | these words ]] [[a/b|]][[c]]")).toEqual([
      ["Note", "Note"],
      ["My Note#Top", "these words"],
      ["c", "c"],
    ]);
  });

  it.each(["![[x]]", "[[#Top]]", "[[]]", "[[ ]]", "[[|x]]", "[[x| ]]", "[[x\n]]", "[[x]", "[x]]"])(
    "leaves %j as text",
    (s) => expect(targets(s)).toEqual([]),
  );

  it("takes a name only as long as one that can be looked up", () => {
    expect(targets(`[[${"n".repeat(1024)}]]`)).toHaveLength(1);
    expect(targets(`[[${"n".repeat(1025)}]]`)).toEqual([]);
  });

  it("reads a long run of brackets once", () => {
    const started = performance.now();
    scanWikilinks("[[".repeat(200_000));
    scanWikilinks("see [[note ".repeat(50_000));
    scanWikilinks("[[a|b".repeat(50_000));
    expectWithinMs(performance.now() - started, 500, "a scan that reads each bracket once");
  });
});

describe("which text is a link", () => {
  const found = (...runs: Run[]) =>
    wikilinks(open([para(...runs)]).editor.state.doc).map((l) => l.target);

  it("joins the formatting inside the words, and keeps the name to one run", () => {
    expect(found(["[[Note]]", "bold"])).toEqual(["Note"]);
    expect(found("[[Note|", ["w", "italic"], " b]]")).toEqual(["Note"]);
    // Written `[[_Index_]]`, whose text no longer says so.
    expect(found("[[", ["Index", "italic"], "]]")).toEqual([]);
  });

  it("leaves code, source kept as written, links and formulas alone", () => {
    expect(found(["[[x]]", "code"])).toEqual([]);
    expect(found(["[[x]]", RAW_MARKDOWN_MARK])).toEqual([]);
    expect(found(["[[x]]", "link"])).toEqual([]);
    expect(found("$a [[x]] b$ and [[y]]")).toEqual(["y"]);
  });

  it("takes no formula from dollar signs inside code", () => {
    expect(found(["$x", "code"], " [[Note]] ", ["y$", "code"])).toEqual(["Note"]);
  });

  it("does not run over a line break", () => {
    const { editor } = open([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "[[a|b" },
          { type: "hardBreak" },
          { type: "text", text: "c]]" },
        ],
      },
    ]);
    expect(wikilinks(editor.state.doc)).toEqual([]);
  });
});

describe("what is drawn", () => {
  it("hides the brackets and the name behind other words, and changes no text", () => {
    const { editor, texts } = open([para("a [[Dir/Note|words]] b"), end]);
    expect(texts(".wikilink")).toEqual(["words"]);
    expect(texts(".ends-hide")).toEqual(["[[Dir/Note|", "]]"]);
    expect(editor.view.dom.querySelector(".wikilink")?.getAttribute("title")).toBe("Dir/Note");
    expect(editor.state.doc.textContent).toBe("a [[Dir/Note|words]] bend");
  });

  it("shows the source while the caret or a selection is inside, and not for one around it", () => {
    const { editor, texts, caret } = open([para("a [[Note]] b"), end]);
    for (const at of [3, 6, 11]) {
      caret(at);
      expect(texts(".wikilink-source"), String(at)).toEqual(["[[Note]]"]);
    }
    for (const at of [2, 12]) {
      caret(at);
      expect(texts(".wikilink-source"), String(at)).toEqual([]);
    }
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    expect(texts(".wikilink-source")).toEqual([]);
  });

  it("never shows the source in a document that can't be edited", () => {
    const { texts, caret } = open([para("[[Note]]"), end], { editable: false });
    caret(1);
    expect(texts(".wikilink-source")).toEqual([]);
    expect(texts(".wikilink")).toEqual(["Note"]);
  });

  it("shows the source of the find match that would be out of sight", () => {
    const { editor, texts } = open([para("a [[Dir/Note|words]] [[Dir|two]]"), end]);
    editor.commands.find({ query: "Dir/N" } as Parameters<typeof editor.commands.find>[0]);
    const fr = findReplaceKey.getState(editor.state);
    expect(fr?.matches).toHaveLength(1);
    expect(texts(".wikilink-source").join("")).toBe("[[Dir/Note|words]]");
  });

  it("draws nothing outside a Markdown document", () => {
    for (const format of ["txt", "pmd", "html"])
      expect(open([para("[[Note]]"), end], { format }).texts(".wikilink"), format).toEqual([]);
  });
});

describe("keeping up with the text", () => {
  /** What is drawn now, and what a fresh editor draws for the same document. */
  const agrees = (o: ReturnType<typeof open>) => {
    const fresh = open(o.editor.getJSON().content as JSONContent[]);
    const all = (x: typeof o) => x.texts(".wikilink, .ends-hide");
    expect(all(o)).toEqual(all(fresh));
    return o.texts(".wikilink");
  };

  it("draws what an edit makes, changes, splits, and removes", () => {
    const o = open([para("[[One]][[Two]] x"), para("[[Three]]"), end]);
    const { editor } = o;
    const edit = (from: number, to: number, text: string) =>
      editor.view.dispatch(editor.state.tr.insertText(text, from, to));
    edit(16, 16, "y [[New]]");
    expect(agrees(o)).toEqual(["One", "Two", "New", "Three"]);
    edit(3, 6, "1");
    expect(agrees(o)).toEqual(["1", "Two", "New", "Three"]);
    editor.view.dispatch(editor.state.tr.split(9));
    expect(agrees(o)).toEqual(["1", "New", "Three"]);
    edit(1, 3, "");
    expect(agrees(o)).toEqual(["New", "Three"]);
    const { doc, tr } = editor.state;
    editor.view.dispatch(tr.replaceWith(0, doc.content.size, doc.content));
    expect(agrees(o)).toEqual(["New", "Three"]);
  });

  it("shows one link's source and leaves the one right beside it drawn", () => {
    const { texts, caret } = open([para("[[One]][[Two]]"), end]);
    caret(4);
    expect(texts(".wikilink-source")).toEqual(["[[One]]"]);
    expect(texts(".ends-hide")).toEqual(["[[", "]]"]);
    expect(texts(".wikilink")).toEqual(["[[One]]", "Two"]);
  });
});

describe("following", () => {
  const press = (editor: Editor, sel: string, init: MouseEventInit = {}) => {
    const el = editor.view.dom.querySelector(sel) as HTMLElement;
    el.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, clientX: 10, clientY: 10, ...init }),
    );
  };
  const click = (init: MouseEventInit = {}) =>
    new MouseEvent("click", { clientX: 11, clientY: 10, ...init });

  it("takes a click on a drawn link, and puts the caret back", () => {
    const { editor, caret } = open([para("a [[Note|w]] b"), end]);
    caret(2);
    press(editor, ".wikilink");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7)));
    expect(wikilinkClicked(editor.view, click())).toBe("Note");
    expect(editor.state.selection.from).toBe(2);
    // One press, one click.
    expect(wikilinkClicked(editor.view, click())).toBeNull();
  });

  it("leaves no caret in the link when words were selected before the click", () => {
    const { editor, texts } = open([para("a [[Note]] b"), end]);
    editor.commands.setTextSelection({ from: 1, to: 2 });
    press(editor, ".wikilink");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7)));
    expect(wikilinkClicked(editor.view, click())).toBe("Note");
    expect(editor.state.selection.empty && editor.state.selection.from).toBe(2);
    expect(texts(".wikilink-source")).toEqual([]);
  });

  it("leaves a drag, a Shift+click, and a click elsewhere alone", () => {
    const { editor } = open([para("a [[Note]] b"), end]);
    press(editor, ".wikilink");
    expect(wikilinkClicked(editor.view, click({ clientX: 30 }))).toBeNull();
    press(editor, ".wikilink");
    expect(wikilinkClicked(editor.view, click({ shiftKey: true }))).toBeNull();
    press(editor, ".wikilink");
    press(editor, "p:last-child");
    expect(wikilinkClicked(editor.view, click())).toBeNull();
  });

  it("takes only Ctrl+click or ⌘+click on one that shows its source", () => {
    const { editor, caret } = open([para("a [[Note]] b"), end]);
    caret(6);
    press(editor, ".wikilink-source");
    expect(wikilinkClicked(editor.view, click())).toBeNull();
    for (const key of [{ ctrlKey: true }, { metaKey: true }]) {
      press(editor, ".wikilink-source");
      expect(wikilinkClicked(editor.view, click(key))).toBe("Note");
    }
  });

  it("follows the link at the caret with Alt+Enter, of either kind", () => {
    const { editor, caret, onFollow, openHref } = open([
      para("[[Note#Top]] ", ["site", "link"]),
      end,
    ]);
    const altEnter = () =>
      editor.view.someProp("handleKeyDown", (f) =>
        f(editor.view, new KeyboardEvent("keydown", { key: "Enter", altKey: true })),
      ) ?? false;
    caret(4);
    expect(altEnter()).toBe(true);
    expect(onFollow).toHaveBeenCalledWith("Note#Top");
    caret(16);
    expect(altEnter()).toBe(true);
    expect(openHref).toHaveBeenCalledWith("a.md");
    caret(editor.state.doc.content.size - 1);
    altEnter();
    expect(onFollow).toHaveBeenCalledTimes(1);
    expect(openHref).toHaveBeenCalledTimes(1);
  });

  it("keeps what was pressed on the page until its click", async () => {
    const { editor } = open([para("a [[Note]] b"), end]);
    press(editor, ".wikilink");
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(pmdViewKey.getState(editor.state)?.held).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(pmdViewKey.getState(editor.state)?.held).toBe(false);
    // A press before that ends the first hold, and starts one the first release leaves alone.
    press(editor, ".wikilink");
    window.dispatchEvent(new MouseEvent("mouseup"));
    press(editor, ".wikilink");
    await new Promise((r) => setTimeout(r, 0));
    expect(pmdViewKey.getState(editor.state)?.held).toBe(true);
  });
});
